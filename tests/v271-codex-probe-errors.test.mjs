import assert from 'node:assert/strict';
import net from 'node:net';
import test from 'node:test';
import { diagnoseTarget } from '../src/agent-backend.mjs';
import { checkProxyReachable, resolveCliRoute } from '../src/cli-proxy.mjs';
import { createCodexCliBackend } from '../src/codex-cli-backend.mjs';
import { probeCodexCli } from '../src/codex-cli-runner.mjs';
import { stageTaskFailureNotice, taskFailureError } from '../src/control-errors.mjs';

test('Codex status uses the shared TCP checker and keeps a closed endpoint visible', async t => {
  const listener = net.createServer(socket => socket.end());
  const close = () => new Promise(resolve => listener.close(resolve));
  await new Promise((resolve, reject) => {
    listener.once('error', reject);
    listener.listen(0, '127.0.0.1', resolve);
  });
  t.after(async () => { if (listener.listening) await close(); });
  const { port } = listener.address();
  const proxyUrl = `http://127.0.0.1:${port}`;
  const checkCalls = [];
  const checkProxy = url => {
    checkCalls.push(url);
    return checkProxyReachable(url);
  };
  const deps = {
    config: { cliRoutes: { 'codex-cli': proxyUrl } },
    resolveRoute: options => {
      assert.equal(options.checkProxy, checkProxy);
      return resolveCliRoute(options);
    },
    runner: {
      probeCodexCli: options => probeCodexCli({ ...options, cli: process.execPath,
        exec: async (_command, args) => ({ stdout: args[0] === '--version' ? 'fixture CLI' : 'Logged in' }) }),
      resolveCodexHome: () => undefined,
      readCodexCliModels: async () => ({ groups: [] }),
    },
    readParentSubmissions: async () => ({}),
    codexCliReportConfig: () => ({}),
  };
  const status = () => diagnoseTarget('codex-cli', { deps, probeOptions: { checkProxy } });

  const open = await status();
  assert.equal(open.ready, true, JSON.stringify(open.reason));
  assert.equal(open.route.proxyReachable, true);
  assert.deepEqual(checkCalls, [proxyUrl]);

  await close();
  const closed = await status();
  assert.equal(closed.ready, false);
  assert.equal(closed.reason.code, 'proxy-unavailable');
  assert.equal(closed.route.proxyReachable, false);
  assert.equal(closed.route.port, port);
  assert.deepEqual(checkCalls, [proxyUrl, proxyUrl]);
});

test('a Codex resume rejected by the saved provider points to login or a fresh name', async () => {
  const taskId = 'task-resume';
  const requestId = 'request-resume';
  const record = { name: 'member', task: { taskId }, lifetime: 'persistent' };
  let value = { active: requestId, started: true, threadId: 'saved-thread', requests: { [requestId]: { taskId } } };
  const native = {
    state: 'failed',
    error: { code: 'codex-cli-exit-nonzero', message: 'thread/resume failed: modelProviderNotConfigured (-32600)' },
  };
  const backend = createCodexCliBackend(record, {
    readNativeState: () => value,
    writeNativeState: next => { value = next; },
    requestDirectory: () => '.',
    runner: { readCodexTurn: async () => native },
    readParentSubmissions: async () => ({}),
  });

  const { turnFailure } = await backend.observe();
  assert.equal(turnFailure.code, 'codex-cli-resume-provider-unavailable');
  assert.match(turnFailure.action, /codex login status.*futureaide_run.*new `name`/);
  assert.equal((await backend.turn({ requestId })).failure.action, turnFailure.action);
  assert.equal(taskFailureError({ code: turnFailure.code, message: turnFailure.message }, record.lifetime).action, turnFailure.action);
  assert.equal(taskFailureError({ ...native.error, action: 'Resume the member to retry.' }, record.lifetime).action, turnFailure.action);
  assert.equal(taskFailureError({ code: native.error.code, message: 'Codex CLI exited with code 1.' }, record.lifetime).action,
    'Resume the member to retry.');
});

test('both member lifetimes get the concrete resume call after a stopped turn times out', () => {
  const cause = { code: 'turn-timeout', message: 'Turn exceeded its timeout.' };
  const resume = 'futureaide_team({ action: "resume", name, timeout: "medium" })';
  for (const [lifetime, oldRetry] of [['once', 'Run the task again.'], ['persistent', 'Resume the member to retry.']]) {
    const record = { name: 'member', state: 'failed', lifetime, task: { taskId: 'timeout-task' } };
    assert.ok(taskFailureError(cause, lifetime).action.includes(resume));
    assert.ok(taskFailureError({ ...cause, action: 'Increase the timeout. ' + oldRetry }, lifetime).action.includes(resume));
    assert.ok(stageTaskFailureNotice(record, cause, 'CLI').message.includes(resume));
  }
  assert.equal(taskFailureError(cause).action, 'Increase the timeout. Run the task again.');
  const cleanupFailed = { name: 'member', state: 'cleanup_failed', lifetime: 'persistent', task: { taskId: 'cleanup-task' } };
  assert.match(stageTaskFailureNotice(cleanupFailed, cause, 'CLI').message, /Check the remaining processes and retry cleanup\.$/);
});
