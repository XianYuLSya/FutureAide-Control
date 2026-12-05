import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createAgyCliBackend } from '../src/agy-cli-backend.mjs';
import { AGY_TURN_FILES, applyAgyLine, createAgyTurnState } from '../src/agy-cli-runner.mjs';

test('Agy billing reconciles native counters before grouping requests by task', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'agy-usage-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const record = { sessionId: 'member', task: { taskId: 'second' } };
  let persisted = { seq: 0, requests: {} };
  const makeBackend = () => createAgyCliBackend(record, {
    requestDirectory: () => root,
    readNativeState: () => structuredClone(persisted),
    writeNativeState: value => { persisted = structuredClone(value); },
    readParentSubmissions: async () => ({}),
  });
  const iso = seconds => new Date(seconds * 1000).toISOString();
  const counters = (input, output, cached, total) => ({
    input_tokens: input, output_tokens: output, cache_read_tokens: cached, total_tokens: total,
  });
  const result = (conversation_id, usage) => ({ event: 'result', result: {
    conversation_id, status: 'SUCCESS', response: 'done', duration_seconds: 900, usage,
  } });
  const step = (step_index, usage) => ({ event: 'step_update', step_update: { step_index, usage } });
  async function addRequest(id, taskId, conversationId, baseline, clock, frames, { legacy = false, processExit = true } = {}) {
    const dir = path.join(root, 'agy-cli', 'turns', id);
    await mkdir(dir, { recursive: true });
    const turn = { requestId: id, taskId, conversationId: baseline, resume: baseline !== null };
    const state = createAgyTurnState({ ...turn, conversationId: baseline });
    state.startedAt = iso(1);
    state.executionStartedAt = clock && iso(clock[0]);
    const ndjson = frames.map(frame => JSON.stringify(frame)).join('\n') + '\n';
    for (const frame of frames) applyAgyLine(state, JSON.stringify(frame));
    Object.assign(state, { state: 'ended', phase: 'exited', endedAt: clock && iso(clock[1]),
      executionEndedAt: processExit && clock ? iso(clock[1]) : null });
    await writeFile(path.join(dir, AGY_TURN_FILES.turn), JSON.stringify(turn));
    await writeFile(path.join(dir, AGY_TURN_FILES.stdout), ndjson);
    if (legacy) delete state.usageSample;
    await writeFile(path.join(dir, AGY_TURN_FILES.state), JSON.stringify(state));
    assert.equal(state.conversationId, conversationId);
    persisted.requests[id] = { taskId, status: 'accepted', ...(legacy ? { usage: state.usage,
      terminal: { endSeq: ++persisted.seq } } : {}) };
    if (!legacy) persisted.active = id;
  }

  const n1 = counters(80, 20, 600, 100);
  await addRequest('request-1', 'first', 'native-1', null, [10, 22], [result('native-1', n1)], { legacy: true });
  const old = structuredClone(persisted.requests['request-1']);
  const first = await makeBackend().observe();

  const n2 = result('native-1', counters(120, 40, 850, 160));
  await addRequest('request-2', 'second', 'native-1', 'native-1', [322, 331], [n2, n2]);
  const second = await makeBackend().observe();
  assert.deepEqual({ first: first.agentUsage, second: second.usage, member: second.agentUsage }, {
    first: { inputTokens: 80, outputTokens: 20, cachedTokens: 600, totalTokens: 100, durationSec: 12 },
    second: { inputTokens: 40, outputTokens: 20, cachedTokens: 250, totalTokens: 60, durationSec: 9 },
    member: { inputTokens: 120, outputTokens: 40, cachedTokens: 850, totalTokens: 160, durationSec: 21 },
  });
  assert.deepEqual(second.usageDetails, { source: 'agy-cli', tokenUnit: 'tokens', durationUnit: 'seconds',
    durationSources: ['worker-exit'], unknownRequests: {} });
  assert.deepEqual((await makeBackend().observe()).agentUsage, second.agentUsage);
  assert.deepEqual(persisted.requests['request-1'], old);

  const repeatedStep = step(4, counters(8, 2, 9, 10));
  await addRequest('request-3', 'second', 'native-1', 'native-1', null, [
    repeatedStep, repeatedStep, step(4, { cache_read_tokens: 12 }), step(5, counters(3, 1, 4, 4)),
    result('native-1', { input_tokens: 0, total_tokens: 0 }),
  ]);
  const reset = await makeBackend().observe();
  assert.deepEqual(reset.usage, { inputTokens: 51, outputTokens: 23, cachedTokens: 266, totalTokens: 74, durationSec: 9 });
  assert.equal(reset.usageDetails.unknownRequests.durationSec, 1);

  await addRequest('request-4', 'second', 'native-1', 'native-1', null, [result('native-1', counters(25, 56, 899, 30))]);
  const resumed = await makeBackend().observe();
  assert.deepEqual(resumed.usage, { inputTokens: 76, outputTokens: 23, cachedTokens: 266, totalTokens: 104, durationSec: 9 });
  assert.equal(resumed.usageDetails.unknownRequests.cachedTokens, 1);

  await addRequest('request-5', 'second', 'native-2', null, [500, 507], [result('native-2', counters(9, 6, 50, 15))]);
  const switched = await makeBackend().observe();
  assert.deepEqual(switched.usage, { inputTokens: 85, outputTokens: 29, cachedTokens: 316, totalTokens: 119, durationSec: 16 });

  await addRequest('request-6', 'second', 'native-3', 'native-3', null, [
    step(1, { output_tokens: 3 }), result('native-3', counters(900, 200, 1000, 1100)),
  ]);
  const adopted = await makeBackend().observe();
  assert.deepEqual(adopted.usage, { inputTokens: 85, outputTokens: 32, cachedTokens: 316, totalTokens: 119, durationSec: 16 });
  assert.equal(adopted.usageDetails.unknownRequests.totalTokens, 1);

  await addRequest('request-7', 'second', 'native-2', 'native-2', null, [result('native-2', counters(7, 4, 20, 11))]);
  assert.deepEqual((await makeBackend().observe()).usage, adopted.usage);
  await addRequest('request-8', 'second', 'native-2', 'native-2', null, [result('native-2', counters(12, 9, 80, 21))]);
  assert.deepEqual((await makeBackend().observe()).usage, adopted.usage, 'an uncorroborated decrease leaves no next baseline');

  persisted.requests['request-without-archive'] = { taskId: 'first', status: 'accepted',
    usage: { totalTokens: 1000, durationSec: 500 }, terminal: { endSeq: ++persisted.seq } };
  await addRequest('request-9', 'second', 'native-4', 'native-4', [601, 608], [result('native-4', counters(300, 200, 600, 500))],
    { legacy: true, processExit: false });
  const unknown = await makeBackend().observe();
  assert.deepEqual(unknown.usage, adopted.usage);
  assert.equal(unknown.agentUsage.totalTokens, 219);

  await addRequest('request-10', 'second', 'native-5', null, [620, 624], [
    { event: 'init', conversation_id: 'native-5' }, step(1, counters(4, 2, 50, 6)),
  ]);
  assert.deepEqual((await makeBackend().observe()).usage,
    { inputTokens: 89, outputTokens: 34, cachedTokens: 366, totalTokens: 125, durationSec: 20 });
});
