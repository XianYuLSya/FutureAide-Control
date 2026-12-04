import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { cancelClaudeTurn } from '../src/claude-cli-runner.mjs';
import { cancelCodexTurn } from '../src/codex-cli-runner.mjs';
import { isProcessAlive, killProcessCage } from '../src/process-cage.mjs';

const model = 'fixture-model';
const effort = 'high';
const hosts = {
  codex: {
    cancel: cancelCodexTurn,
    init: { type: 'thread.started', thread_id: 'fixture-thread' },
    result: { type: 'turn.completed', usage: { input_tokens: 37, output_tokens: 11 } },
  },
  claude: {
    cancel: cancelClaudeTurn,
    init: { type: 'system', subtype: 'init', session_id: 'fixture-session', permissionMode: 'auto', model },
    result: { type: 'result', subtype: 'success', is_error: false, result: 'finished', session_id: 'fixture-session',
      usage: { input_tokens: 37, output_tokens: 11 }, stop_reason: 'end_turn' },
  },
};

const fakeCli = String.raw`
import { existsSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';

const [host, init, result, model, effort] = process.argv.slice(2);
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
while (!existsSync('complete')) await delay(20);
console.log(result);
setInterval(() => {}, 1000);
`;

async function fixture(t, host) {
  const directory = await mkdtemp(path.join(tmpdir(), 'fa-v271-timeout-'));
  const { cancel, init, result } = hosts[host];
  const requestId = randomUUID();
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
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  });
  await writeFile(script, fakeCli);
  await writeFile(path.join(directory, 'prompt.txt'), 'Offline fixture');
  await writeFile(path.join(directory, 'turn.json'), JSON.stringify({
    requestId, sessionId: randomUUID(), workspace: directory, command: process.execPath,
    args: [script, host, JSON.stringify(init), JSON.stringify(result), model, effort],
    timeoutMs: 0, prompt: 'Offline fixture',
    ...(host === 'claude' ? { stagedControl: true, selectedModel: model, selectedEffort: effort, inputUuid: randomUUID() } : {}),
  }));
  const workerPath = fileURLToPath(new URL(`../src/${host}-cli-worker.mjs`, import.meta.url));
  const systemKeys = /^(?:PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|SYSTEMDRIVE|PROCESSOR_ARCHITECTURE|NUMBER_OF_PROCESSORS)$/i;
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
      return { readState, closed, worker, pid: state.pid, stderr: () => stderr,
        complete: () => writeFile(complete, ''), stop: () => cancel(directory, { expectedRequestId: requestId }) };
    }
    await delay(25);
  }
  assert.fail(`Worker did not start the turn: ${stderr}`);
}

for (const host of Object.keys(hosts)) {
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
}
