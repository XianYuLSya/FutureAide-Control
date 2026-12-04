import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { createCliCallbackServer } from '../src/cli-callback-bridge.mjs';
import { startReportService } from '../src/claude-report-server.mjs';
import { registerScopedTools, scopedManagement } from '../src/mcp-server.mjs';
import { RosterStore } from '../src/roster-store.mjs';
import { compactCurrentWait, compactWait } from '../src/tool-view.mjs';

const publicNames = ['run', 'wait', 'answer', 'list', 'board', 'team', 'status', 'inspect'].map(suffix => `futureaide_${suffix}`);
const parentNames = ['ask_parent', 'report_parent', 'feedback'];
const executionTargets = ['codex-cli', 'claude-cli', 'agy-cli'];
const sorted = values => [...values].sort();
const payload = result => JSON.parse(result.content[0].text);
const contents = async (client, name, args = {}) => payload(await client.callTool({ name, arguments: args }));

async function connect(t, server) {
  const client = new Client({ name: 'surface-test', version: '1.0.0' });
  const [left, right] = InMemoryTransport.createLinkedPair();
  await server.connect(left);
  await client.connect(right);
  t.after(async () => { await client.close(); await server.close(); });
  return client;
}

test('the eight public tools expose constrained fields and the runtime accepts cached inputs', async t => {
  const server = new McpServer({ name: 'test', version: '2.7.0' });
  const calls = [];
  registerScopedTools(server, { service: {
    run(args) {
      calls.push(['run', args]);
      return args.tasks ? { items: args.tasks.map(({ name }) => ({ name, taskKey: name, wakeCmd: 'single' })), wakeCmd: 'batch' }
        : { name: args.name, taskKey: 'receipt', wakeCmd: 'wait', runningCount: 1, target: args.target, timeoutMinutes: 30 };
    },
    wait(args) { calls.push(['wait', args]); return { events: [], timedOut: true }; },
    answer(args) { calls.push(['answer', args]); return { name: 'member', answered: true }; },
    manageTeam(args) { calls.push(['team', args]); return { action: args.action, ok: true, name: args.name }; },
    status() { return { ready: true, workspace: 'disk', backends: { 'codex-cli': { ready: true, models: ['model'] },
      'claude-cli': { ready: false } }, runningCount: 1, maxRunning: 2, queuedCount: 1 }; },
  } });
  const client = await connect(t, server);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(tool => tool.name), publicNames);
  const schemas = Object.fromEntries(tools.map(tool => [tool.name.slice(11), tool.inputSchema]));
  for (const tool of tools) {
    assert.ok(tool.description.length < 45, tool.name);
    for (const field of Object.values(tool.inputSchema.properties)) assert.ok(field.description, tool.name);
    for (const hidden of ['detail', 'role', 'role_tier', 'client', 'taskKey', 'task_key', 'timeout_minutes', 'names', 'taskKeys', 'proxy', 'mode']) {
      assert.equal(Object.hasOwn(tool.inputSchema.properties, hidden), false, `${tool.name} ${hidden}`);
    }
  }
  assert.deepEqual(schemas.run.properties.target.enum, executionTargets);
  assert.deepEqual(schemas.run.properties.tasks.items.required, ['name', 'message']);
  for (const field of Object.values(schemas.run.properties.tasks.items.properties)) assert.ok(field.description);
  assert.deepEqual(schemas.team.properties.action.enum, ['stop', 'kick', 'merge', 'reparent', 'resume', 'adopt', 'priority']);
  assert.match(schemas.team.properties.timeout.description, /resume and adopt/);
  assert.deepEqual(schemas.team.properties.timeout.anyOf, [
    { type: 'string', enum: ['low', 'medium', 'max'] },
    { type: 'integer', exclusiveMinimum: 0, maximum: Number.MAX_SAFE_INTEGER },
  ]);
  assert.deepEqual(schemas.wait.properties.name.anyOf.map(field => field.type), ['string', 'array']);
  for (const args of [{ message: 'task' }, { name: 'member' }, { name: 'member', message: ' ' },
    { tasks: [{ message: 'task' }] }, { tasks: [{ name: 'member', message: 'task' }], message: 'top' }]) {
    assert.equal((await contents(client, 'futureaide_run', args)).error.code, 'invalid-arguments');
  }
  assert.deepEqual(calls, []);
  assert.deepEqual(await contents(client, 'futureaide_run', { name: 'member', message: 'task', client: 'claude-cli', timeout_minutes: 57 }),
    { name: 'member', taskKey: 'receipt', wakeCmd: 'wait' });
  assert.deepEqual(calls.pop(), ['run', { name: 'member', message: 'task', target: 'claude-cli', timeoutMinutes: 57 }]);
  const tasks = [{ name: 'first', message: 'task', timeout: 300 }, { name: 'second', message: 'task' }];
  assert.deepEqual(await contents(client, 'futureaide_run', { tasks, timeout: 'max' }), {
    items: [{ name: 'first', taskKey: 'first' }, { name: 'second', taskKey: 'second' }], wakeCmd: 'batch',
  });
  assert.deepEqual(calls.pop(), ['run', { tasks, timeout: 'max' }]);
  for (const [args, names, taskKeys, seconds] of [[{}, undefined, undefined, 45], [{ name: 'member' }, ['member'], undefined, 45],
    [{ name: ['first', 'second'] }, ['first', 'second'], undefined, 45], [{ names: ['first'], timeout_seconds: 0 }, ['first'], undefined, 0],
    [{ taskKeys: ['receipt'] }, undefined, ['receipt'], 45]]) {
    assert.deepEqual(await contents(client, 'futureaide_wait', args), { events: [], timedOut: true });
    const [, options] = calls.pop();
    assert.deepEqual([options.names, options.taskKeys, options.timeoutSeconds], [names, taskKeys, seconds]);
  }
  await contents(client, 'futureaide_answer', { target: 'member', task_key: 'receipt', message: 'yes' });
  assert.deepEqual(calls.pop(), ['answer', { target: 'member', taskKey: 'receipt', message: 'yes' }]);
  await contents(client, 'futureaide_answer', { agent: 'member', questionId: 'q-camel', message: 'ok' });
  assert.deepEqual(calls.pop(), ['answer', { name: 'member', message: 'ok', questionIds: ['q-camel'] }]);
  assert.deepEqual(await contents(client, 'futureaide_run', { role: 'cached-reviewer', role_tier: 'review', message: 'audit' }),
    { name: 'cached-reviewer', taskKey: 'receipt', wakeCmd: 'wait' });
  assert.deepEqual(calls.pop(), ['run', { name: 'cached-reviewer', message: 'audit' }]);
  assert.deepEqual(await contents(client, 'futureaide_run', {
    role_tier: 'base',
    tasks: [{ role: 'cached-worker', role_tier: 'base', message: 'build' }],
  }), { items: [{ name: 'cached-worker', taskKey: 'cached-worker' }], wakeCmd: 'batch' });
  assert.deepEqual(calls.pop(), ['run', { tasks: [{ name: 'cached-worker', message: 'build' }] }]);
  const badField = await contents(client, 'futureaide_team', { action: 'resume', name: 'member', discard_worktree: true });
  assert.match(badField.error.message, /discard_worktree.+Use.+timeout/);
  await contents(client, 'futureaide_team', { action: 'resume', name: 'member', timeout: 'medium' });
  assert.equal(calls.pop()[1].timeout, 'medium');
  assert.deepEqual(await contents(client, 'futureaide_status'), { ready: true, backends: ['codex-cli'],
    capacity: { runningCount: 1, maxRunning: 2, queuedCount: 1 } });
});

