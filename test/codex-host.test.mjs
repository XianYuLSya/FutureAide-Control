import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import {
  createCodexHost, emptyProjection, projectCodexTurns, readDefaultModel, readCodexMcpRegistration, markerLine,
  sharedCodexCatalog, codexDeliverySelection, probeCodexReportRegistration,
} from '../src/codex-host.mjs';
import { liveThread, livePage, liveTurn } from './live-thread-fixture.mjs';

const directory = () => fileURLToPath(new URL(`../clean/validation/codex/${randomUUID()}/`, import.meta.url));

const nativeModel = (overrides = {}) => ({
  id: 'preset-a', model: 'wire-a', displayName: 'Preset A', description: 'A model',
  hidden: false, isDefault: false, defaultReasoningEffort: 'high',
  supportedReasoningEfforts: [
    { reasoningEffort: 'low', description: 'Fast' },
    { reasoningEffort: 'high', description: 'Deep' },
  ],
  ...overrides,
});

test('models() reads every model/list page in order and exposes the shared catalog shape', async () => {
  const calls = [];
  const host = createCodexHost({ nativeRequest: async (method, params) => {
    calls.push([method, params]);
    if (method === 'model/list') {
      return params.cursor
        ? { data: [nativeModel({ id: 'preset-c', model: 'wire-c', displayName: 'C' })], nextCursor: null }
        : { data: [nativeModel(), nativeModel({ id: 'preset-b', model: 'wire-b', displayName: 'B',
          defaultReasoningEffort: 'medium', supportedReasoningEfforts: [
            { reasoningEffort: 'medium', description: 'Medium' }, { reasoningEffort: 'xhigh', description: 'XHigh' }] })],
        nextCursor: 'page-2' };
    }
    if (method === 'config/read') return { model: 'wire-b', provider: 'openai', reasoningEffort: 'xhigh' };
    throw new Error('unexpected ' + method);
  } });
  const catalog = await host.models({ workspace: 'D:/work/p' });
  assert.deepEqual(catalog.groups[0].models.map(model => model.id), ['preset-a', 'preset-b', 'preset-c']);
  assert.deepEqual(catalog.groups[0].models[0].reasoning.efforts,
    [{ id: 'low', name: 'Fast' }, { id: 'high', name: 'Deep' }]);
  assert.equal(catalog.groups[0].models[0].reasoning.defaultEffort, 'high');
  assert.deepEqual(catalog.default, { provider: 'openai', model: 'preset-b', reasoningEffort: 'xhigh' });
  assert.deepEqual(catalog.routableProviders, ['openai']);
  assert.deepEqual(calls.filter(call => call[0] === 'model/list').map(call => call[1]),
    [{ limit: 100 }, { limit: 100, cursor: 'page-2' }]);
});

test('an implicit config default does not block the catalog; the catalog default is the fallback', async () => {
  const host = createCodexHost({ nativeRequest: async method => {
    if (method === 'model/list') return { data: [
      nativeModel({ id: 'preset-a', model: 'wire-a' }),
      nativeModel({ id: 'preset-b', model: 'wire-b', isDefault: true, defaultReasoningEffort: 'medium' }),
    ], nextCursor: null };
    if (method === 'config/read') throw Object.assign(new Error('model and effort are implicit'),
      { code: 'codex-default-model-unresolved' });
    throw new Error('unexpected ' + method);
  } });
  const catalog = await host.models({ workspace: 'D:/work/p' });
  assert.deepEqual(catalog.default, { provider: 'openai', model: 'preset-b', reasoningEffort: 'medium' });
});

test('a custom configured default stays the real id, and no evidence keeps the default null', () => {
  const configured = sharedCodexCatalog([nativeModel({ id: 'preset-a', model: 'wire-a' })],
    { provider: 'openai', configured: { model: 'my-custom-model', reasoningEffort: 'max' } });
  assert.deepEqual(configured.default,
    { provider: 'openai', model: 'my-custom-model', reasoningEffort: 'max' },
  'an unlisted config model is still the actual deployment default');
  assert.equal(configured.defaultInCatalog, false);
  assert.equal(configured.defaultSource, 'effective-config');
  const unknown = sharedCodexCatalog([nativeModel({ id: 'preset-a', model: 'wire-a', isDefault: false })],
    { provider: 'openai' });
  assert.equal(unknown.default, null, 'the first catalog entry is never invented as the default');
  assert.equal(unknown.defaultSource, null);
});

