import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { cancelAgyTurn, readAgyTurn } from '../src/agy-cli-runner.mjs';
import { cancelClaudeTurn, readClaudeTurn } from '../src/claude-cli-runner.mjs';
import { cancelCodexTurn, readCodexTurn } from '../src/codex-cli-runner.mjs';
import { isProcessAlive, killProcessCage } from '../src/process-cage.mjs';

const reportText = 'Persisted X01 report';
const usage = { input_tokens: 37, output_tokens: 11 };
const hosts = {
  codex: {
    read: readCodexTurn, cancel: cancelCodexTurn, error: 'codex-cli-turn-failed',
    init: { type: 'thread.started', thread_id: 'x01-codex-thread' },
    success: { type: 'turn.completed', usage },
    answer: { type: 'item.completed', item: { type: 'agent_message', text: reportText } },
    progress: { type: 'item.completed', item: { type: 'agent_message', text: 'Working' } },
    failure: { type: 'turn.failed', error: { message: 'fixture protocol failure' } },
  },
  claude: {
    read: readClaudeTurn, cancel: cancelClaudeTurn, error: 'claude-turn-failed',
    init: { type: 'system', subtype: 'init', session_id: 'x01-claude-session', permissionMode: 'auto', model: 'fixture-model',
      mcp_servers: [{ name: 'mock_mcp', status: 'connected' }] },
    success: { type: 'result', subtype: 'success', is_error: false, result: reportText, usage,
      session_id: 'x01-claude-session', num_turns: 3, duration_ms: 6000, duration_api_ms: 5000,
      total_cost_usd: 0.01, permission_denials: [], stop_reason: 'end_turn' },
    progress: { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Working' }] } },
    incomplete: [{ type: 'result' }, { type: 'result', subtype: 'success', result: 'no error flag' },
      { type: 'result', is_error: false, result: 'no subtype' }, { type: 'result', subtype: 'success', is_error: false }],
    missingError: 'claude-result-missing',
    failure: { type: 'result', subtype: 'error_during_execution', is_error: true,
      result: 'fixture protocol failure', usage: { input_tokens: 999, output_tokens: 999 } },
  },
  agy: {
    read: readAgyTurn, cancel: cancelAgyTurn, error: 'agy-cli-turn-failed',
    init: { event: 'init', conversation_id: 'x01-agy-conversation' },
    success: { event: 'result', result: { conversation_id: 'x01-agy-conversation', status: 'SUCCESS',
      response: reportText, duration_seconds: 6, usage } },
    progress: { event: 'step_update', step_update: { step_type: 'text', text_delta: 'Working' } },
    incomplete: [{ event: 'result' }, { event: 'result', result: { response: 'no status' } },
      { event: 'result', result: { status: 'SUCCESS' } }],
    missingError: 'agy-cli-result-missing',
    failure: { event: 'result', result: { status: 'FAILED', error: 'fixture protocol failure',
      response: 'invalid shutdown result', usage: { input_tokens: 999, output_tokens: 999 } } },
  },
};

const fakeCli = String.raw`
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';

const [directory, mode, serialized, port, staged] = process.argv.slice(2);
const { init, success, answer, failure, incomplete, progress } = JSON.parse(serialized);
const print = frame => process.stdout.write(JSON.stringify(frame) + '\n');
const save = (name, value) => {
  const target = path.join(directory, name);
  writeFileSync(target + '.tmp', JSON.stringify(value));
  renameSync(target + '.tmp', target);
};
if (staged === 'staged') {
  if (mode === 'wrong-session-result') print(init);
  const answerBySubtype = {
    initialize: {},
    list_models: { models: [{ resolvedModel: 'fixture-model', supportedEffortLevels: ['high'] }] },
    get_settings: { applied: { model: 'fixture-model', effort: 'high' } },
  };
  for await (const line of createInterface({ input: process.stdin })) {
    const request = JSON.parse(line);
    if (request.type === 'user') {
      if (mode === 'wrong-session-result') save('input.json', request);
      break;
    }
    print({ type: 'control_response', response: {
      request_id: request.request_id, subtype: 'success', response: answerBySubtype[request.request.subtype],
    } });
  }
}
if (mode !== 'wrong-session-result') print(init);
save('cli.json', { pid: process.pid });
if (mode === 'wrong-session-result') {
  print({ ...success, session_id: 'other-session', result: 'Unrelated result' });
  await delay(5400);
  print(success);
} else if (mode === 'natural' || mode === 'late-exit') {
  if (answer) print(answer);
  const sentAt = Date.now();
  print(success);
  save('sent.json', { sentAt });
  await delay(350);
  if (mode === 'late-exit') {
    print(failure);
    process.exitCode = 17;
  }
} else if (mode === 'late-eof') {
  if (answer) print(answer);
  await delay(350);
  process.stdout.write(JSON.stringify(success));
  process.exitCode = 17;
} else if (mode === 'hang-no-newline') {
  if (answer) print(answer);
  const result = JSON.stringify(success);
  process.stdout.write(result.slice(0, -1));
  await delay(500);
  const sentAt = Date.now();
  await new Promise(resolve => process.stdout.write(result.slice(-1), resolve));
  save('sent.json', { sentAt });
  setInterval(() => {}, 1000);
} else if (mode === 'long-stream') {
  const startedAt = Date.now();
  for (const frame of incomplete ?? []) print(frame);
  process.stdout.write(JSON.stringify(progress));
  save('pending.json', {});
  const continueFile = path.join(directory, 'continue.json');
  while (!existsSync(continueFile)) await delay(15);
  process.stdout.write('\n');
  const subsequent = JSON.stringify(progress).replace('Working', 'Still working');
  for (let step = 0; step < 14; step++) {
    process.stdout.write(subsequent + '\n');
    await delay(425);
  }
  const sentAt = Date.now();
  print(success);
  save('sent.json', { startedAt, sentAt });
  process.exitCode = 17;
} else if (mode === 'incomplete') {
  for (const frame of incomplete) print(frame);
} else if (mode === 'failure') {
  process.stdout.write(JSON.stringify(failure));
  process.exitCode = 17;
} else if (mode === 'error-hang') {
  print(failure);
  setInterval(() => {}, 1000);
} else if (mode === 'cancel') {
  for (const frame of incomplete ?? []) print(frame);
  save('sent.json', {});
  setInterval(() => {}, 1000);
} else {
  const launcher = spawn(process.execPath, [path.join(directory, 'mock-mcp.mjs'), directory, port, 'launch'], {
    stdio: ['ignore', 1, 2], windowsHide: true,
  });
  await once(launcher, 'exit');
  const ready = path.join(directory, 'descendant.json');
  while (!existsSync(ready)) await delay(15);
  if (answer) print(answer);
  const sentAt = Date.now();
  print(success);
  save('sent.json', { sentAt });
  await delay(1800);
  print(success); // A duplicate must not restart the deadline.
  print(failure); // Shutdown output must not replace the accepted result.
  process.stderr.write('fixture teardown error\n');
  save('late.json', {});
  setInterval(() => {}, 1000);
}
`;

const fakeMcp = String.raw`
import { spawn } from 'node:child_process';
import { renameSync, writeFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import path from 'node:path';
const [directory, port, mode, launcherPid] = process.argv.slice(2);
if (mode === 'launch') {
  const child = spawn(process.execPath, [process.argv[1], directory, port, 'hold', String(process.pid)], {
    detached: true, stdio: ['ignore', 1, 2], windowsHide: true,
  });
  child.unref();
} else {
  const socket = createConnection({ host: '127.0.0.1', port: Number(port) });
  socket.once('connect', () => socket.write(JSON.stringify({
    jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'report_parent', arguments: { message: 'Persisted X01 report', final: true } },
  }) + '\n'));
  socket.once('data', chunk => {
    if (JSON.parse(chunk).result.accepted !== true) throw new Error('No report acknowledgement');
    const target = path.join(directory, 'descendant.json');
    writeFileSync(target + '.tmp', JSON.stringify({ pid: process.pid, launcherPid: Number(launcherPid) }));
    renameSync(target + '.tmp', target);
  });
  // Keep the mock MCP connection and inherited output descriptors open after the report.
  setInterval(() => {}, 1000);
}
`;

function spawnTracked(command, args, options) {
  const child = spawn(command, args, { ...options, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => { stderr += chunk; });
  const closed = new Promise(resolve => {
    child.once('error', error => resolve({ error }));
    child.once('close', (code, signal) => resolve({ code, signal, stderr }));
  });
  return { child, closed };
}

async function assertWorkerExit(worker) {
  const { code, signal, stderr, error } = await worker.closed;
  assert.ifError(error);
  assert.equal(code, 0, stderr);
  assert.equal(signal, null);
}

function fixtureEnv(directory) {
  const allowed = /^(?:PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|SYSTEMDRIVE|PROCESSOR_ARCHITECTURE|NUMBER_OF_PROCESSORS)$/i;
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => allowed.test(key)));
  const home = path.join(directory, 'home');
  return {
    ...env, HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, XDG_CONFIG_HOME: home,
    TMP: directory, TEMP: directory, TMPDIR: directory,
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(home, 'gitconfig'),
    CODEX_HOME: home, CLAUDE_CONFIG_DIR: home, AGY_HOME: home,
  };
}

