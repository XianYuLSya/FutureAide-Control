import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { BACKEND_METHODS } from '../src/agent-backend.mjs';
import { ownerIdForSource, TRUSTED_CALLER } from '../src/calling-context.mjs';
import { startHttpService, startReportService } from '../src/claude-report-server.mjs';
import { createCliCallbackServer } from '../src/cli-callback-bridge.mjs';
import { answerCliQuestions } from '../src/cli-question-selection.mjs';
import { taskFailureError } from '../src/control-errors.mjs';
import { scopedManagement } from '../src/mcp-server.mjs';
import { activeManagedRequestId, RosterStore, submissionRef } from '../src/roster-store.mjs';
import { createScopedAgents } from '../src/scoped-agents.mjs';
import { currentContractHeaders } from '../src/tool-contract.mjs';
import { compactCurrentWait, compactWait } from '../src/tool-view.mjs';

const exec = promisify(execFile);
const plugin = fileURLToPath(new URL('../', import.meta.url));
const hasInternalHarness = existsSync(path.join(plugin, 'docs', 'project', 'doing', 'v2.5-slim-and-purge', 'E', 'suites.mjs'));
const source = name => new URL('../src/' + name + '.mjs', import.meta.url).href;
const conversationId = 'wait-feedback-fixture';
const ownerId = ownerIdForSource('antigravity', conversationId);

function fakeAdapter(methods, failures = new Set()) {
  return (_record, { load, readParentSubmissions }) => ({
    ...Object.fromEntries(methods.map(method => [method, async () => {
      throw new Error('Unexpected backend call: ' + method);
    }])),
    target: 'codex-cli',
    requiredMethods: methods,
    async probe() { return { identity: { application: 'codex-cli' }, methods, treeProtocol: 1, reportProtocol: 1 }; },
    async models() {
      return { default: { provider: 'openai', model: 'gpt-test' }, routableProviders: ['openai'],
        groups: [{ id: 'openai', provider: 'openai', models: [{ id: 'gpt-test', reasoningEfforts: ['low', 'high'] }] }] };
    },
    async model() { return { provider: 'openai', model: 'gpt-test' }; },
    async beginTask() { return { throughSeq: 0, treeProtocol: 1, reportProtocol: 1 }; },
    async deliver() { return { status: 'accepted', accepted: true, afterSeq: 0 }; },
    async answer({ questionIds }) { return { consumedQuestionIds: questionIds }; },
    async cursor() { return { throughSeq: 0 }; },
    async turn() { return { state: 'running', correlation: 'request-id' }; },
    async observe() {
      const record = load();
      const failed = failures.has(record.agentId);
      const running = !failed && record.task.state !== 'completed';
      const { questions } = await readParentSubmissions();
      return { sessionId: record.sessionId, taskId: record.task.taskId, running, reports: [], questions,
        ...(failed ? { turnFailure: { requestId: record.task.requestId, code: 'turn-failed', message: 'Fixture backend failed' } } : {}),
        tree: { running, settled: !running, nodes: [{ sessionId: record.sessionId, status: running ? 'running' : 'idle' }] } };
    },
    async destroy() { return { destroyed: true, nativeSessionRetained: false }; },
  });
}