test('resolveModelDelivery maps a catalog id to the native model slug, never the other way around', async () => {
  const catalog = sharedCodexCatalog([
    nativeModel({ id: 'preset-a', model: 'wire-a' }),
    nativeModel({ id: 'preset-b', model: 'wire-b', defaultReasoningEffort: 'low',
      supportedReasoningEfforts: [{ reasoningEffort: 'low', description: 'Fast' }] }),
  ], { provider: 'openai' });
  assert.deepEqual(codexDeliverySelection(catalog,
    { provider: 'openai', model: 'preset-a', reasoningEffort: 'high' }),
  { modelId: 'preset-a', model: 'wire-a', effort: 'high' }, 'the wire value is Model.model, not Model.id');
  assert.deepEqual(codexDeliverySelection(catalog, { provider: 'openai', model: 'preset-b' }),
    { modelId: 'preset-b', model: 'wire-b', effort: 'low' });
  assert.throws(() => codexDeliverySelection(catalog, { provider: 'openai', model: 'missing' }),
    { code: 'model-not-found', terminal: true });
  assert.throws(() => codexDeliverySelection(catalog, { provider: 'openai', model: 'preset-b', reasoningEffort: 'high' }),
    { code: 'effort-not-supported', terminal: true });
  assert.throws(() => codexDeliverySelection(catalog, {}), { code: 'model-required' });
  const aliased = sharedCodexCatalog([
    nativeModel({ id: 'preset-a', model: 'shared-alias' }),
    nativeModel({ id: 'shared-alias', model: 'wire-shared', defaultReasoningEffort: 'low' }),
  ], { provider: 'openai' });
  assert.equal(codexDeliverySelection(aliased, { provider: 'openai', model: 'shared-alias' }).model,
    'wire-shared', 'an exact catalog id wins over another entry\'s wire alias');
  const retired = sharedCodexCatalog([nativeModel({ id: 'preset-a', model: 'shared-alias' })]);
  assert.throws(() => codexDeliverySelection(retired, { provider: 'openai', model: 'shared-alias' }),
    { code: 'model-not-found', availableModels: ['preset-a'] });
});

test('an explicit first turn sends model and effort on turn/start only', async () => {
  const calls = [];
  const host = createCodexHost({ nativeRequest: async (method, params) => {
    calls.push([method, params]);
    if (method === 'thread/start') return { thread: liveThread({ id: 'thread-1', cwd: 'D:/work/p' }) };
    if (method === 'turn/start') return { turn: liveTurn({ id: 'turn-1', status: 'inProgress', completedAt: null, durationMs: null }) };
    throw new Error('unexpected ' + method);
  } });
  const reportConfig = { 'mcp_servers.report.env.FUTUREAIDE_CODEX_REPORT_SURFACE': 'managed' };
  await host.createFirstTurn({ workspace: 'D:/work/p', message: 'work', title: 'helper',
    model: 'wire-a', effort: 'high', reportConfig });
  assert.deepEqual(calls.map(call => call[0]), ['thread/start', 'turn/start']);
  assert.equal('model' in calls[0][1], false, 'thread/start keeps the native default');
  assert.deepEqual(calls[0][1].config, reportConfig);
  assert.equal(calls[1][1].model, 'wire-a');
  assert.equal(calls[1][1].effort, 'high');
});

test('status uses one real read RPC and keeps each default-model read live', async () => {
  const home = directory(); await mkdir(home, { recursive: true });
  let nativeReads = 0, selected = 'first';
  const host = createCodexHost({ home, nativeRequest: async method => {
    nativeReads++;
    if (method === 'thread/list') return { data: [] };
    if (method === 'config/read') return { model: selected, provider: 'openai', reasoningEffort: 'max' };
    throw new Error('unexpected ' + method);
  } });
  await Promise.all([host.probe(), host.probe()]);
  await host.probe();
  assert.equal(nativeReads, 1, 'the capability read is shared across concurrent probes');
  assert.equal((await host.readDefaultModel({ workspace: home })).model, 'first');
  selected = 'second';
  assert.equal((await host.readDefaultModel({ workspace: home })).model, 'second');
  assert.equal(nativeReads, 3);
  const uncached = createCodexHost({ home, probeCacheMs: 0, nativeRequest: async method => {
    nativeReads++;
    if (method === 'thread/list') return { data: [] };
    return { model: 'x', reasoningEffort: 'max' };
  } });
  await uncached.probe(); await uncached.probe();
  assert.equal(nativeReads, 5);
});

