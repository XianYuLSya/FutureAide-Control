import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { ownerIdForSource, TRUSTED_CALLER } from '../src/calling-context.mjs';
import { createCodexCliBackend } from '../src/codex-cli-backend.mjs';
import * as runner from '../src/codex-cli-runner.mjs';
import { createScopedAgents } from '../src/scoped-agents.mjs';

const counters = (input_tokens, output_tokens, cached_input_tokens) => ({ input_tokens, output_tokens, cached_input_tokens });
const complete = (usage, duration_ms) => ({ type: 'turn.completed', usage, duration_ms });
const usage = (inputTokens, outputTokens, cachedTokens, durationSec) =>
  ({ inputTokens, outputTokens, cachedTokens, totalTokens: inputTokens + outputTokens, durationSec });

async function workspace(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'codex-accounting-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  return root;
}

async function fixture(t) {
  const root = await workspace(t);
  const record = { sessionId: 'member', task: { taskId: 'current' } };
  let value = { seq: 0, requests: {} };
  const observe = () => createCodexCliBackend(record, {
    requestDirectory: () => root,
    readNativeState: () => structuredClone(value),
    writeNativeState: next => { value = structuredClone(next); },
    readParentSubmissions: async () => ({}),
  }).observe();
  async function add(requestId, threadId, resume, events, { taskId = 'current', legacy = false } = {}) {
    const dir = path.join(root, 'codex-cli', 'turns', requestId);
    await mkdir(dir, { recursive: true });
    const turn = { requestId, taskId, threadId: resume ? threadId : null, resume };
    const state = runner.createCodexTurnState(turn);
    const lines = [{ type: 'thread.started', thread_id: threadId }, ...events].map(event => JSON.stringify(event));
    for (const line of lines) runner.applyCodexLine(state, line);
    Object.assign(state, { state: 'ended', phase: 'exited' });
    if (legacy) delete state.usageScope;
    await writeFile(path.join(dir, runner.CODEX_TURN_FILES.turn), JSON.stringify(turn));
    await writeFile(path.join(dir, runner.CODEX_TURN_FILES.state), JSON.stringify(state));
    await writeFile(path.join(dir, runner.CODEX_TURN_FILES.stdout), lines.join('\n') + '\n');
    value.requests[requestId] = { taskId, afterSeq: value.seq, status: 'accepted' };
    if (legacy) Object.assign(value.requests[requestId], { usage: state.usage, terminal: { endSeq: ++value.seq } });
    else value.active = requestId;
    return observe();
  }
  return { add, observe, native: () => value };
}

test('Codex reconciles thread totals before task filtering and retains request clocks and receipts', async t => {
  const { add, observe, native } = await fixture(t);
  const first = await add('one', 'a', false, [complete(counters(100, 20, 70), 4300)], { taskId: 'old', legacy: true });
  assert.deepEqual(first.agentUsage, usage(100, 20, 70, 4.3));
  assert.equal(first.usage, undefined);
  const old = structuredClone(native().requests.one);
  const next = complete(counters(130, 26, 90), 1200);
  const second = await add('two', 'a', true, [next, next]);
  assert.deepEqual(second.usage, usage(30, 6, 20, 1.2));
  assert.deepEqual(second.agentUsage, usage(130, 26, 90, 5.5));
  assert.deepEqual(native().requests.two.usage, usage(130, 26, 90, 1.2));
  const equal = await add('three', 'a', true, [complete(next.usage, 200)]);
  assert.deepEqual(equal.usage, usage(30, 6, 20, 1.4));
  const fresh = await add('compact', 'b', false, [complete(counters(10, 2, 3), 300)]);
  assert.deepEqual(fresh.agentUsage, usage(140, 28, 93, 6));
  const again = await add('four', 'a', true, [complete(counters(140, 27, 95), 50)]);
  assert.deepEqual(again.usage, usage(50, 9, 28, 1.75));
  assert.deepEqual(again.agentUsage, usage(150, 29, 98, 6.05));
  assert.deepEqual(again.usageDetails.unknownRequests, {});
  assert.deepEqual((await observe()).agentUsage, again.agentUsage);
  assert.deepEqual(native().requests.one, old);
});

test('Codex never charges another task for gaps, adopted threads, missing archives or unexplained decreases', async t => {
  const { add, observe, native } = await fixture(t);
  await add('one', 'a', false, [complete(counters(100, 20, 70), 100)], { taskId: 'old' });
  await add('gap', 'a', true, [], { taskId: 'old' });
  const after = await add('resumed', 'a', true, [complete(counters(180, 35, 100), 200)]);
  assert.deepEqual(after.agentUsage, usage(180, 35, 100, 0.3));
  assert.deepEqual(after.usage, usage(0, 0, 0, 0.2));
  assert.equal(after.usageDetails.unknownRequests.totalTokens, 1);
  await add('missing', 'a', true, []);
  const bridged = await add('next', 'a', true, [complete(counters(240, 40, 140), 500)]);
  assert.deepEqual(bridged.usage, usage(60, 5, 40, 0.7));
  await add('adopted', 'c', true, [complete(counters(900, 30, 20), 400)]);
  await add('known', 'c', true, [complete(counters(950, 33, 25), 100)]);
  await add('decreased', 'a', true, [complete(counters(200, 50, 145), 50)]);
  await add('recovery', 'a', true, [complete(counters(260, 51, 150), 100)]);
  native().requests.lost = { taskId: 'current', status: 'accepted', usage: { totalTokens: 9999 }, terminal: { endSeq: 90 } };
  const partial = await observe();
  assert.deepEqual(partial.usage, usage(110, 8, 45, 1.35));
  assert.deepEqual(partial.agentUsage, usage(290, 43, 145, 1.45));
  assert.equal(partial.usageDetails.unknownRequests.totalTokens, 6);
  assert.equal(partial.usageDetails.unknownRequests.durationSec, 2);
});