test('MCP timeout errors name the invalid field and explain how to fix it', async t => {
  const server = new McpServer({ name: 'timeout-fixture', version: '2.7.0' });
  const invoked = [];
  registerScopedTools(server, { service: {
    run: args => { invoked.push(args); return {}; },
    manageTeam: args => { invoked.push(args); return {}; },
  } });
  const client = await connect(t, server);
  const task = { name: 'member', message: 'work' };
  const batch = [task, { name: 'other', message: 'work' }];
  for (const [label, tool, args, field] of [
    ['single dispatch', 'run', { ...task, timeout: 'fast' }, 'timeout'],
    ['batch defaults', 'run', { tasks: batch, timeout: 'fast' }, 'timeout'],
    ['second batch item', 'run', { tasks: [batch[0], { ...batch[1], timeout: 0 }] }, 'tasks[1].timeout'],
    ['resume', 'team', { action: 'resume', name: 'member', timeout: 'fast' }, 'timeout'],
    ['adopt', 'team', { action: 'adopt', target: 'member', timeout: 'fast' }, 'timeout'],
    ['cached minutes', 'run', { ...task, timeout_minutes: -1 }, 'timeout_minutes'],
    ['cached batch minutes', 'run', { tasks: [batch[0], { ...batch[1], timeout_minutes: 0.5 }] }, 'tasks[1].timeout_minutes'],
    ['cached resume minutes', 'team', { action: 'resume', target: 'member', timeout_minutes: 'fast' }, 'timeout_minutes'],
    ['cached adopt minutes', 'team', { action: 'adopt', target: 'member', timeout_minutes: 0 }, 'timeout_minutes'],
  ]) {
    await t.test(label, async () => {
      const response = await client.callTool({ name: `futureaide_${tool}`, arguments: args });
      assert.equal(response.isError, true);
      const { error } = payload(response);
      assert.equal(error.code, 'invalid-arguments');
      assert.ok(error.message.startsWith(`Invalid ${field}.`), error.message);
      assert.match(error.message, /low, medium, max, or positive integer minutes/);
    });
  }
  assert.deepEqual(invoked, []);
});

