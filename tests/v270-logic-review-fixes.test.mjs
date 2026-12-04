import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setImmediate, setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { buildAgyCliArgs, readAgyCliModels } from '../src/agy-cli-runner.mjs';
import { ownerIdForSource, TRUSTED_CALLER } from '../src/calling-context.mjs';
import { CLAUDE_TURN_FILES, cancelClaudeTurn } from '../src/claude-cli-runner.mjs';
import { CODEX_TURN_FILES, cancelCodexTurn, readProcessIdentities } from '../src/codex-cli-runner.mjs';
import { loadConfig } from '../src/config.mjs';
import { restrictManagedBoard, verifyManagedCaller } from '../src/managed-cli-policy.mjs';
import { registerScopedTools } from '../src/mcp-server.mjs';
import { filterModelCatalog } from '../src/model-selection.mjs';
import { isProcessAlive, killVerifiedProcessTree } from '../src/process-cage.mjs';
import { RosterStore } from '../src/roster-store.mjs';
import { createScopedAgents } from '../src/scoped-agents.mjs';
import { createScopedDispatch } from '../src/scoped-dispatch.mjs';
import {
  CURRENT_CONTRACT, currentAnswerSchema, currentTeamSchema, forwardCall, inspectSchema, listSchema,
  publicTool, requiresContractDiscovery, teamSchema,
} from '../src/tool-contract.mjs';

const board = { name: 'futureaide_board' };
const runFile = promisify(execFile);

for (const [files, cancelTurn] of [
  [CODEX_TURN_FILES, cancelCodexTurn],
  [CLAUDE_TURN_FILES, cancelClaudeTurn],
]) {
  for (const state of ['running', 'ended']) {
    for (const reused of [false, true]) {
      test(`${cancelTurn.name} (${state}) rechecks a ${reused ? 'reused' : 'still-owned'} CLI pid`, async t => {
        const directory = await mkdtemp(path.join(tmpdir(), 'v270-cancel-'));
        t.after(() => rm(directory, { recursive: true, force: true }));
        const workerPid = 1234;
        const cliPid = 1235;
        const requestId = 'cancel-regression-request';
        await writeFile(path.join(directory, files.turn), JSON.stringify({ requestId, workerPid }));
        await writeFile(path.join(directory, files.state), JSON.stringify({ requestId, pid: cliPid, state }));

        const identities = new Map([
          [workerPid, { ok: true, text: `node worker.mjs --turn "${directory}"` }],
          [cliPid, { ok: true, text: `cli --request ${requestId}` }],
        ]);
        const checked = [];
        const killed = [];
        const result = await cancelTurn(directory, {
          isAlive: pid => identities.has(pid),
          commandLines: async pids => {
            checked.push(pids);
            return new Map(pids.map(pid => [pid, identities.get(pid)]));
          },
          killTree: async pid => {
            killed.push(pid);
            identities.delete(pid);
            if (pid === workerPid && reused) {
              await setImmediate();
              identities.set(cliPid, { ok: true, text: 'unrelated-program' });
            }
          },
        });

        assert.deepEqual(killed, reused ? [workerPid] : [workerPid, cliPid]);
        assert.deepEqual(checked, [[workerPid, cliPid], [cliPid]]);
        assert.equal(result.ok, true);
        assert.equal(result.stopped, true);
        assert.deepEqual(result.remaining, []);
        assert.deepEqual(result.reusedPids, reused ? [cliPid] : []);
        assert.equal(identities.has(cliPid), reused);
      });
    }
  }
}

for (const state of ['running', 'completed', 'ended']) {
  for (const exitAt of ['initial scan', 'worker termination', 'last liveness sample']) {
    test(`cancelCodexTurn (${state}) ignores a PID reused after ${exitAt}`, async t => {
      const directory = await mkdtemp(path.join(tmpdir(), 'v270-cancel-'));
      t.after(() => rm(directory, { recursive: true, force: true }));
      const workerPid = 201;
      const cliPid = 202;
      const requestId = 'cancel-regression-request';
      await writeFile(path.join(directory, CODEX_TURN_FILES.turn), JSON.stringify({ requestId, workerPid }));
      await writeFile(path.join(directory, CODEX_TURN_FILES.state), JSON.stringify({ requestId, pid: cliPid, state }));

      const identities = new Map([[workerPid, { ok: true, text: `worker --turn "${directory}"` }]]);
      if (exitAt !== 'initial scan') identities.set(cliPid, { ok: true, text: `codex --request ${requestId}` });
      const replacement = { ok: true, text: 'unrelated-program' };
      const killed = [];
      const result = await cancelCodexTurn(directory, {
        isAlive: pid => identities.has(pid),
        commandLines: async pids => new Map(pids.map(pid => [pid, identities.get(pid)])),
        killTree: async pid => {
          killed.push(pid);
          if (pid === workerPid && exitAt === 'worker termination') identities.delete(cliPid);
          if (pid !== cliPid || exitAt !== 'last liveness sample') identities.delete(pid);
        },
        killCage: async () => {
          identities.set(cliPid, replacement);
          return { ok: true };
        },
        confirmMs: 0,
      });

      assert.equal(result.ok, true);
      assert.equal(result.stopped, true);
      assert.deepEqual(result.remaining, []);
      assert.deepEqual(result.reusedPids, [cliPid]);
      assert.deepEqual(killed, exitAt === 'last liveness sample' ? [workerPid, cliPid] : [workerPid]);
      assert.equal(identities.get(cliPid), replacement);
    });
  }
}