test('a missing debug port is reported with the FAswitch instruction', async () => {
  const host = createCodexHost({ nativeRequest: async () => {
    throw Object.assign(new Error('Exactly one running Codex main renderer must be available.'),
      { code: 'codex-native-rpc-unavailable', discoveryReason: 'no-match' });
  } });
  await assert.rejects(host.probe(), error => error.code === 'codex-native-rpc-unavailable'
    && /Open Codex from FAswitch/.test(error.message));
});

test('Codex cleanup marks a timed-out preflight and leaves an in-flight delete unconfirmed', async () => {
  const request = { nativeSessionId: 'thread-1', ownedNodeIds: ['thread-1'], workspace: 'D:/work/p' };
  const timeout = Object.assign(new Error('Native Desktop response timed out.'), { code: 'codex-native-rpc-response-timeout' });
  for (const phase of ['children', 'admission', 'delete', 'verify']) {
    const writes = [];
    const host = createCodexHost({ nativeRequest: async (method, params) => {
      if (method === 'thread/read') {
        if (phase === 'verify' && writes.length) throw timeout;
        return { thread: liveThread({ id: 'thread-1', cwd: 'D:/work/p' }) };
      }
      if (method === 'thread/list') {
        if (phase === 'children') throw timeout;
        return { data: [] };
      }
      if (method === 'thread/delete') {
        if (phase === 'admission') throw Object.assign(new Error(timeout.message), { code: timeout.code, notSent: true });
        writes.push(params.threadId);
        if (phase === 'delete') throw timeout;
        return {};
      }
      throw new Error(`unexpected ${method}`);
    } });
    const beforeWrite = phase === 'children' || phase === 'admission';
    await assert.rejects(host.destroy(request), error => error.code === timeout.code
      && Boolean(error.cleanupNotSent) === beforeWrite);
    assert.deepEqual(writes, beforeWrite ? [] : ['thread-1']);
    assert.equal(timeout.cleanupNotSent, undefined, 'the underlying transport error can be shared');
  }
});

test('a slow renderer lookup reports the timeout without suggesting a relaunch', async () => {
  const host = createCodexHost({ nativeRequest: async () => {
    throw Object.assign(new Error('Desktop renderer discovery timed out.'),
      { code: 'codex-native-rpc-unavailable', discoveryReason: 'timeout' });
  } });
  await assert.rejects(host.probe(), {
    code: 'codex-native-rpc-unavailable', discoveryReason: 'timeout', message: 'Desktop renderer discovery timed out.',
  });
});

test('schema-shaped turns project marker, messages and file changes incrementally', () => {
  const marker = markerLine('r', 'nonce');
  const turns = [{ id: 'turn-1', status: 'inProgress', startedAt: 1, items: [
    { id: 'u1', type: 'userMessage', content: [{ type: 'text', text: `work\n\n${marker}` }] },
  ] }];
  const first = projectCodexTurns(emptyProjection(), turns, { r: { marker } });
  assert.equal(first.deliveries.r.turnId, 'turn-1');
  assert.equal(first.running, true);
  turns[0].status = 'completed';
  turns[0].items.push({ id: 'a1', type: 'agentMessage', text: 'done' });
  turns[0].items.push({ id: 'f1', type: 'fileChange', status: 'completed',
    changes: [{ path: 'D:/work/a.txt', kind: { type: 'add' } }] });
  const next = projectCodexTurns(first, turns, { r: { marker } });
  assert.equal(next.running, false);
  assert.deepEqual(next.messages.map(message => [message.role, message.text]), [['user', `work\n\n${marker}`], ['assistant', 'done']]);
  assert.equal(next.changes[0].kind, 'add');
  const again = projectCodexTurns(next, turns, { r: { marker } });
  assert.equal(again.messages.length, 2);
  assert.equal(again.changes.length, 1);
});

test('current profile files precede trusted project overrides; project cannot change provider/profile', async () => {
  const dir = directory(), home = path.join(dir, '\u6d4b\u8bd5-home'), workspace = path.join(dir, 'workspace');
  await mkdir(home, { recursive: true }); await mkdir(path.join(workspace, '.codex'), { recursive: true });
  await writeFile(path.join(home, 'config.toml'), `model = "base"\n[projects.${JSON.stringify(workspace.replaceAll('\\', '/'))}]\ntrust_level = "trusted"\n`);
  await writeFile(path.join(home, 'review.config.toml'), 'model = "profile-a"\nmodel_reasoning_effort = "high"\n');
  await writeFile(path.join(workspace, '.codex/config.toml'), 'model = "project-b"\nmodel_reasoning_effort = "max"\nmodel_provider = "ignored"\nprofile = "ignored"\n');
  const actual = await readDefaultModel({ home, workspace, profile: 'review' });
  assert.equal(actual.model, 'project-b'); assert.equal(actual.reasoningEffort, 'max');
  assert.equal(actual.provider, 'openai'); assert.equal(actual.profile, 'review');
  assert.equal(actual.sources.length, 3);
});