async function jsonOptional(file) {
  try { return JSON.parse(await readFile(file, 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}

async function waitFor(read, label, timeoutMs = 8000) {
  const until = performance.now() + timeoutMs;
  do {
    const found = await read();
    if (found) return found;
    await delay(15);
  } while (performance.now() < until);
  assert.fail(`Timed out waiting for ${label}`);
}

async function reportListener(directory) {
  const db = new DatabaseSync(path.join(directory, 'reports.sqlite'));
  db.exec('CREATE TABLE reports (id INTEGER PRIMARY KEY, body TEXT NOT NULL, final INTEGER NOT NULL)');
  const links = new Set();
  let onDisconnected;
  const disconnected = new Promise(resolve => { onDisconnected = resolve; });
  const server = createServer(socket => {
    links.add(socket);
    socket.on('error', error => {
      // Killing the client can reset its open TCP connection instead of closing it cleanly.
      assert.equal(error.code, 'ECONNRESET', error.message);
    });
    socket.once('close', () => {
      links.delete(socket);
      onDisconnected(jsonOptional(path.join(directory, 'state.json')));
    });
    let pending = '';
    socket.setEncoding('utf8');
    socket.on('data', chunk => {
      pending += chunk;
      const newline = pending.indexOf('\n');
      if (newline < 0) return;
      const call = JSON.parse(pending.slice(0, newline));
      pending = pending.slice(newline + 1);
      assert.equal(call.method, 'tools/call');
      assert.equal(call.params.name, 'report_parent');
      db.prepare('INSERT INTO reports VALUES (?, ?, ?)').run(call.id, call.params.arguments.message,
        Number(call.params.arguments.final));
      socket.write(JSON.stringify({ jsonrpc: '2.0', id: call.id, result: { accepted: true } }) + '\n');
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    port: server.address().port, links, db, disconnected,
    async close() {
      for (const socket of links) socket.destroy();
      await new Promise(resolve => server.close(resolve));
      db.close();
    },
  };
}

async function fixture(t, name, mode, timeoutMs) {
  const root = await mkdtemp(path.join(tmpdir(), 'fa-x01-'));
  const directory = path.join(root, 'turn');
  const env = fixtureEnv(root);
  let worker;
  let report;
  let sibling;
  const requestId = randomUUID();
  const sessionId = randomUUID();
  const read = name => jsonOptional(path.join(directory, name));
  t.after(async () => {
    try {
      if (sibling?.child.exitCode === null && sibling.child.signalCode === null) sibling.child.kill();
      await sibling?.closed;
      if (worker?.child.exitCode === null && worker.child.signalCode === null) {
        await killProcessCage({ pids: [worker.child.pid], turnDir: directory, runId: requestId });
        await worker.closed;
      }
      const cli = await read('cli.json');
      const descendant = await read('descendant.json');
      if ([cli, descendant].some(entry => isProcessAlive(entry?.pid))) {
        await killProcessCage({ pids: [cli?.pid, descendant?.pid], turnDir: directory, runId: requestId });
      }
    } finally {
      await report?.close();
      await rm(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 80 });
    }
  });
  await mkdir(directory);
  await mkdir(env.HOME);
  const { read: readTurn, cancel, error, missingError, ...frames } = hosts[name];
  if (name === 'claude') {
    const nativeSession = mode === 'wrong-session-result' ? 'native-fixture-session' : sessionId;
    frames.init = { ...frames.init, session_id: nativeSession };
    frames.success = { ...frames.success, session_id: nativeSession };
  }
  const staged = name === 'claude' && ['hang', 'hang-no-newline', 'wrong-session-result'].includes(mode);
  if (mode === 'hang') {
    report = await reportListener(directory);
    sibling = spawnTracked(process.execPath, ['-e', 'setInterval(() => {}, 1000)', sessionId], { cwd: root, env });
  }
  const script = path.join(directory, 'cli.mjs');
  await writeFile(script, fakeCli);
  await writeFile(path.join(directory, 'mock-mcp.mjs'), fakeMcp);
  await writeFile(path.join(directory, 'prompt.txt'), 'Offline X01 input');
  await writeFile(path.join(directory, 'turn.json'), JSON.stringify({
    requestId, sessionId, workspace: directory, command: process.execPath,
    routeConfig: { cliRoutes: { [`${name}-cli`]: 'direct' } },
    args: [script, directory, mode, JSON.stringify(frames), String(report?.port ?? 0), staged ? 'staged' : 'prompt'],
    timeoutMs, mcpServer: 'mock_mcp', prompt: 'Offline X01 input',
    ...(staged ? { stagedControl: true, selectedModel: 'fixture-model', selectedEffort: 'high', inputUuid: randomUUID() } : {}),
  }));
  const workerPath = fileURLToPath(new URL(`../src/${name}-cli-worker.mjs`, import.meta.url));
  worker = spawnTracked(process.execPath, [workerPath, '--turn', directory], { cwd: root, env });
  return { read, report, sibling, worker, cancel: () => cancel(directory, { expectedRequestId: requestId }),
    continueStream: () => writeFile(path.join(directory, 'continue.json'), '{}'),
    state: () => readTurn(directory), error, missingError };
}

test('X01 Claude staged worker waits for its native session result', async t => {
  const f = await fixture(t, 'claude', 'wrong-session-result', 14000);
  await assertWorkerExit(f.worker);
  assert.equal((await f.read('input.json')).session_id, 'native-fixture-session');
  const state = await f.read('state.json');
  assert.equal(state.resultText, reportText);
  assert.equal(state.businessResultSeen, true);
  assert.equal((await f.state()).state, 'ended');
});

for (const name of Object.keys(hosts)) {
  test(`X01 ${name} publishes ended after five seconds and reaps the live turn cage`, { timeout: 25000 }, async t => {
    const f = await fixture(t, name, 'hang', 14000);
    const { sentAt } = await waitFor(() => f.read('sent.json'), 'successful terminal frame');
    const { pid: cliPid } = await f.read('cli.json');
    const { pid: descendantPid, launcherPid } = await f.read('descendant.json');
    assert.ok(isProcessAlive(f.worker.child.pid) && isProcessAlive(cliPid) && isProcessAlive(descendantPid));
    assert.equal(isProcessAlive(launcherPid), false, 'intermediate launcher already exited');
    assert.equal(f.report.links.size, 1, 'MCP connection is still open');
    await waitFor(() => f.read('late.json'), 'duplicate result and late error');
    assert.equal((await f.state()).state, 'running', 'leave time for natural shutdown');
    assert.ok(isProcessAlive(cliPid) && isProcessAlive(descendantPid));

    const ended = await waitFor(async () => {
      const state = await f.read('state.json');
      return state?.state === 'ended' ? state : undefined;
    }, 'persisted ended at the grace deadline', Math.max(1, sentAt + 7100 - Date.now()));
    const elapsed = Date.parse(ended.endedAt) - sentAt;
    t.diagnostic(`published ended ${elapsed} ms after first terminal frame`);
    assert.ok(elapsed >= 4950 && elapsed < 6600, `expected a single five-second grace, got ${elapsed} ms`);
    assert.equal(ended.exitCode, null);
    assert.equal(ended.error, null);
    assert.equal(ended.usage.inputTokens, 37);
    assert.equal(ended.usage.outputTokens, 11);
    assert.equal(ended.resultText ?? ended.messages.find(message => message.text === reportText)?.text, reportText);
    assert.equal(ended.turnFailed ?? ended.resultIsError, false);

    await assertWorkerExit(f.worker);
    assert.equal(f.report.links.size, 0, 'MCP socket closed');
    assert.deepEqual(await f.report.disconnected, ended, 'result was durable when the open connection was cut');
    assert.ok([f.worker.child.pid, cliPid, descendantPid].every(pid => !isProcessAlive(pid)), 'turn cage empty');
    assert.ok(isProcessAlive(f.sibling.child.pid), 'sibling with the same session stays live');
    assert.deepEqual({ ...f.report.db.prepare('SELECT body, final FROM reports').get() }, { body: reportText, final: 1 });
    assert.deepEqual(await f.read('state.json'), ended, 'exit and teardown output do not rewrite the terminal state');
    assert.equal((await f.state()).state, 'ended');
  });

  test(`X01 ${name} naturally exits with its original code and final output`, async t => {
    const f = await fixture(t, name, 'natural', 14000);
    await assertWorkerExit(f.worker);
    const state = await f.read('state.json');
    const { sentAt } = await f.read('sent.json');
    assert.equal((await f.state()).state, 'ended');
    assert.equal(state.exitCode, 0);
    assert.ok(Date.parse(state.endedAt) - sentAt < 5000, 'does not wait for the grace deadline');
    assert.equal(state.usage.inputTokens, 37);
    assert.equal(state.usage.outputTokens, 11);
    assert.ok(!isProcessAlive(state.pid));
  });

  test(`X01 ${name} preserves an abnormal terminal and natural nonzero exit`, async t => {
    const f = await fixture(t, name, 'failure', 14000);
    await assertWorkerExit(f.worker);
    const state = await f.read('state.json');
    assert.equal(state.state, 'failed');
    assert.equal(state.exitCode, 17);
    assert.equal(state.error.code, f.error);
    assert.match(state.error.message, /fixture protocol failure/);
    assert.ok(!isProcessAlive(state.pid));
  });

  test(`X01 ${name} retains the successful result when teardown exits nonzero`, async t => {
    const f = await fixture(t, name, 'late-exit', 14000);
    await assertWorkerExit(f.worker);
    const state = await f.read('state.json');
    assert.equal(state.state, 'ended');
    assert.equal(state.exitCode, 17);
    assert.equal(state.usage.outputTokens, 11);
    assert.equal(state.error, null);
    assert.ok(!isProcessAlive(state.pid));
  });

  test(`X01 ${name} accepts a late unterminated successful result before a nonzero exit`, async t => {
    const f = await fixture(t, name, 'late-eof', 14000);
    await assertWorkerExit(f.worker);
    const state = await f.read('state.json');
    assert.equal((await f.state()).state, 'ended');
    assert.equal(state.exitCode, 17);
    assert.equal(state.resultText ?? state.messages.find(message => message.text === reportText)?.text, reportText);
    assert.equal(state.usage.outputTokens, 11);
  });

  test(`X01 ${name} starts the five-second grace when a live CLI completes an unterminated result`, async t => {
    const f = await fixture(t, name, 'hang-no-newline', 14000);
    const { sentAt } = await waitFor(() => f.read('sent.json'), 'complete unterminated result');
    const { pid } = await f.read('cli.json');
    assert.ok(isProcessAlive(pid), 'the CLI holds its handles after writing the last byte');
    const ended = await waitFor(async () => {
      const state = await f.read('state.json');
      return state?.state === 'ended' ? state : undefined;
    }, 'persisted ended at the unterminated result deadline', Math.max(1, sentAt + 7100 - Date.now()));
    const elapsed = Date.parse(ended.endedAt) - sentAt;
    t.diagnostic(`published ended ${elapsed} ms after the last byte`);
    assert.ok(elapsed >= 4950 && elapsed < 6600, `expected grace after the full frame, got ${elapsed} ms`);
    assert.equal(ended.exitCode, null);
    assert.equal(ended.error, null);
    assert.equal(ended.usage.outputTokens, 11);
    assert.equal(ended.resultText ?? ended.messages.find(message => message.text === reportText)?.text, reportText);
    if (name !== 'claude') assert.equal(ended.messages.filter(message => message.text === reportText).length, 1);
    assert.deepEqual(ended.rawTail, []);
    await assertWorkerExit(f.worker);
    assert.equal(isProcessAlive(pid), false);
  });

  test(`X01 ${name} retains pending nonterminal output and waits through a long stream`, async t => {
    const f = await fixture(t, name, 'long-stream', 14000);
    await waitFor(() => f.read('pending.json'), 'complete nonterminal frame without newline');
    await waitFor(async () => (await f.read('state.json'))?.sessionStarted, 'worker to drain the initial frames');
    const beforeNewline = await f.read('state.json');
    assert.equal(JSON.stringify(beforeNewline).includes('Working'), false, 'pending frame was not folded');
    await f.continueStream();
    await waitFor(async () => JSON.stringify(await f.read('state.json')).includes('Working'), 'pending frame to fold after its newline');
    await assertWorkerExit(f.worker);
    const times = await f.read('sent.json');
    assert.ok(times, 'the stream stayed alive until it emitted the complete result');
    const elapsed = times.sentAt - times.startedAt;
    assert.ok(elapsed > 5000, 'the complete result arrived after the shutdown grace');
    t.diagnostic(`complete result arrived ${elapsed} ms after the stream began`);
    const state = await f.read('state.json');
    assert.equal((await f.state()).state, 'ended');
    assert.equal(state.exitCode, 17);
    if (name !== 'codex') assert.equal(state.resultText, reportText);
    assert.equal(state.usage.outputTokens, 11);
  });

  if (hosts[name].incomplete) {
    test(`X01 ${name} incomplete result fields cannot turn exit zero into success`, async t => {
      const f = await fixture(t, name, 'incomplete', 14000);
      await assertWorkerExit(f.worker);
      const state = await f.read('state.json');
      assert.equal((await f.state()).state, 'failed');
      assert.equal(state.exitCode, 0);
      assert.equal(state.error.code, f.missingError);
    });
  }

  test(`X01 ${name} abnormal native terminal reaps the worker without a task deadline`, async t => {
    const f = await fixture(t, name, 'error-hang', 1300);
    await assertWorkerExit(f.worker);
    const state = await f.read('state.json');
    assert.equal(state.state, 'failed');
    assert.equal(state.error.code, f.error);
    const elapsed = Date.parse(state.endedAt) - Date.parse(state.startedAt);
    assert.ok(elapsed < 8000, 'native terminal grace is bounded');
    if (name !== 'agy') assert.ok(elapsed > 1300, 'the old task limit did not cause the failure');
    assert.ok(!isProcessAlive(state.pid));
  });

  test(`X01 ${name} real cancellation without a terminal frame stays cancelled`, async t => {
    const f = await fixture(t, name, 'cancel', 14000);
    await waitFor(() => f.read('sent.json'), 'CLI finished writing nonterminal output');
    const { pid } = await waitFor(() => f.read('cli.json'), 'CLI startup');
    assert.ok(isProcessAlive(pid));
    const cancelled = await f.cancel();
    assert.equal(cancelled.stopped, true, JSON.stringify(cancelled));
    assert.equal(cancelled.state, 'cancelled');
    await f.worker.closed;
    assert.equal((await f.state()).state, 'cancelled');
    assert.ok(!isProcessAlive(pid) && !isProcessAlive(f.worker.child.pid));
  });
}
