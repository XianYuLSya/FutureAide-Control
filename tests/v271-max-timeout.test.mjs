import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { writeFileSync, writeSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { AGY_TURN_FILES, cancelAgyTurn } from '../src/agy-cli-runner.mjs';
import { CLAUDE_TURN_FILES, cancelClaudeTurn } from '../src/claude-cli-runner.mjs';
import { CODEX_TURN_FILES, cancelCodexTurn } from '../src/codex-cli-runner.mjs';
import { createAgyCliBackend } from '../src/agy-cli-backend.mjs';
import { createClaudeCliBackend } from '../src/claude-cli-backend.mjs';
import { createCodexCliBackend } from '../src/codex-cli-backend.mjs';
import { runAgyTurn } from '../src/agy-cli-worker.mjs';
import { runClaudeTurn } from '../src/claude-cli-worker.mjs';
import { runCodexTurn } from '../src/codex-cli-worker.mjs';
import { isProcessAlive, killProcessCage } from '../src/process-cage.mjs';
import { RosterStore } from '../src/roster-store.mjs';

const model = 'fixture-model';
const effort = 'high';
const hosts = {
  codex: {
    backend: createCodexCliBackend,
    cancel: cancelCodexTurn,
    files: CODEX_TURN_FILES,
    run: runCodexTurn,
    init: { type: 'thread.started', thread_id: 'fixture-thread' },
    result: { type: 'turn.completed', usage: { input_tokens: 37, output_tokens: 11 } },
    start: id => ({ type: 'item.started', item: { type: 'command_execution', id: toolKey(id), command: 'fixture' } }),
    done: id => ({ type: 'item.completed', item: { type: 'command_execution', id: toolKey(id), command: 'fixture' } }),
    output: id => ({ type: 'item.completed', item: { type: 'agent_message', id: `item-${id}`, text: `fixture ${id}` } }),
    foreign: frame => ({ ...frame, thread_id: 'old-thread' }),
  },
  claude: {
    backend: createClaudeCliBackend,
    cancel: cancelClaudeTurn,
    files: CLAUDE_TURN_FILES,
    run: runClaudeTurn,
    init: { type: 'system', subtype: 'init', session_id: 'fixture-session', permissionMode: 'auto', model },
    result: { type: 'result', subtype: 'success', is_error: false, result: 'finished', session_id: 'fixture-session',
      usage: { input_tokens: 37, output_tokens: 11 }, stop_reason: 'end_turn' },
    start: id => claudeFrame('assistant', { type: 'tool_use', id: toolKey(id), name: 'Bash', input: { command: 'fixture' } }),
    done: id => claudeFrame('user', { type: 'tool_result', tool_use_id: toolKey(id), content: 'fixture', is_error: true }),
    output: id => ({ ...claudeFrame('assistant', { type: 'text', text: `fixture ${id}` }), uuid: `message-${id}` }),
    foreign: frame => ({ ...frame, session_id: 'old-session' }),
  },
  agy: {
    backend: createAgyCliBackend,
    cancel: cancelAgyTurn,
    files: AGY_TURN_FILES,
    run: runAgyTurn,
    init: { event: 'init', conversation_id: 'fixture-conversation' },
    result: { event: 'result', conversation_id: 'fixture-conversation', status: 'SUCCESS', response: 'finished',
      usage: { input_tokens: 37, output_tokens: 11 } },
    start: id => agyStep(id, { step_type: 'tool', state: 'ACTIVE', tool_name: 'terminal', tool_info: {} }),
    done: id => agyStep(id, { step_type: 'tool', state: id === 1 ? 'DONE' : 'ERROR', tool_name: 'terminal', tool_info: {} }),
    output: id => agyStep(id, { step_type: 'agent_response', state: 'ACTIVE', text_delta: `fixture ${id}` }),
    foreign: frame => ({ ...frame, step_update: { ...frame.step_update, conversation_id: 'old-conversation' } }),
    noise: [agyStep(12, { step_type: 'tool', status: 'ACTIVE', tool_name: 'terminal' }),
      agyStep(13, { step_type: 'system_message', state: 'ACTIVE', tool_name: 'terminal' })],
  },
};

function toolKey(id) {
  return id === undefined ? undefined : `tool-${id}`;
}

function claudeFrame(type, part) {
  return { type, session_id: 'fixture-session', message: { content: [part] } };
}

function agyStep(step_index, step) {
  return { event: 'step_update', step_update: { conversation_id: 'fixture-conversation', step_index, ...step } };
}

const fakeCli = String.raw`
import { existsSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';

const [host, init, result, model, effort, tool] = process.argv.slice(2);
if (host === 'claude') {
  const responses = {
    initialize: {},
    list_models: { models: [{ resolvedModel: model, supportedEffortLevels: [effort] }] },
    get_settings: { applied: { model, effort } },
  };
  for await (const line of createInterface({ input: process.stdin })) {
    const request = JSON.parse(line);
    if (request.type === 'user') break;
    console.log(JSON.stringify({ type: 'control_response', response: {
      request_id: request.request_id, subtype: 'success', response: responses[request.request.subtype],
    } }));
  }
}
console.log(init);
if (tool) console.log(tool);
while (!existsSync('complete')) await delay(20);
process.stdout.write(result);
setInterval(() => {}, 1000);
`;

async function fixture(t, host, { timeoutMs = 0, tool = false } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'fa-v271-timeout-'));
  const { backend, cancel, init, result, start } = hosts[host];
  const requestId = randomUUID();
  const directory = path.join(root, `${host}-cli`, 'turns', requestId);
  await mkdir(directory, { recursive: true });
  const sessionId = randomUUID();
  const taskId = 'fixture-task';
  const script = path.join(directory, 'fake-cli.mjs');
  const complete = path.join(directory, 'complete');
  const readState = async () => {
    try { return JSON.parse(await readFile(path.join(directory, 'state.json'), 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  };
  let worker;
  let closed;
  t.after(async () => {
    const state = await readState();
    const pids = [worker?.pid, state?.pid].filter(isProcessAlive);
    if (pids.length) await killProcessCage({ pids, turnDir: directory, runId: requestId });
    await closed?.catch(() => undefined);
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  });
  await writeFile(script, fakeCli);
  await writeFile(path.join(directory, 'prompt.txt'), 'Offline fixture');
  await writeFile(path.join(directory, 'turn.json'), JSON.stringify({
    requestId, sessionId, taskId, workspace: directory, command: process.execPath,
    args: [script, host, JSON.stringify(init), JSON.stringify(result), model, effort, ...(tool ? [JSON.stringify(start(1))] : [])],
    timeoutMs, prompt: 'Offline fixture',
    routeConfig: { cliRoutes: { [`${host}-cli`]: 'direct' } },
    ...(host === 'claude' ? { stagedControl: true, selectedModel: model, selectedEffort: effort, inputUuid: randomUUID() } : {}),
  }));
  const workerPath = fileURLToPath(new URL(`../src/${host}-cli-worker.mjs`, import.meta.url));
  const systemKeys = /^(?:PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|SYSTEMDRIVE|PROCESSOR_ARCHITECTURE|NUMBER_OF_PROCESSORS|FUTUREAIDE_TEST_ADMISSION_BASE)$/i;
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => systemKeys.test(key)));
  Object.assign(env, { HOME: directory, USERPROFILE: directory, APPDATA: directory, LOCALAPPDATA: directory,
    XDG_CONFIG_HOME: directory, TMP: directory, TEMP: directory, TMPDIR: directory });
  worker = spawn(process.execPath, [workerPath, '--turn', directory], {
    cwd: directory, env, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'],
  });
  closed = once(worker, 'close');
  let stderr = '';
  worker.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });

  const deadline = performance.now() + 8000;
  while (performance.now() < deadline) {
    const state = await readState();
    if (state?.phase === 'exited') assert.fail(JSON.stringify(state.error));
    if (state?.sessionStarted) {
      assert.equal(state.state, 'running');
      assert.ok(isProcessAlive(state.pid));
      const observeAt = now => backend({ name: 'fixture', sessionId, task: { taskId }, workspace: directory }, {
        now: () => now, requestDirectory: () => root,
        readNativeState: () => ({ active: requestId, requests: { [requestId]: { status: 'accepted', taskId } } }),
        writeNativeState: () => true,
        readParentSubmissions: async () => ({ questions: [], reports: [] }),
      }).observe();
      return { readState, closed, worker, pid: state.pid, stderr: () => stderr, observeAt,
        complete: () => writeFile(complete, ''), stop: () => cancel(directory, { expectedRequestId: requestId }) };
    }
    await delay(25);
  }
  assert.fail(`Worker did not start the turn: ${stderr}`);
}