test('first native creation sends only thread/start and turn/start with no model or permission fields', async () => {
  const calls = [];
  const host = createCodexHost({ nativeRequest: async (method, params) => {
    calls.push([method, params]);
    if (method === 'thread/start') return { thread: liveThread({ id: 'thread-1', cwd: 'D:/work/p' }) };
    if (method === 'turn/start') return { turn: liveTurn({ id: 'turn-1', status: 'inProgress', completedAt: null, durationMs: null }) };
    throw new Error('unexpected ' + method);
  } });
  const result = await host.createFirstTurn({ workspace: 'D:/work/p', message: 'work', title: 'helper' });
  assert.equal(result.nativeSessionId, 'thread-1');
  assert.deepEqual(calls.map(call => call[0]), ['thread/start', 'turn/start']);
  assert.deepEqual(calls[0][1], { cwd: path.resolve('D:/work/p'), threadSource: 'user' });
  const turn = calls[1][1];
  assert.equal(turn.threadId, 'thread-1');
  assert.deepEqual(turn.input, [{ type: 'text', text: 'work', text_elements: [] }]);
  for (const forbidden of ['model', 'effort', 'approvalPolicy', 'approvalsReviewer', 'sandboxPolicy', 'permissions', 'config']) {
    assert.equal(forbidden in turn, false, `${forbidden} must not be sent on the first turn`);
    assert.equal(forbidden in calls[0][1], false, `${forbidden} must not be sent on thread/start`);
  }
});

test('the host exposes a title write without requiring the create call to wait for a rollout', async () => {
  const calls = [];
  const host = createCodexHost({ nativeRequest: async (method, params) => { calls.push([method, params]); return {}; } });
  assert.deepEqual(await host.setTitle({ nativeSessionId: 'thread-1', name: 'helper' }), { renamed: true });
  assert.deepEqual(calls, [['thread/name/set', { threadId: 'thread-1', name: 'helper' }]]);
});

test('a failed first turn keeps the new thread binding instead of risking a second chat', async () => {
  const host = createCodexHost({ nativeRequest: async method => {
    if (method === 'thread/start') return { thread: liveThread({ id: 'thread-1' }) };
    if (method === 'turn/start') throw new Error('response lost');
    throw new Error('unexpected ' + method);
  } });
  await assert.rejects(host.createFirstTurn({ workspace: 'D:/work/p', message: 'work', title: 'helper' }),
    error => error.uncertain === true && error.nativeSessionId === 'thread-1');
});

test('native deletion checks the roster binding and cwd, deletes descendants first, and ignores thread_source', async () => {
  const rows = new Map([
    ['root', { id: 'root', cwd: path.toNamespacedPath('D:/work/p'), threadSource: 'user', status: { type: 'idle' } }],
    ['child', { id: 'child', cwd: 'D:/work/p', status: { type: 'idle' } }],
    ['user', { id: 'user', cwd: 'D:/work/p', status: { type: 'idle' } }],
  ]);
  const parents = new Map([['root', ['child']], ['child', []], ['user', []]]);
  const calls = [];
  const host = createCodexHost({ nativeRequest: async (method, params) => {
    calls.push([method, params.threadId]);
    if (method === 'thread/read') {
      const thread = rows.get(params.threadId);
      if (!thread) throw Object.assign(new Error('thread not found'), { rpcMessage: 'thread not found' });
      return { thread };
    }
    if (method === 'thread/list') return { data: (parents.get(params.parentThreadId) ?? []).map(id => rows.get(id)).filter(Boolean) };
    if (method === 'thread/delete') { rows.delete(params.threadId); return {}; }
    throw new Error('unexpected ' + method);
  } });
  await assert.rejects(host.destroy({ nativeSessionId: 'root', workspace: 'D:/work/p', ownedNodeIds: ['root'] }),
    { code: 'codex-delete-owner-mismatch' });
  assert.equal(calls.some(call => call[0] === 'thread/delete'), false,
    'an incomplete ownership snapshot is refused before any delete');
  await assert.rejects(host.destroy({ nativeSessionId: 'root', workspace: 'D:/work/other', ownedNodeIds: ['root', 'child'] }),
    { code: 'codex-delete-owner-mismatch' });
  const input = { nativeSessionId: 'root', workspace: 'D:/work/p', ownedNodeIds: ['root', 'child'] };
  assert.deepEqual(await host.destroy(input), { destroyed: true });
  assert.deepEqual(calls.filter(call => call[0] === 'thread/delete'), [['thread/delete', 'child'], ['thread/delete', 'root']]);
  assert.equal(rows.has('user'), true);
});