test('MCP adopt forwards time limits with current and cached selector fields', async t => {
  const server = new McpServer({ name: 'adopt-fixture', version: '2.7.0' });
  const invoked = [];
  registerScopedTools(server, { service: {
    manageTeam: args => { invoked.push(args); return { action: args.action, ok: true, name: args.name ?? args.target }; },
  } });
  const client = await connect(t, server);
  for (const [args, expected] of [
    [{ name: 'member', timeout: 'max', message: 'continue' }, ['member', undefined, 'max', undefined, 'continue']],
    [{ target: 'member', timeout_minutes: 71 }, [undefined, 'member', undefined, 71, undefined]],
  ]) {
    const adopted = await contents(client, 'futureaide_team', { action: 'adopt', ...args });
    assert.equal(adopted.ok, true, JSON.stringify(adopted));
    const { name, target, timeout, timeoutMinutes, message } = invoked.pop();
    assert.deepEqual([name, target, timeout, timeoutMinutes, message], expected);
  }
});

test('both wait projections preserve the complete terminal failure and a single report reference', () => {
  const failed = { name: 'member', type: 'failed', taskKey: 'durable',
    error: { code: 'timeout', message: 'Turn exceeded its time limit.', action: 'Resume with timeout medium.', details: { minutes: 30 } } };
  const result = { events: [{ id: 'private', ...failed }], items: [{ name: 'member', state: 'failed', error: failed.error }] };
  for (const compact of [compactWait, compactCurrentWait]) {
    assert.deepEqual(compact(result), { events: [failed], timedOut: false });
    const legacy = compact({ events: [{ name: failed.name, type: 'failed', taskKey: failed.taskKey, reason: { code: failed.error.code } }],
      items: result.items });
    assert.deepEqual(legacy.events, [failed]);
  }
  const report = compactCurrentWait({ events: [{ name: 'member', type: 'final', taskKey: 'key',
    submissionRef: 'submission:ref', body: { submissionId: 'ref' }, message: 'complete' }] });
  assert.deepEqual(report.events, [{ name: 'member', type: 'final', message: 'complete', taskKey: 'key', submission_ref: 'submission:ref' }]);
});