async function timedWorker(t, host, schedule, timeoutMs = 60_000) {
  const { files, init, run } = hosts[host];
  const directory = await mkdtemp(path.join(tmpdir(), 'fa-timeout-clock-'));
  let roster, peer;
  t.after(async () => {
    peer?.close();
    roster?.close();
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  });
  const requestId = 'current-request';
  const sessionId = 'fixture-session';
  const agentId = 'fixture-agent';
  const ownerId = 'fixture-owner';
  const taskId = 'fixture-task';
  const target = `${host}-cli`;
  let callerEnv;
  if (typeof schedule === 'function') {
    roster = new RosterStore(path.join(directory, 'roster.sqlite'));
    peer = new RosterStore(roster.location);
    callerEnv = { FUTUREAIDE_MANAGED_CLI: '1', FUTUREAIDE_ROSTER_PATH: roster.location,
      FUTUREAIDE_CALLER_OWNER_ID: ownerId, FUTUREAIDE_PARENT_AGENT_ID: agentId,
      FUTUREAIDE_PARENT_TASK_ID: taskId, FUTUREAIDE_PARENT_REQUEST_ID: requestId, FUTUREAIDE_SESSION_ID: sessionId };
    schedule = schedule({ roster, peer, agentId, ownerId, taskId, requestId,
      insert: task => roster.insert({ agentId, ownerId, sessionId, name: 'fixture', target, workspace: directory,
        state: 'running', task: { taskId, dispatches: [{ requestId }], ...task } }),
      cancel: () => writeFileSync(path.join(directory, files.cancel), JSON.stringify({ stopped: true, requestId })),
    });
  }
  await writeFile(path.join(directory, files.prompt), 'Offline fixture');
  await writeFile(path.join(directory, files.turn), JSON.stringify({
    requestId, workspace: directory, sessionId, command: 'fixture', args: ['fixture'], timeoutMs, prompt: 'Offline fixture',
    routeConfig: { cliRoutes: { [target]: 'direct' } },
    ...(callerEnv ? { agentId, taskId, callerEnv, mcpServer: 'fixture', reportConfig: { serverName: 'fixture' } } : {}),
  }));
  const epoch = Date.now();
  let now = 0;
  t.mock.method(Date, 'now', () => epoch + now);
  t.mock.method(performance, 'now', () => now);

  let stdout;
  let killedAt;
  let reapedAt;
  let next = 0;
  const child = Object.assign(new EventEmitter(), { pid: 1_234_567, exitCode: null, signalCode: null,
    kill() { killedAt = now; child.emit('exit', 1); } });
  const emitDue = () => {
    while (schedule[next]?.at <= now) {
      const { frames = [], exit = false, error, action } = schedule[next++];
      action?.();
      for (const frame of frames) writeSync(stdout, typeof frame === 'string' ? frame + '\n' : JSON.stringify(frame) + '\n');
      if (exit) { child.exitCode = 0; child.emit('exit', 0); }
      if (error) child.emit('error', error);
    }
  };
  const result = await run({
    directory,
    pollMs: timeoutMs === 0 || timeoutMs > 60_000 ? 600_000 : 30_000, heartbeatMs: 1000,
    spawn: (_command, _args, options) => {
      stdout = options.stdio[1];
      const initialization = host === 'claude' && callerEnv
        ? { ...init, mcp_servers: [{ name: 'fixture', status: 'connected' }] } : init;
      writeSync(stdout, JSON.stringify(initialization) + '\n');
      emitDue();
      return child;
    },
    sleep: async ms => {
      now = Math.min(now + ms, schedule[next]?.at ?? Infinity);
      assert.ok(now <= 2 * Math.max(schedule.at(-1).at, timeoutMs) + 60_000, 'fixture passed its stop boundary');
      emitDue();
    },
    killTree: async () => ({ ok: true }),
    killCage: async () => { reapedAt ??= now; return { ok: true }; },
  });
  assert.equal(child.listenerCount('exit'), 0);
  assert.equal(child.listenerCount('error'), 0);
  return { result, killedAt, reapedAt, next };
}