async function fixture(t) {
  const directory = await mkdtemp(path.join(tmpdir(), 'w-'));
  const stateDirectory = path.join(directory, 'state');
  const configFile = path.join(directory, 'config.json');
  const config = { workspace: directory, stateDirectory, configFile, idleSessionCleanup: false,
    antigravityColdStartMonitor: false };
  await writeFile(configFile, JSON.stringify(config));
  const store = new RosterStore(path.join(stateDirectory, 'roster.sqlite'));
  const failures = new Set();
  const service = createScopedAgents(config, { store, startSharedMonitor: async () => true,
    backendAdapters: { 'codex-cli': fakeAdapter(BACKEND_METHODS, failures) } });
  const tokenFile = path.join(directory, 'managed-caller.json');
  let listener;
  t.after(async () => {
    await listener?.close();
    await service.flushSettlements();
    service.close();
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 });
  });
  store.saveOwner({ ownerId, source: 'antigravity', conversationId, workspace: directory });
  const seed = (name, { parent, lifetime = 'persistent', state = 'running' } = {}) => {
    const agentId = 'member-' + name;
    const taskId = 'task-' + name;
    const requestId = 'request-' + name;
    const record = { agentId, name, ownerId, parentAgentId: parent?.agentId, target: 'codex-cli',
      sessionId: 'session-' + name, workspace: directory, rootWorkspace: directory,
      created: true, createdAt: new Date().toISOString(), lifetime, state,
      task: { taskId, requestId, state: state === 'idle' ? 'completed' : state, message: 'Fixture input',
        startedAt: new Date().toISOString(), reports: [], answers: [],
        dispatches: [{ kind: 'task', requestId, accepted: true, state: state === 'idle' ? 'completed' : 'running' }] } };
    store.insert(record);
    return { ...record, taskKey: store.saveTaskKey(ownerId, agentId, requestId, taskId) };
  };
  const managed = record => ({
    FUTUREAIDE_MANAGED_CLI: '1', FUTUREAIDE_ROSTER_PATH: store.location, FUTUREAIDE_MANAGED_TARGET: record.target,
    FUTUREAIDE_PARENT_AGENT_ID: record.agentId, FUTUREAIDE_PARENT_TASK_ID: record.task.taskId,
    FUTUREAIDE_PARENT_REQUEST_ID: activeManagedRequestId(record.task), FUTUREAIDE_CALLER_OWNER_ID: ownerId,
    FUTUREAIDE_CALLER_WORKSPACE: directory,
  });
  const call = async (record, tool, input) => {
    listener ??= await startHttpService({ port: 0, store, rosterId: store.identity(),
      managedCliTokenFile: tokenFile, management: scopedManagement({ service }) });
    const bridge = createCliCallbackServer({ roster: store.location, agentId: record.agentId,
      taskId: record.task.taskId, requestId: record.task.requestId, target: record.target, configFile,
      env: managed(record), tokenFile, port: listener.port });
    try {
      const result = await bridge.callTool(tool, input);
      return JSON.parse(result.content[0].text);
    } finally {
      await bridge.close();
    }
  };
  const submit = async (record, message) => {
    const receipt = await call(record, 'report_parent', { message, final: true });
    assert.equal(receipt.accepted, true, JSON.stringify(receipt));
    return receipt.submissionId;
  };
  const ready = (record, id) => {
    const current = store.get(record.agentId);
    current.state = 'delivery_pending';
    current.task.state = 'completed';
    assert.equal(store.save(current), true);
    const row = store.submissionsInOrder(record.agentId, record.task.taskId).find(row => row.id === id);
    assert.equal(store.saveSubmissionDelivery(id, { ...row.delivery, state: 'pull_ready' },
      { expected: row.deliveryVersion }), true);
  };
  const row = (member, id) => store.submissionsInOrder(member.agentId, member.task.taskId).find(row => row.id === id);

  const preload = path.join(directory, 'wait-preload.mjs');
  await writeFile(preload, `
    import { execFileSync } from 'node:child_process';
    import { registerHooks } from 'node:module';
    import { RosterStore } from ${JSON.stringify(source('roster-store'))};
    const url = ${JSON.stringify(source('scoped-agents'))};
    globalThis.waitOptions = { startSharedMonitor: async () => true,
      backendAdapters: { 'codex-cli': (${fakeAdapter.toString()})(${JSON.stringify(BACKEND_METHODS)}) } };
    globalThis.raceBeforeClaim = service => {
      if (!process.env.WAIT_RACE) return;
      const { args, agentId, taskKey, change, readerEnv, endReader, releaseId, legacyProof } = JSON.parse(process.env.WAIT_RACE);
      const { WAIT_RACE, ...env } = process.env;
      const receiptChange = change?.startsWith('receipt-');
      let readReceiptBody = false;
      if (receiptChange) {
        const read = service.store.storedReportBody.bind(service.store);
        service.store.storedReportBody = (owner, key, id, options) => {
          const result = read(owner, key, id, options);
          if (key === taskKey && typeof result?.body === 'string') readReceiptBody = true;
          return result;
        };
      }
      const db = service.store.db;
      const exec = db.exec.bind(db);
      db.exec = sql => {
        if (sql === 'BEGIN IMMEDIATE') {
          db.exec = exec;
          if (readerEnv || releaseId) {
            const peer = new RosterStore(service.store.location);
            try {
              if (readerEnv && !peer.reparentAgent(agentId, readerEnv.FUTUREAIDE_PARENT_AGENT_ID)) {
                throw new Error('Fixture reparent failed.');
              }
              if (releaseId) {
                const record = peer.get(agentId);
                record.state = 'delivery_pending';
                record.task.state = 'completed';
                const row = peer.submissionForDelivery(releaseId);
                if (!peer.save(record) || !peer.saveSubmissionDelivery(releaseId, { ...row.delivery, state: 'pull_ready' },
                  { expected: row.deliveryVersion })) throw new Error('Fixture final release failed.');
              }
            } finally { peer.close(); }
          }
          if (args) {
            const result = execFileSync(process.execPath, [...process.execArgv, process.argv[1], ...args],
              { env: { ...env, ...readerEnv }, timeout: 8000, encoding: 'utf8', windowsHide: true });
            if (!JSON.parse(result).events.some(event => event.final && event.delivery === 'delivered')) {
              throw new Error('The competing wait did not sign the final.');
            }
          }
          if (change) {
            const peer = new RosterStore(service.store.location);
            try {
              const before = peer.get(agentId);
              if (receiptChange) {
                if (!readReceiptBody || before || peer.agentStub(agentId) || !peer.resolveTaskKeyAnyOwner(taskKey)?.receipt) {
                  throw new Error('The wait did not read a GC-retained final before taking the write lock.');
                }
                const update = {
                  'receipt-expired': "expiresAt='2000-01-01T00:00:00.000Z'",
                  'receipt-final': "finalSubmissionId='replaced-final'",
                  'receipt-reader': "baseline=json_set(baseline, '$.finalPullAck.callerRequestId', 'replaced-request')",
                }[change];
                if (peer.db.prepare('UPDATE task_keys SET ' + update + ' WHERE key=?').run(taskKey).changes !== 1) {
                  throw new Error('Fixture receipt change failed.');
                }
              } else if (change === 'cleaned' || change === 'gc') {
                if (change === 'gc') {
                  const removed = peer.gcStaleAgents({ idleRetentionMs: 0 });
                  if (!removed.some(item => item.agentId === agentId) || peer.get(agentId) || peer.agentStub(agentId)) {
                    throw new Error('Fixture GC did not remove the persistent member without a stub.');
                  }
                } else if (before) {
                  const parent = peer.get(before.parentAgentId);
                  peer.saveAgentStub({ ...before, rootOwnerId: before.ownerId, agentPath: parent.name + '/' + before.name });
                  peer.remove(before, { deliveredReceipt: true });
                }
                if (!peer.resolveTaskKeyAnyOwner(taskKey)?.receipt) throw new Error('Fixture cleanup did not retain a receipt.');
                if (legacyProof) peer.db.prepare("UPDATE task_keys SET baseline=json_remove(baseline, '$.finalPullAck.callerAgentId', '$.finalPullAck.callerTaskId', '$.finalPullAck.callerRequestId') WHERE key=?").run(taskKey);
                if (endReader) {
                  const reader = peer.get(readerEnv.FUTUREAIDE_PARENT_AGENT_ID);
                  reader.state = 'idle';
                  reader.task.state = 'completed';
                  if (!peer.save(reader)) throw new Error('Fixture reader did not finish.');
                }
              } else if (change === 'reparent') {
                delete before.parentAgentId;
                if (!peer.save(before)) throw new Error('Fixture reparent failed.');
              } else if (change === 'promote-queued') {
                const binding = peer.resolveTaskKey(before.ownerId, taskKey, { readOnly: true });
                if (binding.taskId !== null || !peer.setSupplement(binding.requestId, 'sending')
                    || peer.saveTaskKey(before.ownerId, agentId, binding.requestId, before.task.taskId) !== taskKey) {
                  throw new Error('Fixture queued input binding failed.');
                }
              } else if (change === 'wrong-queued-round') {
                peer.db.prepare('UPDATE task_keys SET task=? WHERE key=?').run('wrong-round', taskKey);
              } else if (change === 'wrong-queued-request') {
                peer.db.prepare('UPDATE task_keys SET request=? WHERE key=?').run('wrong-request', taskKey);
              } else {
                const requestId = 'next-' + before.task.requestId;
                const task = { ...before.task, taskId: requestId, requestId, state: 'running', reports: [],
                  dispatches: [{ requestId, kind: 'task', state: 'running', accepted: true }] };
                if (!peer.replaceTask({ ...before, task, state: 'running' }, before, before.task)) {
                  throw new Error('Fixture round replacement failed.');
                }
                if (change === 'retarget') peer.db.prepare('UPDATE task_keys SET task=? WHERE key=?').run(task.taskId, taskKey);
              }
            } finally { peer.close(); }
          }
        }
        return exec(sql);
      };
    };
    registerHooks({ load(id, context, load) {
      const data = load(id, context);
      if (id !== url) return data;
      return { ...data, source: Buffer.from(data.source).toString().replace(
        'export function createScopedAgents', 'function createRealScopedAgents') + `
      + JSON.stringify(`
        export function createScopedAgents(config, options) {
          const service = createRealScopedAgents(config, { ...options, ...globalThis.waitOptions });
          globalThis.raceBeforeClaim(service);
          return service;
        }
      `) + ` };
    } });
  `);
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    !/^(?:FUTUREAIDE_|ANTIGRAVITY_|CODEX_|CLAUDE_|NODE_OPTIONS$)/i.test(name)));
  async function cli(args, record, race) {
    try {
      const { stdout } = await exec(process.execPath, ['--no-warnings', '--import', pathToFileURL(preload).href,
        path.join(plugin, 'src', 'cli.mjs'), ...args], { cwd: directory, timeout: 12000, windowsHide: true,
        env: { ...env, FUTUREAIDE_CONFIG: configFile, ...(record ? managed(record) : {}),
          ...(race ? { WAIT_RACE: JSON.stringify(race) } : {}) } });
      return { status: 0, result: JSON.parse(stdout) };
    } catch (error) {
      if (error.code !== 1) throw error;
      return { status: 1, result: JSON.parse(error.stderr) };
    }
  }
  const host = { contract: '2.6', [TRUSTED_CALLER]: { source: 'antigravity', conversationId, workspace: directory } };
  return { seed, submit, call, ready, row, cli, store, service, host, managed, failures };
}

