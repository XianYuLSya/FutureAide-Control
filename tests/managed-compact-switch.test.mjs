import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { installManagedCompactSwitch } from '../scripts/install-plugin.mjs';
import { TRUSTED_CALLER } from '../src/calling-context.mjs';
import { readCompactSwitchRequest } from '../src/compact-switch-managed.mjs';
import { loadConfig } from '../src/config.mjs';
import { killProcessCage } from '../src/process-cage.mjs';
import { activeManagedRequestId, RosterStore } from '../src/roster-store.mjs';
import { createScopedAgents } from '../src/scoped-agents.mjs';

const fakeCli = fileURLToPath(new URL('../fixtures/compact-switch-cli.mjs', import.meta.url));
const fakeMcp = fileURLToPath(new URL('../fixtures/compact-switch-mcp.mjs', import.meta.url));
const readJson = async file => JSON.parse(await readFile(file, 'utf8'));
const targetNames = ['codex-cli', 'agy-cli', 'claude-cli'];

async function until(action, label, timeout = 16000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const result = await action();
    if (result) return result;
    await delay(100);
  }
  assert.fail('Timed out waiting for ' + label);
}

test('managed compact-switch runs all three CLI workers, reopens the roster, and delivers the final in the same worktree',
  { timeout: 55000 }, async t => {
    const root = await mkdtemp(path.join(tmpdir(), 'managed-compact-switch-'));
    const workspace = path.join(root, 'workspace');
    const configFile = path.join(root, 'futureaide.json');
    const agyConfig = path.join(root, '.gemini', 'config', 'mcp_config.json');
    const backupRoot = path.join(root, 'rollback');
    const savedEnv = { ...process.env };
    for (const key of Object.keys(process.env)) if (/^(FUTUREAIDE_|CODEX_|CLAUDE_|AGY_|ANTIGRAVITY_)/i.test(key)) delete process.env[key];
    Object.assign(process.env, {
      HOME: root, USERPROFILE: root, CODEX_HOME: path.join(root, '.codex'),
      CLAUDE_CONFIG_DIR: path.join(root, '.claude'), CLAUDE_CLI: fakeCli,
      FUTUREAIDE_TEST_ADMISSION_BASE: root,
    });
    let service;
    const runs = [];
    t.after(async () => {
      for (const { directory, runId } of runs) await killProcessCage({ pids: [], turnDir: directory, runId }).catch(() => {});
      service?.close();
      for (const key of Object.keys(process.env)) if (!Object.hasOwn(savedEnv, key)) delete process.env[key];
      Object.assign(process.env, savedEnv);
      await rm(root, { recursive: true, force: true }).catch(() => {});
    });
    await mkdir(workspace);
    await mkdir(process.env.CODEX_HOME);
    await writeFile(path.join(process.env.CODEX_HOME, 'config.toml'), 'model = "gpt-5.4"\nmodel_reasoning_effort = "high"\n');
    await writeFile(path.join(process.env.CODEX_HOME, 'models_cache.json'), JSON.stringify({ models: [{
      slug: 'gpt-5.4', display_name: 'GPT-5.4', visibility: 'list',
      default_reasoning_level: 'high', supported_reasoning_levels: ['high'],
    }] }));
    execFileSync('git', ['init', '-q', workspace], { windowsHide: true, timeout: 5000 });
    execFileSync('git', ['-C', workspace, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
      'commit', '-q', '--allow-empty', '-m', 'base'], { windowsHide: true, timeout: 5000 });
    const initialConfig = { workspace, agyCliPath: fakeCli, codexCliPath: fakeCli, reportPort: 0,
      idleSessionCleanup: false, minFreePhysicalMemoryMB: 0, turnTimeoutMs: 15000,
      cliRoutes: Object.fromEntries(targetNames.map(target => [target, 'direct'])) };
    const priorAgy = { mcpServers: { existing: { command: 'preserve-me' } } };
    await writeFile(configFile, JSON.stringify(initialConfig));
    await mkdir(path.dirname(agyConfig), { recursive: true });
    await writeFile(agyConfig, JSON.stringify(priorAgy));
    await installManagedCompactSwitch({ entry: fakeMcp, configFile, agyHome: root, backupRoot });
    assert.deepEqual(await readJson(path.join(backupRoot, 'futureaide-config.json')), initialConfig);
    assert.deepEqual(await readJson(path.join(backupRoot, 'agy-mcp_config.json')), priorAgy);
    assert.deepEqual((await readJson(agyConfig)).mcpServers.existing, priorAgy.mcpServers.existing);

    const config = await loadConfig(configFile);
    const options = { startSharedMonitor: async () => true };
    service = createScopedAgents(config, options);
    const extra = { [TRUSTED_CALLER]: { source: 'antigravity', conversationId: 'compact-boss', workspace } };
    const members = [];
    const requestDirectory = (record, runId) =>
      path.join(config.stateDirectory, 'scoped', record.ownerId, record.agentId, record.target, 'turns', runId);
    for (const target of targetNames) {
      const name = target + '-recovery';
      const receipt = await service.run({ name, target, lifetime: 'persistent', worktree: true, message: 'Original fixture goal' }, extra);
      const initial = service.store.list().find(record => record.name === name);
      assert.ok(initial?.task, JSON.stringify({ receipt, recordError: initial?.error }));
      const firstRun = initial.task.dispatches[0]?.requestId ?? initial.task.requestId;
      runs.push({ directory: requestDirectory(initial, firstRun), runId: firstRun });
      members.push({ initial, firstRun, receipt });
    }
    for (const member of members) {
      const { initial } = member;
      member.next = await until(async () => {
        await service.poll(initial.agentId);
        const record = service.store.get(initial.agentId);
        assert.notEqual(record.state, 'failed', JSON.stringify(record.error ?? record.task.failure ?? record.task.dispatches));
        return record.task.dispatches.length === 2 && record;
      }, initial.target + ' durable handoff');
      const dispatch = member.next.task.dispatches[1];
      assert.equal(dispatch.state, 'queued');
      assert.equal(activeManagedRequestId(member.next.task), member.firstRun);
      runs.push({ directory: requestDirectory(initial, dispatch.requestId), runId: dispatch.requestId });
    }
    service.close();
    service = createScopedAgents(config, options);

    for (const { initial, firstRun, next, receipt } of members) {
      const newRun = next.task.dispatches[1].requestId;
      const after = await until(async () => {
        await service.poll(initial.agentId);
        if (service.store.get(initial.agentId).task.result) {
          await service.wait({ taskKeys: [receipt.taskKey], timeoutSeconds: 0 }, extra).catch(error => {
            if (error.code !== 'submission-delivery-changed') throw error;
          });
        }
        await service.flushSettlements();
        const record = service.store.get(initial.agentId);
        assert.notEqual(record.state, 'failed', JSON.stringify(record.error ?? record.task.failure ?? record.task.dispatches));
        return record.state === 'idle' && record;
      }, initial.target + ' final settlement');
      assert.equal(after.sessionId, initial.sessionId);
      assert.equal(after.workspace, initial.workspace);
      assert.equal(after.task.taskId, initial.task.taskId);
      assert.equal(after.task.compactSwitchGrantedRun, newRun);
      assert.equal(after.task.dispatches.length, 2);
      assert.deepEqual(service.store.submissions(initial.agentId, initial.task.taskId).filter(report => report.final)
        .map(report => report.message), [initial.target + ' final']);
      const first = await readJson(path.join(requestDirectory(initial, firstRun), 'fixture-observation.json'));
      const last = await readJson(path.join(requestDirectory(initial, newRun), 'fixture-observation.json'));
      assert.equal(last.cwd, first.cwd);
      assert.notEqual(last.session, first.session);
      assert.match(last.prompt, /goal from compact/);
      assert.match(last.prompt, /keep verbatim\n  exact/);
      assert.match(last.prompt, /bound role card text/);
      assert.doesNotMatch(last.prompt, /must never become a command/);
      const turnRoot = path.dirname(requestDirectory(initial, firstRun));
      assert.equal((await readdir(turnRoot)).length, 2);
      t.diagnostic(initial.target + ' completed authenticated old-to-new session handoff');
    }
  });