test('Codex token_count totals survive a duration-only completion, compatibility usage stays request-local', async t => {
  const { add } = await fixture(t);
  const count = total_token_usage => ({ type: 'token_count', info: { total_token_usage } });
  await add('one', 'a', false, [count(counters(100, 20, 70)), complete(undefined, 2300)]);
  const next = await add('two', 'a', true, [count(counters(140, 25, 90)), complete(undefined, 100)]);
  assert.deepEqual(next.usage, usage(140, 25, 90, 2.4));
  await add('three', 'b', false, [complete({ prompt_tokens: 20, completion_tokens: 2 }, 100)]);
  const local = await add('four', 'b', true, [complete({ prompt_tokens: 25, completion_tokens: 4 }, 300)]);
  assert.deepEqual(local.usage, usage(185, 31, 90, 2.8));
});

for (const handoff of [false, true]) {
  test('Codex reconciled totals survive ' + (handoff ? 'a new account' : 'a stopped member resuming'), async t => {
    const root = await mkdtemp(path.join(tmpdir(), 'codex-resume-accounting-'));
    const old = usage(100, 20, 70, 4);
    const added = usage(30, 6, 15, 2);
    const total = usage(130, 26, 85, 6);
    const threadId = handoff ? 'fresh' : 'original';
    const adapter = (record, deps) => {
      const backend = createCodexCliBackend(record, { ...deps, callerEnv: {}, runner: {
        probeCodexCli: async () => ({ ok: true }),
        startCodexTurn: async () => ({ accepted: true }),
        readCodexTurn: async (_directory, { expectedRequestId }) => ({
          requestId: expectedRequestId, state: 'running', sessionStarted: true, threadId,
          usageInfo: { threadId, newThread: handoff, scope: 'thread' },
          usage: handoff ? added : { ...total, durationSec: 2 },
        }),
      } });
      backend.models = async () => ({
        default: { provider: 'openai', model: 'fixture' }, routableProviders: ['openai'],
        groups: [{ id: 'openai', models: [{ id: 'fixture', name: 'Fixture', reasoningEfforts: ['low'], defaultEffort: 'low' }] }],
      });
      return backend;
    };
    const service = createScopedAgents({
      workspace: root, stateDirectory: path.join(root, 'state'), cliRoutes: { 'codex-cli': 'direct' }, idleSessionCleanup: false,
    }, {
      backendAdapters: { 'codex-cli': adapter }, startSharedMonitor: async () => true,
      captureFiles: async () => ({ available: false }),
    });
    t.after(async () => {
      await service.drainPolls();
      service.close();
      await rm(root, { recursive: true, force: true, maxRetries: 5 });
    });
    const boss = { [TRUSTED_CALLER]: { source: 'antigravity', conversationId: 'fixture', workspace: root }, contract: '2.6' };
    const agentId = 'member';
    const target = 'codex-cli';
    service.store.insert({
      agentId, target, name: agentId, sessionId: 'session', ownerId: ownerIdForSource('antigravity', 'fixture'),
      workspace: root, rootWorkspace: root, created: true, lifetime: 'persistent', createdAt: new Date().toISOString(),
      state: 'failed', ...(handoff ? { error: { code: 'account-switched' } } : {}),
      historicalUsage: { totalTokens: 999 }, usage: { totalTokens: 1119 },
      task: { taskId: 'before', requestId: 'initial', message: 'Prior task', state: 'failed', usage: old,
        dispatches: [{ requestId: 'initial', state: 'failed', accepted: true }], answers: [] },
    });
    service.store.saveBackendState(agentId, { seq: 1, threadId: 'original', started: true, requests: {
      initial: { taskId: 'before', status: 'accepted', terminal: { endSeq: 1 }, usage: old,
        usageInfo: { threadId: 'original', scope: 'thread', newThread: true } },
    } });
    const send = service.send.bind(service);
    let observedBeforeSend;
    service.send = async (...args) => {
      observedBeforeSend = service.store.get(agentId);
      return send(...args);
    };
    const result = await service.manageTeam({ action: 'resume', name: agentId, message: 'Continue' }, boss);
    assert.equal(result.mode, handoff ? 'handoff-new-account' : 'native-resume', JSON.stringify(result));
    assert.deepEqual(observedBeforeSend.usage, old);
    assert.equal(observedBeforeSend.historicalUsage, undefined);
    assert.deepEqual(observedBeforeSend.codexPriorSessionsUsage, handoff ? old : undefined);
    for (let i = 0; i < 2; i++) {
      await service.poll(agentId);
      const member = service.store.get(agentId);
      assert.deepEqual(member.usage, total);
      assert.deepEqual(member.task.usage, added);
      assert.deepEqual(member.task.usageDetails.unknownRequests, {});
      assert.equal(member.historicalUsage, undefined);
    }
    assert.deepEqual(service.store.historyFor(agentId)[0].usage, old);
  });
}