const wait = (flag, keys, timeout = '0') => ['wait', '--raw', '--barrier', 'any', flag, keys.join(','), '--timeout', timeout];
const finalEvents = response => {
  assert.equal(response.status, 0, JSON.stringify(response.result));
  return response.result.events.filter(event => event.final);
};

test('managed CLI wait claims a child final through both task-key flags during concurrent cleanup', { timeout: 30000 }, async t => {
  const f = await fixture(t);
  const lead = f.seed('lead');
  for (const flag of ['--task-keys', '--keys']) {
    const child = f.seed('child' + flag, { parent: lead, lifetime: 'once' });
    const question = await f.call(child, 'ask_parent', { message: 'Question before the final' });
    assert.equal(question.accepted, true, JSON.stringify(question));
    const asked = await f.cli(wait('--task-keys', [child.taskKey]), lead);
    assert.equal(asked.status, 0, JSON.stringify(asked.result));
    assert.ok(asked.result.events.some(event => event.type === 'question'));
    const answer = await f.call(lead, 'fac_answer', { name: child.name,
      question_id: submissionRef(question.submissionId), message: 'Answer before the final' });
    assert.ok(answer.taskKey, JSON.stringify(answer));
    const accepted = await f.call(child, 'fac_wait', { timeout_seconds: 0 });
    assert.match(accepted.parentAnswers?.[0]?.message ?? '', /Answer before the final/);
    assert.ok(f.store.get(child.agentId).task.answers.some(answer => answer.dispatched && answer.accepted));
    const message = 'Child finished for ' + flag;
    const id = await f.submit(child, message);
    const args = wait(flag, [child.taskKey]);
    const pending = await f.cli(args, lead);
    assert.equal(finalEvents(pending)[0].advance, false);
    assert.equal(f.row(child, id).delivery.state, 'pending');
    const releaseDuringClaim = flag === '--task-keys';
    if (!releaseDuringClaim) f.ready(child, id);
    const racingArgs = releaseDuringClaim ? wait(flag, [child.taskKey], '4') : args;
    const raced = await f.cli(racingArgs, lead, { args, change: 'cleaned', agentId: child.agentId,
      taskKey: child.taskKey, ...(releaseDuringClaim ? { releaseId: id } : { legacyProof: true }) });
    const [final] = finalEvents(raced);
    assert.equal(final.message, message);
    assert.equal(final.delivery ?? final.type, 'delivered');
    assert.equal(final.advance, undefined);
    assert.equal(raced.result.reason, 'event');
    assert.equal(raced.result.events.some(event => event.type === 'question'), false);
    assert.deepEqual(finalEvents(await f.cli([...args, '--after', raced.result.nextCursor], lead)), []);
  }
  const active = f.seed('active-child', { parent: lead });
  const complete = f.seed('complete-child', { parent: lead });
  const report = await f.submit(complete, 'Final from named selection');
  f.ready(complete, report);
  const result = await f.call(lead, 'fac_wait', { name: [active.name, complete.name], barrier: 'any', timeout_seconds: 0 });
  assert.ok(result.events?.some(event => event.message === 'Final from named selection'), JSON.stringify(result));
});

test('a top-level wait keeps its signed final when GC removes a persistent member without a stub', { timeout: 15000 }, async t => {
  const f = await fixture(t);
  const child = f.seed('gc-member');
  const message = 'Final signed before garbage collection';
  const id = await f.submit(child, message);
  f.ready(child, id);
  const args = [...wait('--task-keys', [child.taskKey]), '--conv', ownerId];
  const raced = await f.cli(args, undefined, { args, agentId: child.agentId, taskKey: child.taskKey, change: 'gc' });
  const [final] = finalEvents(raced);
  assert.equal(final.message, message);
  assert.equal(final.delivery, 'delivered');
  assert.deepEqual(raced.result.events.map(event => event.type), ['final', 'completed']);
  assert.equal(f.store.get(child.agentId), undefined);
  assert.equal(f.store.agentStub(child.agentId), undefined);
  assert.equal(f.store.resolveTaskKey(ownerId, child.taskKey).receipt.finalSubmissionId, id);
  const [fresh] = finalEvents(await f.cli(args));
  assert.equal(fresh.message, message);
  f.store.db.prepare("UPDATE task_keys SET baseline=json_remove(baseline, '$.finalPullAck') WHERE key=?").run(child.taskKey);
  const legacy = f.store.resolveTaskKey(ownerId, child.taskKey);
  assert.equal(legacy.baseline?.finalPullAck, undefined);
  assert.equal(legacy.receipt.finalSubmissionId, id);
  assert.ok(Date.parse(legacy.receipt.expiresAt) > Date.now());
  assert.equal(f.store.storedReportBody(ownerId, child.taskKey, id, { readOnly: true }).body, message);

  const otherConversation = 'other-wait-feedback-fixture';
  const otherOwner = ownerIdForSource('antigravity', otherConversation);
  f.store.saveOwner({ ownerId: otherOwner, source: 'antigravity', conversationId: otherConversation, workspace: f.host[TRUSTED_CALLER].workspace });
  const managed = f.seed('unrelated-reader');
  for (const flags of [['--keys'], ['--task-keys'], ['--task-keys', '--follow-chain']]) {
    const read = [...wait(flags[0], [child.taskKey]), ...flags.slice(1)];
    const [retained] = finalEvents(await f.cli([...read, '--conv', ownerId]));
    assert.equal(retained.type, 'delivered');
    assert.equal(retained.submissionId, id);
    assert.equal(retained.message, message);
    assert.equal(retained.body.submissionId, id);
    const crossOwner = await f.cli([...read, '--conv', otherOwner]);
    assert.equal(crossOwner.status, 1);
    assert.equal(crossOwner.result.code, 'task-receipt-unavailable');
    const denied = await f.cli(read, managed);
    assert.equal(denied.status, 1);
    assert.equal(denied.result.code, 'permission-denied');
  }
});