test('request binds v1 recovery to the current run and handles an older bound file', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'compact-ticket-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'compact-switch-request.json');
  const expected = { target: 'agy-cli', agentId: 'agent', taskId: 'task', runId: 'run', sessionId: 'session' };
  const request = { version: 1, ticket: 'id', ...expected, recovery: { goal: 'g', keep: 'k', roleCard: 'r' } };
  for (const key of Object.keys(expected)) {
    await writeFile(file, JSON.stringify({ ...request, [key]: 'foreign' }));
    assert.equal(await readCompactSwitchRequest(directory, expected), undefined, key);
  }
  await writeFile(file, JSON.stringify({ ...request, sessionId: 'legacy-native', recovery: undefined, goal: 'unbound' }));
  assert.deepEqual(await readCompactSwitchRequest(directory, expected, 'legacy-native'), { ticket: 'id', recovery: {} });
  await writeFile(file, JSON.stringify(request));
  assert.deepEqual(await readCompactSwitchRequest(directory, expected), { ticket: 'id', recovery: request.recovery });
});

test('final and cancellation fence grants, and the replay ledger and five-turn budget survive a roster reopen', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'compact-ledger-'));
  const filename = path.join(directory, 'roster.sqlite');
  let store = new RosterStore(filename);
  t.after(async () => { store.close(); await rm(directory, { recursive: true, force: true }); });
  const seed = name => {
    const record = {
      agentId: name, name, ownerId: 'owner', target: 'codex-cli', workspace: directory, sessionId: name + '-logical',
      state: 'running', task: { taskId: name + '-task', state: 'running', dispatches: [{ requestId: 'source', accepted: true }] },
    };
    store.insert(record);
    return store.get(name);
  };
  const binding = (record, runId) => ({
    target: record.target, agentId: record.agentId, taskId: record.task.taskId, sessionId: record.sessionId, runId,
  });
  const queue = (record, source, next, ticket) => store.queueCompactSwitch(record, source,
    { compactSwitchFrom: source, compactSwitchTicket: ticket, requestId: next, state: 'queued' });
  const final = seed('final-wins');
  assert.equal(queue(final, 'source', 'final-next', 'ticket'), true);
  const oldCallback = { target: final.target, taskId: final.task.taskId, requestId: 'source' };
  store.submitParentMessage(final.agentId, { kind: 'report', message: 'old session final', final: true }, oldCallback);
  assert.equal(store.grantCompactSwitch(binding(final, 'final-next'), 'source', directory), false);
  assert.throws(() => store.submitParentMessage(final.agentId, { kind: 'report', message: 'duplicate', final: true }, oldCallback),
    { code: 'final-already-submitted' });

  const cancelled = seed('cancel-wins');
  assert.equal(queue(cancelled, 'source', 'cancel-next', 'ticket'), true);
  store.requestCancel(cancelled);
  assert.equal(store.grantCompactSwitch(binding(cancelled, 'cancel-next'), 'source', directory), false);

  let budget = seed('budget');
  let source = 'source';
  for (let index = 1; index <= 5; index++) {
    const next = 'run-' + index;
    assert.equal(queue(budget, 'old-or-foreign-source', next, 'forged-ticket'), false);
    assert.equal(queue(budget, source, next, 'ticket-' + index), true);
    assert.equal(store.grantCompactSwitch(binding(budget, next), source, directory), true);
    assert.equal(store.grantCompactSwitch(binding(budget, next), source, directory), false);
    assert.equal(queue(store.get(budget.agentId), next, 'replay', 'ticket-' + index), false);
    store.close();
    store = new RosterStore(filename);
    budget = store.get(budget.agentId);
    source = next;
  }
  assert.equal(queue(budget, source, 'sixth', 'new-ticket'), false);
  assert.equal(budget.task.dispatches.length, 6);
});