function reportFrames(host, taskId, { failed = false, final = true } = {}) {
  const id = 'tool-final';
  const input = { final, message: 'Offline fixture' };
  const content = [{ type: 'text', text: JSON.stringify({ accepted: true, kind: 'report', taskId,
    submissionId: 'submission-fixture' }) }];
  if (host === 'claude') return [claudeFrame('assistant', { type: 'tool_use', id, name: 'mcp__fixture__report_parent', input }),
    claudeFrame('user', { type: 'tool_result', tool_use_id: id, content, is_error: failed })];
  const item = { id, type: 'mcp_tool_call', tool: 'report_parent', server: 'fixture', arguments: input };
  return [{ type: 'item.started', item }, { type: 'item.completed',
    item: { ...item, status: failed ? 'failed' : 'completed', result: { content } } }];
}

for (const host of Object.keys(hosts)) {
  test(`${host} retains bounded heap through 31000 live exit polls`, { skip: !global.gc, timeout: 45000 }, async t => {
    const { files, init, result: final, run } = hosts[host];
    const directory = await mkdtemp(path.join(tmpdir(), 'fa-exit-poll-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    await writeFile(path.join(directory, files.prompt), 'Offline fixture');
    await writeFile(path.join(directory, files.turn), JSON.stringify({
      requestId: 'poll-request', sessionId: 'fixture-session', workspace: directory,
      command: 'fixture', args: ['fixture'], prompt: 'Offline fixture',
      routeConfig: { cliRoutes: { [`${host}-cli`]: 'direct' } },
    }));

    const child = Object.assign(new EventEmitter(), { pid: 1_234_567, exitCode: null, signalCode: null });
    const subscriptions = { exit: 0, error: 0 };
    child.on('newListener', event => {
      if (event === 'exit' || event === 'error') subscriptions[event]++;
    });
    const sampleAt = [0, 1000, 10000, 20000, 31000];
    const samples = [];
    let polls = 0;
    let stdout;
    let exitPollSignal;
    const result = await run({
      directory,
      heartbeatMs: Infinity,
      spawn: (_command, _args, options) => {
        stdout = options.stdio[1];
        writeSync(stdout, JSON.stringify(init) + '\n');
        return child;
      },
      sleep: async (_ms, _value, { signal } = {}) => {
        if (polls === sampleAt[samples.length]) {
          assert.equal(child.exitCode, null);
          global.gc();
          global.gc();
          samples.push({ polls, heapUsed: process.memoryUsage().heapUsed });
        }
        if (polls++ < 31000) return;
        exitPollSignal = signal;
        setImmediate(() => {
          writeSync(stdout, JSON.stringify(final));
          child.exitCode = 0;
          child.emit('exit', 0);
        });
        await delay(30000, undefined, { signal, ref: false });
      },
    });

    const growth = samples.at(-1).heapUsed - samples[1].heapUsed;
    t.diagnostic(JSON.stringify({ host, samples, growth }));
    assert.deepEqual(samples.map(sample => sample.polls), sampleAt);
    assert.ok(growth < 2 * 1024 ** 2, `retained ${growth} bytes over 30000 warmed-up polls`);
    assert.deepEqual([result.state, result.exitCode], ['ended', 0]);
    assert.equal(exitPollSignal?.aborted, true);
    assert.deepEqual(subscriptions, { exit: 1, error: 1 });
    assert.equal(child.listenerCount('exit'), 0);
    assert.equal(child.listenerCount('error'), 0);
  });

  test(`${host} handles a child spawn error and releases its exit listener`, async t => {
    const { result } = await timedWorker(t, host, [{ at: 1, error: new Error('fixture spawn error') }]);
    assert.deepEqual([result.state, result.exitCode], ['failed', null]);
    assert.match(result.error.message, /fixture spawn error/);
  });

  test(`${host} accepts a late committed final for the current dispatch and one copy of its key`, async t => {
    const { result, reapedAt, killedAt } = await timedWorker(t, host, f => {
      f.insert({ dispatches: [{ requestId: f.requestId }, { requestId: 'waiting-compact', compactSwitchFrom: f.requestId }] });
      const row = { id: 'same-key', agentId: f.agentId, ownerId: f.ownerId, taskId: f.taskId,
        kind: 'report', final: true, message: 'first submission' };
      return [
        { at: 59_999, action() { f.peer.db.exec('BEGIN IMMEDIATE'); assert.equal(f.peer.enqueueSubmission(row), true); } },
        { at: 60_000, action() {
          f.peer.db.exec('COMMIT');
          assert.equal(f.roster.enqueueSubmission({ ...row, message: 'duplicate' }), false);
          assert.equal(f.roster.submissions(f.agentId, f.taskId)[0].message, 'first submission');
        } },
      ];
    });
    assert.equal(result.state, 'ended');
    assert.equal(reapedAt, host === 'agy' ? 60_350 : 65_000);
    assert.equal(killedAt, undefined);
  });

  test(`${host} ignores a final for a request superseded by preemption`, async t => {
    const { result, killedAt, reapedAt } = await timedWorker(t, host, f => {
      f.insert({ preemption: { requestId: 'another-request' } });
      return [{ at: 59_999, action: () => f.peer.submitParentMessage(f.agentId,
        { kind: 'report', final: true, message: 'new request final' }, { requestId: 'another-request', taskId: f.taskId }) }, { at: 75_000, frames: [hosts[host].result] }];
    });
    assert.deepEqual([result.state, killedAt, reapedAt], ['ended', undefined, 80_000]);
  });

  for (const handoff of ['preemption', 'compact']) {
    test(`${host} ignores an old same-task final after ${handoff} with a newer timestamp`, async t => {
      const { result, killedAt, reapedAt } = await timedWorker(t, host, f => {
        const prior = 'old-request';
        f.insert({ dispatches: [{ requestId: prior }] });
        const receipt = f.peer.submitParentMessage(f.agentId,
          { kind: 'report', final: true, message: 'prior final' }, { requestId: prior, taskId: f.taskId });
        const record = f.roster.get(f.agentId);
        if (handoff === 'preemption') record.task.preemption = { requestId: f.requestId };
        else {
          record.task.dispatches.push({ requestId: f.requestId, compactSwitchFrom: prior });
          record.task.compactSwitchGrantedRun = f.requestId;
        }
        f.roster.db.prepare('UPDATE agents SET body=? WHERE id=?').run(JSON.stringify(record), f.agentId);
        f.roster.db.prepare('UPDATE submissions SET created=? WHERE id=?')
          .run(new Date(Date.now() + 60_000).toISOString(), receipt.submissionId);
        return [{ at: 59_999 }, { at: 75_000, frames: [hosts[host].result] }];
      });
      assert.deepEqual([result.state, killedAt, reapedAt], ['ended', undefined, 80_000]);
    });
  }

  test(`${host} preserves explicit cancellation if a final commit races native exit`, async t => {
    const { result, killedAt } = await timedWorker(t, host, f => {
      f.insert();
      return [
        { at: 1000, action: () => f.peer.submitParentMessage(f.agentId,
          { kind: 'report', final: true, message: 'offline final' }, { requestId: f.requestId, taskId: f.taskId }) },
        { at: 1020, action: f.cancel, exit: true },
      ];
    });
    assert.deepEqual([result.state, result.exitCode, killedAt], ['cancelled', 0, undefined]);
  });

  if (host !== 'agy') test(`${host} recognizes its paired native final receipt before consulting the inbox`, async t => {
    const { foreign } = hosts[host];
    const { result, reapedAt, killedAt } = await timedWorker(t, host, f => {
      f.insert();
      const [start, done] = reportFrames(host, f.taskId);
      return [{ at: 0, frames: [start] }, { at: 55_000, frames: [foreign(done)] }, { at: 62_000, frames: [done] }];
    });
    assert.equal(result.state, 'ended');
    assert.equal(reapedAt, 67_000);
    assert.equal(killedAt, undefined);
  });

  if (host !== 'agy') test(`${host} ignores unmatched, failed and non-final native receipts`, async t => {
    for (const [name, options] of [['unmatched', {}], ['failed', { failed: true }], ['non-final', { final: false }]]) {
      await t.test(name, async t => {
        const { result, killedAt, reapedAt } = await timedWorker(t, host, f => {
          f.insert();
          const [start, done] = reportFrames(host, f.taskId, options);
          return [{ at: 0, frames: name === 'unmatched' ? [done] : [start, done] }, { at: 59_999 }, { at: 75_000, frames: [hosts[host].result] }];
        });
        assert.deepEqual([result.state, killedAt, reapedAt], ['ended', undefined, 80_000]);
      });
    }
  });

  test(`${host} max timeout starts exit grace only after a successful result`, { timeout: 20000 }, async t => {
    const f = await fixture(t, host);
    const releasedAt = Date.now();
    await f.complete();
    assert.deepEqual(await f.closed, [0, null], f.stderr());
    const state = await f.readState();
    const elapsed = Date.parse(state.endedAt) - releasedAt;
    t.diagnostic(`Ended ${elapsed} ms after releasing the successful result`);
    assert.equal(state.state, 'ended');
    assert.equal(state.exitCode, null);
    assert.equal(state.error, null);
    assert.equal(state.usage.outputTokens, 11);
    assert.ok(elapsed >= 4950 && elapsed < 8000);
    assert.ok(!isProcessAlive(f.pid));
    assert.doesNotMatch(f.stderr(), /TimeoutOverflowWarning/);
  });

  test(`${host} max timeout can be stopped before a result`, { timeout: 20000 }, async t => {
    const f = await fixture(t, host);
    const stop = await f.stop();
    assert.equal(stop.stopped, true, JSON.stringify(stop));
    assert.equal(stop.state, 'cancelled');
    await f.closed;
    assert.equal((await f.readState()).state, 'cancelled');
    assert.ok(!isProcessAlive(f.pid) && !isProcessAlive(f.worker.pid));
    assert.doesNotMatch(f.stderr(), /TimeoutOverflowWarning/);
  });

  test(`${host} a finite idle limit leaves a silent native tool alive until explicit stop`, { timeout: 20000 }, async t => {
    const f = await fixture(t, host, { timeoutMs: 1200, tool: true });
    await delay(1450);
    const snapshot = await f.readState();
    assert.equal(snapshot.state, 'running');
    assert.ok(isProcessAlive(f.pid));
    const lastEvent = Date.parse(snapshot.lastEventAt);
    const before = await f.observeAt(lastEvent + 179_999);
    const at = await f.observeAt(lastEvent + 180_000);
    assert.deepEqual([before.running, before.stalled, at.running, at.stalled, at.silentSeconds],
      [true, false, true, true, 180]);
    const stop = await f.stop();
    assert.equal(stop.stopped, true, JSON.stringify(stop));
    await f.closed;
    assert.equal((await f.readState()).state, 'cancelled');
    assert.ok(!isProcessAlive(f.pid) && !isProcessAlive(f.worker.pid));
    t.diagnostic('180s observation marked a still-running process stalled; explicit stop reaped it');
  });

  test(`${host} native tools and silence remain live through 180 seconds and beyond`, async t => {
    const { init, start, done, foreign, noise = [] } = hosts[host];
    const { result, killedAt, reapedAt, next } = await timedWorker(t, host, [
      { at: 0, frames: [start(1)] },
      { at: 50_000, frames: [start(2), start(2), done(10)] },
      { at: 90_000, frames: [done(1), start(1)] },
      { at: 170_000, frames: [foreign(done(2))] },
      { at: 180_000, frames: [init, start(2), ''] },
      { at: 190_000, frames: [done(2)] },
      { at: 249_999, frames: [done(2), start(2), start(10), foreign(start(11)), start(undefined), ...noise] },
      { at: 260_000, frames: [hosts[host].result] },
    ]);
    assert.equal(next, 8);
    assert.deepEqual([result.state, killedAt, reapedAt], ['ended', undefined, 265_000]);
  });

  test(`${host} retains buffered native output across the former idle cutoff`, async t => {
    const { output } = hosts[host];
    const { result, killedAt } = await timedWorker(t, host, [
      { at: 59_700 }, { at: 59_970 }, { at: 59_999, frames: [output(1)] },
      { at: 130_000, frames: [hosts[host].result] },
    ]);
    assert.equal(killedAt, undefined);
    assert.equal(result.state, 'ended');
  });

  test(`${host} an actual native exit clears open tools before a new request`, async t => {
    const { start, done } = hosts[host];
    await t.test('exit with a tool still open', async t => {
      const { result, killedAt } = await timedWorker(t, host, [{ at: 0, frames: [start(21)] }, { at: 90_000, exit: true }]);
      assert.equal(result.exitCode, 0);
      assert.equal(killedAt, undefined);
    });
    await t.test('the same native tool identifier arrives without a start in a fresh request', async t => {
      const { result, killedAt, reapedAt } = await timedWorker(t, host, [
        { at: 59_999, frames: [done(21)] }, { at: 75_000, frames: [hosts[host].result] },
      ]);
      assert.deepEqual([result.state, killedAt, reapedAt], ['ended', undefined, 80_000]);
    });
  });

  test(`${host} completes across repeated output, handshake and silence`, async t => {
    const { init, output } = hosts[host];
    const { result, killedAt } = await timedWorker(t, host, [
      { at: 0, frames: [output(1)] },
      { at: 50_000, frames: [output(2)] },
      { at: 100_000, frames: [output(3)] },
      { at: 150_000, frames: [output(4)] },
      { at: 200_000, frames: [output(5)] },
      { at: 259_999, frames: [init, '', output(2), output(5), 'MCP server unrelated disconnected'] },
      { at: 270_000, frames: [hosts[host].result] },
    ]);
    assert.equal(killedAt, undefined);
    assert.equal(result.state, 'ended');
  });

  test(`${host} ignores a persisted six-hour max and old unlimited settings`, async t => {
    const { output, result: end } = hosts[host];
    const sixHours = 360 * 60_000;
    await t.test('a persisted finite max does not reap the worker', async t => {
      const { result, killedAt } = await timedWorker(t, host, [
        { at: sixHours - 1, frames: [output(1)] }, { at: 2 * sixHours + 1, frames: [end] },
      ], sixHours);
      assert.equal(killedAt, undefined);
      assert.equal(result.state, 'ended');
    });
    for (const tiers of [undefined, { max: 0 }, { max: null }]) {
      await t.test(`max ${tiers ? tiers.max : 'default'} remains unlimited`, async t => {
        const { result, killedAt } = await timedWorker(t, host, [{ at: sixHours + 1, frames: [end] }],
          tiers?.max ?? 0);
        assert.equal(killedAt, undefined);
        assert.equal(result.state, 'ended');
      });
    }
  });
}