test('the managed parent dispatch that signed a persistent final can replay it after stubless GC', { timeout: 30000 }, async t => {
  const f = await fixture(t);
  const parent = f.seed('gc-parent');
  const child = f.seed('gc-child', { parent });
  const message = 'Final signed by the original managed dispatch. '.repeat(100);
  const id = await f.submit(child, message);
  f.ready(child, id);
  const args = wait('--task-keys', [child.taskKey]);
  const raced = await f.cli(args, parent, { args, agentId: child.agentId, taskKey: child.taskKey, change: 'gc' });
  const [final] = finalEvents(raced);
  assert.equal(final.message, message);
  assert.equal(final.truncated, undefined);
  assert.equal(final.delivery, 'delivered');
  assert.equal(final.body.submissionId, id);
  assert.equal(f.store.get(child.agentId), undefined);
  assert.equal(f.store.agentStub(child.agentId), undefined);
  const mapping = f.store.resolveTaskKey(ownerId, child.taskKey);
  assert.equal(mapping.ownerId, ownerId);
  assert.equal(mapping.agentId, child.agentId);
  assert.equal(mapping.taskId, child.task.taskId);
  assert.equal(mapping.requestId, child.task.requestId);
  assert.equal(mapping.receipt.finalSubmissionId, id);
  assert.deepEqual(mapping.baseline.finalPullAck, { ownerId, callerAgentId: parent.agentId,
    callerTaskId: parent.task.taskId, callerRequestId: parent.task.requestId });
  const rival = f.seed('gc-rival');
  for (const flags of [['--keys'], ['--task-keys'], ['--task-keys', '--follow-chain']]) {
    const read = [...wait(flags[0], [child.taskKey]), ...flags.slice(1)];
    const [retained] = finalEvents(await f.cli(read, parent));
    assert.equal(retained.type, 'delivered');
    assert.equal(retained.submissionId, id);
    assert.equal(retained.message, message);
    assert.equal(retained.truncated, undefined);
    assert.equal(retained.body.submissionId, id);
    const denied = await f.cli(read, rival);
    assert.equal(denied.status, 1);
    assert.equal(denied.result.code, 'permission-denied');
  }
  const compact = await f.cli(['wait', '--task-keys', child.taskKey, '--timeout', '0'], parent);
  assert.equal(compact.status, 0, JSON.stringify(compact.result));
  assert.equal(compact.result.results[0].message, message);
  const inspect = await f.call(parent, 'fac_inspect', { view: 'report', task_key: child.taskKey });
  assert.equal(inspect.error?.code, 'permission-denied');
});

test('fresh managed raw waits suppress a GC-retained final invalidated after reading its body', { timeout: 30000 }, async t => {
  const f = await fixture(t);
  const parent = f.seed('receipt-race-parent');
  for (const [flag, followChain, change] of [
    ['--keys', false, 'receipt-expired'],
    ['--task-keys', false, 'receipt-final'],
    ['--task-keys', true, 'receipt-expired'],
    ['--task-keys', true, 'receipt-reader'],
  ]) {
    const child = f.seed([flag, followChain, change].join('-'), { parent });
    const message = 'Cached final that must be suppressed: ' + child.name;
    const id = await f.submit(child, message);
    f.ready(child, id);
    const sign = wait('--task-keys', [child.taskKey]);
    assert.equal(finalEvents(await f.cli(sign, parent))[0].message, message);
    assert.ok(f.store.gcStaleAgents({ idleRetentionMs: 0 }).some(member => member.agentId === child.agentId));
    assert.equal(f.store.agentStub(child.agentId), undefined);
    assert.equal(f.store.resolveTaskKey(ownerId, child.taskKey).receipt.finalSubmissionId, id);

    const args = [...wait(flag, [child.taskKey]), ...(followChain ? ['--follow-chain'] : [])];
    const raced = await f.cli(args, parent, { agentId: child.agentId, taskKey: child.taskKey, change });
    assert.equal(JSON.stringify(raced.result).includes(message), false, JSON.stringify({ flag, followChain, change }));
    assert.equal(raced.status, 1, JSON.stringify(raced.result));
    assert.equal(raced.result.code, 'submission-delivery-changed');
    assert.equal(raced.result.retryable, true);
  }
});

test('a managed parent with a different request in the same task cannot replay its previous final', { timeout: 20000 }, async t => {
  const f = await fixture(t);
  const parent = f.seed('dispatch-parent');
  const child = f.seed('dispatch-child', { parent });
  const message = 'Final for the first parent dispatch';
  const id = await f.submit(child, message);
  f.ready(child, id);
  const args = wait('--task-keys', [child.taskKey]);
  assert.equal(finalEvents(await f.cli(args, parent))[0].message, message);
  assert.deepEqual(f.row(child, id).delivery.pullAck, { ownerId, callerAgentId: parent.agentId,
    callerTaskId: parent.task.taskId, callerRequestId: parent.task.requestId });
  assert.equal(finalEvents(await f.cli(args, parent))[0].message, message);

  const next = f.store.get(parent.agentId);
  next.task.dispatches.push({ requestId: 'next-parent-request', kind: 'supplement', state: 'running', accepted: true });
  assert.equal(f.store.save(next, { dispatch: true }), true);
  assert.equal(f.store.get(parent.agentId).task.taskId, parent.task.taskId);
  assert.equal(activeManagedRequestId(f.store.get(parent.agentId).task), 'next-parent-request');
  for (const flags of [[], ['--follow-chain']]) {
    const active = await f.cli([...args, ...flags], next);
    assert.deepEqual(finalEvents(active), []);
    assert.equal(JSON.stringify(active.result).includes(message), false);
  }
  assert.ok(f.store.gcStaleAgents({ idleRetentionMs: 0 }).some(member => member.agentId === child.agentId));
  for (const flags of [[], ['--follow-chain']]) {
    const archived = await f.cli([...args, ...flags], next);
    assert.equal(archived.status, 1);
    assert.equal(archived.result.code, 'permission-denied');
  }
});

