import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createCodexCliBackend } from '../src/codex-cli-backend.mjs';
import { RosterStore } from '../src/roster-store.mjs';
import { createScopedMonitor } from '../src/scoped-monitor.mjs';
import { readCodexTurn, startCodexTurn, LOST_HEARTBEAT_MS } from '../src/codex-cli-runner.mjs';

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'codex-poll-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const directory = path.join(root, 'codex-cli', 'turns', 'r');
  await fs.mkdir(directory, { recursive: true });
  const file = name => path.join(directory, name);
  let revision = 0;
  const write = async (name, value) => {
    await fs.writeFile(file(name), JSON.stringify(value));
    const stamp = Math.floor(Date.now() / 1000) + 0.123456 + (++revision * 0.001);
    await fs.utimes(file(name), stamp, stamp);
  };
  const requestId = 'r';
  const now = new Date().toISOString();
  const state = { requestId, state: 'running', startedAt: now, lastEventAt: now,
    lastStep: 'input', diagnosticsRedacted: 5 };
  await write('turn.json', { requestId, startedAt: now });
  await write('state.json', state);
  const poll = (isAlive = () => true) => readCodexTurn(directory, { view: 'lifecycle', isAlive });
  return { root, directory, file, write, now, state, poll };
}

function countReads(t) {
  const counts = {};
  const original = fs.readFile;
  t.mock.method(fs, 'readFile', async (file, ...args) => {
    const name = path.basename(file);
    counts[name] = (counts[name] ?? 0) + 1;
    return original(file, ...args);
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  return counts;
}

test('poll observe and turn reuse one lifecycle decode, while history preserves all redacted messages in order', async t => {
  const { root, write, directory, now, state } = await fixture(t);
  const messages = Array.from({ length: 400 }, (_, i) => ({ role: 'assistant', text: i + 'x'.repeat(2300) }));
  messages[5].text = '--proxy-user fixture:secret';
  await write('state.json', { ...state, messages });
  const counts = countReads(t);
  const taskId = 'task';
  const native = { active: 'r', requests: { r: { taskId, status: 'accepted' } } };
  let clock = Date.parse(now) + 3000;
  let locks = 0, loads = 0;
  const record = { agentId: 'a', sessionId: 's', task: { taskId } };
  const backend = createCodexCliBackend(record, {
    load: () => { loads++; return record; },
    withHostLock: (action, { key }) => { assert.equal(key, 'a'); locks++; return action(); },
    requestDirectory: () => root, readNativeState: () => native, now: () => clock,
    readParentSubmissions: async () => ({}),
  });
  for (let index = 0; index < 10; index++) {
    const view = await backend.observe();
    assert.equal(view.silentSeconds, index + 3);
    assert.equal(view.activity, (index + 3) + 's前 · input');
    assert.equal(view.activityAt, now);
    assert.equal(view.activityStep, 'input');
    const observationSnapshot = backend.takeObservedTurnSnapshot();
    assert.ok(observationSnapshot);
    assert.equal(backend.takeObservedTurnSnapshot(), undefined);
    assert.deepEqual(await backend.turn({ requestId: 'r', observationSnapshot }), { state: 'running', correlation: 'request-id' });
    clock += 1000;
  }
  assert.deepEqual([locks, loads, counts['turn.json'], counts['cancel.json']], [10, 10, 10, 10]);
  assert.equal(counts['state.json'], 1);
  assert.equal(counts['stdout.stream.jsonl'] ?? 0, 0);
  assert.equal(counts['stderr.log'] ?? 0, 0);
  const full = await readCodexTurn(directory);
  const history = await backend.history({ maxMessages: 400 });
  assert.equal(full.messages.length, 400);
  assert.deepEqual(full.messages, messages.map((message, index) =>
    index === 5 ? { ...message, text: '--proxy-user [redacted]' } : message));
  assert.equal(JSON.stringify(history.messages), JSON.stringify(full.messages));
  assert.equal(history.hasMore, false);
});

test('lifecycle evidence follows same-size same-time atomic replacements, heartbeat, PID and cancel', async t => {
  const { write, file, state, poll } = await fixture(t);
  const first = { ...state, pid: 12345678 };
  await write('state.json', first);
  assert.equal((await poll()).lastStep, 'input');
  const stamp = Math.floor(Date.now() / 1000) + 0.123456;
  await write('replacement', { ...first, lastStep: 'other' });
  // Give both files precisely the same stored timestamp before warming the cache.
  for (const name of ['state.json', 'replacement']) await fs.utimes(file(name), stamp, stamp);
  const firstStat = await fs.stat(file('state.json'), { bigint: true });
  const nextStat = await fs.stat(file('replacement'), { bigint: true });
  assert.equal(firstStat.mtimeNs, nextStat.mtimeNs);
  assert.equal(firstStat.size, nextStat.size);
  assert.notEqual(firstStat.ino, nextStat.ino);
  assert.equal((await poll()).lastStep, 'input');
  await fs.rename(file('replacement'), file('state.json'));
  assert.equal((await poll()).lastStep, 'other');
  assert.equal((await poll(() => false)).state, 'failed');
  await write('cancel.json', { requestId: 'r', stopped: true });
  assert.equal((await poll(() => false)).state, 'cancelled');
  assert.equal((await poll()).state, 'running');
  await fs.unlink(file('cancel.json'));
  await write('state.json', state);
  assert.equal((await poll()).state, 'running');
  t.mock.method(Date, 'now', () => Date.parse(state.startedAt) + LOST_HEARTBEAT_MS + 1);
  assert.equal((await poll()).state, 'failed');
  await write('terminal.json', { requestId: 'r', state: 'completed', phase: 'exited' });
  assert.equal((await poll()).state, 'ended');
  await fs.writeFile(file('state.json'), '{');
  assert.equal((await poll()).state, 'ended');
  await fs.unlink(file('terminal.json'));
  await assert.rejects(poll(), SyntaxError);
});

test('pooled launch acknowledgement leaves the child’s current attempt intact', async t => {
  const { directory, root, write, file } = await fixture(t);
  const child = { requestId: 'r', workerPid: 43, threadId: 'child-attempt' };
  const state = { ...child, state: 'running', phase: 'running' };
  const result = await startCodexTurn({ directory, workspace: root, cli: process.execPath, requestId: 'r',
    message: 'offline', config: { cliRoutes: { 'codex-cli': 'direct' }, codexFallbackHomes: [] } }, {
    env: { CODEX_HOME: path.join(root, 'isolated') },
    spawnWorker: async () => {
      await write('turn.json', child);
      await write('state.json', state);
      return { pid: 42 };
    },
  });
  assert.equal(result.workerPid, 43);
  assert.deepEqual(JSON.parse(await fs.readFile(file('turn.json'), 'utf8')), child);
  assert.deepEqual(JSON.parse(await fs.readFile(file('state.json'), 'utf8')), state);
});

for (const view of [undefined, 'lifecycle']) {
  test(`${view ?? 'full'} pooled Codex keeps its acknowledged PID while admission is pending`, async t => {
    const { directory, root, write, file } = await fixture(t);
    const input = { directory, workspace: root, cli: process.execPath, requestId: 'r', message: 'offline',
      config: { cliRoutes: { 'codex-cli': 'direct' }, codexFallbackHomes: [] } };
    const env = { CODEX_HOME: path.join(root, 'isolated') };
    const result = await startCodexTurn(input, { env, spawnWorker: () => ({ pid: 42 }) });
    assert.equal(result.workerPid, 42);
    const starting = JSON.parse(await fs.readFile(file('state.json'), 'utf8'));
    const read = (isAlive = pid => pid === 42) => readCodexTurn(directory, { view, expectedRequestId: 'r', isAlive });
    assert.equal((await read(() => false)).error?.code, 'codex-turn-worker-lost');
    t.mock.method(Date, 'now', () => Date.parse(starting.heartbeatAt) + LOST_HEARTBEAT_MS + 1000);
    const live = await read();
    assert.deepEqual([live.state, live.workerPid, live.executionPending], ['running', 42, true]);
    await write('state.json', { ...starting, workerPid: 43 });
    assert.equal((await read()).error?.code, 'codex-turn-worker-lost', 'a later worker claim takes precedence');
    await write('state.json', starting);
    await write('worker-pid.json', { requestId: 'other', workerPid: 42 });
    assert.equal((await read()).error?.code, 'codex-turn-worker-lost');
    await write('worker-pid.json', { requestId: 'r', workerPid: 42 });
    await write('terminal.json', { requestId: 'r', state: 'completed', phase: 'exited' });
    assert.equal((await read()).state, 'ended');
  });

  test(`${view ?? 'full'} liveness recheck uses a new heartbeat or live PID only for the same request`, async t => {
    const { directory, file, write, state } = await fixture(t);
    const stale = { ...state, heartbeatAt: new Date(Date.now() - LOST_HEARTBEAT_MS - 1000).toISOString() };
    const original = fs.readFile;
    // Publish between the first state read and the terminal recheck, after any cache validation.
    t.mock.method(fs, 'readFile', async (filename, ...args) => {
      if (filename === file('cancel.json')) await fs.rename(file('next.json'), file('state.json'));
      return original(filename, ...args);
    });
    syncBuiltinESMExports();
    t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
    const read = async next => {
      await write('state.json', stale);
      await write('next.json', next);
      return readCodexTurn(directory, { view, expectedRequestId: 'r', isAlive: pid => pid === 12345 });
    };
    const fresh = { ...state, heartbeatAt: state.startedAt, lastStep: 'resumed' };
    const claimed = { ...stale, workerPid: 12345 };
    const beat = await read(fresh);
    const live = await read(claimed);
    assert.deepEqual([beat.state, beat.lastStep, live.state, live.workerPid], ['running', 'resumed', 'running', 12345]);
    assert.equal((await read(stale)).error.code, 'codex-turn-worker-lost');
    assert.equal((await read({ ...claimed, requestId: 'other' })).error.code, 'codex-turn-worker-lost');
    await write('terminal.json', { requestId: 'r', state: 'completed', phase: 'exited' });
    assert.equal((await read(fresh)).state, 'ended');
  });
}

test('legacy poll reuses unchanged log evidence and sees new credentials and evidence removal', async t => {
  const { write, file, state, directory, poll } = await fixture(t);
  await write('turn.json', { requestId: 'r', route: { mode: 'manual' } });
  await write('state.json', { ...state, diagnosticsRedacted: 4, lastStep: 'rejected aaa:one at endpoint',
    rawTail: ['x'.repeat(32 * 1024)], messages: [{ role: 'assistant', text: 'http://bbb:two@proxy.example' }] });
  await fs.writeFile(file('stderr.log'), 'via http://aaa:one@proxy.example');
  await fs.writeFile(file('stdout.stream.jsonl'), JSON.stringify({ msg: 'http://ccc:three@other.example' }));
  const stamp = Math.floor(Date.now() / 1000) + 0.123456;
  for (const name of ['stderr.log', 'stdout.stream.jsonl']) await fs.utimes(file(name), stamp, stamp);
  const counts = countReads(t);
  assert.equal((await poll()).lastStep, 'rejected [redacted] at endpoint');
  await poll();
  assert.equal(counts['state.json'], 1);
  assert.equal(counts['stderr.log'], 1);
  assert.equal(counts['stdout.stream.jsonl'], 1);
  const compareWithHistory = async () => assert.equal((await poll()).lastStep, (await readCodexTurn(directory)).lastStep);
  await fs.writeFile(file('stderr-next'), 'via http://zzz:one@proxy.example');
  await fs.rename(file('stderr-next'), file('stderr.log'));
  await compareWithHistory();
  await write('state.json', { ...state, diagnosticsRedacted: 4, lastStep: 'rejected bbb:two at endpoint',
    messages: [{ role: 'assistant', text: 'http://bbb:two@proxy.example' }] });
  await fs.unlink(file('stdout.stream.jsonl'));
  await compareWithHistory();
  assert.equal((await poll()).lastStep, 'rejected [redacted] at endpoint');
});

test('poll retries a changing file and bypasses retention for oversized projections and coarse timestamps', async t => {
  const { write, file, state, poll } = await fixture(t);
  const original = fs.readFile;
  let reads = 0;
  let replace = true;
  t.mock.method(fs, 'readFile', async (filename, ...args) => {
    const text = await original(filename, ...args);
    if (filename === file('state.json')) {
      reads++;
      if (replace) {
        replace = false;
        await write('next.json', { ...state, lastStep: 'new activity' });
        await fs.rename(file('next.json'), filename);
      }
    }
    return text;
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  assert.equal((await poll()).lastStep, 'new activity');
  const warmed = reads;
  assert.equal((await poll()).lastStep, 'new activity');
  assert.equal(reads, warmed);

  // A large non-history lifecycle field must stay readable without occupying the cache.
  await write('state.json', { ...state, usage: { detail: 'x'.repeat(32 * 1024) } });
  assert.equal((await poll()).usage.detail.length, 32 * 1024);
  const firstOversized = reads;
  await poll();
  assert.ok(reads > firstOversized);
  await write('state.json', state);
  const seconds = Math.floor(Date.now() / 1000);
  await fs.utimes(file('state.json'), seconds, seconds);
  await poll();
  const coarse = reads;
  await poll();
  assert.ok(reads > coarse);
});

function pollBackend(root, record, overrides = {}) {
  let native = { active: 'r', requests: {
    r: { taskId: record.task.taskId, status: 'accepted' },
    older: { taskId: record.task.taskId, status: 'accepted', terminal: { endSeq: 1, completionReason: { kind: 'completed' } } },
  } };
  return createCodexCliBackend(record, { requestDirectory: () => root,
    readNativeState: () => structuredClone(native), writeNativeState: value => { native = value; },
    readParentSubmissions: async () => ({}), ...overrides });
}

test('Codex observed running receipt is private, request-bound and consumed once; independent turn sees atomic completion', async t => {
  const { root, write, file, state } = await fixture(t);
  const record = { agentId: 'a', sessionId: 's', task: { taskId: 't' } };
  const counts = countReads(t);
  const backend = pollBackend(root, record);
  async function take() {
    await backend.observe();
    const receipt = backend.takeObservedTurnSnapshot();
    assert.ok(backend.turnSnapshotValid(receipt));
    return receipt;
  }
  const first = await take();
  const second = await take();
  assert.equal(backend.turnSnapshotValid(first), false);
  assert.equal(backend.turnSnapshotValid({ ...second }), false);
  assert.equal(pollBackend(root, record).turnSnapshotValid(second), false);
  const older = await backend.turn({ requestId: 'older', observationSnapshot: second });
  assert.equal(older.state, 'ended');
  assert.equal(backend.turnSnapshotValid(second), false);
  const replay = await take();
  await backend.turn({ requestId: 'r', observationSnapshot: replay });
  const reads = counts['turn.json'];
  await write('next', { ...state, state: 'failed', phase: 'exited', error: { code: 'fixture', message: 'finished' } });
  await fs.rename(file('next'), file('state.json'));
  const result = await backend.turn({ requestId: 'r', observationSnapshot: replay });
  assert.equal(counts['turn.json'], reads + 1);
  assert.equal(result.state, 'ended');
  assert.equal(result.failure.code, 'fixture');
  assert.deepEqual(await backend.turn({ requestId: 'r' }), result);
  await backend.observe();
  assert.equal(backend.takeObservedTurnSnapshot(), undefined);
});

test('overlapping Codex observations, attempted answers and compact-switch evidence invalidate running receipts', async t => {
  const { root, file, state, write } = await fixture(t);
  const record = { agentId: 'a', sessionId: 's', task: { taskId: 't' } };
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  let pause = true;
  const backend = pollBackend(root, record, {
    readParentSubmissions: async () => {
      if (pause) { pause = false; entered.resolve(); await release.promise; }
      return {};
    },
  });
  const first = backend.observe();
  await entered.promise;
  await backend.observe();
  assert.equal(backend.takeObservedTurnSnapshot(), undefined);
  release.resolve();
  await first;
  assert.equal(backend.takeObservedTurnSnapshot(), undefined);
  await backend.observe();
  const answered = backend.takeObservedTurnSnapshot();
  await assert.rejects(backend.answer({ answerId: 'a', message: 'go', questionIds: [] }), { code: 'invalid-question-selector' });
  assert.equal(backend.turnSnapshotValid(answered), false);

  await backend.observe();
  const compact = backend.takeObservedTurnSnapshot();
  assert.ok(backend.turnSnapshotValid(compact));
  await backend.compactSwitchRequest('r');
  assert.ok(backend.turnSnapshotValid(compact), 'a missing compact request has no effect');
  await fs.writeFile(file('compact-switch-request.json'), '{}');
  await backend.compactSwitchRequest('r');
  assert.equal(backend.turnSnapshotValid(compact), false);
  await write('state.json', { ...state, state: 'cancelled', phase: 'exited' });
  assert.equal((await backend.turn({ requestId: 'r', observationSnapshot: compact })).completionReason.kind, 'cancelled');
});

test('Codex cancellation invalidates the observed running request before the stop finishes', async t => {
  const { root, state, write } = await fixture(t);
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const backend = pollBackend(root, { sessionId: 's', task: { taskId: 't' } }, {
    runner: {
      readCodexTurn,
      cancelCodexTurn: async () => {
        entered.resolve();
        await release.promise;
        await write('state.json', { ...state, state: 'cancelled' });
        return { ok: true, stopped: true };
      },
    },
  });
  await backend.observe();
  const running = backend.takeObservedTurnSnapshot();
  assert.ok(backend.turnSnapshotValid(running));
  const stop = backend.cancel();
  await entered.promise;
  assert.equal(backend.turnSnapshotValid(running), false);
  release.resolve();
  assert.equal((await stop).cancelRequested, true);
  assert.equal((await backend.turn({ requestId: 'r', observationSnapshot: running })).completionReason.kind, 'cancelled');
});

test('monitor re-reads Codex turn after an external report arrives in the observation', async t => {
  const { root, write, state } = await fixture(t);
  const store = new RosterStore(':memory:');
  t.after(() => store.close());
  const taskId = 'task';
  const record = { agentId: 'a', sessionId: 's', ownerId: 'o', name: 'child', target: 'codex-cli',
    lifetime: 'persistent', created: true, state: 'running', task: { taskId, state: 'running', treeProtocol: 1,
      reportProtocol: 1, reports: [], answers: [], dispatches: [{ requestId: 'r', kind: 'task', state: 'running', accepted: true }] } };
  store.insert(record);
  const report = { id: 'external', taskId, message: 'progress', final: false };
  let reports = [];
  const counts = countReads(t);
  const backend = pollBackend(root, record, {
    readParentSubmissions: async () => ({ reports }),
  });
  const noop = () => {};
  const monitor = createScopedMonitor({
    store, runtime: { pollGeneration: 0 }, config: { idleSessionCleanup: false },
    baselineWrites: new Map(), settlementInflight: new Map(), checkHost: () => backend, backendFor: () => backend,
    expireStaleWork: () => false, firstDispatchDeferred: () => false, answersMidTurn: () => false,
    negotiateTree: noop, drainSubmissions: noop, deliverReports: noop, deliverQuestions: noop, callTrySleep: noop,
    forgetBackend: noop, onPollComplete: noop, finishReports: noop, deferRetry: r => { throw Error(r.error.message); },
    recoverDispatch: async () => {
      if (reports.length) await write('state.json', { ...state, state: 'ended', phase: 'exited' });
    },
  });
  await monitor.entryPoll(record.agentId);
  assert.equal(counts['turn.json'], 1);
  reports = [report];
  await monitor.entryPoll(record.agentId);
  assert.equal(counts['turn.json'], 3, 'the event poll read again after the report was observed');
  assert.equal((await backend.turn({ requestId: 'r' })).state, 'ended');
});