test('settled roster failures survive empty event batches without replaying a consumed cursor', () => {
  const cleanup = { name: 'old', taskKey: 'previous', state: 'cleanup_failed',
    error: { code: 'disk-busy', message: 'Worker directory is still in use.' } };
  const failed = { name: 'old', taskKey: 'next', state: 'failed', lifetime: 'persistent',
    task: { failure: { code: 'turn-failed', message: 'The runner exited before completing the turn.' } } };
  for (const project of [compactWait, compactCurrentWait]) {
    const payload = { items: [cleanup, failed], events: [] };
    const view = project(payload);
    assert.equal(view.items, undefined);
    assert.deepEqual(view.events.map(({ name, type, taskKey, error }) => [name, type, taskKey, error.code, error.message, error.action]), [
      ['old', 'failed', 'previous', 'disk-busy', cleanup.error.message, 'Check the remaining processes and retry cleanup.'],
      ['old', 'failed', 'next', 'turn-failed', failed.task.failure.message, 'Resume the member to retry.'],
    ]);
    const streamed = project({ ...payload, events: [{ type: 'failed', taskKey: 'next', error: { code: 'native-exit' } }] });
    assert.deepEqual(streamed.events.map(event => [event.taskKey, event.error.code]), [['next', 'native-exit'], ['previous', 'disk-busy']]);
    assert.deepEqual(project(payload, { after: 'consumed' }).events, []);
  }
});