test('both managed key flags return a failed round without replaying its old question', { timeout: 20000 }, async t => {
  const f = await fixture(t);
  const lead = f.seed('lead');
  const child = f.seed('failing-child', { parent: lead });
  const question = await f.call(child, 'ask_parent', { message: 'Question before backend failure' });
  assert.equal(question.accepted, true, JSON.stringify(question));
  await f.service.poll(child.agentId);
  assert.equal(f.row(child, question.submissionId).delivery.state, 'pull_ready');
  f.failures.add(child.agentId);
  await f.service.poll(child.agentId);
  assert.equal(f.store.get(child.agentId).task.state, 'failed');
  assert.equal(f.row(child, question.submissionId).delivery.state, 'pull_ready');
  for (const flag of ['--keys', '--task-keys']) {
    const args = wait(flag, [child.taskKey]);
    const failed = await f.cli(args, lead);
    assert.equal(failed.status, 0, JSON.stringify(failed.result));
    assert.deepEqual(failed.result.events.map(event => event.type), ['failed']);
    const resumed = await f.cli([...args, '--after', failed.result.nextCursor], lead);
    assert.equal(resumed.status, 0, JSON.stringify(resumed.result));
    assert.deepEqual(resumed.result.events, []);
  }
  const pending = f.seed('pending-final', { parent: lead });
  await f.submit(pending, 'A final awaiting the tree');
  const waiting = await f.cli(wait('--keys', [pending.taskKey], '1'), lead);
  assert.equal(waiting.status, 0, JSON.stringify(waiting.result));
  assert.equal(waiting.result.timedOut, true);
  assert.ok(waiting.result.events.some(event => event.type === 'final' && event.pendingRelease));
  assert.ok(waiting.result.events.every(event => event.advance === false));
});

test('a top-level wait drops a final claimed and archived by a new reader in the same owner', { timeout: 20000 }, async t => {
  const f = await fixture(t);
  for (const endReader of [false, true]) {
    const parent = f.seed('new-parent-' + endReader);
    const child = f.seed('moving-child-' + endReader, { lifetime: 'once' });
    if (!endReader) {
      const ask = await f.call(child, 'ask_parent', { message: 'Only the old question is eligible in the first batch' });
      assert.equal(ask.accepted, true, JSON.stringify(ask));
      const answer = await f.service.answer({ name: child.name, questionId: submissionRef(ask.submissionId),
        message: 'Answer from the original recipient' }, f.host);
      assert.equal(answer.answered, true, JSON.stringify(answer));
      const childWait = await f.call(child, 'fac_wait', { timeout_seconds: 0 });
      assert.match(childWait.parentAnswers?.[0]?.message ?? '', /Answer from the original recipient/);
    }
    const message = 'Final for the new reader';
    const id = await f.submit(child, message);
    if (endReader) f.ready(child, id);
    const args = wait('--task-keys', [child.taskKey]);
    const root = [...args, '--conv', ownerId];
    if (!endReader) {
      const preview = await f.cli(root);
      assert.equal(preview.status, 0, JSON.stringify(preview.result));
      assert.deepEqual(preview.result.events.filter(event => event.advance !== false).map(event => event.type), ['question']);
      assert.ok(preview.result.events.some(event => event.type === 'final' && event.advance === false));
    }
    const raced = await f.cli(root, undefined, { args, agentId: child.agentId, taskKey: child.taskKey,
      change: 'cleaned', readerEnv: f.managed(parent), endReader, ...(!endReader ? { releaseId: id } : {}) });
    assert.deepEqual(finalEvents(raced), []);
    assert.deepEqual(raced.result.events, []);
    assert.deepEqual(raced.result.items, []);
    assert.equal(f.store.resolveTaskKey(ownerId, child.taskKey).receipt.finalSubmissionId, id);
    for (const flags of [[], ['--follow-chain']]) {
      const fresh = await f.cli([...root, ...flags]);
      assert.deepEqual(finalEvents(fresh), []);
      assert.deepEqual(fresh.result.items, []);
    }
    const history = await f.service.inspect({ view: 'report', task_key: child.taskKey, submission_ref: submissionRef(id) }, f.host);
    assert.equal(history.text, message);
    if (!endReader) {
      const [parentFinal] = finalEvents(await f.cli([...args, '--follow-chain'], parent));
      assert.equal(parentFinal.submissionId, id);
      assert.equal(parentFinal.body.taskKey, child.taskKey);
    }
  }
});

test('raw any-barrier wait recovers the first of two persistent continuation finals from its original cursor', { timeout: 30000 }, async t => {
  const f = await fixture(t);
  async function continuation(name) {
    const original = f.seed(name, { state: 'idle' });
    const result = await f.service.send({ name, message: 'Continue ' + name }, f.host);
    assert.ok(result.taskKey && result.taskKey !== original.taskKey, JSON.stringify(result));
    await f.service.poll(original.agentId);
    const record = f.store.get(original.agentId);
    assert.notEqual(record.task.taskId, original.task.taskId);
    return { ...record, taskKey: result.taskKey };
  }
  const first = await continuation('first');
  const second = await continuation('second');
  const hostWait = keys => [...wait('--task-keys', keys), '--conv', ownerId];
  const keys = [first.taskKey, second.taskKey];
  const initial = await f.cli(hostWait(keys));
  assert.deepEqual(finalEvents(initial), []);
  const message = 'First continuation completed';
  const id = await f.submit(first, message);
  f.ready(first, id);
  const args = [...wait('--task-keys', keys, '4'), '--conv', ownerId, '--after', initial.result.nextCursor];
  const raced = await f.cli(args, undefined, { args: hostWait([first.taskKey]), change: 'replace', agentId: first.agentId });
  const [final] = finalEvents(raced);
  assert.equal(final.message, message);
  assert.equal(final.taskKey, first.taskKey);
  assert.equal(final.delivery, 'delivered');
  assert.equal(raced.result.timedOut, false);
  assert.equal(f.row(first, id).delivery.pullAck.ownerId, ownerId);
  assert.equal(f.store.get(second.agentId).task.state, 'running');
  assert.deepEqual(finalEvents(await f.cli([...hostWait(keys), '--after', raced.result.nextCursor])), []);
});

test('a changed managed scope or task-key round cannot claim the previously selected final', { timeout: 30000 }, async t => {
  const f = await fixture(t);
  const lead = f.seed('lead');
  const rival = f.seed('rival');
  for (const change of ['reparent', 'retarget']) {
    const child = f.seed(change, { parent: lead });
    const id = await f.submit(child, 'Private final');
    f.ready(child, id);
    const args = wait('--task-keys', [child.taskKey]);
    const denied = await f.cli(args, rival);
    assert.equal(denied.status, 1);
    assert.equal(denied.result.code, 'permission-denied');
    const raced = await f.cli(args, lead, { agentId: child.agentId, taskKey: child.taskKey,
      ...(change === 'retarget' ? { args } : {}), change });
    assert.equal(raced.status, 1, JSON.stringify(raced.result));
    assert.ok(['permission-denied', 'task-receipt-unavailable', 'submission-delivery-changed'].includes(raced.result.code));
    if (change === 'reparent') assert.equal(f.row(child, id).delivery.state, 'pull_ready');
  }
});