test('a thread already missing from the current profile counts as deleted', async () => {
  const host = createCodexHost({ nativeRequest: async () => {
    throw Object.assign(new Error('thread not found'), { rpcMessage: 'thread not found' });
  } });
  assert.deepEqual(await host.destroy({ nativeSessionId: 'gone', workspace: 'D:/work/p', ownedNodeIds: ['gone'] }),
    { destroyed: true });
});

test('observation reads thread metadata, turn pages and parent-filtered children without the database', async () => {
  const root = liveThread({ id: 'root', cwd: 'D:/work/p', model: 'gpt', modelProvider: 'openai', reasoningEffort: 'max' });
  const child = liveThread({ id: 'child', cwd: 'D:/work/p', name: 'helper' });
  const calls = [];
  const host = createCodexHost({ nativeRequest: async (method, params) => {
    calls.push({ method, params });
    if (method === 'thread/read') return { thread: params.threadId === 'root' ? root : child };
    if (method === 'thread/turns/list') {
      return params.threadId === 'root' ? livePage([liveTurn({ id: 'turn-1', items: [
        { id: 'u1', type: 'userMessage', content: [{ type: 'text', text: 'hello' }] },
        { id: 'a1', type: 'agentMessage', text: 'done' },
      ] })]) : livePage();
    }
    if (method === 'thread/list') {
      return livePage(params.parentThreadId === 'root' ? [child] : []);
    }
    throw new Error('unexpected ' + method);
  } });
  const observed = await host.observe({ nativeSessionId: 'root', workspace: 'D:/work/p' });
  assert.deepEqual(observed.tree.nodes.map(node => [node.sessionId, node.parentSessionId, node.status]),
    [['root', null, 'idle'], ['child', 'root', 'idle']]);
  assert.equal(observed.histories.root.messages.length, 2);
  const childCall = calls.find(call => call.method === 'thread/list' && call.params.parentThreadId === 'root');
  assert.ok(childCall.params.sourceKinds.includes('subAgent'), 'subAgent source kinds are requested explicitly');
  assert.equal(calls.some(call => /state_5|rollout/i.test(JSON.stringify(call))), false);
  await assert.rejects(host.observe({ nativeSessionId: 'root', workspace: 'D:/work/other' }), { code: 'codex-native-binding-invalid' });
});

test('a post-delete thread/read rejection saying not loaded counts as deleted', async () => {
  let deleted = false;
  const host = createCodexHost({ nativeRequest: async method => {
    if (method === 'thread/read') {
      if (deleted) throw Object.assign(new Error('Native Desktop rejected thread/read: thread not loaded: root'),
        { code: 'codex-native-rpc-rejected', rpcMessage: 'thread/read: thread not loaded: root' });
      return { thread: liveThread({ id: 'root', cwd: 'D:/work/p' }) };
    }
    if (method === 'thread/list') return livePage();
    if (method === 'thread/delete') { deleted = true; return {}; }
    throw new Error('unexpected ' + method);
  } });
  assert.deepEqual(await host.destroy({ nativeSessionId: 'root', workspace: 'D:/work/p', ownedNodeIds: ['root'] }),
    { destroyed: true }, 'the deletion is confirmed even though the verification read rejects as not loaded');
});

test('an empty rollout while observing is running, never a transient error', async () => {
  const message = String.raw`rollout at C:\Users\test\.codex\sessions\2026\11\06\rollout-2026-11-06T23-10-00-xxx.jsonl is empty`;
  const host = createCodexHost({ nativeRequest: async method => {
    if (method === 'thread/read') throw Object.assign(new Error(
      `failed to read session metadata for thread: ${message}`), { code: 'codex-native-rpc-rejected', rpcMessage: message });
    throw new Error('unexpected ' + method);
  } });
  const observed = await host.observe({ nativeSessionId: 'thread-1', workspace: 'D:/work/p' });
  assert.equal(observed.tree.running, true);
  assert.equal(observed.tree.settled, false);
  assert.equal(observed.tree.nodes[0].status, 'running');
});