test('all three managed transports share discovery, verified callbacks and subtree authorization', async t => {
  const workspace = await mkdtemp(path.join(tmpdir(), 'v270-surface-'));
  const store = new RosterStore(path.join(workspace, 'roster.sqlite'));
  const ownerId = 'owner';
  const make = (name, target, parentAgentId) => {
    const binding = { agentId: name, taskId: `${name}-task`, requestId: `${name}-run`, target };
    store.insert({ agentId: name, name, target, parentAgentId, ownerId, workspace, roleTier: 'base', state: 'running',
      task: { taskId: binding.taskId, dispatches: [{ requestId: binding.requestId }] } });
    return { binding, taskKey: store.saveTaskKey(ownerId, name, binding.requestId, binding.taskId) };
  };
  const outside = make('outside', 'codex-cli');
  const foreignLeaf = make('foreign-leaf', 'codex-cli', outside.binding.agentId);
  const entries = executionTargets.map(target => {
    const caller = make(target, target);
    const child = make(`${target}-child`, 'codex-cli', caller.binding.agentId);
    return { target, caller, child };
  });
  const management = scopedManagement({ service: {
    store,
    list(_extra) {
      return { scope: 'team', items: [outside, foreignLeaf, ...entries.map(({ child }) => child)].map(({ binding: { agentId } }) => {
        const record = store.get(agentId);
        return { name: agentId, agentPath: record.parentAgentId ? `${record.parentAgentId}/${agentId}` : agentId, state: 'running' };
      }) };
    },
    wait(args) { return { events: [{ name: args.names?.[0], type: 'completed', message: String(args.timeoutSeconds) }] }; },
    inspect(args) { return { name: args.name, state: 'running' }; },
    status() { return { ready: true, backends: {} }; },
    manageTeam(args) { return { action: args.action, ok: true, name: args.name }; },
    postBoard(args) { return { posted: true, seq: 9, message: { seq: 9, author: 'caller', text: args.message, routed: [] }, routed: [] }; },
    readBoard() { return { rootOwnerId: ownerId, latestSeq: 3, messages: [
      { seq: 1, authorAgentId: 'outside', author: 'outside', text: 'sibling', routed: [] },
      { seq: 2, authorAgentId: 'codex-cli-child', author: 'codex-cli-child', text: 'child', routed: [] },
      { seq: 3, authorAgentId: 'foreign-leaf', author: 'foreign-leaf', text: 'nephew-private', routed: [] },
    ] }; },
  } });
  const listener = await startReportService({ store, port: 0, management });
  t.after(async () => { await listener.close(); store.close(); await rm(workspace, { recursive: true, force: true }); });
  const { token } = JSON.parse(await readFile(listener.managedCliTokenFile, 'utf8'));
  for (const { target, caller: { binding }, child } of entries) {
    const bridge = createCliCallbackServer({ ...binding, roster: store.location, token, port: listener.port,
      env: { FUTUREAIDE_MANAGED_CLI: '1' } });
    const call = async (name, args) => payload(await bridge.callTool(name, args));
    try {
      const tools = await bridge.listTools();
      assert.deepEqual(sorted(tools.map(tool => tool.name)), sorted([...publicNames, ...parentNames]), target);
      assert.ok(tools.filter(tool => parentNames.includes(tool.name)).every(tool => tool.description.length < 45));
      assert.equal((await call('futureaide_status', {})).ready, true);
      assert.deepEqual((await call('futureaide_list', {})).items.map(item => item.name), [child.binding.agentId]);
      assert.equal((await call('futureaide_inspect', { name: child.binding.agentId })).name, child.binding.agentId);
      assert.equal((await call('futureaide_wait', { name: child.binding.agentId })).events[0].message, '45');
      assert.equal((await call('futureaide_team', { action: 'resume', name: child.binding.agentId })).ok, true);
      const board = await call('futureaide_board', {});
      assert.deepEqual(board.messages.map(row => row.text), target === 'codex-cli' ? ['sibling', 'child'] : ['sibling']);
      assert.equal(board.rootOwnerId, undefined);
      assert.equal((await call('futureaide_board', { message: '@outside sibling sync' })).posted, true);
      const outsideDispatch = await call('futureaide_run', { name: 'helper', message: 'scope', workdir: path.dirname(workspace) });
      assert.equal(outsideDispatch.error.code, 'permission-denied');
      assert.match(outsideDispatch.error.message, /ask the parent to dispatch from an authorized checkout/);
      const childBridge = createCliCallbackServer({ ...child.binding, roster: store.location, token, port: listener.port,
        env: { FUTUREAIDE_MANAGED_CLI: '1' } });
      try {
        const upward = payload(await childBridge.callTool('futureaide_board', { message: `@${binding.agentId} update` }));
        assert.equal(upward.error.code, 'permission-denied');
        assert.match(upward.error.message, /report_parent\(\{ message, final: false \}\)/);
      } finally { await childBridge.close(); }
      for (const [name, args] of [
        ['futureaide_list', { scope: 'all' }], ['futureaide_list_agents', { name: 'outside' }],
        ['futureaide_wait', { name: 'outside' }], ['futureaide_wait_agents', { taskKeys: [outside.taskKey] }],
        ['futureaide_inspect', { taskKey: outside.taskKey }], ['futureaide_inspect_agent', { name: 'outside' }],
        ['futureaide_cancel_agent', { name: 'outside' }], ['futureaide_delete_agent', { name: 'outside' }],
        ['futureaide_run', { name: 'outside/foreign-leaf', message: 'scope' }],
        ['futureaide_team', { action: 'stop', name: 'outside' }],
        ['futureaide_team', { action: 'kick', name: 'outside' }],
        ['futureaide_team', { action: 'resume', name: 'outside' }],
        ['futureaide_team', { action: 'reparent', name: child.binding.agentId, parent: 'outside' }],
        ['futureaide_team', { action: 'strays' }], ['futureaide_cli_proxy', { action: 'bind', proxy: 'direct' }],
        ['futureaide_board', { message: '@outside urgent hijack', urgent: true }],
        ['futureaide_board', { message: '@foreign-leaf message' }], ['futureaide_board_post', { message: '@foreign-leaf message' }],
      ]) assert.equal((await call(name, args)).error.code, 'permission-denied', `${target} ${name}`);
      assert.equal((await call('report_parent', { message: 'progress' })).accepted, true);
      const client = new Client({ name: 'managed-http', version: '1.0.0' });
      await client.connect(new StreamableHTTPClientTransport(new URL(listener.url), { requestInit: { headers: {
        authorization: `Bearer ${token}`, 'x-futureaide-caller': 'managed-cli', 'x-futureaide-roster-id': store.identity(),
        'x-futureaide-agent-id': binding.agentId, 'x-futureaide-task-id': binding.taskId,
        'x-futureaide-request-id': binding.requestId, 'x-futureaide-target': binding.target,
      } } }));
      try {
        assert.deepEqual((await client.listTools()).tools, tools);
        assert.equal((await contents(client, 'futureaide_inspect', { target: 'outside' })).error.code, 'permission-denied');
        assert.equal((await contents(client, 'futureaide_wait', { name: child.binding.agentId })).events[0].message, '45');
      } finally { await client.close(); }
      const wrong = createCliCallbackServer({ ...binding, requestId: 'stale', roster: store.location,
        env: { FUTUREAIDE_MANAGED_CLI: '1' } });
      try { assert.deepEqual(await wrong.listTools(), []); }
      finally { await wrong.close(); }
    } finally { await bridge.close(); }
  }
});