test('a queued input cursor keeps its original round when the request is bound during the wait', { timeout: 30000 }, async t => {
  const f = await fixture(t);
  for (const change of [undefined, 'promote-queued', 'wrong-queued-round', 'wrong-queued-request']) {
    const member = f.seed(change ?? 'still-queued');
    const receipt = await f.service.send({ name: member.name, message: 'Queued input', mode: 'queue', surface: 'v2.5' },
      { ...f.host, contract: undefined });
    const mapping = f.store.resolveTaskKey(ownerId, receipt.taskKey, { readOnly: true });
    assert.equal(mapping.taskId, null);
    const args = ['wait', ...Array.from(receipt.wakeCmd.matchAll(/"([^"]*)"|(\S+)/g), match => match[1] ?? match[2]).slice(1),
      '--raw', '--timeout', '0'];
    const cursorIndex = args.indexOf('--after') + 1;
    assert.ok(cursorIndex > 0);
    if (!change) {
      // Exercise the cursor issued before the input request was included in the binding.
      const parsed = JSON.parse(Buffer.from(args[cursorIndex].split('.')[0], 'base64url'));
      assert.equal(parsed.bindings[0].task, null);
      assert.equal(parsed.positions[0].input, true);
      delete parsed.bindings[0].request;
      const encoded = Buffer.from(JSON.stringify(parsed)).toString('base64url');
      const signature = createHmac('sha256', f.store.waitCursorKey()).update(encoded).digest('base64url');
      args[cursorIndex] = encoded + '.' + signature;
      const initial = await f.cli(args);
      assert.equal(initial.status, 0, JSON.stringify(initial.result));
      assert.equal(initial.result.timedOut, true);
      args[cursorIndex] = initial.result.nextCursor;
    }
    const question = await f.call(member, 'ask_parent', { message: 'Question after queueing' });
    assert.equal(question.accepted, true, JSON.stringify(question));
    const raced = await f.cli(args, undefined, change && { change, agentId: member.agentId, taskKey: receipt.taskKey });
    if (change?.startsWith('wrong-')) {
      assert.equal(raced.status, 1, JSON.stringify(raced.result));
      assert.equal(raced.result.code, 'submission-delivery-changed');
      assert.equal(f.row(member, question.submissionId).delivery.state, 'pending');
    } else {
      assert.equal(raced.status, 0, JSON.stringify(raced.result));
      assert.deepEqual(raced.result.events.map(event => [event.type, event.taskKey, event.message]),
        [['question', receipt.taskKey, 'Question after queueing']]);
      assert.equal(f.row(member, question.submissionId).delivery.state, 'delivered');
      assert.equal(f.store.resolveTaskKey(ownerId, receipt.taskKey).taskId, change ? member.task.taskId : null);
    }
  }
});

async function windowsGateProbe(directory) {
  const preload = path.join(directory, 'no-scratch.mjs');
  await writeFile(preload, "import fs from 'node:fs';\nfs.mkdtempSync = () => { throw new Error('Gate reached scratch creation'); };\n");
  const { NODE_TEST_CONTEXT, ...env } = process.env;
  return (executionParent, evidenceParent) => {
    const started = performance.now();
    const probe = spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, '--test', '--test-reporter=tap',
      '--test-name-pattern=^R01', 'tests/v25-release-gates.test.mjs'], { cwd: plugin, timeout: 3500,
      windowsHide: true, encoding: 'utf8', env: { ...env,
        FA_V25_EXECUTION_TMP: executionParent, FA_V25_EVIDENCE_DIR: evidenceParent } });
    const elapsed = Math.round(performance.now() - started);
    assert.ifError(probe.error);
    assert.equal(probe.status, 1, probe.stdout + probe.stderr);
    assert.match(probe.stdout, /hookFailed/);
    assert.doesNotMatch(probe.stdout, /Candidate .*frozen/);
    return { output: probe.stdout, elapsed };
  };
}

test('Windows release gate rejects a resolved system-drive path in before', {
  skip: process.platform !== 'win32' || !hasInternalHarness, timeout: 10000,
}, async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'g-'));
  const systemVolume = path.parse(process.env.SystemRoot).root;
  const systemAlias = path.join(directory, 'system');
  t.after(async () => {
    await unlink(systemAlias).catch(error => { if (error.code !== 'ENOENT') throw error; });
    await rm(directory, { recursive: true, force: true });
  });
  await symlink(systemVolume, systemAlias, 'junction');
  const probe = await windowsGateProbe(directory);
  for (const [variable, execution, evidence] of [
    ['FA_V25_EXECUTION_TMP', systemAlias, directory],
    ['FA_V25_EVIDENCE_DIR', directory, systemAlias],
  ]) {
    const { output, elapsed } = probe(execution, evidence);
    assert.match(output, /FA_V25_EXECUTION_TMP.*FA_V25_EVIDENCE_DIR.*non-system drive/);
    assert.doesNotMatch(output, /Gate reached scratch creation/);
    t.diagnostic(variable + ' rejected in ' + elapsed + ' ms');
  }
});

test('Windows release gate checks the resolved evidence path against the frozen fixture budget', {
  skip: process.platform !== 'win32' || !hasInternalHarness, timeout: 10000,
}, async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'g-'));
  const alias = path.join(directory, 'evidence');
  t.after(async () => {
    await unlink(alias).catch(error => { if (error.code !== 'ENOENT') throw error; });
    await rm(directory, { recursive: true, force: true });
  });
  const resolved = await realpath(directory);
  const fixtureSuffix = path.join('fa-v25-XXXXXX', 'frozen-\u5939\u5177', 'plugins', 'futureaide-control',
    '.runtime', 'tests', 'board-devpage-XXXXXX');
  const evidenceAt = length => path.join(resolved, 'e'.repeat(length - resolved.length - fixtureSuffix.length - 2));
  const boundary = evidenceAt(247);
  const tooLong = evidenceAt(248);
  await mkdir(boundary);
  await mkdir(tooLong);
  await symlink(tooLong, alias, 'junction');
  const probe = await windowsGateProbe(directory);
  const rejected = probe(directory, alias);
  assert.match(rejected.output, /evidence fixture directory is 248 characters.*limit is 247/);
  assert.match(rejected.output, /FA_V25_EXECUTION_TMP.*FA_V25_EVIDENCE_DIR.*non-system drive/);
  assert.doesNotMatch(rejected.output, /Gate reached scratch creation/);
  const accepted = probe(directory, boundary);
  assert.match(accepted.output, /Gate reached scratch creation/);
  t.diagnostic('Evidence fixture at 248/247 characters rejected/passed preflight in '
    + rejected.elapsed + '/' + accepted.elapsed + ' ms');
});