test('readCurrentModel treats an empty rollout as unknown, but propagates real read failures', async () => {
  const message = String.raw`rollout at C:\Users\test\.codex\sessions\2026\11\06\rollout-2026-11-06T23-10-00-xxx.jsonl is empty`;
  let mode = 'empty';
  const host = createCodexHost({ nativeRequest: async method => {
    if (method !== 'thread/read') throw new Error('unexpected ' + method);
    if (mode === 'empty') throw Object.assign(new Error(message),
      { code: 'codex-native-rpc-rejected', rpcMessage: message });
    if (mode === 'missing') throw Object.assign(new Error('thread not found'),
      { code: 'codex-native-rpc-rejected', rpcMessage: 'thread not found' });
    throw Object.assign(new Error('permission denied: thread/read'),
      { code: 'codex-native-rpc-rejected', rpcMessage: 'permission denied: thread/read' });
  } });
  assert.equal(await host.readCurrentModel('thread-1'), undefined, 'an empty rollout is not a model');
  mode = 'missing';
  await assert.rejects(host.readCurrentModel('thread-1'), { code: 'codex-thread-not-found', terminal: true });
  mode = 'denied';
  await assert.rejects(host.readCurrentModel('thread-1'),
    error => error.code === 'codex-native-rpc-rejected' && /permission denied/.test(error.message));
});

test('interrupt reaches a running native child even when the root turn already ended', async () => {
  const calls = [];
  const host = createCodexHost({ nativeRequest: async (method, params) => {
    calls.push([method, params]);
    if (method === 'thread/read') return { thread: liveThread({ id: params.threadId, cwd: 'D:/work/p' }) };
    if (method === 'thread/turns/list') return livePage(params.threadId === 'child'
      ? [liveTurn({ id: 'turn-child', status: 'inProgress', completedAt: null, durationMs: null })] : []);
    if (method === 'thread/list') return livePage(params.parentThreadId === 'root'
      ? [liveThread({ id: 'child', cwd: 'D:/work/p' })] : []);
    if (method === 'turn/interrupt') return {};
    throw new Error('unexpected ' + method);
  } });
  const result = await host.interrupt({ nativeSessionId: 'root', ownedNodeIds: ['root', 'child'] });
  assert.deepEqual(result.interruptedTurns, [{ threadId: 'child', turnId: 'turn-child' }]);
  assert.deepEqual(calls.filter(call => call[0] === 'turn/interrupt').map(call => call[1]),
    [{ threadId: 'child', turnId: 'turn-child' }]);
});

test('observe uses turn summaries and inspect hydrates one turn at a time', async () => {
  const calls = [];
  const host = createCodexHost({ nativeRequest: async (method, params) => {
    calls.push({ method, params });
    if (method === 'thread/read') return { thread: liveThread({ id: 'root', cwd: 'D:/work/p', updatedAt: 2 }) };
    if (method === 'thread/turns/list') return livePage([liveTurn({ id: 'turn-1', startedAt: 1793932679,
      items: [{ id: 'u1', type: 'userMessage', content: [{ type: 'text', text: 'hello' }] }] })]);
    if (method === 'thread/items/list') return { data: [
      { turnId: 'turn-1', item: { id: 'u1', type: 'userMessage', content: [{ type: 'text', text: 'hello' }] } },
      { turnId: 'turn-1', item: { id: 'a1', type: 'agentMessage', text: 'world' } },
    ], nextCursor: null };
    if (method === 'thread/list') return livePage();
    throw new Error('unexpected ' + method);
  } });
  await host.observe({ nativeSessionId: 'root', workspace: 'D:/work/p' });
  assert.equal(calls.find(call => call.method === 'thread/turns/list').params.itemsView, 'summary');
  const history = await host.readHistory({ nativeSessionId: 'root', maxMessages: 20 });
  assert.deepEqual(history.messages.map(message => message.text), ['hello', 'world']);
  assert.equal(calls.filter(call => call.method === 'thread/items/list').length, 1);
  assert.equal(calls.some(call => call.method === 'thread/turns/list'
    && call.params.itemsView === 'full'), false, 'observe never asks for a full turn page');
});