for (const state of ['running', 'ended']) {
  test(`cancelCodexTurn (${state}) spares a same-session PID replacement during the cage sweep`, async t => {
    const directory = await mkdtemp(path.join(tmpdir(), 'v270-cancel-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const cliPid = 202;
    const requestId = 'cancel-regression-request';
    const sessionId = 'cancel-regression-session';
    await writeFile(path.join(directory, CODEX_TURN_FILES.turn), JSON.stringify({ requestId, sessionId }));
    await writeFile(path.join(directory, CODEX_TURN_FILES.state), JSON.stringify({ requestId, sessionId, pid: cliPid, state }));

    const initial = {
      ok: true,
      text: `codex --request ${requestId} --session ${sessionId}`,
      creationDate: '2026-12-02T12:00:00.000Z',
    };
    let identity = initial;
    const checked = [];
    const killed = [];
    const result = await cancelCodexTurn(directory, {
      isAlive: pid => pid === cliPid,
      commandLines: async pids => {
        checked.push(pids);
        return new Map([[cliPid, identity]]);
      },
      killTree: async pid => { killed.push([pid, identity]); },
      killCage: async ({ sessionId: sweepSession }) => {
        assert.equal(sweepSession, sessionId);
        identity = { ...initial, creationDate: '2026-12-02T12:00:00.100Z' };
        return { ok: true };
      },
      confirmMs: 0,
    });

    assert.equal(result.ok, true);
    assert.equal(result.stopped, true);
    assert.deepEqual(result.remaining, []);
    assert.deepEqual(result.reusedPids, [cliPid]);
    assert.deepEqual(checked, [[cliPid], [cliPid]]);
    assert.deepEqual(killed, [[cliPid, initial]]);
  });
}

test('killVerifiedProcessTree checks Windows identity before terminating the root and descendant',
  { skip: process.platform !== 'win32', timeout: 30000 }, async t => {
    const runId = 'verified-kill-owned-child';
    const childScript = [
      'const { spawn } = require("node:child_process");',
      'const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore", windowsHide: true });',
      'process.once("disconnect", () => { child.kill("SIGKILL"); process.exit(); });',
      'process.send(child.pid);',
    ].join('\n');
    const child = spawn(process.execPath, ['-e', childScript, '--', runId], {
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true,
    });
    const exited = once(child, 'exit');
    t.after(async () => {
      if (child.connected) child.disconnect();
      await exited;
    });
    const [descendantPid] = await once(child, 'message');
    assert.equal(isProcessAlive(descendantPid), true);
    const { creationDate } = (await readProcessIdentities([child.pid])).get(child.pid) ?? {};
    assert.ok(creationDate, 'CIM reports the creation time of the spawned process');

    const wrongDate = new Date(Date.parse(creationDate) - 100).toISOString();
    assert.deepEqual(await killVerifiedProcessTree(child.pid, { creationDate: wrongDate, runId }),
      { ok: true, reused: true });
    assert.equal(isProcessAlive(child.pid), true);
    assert.deepEqual(await killVerifiedProcessTree(child.pid, { creationDate, runId: 'different-owned-child' }),
      { ok: true, reused: true });
    assert.equal(isProcessAlive(child.pid), true);
    assert.equal(isProcessAlive(descendantPid), true);
    assert.deepEqual(await killVerifiedProcessTree(child.pid, { creationDate, runId }), { ok: true, reused: false });
    await exited;
    assert.equal(isProcessAlive(child.pid), false);
    const deadline = Date.now() + 1500;
    while (isProcessAlive(descendantPid) && Date.now() < deadline) await delay(20);
    assert.equal(isProcessAlive(descendantPid), false);
  });

async function connect(t, service, caller) {
  const server = new McpServer({ name: 'logic-review-fixture', version: '2.7.0' });
  registerScopedTools(server, { service, extraFor: extra => ({ ...extra, [TRUSTED_CALLER]: caller }) });
  const client = new Client({ name: 'logic-review-client', version: '1.0.0' });
  const [left, right] = InMemoryTransport.createLinkedPair();
  await server.connect(left);
  await client.connect(right);
  t.after(async () => { await client.close(); await server.close(); });
  return client;
}

const payload = result => JSON.parse(result.content[0].text);
const addMember = (store, workspace, ownerId, agentId, parentAgentId) => {
  const binding = { agentId, taskId: agentId + '-task', requestId: agentId + '-request', target: 'codex-cli' };
  store.insert({ agentId, name: agentId, workspace, ownerId, parentAgentId, target: binding.target, state: 'running',
    task: { taskId: binding.taskId, requestId: binding.requestId, dispatches: [{ requestId: binding.requestId }] } });
  return binding;
};

test('AGY prefers exact IDs to short family tiers and passes through an unlisted full ID', async () => {
  const catalog = await readAgyCliModels({
    read: async () => '{}',
    discoveredModels: [
      { id: 'gemini-4-dehydrogen-xhigh' }, { id: 'claude-sonnet-5-5-preview-max' }, { id: 'preview' },
    ],
  });
  const target = 'agy-cli';
  const { resolveRequestedPin } = createScopedDispatch({
    config: {}, backendFor: async () => ({ target, models: async () => catalog }),
  });
  for (const [model, effort, expectedArgs] of [
    ['preview', 'max', ['--model', 'preview', '--effort', 'max']],
    ['flash', 'medium', ['--model', 'flash', '--effort', 'medium']],
    ['hydrogen', 'xhigh', ['--model', 'gemini-4-hydrogen-xhigh']],
    ['claude-sonnet-5-5', 'max', ['--model', 'claude-sonnet-5-5', '--effort', 'max']],
  ]) {
    const pin = await resolveRequestedPin({ target }, { model, effort });
    assert.deepEqual(buildAgyCliArgs({ model: pin.model, effort: pin.reasoningEffort }).slice(5), expectedArgs);
  }
});

test('AGY passes through unknown single-token IDs instead of matching prefixes, tiers or modifiers', async () => {
  const catalog = await readAgyCliModels({
    read: async () => '{}',
    discoveredModels: [
      'gpt-6-gray-xhigh', 'openai-6-gray-xhigh', 'anthropic-sonnet-5-xhigh', 'google-4-gray-xhigh',
      'claude-sonnet-5-5-preview-xhigh', 'gemini-4-hydrogen-latest-xhigh', 'gemini-4-hydrogen-fast-xhigh',
      'gemini-4-neon-aurora-xhigh',
    ].map(id => ({ id })),
  });
  const target = 'agy-cli';
  const { resolveRequestedPin } = createScopedDispatch({
    config: {}, backendFor: async () => ({ target, models: async () => catalog }),
  });
  for (const model of [
    'gemini', 'claude', 'gpt', 'openai', 'anthropic', 'google',
    'low', 'medium', 'high', 'xhigh', 'max', 'minimal', 'none', 'ultra',
    '4', '3.8', 'preview', 'latest', 'fast', 'aurora', 'unknown',
  ]) {
    const pin = await resolveRequestedPin({ target }, { model, effort: 'xhigh' });
    assert.deepEqual(buildAgyCliArgs({ model: pin.model, effort: pin.reasoningEffort }).slice(5),
      ['--model', model, '--effort', 'xhigh']);
  }
});

test('AGY short families select tiers across native and display entries', async () => {
  const target = 'agy-cli';
  const high = 'gemini-5-quartz-high';
  const xhigh = 'gemini-5-quartz-xhigh';
  const native = await readAgyCliModels({ read: async () => '{}', discoveredModels: [{ id: high }] });
  const catalog = filterModelCatalog(native, target, [high.toUpperCase(), xhigh]);
  const { resolveRequestedPin } = createScopedDispatch({
    config: {}, backendFor: async () => ({ target, models: async () => catalog }),
  });
  for (const [effort, expected] of [['high', high], ['xhigh', xhigh]]) {
    const pin = await resolveRequestedPin({ target }, { model: 'Quartz', effort });
    assert.equal(pin.model, expected);
    assert.equal(pin.reasoningEffort, effort);
  }
});

test('managed CLI and scoped board reads share the MCP visibility policy', async t => {
  const workspace = await mkdtemp(path.join(tmpdir(), 'v270-board-'));
  const configFile = path.join(workspace, 'config.json');
  await writeFile(configFile, JSON.stringify({ workspace, idleSessionCleanup: false }));
  const config = await loadConfig(configFile);
  const service = createScopedAgents(config);
  t.after(async () => { service.close(); await rm(workspace, { recursive: true, force: true }); });
  const { store } = service;
  const rootOwnerId = ownerIdForSource('antigravity', 'board-owner');
  addMember(store, workspace, rootOwnerId, 'parent');
  addMember(store, workspace, rootOwnerId, 'other-parent');
  const binding = addMember(store, workspace, 'parent-session', 'caller', 'parent');
  addMember(store, workspace, 'parent-session', 'sibling', 'parent');
  addMember(store, workspace, 'caller-session', 'child', 'caller');
  addMember(store, workspace, 'other-session', 'cousin', 'other-parent');

  const post = (authorAgentId, text, routed = []) => store.postBoardMessage({
    rootOwnerId, author: authorAgentId ?? 'owner', authorAgentId, text, routed, mentions: routed.map(route => route.mention),
  });
  const privatePost = post('cousin', 'other branch');
  post('sibling', 'same parent');
  post('child', 'descendant');
  post('caller', 'own post');
  post('parent', 'parent broadcast');
  post(null, 'owner broadcast');
  post('parent', 'other branch mention', [{ targetAgentId: 'cousin', mention: 'cousin', action: 'delivered' }]);
  post('other-parent', 'other parent broadcast');
  post('parent', 'parent mentions', [
    { targetAgentId: 'caller', mention: 'caller', action: 'delivered' },
    { targetAgentId: 'cousin', mention: 'cousin', action: 'delivered' },
  ]);
  const last = post('cousin', 'latest other branch');
  const expected = ['same parent', 'descendant', 'own post', 'parent broadcast', 'parent mentions'];
  const caller = verifyManagedCaller(store, binding);
  const direct = await service.readBoard({}, { [TRUSTED_CALLER]: caller });
  assert.deepEqual(direct.messages.map(row => row.text), expected);
  assert.deepEqual(direct.messages.at(-1).mentions, ['caller']);
  assert.equal(direct.latestSeq, last.seq);
  assert.deepEqual(restrictManagedBoard(store, caller, direct), direct);
  assert.deepEqual(await service.readBoard({ afterSeq: last.seq }, { [TRUSTED_CALLER]: caller }),
    { rootOwnerId, messages: [], latestSeq: last.seq });
  const owner = { source: 'antigravity', conversationId: 'board-owner', workspace };
  assert.equal((await service.readBoard({}, { [TRUSTED_CALLER]: owner })).messages[0].seq, privatePost.seq);

  const { stdout } = await runFile(process.execPath, [fileURLToPath(new URL('../src/cli.mjs', import.meta.url)), 'board', 'read'], {
    cwd: workspace, timeout: 15000, windowsHide: true, env: {
      ...process.env,
      FUTUREAIDE_CONFIG: configFile,
      FUTUREAIDE_ROSTER_PATH: store.location,
      FUTUREAIDE_MANAGED_CLI: '1',
      FUTUREAIDE_MANAGED_TARGET: binding.target,
      FUTUREAIDE_PARENT_AGENT_ID: binding.agentId,
      FUTUREAIDE_PARENT_TASK_ID: binding.taskId,
      FUTUREAIDE_PARENT_REQUEST_ID: binding.requestId,
      FUTUREAIDE_CALLER_OWNER_ID: caller.ownerId,
      FUTUREAIDE_CALLER_WORKSPACE: workspace,
    },
  });
  assert.deepEqual(JSON.parse(stdout).messages.map(row => row.text), expected);
});

test('a forwarded stop with an old task key leaves the new round running', async t => {
  const workspace = process.cwd();
  const store = new RosterStore(':memory:');
  const service = createScopedAgents({ workspace, stateDirectory: workspace }, { store });
  t.after(() => service.close());
  const caller = { source: 'antigravity', conversationId: 'stop-owner', workspace };
  const ownerId = ownerIdForSource('antigravity', caller.conversationId);
  const binding = addMember(store, workspace, ownerId, 'worker');
  const oldKey = store.saveTaskKey(ownerId, binding.agentId, 'old-request', 'old-task');
  const client = await connect(t, service, caller);
  const v260Team = publicTool('futureaide_team', 'Team', currentTeamSchema);
  const snakeOnlyTeam = publicTool('futureaide_team', 'Team', z.strictObject({
    action: z.literal('stop'), target: z.string(), task_key: z.string(),
  }));
  for (const definition of [v260Team, snakeOnlyTeam]) {
    for (const keyField of ['task_key', 'taskKey']) {
      const call = forwardCall('futureaide_team', { action: 'stop', name: 'worker', [keyField]: oldKey }, [board, definition]);
      assert.equal(call.arguments.taskKey ?? call.arguments.task_key, oldKey);
      assert.equal(payload(await client.callTool(call)).error.code, 'round-finished');
      assert.equal(store.get(binding.agentId).state, 'running');
      assert.equal(store.get(binding.agentId).task.cancelRequested, undefined);
    }
  }
  const legacy = [board, publicTool('futureaide_team', 'Team', teamSchema)];
  const args = { action: 'stop', name: 'worker', task_key: oldKey };
  assert.throws(() => forwardCall('futureaide_team', args, legacy), { code: 'surface-upgrade-required' });
  assert.throws(() => forwardCall('futureaide_team', args, new Set(['futureaide_cancel_agent'])),
    { code: 'surface-upgrade-required' });
  assert.deepEqual(forwardCall('futureaide_team', { action: 'stop', name: 'worker' }, legacy),
    { name: 'futureaide_team', arguments: { action: 'stop', target: 'worker' } });
});

test('consolidated and legacy routes emit the canonical v2.6 answer and list parameters', () => {
  const { agent: _agent, questionId: _questionId, ...v260AnswerShape } = currentAnswerSchema.shape;
  const v260Answer = z.strictObject(v260AnswerShape);
  const v260List = listSchema.omit({ agent: true }).extend({ role: z.string().optional() });
  const pre26 = [board,
    publicTool('futureaide_answer', 'Answer', v260Answer.omit({ target: true, task_key: true, taskKey: true })),
    publicTool('futureaide_list', 'List', v260List),
    publicTool('futureaide_inspect', 'Inspect', inspectSchema),
  ];
  const v260 = [board,
    { ...publicTool('futureaide_answer', 'Answer', v260Answer), _meta: { 'futureaide/contract': '2.6' } },
    publicTool('futureaide_list', 'List', v260List),
  ];
  const split = new Set(['futureaide_answer_agent', 'futureaide_list_agents']);
  const answer = { agent: 'worker', questionId: 'q-1', message: 'yes' };
  const list = { scope: 'agent', agent: 'worker' };
  assert.equal(requiresContractDiscovery('futureaide_answer', answer), true);
  assert.equal(requiresContractDiscovery('futureaide_list', list), true);
  for (const peer of [v260, pre26, split]) {
    const response = forwardCall('futureaide_answer', answer, peer);
    assert.equal(response.name, peer === split ? 'futureaide_answer_agent' : 'futureaide_answer');
    assert.deepEqual(v260Answer.parse(response.arguments), { name: 'worker', question_id: 'q-1', message: 'yes' });
    const listing = forwardCall('futureaide_list', list, peer);
    assert.equal(listing.name, peer === split ? 'futureaide_list_agents' : 'futureaide_list');
    assert.deepEqual(v260List.parse(listing.arguments), { scope: 'agent', name: 'worker' });
  }
  const keyed = forwardCall('futureaide_answer', { ...answer, task_key: 'round-receipt' }, v260);
  assert.deepEqual(v260Answer.parse(keyed.arguments),
    { name: 'worker', question_id: 'q-1', message: 'yes', task_key: 'round-receipt' });
  for (const peer of [pre26, split]) {
    assert.throws(() => forwardCall('futureaide_answer', { ...answer, task_key: 'round-receipt' }, peer),
      { code: 'surface-upgrade-required' });
  }
  assert.throws(() => forwardCall('futureaide_inspect', { name: 'worker', taskKey: 'round-receipt' }, pre26),
    { code: 'surface-upgrade-required' });
});

test('current tools/list hides role while futureaide_list tolerates the old filter', async t => {
  const client = await connect(t, { list: (_extra, args) => {
    assert.equal(Object.hasOwn(args, 'role'), false);
    return { scope: 'team', items: [{ name: 'worker', state: 'running' }] };
  } });
  const { tools } = await client.listTools();
  const { inputSchema } = tools.find(tool => tool.name === 'futureaide_list');
  assert.equal(Object.hasOwn(inputSchema.properties, 'role'), false);
  const result = await client.callTool({ name: 'futureaide_list', arguments: { role: 'review' } });
  assert.equal(result.isError, undefined);
  assert.deepEqual(payload(result).items.map(item => item.name), ['worker']);
});