async function managedFixture(t) {
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), 'fa-fixes-')));
  const store = new RosterStore(path.join(workspace, 'roster.sqlite'));
  const dispatches = [];
  const model = { provider: 'fixture', model: 'fixture-model' };
  const running = new Map();
  const backendAnswers = new Map();
  const adapter = (_record, { load, readParentSubmissions }) => ({
    requiredMethods: BACKEND_METHODS,
    probe: async () => ({ identity: { application: 'codex-cli' }, methods: BACKEND_METHODS,
      treeProtocol: 1, reportProtocol: 1 }),
    create: async () => ({ sessionId: load().sessionId, modelRequestsStarted: 0 }),
    beginTask: async () => ({ treeProtocol: 1, reportProtocol: 1, throughSeq: 0 }),
    cursor: async () => ({ throughSeq: 0 }),
    model: async () => model,
    selectModel: async () => model,
    models: async () => ({ groups: [{ id: model.provider, models: [{ id: model.model, reasoningEfforts: ['low', 'medium', 'high'] }] }],
      default: model, routableProviders: [model.provider] }),
    history: async () => ({ messages: [], hasMore: false }),
    observe: async () => {
      const record = load();
      const active = running.has(record.agentId);
      const { questions, reports } = await readParentSubmissions();
      return { sessionId: record.sessionId, taskId: record.task?.taskId, running: active, throughSeq: 0,
        reports, questions, changes: [], tree: { running: active, settled: !active,
          nodes: [{ sessionId: record.sessionId, status: active ? 'running' : 'idle' }] } };
    },
    deliver: async input => {
      const record = load();
      dispatches.push({ name: record.name, message: input.message });
      running.set(record.agentId, input.requestId);
      return { accepted: true, status: 'accepted', delivery: 'new-turn', turnId: input.requestId, afterSeq: 0 };
    },
    receipt: async () => undefined,
    turn: async () => ({ state: running.has(load().agentId) ? 'running' : 'ended', correlation: 'request-id' }),
    answer: async input => {
      const { agentId, task } = load();
      const value = backendAnswers.get(agentId) ?? { taskId: task.taskId, answers: {}, answered: [] };
      return answerCliQuestions(input, { value, load, submissions: readParentSubmissions,
        save: saved => backendAnswers.set(agentId, saved) });
    },
    cancel: async () => ({ cancelRequested: true }),
    destroy: async () => ({ destroyed: true }),
  });
  const service = createScopedAgents({
    workspace, stateDirectory: workspace, disabledTargets: ['codex-desktop', 'dsh'],
  }, { store, backendAdapters: { 'codex-cli': adapter }, startSharedMonitor: async () => true });
  const clients = [];
  const bridges = [];
  let listener;
  t.after(async () => {
    try {
      await Promise.all(clients.map(client => client.close()));
      await Promise.all(bridges.map(bridge => bridge.close()));
      await listener?.close();
      await service.drainPolls();
    } finally {
      service.close();
      await rm(workspace, { recursive: true, force: true, maxRetries: 4 });
    }
  });
  listener = await startReportService({ store, port: 0, management: scopedManagement({ service }) });
  const { token } = JSON.parse(await readFile(listener.managedCliTokenFile, 'utf8'));
  const seed = (agentId, name, ownerId, parentAgentId) => {
    const taskId = `task-${agentId}`;
    const requestId = `request-${agentId}`;
    const record = { agentId, name, ownerId, parentAgentId, workspace, target: 'codex-cli',
      sessionId: `session-${agentId}`, lifetime: 'persistent', state: 'running', created: true,
      task: { taskId, requestId, state: 'running', reports: [], answers: [],
        dispatches: [{ kind: 'task', requestId, accepted: true, state: 'running' }] } };
    store.insert(record);
    return record;
  };
  const connect = async (record, { direct = false } = {}) => {
    const client = new Client({ name: 'managed-regression', version: '1.0.0' });
    clients.push(client);
    if (direct) {
      await client.connect(new StreamableHTTPClientTransport(new URL(listener.url), { requestInit: { headers: {
        ...currentContractHeaders,
        authorization: `Bearer ${token}`, 'x-futureaide-caller': 'managed-cli', 'x-futureaide-roster-id': store.identity(),
        'x-futureaide-agent-id': record.agentId, 'x-futureaide-task-id': record.task.taskId,
        'x-futureaide-request-id': activeManagedRequestId(record.task), 'x-futureaide-target': record.target,
      } } }));
      return client;
    }
    const bridge = createCliCallbackServer({ roster: store.location, token, port: listener.port,
      agentId: record.agentId, taskId: record.task.taskId, requestId: activeManagedRequestId(record.task),
      target: record.target, env: { FUTUREAIDE_MANAGED_CLI: '1' } });
    bridges.push(bridge);
    const [left, right] = InMemoryTransport.createLinkedPair();
    await bridge.server.connect(left);
    await client.connect(right);
    return client;
  };
  return { store, seed, connect, dispatches, service, backendAnswers };
}

async function call(client, name, args) {
  const result = await client.callTool({ name, arguments: args });
  return JSON.parse(result.content[0].text);
}