test('a summary observation keeps prior file changes instead of dropping them', () => {
  const first = projectCodexTurns(emptyProjection(), [liveTurn({ id: 'turn-1', status: 'completed', items: [
    { id: 'f1', type: 'fileChange', status: 'completed', changes: [{ path: 'D:/work/p/a.txt', kind: { type: 'add' } }] },
  ] })]);
  assert.equal(first.changes.length, 1);
  const next = projectCodexTurns(first, [liveTurn({ id: 'turn-1', status: 'completed', items: [
    { clientId: 'u1', type: 'userMessage', content: [{ type: 'text', text: 'summary only' }] },
    { clientId: 'a1', type: 'agentMessage', text: 'done' },
  ] })]);
  assert.deepEqual(next.changes, first.changes);
});

test('readHistory reports hasMore when an item page is truncated', async () => {
  const host = createCodexHost({ nativeRequest: async method => {
    if (method === 'thread/turns/list') return livePage([liveTurn({ id: 'turn-1', startedAt: 1 })]);
    if (method === 'thread/items/list') return { data: [], nextCursor: 'more-items' };
    throw new Error('unexpected ' + method);
  } });
  const page = await host.readHistory({ nativeSessionId: 'root', maxMessages: 20 });
  assert.equal(page.hasMore, true);
});

test('an idle thread reuses its observation without pulling turns or children', async () => {
  let updatedAt = 1, turnsReads = 0, childReads = 0;
  const host = createCodexHost({ nativeRequest: async (method, params) => {
    if (method === 'thread/read') return { thread: liveThread({ id: 'root', cwd: 'D:/work/p', updatedAt,
      model: 'gpt', modelProvider: 'openai' }) };
    if (method === 'thread/turns/list') { turnsReads++; return { data: [{ id: `turn-${turnsReads}`, status: 'completed', startedAt: 1,
      items: [{ id: `u-${turnsReads}`, type: 'userMessage', content: [{ type: 'text', text: 'hello' }] }] }] }; }
    if (method === 'thread/list') { childReads++; return { data: [] }; }
    throw new Error('unexpected ' + method);
  } });
  const first = await host.observe({ nativeSessionId: 'root', workspace: 'D:/work/p' });
  const second = await host.observe({ nativeSessionId: 'root', workspace: 'D:/work/p' });
  assert.deepEqual(second, first);
  assert.deepEqual([turnsReads, childReads], [1, 1], 'a stable idle thread is served from the cached projection');
  await host.observe({ nativeSessionId: 'root', workspace: 'D:/work/p', requests: { r: { status: 'unknown' } } });
  assert.deepEqual([turnsReads, childReads], [2, 2], 'an unconfirmed write forces a fresh observation');
  updatedAt = 2;
  await host.observe({ nativeSessionId: 'root', workspace: 'D:/work/p' });
  assert.deepEqual([turnsReads, childReads], [3, 3], 'a changed thread refreshes the page');
});

test('findCreatedSession is read-only, skips an unreadable candidate and confirms the marker', async () => {
  const startedAt = new Date().toISOString();
  const marker = markerLine('r', 'nonce');
  const createdAt = Math.floor(Date.parse(startedAt) / 1000);
  const calls = [];
  const host = createCodexHost({ nativeRequest: async (method, params) => {
    calls.push({ method, params });
    if (method === 'thread/list') return livePage([
      liveThread({ id: 'someone-else', cwd: 'D:/work/p', createdAt }),
      liveThread({ id: 'thread-1', cwd: 'D:/work/p', createdAt }),
    ]);
    if (method === 'thread/turns/list' && params.threadId === 'someone-else') throw new Error('not readable in this store');
    if (method === 'thread/turns/list') return livePage([liveTurn({ id: 'turn-1', startedAt: createdAt, items: [
      { clientId: 'u1', type: 'userMessage', content: [{ type: 'text', text: `work\n\n${marker}` }] },
    ] })]);
    if (method === 'thread/read') throw new Error('recovery must not hydrate a thread');
    throw new Error('unexpected ' + method);
  } });
  assert.deepEqual(await host.findCreatedSession({ workspace: 'D:/work/p', marker, startedAt }),
    { nativeSessionId: 'thread-1' }, 'one unreadable candidate does not abort the scan');
  assert.equal(calls.find(call => call.method === 'thread/list').params.limit, 100);
  assert.ok(calls.filter(call => call.method === 'thread/turns/list').every(call => call.params.itemsView === 'summary'));
  assert.equal(calls.some(call => call.method === 'thread/read'), false, 'recovery never hydrates a thread');
  assert.equal(calls.some(call => call.method === 'thread/resume'), false, 'recovery never resumes a user thread');
});