test('managed MCP discovers run and answer and round-trips dispatch, wait and question arguments', { timeout: 20000 }, async t => {
  const { store, seed, connect, dispatches, service, backendAnswers } = await managedFixture(t);
  const parentRecord = seed('agent-parent', 'parent', 'owner-parent');
  const parent = await connect(parentRecord);
  const loopback = await connect(parentRecord, { direct: true });
  const { tools } = await parent.listTools();
  const schema = (name, directory = tools) => {
    const tool = directory.find(entry => entry.name === name);
    assert.ok(tool, `Expected ${name} in the managed MCP tool directory`);
    return tool.inputSchema;
  };
  const names = ['first', 'second', 'third'];
  const tasks = names.map(name => ({ name, message: `Do ${name}` }));
  const receipt = await call(parent, 'fac_run', { tasks, target: 'codex-cli', lifetime: 'persistent', mode: 'queue' });
  assert.deepEqual(receipt.items?.map(({ name }) => name), names, JSON.stringify(receipt));
  assert.ok(receipt.items.every(item => item.taskKey && !item.error), JSON.stringify(receipt));
  for (const name of names) await service.poll(store.named('owner-parent', name).agentId);
  assert.deepEqual(dispatches.map(entry => entry.name).sort(), names);
  const selection = { name: names, barrier: 'any', timeout_seconds: 0 };
  const wait = await call(parent, 'fac_wait', selection);
  assert.equal(wait.error, undefined, JSON.stringify(wait));
  assert.equal(wait.timedOut, true, JSON.stringify(wait));

  const child = store.named('owner-parent', 'second');
  const worker = await connect(child);
  const ask = await call(worker, 'ask_parent', { message: 'Which option?' });
  assert.equal(ask.accepted, true, JSON.stringify(ask));
  const notice = await call(parent, 'fac_wait', selection);
  assert.ok(notice.events?.some(event => event.name === 'second' && event.message === 'Which option?'), JSON.stringify(notice));
  const answer = await call(parent, 'fac_answer', { name: 'second', message: 'Use the first option.' });
  assert.ok(answer.taskKey && !answer.error, JSON.stringify(answer));
  const saved = store.get(child.agentId).task.answers;
  assert.ok(saved.some(item => item.message === 'Use the first option.'), JSON.stringify(saved));
  assert.match(Object.values(backendAnswers.get(child.agentId).answers)[0].continuation, /Use the first option\./);
  const received = await call(worker, 'fac_wait', { timeout_seconds: 0 });
  assert.match(received.parentAnswers?.[0]?.message ?? '', /Use the first option\./, JSON.stringify(received));

  const run = schema('fac_run');
  assert.deepEqual(schema('fac_run', (await loopback.listTools()).tools), run);
  for (const key of ['oneOf', 'anyOf', 'not']) assert.equal(Object.hasOwn(run, key), false, key);
  assert.deepEqual(run.properties.mode.enum, ['steer', 'queue', 'urgent']);
  assert.equal(run.properties.baseSha.type, 'string');
  const uppercaseSha = 'AB12'.repeat(10);
  const baseShaPattern = new RegExp(run.properties.baseSha.pattern);
  assert.match(uppercaseSha, baseShaPattern);
  assert.match('CD34'.repeat(16), baseShaPattern);
  assert.deepEqual(run.properties.lifetime.enum, ['once', 'persistent']);
  assert.deepEqual(run.properties.target.enum, ['codex-cli', 'claude-cli', 'agy-cli']);
  assert.deepEqual(run.properties.tasks.items.required, ['name', 'message']);
  assert.deepEqual(schema('fac_wait').properties.name.anyOf.map(field => field.type), ['string', 'array']);
  assert.deepEqual(Object.keys(schema('fac_answer').properties), ['name', 'message', 'question_id']);
  for (const [client, suffix] of [[parent, 'bridge'], [loopback, 'loopback']]) {
    for (const args of [
      { ...tasks[0], mode: 'unknown' }, { ...tasks[0], baseSha: 'abc' }, { ...tasks[0], tasks },
      { ...tasks[0], target: 'codex-desktop' },
      { tasks: [{ ...tasks[0], target: 'codex-desktop', timeout_minutes: 15 }] },
    ]) {
      const invalid = await call(client, 'fac_run', args);
      assert.equal(invalid.error?.code, 'invalid-arguments', JSON.stringify(invalid));
    }
    const cached = await call(client, 'fac_run', {
      role: 'cached-batch-default', client: 'codex-cli',
      tasks: [{ role: `cached-${suffix}`, timeout_minutes: 15, message: 'Run' }],
    });
    assert.deepEqual(cached.items?.map(item => item.name), [`cached-${suffix}`], JSON.stringify(cached));
    assert.ok(cached.items[0].taskKey && !cached.items[0].error, JSON.stringify(cached));
  }
  const invalidBase = await call(parent, 'fac_run', {
    name: 'invalid-base', message: 'Run', target: 'codex-cli', worktree: false, baseSha: uppercaseSha,
  });
  assert.equal(invalidBase.error?.code, 'invalid-base-sha', JSON.stringify(invalidBase));
});

test('managed dispatch scopes a bare name across live and archived branches', { timeout: 20000 }, async t => {
  const { store, seed, connect } = await managedFixture(t);
  const root = seed('agent-root', 'root', 'owner-root');
  const first = seed('agent-first', 'first', 'owner-first', root.agentId);
  const second = seed('agent-second', 'second', 'owner-second', root.agentId);
  const member = seed('agent-worker-x', 'worker-x', first.ownerId, first.agentId);
  store.saveAgentStub({ ...member, agentId: 'agent-archived-worker', rootOwnerId: root.ownerId,
    agentPath: 'root/first/worker-x' });
  const client = await connect(second);
  const params = { target: 'codex-cli', lifetime: 'persistent', message: 'Start work.' };
  const rejected = await call(client, 'fac_run', { ...params, name: 'root/first/worker-x' });
  assert.equal(rejected.error?.code, 'permission-denied', JSON.stringify(rejected));
  const created = await call(client, 'fac_run', { ...params, name: 'worker-x' });
  assert.ok(created.taskKey, JSON.stringify(created));
  assert.equal(store.named(second.ownerId, 'worker-x').parentAgentId, second.agentId);
  assert.equal(store.named(first.ownerId, 'worker-x').agentId, member.agentId);

  store.saveAgentStub({ ...member, name: 'retired', ownerId: second.ownerId, agentId: 'agent-retired',
    rootOwnerId: root.ownerId, agentPath: 'root/first/retired' });
  const retired = await call(client, 'fac_run', { ...params, name: 'retired' });
  assert.ok(retired.taskKey, JSON.stringify(retired));
  assert.equal(store.named(second.ownerId, 'retired').parentAgentId, second.agentId);

  seed('agent-conflict', 'taken', second.ownerId, first.agentId);
  const conflict = await call(client, 'fac_run', { ...params, name: 'taken' });
  assert.deepEqual(conflict.error, { code: 'permission-denied', message: 'This member name is already in use. Choose a new name.' });
});

test('a saved Codex provider error gives the same repair action in both compact waits', () => {
  const failure = { code: 'codex-cli-exit-nonzero', message: 'thread/resume: modelProviderNotConfigured (-32600)',
    action: 'Resume the member to retry.' };
  const normalized = taskFailureError(failure, 'persistent');
  assert.equal(normalized.code, 'codex-cli-resume-provider-unavailable');
  assert.equal(normalized.message, 'The saved Codex thread’s model provider is unavailable in the current configuration.');
  assert.match(normalized.action, /new `name`/);
  assert.match(normalized.action, /codex login status.*provider configuration/);
  const item = { name: 'worker', state: 'failed', lifetime: 'persistent', error: failure };
  const snapshot = { items: [item] };
  const streamed = { ...snapshot, events: [{ name: 'worker', type: 'failed', error: failure }] };
  for (const compact of [compactWait, compactCurrentWait]) {
    for (const result of [snapshot, streamed]) {
      const view = compact(result);
      assert.deepEqual(view.events, [{ name: 'worker', type: 'failed', taskKey: null, error: normalized }]);
      assert.doesNotMatch(JSON.stringify(view), /Resume the member to retry/);
    }
    assert.deepEqual(compact({ ...snapshot, events: [] }).events, []);
  }
});