test('registration matches exact build and roster with current and legacy config environment names', async () => {
  const dir = directory(), home = path.join(dir, 'home'), workspace = path.join(dir, 'workspace');
  await mkdir(home, { recursive: true }); await mkdir(path.join(workspace, '.codex'), { recursive: true });
  const q = value => JSON.stringify(value.replaceAll('\\', '/'));
  const formal = path.join(dir, 'formal/mcp-server.mjs'), dev = path.join(dir, 'dev/mcp-server.mjs');
  const formalConfig = path.join(dir, 'formal/config.json'), devConfig = path.join(dir, 'dev/config.json');
  const current = path.join(dir, 'current/mcp-server.mjs');
  await writeFile(path.join(home, 'config.toml'), `[projects.${q(workspace)}]\ntrust_level = "trusted"\n[mcp_servers.renamed-production]\ncommand = ${q(process.execPath)}\nargs = [${q(formal)}]\n[mcp_servers.renamed-production.env]\nDSH_CONTROL_CONFIG = ${q(formalConfig)}\nFUTUREAIDE_CONTROL_CONFIG = ${q(devConfig)}\n`);
  await writeFile(path.join(workspace, '.codex/config.toml'), `[mcp_servers.custom-dev]\ncommand = ${q(process.execPath)}\nargs = [${q(dev)}]\n[mcp_servers.custom-dev.env]\nFUTUREAIDE_CONTROL_CONFIG = ${q(devConfig)}\n`);
  assert.equal((await readCodexMcpRegistration({ home, workspace, configPath: formalConfig, serverPath: formal })).serverName, 'renamed-production');
  assert.equal((await readCodexMcpRegistration({ home, workspace, configPath: devConfig, serverPath: dev })).serverName, 'custom-dev');
  await assert.rejects(readCodexMcpRegistration({ home, workspace, configPath: formalConfig, serverPath: dev }), { code: 'codex-registration-mismatch' });
  await assert.rejects(readCodexMcpRegistration({ home, workspace, configPath: devConfig, serverPath: dev, serverName: 'renamed-production' }), { code: 'codex-registration-mismatch' });
  await writeFile(path.join(home, 'config.toml'),
    `[mcp_servers.current]\ncommand = ${q(process.execPath)}\nargs = [${q(current)}]\n[mcp_servers.current.env]\nFUTUREAIDE_CONFIG = ${q(devConfig)}\nDSH_CONTROL_CONFIG = ${q(formalConfig)}\n`,
    { flag: 'a' });
  assert.equal((await readCodexMcpRegistration({ home, workspace, configPath: devConfig, serverPath: current, serverName: 'current' })).serverName, 'current');
  await assert.rejects(readCodexMcpRegistration({ home, workspace, configPath: formalConfig, serverPath: current, serverName: 'current' }), { code: 'codex-registration-mismatch' });
});

test('native callback registration uses real stdio schemas without opening or initializing a roster', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'fa-native-reg-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const home = path.join(root, 'home');
  const workspace = path.join(root, 'workspace');
  const configPath = path.join(root, 'config.json');
  const stateDirectory = path.join(root, 'state');
  const serverPath = fileURLToPath(new URL('../src/mcp-server.mjs', import.meta.url));
  await Promise.all([mkdir(home), mkdir(workspace)]);
  await writeFile(configPath, JSON.stringify({ workspace, stateDirectory, idleSessionCleanup: false }));
  const registration = [
    '[mcp_servers.desktop-report]', 'command = ' + JSON.stringify(process.execPath),
    'args = [' + JSON.stringify(serverPath) + ']',
    'env = { FUTUREAIDE_CONFIG = ' + JSON.stringify(configPath) + ' }',
  ].join('\n') + '\n';
  const filename = path.join(home, 'config.toml');
  await writeFile(filename, registration);
  const result = await probeCodexReportRegistration({ home, workspace, configPath });
  assert.equal(result.ready, true, JSON.stringify(result));
  assert.equal(result.serverName, 'desktop-report');
  assert.deepEqual(result.tools, ['ask_parent', 'report_parent', 'feedback']);
  assert.equal(result.sessionVerified, false);
  await assert.rejects(stat(stateDirectory), { code: 'ENOENT' });

  await writeFile(filename, registration + 'disabled_tools = ["report_parent"]\n');
  const disabled = await probeCodexReportRegistration({ home, workspace, configPath });
  assert.equal(disabled.reason.code, 'codex-report-tools-missing');
  await assert.rejects(stat(stateDirectory), { code: 'ENOENT' });
});
