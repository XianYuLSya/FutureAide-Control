import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFile, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { once } from 'node:events';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { normalizeProxySpec, publicRouteSummary, redactConfiguredProxyUrl, redactProxyCredentials, splitProxyUrlUserInfo } from '../src/cli-proxy.mjs';
import { createCodexCliBackend } from '../src/codex-cli-backend.mjs';
import { loadConfig, resolveCodexFallbackHomes, resolveCodexHomeCooldownMs } from '../src/config.mjs';
import { createWorkerExitGrace, createWorkerStdoutReader } from '../src/worker-exit-grace.mjs';
import {
  CODEX_WORKER_ERROR_PREFIX,
  MAX_LAST_STEP_CHARS,
  MAX_MESSAGE_TEXT,
  applyCodexLine,
  buildCodexCliArgs,
  cancelCodexTurn,
  codexStateDiagnostic,
  codexTurnOutcome,
  createCodexTurnState,
  probeCodexCli,
  processAlive,
  quotaTurnError,
  readCodexTurn,
  resolveCodexHome,
  startCodexTurn,
  writeJsonFile,
} from '../src/codex-cli-runner.mjs';

const DIRECT_ROUTE = Object.freeze({ ok: true, source: 'direct', mode: 'direct' });

test('51ba omits malformed escapes without losing the next Codex JSONL frame', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'fa-codex-jsonl-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const stdout = path.join(directory, 'stdout.jsonl');
  const state = createCodexTurnState({ requestId: 'request' });
  const drain = createWorkerStdoutReader(stdout, {
    state, exitGrace: createWorkerExitGrace(), applyLine: applyCodexLine,
    isTerminalResult: () => false,
  });
  t.after(drain.close);
  const home = path.join(directory, 'fixture-private-home').split(path.sep).join('/');
  const proxy = 'http://fixture-private-user:fixture-private-token@proxy.invalid';
  const quoted = String.raw`Diagnostic "fixture\N ${proxy} ${home}"`;
  const container = String.raw`{"detail":"fixture\U ${proxy} ${home}"}`;
  const field = String.raw`Diagnostic "fixture\q": "private-value"`;
  for (const diagnostic of [quoted, container, field]) {
    assert.equal(codexStateDiagnostic(diagnostic, state).includes('[diagnostic omitted]'), true);
  }
  const frame = JSON.stringify({ type: 'thread.started', thread_id: 'fixture-thread' });
  await writeFile(stdout, quoted + '\n' + container + '\n' + frame.slice(0, -2));
  await drain();
  assert.equal(state.sessionStarted, false);
  await appendFile(stdout, frame.slice(-2) + '\n');
  await drain();
  assert.equal(state.threadId, 'fixture-thread');
  assert.equal(state.sessionStarted, true);
  const saved = path.join(directory, 'state.json');
  await writeJsonFile(directory, 'state.json', { ...state, requestId: 'request' });
  assert.doesNotMatch(await readFile(saved, 'utf8'), /fixture-private-|private-value|fixture\\\\[NU]/);
});

test('51ba recovers a readable snapshot and settles only complete corruption for the active request', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'fa-codex-record-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const requestId = 'request', taskId = 'task';
  const directory = path.join(root, 'codex-cli', 'turns', requestId);
  await mkdir(directory, { recursive: true });
  const turnFile = path.join(directory, 'turn.json');
  const stateFile = path.join(directory, 'state.json');
  const terminalFile = path.join(directory, 'terminal.json');
  const turn = { requestId, threadId: 'fixture-thread' };
  const ended = { ...turn, phase: 'exited', state: 'ended' };
  const home = path.join(root, 'fixture-private-home').split(path.sep).join('/');
  const invalid = String.raw`{"requestId":"request","error":"http://fixture-private-user:fixture-private-token@proxy.invalid ${home} \N"}` + '\n';
  const read = () => readCodexTurn(directory, { isAlive: () => false });
  await writeFile(turnFile, JSON.stringify(turn));
  await writeFile(stateFile, '{"requestId":"fixture-private-home",');
  await assert.rejects(read, error => error instanceof SyntaxError && !error.message.includes('fixture-private'));
  await writeFile(stateFile, JSON.stringify(ended));
  assert.equal((await read()).state, 'ended');

  await writeFile(stateFile, invalid);
  await writeFile(terminalFile, JSON.stringify(ended));
  assert.equal((await read()).state, 'ended');
  await writeFile(terminalFile, JSON.stringify({ ...ended, requestId: 'stale' }));
  await writeFile(turnFile, JSON.stringify({ ...turn, workerPid: 123 }));
  await assert.rejects(() => readCodexTurn(directory, { isAlive: () => true }), { name: 'SyntaxError' });
  await writeFile(turnFile, JSON.stringify(turn));
  assert.equal((await readCodexTurn(directory, { expectedRequestId: requestId })).callbackImpossible, undefined);

  const exited = spawnSync(process.execPath, ['--eval', ''], { cwd: root, timeout: 5000, windowsHide: true });
  assert.ifError(exited.error);
  assert.equal(exited.status, 0);
  await writeFile(turnFile, JSON.stringify({ ...turn, workerPid: exited.pid }));
  await assert.rejects(() => readCodexTurn(directory, { expectedRequestId: 'other-request' }), { name: 'SyntaxError' });

  let native = { active: requestId, started: true, requests: { [requestId]: { taskId, status: 'accepted' } } };
  const backend = createCodexCliBackend({ task: { taskId } }, {
    requestDirectory: () => root, readParentSubmissions: async () => ({}),
    readNativeState: () => structuredClone(native), writeNativeState: value => { native = value; },
  });
  const first = await backend.observe();
  assert.equal(first.running, false);
  assert.equal(first.tree.rootSummary.state, 'failed');
  assert.equal(first.turnFailure.requestId, requestId);
  assert.equal(first.turnFailure.code, 'codex-turn-worker-lost');
  assert.equal(first.turnFailure.callbackImpossible, true);
  assert.match(first.turnFailure.message, /state\.json.*invalid JSON/);
  assert.equal(native.active, undefined);
  assert.deepEqual((await backend.observe()).turnFailure, first.turnFailure);
  assert.equal(native.seq, 1);
  assert.doesNotMatch(JSON.stringify([first, native, await backend.history({ requestId })]), /fixture-private-|proxy\.invalid/);
  assert.doesNotMatch(JSON.stringify([native, await backend.history({ requestId }),
    await backend.receipt({ requestId }), await backend.turn({ requestId })]), /callbackImpossible/);

  await writeFile(turnFile, invalid);
  await writeFile(terminalFile, JSON.stringify(ended));
  assert.equal((await readCodexTurn(directory, { expectedRequestId: requestId })).state, 'ended');
  await writeFile(terminalFile, JSON.stringify({ ...ended, requestId: 'stale' }));
  native.active = requestId;
  delete native.requests[requestId].terminal;
  const missingTurn = await backend.observe();
  assert.equal(missingTurn.turnFailure.requestId, requestId);
  assert.equal(missingTurn.turnFailure.code, 'codex-turn-worker-lost');
  assert.equal(missingTurn.turnFailure.callbackImpossible, undefined);
  assert.match(missingTurn.turnFailure.message, /turn\.json.*invalid JSON/);
  assert.doesNotMatch(JSON.stringify([missingTurn, native]), /fixture-private-|proxy\.invalid/);
});

test('fresh and resumed Codex exec preserve user plugin configuration', () => {
  const fresh = buildCodexCliArgs({
    workspace: 'D:\\repo',
    model: 'gpt-5.4',
    effort: 'high',
    turnDir: 'D:\\state\\turn1',
    reportConfig: { serverName: 'futureaide_report', command: process.execPath, args: ['mcp.mjs'] },
  });
  assert.equal(fresh[0], 'exec');
  assert.ok(fresh.includes('--json'));
  assert.ok(fresh.includes('--skip-git-repo-check'));
  assert.ok(!fresh.some(arg => arg.startsWith('plugins.')));
  assert.ok(fresh.includes('--cd'));
  assert.equal(fresh.at(-1), '-');

  const resumed = buildCodexCliArgs({
    workspace: 'D:\\repo',
    threadId: 'thread-xyz',
    resume: true,
    model: 'gpt-5.4',
  });
  assert.deepEqual(resumed.slice(0, 2), ['exec', 'resume']);
  assert.ok(!resumed.some(arg => arg.startsWith('plugins.')));
  assert.ok(!resumed.includes('--cd'));
  assert.deepEqual(resumed.slice(-2), ['thread-xyz', '-']);
});

test('probeCodexCli leaves version and login commands unmodified', async () => {
  const calls = [];
  const route = { ...DIRECT_ROUTE, codexHome: ' leading-home' };
  const codexHome = path.resolve(route.codexHome);
  const exec = async (_command, args, { env }) => {
    assert.equal(env.CODEX_HOME, codexHome);
    calls.push(args);
    if (args[0] === '--version') return { stdout: 'codex-cli 0.175.0\n', stderr: '' };
    if (args[0] === 'login' && args[1] === 'status') return { stdout: 'Logged in using ChatGPT\n', stderr: '' };
    throw new Error(`Unexpected args: ${args.join(' ')}`);
  };

  const result = await probeCodexCli({
    cli: 'codex.exe',
    env: {},
    resolveRoute: async () => route,
    exec,
  });

  assert.equal(result.ok, true);
  assert.equal(result.version, 'codex-cli 0.175.0');
  assert.equal(resolveCodexHome({ route, env: {} }), route.codexHome);
  assert.equal(result.codexHome, codexHome);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0], ['--version']);
  assert.deepEqual(calls[1], ['login', 'status']);
  assert.equal(result.authReady, true);

  const failure = (message, fields) => Object.assign(new Error(message), fields);
  const cases = [
    { status: { stderr: 'Logged in using ChatGPT\n' }, ready: true, authReady: true },
    { status: { stdout: 'Login status unavailable\n' }, ready: true, authReady: null },
    { status: { stdout: 'API key configured; authentication is checked on request\n' }, ready: true, authReady: null },
    { status: { stdout: 'Not logged in\n' }, ready: false, authReady: false },
    { status: failure('exit', { code: 1, stderr: 'Not logged in\n' }), ready: false, authReady: false },
    { status: failure('Not logged in', { code: 1 }), ready: false, authReady: null },
    { status: failure('status unavailable', { code: 1, stderr: 'Error checking login status: Not logged in\n' }),
      env: { OPENAI_API_KEY: 'fixture-key' }, ready: true, authReady: null },
    { status: failure('timeout', { killed: true, signal: 'SIGTERM', stderr: 'Not logged in\n' }),
      ready: false, authReady: null },
    { status: failure('exit', { code: 1, stdout: 'Logged in using ChatGPT\n' }), ready: false, authReady: null },
    { status: { stdout: 'Logged in using ChatGPT\n', stderr: 'Not logged in\n' }, ready: false, authReady: null },
  ];
  for (const { status, env, ready, authReady } of cases) {
    const probed = await probeCodexCli({
      cli: 'codex.exe', env: env ?? {}, resolveRoute: async () => route, read: async () => '',
      exec: async (_command, args) => {
        if (args[0] === '--version') return { stdout: 'codex-cli 0.175.0\n' };
        assert.deepEqual(args, ['login', 'status']);
        if (status instanceof Error) throw status;
        return status;
      },
    });
    assert.equal(probed.ok, ready);
    assert.equal(probed.authReady, authReady);
    const backend = createCodexCliBackend({}, { runner: { probeCodexCli: async () => probed } });
    if (ready) assert.equal((await backend.probe()).authReady, authReady);
    else await assert.rejects(backend.probe(), { code: 'codex-cli-auth-required', authReady });
  }
});

test('startCodexTurn disables only duplicate global FutureAide registrations', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'fa-codex-mcp-disable-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = [
    '[mcp_servers.ext]',
    'command = "node"',
    '[mcp_servers.futureaide]',
    'command = "node"',
    'args = ["user-tool.mjs"]',
    '[mcp_servers.duplicate]',
    'command = "node"',
    'args = ["futureaide-control/src/mcp-server.mjs"]',
  ].join('\n');
  const configPath = path.join(root, 'config.toml');
  await writeFile(configPath, config, 'utf8');
  const turnDir = path.join(root, 'turn-1');
  const started = await startCodexTurn({
    cli: path.join(root, 'unused-codex.mjs'),
    directory: turnDir, workspace: root, requestId: 'req-mcp-1', message: 'hello',
    route: { mode: 'direct', codexHome: root },
    reportConfig: { serverName: 'futureaide_report', command: process.execPath, args: ['bridge.mjs'] },
  }, { env: { CODEX_HOME: root }, spawnWorker: async () => ({ pid: 42 }) });
  assert.equal(started.accepted, true);
  const turn = JSON.parse(await readFile(path.join(turnDir, 'turn.json'), 'utf8'));
  assert.deepEqual(turn.args.filter(arg => arg.endsWith('.enabled=false')), ['mcp_servers.duplicate.enabled=false']);
  assert.ok(turn.args.includes('mcp_servers.futureaide_report.enabled=true'));
  assert.equal(await readFile(configPath, 'utf8'), config);
});

test('probeCodexCli accepts OPENAI_API_KEY env fallback when login status reports Not logged in', async () => {
  const env = { OPENAI_API_KEY: 'sk-openai-live', CODEX_HOME: ' api-key-home' };
  const exec = async (_command, args) => {
    if (args[0] === '--version') return { stdout: 'codex-cli 0.175.0\n', stderr: '' };
    const err = Object.assign(new Error('not logged in'), { code: 1, stdout: 'Not logged in\n', stderr: '' });
    throw err;
  };

  let readCalled = false;
  const result = await probeCodexCli({
    cli: 'codex.exe',
    env,
    resolveRoute: async () => DIRECT_ROUTE,
    exec,
    read: async () => {
      readCalled = true;
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    },
  });

  assert.equal(result.ok, true);
  assert.equal(result.auth.loggedIn, true);
  assert.equal(result.auth.detail, 'env:OPENAI_API_KEY');
  assert.equal(result.authReady, false);
  assert.equal(result.codexHome, path.resolve(env.CODEX_HOME));
  assert.equal(readCalled, false);
});

test('probeCodexCli accepts custom model_provider auth variants in config.toml', async () => {
  const loggedOutExec = async (_command, args) => {
    if (args[0] === '--version') return { stdout: 'codex-cli 0.175.0\n', stderr: '' };
    const err = Object.assign(new Error('not logged in'), { code: 1, stdout: 'Not logged in\n', stderr: '' });
    throw err;
  };

  const cases = [
    {
      label: 'experimental_bearer_token',
      provider: 'custom_api',
      env: { CODEX_HOME: 'D:\\fake-codex' },
      toml: [
        'model_provider = "custom_api"',
        'model = "gpt-5.4"',
        '',
        '[model_providers.custom_api]',
        'base_url = "https://example.invalid/v1"',
        'experimental_bearer_token = "sk-custom-bearer"',
      ].join('\n'),
    },
    {
      label: 'requires_openai_auth = false',
      provider: 'local_proxy',
      env: { CODEX_HOME: 'D:\\fake-codex' },
      toml: [
        'model_provider = "local_proxy"',
        '[model_providers.local_proxy]',
        'base_url = "http://127.0.0.1:4000/v1"',
        'requires_openai_auth = false',
      ].join('\n'),
    },
    {
      label: 'api_key',
      provider: 'relay',
      env: { CODEX_HOME: 'D:\\fake-codex' },
      toml: [
        'model_provider = "relay"',
        '[model_providers.relay]',
        'base_url = "https://relay.invalid/v1"',
        'api_key = "sk-relay-key"',
      ].join('\n'),
    },
    {
      label: 'env_key present in childEnv',
      provider: 'openrouter',
      env: { CODEX_HOME: 'D:\\fake-codex', OPENROUTER_API_KEY: 'sk-or-123' },
      toml: [
        'model_provider = "openrouter"',
        '[model_providers.openrouter]',
        'base_url = "https://openrouter.ai/api/v1"',
        'env_key = "OPENROUTER_API_KEY"',
      ].join('\n'),
    },
    {
      label: 'quoted provider name with inline table',
      provider: 'my.provider',
      env: { CODEX_HOME: 'D:\\fake-codex' },
      toml: [
        'model_provider = "my.provider"',
        '[model_providers]',
        '"my.provider" = { base_url = "https://example.invalid/v1", experimental_bearer_token = "tok-1" }',
      ].join('\n'),
    },
  ];

  for (const scenario of cases) {
    let readPath = null;
    const result = await probeCodexCli({
      cli: 'codex.exe',
      env: scenario.env,
      resolveRoute: async () => DIRECT_ROUTE,
      exec: loggedOutExec,
      read: async target => {
        readPath = target;
        return scenario.toml;
      },
    });
    assert.equal(result.ok, true, scenario.label);
    assert.equal(result.code, 'ok', scenario.label);
    assert.deepEqual(result.auth, { loggedIn: true, detail: `model_provider:${scenario.provider}` }, scenario.label);
    assert.equal(result.authReady, false, scenario.label);
    assert.equal(readPath, path.join('D:\\fake-codex', 'config.toml'), scenario.label);
  }
});

test('probeCodexCli rejects invalid or incomplete model_provider configs as codex-cli-auth-required', async () => {
  const loggedOutExec = async (_command, args) => {
    if (args[0] === '--version') return { stdout: 'codex-cli 0.175.0\n', stderr: '' };
    const err = Object.assign(new Error('not logged in'), { code: 1, stdout: 'Not logged in\n', stderr: '' });
    throw err;
  };

  const negativeCases = [
    {
      label: 'missing config.toml',
      env: { CODEX_HOME: 'D:\\fake-codex' },
      read: async () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); },
    },
    {
      label: 'model_provider is openai',
      env: { CODEX_HOME: 'D:\\fake-codex' },
      toml: 'model_provider = "openai"\n[model_providers.openai]\nrequires_openai_auth = false\n',
    },
    {
      label: 'custom provider section missing',
      env: { CODEX_HOME: 'D:\\fake-codex' },
      toml: 'model_provider = "custom_api"\n[model_providers.other]\nexperimental_bearer_token = "sk-other"\n',
    },
    {
      label: 'custom provider without credentials or opt-out',
      env: { CODEX_HOME: 'D:\\fake-codex' },
      toml: 'model_provider = "custom_api"\n[model_providers.custom_api]\nbase_url = "https://example.invalid/v1"\nrequires_openai_auth = true\n',
    },
    {
      label: 'custom provider env_key unset in env',
      env: { CODEX_HOME: 'D:\\fake-codex', MISSING_KEY: '   ' },
      toml: 'model_provider = "custom_api"\n[model_providers.custom_api]\nenv_key = "MISSING_KEY"\n',
    },
    {
      label: 'malformed toml falls back cleanly without throwing',
      env: { CODEX_HOME: 'D:\\fake-codex' },
      toml: 'model_provider = "unterminated\n',
    },
  ];

  for (const scenario of negativeCases) {
    const result = await probeCodexCli({
      cli: 'codex.exe',
      env: scenario.env,
      resolveRoute: async () => DIRECT_ROUTE,
      exec: loggedOutExec,
      read: scenario.read ?? (async () => scenario.toml),
    });
    assert.equal(result.ok, false, scenario.label);
    assert.equal(result.code, 'codex-cli-auth-required', scenario.label);
    assert.equal(result.codexHome, path.resolve(scenario.env.CODEX_HOME), scenario.label);
  }

  const route = { ...DIRECT_ROUTE, codexHome: 'fixture signed-out home' };
  const codexHome = path.resolve(route.codexHome);
  const options = { cli: 'codex.exe', env: {}, resolveRoute: async () => route, read: async () => '' };
  const result = await probeCodexCli({ ...options, exec: async (command, args, launch) => {
    assert.equal(launch.env.CODEX_HOME, codexHome);
    if (args[0] === '--version') return loggedOutExec(command, args);
    return { stdout: '', stderr: `Not logged in at ${codexHome}` };
  } });
  assert.equal(result.code, 'codex-cli-auth-required');
  assert.equal(result.codexHome, codexHome);
  const backend = createCodexCliBackend({}, { runner: { probeCodexCli: async () => result } });
  await assert.rejects(backend.probe(), error => {
    assert.equal(error.code, 'codex-cli-auth-required');
    assert.deepEqual(error.route, publicRouteSummary(DIRECT_ROUTE));
    assert.equal(Object.hasOwn(error, 'codexHome'), false);
    assert.ok(!error.message.includes(codexHome));
    return true;
  });

  const blocked = await probeCodexCli({ ...options, resolveRoute: async () => ({ ok: false }) });
  assert.equal(Object.hasOwn(blocked, 'codexHome'), false);
  assert.equal(blocked.authReady, null);
});

test('probeCodexCli reads config.toml from route.codexHome on disk when read is not overridden', async () => {
  const codexHome = await mkdtemp(path.join(tmpdir(), 'fa-codex-provider-'));
  try {
    await writeFile(path.join(codexHome, 'config.toml'), [
      'model_provider = "custom_api"',
      '[model_providers.custom_api]',
      'base_url = "https://example.invalid/v1"',
      'experimental_bearer_token = "sk-disk-token"',
    ].join('\n'), 'utf8');

    const result = await probeCodexCli({
      cli: 'codex.exe',
      env: {},
      resolveRoute: async () => ({ ...DIRECT_ROUTE, codexHome }),
      exec: async (_command, args) => {
        if (args[0] === '--version') return { stdout: 'codex-cli 0.175.0\n', stderr: '' };
        return { stdout: 'Not logged in\n', stderr: '' };
      },
    });

    assert.equal(result.ok, true);
    assert.deepEqual(result.auth, { loggedIn: true, detail: 'model_provider:custom_api' });
    assert.equal(result.codexHome, codexHome);
  } finally {
    await rm(codexHome, { recursive: true, force: true });
  }
});

test('Codex backend probes and launches with the same absolute Home from the member workspace', { timeout: 20000 }, async t => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'fa-codex-workspace-home-')));
  const workspace = path.join(root, 'member');
  const cli = path.join(root, 'codex.mjs');
  const callsPath = path.join(root, 'calls.jsonl');
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(cli, `
import { appendFileSync, readFileSync } from 'node:fs';
import path from 'node:path';
const args = process.argv.slice(2);
const home = process.env.CODEX_HOME;
appendFileSync(process.env.FA_TEST_CALLS, JSON.stringify({ home, command: args[0] }) + '\\n');
const config = readFileSync(path.join(home, 'config.toml'), 'utf8');
if (!config.includes('synthetic-token')) throw new Error('Missing fixture provider');
if (args[0] === '--version') console.log('codex-cli fixture');
else if (args[0] === 'login') console.log('Not logged in');
else {
  readFileSync(0, 'utf8');
  console.log(JSON.stringify({ type: 'turn.completed' }));
}
`);

  for (const [name, selectedHome] of [['relative', ' codex-home'], ['absolute', path.join(root, 'absolute-home')]]) {
    const home = path.resolve(workspace, selectedHome);
    await mkdir(home, { recursive: true });
    await writeFile(path.join(home, 'config.toml'), [
      `model_provider = "${name}"`,
      `[model_providers.${name}]`,
      'base_url = "https://example.invalid/v1"',
      'experimental_bearer_token = "synthetic-token"',
    ].join('\n'));
    const env = { ...process.env, CODEX_HOME: selectedHome, FA_TEST_CALLS: callsPath };
    delete env.OPENAI_API_KEY;
    const requestDirectory = path.join(root, name);
    const turnDirectory = path.join(requestDirectory, 'codex-cli', 'turns', name);
    let nativeState;
    let workerPid;
    let auth;
    const backend = createCodexCliBackend({ workspace, task: { taskId: 'task' } }, {
      config: { workspace: root, cliRoutes: { 'codex-cli': 'direct' } },
      resolveRoute: async () => DIRECT_ROUTE,
      requestDirectory: () => requestDirectory,
      readNativeState: () => nativeState,
      writeNativeState: value => { nativeState = structuredClone(value); return true; },
      readParentSubmissions: async () => ({}),
      codexCliReportConfig: () => ({}),
      runner: {
        readCodexTurn,
        async probeCodexCli(options) {
          const result = await probeCodexCli({ ...options, cli, env });
          auth = result.auth;
          return result;
        },
        async startCodexTurn(options) {
          const started = await startCodexTurn(options, { env });
          workerPid = started.workerPid;
          return started;
        },
      },
    });
    try {
      await writeFile(callsPath, '');
      assert.equal((await backend.deliver({ requestId: name, message: 'Build fixture' })).accepted, true);
      assert.deepEqual(auth, { loggedIn: true, detail: `model_provider:${name}` });
      const deadline = Date.now() + 5000;
      while (processAlive(workerPid) && Date.now() < deadline) await delay(30);
      assert.equal(processAlive(workerPid), false);
      assert.equal((await readCodexTurn(turnDirectory)).state, 'ended');
      const calls = (await readFile(callsPath, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
      assert.deepEqual(calls, ['--version', 'login', 'exec'].map(command => ({ home, command })));
    } finally {
      if (workerPid && processAlive(workerPid)) await cancelCodexTurn(turnDirectory);
    }
  }
});

test('startCodexTurn forwards optional priority cleanly and omits it when undefined', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'fa-codex-priority-'));
  try {
    const seen = [];
    const baseInput = requestId => ({
      cli: 'codex.exe',
      directory: path.join(root, requestId),
      workspace: root,
      requestId,
      message: 'ping',
      config: { cliRoutes: { 'codex-cli': 'direct' } },
    });

    await startCodexTurn(
      { ...baseInput('req-high'), priority: 'high' },
      {
        env: {},
        spawnWorker: async (_dir, options) => {
          seen.push(options);
          return { pid: 101 };
        },
      },
    );

    await startCodexTurn(
      baseInput('req-deps'),
      {
        env: {},
        priority: 'low',
        spawnWorker: async (_dir, options) => {
          seen.push(options);
          return { pid: 102 };
        },
      },
    );

    await startCodexTurn(
      baseInput('req-default'),
      {
        env: {},
        spawnWorker: async (_dir, options) => {
          seen.push(options);
          return { pid: 103 };
        },
      },
    );

    await startCodexTurn(
      { ...baseInput('req-undef'), priority: undefined },
      {
        env: {},
        spawnWorker: async (_dir, options) => {
          seen.push(options);
          return { pid: 104 };
        },
      },
    );

    assert.equal(seen[0].priority, 'high');
    assert.equal(seen[1].priority, 'low');
    assert.equal(Object.hasOwn(seen[2], 'priority'), false);
    assert.equal(Object.hasOwn(seen[3], 'priority'), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('Codex home settings validate aliases, proxy overrides, cooldown and environment formats', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'fa-codex-home-config-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const inheritedHomes = process.env.FUTUREAIDE_CODEX_FALLBACK_HOMES;
  delete process.env.FUTUREAIDE_CODEX_FALLBACK_HOMES;
  t.after(() => {
    if (inheritedHomes === undefined) delete process.env.FUTUREAIDE_CODEX_FALLBACK_HOMES;
    else process.env.FUTUREAIDE_CODEX_FALLBACK_HOMES = inheritedHomes;
  });
  assert.deepEqual(resolveCodexFallbackHomes({ codexHomes: [
    '~/.agents/codex-homes/codex2',
    { home: 'custom', proxy: 'socks5://127.0.0.1:1080', label: 'secondary' },
    { path: 'off', proxyPort: 65535, enabled: false },
  ] }, {}, root), [
    { codexHome: path.join(homedir(), '.agents', 'codex-homes', 'codex2') },
    { codexHome: path.join(root, 'custom'), proxy: 'socks5://127.0.0.1:1080', label: 'secondary' },
    { codexHome: path.join(root, 'off'), proxyPort: 65535, enabled: false },
  ]);
  const envHomes = value => resolveCodexFallbackHomes({}, { FUTUREAIDE_CODEX_FALLBACK_HOMES: value }, root);
  assert.deepEqual(envHomes(' first ; ; second '), ['first', 'second'].map(name => ({ codexHome: path.join(root, name) })));
  assert.deepEqual(envHomes('[{"path":"first","proxyPort":1}]'), [{ codexHome: path.join(root, 'first'), proxyPort: 1 }]);
  for (const proxyPort of [0, 65536, 1.5, '8080']) {
    assert.throws(() => resolveCodexFallbackHomes({ codexHomes: [{ home: root, proxyPort }] }, {}), /proxyPort/);
  }
  for (const proxy of ['direct', '1234', 'ftp://127.0.0.1:1080']) {
    assert.throws(() => resolveCodexFallbackHomes({ codexHomes: [{ home: root, proxy }] }, {}), /proxy/i);
  }
  assert.throws(() => resolveCodexHomeCooldownMs({ codexHomeCooldownMs: -1 }), /codexHomeCooldownMs/);

  const filename = path.join(root, 'config.json');
  const profiles = path.join(root, 'profiles');
  await mkdir(profiles);
  await writeFile(filename, JSON.stringify({ codexFallbackHomes: ['base'], codexHomeCooldownMs: 500 }));
  await writeFile(path.join(profiles, 'override.json'), JSON.stringify({ workspace: root, codexHomes: ['override'] }));
  await writeFile(path.join(profiles, 'inherit.json'), JSON.stringify({ workspace: root, codexHomeCooldownMs: 1000 }));
  await writeFile(path.join(profiles, 'zero.json'), JSON.stringify({ workspace: root, codexHomeCooldownMs: 0 }));
  const profile = await loadConfig(filename, 'override');
  assert.deepEqual(profile.codexFallbackHomes, [{ codexHome: path.join(profiles, 'override') }]);
  assert.equal(profile.codexHomeCooldownMs, 500);
  const inherited = await loadConfig(filename, 'inherit');
  assert.deepEqual(inherited.codexFallbackHomes, [{ codexHome: path.join(root, 'base') }]);
  assert.equal(inherited.codexHomeCooldownMs, 1000);
  assert.equal((await loadConfig(filename, 'zero')).codexHomeCooldownMs, 0);
  const missing = await loadConfig(path.join(root, 'missing.json'));
  assert.equal(missing.codexHomeCooldownMs, 1800000);
  assert.equal(missing.codexFallbackHomes, undefined);
  process.env.FUTUREAIDE_CODEX_FALLBACK_HOMES = 'env-one;env-two';
  assert.deepEqual((await loadConfig(filename, 'override')).codexFallbackHomes,
    ['env-one', 'env-two'].map(name => ({ codexHome: path.join(root, name) })));
});

test('Codex quota errors normalize provider codes and CLI text case-insensitively', () => {
  for (const code of ['insufficient_quota', 'rate_limit_exceeded', 'no_healthy_account',
    'usage_limit_reached', 'billing_hard_limit_reached', 'quota_exceeded']) {
    assert.equal(quotaTurnError(code.toUpperCase(), 'failed')?.code, 'insufficient_quota', code);
  }
  for (const message of ["You've hit your usage limit", 'usage limit reached',
    'exceeded your current quota', 'out of credits', 'plan usage limit']) {
    assert.equal(quotaTurnError(undefined, message.toUpperCase())?.code, 'insufficient_quota', message);
  }
  assert.equal(quotaTurnError('server_error', 'Connection closed'), undefined);
});

test('Codex weekly reset evidence requires a native weekly window and a plausible UTC epoch', t => {
  const now = 1_796_407_240_000;
  t.mock.method(Date, 'now', () => now);
  const resetsAt = now / 1000 + 5 * 86_400;
  const weekly = { type: 'usage_limit_reached', limit_window_minutes: 10080, resets_at: resetsAt };
  const candidates = [
    [weekly, resetsAt * 1000],
    [{ ...weekly, type: 'rate_limit_exceeded' }, undefined],
    [{ ...weekly, limit_window_minutes: 300 }, undefined],
    [{ ...weekly, resets_at: resetsAt * 1000 }, undefined],
    [{ ...weekly, resets_at: now / 1000 - 1 }, undefined],
    [{ ...weekly, resets_at: now / 1000 + 8 * 86_400 }, undefined],
    [{ ...weekly, resets_at: 'Dec 10th, 2026 2:26 AM' }, undefined],
  ];
  for (const [error, expected] of candidates) {
    const state = createCodexTurnState();
    applyCodexLine(state, JSON.stringify({ type: 'error', message: "You've hit your usage limit" }));
    applyCodexLine(state, JSON.stringify({ type: 'turn.failed', error }));
    assert.equal(codexTurnOutcome({ state, exitCode: 1 }).error.code, 'insufficient_quota');
    assert.equal(state.weeklyResetAt, expected, JSON.stringify(error));
  }
});

const TEST_PROXY_URL = 'http://fixture-proxy-user:fixture-proxy-password@127.0.0.1:1';
const NUMERIC_PASSWORD_PROXY = 'http://user:123%20pass@proxy.example';
const CLEAN_PROXY_DIAGNOSTICS = [
  'http://proxy.example failed: contact ops@example.org',
  'http://myproxy failed: contact ops@example.org',
  'http://proxy.example:8080 error:ops@example.org',
  'http://status.example:8080 ops@example.org',
  'http://myproxy ops@example.org',
  'http://proxy.example:8080, please notify ops@example.org',
];
const IDN_ENDPOINT = 'b\u00fcro.example';
const IDN_USER_INFO = 'tester:sample';
const IDN_PROXY = 'http://' + IDN_USER_INFO + '@' + IDN_ENDPOINT;
const IDN_SPACE_PROXY = 'http://tester:123 pass@' + IDN_ENDPOINT;
const NATIVE_PROXY_USER_INFO = 'native-fixture:offline-secret';
const SIGNOFF_PROXY_CASES = [
  ["http://first.last:'123 pass'@proxy.example", 'http://proxy.example'],
  ['connect http://first.last:123%20pass@proxy.example refused', 'connect http://proxy.example refused'],
  ['connect http://u: pass@proxy.example', 'connect http://proxy.example'],
  ['http://myproxy:8080 error:ops@example.org', 'http://myproxy:8080 error:ops@example.org'],
  ["http://user:'123 pass'@myproxy error:ops@example.org", 'http://myproxy error:ops@example.org'],
  [IDN_PROXY, 'http://' + IDN_ENDPOINT],
  ['http://tester:123%20pass@' + IDN_ENDPOINT, 'http://' + IDN_ENDPOINT],
  ['http://' + IDN_USER_INFO + '@xn--bro-hoa.example', 'http://xn--bro-hoa.example'],
  ["Cannot open 'http://demo:'example word'@proxy.example'", "Cannot open 'http://proxy.example'"],
];
const SIGNOFF_DIAGNOSTICS = [...SIGNOFF_PROXY_CASES, ['bare ' + IDN_USER_INFO, 'bare [redacted]']];
const SIGNOFF_DIAGNOSTIC_INPUT = SIGNOFF_DIAGNOSTICS.map(([input]) => input).join(' | ');
const SIGNOFF_DIAGNOSTIC_EXPECTED = SIGNOFF_DIAGNOSTICS.map(([, expected]) => expected).join(' | ');

const FAKE_CODEX = `
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
const args = process.argv.slice(2);
const home = process.env.CODEX_HOME ?? path.join(homedir(), '.codex');
const authPath = path.join(home, 'auth.json');
const auth = existsSync(authPath) ? JSON.parse(readFileSync(authPath, 'utf8')) : null;
const account = auth?.account ?? process.env.FA_TEST_CLI_LOGIN;
if (args[0] === '--version') {
  console.log('codex-cli fixture');
} else if (args[0] === 'login') {
  const mode = readFileSync(path.join(home, 'mode'), 'utf8');
  console.log(account && mode !== 'stale-login' ? 'Logged in as ' + account : 'Not logged in');
} else {
  const prompt = readFileSync(0, 'utf8');
  appendFileSync(process.env.FA_TEST_CALLS, JSON.stringify({
    home, args, prompt, proxy: process.env.HTTP_PROXY, runId: process.env.FUTUREAIDE_RUN_ID,
  }) + '\\n');
  const resumed = args[1] === 'resume';
  const id = resumed ? args.at(-2) : (account ?? 'api-key') + '-' + process.env.FUTUREAIDE_RUN_ID;
  const emit = event => console.log(JSON.stringify(event));
  const mode = readFileSync(path.join(home, 'mode'), 'utf8');
  if (!account && !process.env.OPENAI_API_KEY) throw new Error('Not logged in: the fixture needs a login');
  if (mode === 'stale-login') {
    console.error('unexpected status 401 Unauthorized');
    console.error('.'.repeat(5000));
    process.exit(1);
  }
  if (mode === 'success-without-thread') emit({ type: 'turn.started' });
  else if (mode !== 'raw-stderr') emit({ type: 'thread.started', thread_id: id });
  if (mode === 'success' || mode === 'success-without-thread' || mode === 'delayed-success') {
    emit({ type: 'turn.completed', usage: { input_tokens: 2, output_tokens: 1 } });
    if (mode === 'delayed-success') await new Promise(resolve => setTimeout(resolve, 900));
  } else {
    if (mode === 'quota-text' || mode === 'quota-week' || mode === 'quota-week-body') {
      const message = readFileSync(path.join(home, 'quota-error'), 'utf8');
      const error = mode === 'quota-week' ? JSON.parse(message) : { message };
      emit({ type: 'error', error });
      emit({ type: 'turn.failed', error });
    } else if (mode === 'delayed-failure') {
      emit({ type: 'turn.failed', error: { code: 'invalid_request_error', message: 'Request rejected' } });
      await new Promise(resolve => setTimeout(resolve, 900));
    } else if (mode === 'raw-stderr') {
      console.error("You've hit your usage limit");
      // The quota match must survive ordinary diagnostics beyond the stderr tail.
      console.error('.'.repeat(5000));
    } else if (mode === 'bare-proxy-diagnostic') {
      emit({ type: 'item.completed', item: { type: 'agent_message', text: 'Retry via ${NATIVE_PROXY_USER_INFO}' } });
      emit({ type: 'turn.failed', error: { code: 'invalid_request_error', message: 'Rejected ${NATIVE_PROXY_USER_INFO}' } });
      console.error('Proxy URL: http://${NATIVE_PROXY_USER_INFO}@proxy.example');
    } else if (mode === 'diagnostic') {
      const proxy = '${TEST_PROXY_URL}';
      emit({ type: 'turn.failed', error: { code: 'invalid_request_error',
        message: 'Rejected ' + home + ' via ' + proxy + ' ' + process.env.FA_TEST_DIAGNOSTIC } });
      console.log('stdout ' + home.replaceAll('\\\\', '/') + ' via ' + proxy);
      console.error('stderr ' + JSON.stringify(home) + ' via ' + proxy);
    } else if (mode === 'tool-auth-failure') {
      emit({ type: 'item.started', item: { id: 'tool-1', type: 'file_change' } });
      emit({ type: 'turn.failed', error: { code: 'codex-cli-auth-required', message: 'Not logged in' } });
    } else if (mode === 'mixed-stderr' || mode === 'mixed-stdout' || mode === 'tool-stderr') {
      if (mode === 'tool-stderr') emit({ type: 'item.completed', item: { id: 'tool-1', type: 'file_change' } });
      emit({ type: 'turn.failed', error: { code: 'server_error', message: 'Request rejected' } });
      if (mode === 'mixed-stdout') console.log('Usage limit reached');
      else {
        console.error('insufficient_quota');
        console.error('.'.repeat(5000));
      }
    } else {
      emit({ type: 'turn.failed', error: { code: 'USAGE_LIMIT_REACHED', message: 'Request rejected' } });
    }
    process.exitCode = 1;
  }
}
`;

async function codexHomeFixture(t, { implicitDefault = false, firstName = 'one' } = {}) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'fa-codex-homes-')));
  const workers = new Map();
  const servers = [];
  t.after(async () => {
    for (const [directory, pid] of workers) {
      if (processAlive(pid)) await cancelCodexTurn(directory).catch(() => undefined);
    }
    await Promise.all(servers.map(server => server.close()));
    await rm(root, { recursive: true, force: true });
  });
  const [first, second] = [implicitDefault ? '.codex' : firstName, 'two'].map(name => path.join(root, name));
  const auth = Buffer.from('{ "account": "one" }\r\n');
  await Promise.all([mkdir(first), mkdir(second)]);
  const setMode = (home, mode) => writeFile(path.join(home, 'mode'), mode);
  const cli = path.join(root, 'codex.mjs');
  await Promise.all([
    writeFile(path.join(first, 'auth.json'), auth),
    writeFile(path.join(second, 'auth.json'), '{"account":"two"}'),
    setMode(first, 'success'), setMode(second, 'success'),
    writeFile(cli, FAKE_CODEX),
  ]);
  const callsPath = path.join(root, 'calls.jsonl');
  const statePath = path.join(root, 'pool-state.json');
  const inheritedEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(?:FUTUREAIDE_|CODEX_HOME$|OPENAI_API_KEY$|TEMP$|TMP$|(?:https?|all|no)_proxy$)/i.test(key)));
  const env = { ...inheritedEnv, TEMP: tmpdir(), TMP: tmpdir(), FA_TEST_CALLS: callsPath };
  if (implicitDefault) {
    const homeKey = process.platform === 'win32' ? 'USERPROFILE' : 'HOME';
    const savedHome = process.env[homeKey];
    env[homeKey] = process.env[homeKey] = root;
    t.after(() => {
      if (savedHome === undefined) delete process.env[homeKey];
      else process.env[homeKey] = savedHome;
    });
  } else env.CODEX_HOME = first;
  const startProxy = async () => {
    const child = spawn(process.execPath, ['--input-type=module', '--eval', String.raw`
      import http from 'node:http';
      import net from 'node:net';
      const server = http.createServer();
      server.on('connect', (request, socket, head) => {
        const port = /^127\.0\.0\.1:(\d+)$/.exec(request.url)?.[1];
        if (!port) { socket.destroy(); return; }
        const upstream = net.connect(Number(port), '127.0.0.1');
        socket.once('close', () => upstream.destroy());
        upstream.once('error', () => socket.destroy());
        upstream.once('close', () => socket.destroy());
        upstream.once('connect', () => {
          socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
          if (head.length) upstream.write(head);
          upstream.pipe(socket).pipe(upstream);
        });
      });
      server.listen(0, '127.0.0.1', () => console.log(server.address().port));
    `], { env, windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'] });
    const closed = once(child, 'exit');
    const close = async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await closed;
    };
    servers.push({ close });
    const port = await Promise.race([
      once(child.stdout, 'data').then(([line]) => Number(String(line).trim())),
      closed.then(() => { throw new Error('Fixture proxy exited before listening'); }),
    ]);
    return { port, close };
  };
  const shared = await startProxy();
  env.FUTUREAIDE_CODEX_CLI_PROXY_PORT = String(shared.port);
  const config = {
    codexFallbackHomes: [second, { path: path.join(first, '..', 'one') }, path.join(root, 'missing'), second],
    requireProxy: true,
  };

  async function run(requestId, input = {}, deps = {}, onRunning) {
    const directory = path.join(root, requestId);
    const started = await startCodexTurn({
      directory, cli, workspace: root, requestId, message: 'Do the work', config, timeoutMs: 15000,
      codexHomesStatePath: statePath, ...input,
    }, { env, ...deps });
    assert.equal(started.accepted, true);
    workers.set(directory, started.workerPid);
    const end = Date.now() + 20000;
    while (Date.now() < end) {
      const state = await readCodexTurn(directory);
      if (state.state !== 'running' && !processAlive(started.workerPid)) {
        workers.delete(directory);
        return state;
      }
      if (state.state === 'running' && onRunning) {
        await onRunning(JSON.parse(await readFile(path.join(directory, 'state.json'), 'utf8')));
      }
      await delay(30);
    }
    assert.fail(`Codex fixture timed out in ${requestId}: ${JSON.stringify(await readCodexTurn(directory))}`);
  }

  return { root, first, second, auth, config, cli, env, shared, startProxy, setMode, run, statePath,
    state: async () => JSON.parse(await readFile(statePath, 'utf8')),
    calls: async () => (await readFile(callsPath, 'utf8')).trim().split('\n').map(line => JSON.parse(line)) };
}

test('018b Codex pool retries without a task deadline after crossing the old limit', { timeout: 15000 }, async t => {
  const { root, first, second, config, cli, env, statePath } = await codexHomeFixture(t);
  const requestId = 'idle-budget';
  const directory = path.join(root, requestId);
  const started = await startCodexTurn({
    directory, cli, workspace: root, requestId, message: 'Continue the work', config, route: DIRECT_ROUTE,
    timeoutMs: 60_000, codexHomesStatePath: statePath,
  }, { env, spawnWorker: async () => ({}) });
  assert.equal(started.accepted, true);
  const runner = new URL('../src/codex-cli-runner.mjs', import.meta.url).href;
  const child = spawnSync(process.execPath, ['--input-type=module', '--eval', `
    import { readFile } from 'node:fs/promises';
    import path from 'node:path';
    import { runDetachedCodexTurn, writeJsonFile } from ${JSON.stringify(runner)};
    let time = Date.now();
    Date.now = () => time;
    let attempts = 0;
    await runDetachedCodexTurn(process.argv[1], async ({ directory, timeoutMs, home, killCage }) => {
      const state = JSON.parse(await readFile(path.join(directory, 'state.json'), 'utf8'));
      console.log(JSON.stringify({ home: home.codexHome, hasTaskDeadline: timeoutMs !== undefined }));
      const first = ++attempts === 1;
      time += 130_000;
      await writeJsonFile(directory, 'state.json', { ...state, phase: 'exited',
        state: first ? 'failed' : 'ended', error: first ? { code: 'insufficient_quota' } : null });
      await killCage({ pids: [], turnDir: directory, runId: state.requestId });
    });
  `, directory], { env, encoding: 'utf8', timeout: 10_000, windowsHide: true });
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(child.stdout.trim().split('\n').map(line => JSON.parse(line)), [
    { home: first, hasTaskDeadline: false }, { home: second, hasTaskDeadline: false },
  ]);
  assert.equal((await readCodexTurn(directory)).state, 'ended');
});

test('Codex C4 reloads two legacy pools across processes and honors only evidenced weekly resets', { timeout: 60000 }, async t => {
  const runner = new URL('../src/codex-cli-runner.mjs', import.meta.url).href;
  const worker = new URL('../src/codex-cli-worker.mjs', import.meta.url).href;
  const program = `
    import path from 'node:path';
    import { probeCodexCli, runDetachedCodexTurn, startCodexTurn } from ${JSON.stringify(runner)};
    import { runCodexTurn } from ${JSON.stringify(worker)};
    const [workspace, cli, statePath, requestId, clock, operation, configJson] = process.argv.slice(1);
    const config = JSON.parse(configJson);
    const directory = path.join(workspace, requestId);
    const direct = { ok: true, source: 'direct', mode: 'direct' };
    Date.now = () => Number(clock);
    if (operation === 'login') {
      const { loginWithCliRoute } = await import(${JSON.stringify(new URL('../src/cli.mjs', import.meta.url).href)});
      const code = await loginWithCliRoute({ target: 'codex-cli', codexHome: process.env.CODEX_HOME,
        args: ['--device-auth'] }, { load: async () => ({ ...config, workspace }),
        findCli: async () => ({ command: process.execPath, prefixArgs: [cli] }), write: () => {} });
      process.exit(code);
    }
    if (operation !== 'run') {
      const probe = await probeCodexCli({ cli, workspace, config, codexHomesStatePath: statePath, resolveRoute: () => direct });
      if (!probe.ok) throw Error(probe.code);
      const home = operation === 'bound' ? process.env.CODEX_HOME : probe.codexHome;
      const route = operation === 'bound' ? { ...direct, codexHome: home } : probe.route;
      await startCodexTurn({ cli, directory, workspace, requestId, message: 'Continue', config, route,
        codexHomesStatePath: statePath, timeoutMs: 60000 }, { spawnWorker: () => ({}) });
    }
    if (operation !== 'prepare') await runDetachedCodexTurn(directory, runCodexTurn);
  `;
  const receipt = [];
  for (const [index, retryText] of ['Dec 10th, 2026 2:26 AM', 'Dec 9th, 2026 1:09 AM'].entries()) {
    const { root, cli, env, config, statePath, setMode, first, second, state, calls, auth } = await codexHomeFixture(t);
    const start = [1796407240000, 1796242608000][index];
    const short = 1_800_000;
    const reset = start + 5 * 86_400_000;
    const otherReset = reset + 86_400_000;
    const processStep = (id, clock, operation = 'launch') => {
      const child = spawnSync(process.execPath,
        ['--input-type=module', '--eval', program, root, cli, statePath, id, String(clock), operation,
          JSON.stringify({ ...config, codexHomeCooldownMs: short })],
        { env, encoding: 'utf8', timeout: 10000, windowsHide: true });
      assert.ifError(child.error);
      assert.equal(child.status, 0, child.stderr);
      return child.stdout;
    };
    const view = id => readCodexTurn(path.join(root, id));
    const summarize = async (id, clock) => {
      const snapshot = await view(id);
      const launched = (await calls()).filter(call => call.runId === id);
      assert.ok(launched.every(({ args }) => !args.some(arg => /service_tier.*fast/.test(arg))));
      return { offset: clock - start, homes: launched.map(call => call.home === first ? 'A' : 'B').join(''),
        state: snapshot.state, code: snapshot.error?.code ?? null };
    };
    const selectedAt = start - 1000;
    processStep('29min', selectedAt, 'prepare');
    processStep('31min', selectedAt, 'prepare');
    await writeFile(path.join(first, 'quota-error'), "You've hit your usage limit. Try again at " + retryText);
    await setMode(first, 'quota-text');
    processStep('text', start);
    const original = (await state()).exhaustedHomes[first];
    assert.deepEqual(original, { exhaustedAt: start, cooldownUntil: start + short, code: 'insufficient_quota' });
    const legacy = await state();
    if (index) legacy.exhaustedHomes[first] = { cooldownUntil: original.cooldownUntil };
    await writeFile(statePath, JSON.stringify(legacy));
    await setMode(first, 'success');
    const after29 = start + 29 * 60_000;
    const after31 = start + 31 * 60_000;
    processStep('29min', after29, 'run');
    processStep('31min', after31, 'run');
    const beforeShort = await summarize('29min', after29);
    const afterShort = await summarize('31min', after31);
    assert.deepEqual([beforeShort.homes, afterShort.homes], ['B', 'B']);
    assert.equal((await state()).activeHome, second);

    const weekly = resetsAt => ({ type: 'usage_limit_reached', limit_window_minutes: 10080, resets_at: resetsAt / 1000 });
    await writeFile(path.join(first, 'quota-error'), JSON.stringify(weekly(reset)));
    await writeFile(path.join(second, 'quota-error'), 'HTTP 429: ' + JSON.stringify({ error: weekly(otherReset) }));
    await setMode(first, 'quota-week');
    await setMode(second, 'quota-week-body');
    processStep('weekly', after31, 'bound');
    const exhausted = await state();
    assert.equal(exhausted.exhaustedHomes[first].cooldownUntil, reset);
    assert.equal(exhausted.exhaustedHomes[second].cooldownUntil, otherReset);
    assert.equal((await view('weekly')).error.code, 'insufficient_quota');
    await setMode(first, 'success');
    await setMode(second, 'success');
    assert.match(processStep('login', reset - 1, 'login'), /Logged in as one/);
    processStep('before-reset', reset - 1);
    processStep('after-reset', reset + 1);
    const beforeReset = await summarize('before-reset', reset - 1);
    const afterReset = await summarize('after-reset', reset + 1);
    assert.deepEqual([beforeReset.homes, beforeReset.code, afterReset.homes, afterReset.state],
      ['', 'insufficient_quota', 'A', 'ended']);
    const recovered = await state();
    assert.equal(recovered.exhaustedHomes[first], undefined);
    assert.equal(recovered.exhaustedHomes[second].cooldownUntil, otherReset);
    assert.deepEqual(await readFile(path.join(first, 'auth.json')), auth);
    assert.equal(await readFile(path.join(second, 'auth.json'), 'utf8'), '{"account":"two"}');
    receipt.push({ start, short, reset, otherReset, beforeShort, afterShort, beforeReset, afterReset,
      resetCleared: 'A', retainedUntil: recovered.exhaustedHomes[second].cooldownUntil });
  }
  const signature = createHash('sha256').update(JSON.stringify(receipt)).digest('hex');
  t.diagnostic(JSON.stringify({ receipt, signature }));
});

test('detached Codex rotates on stderr quota after a generic turn.failed and resumes only in the owning home', { timeout: 45000 }, async t => {
  const fixture = await codexHomeFixture(t);
  const { first, second, shared, setMode, run, state, calls } = fixture;
  const firstTurn = await run('first');
  assert.equal(firstTurn.state, 'ended', JSON.stringify(firstTurn.error));
  assert.equal(firstTurn.threadId, 'one-first');
  await setMode(first, 'mixed-stderr');
  const switched = await run('switch', { resumeThreadId: firstTurn.threadId });
  assert.equal(switched.state, 'ended', JSON.stringify(switched.error));
  assert.equal(switched.threadId, 'two-switch');
  const oldThread = await run('old-thread', { resumeThreadId: firstTurn.threadId });
  assert.equal(oldThread.threadId, 'two-old-thread');
  const sameThread = await run('same-thread', { resumeThreadId: switched.threadId });
  assert.equal(sameThread.threadId, switched.threadId);
  const invoked = await calls();
  assert.deepEqual(invoked.map(({ home }) => home), [first, first, second, second, second]);
  assert.deepEqual(invoked.map(({ args }) => args[1] === 'resume'), [false, true, false, false, true]);
  assert.ok(invoked.every(({ args }) => !args.some(arg => arg.startsWith('service_tier='))));
  assert.deepEqual(invoked.map(({ proxy }) => proxy), Array(5).fill(`http://127.0.0.1:${shared.port}`));
  assert.match(invoked[2].prompt, /^受管子代理。/);
  assert.equal(invoked[4].args.at(-2), switched.threadId);
  const persisted = await state();
  assert.equal(persisted.activeHome, second);
  assert.equal(persisted.exhaustedHomes[first].code, 'insufficient_quota');
  assert.equal(persisted.exhaustedHomes[first].cooldownUntil - persisted.exhaustedHomes[first].exhaustedAt, 1800000);
  assert.deepEqual(persisted.threadHomes, {
    'one-first': first, 'two-switch': second, 'two-old-thread': second,
  });
  assert.deepEqual(await readFile(path.join(first, 'auth.json')), fixture.auth);

  await setMode(first, 'success');
  const afterRemoval = await run('after-pool-removal', { config: {}, resumeThreadId: switched.threadId });
  assert.equal(afterRemoval.threadId, 'one-after-pool-removal');
  const freshCall = (await calls()).at(-1);
  assert.equal(freshCall.home, first);
  assert.equal(freshCall.args[1] === 'resume', false);
  assert.equal(freshCall.args.includes(switched.threadId), false);
  assert.match(freshCall.prompt, /^受管子代理。/);
  assert.deepEqual(await state(), persisted);
});

test('removing the Home pool requires positive, read-only evidence before resuming', { timeout: 30000 }, async t => {
  const { root, first, second, cli, env, statePath, auth } = await codexHomeFixture(t);
  const defaultStatePath = path.join(first, 'futureaide-control', 'codex-homes-state.json');
  const ownedPath = path.join(first, 'futureaide-control', 'owned-threads.json');
  const configFile = path.join(root, 'config.json');
  const configStatePath = path.join(root, 'codex-homes-state.json');
  const threadId = 'saved-thread';
  const nativeId = 'native-thread';
  const cases = [
    { filename: defaultStatePath, expectedResume: false },
    { filename: defaultStatePath, saved: { hasSwitched: true }, expectedResume: false },
    { filename: statePath, input: { codexHomesStatePath: statePath }, saved: { threadHomes: { [threadId]: second } }, expectedResume: false },
    { filename: statePath, deps: { codexHomesStatePath: statePath },
      saved: { hasSwitched: true, threadHomes: { [threadId]: first } }, expectedResume: true },
    { filename: configStatePath, input: { config: { configFile } },
      saved: { activeHome: first, exhaustedHomes: { [first]: {} }, threadHomes: { anotherThread: first } }, expectedResume: false },
    { filename: configStatePath, input: { config: { configFile } }, saved: '{malformed', expectedResume: false },
    { filename: configStatePath, input: { config: { configFile }, resumeThreadId: nativeId }, saved: '{malformed', expectedResume: true },
    { filename: defaultStatePath, input: { resumeThreadId: undefined, resume: true }, saved: {}, expectedResume: false },
  ];
  const sessions = path.join(first, 'sessions', '2026', '12', '03');
  await mkdir(sessions, { recursive: true });
  await Promise.all([nativeId, `other-${threadId}`].map(id =>
    writeFile(path.join(sessions, `rollout-2026-12-03T00-00-00-${id}.jsonl`), '{}\n')));
  for (const [index, { filename, input, deps, saved, expectedResume }] of cases.entries()) {
    const directory = path.join(root, 'read-only-' + index);
    const savedText = typeof saved === 'string' ? saved : JSON.stringify(saved);
    if (saved) {
      await mkdir(path.dirname(filename), { recursive: true });
      await writeFile(filename, savedText);
    }
    const request = {
      cli, directory, workspace: root, route: DIRECT_ROUTE, resumeThreadId: threadId, message: 'Continue the work', ...input,
    };
    const dependencies = { env, spawnWorker: async () => ({ pid: 4321 }), ...deps };
    await startCodexTurn(request, dependencies);
    const turn = JSON.parse(await readFile(path.join(directory, 'turn.json'), 'utf8'));
    assert.equal(turn.resume, expectedResume);
    assert.equal(turn.threadId, expectedResume ? request.resumeThreadId : null);
    assert.equal(turn.args[1] === 'resume', expectedResume);
    assert.equal(turn.args.includes(request.resumeThreadId), expectedResume);
    assert.equal(turn.prompt, expectedResume ? 'Continue the work'
      : '受管子代理。普通回复上级收不到。\n先完成授权内能独立做的事。只在必须由上级决定时调 fac 的 FAC_ask({ message }) 并停步。进度报 FAC_report({ message, final: false })，完工调 FAC_report({ message, final: true })。\n\nContinue the work');
    assert.equal(await readFile(path.join(directory, 'prompt.txt'), 'utf8'), turn.prompt);
    if (saved) assert.equal(await readFile(filename, 'utf8'), savedText);
    else await assert.rejects(readFile(filename), { code: 'ENOENT' });
    await assert.rejects(readFile(filename + '.lock'), { code: 'ENOENT' });
    await assert.rejects(readFile(ownedPath), { code: 'ENOENT' });

    if (index === 0) {
      await mkdir(path.dirname(ownedPath), { recursive: true });
      await writeFile(ownedPath, JSON.stringify([threadId]));
      const duplicate = await startCodexTurn(request, {
        ...dependencies, spawnWorker: async () => assert.fail('Duplicate request spawned a worker'),
      });
      assert.equal(duplicate.duplicate, true);
      await rm(ownedPath);
    }
  }
  assert.deepEqual(await readFile(path.join(first, 'auth.json')), auth);
});

test('a selected Codex home overrides the shared proxy port and fails closed when unreachable', { timeout: 45000 }, async t => {
  const fixture = await codexHomeFixture(t);
  const { first, second, shared, env, cli, statePath, setMode, run, calls } = fixture;
  const dedicated = await fixture.startProxy();
  const config = { ...fixture.config, codexFallbackHomes: [{ home: second, proxyPort: dedicated.port }] };
  await setMode(first, 'json');
  const outcome = await run('custom-proxy', { config, codexHomesStatePath: undefined }, { codexHomesStatePath: statePath });
  assert.equal(outcome.state, 'ended', JSON.stringify(outcome.error));
  const invoked = await calls();
  assert.deepEqual(invoked.map(({ home, proxy }) => [home, proxy]), [
    [first, `http://127.0.0.1:${shared.port}`], [second, `http://127.0.0.1:${dedicated.port}`],
  ]);
  const activeProbe = await probeCodexCli({ cli, config, env, codexHomesStatePath: statePath });
  assert.equal(activeProbe.auth?.detail, 'Logged in as two');
  assert.equal(activeProbe.route.port, dedicated.port);
  assert.equal(activeProbe.codexHome, second);
  await dedicated.close();
  const blocked = await run('unreachable', { config });
  assert.equal(blocked.error?.code, 'proxy-unavailable');
  assert.equal(blocked.notSent, true);
  assert.equal((await calls()).length, 2);
});

test('a quota retry skips an unreachable dedicated proxy and launches the next healthy Home', { timeout: 30000 }, async t => {
  const { root, first, second, config, shared, startProxy, setMode, run, state, calls } = await codexHomeFixture(t);
  const third = path.join(root, 'three');
  await mkdir(third);
  await writeFile(path.join(third, 'auth.json'), '{"account":"three"}');
  await setMode(third, 'success');
  await setMode(first, 'json');
  const dedicated = await startProxy();
  await dedicated.close();
  config.codexFallbackHomes = [{ home: second, proxyPort: dedicated.port }, third];

  const outcome = await run('skip-unreachable');
  assert.equal(outcome.state, 'ended', JSON.stringify(outcome.error));
  assert.equal(outcome.threadId, 'three-skip-unreachable');
  assert.deepEqual((await calls()).map(({ home, proxy }) => [home, proxy]),
    [first, third].map(home => [home, `http://127.0.0.1:${shared.port}`]));
  const persisted = await state();
  assert.equal(persisted.activeHome, third);
  assert.equal(persisted.threadHomes[outcome.threadId], third);
  assert.deepEqual(Object.keys(persisted.exhaustedHomes), [first]);
});

test('a not-sent worker proxy failure selects a healthy Home while the primary cools down', { timeout: 30000 }, async t => {
  const { root, first, second, config, shared, startProxy, setMode, run, state, statePath, calls } = await codexHomeFixture(t);
  const third = path.join(root, 'three');
  await mkdir(third);
  await writeFile(path.join(third, 'auth.json'), '{"account":"three"}');
  await setMode(third, 'success');
  const unavailable = await startProxy();
  await unavailable.close();
  const exhaustedAt = Date.now();
  const saved = { activeHome: second, exhaustedHomes: { [first]: { exhaustedAt, cooldownUntil: exhaustedAt + 1800000 } } };
  const runner = new URL('../src/codex-cli-runner.mjs', import.meta.url).href;
  const worker = new URL('../src/codex-cli-worker.mjs', import.meta.url).href;
  const proxy = new URL('../src/cli-proxy.mjs', import.meta.url).href;
  const script = `
    import { runDetachedCodexTurn } from ${JSON.stringify(runner)};
    import { runCodexTurn } from ${JSON.stringify(worker)};
    import { checkProxyReachable } from ${JSON.stringify(proxy)};
    await runDetachedCodexTurn(process.argv[1], options => runCodexTurn({
      ...options,
      checkProxy: options.home.codexHome === ${JSON.stringify(second)}
        ? async () => ({ ok: false, error: 'Proxy became unreachable before launch' }) : checkProxyReachable,
    }));
  `;
  const spawnWorker = async (directory, { env: workerEnv }) => {
    const result = spawnSync(process.execPath, ['--input-type=module', '--eval', script, directory], {
      env: workerEnv, encoding: 'utf8', timeout: 10000, windowsHide: true,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    return { pid: result.pid };
  };

  await writeFile(statePath, JSON.stringify(saved));
  const blocked = await run('worker-proxy-blocked', {
    config: { ...config, codexFallbackHomes: [second, { home: third, proxyPort: unavailable.port }] },
  }, { spawnWorker });
  assert.equal(blocked.error?.code, 'proxy-unavailable');
  assert.equal(blocked.notSent, true);
  assert.equal((await state()).activeHome, third);
  await assert.rejects(calls(), { code: 'ENOENT' });

  await writeFile(statePath, JSON.stringify(saved));
  const outcome = await run('worker-proxy-retry', { config: { ...config, codexFallbackHomes: [second, third] } }, { spawnWorker });
  assert.equal(outcome.state, 'ended', JSON.stringify(outcome.error));
  assert.equal(outcome.threadId, 'three-worker-proxy-retry');
  assert.deepEqual((await calls()).map(call => [call.home, call.proxy]), [[third, `http://127.0.0.1:${shared.port}`]]);
  assert.deepEqual((await state()).exhaustedHomes, saved.exhaustedHomes);
});

test('proxy credential redaction respects authority delimiters and adjacent diagnostic text', () => {
  const paths = ['/', '\\'].map(separator => separator + 'path');
  for (const suffix of ['', ...paths, '?q=yes', '#route', ' failed for foo@bar.com',
    '" failed for "foo@bar.com"', "' failed for 'foo@bar.com'", ') failed for foo@bar.com',
    '] failed for foo@bar.com', '\nfailed for foo@bar.com']) {
    for (const endpoint of ['proxy.example.com', IDN_ENDPOINT, '127.0.0.1:12345', '[::1]', '[::1]:8080']) {
      const expected = 'http://' + endpoint + suffix;
      for (const userInfo of ['user:pa ss', 'user:pass']) {
        const redacted = redactProxyCredentials('http://' + userInfo + '@' + endpoint + suffix);
        assert.equal(redacted, expected);
        assert.equal(redactProxyCredentials(redacted), expected);
      }
    }
  }
});

test('configured proxy rejects malformed authorities without exposing credentials or rescanning long lines', t => {
  const secret = 'review:fixture';
  for (const [value, safe] of [
    ['review:' + secret + '@proxy.example:8080', 'proxy.example:8080'],
    [secret + '@', '[redacted]'],
    ['http:///' + secret + '@proxy.example', 'http://proxy.example'],
    ['http:///' + secret + '@proxy.example:0', 'http://proxy.example:0'],
    ['http://\\/' + secret + '@proxy.example', 'http://proxy.example'],
    ['http://' + secret + '@proxy.example\r\nnext line', 'http://proxy.example\r\nnext line'],
    ['http://review:fix\r\nture@proxy.example', 'http://[redacted]'],
    ['http://review:\tfixture@proxy.example', 'http://proxy.example'],
    ['http://' + secret + '@proxy.example\t', 'http://proxy.example'],
  ]) {
    assert.equal(redactConfiguredProxyUrl(value), safe);
    assert.throws(() => normalizeProxySpec(value), error =>
      error.code === 'invalid-proxy-config' && error.message.endsWith(safe) && !error.message.includes('review:'));
  }
  const durations = [];
  for (const size of [1, 2, 4, 8]) {
    const endpoint = 'proxy.example' + 'x'.repeat(size * 512);
    const suffix = '\r\n'.repeat(size * 256) + 'end';
    const url = 'http://' + secret + '@' + endpoint + suffix;
    assert.equal(redactConfiguredProxyUrl(url), 'http://' + endpoint + suffix);
    const runs = Array.from({ length: 5 }, () => {
      const started = performance.now();
      for (let i = 0; i < 128; i++) redactConfiguredProxyUrl(url);
      return (performance.now() - started) / 128;
    });
    const duration = Math.min(...runs);
    assert.ok(duration < 1, size + ' KiB: ' + duration + ' ms');
    if (durations.length) assert.ok(duration <= durations.at(-1) * 2.5 + 0.03, String([...durations, duration]));
    durations.push(duration);
  }
  t.diagnostic('1/2/4/8 KiB: ' + durations.map(value => value.toFixed(4)).join(' / ') + ' ms per scan');
});

test('proxy credential redaction handles numeric and leading spaces and preserves adjacent email addresses', () => {
  const [dotted, singleLabel, withPort] = CLEAN_PROXY_DIAGNOSTICS;
  const cases = [
    ...SIGNOFF_PROXY_CASES,
    ...CLEAN_PROXY_DIAGNOSTICS.map(line => [line, line]),
    [NUMERIC_PASSWORD_PROXY, 'http://proxy.example'],
    ['http://u: pass@myproxy', 'http://myproxy'],
    ['http://u: pass@myproxy?retry=' + NUMERIC_PASSWORD_PROXY, 'http://myproxy?retry=http://proxy.example'],
    ['http://user:123%20pass@token@proxy.example?q=email@example.org', 'http://proxy.example?q=email@example.org'],
    ['connect ' + NUMERIC_PASSWORD_PROXY + ' failed: contact ops@example.org', 'connect ' + dotted],
    [NUMERIC_PASSWORD_PROXY + ' failed: contact ops@example.org', dotted],
    ["http://user:'123 pass'@myproxy failed: contact ops@example.org", singleLabel],
    ['http://user:123%20pass@proxy.example:8080 error:ops@example.org', withPort],
    ['http://localhost error:ops@example.org', 'http://localhost error:ops@example.org'],
    ['http://[::1] error:ops@example.org', 'http://[::1] error:ops@example.org'],
    ['http://myproxy failed: retry ' + NUMERIC_PASSWORD_PROXY, 'http://myproxy failed: retry http://proxy.example'],
    ['http://myproxy error:ops@example.org', 'http://myproxy error:ops@example.org'],
    ['http://myproxy:8080 failed: contact ops@example.org', 'http://myproxy:8080 failed: contact ops@example.org'],
    ['http://myproxy:80 failed for ops@example.org', 'http://myproxy:80 failed for ops@example.org'],
    ...[',', ';', '.'].map(punctuation => {
      const warning = `Unable to reach http://proxy.example:8080${punctuation} please notify ops@example.org`;
      return [warning, warning];
    }),
    ['http://first.last:123%20@proxy.example', 'http://proxy.example'],
    ["http://user:'123 pass word'@proxy.example/path", 'http://proxy.example/path'],
    ['http://user:0 pass word@myproxy', 'http://myproxy'],
    ['http://user:99999 pass word@myproxy', 'http://myproxy'],
    ['http://user:pa ss two three four@myproxy', 'http://myproxy'],
    ['http://user:pa;ss,word@proxy.example', 'http://proxy.example'],
    ['http://user:pa ss;word,part@proxy.example', 'http://proxy.example'],
    ["http://proxyuser:'proxy pass'@localhost:9443", 'http://localhost:9443'],
    ["could not open http://proxyuser:'proxy pass'@localhost:9443", 'could not open http://localhost:9443'],
    ["'http://user:pa ss@proxy.example.com' failed for 'foo@bar.com'", "'http://proxy.example.com' failed for 'foo@bar.com'"],
    ['http://user:pass@proxy.example:0', 'http://proxy.example:0'],
    ['http://user:123%20pass@proxy.example:0', 'http://proxy.example:0'],
    ["http://user:'123 pass word'@proxy.example:0", 'http://proxy.example:0'],
    ["http://user:'123 pass word'@[::1]:65536", 'http://[::1]:65536'],
    ...['myproxy', 'proxy.example', IDN_ENDPOINT, 'xn--bro-hoa.example', 'localhost', '[::1]'].flatMap(host => [';', ',', ''].map(separator => {
      const prose = `http://${host}:8080 returned 503${separator} notify ops@intranet`;
      return [prose, prose];
    })),
    ...[';', ',', '|', ']', '>'].map(separator => [
      'http://user:pass@proxy.example' + separator + 'error:ops@example.org',
      'http://proxy.example' + separator + 'error:ops@example.org',
    ]),
    ['http://fixture-other%20user:fixture-other password@proxy.example.com failed for foo@bar.com',
      'http://proxy.example.com failed for foo@bar.com'],
    ['{"p":"http://u:p@host:8080","k":"v"}', '{"p":"http://host:8080","k":"v"}'],
    ['http://"my user"@host:8080/path', 'http://host:8080/path'],
    ['http://user:"my pass"@host:8080/path', 'http://host:8080/path'],
    ['http://host:8080/path:"kept"@other.example', 'http://host:8080/path:"kept"@other.example'],
  ];
  for (const host of ['myproxy', IDN_ENDPOINT, 'proxy.example', 'xn--bro-hoa.example']) {
    for (const password of ['123 pass', '123 pass word', '123 pass word more']) {
      const ambiguous = 'http://user:' + password + '@' + host;
      assert.equal(redactProxyCredentials(ambiguous), ambiguous);
      assert.throws(() => normalizeProxySpec(ambiguous), error =>
        error.code === 'invalid-proxy-config' && error.message.includes('http://' + host)
        && error.message.includes('%20') && !error.message.includes(password));
    }
    for (const password of ["'123 pass'", '123%20pass', "'123 pass word more'", '123%20pass%20word%20more',
      'pa;ss,word', 'pa ss two three four']) {
      const input = 'http://user:' + password + '@' + host;
      const route = normalizeProxySpec(input);
      assert.equal(route.proxyUrl, input);
      assert.equal(publicRouteSummary(route).proxy, 'http://' + host);
      assert.equal(redactProxyCredentials('could not open ' + input), 'could not open http://' + host);
    }
  }
  for (const [input, expected] of cases) {
    const redacted = redactProxyCredentials(input);
    assert.equal(redacted, expected);
    assert.equal(redactProxyCredentials(redacted), expected);
  }
  for (const [input, userInfo] of [[IDN_PROXY, IDN_USER_INFO], [IDN_SPACE_PROXY, 'tester:123 pass']]) {
    assert.deepEqual(splitProxyUrlUserInfo(input + '?retry=yes'), {
      userInfo, safe: 'http://' + IDN_ENDPOINT + '?retry=yes',
    });
  }
  for (const endpoint of ['proxy.example:0', 'proxy.example:65536', 'bad^host']) {
    const input = 'http://fixture:secret@' + endpoint;
    assert.equal(splitProxyUrlUserInfo(input), undefined);
    assert.throws(() => normalizeProxySpec(input), error =>
      error.code === 'invalid-proxy-config' && error.message.endsWith('http://' + endpoint));
  }
});

test('Codex probe and published turn diagnostics redact proxy credentials and absolute Home paths', { timeout: 30000 }, async t => {
  const { first, second, root, cli, config, env, shared, statePath, setMode, run, calls } =
    await codexHomeFixture(t, { firstName: 'one home \u6d4b\u8bd5' });
  const rawUserInfo = 'fixture-space-user:123 pass';
  const encodedUserInfo = 'fixture-encoded%40user:fixture-encoded%3Apass%2Fword%20x';
  const decodedUserInfo = decodeURIComponent(encodedUserInfo);
  const endpoint = '127.0.0.1:' + shared.port;
  const rawProxy = 'http://' + rawUserInfo + '@' + endpoint;
  const encodedProxy = 'http://' + encodedUserInfo + '@' + endpoint;
  config.codexFallbackHomes = [{ codexHome: second, proxy: encodedProxy }];
  env.FUTUREAIDE_CODEX_CLI_PROXY = rawProxy.replace(' ', '%20');
  const fileUrl = pathToFileURL(first).href;
  const lowerDriveFileUrl = fileUrl.replace(/^(file:\/\/\/)([A-Z]):/, (_match, scheme, drive) =>
    scheme + drive.toLowerCase() + ':');
  assert.match(fileUrl, /one%20home%20%E6%B5%8B%E8%AF%95$/);
  const legacyDetails = [
    'connect ' + NUMERIC_PASSWORD_PROXY + ' failed: contact ops@example.org',
    '("http://fixture-other:fixture-other password@127.0.0.1/path")',
    'socks5://fixture-other:fixture-other password@[::1]',
    fileUrl, lowerDriveFileUrl, rawProxy, encodedProxy, 'http://' + decodedUserInfo + '@' + endpoint,
    rawUserInfo, encodedUserInfo, decodedUserInfo,
    'socks5://fixture-other%20user:fixture-other password@127.0.0.1:8',
    'diagnostic-end',
  ].join(' | ');
  const details = SIGNOFF_DIAGNOSTIC_INPUT + ' | ' + legacyDetails;
  const inheritedUserInfo = 'inherited:only here';
  const callerEnv = { FUTUREAIDE_CODEX_CLI_PROXY: IDN_PROXY, HTTPS_PROXY: 'http://' + inheritedUserInfo + '@' + IDN_ENDPOINT };
  env.HTTPS_PROXY = IDN_PROXY;
  env.FA_TEST_DIAGNOSTIC = details + ' | inherited ' + inheritedUserInfo;
  const assertSafe = text => {
    assert.match(text, /one home/);
    for (const home of [first, first.replaceAll('\\', '/'), JSON.stringify(first).slice(1, -1)]) {
      assert.ok(!text.toLowerCase().includes(home.toLowerCase()));
    }
    assert.doesNotMatch(text, /file:\/\/\/|fixture-(?:proxy|space|encoded|other)/i);
    assert.ok(!text.includes('user:123 pass'));
    assert.ok(!text.includes(IDN_USER_INFO));
    assert.ok(!text.includes('tester:123 pass'));
  };
  const assertLegacyDetails = text => {
    assertSafe(text);
    assert.ok(text.includes('connect ' + CLEAN_PROXY_DIAGNOSTICS[0]));
    assert.ok(text.includes('("http://127.0.0.1/path")'));
    assert.ok(text.includes('socks5://[::1]'));
    assert.ok(text.includes('http://' + endpoint));
    assert.match(text, /socks5:\/\/127\.0\.0\.1:8 \| diagnostic-end/);
  };
  const assertSignoffDetails = text => {
    assert.ok(text.includes(SIGNOFF_DIAGNOSTIC_EXPECTED), text);
    assert.equal(redactProxyCredentials(text), text);
  };
  const assertSafeDetails = text => {
    assertLegacyDetails(text);
    assertSignoffDetails(text);
  };
  const probe = await probeCodexCli({
    cli, config, env, codexHomesStatePath: statePath,
    exec: async () => {
      throw Object.assign(new Error('Probe failed'), { code: 1, stderr: first + ' ' + TEST_PROXY_URL + ' ' + legacyDetails });
    },
  });
  assert.equal(probe.code, 'codex-cli-probe-failed');
  assertLegacyDetails(probe.error);
  assert.match(probe.error, /http:\/\/127\.0\.0\.1:1/);
  const signoffProbe = await probeCodexCli({
    cli, config, env, codexHomesStatePath: statePath,
    exec: async () => {
      throw Object.assign(new Error('Probe failed'), { code: 1, stderr: SIGNOFF_DIAGNOSTIC_INPUT });
    },
  });
  assert.equal(signoffProbe.code, 'codex-cli-probe-failed');
  assert.equal(signoffProbe.error, 'codex --version failed (code 1): ' + SIGNOFF_DIAGNOSTIC_EXPECTED);
  assert.equal(redactProxyCredentials(signoffProbe.error), signoffProbe.error);

  const measured = [];
  for (const kib of [8, 16, 32, 64, 82]) {
    const payload = String.raw`{"command":"curl --proxy-pass \"first-performance-token\" ; echo \u006b\/ ; ${ 'x'.repeat(kib * 1024) } ; curl --proxy-pass \"second-performance-token\""}`;
    const expected = payload.replace(String.raw`\"first-performance-token\"`, '[redacted]')
      .replace(String.raw`\"second-performance-token\"`, '[redacted]');
    const state = createCodexTurnState();
    const event = JSON.stringify({
      type: 'item.completed', item: { type: 'command_execution', command: 'curl', aggregated_output: payload },
    });
    const started = performance.now();
    const timer = delay(0).then(() => performance.now() - started);
    applyCodexLine(state, event);
    const elapsed = performance.now() - started;
    const tick = await timer;
    assert.equal(state.messages[0].text, expected.slice(0, MAX_MESSAGE_TEXT));
    const probeStarted = performance.now();
    const result = await probeCodexCli({
      cli: process.execPath, env: {}, resolveRoute: async () => DIRECT_ROUTE,
      exec: async () => { throw Object.assign(new Error('Probe failed'), { code: 1, stderr: payload }); },
    });
    const probeElapsed = performance.now() - probeStarted;
    assert.equal(result.error, 'codex --version failed (code 1): ' + expected.slice(0, 400));
    measured.push(`${kib} KiB apply/timer/probe ${[elapsed, tick, probeElapsed].map(ms => ms.toFixed(1)).join('/')} ms`);
    assert.ok(Math.max(elapsed, tick, probeElapsed) < 1000, measured.at(-1));
  }
  t.diagnostic(measured.join(' | '));

  const failedSpawnDir = path.join(root, 'diagnostic-spawn');
  await assert.rejects(startCodexTurn({
    cli, directory: failedSpawnDir, workspace: root, config, requestId: 'diagnostic-spawn', callerEnv,
  }, {
    env, codexHomesStatePath: statePath,
    spawnWorker: async () => { throw Object.assign(new Error(details), { code: 'ENOENT' }); },
  }), error => {
    assert.equal(error.code, 'ENOENT');
    assertSafeDetails(error.message);
    return true;
  });
  const failedSpawnSnapshot = JSON.parse(await readFile(path.join(failedSpawnDir, 'state.json'), 'utf8'));
  assert.equal(failedSpawnSnapshot.diagnosticsRedacted, 5);
  assertSignoffDetails(failedSpawnSnapshot.error.message);
  assertSignoffDetails((await readCodexTurn(failedSpawnDir)).error.message);

  await setMode(first, 'diagnostic');
  const workspace = path.join(first, 'worktrees', 'project');
  await mkdir(workspace, { recursive: true });
  const failed = await run('diagnostic', { callerEnv, workspace });
  assert.equal(failed.error?.code, 'codex-cli-turn-failed');
  assertSafeDetails(failed.error.message);
  assert.match(failed.error.message, /Rejected one home .* via http:\/\/127\.0\.0\.1:1/);
  assert.match(failed.error.message, /stdout one home .*stderr "one home .*"/);
  assertSafe(failed.lastStep);
  const diagnosticDir = path.join(root, 'diagnostic');
  const publishedPath = path.join(diagnosticDir, 'state.json');
  const snapshotText = await readFile(publishedPath, 'utf8');
  const published = JSON.parse(snapshotText);
  assert.equal(published.diagnosticsRedacted, 5);
  assert.equal(Object.hasOwn(failed, 'diagnosticsRedacted'), false);
  const recordedTurn = JSON.parse(await readFile(path.join(diagnosticDir, 'turn.json'), 'utf8'));
  assert.equal(recordedTurn.workspace, workspace);
  assert.equal(published.workspace, path.join(path.basename(first), 'worktrees', 'project'));
  for (const home of [first, second]) {
    for (const spelling of [home, home.replaceAll('\\', '/'), JSON.stringify(home).slice(1, -1)]) {
      assert.equal(snapshotText.toLowerCase().includes(spelling.toLowerCase()), false);
    }
  }
  assert.equal(recordedTurn.route.mode, 'proxy');
  assert.equal(Object.hasOwn(recordedTurn.callerEnv, 'HTTPS_PROXY'), false);
  assert.ok(published.error.message.includes(' | inherited [redacted]'));
  assert.ok(!JSON.stringify(published).includes(inheritedUserInfo));
  assertSafeDetails(published.error.message);
  assertSafeDetails(published.failureMessage);
  for (const text of [published.lastStep, ...published.rawTail]) {
    assertSafe(text);
  }
  assert.deepEqual((await calls()).map(call => call.home), [first]);

  // Reading an older snapshot must redact diagnostics already stored on disk.
  delete published.diagnosticsRedacted;
  published.error.message = details;
  await writeFile(publishedPath, JSON.stringify(published));
  assertSafeDetails((await readCodexTurn(diagnosticDir)).error.message);
});

test('Codex reads legacy manual-route snapshots after the inherited HTTPS_PROXY was dropped', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'fa-codex-legacy-diagnostic-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const runner = new URL('../src/codex-cli-runner.mjs', import.meta.url).href;
  const reader = `
    import { readCodexTurn } from ${JSON.stringify(runner)};
    console.log(JSON.stringify(await readCodexTurn(process.argv[1])));
  `;
  const readInChild = (directory, env = {}) => {
    const result = spawnSync(process.execPath, ['--input-type=module', '--eval', reader, directory], {
      env, encoding: 'utf8', timeout: 10000, windowsHide: true,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };

  const normal = 'TLS alert:handshake_failure from upstream';
  const unresolvedUserInfo = 'legacy-proxy:unattributed password';
  const retained = {
    requestId: 'legacy', sessionId: 'legacy-session', threadId: 'legacy-thread', state: 'failed',
    model: 'legacy-model', actualEffort: 'high', usage: { inputTokens: 42, outputTokens: 5 },
    messages: [{ role: 'assistant', text: normal }, { role: 'assistant', text: 'The build completed at 12:30 UTC.' }],
    startedAt: '2026-01-02T03:04:05.000Z', executionStartedAt: '2026-01-02T03:04:06.000Z',
    lastEventAt: '2026-01-02T03:04:07.000Z', endedAt: '2026-01-02T03:04:08.000Z',
  };
  for (const [kind, userInfo] of [['plain', IDN_USER_INFO], ['spaces', 'tester:123 pass'], ['numeric', 'tester:123']]) {
    const evidenceCases = ['stderr', 'no-logs'];
    if (kind === 'spaces') evidenceCases.push('new', 'caller-env');
    if (kind === 'numeric') evidenceCases.push('stdout', 'unrelated-stderr', 'mixed', 'new', 'inherit', 'process-env',
      'process-env-auth', 'caller-env', 'report-caller-env', 'report-env', 'recorded-route');
    for (const evidence of evidenceCases) {
      await t.test(kind + ' password, ' + evidence, async () => {
        const directory = path.join(root, kind + '-' + evidence);
        await mkdir(directory);
        const deliver = (name, value) => writeFile(path.join(directory, name), value);
        const proxy = 'http://' + userInfo + '@' + IDN_ENDPOINT;
        const home = path.join(directory, 'legacy home');
        const route = { mode: 'proxy', proxyUrl: 'http://myproxy:80', codexHome: home };
        const turn = { requestId: retained.requestId, route, callerEnv: {} };
        const detail = secret => `Rejected ${home} via http://myproxy:80 | ${secret} | ${normal}`;
        const toolMessage = { role: 'tool', text: `Read ${home} via ${IDN_PROXY}`, tool: 'shell:type ' + home + ' ' + IDN_PROXY };
        const state = { ...retained, messages: [...retained.messages, toolMessage], phase: 'exited', lastStep: detail(userInfo),
          lastActivity: `legacy activity ${userInfo} | ${normal}`,
          error: { code: 'codex-cli-probe-failed', message: detail(userInfo) } };

        if (evidence === 'stderr' || evidence === 'no-logs') {
          state.messages.push({ role: 'tool', tool: `shell:curl --proxy-user ${unresolvedUserInfo}`, text: `Proxy user ${unresolvedUserInfo}` },
            { role: 'tool', tool: unresolvedUserInfo, text: normal });
        }
        if (evidence === 'stderr') {
          await deliver('stderr.log', 'configured https proxy ' + proxy.replace(' ', '%20'));
          await deliver('stdout.stream.jsonl', [
            JSON.stringify({ message: 'ordinary event' }),
            JSON.stringify({ message: 'using http://stream:decoded%20secret@xn--bro-hoa.example' }),
          ].join('\n'));
          state.rawTail = ['using http://snapshot:secret@xn--bro-hoa.example'];
          state.lastActivity += ' | stream:decoded secret was rejected | snapshot:secret was rejected';
        } else if (evidence === 'stdout') {
          await deliver('stdout.stream.jsonl', JSON.stringify({ message: 'configured https proxy ' + proxy }));
          state.lastActivity = normal;
        } else if (evidence === 'unrelated-stderr') {
          await deliver('stderr.log', 'configured https proxy http://unrelated:password@proxy.example');
          turn.callerEnv.HTTPS_PROXY = 'http://127.0.0.1:7890';
        } else if (evidence === 'mixed') {
          await deliver('stderr.log', 'configured https proxy ' + proxy);
          state.error.message += ' | another:unknown-secret';
        } else if (evidence === 'new') {
          state.diagnosticsRedacted = 5;
          route.proxyUrl = proxy;
        } else if (evidence === 'inherit') {
          route.mode = 'inherit';
          state.rawTail = ['using ' + proxy];
        } else if (evidence === 'caller-env') {
          turn.callerEnv.HTTPS_PROXY = proxy;
        } else if (evidence === 'report-caller-env') {
          turn.reportConfig = { callerEnv: { HTTPS_PROXY: proxy } };
        } else if (evidence === 'report-env') {
          turn.reportConfig = { env: { HTTPS_PROXY: proxy } };
        } else if (evidence === 'recorded-route') {
          route.proxyUrl = proxy;
        }
        await Promise.all([deliver('turn.json', JSON.stringify(turn)), deliver('state.json', JSON.stringify(state))]);

        const env = evidence === 'process-env-auth' ? { HTTPS_PROXY: proxy }
          : evidence === 'process-env' || evidence === 'unrelated-stderr' ? { HTTPS_PROXY: 'http://127.0.0.1:7890' } : {};
        const output = readInChild(directory, env);
        assert.ok(!output.includes(userInfo), output);
        assert.ok(!output.includes(unresolvedUserInfo), output);
        const read = JSON.parse(output);
        const preservedMessages = [...retained.messages, {
          ...toolMessage, text: 'Read legacy home via http://' + IDN_ENDPOINT, tool: 'shell:type legacy home http://' + IDN_ENDPOINT,
        }];
        if (evidence === 'stderr' || evidence === 'no-logs') {
          preservedMessages.push({ role: 'tool', tool: 'shell:Legacy diagnostic omitted.', text: 'Legacy diagnostic omitted.' },
            { role: 'tool', tool: 'Legacy diagnostic omitted.', text: normal });
        }
        assert.deepEqual(read.messages, preservedMessages);
        for (const [field, value] of Object.entries(retained)) {
          if (field !== 'messages') assert.deepEqual(read[field], value, field);
        }
        assert.equal(read.error.code, state.error.code);
        if (['no-logs', 'process-env', 'process-env-auth', 'unrelated-stderr', 'mixed'].includes(evidence)) {
          assert.equal(read.error.message, 'Legacy diagnostic omitted (codex-cli-probe-failed).');
          assert.equal(read.lastStep, 'Legacy diagnostic omitted.');
          assert.equal(read.lastActivity, 'Legacy diagnostic omitted.');
        } else {
          const expected = detail('[redacted]').replace(home, 'legacy home');
          assert.equal(read.error.message, expected);
          assert.equal(read.lastStep, expected);
          assert.equal(read.lastActivity, evidence === 'stdout' ? normal : `legacy activity [redacted] | ${normal}`
            + (evidence === 'stderr' ? ' | [redacted] was rejected | [redacted] was rejected' : ''));
        }
      });
    }
  }
});

test('Codex re-sanitizes v2 native failures and history using turn-local proxy evidence', { timeout: 30000 }, async t => {
  const { root, first, setMode, run } = await codexHomeFixture(t);
  await setMode(first, 'bare-proxy-diagnostic');
  const requestId = 'v2-native-diagnostic';
  const directory = path.join(root, 'codex-cli', 'turns', requestId);
  const statePath = path.join(directory, 'state.json');
  await run(path.join('codex-cli', 'turns', requestId), { requestId });
  const published = JSON.parse(await readFile(statePath, 'utf8'));
  const message = 'Retry via ' + NATIVE_PROXY_USER_INFO;
  const failure = 'Rejected ' + NATIVE_PROXY_USER_INFO;
  const oldState = { ...published, diagnosticsRedacted: 2, lastActivity: failure,
    messages: [{ role: 'assistant', text: message }],
    error: { ...published.error, message: failure },
  };
  const request = { taskId: 'task', status: 'accepted',
    terminal: { failure: { source: 'model', ...oldState.error } } };
  const backend = createCodexCliBackend({ task: { taskId: 'task' } }, {
    requestDirectory: () => root,
    readNativeState: () => ({ requests: { [requestId]: request } }),
    readParentSubmissions: async () => ({}),
  });
  await writeFile(statePath, JSON.stringify(oldState));
  const assertReadback = async (message, detail, activity) => {
    const native = await readCodexTurn(directory);
    const observed = await backend.observe();
    const history = await backend.history();
    assert.equal(native.error.message, detail);
    assert.equal(native.lastActivity, activity);
    assert.equal(observed.turnFailure.message, detail);
    assert.equal(observed.turnFailure.lastActivity, activity);
    assert.equal(history.failure.message, detail);
    assert.deepEqual(history.messages, [{ role: 'assistant', text: message }]);
  };
  await assertReadback('Retry via [redacted]', 'Rejected [redacted]', 'Rejected [redacted]');
  await writeFile(path.join(directory, 'stderr.log'), 'Proxy URL: http://unrelated:password@proxy.example');
  await writeFile(path.join(directory, 'stdout.stream.jsonl'), '');
  const readerProxy = process.env.HTTPS_PROXY;
  process.env.HTTPS_PROXY = 'http://' + NATIVE_PROXY_USER_INFO + '@reader.example';
  try {
    await assertReadback('Legacy diagnostic omitted.', 'Legacy diagnostic omitted.', 'Legacy diagnostic omitted.');
  } finally {
    if (readerProxy === undefined) delete process.env.HTTPS_PROXY;
    else process.env.HTTPS_PROXY = readerProxy;
  }
  assert.equal(published.diagnosticsRedacted, 5);
  assert.equal(published.messages.at(-1).text, 'Retry via [redacted]');
  assert.match(published.error.message, /Rejected \[redacted\]/);
  assert.ok(!JSON.stringify(published).includes(NATIVE_PROXY_USER_INFO));
});

test('Codex publishes redacted message text and route metadata and returns safe backend history', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'fa-codex-message-diagnostic-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const requestId = 'message-diagnostic';
  const directory = path.join(root, 'codex-cli', 'turns', requestId);
  await mkdir(directory, { recursive: true });
  const projects = path.join(process.platform === 'win32' ? 'X:' + path.sep : path.sep, 'Projects', 'Shared');
  const home = path.join(projects, 'primary-account');
  const shortActivity = `Checking ${projects}...`;
  if (process.platform === 'win32') assert.equal(shortActivity.length, 30);
  const readerHome = path.join(root, 'reader-home');
  const readerUserInfo = 'reader:synthetic-password';
  const readerNote = path.join(readerHome, '.codex', 'notes.txt');
  const readerText = `Checking ${readerNote} | ${readerUserInfo}`;
  const route = { mode: 'proxy', codexHome: home, proxyUrl: IDN_PROXY };
  const turnPath = path.join(directory, 'turn.json');
  const statePath = path.join(directory, 'state.json');
  const turn = { requestId, route };
  await writeFile(turnPath, JSON.stringify(turn));
  const rawText = `Read ${home} via ${IDN_PROXY} | ${IDN_USER_INFO}`;
  const safeText = `Read primary-account via http://${IDN_ENDPOINT} | [redacted]`;
  const state = createCodexTurnState({ requestId, route, message: rawText });
  applyCodexLine(state, JSON.stringify({ type: 'item.completed', item: { type: 'command_execution',
    command: `type ${home}`, aggregated_output: rawText,
  } }));
  assert.equal(state.messages[1].text, safeText);
  state.messages.push({ role: 'assistant', text: rawText },
    { role: 'assistant', text: shortActivity },
    { role: 'assistant', text: shortActivity, textTruncated: true });
  Object.assign(state, { state: 'ended', phase: 'exited', lastStep: shortActivity, lastActivity: shortActivity,
    rawTail: [rawText], codexAccount: { home }, codexProxyRoute: route });
  await writeJsonFile(directory, 'state.json', state);
  const snapshot = JSON.parse(await readFile(statePath, 'utf8'));
  const expectedTexts = [safeText, safeText, safeText, shortActivity, 'Checking primary-account...'];
  assert.deepEqual(snapshot.messages.map(message => message.text), expectedTexts);
  assert.equal(snapshot.lastStep, shortActivity);
  assert.equal(snapshot.lastActivity, shortActivity);
  assert.equal(snapshot.route.codexHome, 'primary-account');
  assert.equal(snapshot.route.proxyUrl, 'http://' + IDN_ENDPOINT);
  assert.equal(Object.hasOwn(snapshot, 'codexAccount'), false);
  assert.equal(Object.hasOwn(snapshot, 'codexProxyRoute'), false);

  const json = ['{', String.raw`  "first": "\u006fk",`, '  "status": "complete"', '}'].join('\n');
  const longJson = ['{', String.raw`  "memo": "\u006fk\/",`, '  "ordinary": "' + 'x'.repeat(470) + '",',
    '  "status": "complete"', '}'].join('\n');
  const sensitive = /QA_MARK|fixture-(?:cli|closed|header|json)-marker|user:pass/;
  const proxyStart = 'curl --proxy "user:pass';
  const safeProxy = 'curl --proxy [redacted]';
  for (const [name, lines, expected] of [
    ['array', ['Proxy-Authorization: ["Basic QA_MARK"]'], ['Proxy-Authorization: ["[redacted]"]']],
    ['unclosed', [proxyStart, 'fixture-cli-marker'], [safeProxy]],
    ['closed', [proxyStart, 'fixture-closed-marker" normal diagnostic'], [safeProxy, 'normal diagnostic']],
    ['header', ['pRoXy-AuThOrIzAtIoN: "Basic', 'fixture-header-marker"'], ['pRoXy-AuThOrIzAtIoN: [redacted]']],
    ['folded', ['pRoXy-AuThOrIzAtIoN: Basic', ' QA_MARK', '\tQA_MARK', 'next'], ['pRoXy-AuThOrIzAtIoN: [redacted]', 'next']],
    ['quoted-fold', ['Proxy-Authorization: "Basic QA_MARK"', ' QA_MARK', 'next'], ['Proxy-Authorization: [redacted]', 'next']],
    ['authorization', ['Authorization: Basic', ' visible'], ['Authorization: Basic', 'visible']],
    ['json', [proxyStart, 'fixture-json-marker', ...json.split('\n')], [safeProxy, json]],
    ['long-json', ['curl --proxy-user "user:fixture-cli-marker', 'fixture-json-marker', ...longJson.split('\n')],
      ['curl --proxy-user [redacted]', longJson]],
    ['prefixed-json', [proxyStart, 'fixture-json-marker', ...('failed with ' + json).split('\n')], [safeProxy, 'failed with ' + json]],
  ]) {
    const rawDirectory = path.join(root, 'raw-' + name);
    const rawState = createCodexTurnState({ requestId: name });
    for (const line of lines) applyCodexLine(rawState, line);
    Object.assign(rawState, codexTurnOutcome({ state: rawState, exitCode: 1 }), { phase: 'exited' });
    await writeJsonFile(rawDirectory, 'turn.json', { requestId: name });
    await writeJsonFile(rawDirectory, 'state.json', rawState);
    const rawSnapshot = JSON.parse(await readFile(path.join(rawDirectory, 'state.json'), 'utf8'));
    for (const view of [rawState, rawSnapshot]) {
      assert.doesNotMatch(JSON.stringify(view), sensitive, name);
      assert.deepEqual(view.rawTail, expected, name);
    }
    for (const view of [rawState, rawSnapshot, await readCodexTurn(rawDirectory)]) {
      assert.doesNotMatch(view.error.message, sensitive, name);
      assert.ok(view.error.message.includes(expected.join(' | ')), name);
    }
  }
  const foldedDirectory = path.join(root, 'folded-failure');
  const foldedState = createCodexTurnState({ requestId: 'folded-failure' });
  const folded = 'pRoXy-AuThOrIzAtIoN: Basic\r\n QA_MARK\r\n\tQA_MARK\r\nnext\r\nAuthorization: Basic\r\n ordinary';
  const foldedSafe = 'pRoXy-AuThOrIzAtIoN: [redacted]\r\nnext\r\nAuthorization: Basic\r\n ordinary';
  applyCodexLine(foldedState, JSON.stringify({ type: 'turn.failed', error: { message: folded } }));
  Object.assign(foldedState, codexTurnOutcome({ state: foldedState, exitCode: 1 }), { phase: 'exited' });
  await writeJsonFile(foldedDirectory, 'turn.json', { requestId: foldedState.requestId });
  await writeJsonFile(foldedDirectory, 'state.json', foldedState);
  const foldedSnapshot = JSON.parse(await readFile(path.join(foldedDirectory, 'state.json'), 'utf8'));
  for (const view of [foldedState, foldedSnapshot, await readCodexTurn(foldedDirectory)]) {
    assert.equal(view.error.message, foldedSafe);
    assert.doesNotMatch(JSON.stringify(view), sensitive);
  }
  assert.deepEqual(JSON.parse(await readFile(turnPath, 'utf8')), turn);

  // Model previously published prose with a token that only the reader's environment would redact.
  const readerMessage = { role: 'assistant', text: readerText };
  snapshot.messages.push(readerMessage);
  await writeFile(statePath, JSON.stringify(snapshot));
  expectedTexts.push(readerText);
  const backend = createCodexCliBackend({ task: { taskId: 'task' } }, {
    requestDirectory: () => root,
    readNativeState: () => ({ requests: { [requestId]: { taskId: 'task', status: 'accepted' } } }),
  });
  const checkReadback = async (texts = expectedTexts) => {
    assert.deepEqual((await backend.history()).messages.map(message => message.text), texts);
    const read = await readCodexTurn(directory);
    assert.deepEqual(read.messages.map(message => message.text), texts);
    assert.equal(read.lastStep, shortActivity);
    assert.equal(read.lastActivity, shortActivity);
  };
  const saved = Object.fromEntries(['CODEX_HOME', 'HOME', 'USERPROFILE', 'HTTPS_PROXY'].map(key => [key, process.env[key]]));
  process.env.CODEX_HOME = readerHome;
  process.env.HTTPS_PROXY = `http://${readerUserInfo}@proxy.example`;
  try {
    await checkReadback();
    delete process.env.CODEX_HOME;
    process.env.HOME = process.env.USERPROFILE = readerHome;
    assert.equal(homedir(), readerHome);
    await checkReadback();
  }
  finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }

  await writeFile(statePath, JSON.stringify({ ...state, messages: [...state.messages, readerMessage] }));
  await checkReadback([...expectedTexts.slice(0, -1), 'Legacy diagnostic omitted.']);
});

test('Codex sanitizes complete messages and labeled proxy values before clipping', () => {
  const labels = [
    ["curl --proxy-user 'sample user': pass word", 'curl --proxy-user [redacted]'],
    ['curl --proxy-pass="pass word" --silent', 'curl --proxy-pass=[redacted] --silent'],
    ['curl -U "sample user": 123 pass', 'curl -U [redacted]'],
    ['curl -Utest: pass word', 'curl -U[redacted]'],
    ['Proxy-Authorization: Basic sample-token', 'Proxy-Authorization: [redacted]'],
    ['curl --proxy "sample:secret\ncontinued"', 'curl --proxy [redacted]'],
    ["curl --proxy-user='sample:secret\r\ncontinued' --silent", 'curl --proxy-user=[redacted] --silent'],
    ['curl --proxy http://proxy.example', 'curl --proxy http://proxy.example'],
    ['Proxy credentials: "sample user": pass word', 'Proxy credentials: [redacted]'],
    ['[--proxy-user "sample user":fixture secret]', '[--proxy-user [redacted]]'],
    ['[--proxy-pass="fixture secret"]', '[--proxy-pass=[redacted]]'],
    ['[-U"sample user":fixture secret]', '[-U[redacted]]'],
    ['[-U"fixture user":fixture-pass] [12:30] Build finished.', '[-U[redacted]] [12:30] Build finished.'],
    ['[-U"example user":] [12:30] Build finished.', '[-U[redacted]] [12:30] Build finished.'],
    ["(-U'example user':  ); next", '(-U[redacted]  ); next'],
    ["(-U'fixture user':fixture,pass); next", '(-U[redacted]); next'],
    ['[-U"fixture user":fixture pass] [12:30] Build finished.', '[-U[redacted]'],
    ['[--proxy-pass="fixture secret"] [12:30] Build finished.', '[--proxy-pass=[redacted]] [12:30] Build finished.'],
    ["(-U'sample user':\"fixture secret\"), next", '(-U[redacted]), next'],
    ['Proxy-Authorization: "fixture token"; next', 'Proxy-Authorization: [redacted]; next'],
    ["Proxy credentials: 'sample user':\"fixture secret\". Next", 'Proxy credentials: [redacted]. Next'],
    ['代理凭据："fixture secret"。下一步', '代理凭据：[redacted]。下一步'],
    ['--proxy-pass=[redacted]suffix', '--proxy-pass=[redacted]'],
    ['Proxy credentials: [redacted]: fixture secret', 'Proxy credentials: [redacted]'],
    ['Proxy credentials [redacted] [12:30] Build finished.', 'Proxy credentials [redacted] [12:30] Build finished.'],
    ['Proxy credentials [redacted]: fixture secret', 'Proxy credentials [redacted]'],
    ['word--proxy-user ordinary-text [--proxy-users ordinary-text] [12:30] Build finished.',
      'word--proxy-user ordinary-text [--proxy-users ordinary-text] [12:30] Build finished.'],
  ];
  const padding = 'x'.repeat(MAX_MESSAGE_TEXT - 22) + ' ';
  const input = labels.map(([raw]) => raw).join('\n') + '\n[12:30] Build finished.';
  const sanitized = labels.map(([, safe]) => safe).join('\n') + '\n[12:30] Build finished.';
  const rawText = padding + 'http://sample:credential@proxy.example\n' + input;
  const state = createCodexTurnState({ message: rawText });
  for (const text of [rawText, input]) {
    applyCodexLine(state, JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text } }));
  }
  assert.deepEqual(state.messages.map(({ text, textTruncated }) => [text, textTruncated]), [
    [padding + 'http://proxy.example\n', true],
    [padding + 'http://proxy.example\n', true],
    [sanitized, undefined],
  ]);
  assert.equal(createCodexTurnState({ message: sanitized }).messages[0].text, sanitized);
  applyCodexLine(state, JSON.stringify({ type: 'item.completed', item: {
    type: 'command_execution', command: labels[0][0], aggregated_output: labels[4][0],
  } }));
  assert.equal(state.toolCalls[0].name, 'shell:' + labels[0][1]);
  assert.equal(state.messages.at(-1).text, labels[4][1]);
  const headers = String.raw`{"pRoXy-Authorizati\u006fn":"Basic sample-token","Authorization":"Bearer ordinary","status":"\u006fk\/"}`;
  const safeHeaders = headers.replace('Basic sample-token', '[redacted]');
  const report = `curl headers:\n${headers}\n[12:30] Build finished.`;
  assert.equal(createCodexTurnState({ message: report }).messages[0].text, report.replace(headers, safeHeaders));
  const multipleHeaders = headers.replace('"Basic sample-token"', '[ "Basic sample-token", "Basic second-token" ]')
    .replace('"Bearer ordinary"', '["Bearer ordinary", "Bearer \\u006fk"]');
  const identity = value => value;
  const diagnostics = { redactHomes: identity, redactProxies: identity };
  for (const input of [multipleHeaders, `failed: ${headers}`, `failed: ${multipleHeaders}`]) {
    const expected = input.replace('Basic sample-token', '[redacted]').replace('Basic second-token', '[redacted]');
    assert.equal(codexStateDiagnostic(input, {}, diagnostics), expected);
  }
  const marked = String.raw`{"pRoXy-Authorizati\u006fn":"Basic marker","Authorization":"Bearer ordinary","status":"\u006fk\/"}`;
  const embedded = JSON.stringify({ diagnostic: marked });
  const command = String.raw`{"command":"curl --proxy-pass \"first-marker\" ; echo \u006fk\/ ; curl --proxy-pass \"second-marker\"","status":"\u006fk"}`;
  const urls = String.raw`{"command":"https:\/\/sample:fixture@proxy.example \u006fk\/ https:\/\/sample:fixture@proxy.example"}`;
  for (const [input, expected] of [
    ...['headers ', 'headers=', 'failed with\n'].map(prefix => [prefix + marked, prefix + marked.replace('Basic marker', '[redacted]')]),
    [`failed with ${marked.replaceAll(',', ',\n  ')}`, `failed with ${marked.replaceAll(',', ',\n  ').replace('Basic marker', '[redacted]')}`],
    ['{"Proxy-Authorization":"Basic marker","more":"cut', '{"Proxy-Authorization":"[redacted]","more":"cut'],
    ['"Proxy-Authorization": "Basic marker"', '"Proxy-Authorization": "[redacted]"'],
    ['{"Proxy-Authorization":{"raw":"Basic marker"}}', '{"Proxy-Authorization":{"raw":"[redacted]"}}'],
    ['{"Proxy-Authorization":["Basic marker",null]}', '{"Proxy-Authorization":["[redacted]",null]}'],
    [embedded, embedded.replace('Basic marker', '[redacted]')],
    [JSON.stringify(marked), JSON.stringify(marked).replace('Basic marker', '[redacted]')],
    [command, command.replace(String.raw`\"first-marker\"`, '[redacted]').replace(String.raw`\"second-marker\"`, '[redacted]')],
    [urls, urls.replaceAll('sample:fixture@', '')],
    [`curl --proxy "user:pass\ncontinuation\n${marked}`, `curl --proxy [redacted]\n${marked.replace('Basic marker', '[redacted]')}`],
  ]) assert.equal(codexStateDiagnostic(input, {}, diagnostics), expected);
  assert.equal(createCodexTurnState({ message: 'curl --proxy "sample:secret\ncontinued' }).messages[0].text,
    'curl --proxy [redacted]');
});

const PROXY_DIAGNOSTIC_MARKERS = /QA_MARK|qa:OPEN|\bpart[12]\b|synthetic-(?:fold-[abc]|header)/;
const PROXY_JSON_LINES = ['{', String.raw`  "code": "\u006b\/"`, '}'];

async function readProxyDiagnostic(t, lines, eol, expected, { finalNewline = true } = {}) {
  const directory = await mkdtemp(path.join(tmpdir(), 'fa-codex-proxy-stdout-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const state = createCodexTurnState({ requestId: 'proxy-stdout' });
  const stdout = path.join(directory, 'stdout.jsonl');
  const seen = [];
  const expectedLines = [];
  const exitGrace = createWorkerExitGrace();
  const drain = createWorkerStdoutReader(stdout, {
    state, exitGrace, applyLine: applyCodexLine,
    isTerminalResult: (kind, candidate) => kind === 'result' && candidate.turnCompleted && !candidate.turnFailed,
    onLine: line => seen.push(line),
  });
  await writeFile(stdout, '');
  try {
    for (const [index, entry] of lines.entries()) {
      const chunks = Array.isArray(entry) ? entry : [entry];
      for (const chunk of chunks) {
        await appendFile(stdout, chunk);
        assert.equal(await drain({ force: true }), 0);
        assert.doesNotMatch(JSON.stringify(state), PROXY_DIAGNOSTIC_MARKERS);
      }
      const line = chunks.join('');
      const terminated = finalNewline || index < lines.length - 1;
      if (line.trim()) expectedLines.push(line + (terminated && eol === '\r\n' ? '\r' : ''));
      if (terminated) {
        await appendFile(stdout, eol);
        assert.equal(await drain({ force: true }), Number(Boolean(line.trim())));
      }
      assert.doesNotMatch(JSON.stringify(state), PROXY_DIAGNOSTIC_MARKERS);
      assert.equal(exitGrace.completed, undefined);
    }
    await drain({ final: true });
  } finally {
    await drain.close();
  }
  assert.deepEqual(seen, expectedLines);
  Object.assign(state, codexTurnOutcome({ state, exitCode: 1 }), { phase: 'exited' });
  await writeJsonFile(directory, 'turn.json', { requestId: state.requestId });
  await writeJsonFile(directory, 'state.json', state);
  const snapshot = JSON.parse(await readFile(path.join(directory, 'state.json'), 'utf8'));
  const read = await readCodexTurn(directory);
  for (const view of [state, snapshot]) {
    assert.deepEqual(view.rawTail, expected);
    assert.doesNotMatch(JSON.stringify(view), PROXY_DIAGNOSTIC_MARKERS);
  }
  for (const view of [state, snapshot, read]) {
    assert.equal(view.error.message, 'Codex CLI exited with code 1. Output: ' + expected.slice(-2).join(' | '));
  }
  return directory;
}

async function assertProxyDiagnosticPaths(t, lines, eol, expectedRaw, expectedMessage, { expectedLegacy = expectedMessage } = {}) {
  const message = lines.join(eol);
  const direct = createCodexTurnState();
  for (const line of message.split('\n')) {
    applyCodexLine(direct, line);
    assert.doesNotMatch(JSON.stringify(direct), PROXY_DIAGNOSTIC_MARKERS);
  }
  assert.deepEqual(direct.rawTail, expectedRaw);
  assert.equal(direct.turnCompleted, false);
  assert.equal(codexStateDiagnostic(message, direct), expectedMessage);

  const failed = createCodexTurnState();
  applyCodexLine(failed, JSON.stringify({ type: 'turn.failed', error: { message } }));
  const outcome = codexTurnOutcome({ state: failed });
  assert.equal(outcome.error.message, expectedMessage);
  const probed = await probeCodexCli({
    cli: 'codex.exe', env: {}, resolveRoute: async () => DIRECT_ROUTE,
    exec: async () => { throw Object.assign(new Error('version failed'), { code: 1, stderr: message }); },
  });
  assert.equal(probed.error, 'codex --version failed (code 1): ' + expectedMessage);

  const directory = await readProxyDiagnostic(t, lines, eol, expectedRaw, { finalNewline: false });
  await writeJsonFile(directory, 'state.json', { ...failed, ...outcome, requestId: 'proxy-stdout', phase: 'exited' });
  assert.deepEqual((await readCodexTurn(directory)).error, outcome.error);

  await writeFile(path.join(directory, 'state.json'), JSON.stringify({
    requestId: 'proxy-stdout', state: 'failed', phase: 'exited', error: { code: 'fixture', message },
  }));
  assert.equal((await readCodexTurn(directory)).error.message, expectedLegacy);
}

test('Codex stdout reader separates proxy header folds from blank lines and JSON', async t => {
  const json = ['  {', String.raw`    "memo": "\u006fk\/",`, '    "status": "complete"', '  }'];
  for (const eol of ['\n', '\r\n']) {
    const header = 'Proxy-Authorization: ';
    const expected = header + '[redacted]';
    await readProxyDiagnostic(t, [header + 'Basic', ' synthetic-fold-a', '\tsynthetic-fold-b', 'end'], eol,
      [expected, 'end']);
    await readProxyDiagnostic(t, [header + 'Basic', [' {"type":"turn.completed"}', ' QA_MARK'], 'end'], eol,
      [expected, 'end']);
    await readProxyDiagnostic(t, [header + '"Basic', 'synthetic-header"', ' \tsynthetic-fold-a', 'end'], eol,
      [expected, 'end']);
    await readProxyDiagnostic(t, [header + '"Basic', ' synthetic-header" synthetic-fold-b', '\tsynthetic-fold-a', 'end'],
      eol, [expected, 'end']);
    await readProxyDiagnostic(t, [header + 'Basic synthetic-header', '', ...json, 'end'], eol,
      [expected, json.join(eol), 'end']);
    const state = createCodexTurnState();
    const lines = [header + '"Basic', 'synthetic-header"', ' \tsynthetic-fold-a', 'end'];
    assert.equal(codexStateDiagnostic(lines.join(eol), state), [expected, 'end'].join(eol));
    const foldedClose = [header + '"Basic', ' synthetic-header" synthetic-fold-b', '\tsynthetic-fold-a', 'end'];
    assert.equal(codexStateDiagnostic(foldedClose.join(eol), state), [expected, 'end'].join(eol));
    assert.equal(codexStateDiagnostic([header + 'Basic synthetic-header', '', ...json, 'end'].join(eol), state),
      [expected, '', ...json, 'end'].join(eol));
  }
});

test('Codex redacts quoted Basic proxy authorization across physical lines', async t => {
  const expected = ['Proxy-Authorization: [redacted]', 'end'];
  for (const eol of ['\n', '\r\n']) {
    for (const quote of ['"', "'"]) {
      for (const fold of [' ', '\t']) {
        const lines = ['Proxy-Authorization: Basic ' + quote + 'part1', 'part2' + quote, fold + 'synthetic-fold-c', 'end'];
        const input = lines.join(eol);
        const direct = createCodexTurnState();
        for (const line of input.split('\n')) {
          applyCodexLine(direct, line);
          assert.doesNotMatch(JSON.stringify(direct), PROXY_DIAGNOSTIC_MARKERS);
        }
        assert.deepEqual(direct.rawTail, expected);
        assert.equal(codexStateDiagnostic(input, direct), expected.join(eol));
        await readProxyDiagnostic(t, lines, eol, expected, { finalNewline: false });
      }
    }
  }
  assert.equal(codexStateDiagnostic('Proxy-Authorization: Basic "part1" part2', createCodexTurnState()), expected[0]);
});

test('worker stdout reader calls the optional third-argument hook on physical blank lines', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'fa-worker-stdout-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const stdout = path.join(directory, 'stdout.jsonl');
  await writeFile(stdout, 'first\r\n\r\n \t\r\nsecond\n\nlast');
  const events = [];
  const drain = createWorkerStdoutReader(stdout, {
    state: {}, exitGrace: createWorkerExitGrace(),
    applyLine: (_state, line) => { events.push(['apply', line]); return { kind: 'raw' }; },
    isTerminalResult: () => false,
    onLine: (line, kind) => events.push(['onLine', line, kind]),
  }, {
    onBlankLine: (...args) => events.push(['blank', ...args]),
  });
  try {
    assert.equal(await drain({ final: true }), 3);
  } finally {
    await drain.close();
  }
  assert.deepEqual(events, [
    ['apply', 'first\r'], ['onLine', 'first\r', 'raw'], ['blank'],
    ['apply', 'second'], ['onLine', 'second', 'raw'], ['blank'],
    ['apply', 'last'], ['onLine', 'last', 'raw'],
  ]);
});

test('Codex finds the real closing proxy quote around JSON-looking credential fragments', async t => {
  const suffix = String.raw`failed with {"code":"\u006b\/"}`;
  for (const eol of ['\n', '\r\n']) {
    for (const [open, closing, after, head] of [
      ["curl --proxy-pass 'qa:OPEN", 'part ["QA_MARK"] \' --silent', '--silent', 'curl --proxy-pass [redacted]'],
      ['curl --proxy-user "qa:OPEN', 'QA_MARK [1" ' + suffix, suffix, 'curl --proxy-user [redacted]'],
    ]) {
      await assertProxyDiagnosticPaths(t, [open, closing, 'end'], eol, [head, after, 'end'], head + ' ' + after + eol + 'end');
    }
  }
});

test('Codex tracks proxy header quotes opened in a fold and releases them on a blank line', async t => {
  const safe = 'Proxy-Authorization: [redacted]';
  for (const eol of ['\n', '\r\n']) {
    for (const [lines, message] of [
      [['Proxy-Authorization: Basic', ' "part1', 'part2"', ' QA_MARK', 'end'], [safe, 'end']],
      [['Proxy-Authorization: Basic "part1', '', 'end'], [safe, '', 'end']],
    ]) {
      await assertProxyDiagnosticPaths(t, lines, eol, [safe, 'end'], message.join(eol));
    }
    const independent = ['curl --proxy-user "qa:OPEN', '', 'QA_MARK'];
    await assertProxyDiagnosticPaths(t, independent, eol, ['curl --proxy-user [redacted]'], 'curl --proxy-user [redacted]');
  }
});

test('Codex redacts Basic credentials starting in the first fold of an empty header', async t => {
  const expected = ['Proxy-Authorization:[redacted]', 'end'];
  for (const eol of ['\n', '\r\n']) {
    for (const [indent, quote] of [[' ', '"'], ['\t', "'"]]) {
      const lines = ['Proxy-Authorization:', indent + 'Basic ' + quote + 'part1', 'QA_MARK' + quote, 'end'];
      await assertProxyDiagnosticPaths(t, lines, eol, expected, expected.join(eol));
    }
  }
});

test('Codex preserves proxy authorization state through SP/HTAB-only folds', async t => {
  const spaced = 'Proxy-Authorization: ';
  const bare = 'Proxy-Authorization:';
  const blankFolds = [' ', '\t', ' \t '];
  for (const eol of ['\n', '\r\n']) {
    for (const [header, lines] of [
      [spaced, [spaced + 'Basic', ' \t', ' "part1', 'part2"']],
      [bare, [bare, ' \t', "\tBasic 'part1", "part2'"]],
      [bare, [bare, ...blankFolds, '\tBasic', ...blankFolds, ' "part1', ...blankFolds, 'part2"', ' QA_MARK']],
      [bare, [bare, ...blankFolds, " 'part1", ...blankFolds, "part2'"]],
      [spaced, [spaced + 'Basic', ...blankFolds, ' synthetic-fold-a', ...blankFolds, '\tsynthetic-fold-b']],
      [bare, [bare, ...blankFolds, '\tBasic', ...blankFolds, ' synthetic-fold-a', ' ', ' synthetic-fold-b']],
    ]) {
      const expected = [header + '[redacted]', 'end'];
      await assertProxyDiagnosticPaths(t, [...lines, 'end'], eol, expected, expected.join(eol));
    }
    const independent = ' "ordinary diagnostic';
    const safe = spaced + '[redacted]';
    for (const header of [spaced + 'Basic', spaced + 'Basic "part1']) {
      await assertProxyDiagnosticPaths(t, [header, ...blankFolds, '', independent, 'end'], eol,
        [safe, independent.trimStart(), 'end'], [safe, '', independent, 'end'].join(eol));
    }
  }
});

test('Codex keeps JSON container contents out of event dispatch and preserves their physical whitespace', async t => {
  const json = ['  {', ' \t', String.raw`    "memo":"\u006fk\/"`, '', '  }'];
  const array = ['[', '  {"type":"turn.completed"}', ']'];
  const arrayAfterComma = ['[1,', ...array.slice(1)];
  const object = ['{', '  "data":', '  {"type":"turn.completed"}', '}'];
  for (const eol of ['\n', '\r\n']) {
    const auth = 'Proxy-Authorization: [redacted]';
    await assertProxyDiagnosticPaths(t, ['Proxy-Authorization: Basic synthetic-header', '', ...json, 'end'], eol,
      [auth, json.join(eol), 'end'], [auth, '', ...json, 'end'].join(eol),
      { expectedLegacy: ['Legacy diagnostic omitted.', '', ...json, 'end'].join(eol) });

    const safe = 'curl --proxy-user [redacted]';
    for (const container of [array, arrayAfterComma, object, ['{', ...json.slice(1, -1), '}']]) {
      const lines = ['curl --proxy-user "qa:OPEN', 'connection reset; failed with ' + container[0], ...container.slice(1)];
      await assertProxyDiagnosticPaths(t, lines, eol, [safe, container.join(eol)], [safe, ...container].join(eol));
    }
  }
});

test('Codex dispatches JSONL events after an incompatible diagnostic container prefix', async t => {
  const result = '{"type":"turn.completed"}';
  const item = '{"type":"item.completed","item":{"id":"m1","type":"agent_message","text":"answer ready"}}';
  const started = '{"type":"thread.started","thread_id":"fixture"}';
  const object = 'diagnostic: unexpected token {';
  const leadingZero = 'diagnostic: [01,';
  const directory = await mkdtemp(path.join(tmpdir(), 'fa-codex-diagnostic-jsonl-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const stdout = path.join(directory, 'stdout.jsonl');
  for (const eol of ['\n', '\r\n']) {
    for (const [diagnostic, lines, messages, alreadyStarted = false] of [
      ['diagnostic: [1', ['diagnostic: [1', result], []],
      [object, [object, result], []],
      [object, [started, object, item, result], ['answer ready']],
      [leadingZero, [leadingZero, result], []],
      [leadingZero, [leadingZero, item, result], ['answer ready'], true],
    ]) {
      const input = lines.join(eol);
      const verify = state => {
        assert.equal(state.turnCompleted, true, diagnostic);
        assert.deepEqual(state.rawTail, [diagnostic]);
        assert.deepEqual(state.messages.map(message => message.text), messages);
        assert.deepEqual(codexTurnOutcome({ state, exitCode: 0 }), { state: 'ended' });
      };
      const direct = createCodexTurnState();
      if (alreadyStarted) applyCodexLine(direct, started);
      for (const line of input.split('\n')) applyCodexLine(direct, line);
      verify(direct);

      for (const ending of ['early', 'terminated', 'eof']) {
        const state = createCodexTurnState();
        if (alreadyStarted) applyCodexLine(state, started);
        const exitGrace = createWorkerExitGrace();
        const drain = createWorkerStdoutReader(stdout, {
          state, exitGrace, applyLine: applyCodexLine,
          isTerminalResult: (kind, candidate) => kind === 'result' && candidate.turnCompleted && !candidate.turnFailed,
        });
        try {
          await writeFile(stdout, input + (ending === 'terminated' ? eol : ''));
          assert.equal(await drain({ final: ending === 'eof', force: true }), lines.length);
          verify(state);
          verify(exitGrace.completed);
          if (ending === 'early') await appendFile(stdout, eol);
          assert.equal(await drain({ final: true }), 0);
        } finally {
          await drain.close();
        }
      }
    }
  }
});

test('Codex keeps event-shaped objects in diagnostic arrays after valid JSON numbers', async t => {
  const result = '{"type":"turn.completed"}';
  const directory = await mkdtemp(path.join(tmpdir(), 'fa-codex-diagnostic-numbers-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const stdout = path.join(directory, 'stdout.jsonl');
  for (const eol of ['\n', '\r\n']) {
    for (const number of ['0', '1', '-0.1e+2']) {
      const prefix = 'diagnostic: [' + number + ',';
      const input = [prefix, result, ']'].join(eol);
      const verify = state => {
        assert.equal(state.turnCompleted, false);
        assert.deepEqual(state.rawTail, [input]);
      };
      const direct = createCodexTurnState();
      for (const line of input.split('\n')) applyCodexLine(direct, line);
      verify(direct);

      const state = createCodexTurnState();
      const exitGrace = createWorkerExitGrace();
      const drain = createWorkerStdoutReader(stdout, {
        state, exitGrace, applyLine: applyCodexLine,
        isTerminalResult: (kind, candidate) => kind === 'result' && candidate.turnCompleted && !candidate.turnFailed,
      });
      try {
        await writeFile(stdout, prefix + eol + result);
        assert.equal(await drain({ force: true }), 1);
        await appendFile(stdout, eol + ']');
        assert.equal(await drain({ final: true }), 2);
        assert.equal(exitGrace.completed, undefined);
        verify(state);
      } finally {
        await drain.close();
      }
    }
  }
});

test('worker stdout reader consumes the terminator of an early result without reporting a blank line', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'fa-worker-result-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const stdout = path.join(directory, 'stdout.jsonl');
  const result = '{"type":"turn.completed"}';
  for (const eol of ['\n', '\r\n']) {
    const state = createCodexTurnState();
    const exitGrace = createWorkerExitGrace();
    const events = [];
    const drain = createWorkerStdoutReader(stdout, {
      state, exitGrace, applyLine: applyCodexLine,
      isTerminalResult: (kind, candidate) => kind === 'result' && candidate.turnCompleted && !candidate.turnFailed,
      onLine: (line, kind) => events.push([line, kind]),
    }, { onBlankLine: () => events.push(['blank']) });
    try {
      await writeFile(stdout, result);
      assert.equal(await drain({ force: true }), 1);
      assert.equal(exitGrace.completed?.turnCompleted, true);
      for (const byte of eol) {
        await appendFile(stdout, byte);
        assert.equal(await drain({ force: true }), 0);
      }
      assert.deepEqual(events, [[result, 'result']]);
      await appendFile(stdout, eol);
      assert.equal(await drain({ final: true }), 0);
      assert.deepEqual(events, [[result, 'result'], ['blank']]);
    } finally {
      await drain.close();
    }
  }
});

test('Codex preserves diagnostics after a real closing proxy quote before JSON', async t => {
  const jsonCases = [['{"stage":"ready"}'], PROXY_JSON_LINES];
  for (const quote of ['"', "'"]) {
    for (const json of jsonCases) {
      for (const eol of ['\n', '\r\n']) {
        const suffix = ['failed with ' + json[0], ...json.slice(1)];
        const lines = ['curl --proxy-user ' + quote + 'qa:OPEN', 'QA_MARK' + quote + ' ' + suffix[0], ...suffix.slice(1)];
        const expected = ['curl --proxy-user [redacted]', suffix.join(eol)];
        const direct = createCodexTurnState();
        for (const line of lines) {
          applyCodexLine(direct, line + (eol === '\r\n' ? '\r' : ''));
          assert.doesNotMatch(JSON.stringify(direct), PROXY_DIAGNOSTIC_MARKERS);
        }
        assert.deepEqual(direct.rawTail, expected);
        assert.equal(codexStateDiagnostic(lines.join(eol), direct), expected[0] + ' ' + suffix.join(eol));
        await readProxyDiagnostic(t, lines, eol, expected);
      }
    }
  }
});

test('Codex redacts an unclosed proxy argument before a validated independent JSON container', async t => {
  const arrayLines = ['[', String.raw`  {"code": "\u006b\/"}`, ']'];
  for (const quote of ['"', "'"]) {
    for (const json of [PROXY_JSON_LINES, arrayLines]) {
      const lines = ['curl --proxy-user ' + quote + 'qa:OPEN', 'connection reset; failed with ' + json[0], ...json.slice(1)];
      const message = lines.join('\n');
      const expected = ['curl --proxy-user [redacted]', json.join('\n')];
      const direct = createCodexTurnState();
      for (const line of lines) {
        applyCodexLine(direct, line);
        assert.doesNotMatch(JSON.stringify(direct), PROXY_DIAGNOSTIC_MARKERS);
      }
      assert.deepEqual(direct.rawTail, expected);
      const failed = createCodexTurnState();
      applyCodexLine(failed, JSON.stringify({ type: 'turn.failed', error: { message } }));
      assert.equal(codexTurnOutcome({ state: failed }).error.message, expected.join('\n'));
      const probed = await probeCodexCli({
        cli: 'codex.exe', env: {}, resolveRoute: async () => DIRECT_ROUTE,
        exec: async () => { throw Object.assign(new Error('version failed'), { code: 1, stderr: message }); },
      });
      assert.equal(probed.error, 'codex --version failed (code 1): ' + expected.join('\n'));
      const directory = await readProxyDiagnostic(t, lines, '\n', expected);
      await writeFile(path.join(directory, 'state.json'), JSON.stringify({
        requestId: 'proxy-stdout', state: 'failed', phase: 'exited', error: { code: 'fixture', message },
      }));
      assert.equal((await readCodexTurn(directory)).error.message, expected.join('\n'));
      const escaped = [lines[0], 'QA_MARK\\' + quote + ' still quoted', ...lines.slice(1)];
      await readProxyDiagnostic(t, escaped, '\r\n', [expected[0], json.join('\r\n')]);
    }
    for (const invalid of [['{', '  "code": "QA_MARK",', '}'],
      ['{', String.raw`  "code": "\qQA_MARK"`, '}'], ['{"code":"QA_MARK"}joined']]) {
      const malformed = ['curl --proxy-user ' + quote + 'qa:OPEN', 'connection reset; failed with ' + invalid[0],
        ...invalid.slice(1)];
      const state = createCodexTurnState();
      for (const line of malformed) {
        applyCodexLine(state, line);
        assert.doesNotMatch(JSON.stringify(state), PROXY_DIAGNOSTIC_MARKERS);
      }
      assert.deepEqual(state.rawTail, ['curl --proxy-user [redacted]']);
      assert.equal(codexStateDiagnostic(malformed.join('\n'), state), 'curl --proxy-user [redacted]');
    }
  }
});

test('Codex preserves clock text even when configured proxy userinfo has the same shape', () => {
  const endpoint = '127.0.0.1:8080';
  const clockTexts = ['[12:30] Build finished.', '构建于12:30完成。', '12:30', '09:05:30'];
  for (const userInfo of ['12:30', '%31%32:%33%30', '09:05:30']) {
    const proxyUrl = 'http://' + userInfo + '@' + endpoint;
    const state = createCodexTurnState({ route: { mode: 'proxy', proxyUrl } });
    const decoded = decodeURIComponent(userInfo);
    const full = 'http://' + decoded + '@' + endpoint;
    for (const text of [...clockTexts, '12:30 via ' + full + ' or ' + proxyUrl,
      'Build finished at 12:30; --proxy-user ' + decoded]) {
      applyCodexLine(state, JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text } }));
    }
    assert.deepEqual(state.messages.map(message => message.text), [
      ...clockTexts, '12:30 via http://' + endpoint + ' or http://' + endpoint,
      'Build finished at 12:30; --proxy-user [redacted]',
    ]);
  }
});

test('legacy Codex publication and backend history conceal bare proxy credentials and preserve times', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'fa-codex-legacy-history-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const requestId = 'legacy-history';
  const directory = path.join(root, 'codex-cli', 'turns', requestId);
  await mkdir(directory, { recursive: true });
  const route = { mode: 'proxy', proxyUrl: 'http://proxy.example' };
  await writeFile(path.join(directory, 'turn.json'), JSON.stringify({ requestId, route }));
  const backend = createCodexCliBackend({ task: { taskId: 'task' } }, {
    requestDirectory: () => root,
    readNativeState: () => ({ requests: { [requestId]: { taskId: 'task', status: 'accepted' } } }),
  });
  const statePath = path.join(directory, 'state.json');
  const timeMessages = ['[12:30] Build finished.', '构建于12:30完成。', '12:30', '09:05:30',
    '[--proxy-pass=[redacted]] [12:30] Build finished.', 'Proxy credentials [redacted] [12:30] Build finished.',
    'Retry via http://proxy.example']
    .map(text => ({ role: 'assistant', text }));
  const messages = [...timeMessages,
    { role: 'tool', tool: "shell:curl --proxy-user quote-user:'quote tail phrase'",
      text: "Proxy user: quote-user:'quote tail phrase'" },
    { role: 'tool', tool: 'shell:curl --proxy-user space-user: space tail phrase',
      text: 'Proxy credentials: space-user: space tail phrase' },
    { role: 'tool', tool: 'shell:curl --proxy-user=12:30', text: '代理用户：12:30' },
    { role: 'tool', tool: 'shell:curl -U "sample user": space tail phrase',
      text: 'Proxy-Authorization: Basic sample-token' },
    { role: 'tool', tool: "shell:curl --proxy-pass 'space tail phrase'",
      text: 'Proxy credentials: "sample user": space tail phrase' },
    { role: 'assistant', text: '[12:30] Failed for unknown:synthetic-secret.' },
    { role: 'assistant', text: "Unlabeled quote-user:'quote tail phrase'" },
    { role: 'tool', tool: 'shell:Proxy connection refused for "sample account": sample pass',
      text: '[12:30] Proxy connection refused for "sample account": sample pass' },
    { role: 'tool', tool: 'shell:curl [--proxy-user "sample user":fixture secret]',
      text: '[--proxy-user "sample user":fixture secret]' },
    { role: 'assistant', text: '23:60' },
  ];
  const omitted = 'Legacy diagnostic omitted.';
  const expected = [...timeMessages,
    { role: 'tool', tool: 'shell:curl --proxy-user [redacted]', text: 'Proxy user: [redacted]' },
    { role: 'tool', tool: 'shell:' + omitted, text: omitted },
    { role: 'tool', tool: 'shell:' + omitted, text: omitted },
    { role: 'tool', tool: 'shell:' + omitted, text: omitted },
    { role: 'tool', tool: 'shell:curl --proxy-pass [redacted]', text: omitted },
    { role: 'assistant', text: omitted },
    { role: 'assistant', text: omitted },
    { role: 'tool', tool: 'shell:' + omitted, text: omitted },
    { role: 'tool', tool: 'shell:' + omitted, text: omitted },
    { role: 'assistant', text: omitted },
  ];
  const clipped = { role: 'assistant', text: 'Retry via http://sample: space tail', textTruncated: true };
  messages.push(clipped);
  expected.push({ ...clipped, text: 'Retry via http://[redacted]' });
  const clipCases = [
    ['http://:partial-password', 'http://[redacted]'],
    ['http://partial-account', 'http://[redacted]'],
    ["http://'sample acc", 'http://[redacted]'],
    ['http://"sample acc', 'http://[redacted]'],
    ['http://:sample,pass', 'http://[redacted]'],
    ['http://user:a,b;c', 'http://[redacted]'],
    ["http://sample:'partial pass,word", 'http://[redacted]'],
    ['http://sample:"partial pass;word', 'http://[redacted]'],
    ["http://'sample user':partial,pass'", 'http://[redacted]'],
    ['http://"sample user":partial;pass"', 'http://[redacted]'],
    ['socks5h://partial user,name;tail', 'socks5h://[redacted]'],
    ['http://proxy.example/path https://sample:tail,word', 'http://proxy.example/path https://[redacted]'],
    ...[['/', 'path'], ['\\', 'path'], ['?', 'query'], ['#', 'fragment']].map(([delimiter, segment]) => {
      const tail = `http://proxy.example${delimiter}${segment}`;
      return [tail, tail];
    }),
    ...['/', '\\', '?', '#'].map(delimiter => [
      `http://"my user":"my pass"@host:8080${delimiter}long-path`,
      `http://host:8080${delimiter}long-path`,
    ]),
    ...['\r', '\n', '\r\n', '\u2028', '\u2029'].map(lineBreak => {
      const text = `http://gateway.invalid${lineBreak}[12:30] Build finished in 17s.`;
      return [text, text];
    }),
  ].map(([raw, safe]) => {
    const padding = 'x'.repeat(MAX_MESSAGE_TEXT - raw.length - 1) + ' ';
    const message = { role: 'assistant', text: padding + raw, textTruncated: true };
    assert.equal(message.text.length, MAX_MESSAGE_TEXT);
    return [message, { ...message, text: padding + safe }];
  });
  for (const [raw, safe] of clipCases) {
    messages.push(raw);
    expected.push(safe);
  }
  const readHistory = async (maxMessages = messages.length) => (await backend.history({ maxMessages })).messages;
  const state = { requestId, route, state: 'ended', phase: 'exited', messages, lastStep: 'Retry via logged:only' };
  for (const withStderr of [false, true]) {
    await t.test(withStderr ? 'attributable stderr' : 'no stderr', async () => {
      if (withStderr) await writeFile(path.join(directory, 'stderr.log'), 'Using http://logged:only@proxy.example');
      await writeFile(statePath, JSON.stringify(state));
      const read = await readCodexTurn(directory);
      assert.deepEqual(read.messages, expected);
      assert.equal(read.lastStep, withStderr ? 'Retry via [redacted]' : omitted);
      assert.deepEqual(await readHistory(), expected);
      await writeJsonFile(directory, 'state.json', state);
      const published = JSON.parse(await readFile(statePath, 'utf8'));
      assert.deepEqual(published.messages, expected);
      assert.equal(published.lastStep, withStderr ? 'Retry via [redacted]' : omitted);
      assert.deepEqual(await readHistory(), expected);
    });
  }

  const suffix = '] [12:30] Build finished in 17s.';
  const closedLabels = ['"', "'"].flatMap(quote =>
    ['', ':', ':fixture-pass', `:${quote}fixture password${quote}`].map(password => [
      `[--proxy-user ${quote}sample account${quote}${password}${suffix}`,
      `[--proxy-user [redacted]${suffix}`,
    ]));
  closedLabels.push(
    ['(Proxy credentials: sample-account:)', '(Proxy credentials: [redacted])'],
    ['{Proxy credentials: sample-account:fixture-pass}', '{Proxy credentials: [redacted]}'],
    ['<Proxy credentials: sample-account:"fixture password">', '<Proxy credentials: [redacted]>'],
  );
  const legacyMessages = [...timeMessages, { role: 'assistant', text: 'logged:only is the build label.' },
    ...clipCases.map(([raw]) => raw), ...closedLabels.map(([text]) => ({ role: 'assistant', text }))];
  const upgradedMessages = [...timeMessages, { role: 'assistant', text: '[redacted] is the build label.' },
    ...clipCases.map(([, safe]) => safe), ...closedLabels.map(([, text]) => ({ role: 'assistant', text }))];
  for (const diagnosticsRedacted of [2, 4]) {
    const healthy = { ...state, diagnosticsRedacted, lastStep: 'Retry', messages: legacyMessages };
    await writeFile(statePath, JSON.stringify(healthy));
    assert.deepEqual((await readCodexTurn(directory)).messages, upgradedMessages);
    assert.deepEqual(await readHistory(upgradedMessages.length), upgradedMessages);
    await writeJsonFile(directory, 'state.json', healthy);
    const upgraded = JSON.parse(await readFile(statePath, 'utf8'));
    assert.deepEqual(upgraded.messages, upgradedMessages);
    assert.equal(upgraded.diagnosticsRedacted, 5);
    await writeJsonFile(directory, 'state.json', upgraded);
    assert.deepEqual(JSON.parse(await readFile(statePath, 'utf8')).messages, upgradedMessages);
    assert.deepEqual(await readHistory(upgradedMessages.length), upgraded.messages);
  }
});

test('legacy Codex snapshots preserve JSON structure and unaffected physical lines', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'fa-codex-legacy-boundaries-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const requestId = 'legacy-boundaries';
  const directory = path.join(root, 'codex-cli', 'turns', requestId);
  await mkdir(directory, { recursive: true });
  const route = { mode: 'inherit' };
  await writeFile(path.join(directory, 'turn.json'), JSON.stringify({ requestId, route }));
  const backend = createCodexCliBackend({ task: { taskId: 'task' } }, {
    requestDirectory: () => root,
    readNativeState: () => ({ requests: { [requestId]: { taskId: 'task', status: 'accepted' } } }),
  });

  const omitted = 'Legacy diagnostic omitted.';
  const cleanJson = '{"p":"http://gateway.invalid","status":"ok"}';
  const proxyJson = cleanJson.replace('http://', 'http://fixture-user:fixture-token@');
  const nestedJson = '{\n  "p": ["http://fixture-user:fixture-token@gateway.invalid"],\n  "status": "\\u006fk"\n}';
  const headerJson = [
    '{', '  "headers": {',
    String.raw`    "pRoXy-Authorizati\u006fn" : "Basic fixture-token",`,
    String.raw`    "Proxy-Authorization": [`,
    String.raw`      "Basic second-token", "Basic third-token"`,
    '    ],',
    String.raw`    "Authorization": "Bearer ordinary", "memo": "\u006fk\/"`,
    '  },',
    String.raw`  "command": "curl --proxy \"user:pass\ncontinued\" --silent",`,
    String.raw`  "status": "\u006fk", "extra": [true, null, "\u0061"]`,
    '}',
  ].join('\r\n');
  const safeHeaderJson = headerJson.replace('Basic fixture-token', '[redacted]')
    .replace('Basic second-token', '[redacted]').replace('Basic third-token', '[redacted]')
    .replace(String.raw`\"user:pass\ncontinued\"`, '[redacted]');
  const cases = [
    [cleanJson, cleanJson],
    [proxyJson, cleanJson],
    [nestedJson, nestedJson.replace('fixture-user:fixture-token@', '')],
    [headerJson, safeHeaderJson],
    [`failed: ${headerJson}`, `failed: ${safeHeaderJson}`],
    [`Proxy request failed\n${headerJson}\n[12:30] Build finished.`,
      `Proxy request failed\n${safeHeaderJson}\n[12:30] Build finished.`],
    ['curl --proxy "user:pass\ncontinued', 'curl --proxy [redacted]'],
    [proxyJson + '\n[12:30] Build finished.', cleanJson + '\n[12:30] Build finished.'],
    ['{"command":"--proxy-pass \\"fixture password\\"","status":"ok"}',
      '{"command":"--proxy-pass [redacted]","status":"ok"}'],
    ['{"status":"unknown:synthetic-secret","detail":"ok"}', `{"status":"${omitted}","detail":"ok"}`],
    ['{"status":"unknown\\u003asynthetic-secret"}', `{"status":"${omitted}"}`],
    [cleanJson.slice(0, -1), omitted],
    ...['\n', '\r', '\r\n', '\u2028', '\u2029'].flatMap(separator => {
      const tail = separator + '[12:30] Build finished.';
      return [
        ['--proxy-user "demo":token' + tail, omitted + tail],
        ['--proxy-user "unclosed:token' + tail, '--proxy-user [redacted]'],
        ['unknown:synthetic-secret' + tail, omitted + tail],
        ['[--proxy-user "demo":token]' + tail, '[--proxy-user [redacted]]' + tail],
      ];
    }),
  ];
  const messages = cases.map(([text]) => ({ role: 'assistant', text }));
  const expected = cases.map(([, text]) => ({ role: 'assistant', text }));
  const statePath = path.join(directory, 'state.json');
  const assertReadback = async () => {
    const read = await readCodexTurn(directory);
    assert.deepEqual(read.messages, expected);
    assert.equal(read.lastActivity, cleanJson);
    assert.deepEqual((await backend.history({ maxMessages: messages.length })).messages, expected);
  };
  for (const version of [undefined, 2, 4]) {
    await t.test(version === undefined ? 'unversioned' : `v${version}`, async () => {
      const state = { requestId, route, state: 'ended', phase: 'exited', messages, lastActivity: proxyJson,
        ...(version === undefined ? {} : { diagnosticsRedacted: version }) };
      await writeFile(statePath, JSON.stringify(state));
      await assertReadback();
      await writeJsonFile(directory, 'state.json', state);
      const upgraded = JSON.parse(await readFile(statePath, 'utf8'));
      assert.equal(upgraded.diagnosticsRedacted, 5);
      assert.deepEqual(upgraded.messages, expected);
      assert.equal(upgraded.lastActivity, cleanJson);
      await assertReadback();
      await writeJsonFile(directory, 'state.json', upgraded);
      assert.deepEqual(JSON.parse(await readFile(statePath, 'utf8')), upgraded);
    });
  }
});

test('v2 Codex shell previews redact clipped authorities in activity, history, and upgraded snapshots', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'fa-codex-v2-shell-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const requestId = 'legacy-shell';
  const directory = path.join(root, 'codex-cli', 'turns', requestId);
  await mkdir(directory, { recursive: true });
  const route = { mode: 'proxy', proxyUrl: 'http://proxy.example' };
  await writeFile(path.join(directory, 'turn.json'), JSON.stringify({ requestId, route }));
  const backend = createCodexCliBackend({ task: { taskId: 'task' } }, {
    requestDirectory: () => root,
    readNativeState: () => ({ requests: { [requestId]: { taskId: 'task', status: 'accepted' } } }),
  });
  const statePath = path.join(directory, 'state.json');
  const normalCommand = 'curl http://proxy.example:8080';
  const clock = '[12:30] Build finished in 3s.';
  for (const userInfo of ['"' + 'fixture marker '.repeat(8) + '":password', 'fixture:' + 'marker,with;punctuation'.repeat(4)]) {
    const command = `curl http://${userInfo}@proxy.example:8080/health`;
    const activity = ('shell: ' + command).slice(0, 47) + '...';
    const tool = 'shell:' + command.slice(0, 80);
    const messages = [
      { role: 'tool', tool, text: clock },
      { role: 'tool', tool: 'shell:' + normalCommand, text: clock },
      { role: 'assistant', text: 'Retry via http://proxy.example:8080' },
    ];
    const state = { requestId, route, state: 'ended', phase: 'exited', diagnosticsRedacted: 2,
      lastStep: 'shell: ' + normalCommand, lastActivity: activity, messages,
      toolCalls: [{ name: tool, state: 'completed' }], usage: { durationSec: 3 } };
    const safeTool = 'shell:curl http://[redacted]';
    const safeMessages = [{ ...messages[0], tool: safeTool }, ...messages.slice(1)];
    await writeFile(statePath, JSON.stringify(state));
    const native = await readCodexTurn(directory);
    assert.equal(native.lastActivity, 'shell: curl http://[redacted]...');
    assert.equal(native.lastStep, state.lastStep);
    assert.equal(native.usage.durationSec, 3);
    assert.deepEqual((await backend.history()).messages, safeMessages);
    await writeJsonFile(directory, 'state.json', state);
    const upgraded = JSON.parse(await readFile(statePath, 'utf8'));
    assert.equal(upgraded.diagnosticsRedacted, 5);
    assert.equal(upgraded.lastActivity, native.lastActivity);
    assert.deepEqual(upgraded.toolCalls, [{ name: safeTool, state: 'completed' }]);
    assert.deepEqual((await backend.history()).messages, safeMessages);
    await writeJsonFile(directory, 'state.json', upgraded);
    assert.deepEqual(JSON.parse(await readFile(statePath, 'utf8')), upgraded);
  }

  const userInfo = '"my user":"p w"@';
  const command = `curl http://${userInfo}host:8080/${'long-path/'.repeat(12)}`;
  const lastStep = ('shell: ' + command).slice(0, 47) + '...';
  const safeStep = 'shell: curl http://host:8080/lo...';
  assert.equal(lastStep.length, MAX_LAST_STEP_CHARS);
  const tool = 'shell:' + command.slice(0, 80);
  const safeTool = tool.replace(userInfo, '');
  const state = {
    requestId, route, state: 'ended', phase: 'exited', diagnosticsRedacted: 2,
    lastStep, lastActivity: lastStep, messages: [{ role: 'tool', tool, text: clock }],
    toolCalls: [{ name: tool, state: 'completed' }],
  };
  const safeMessages = [{ ...state.messages[0], tool: safeTool }];
  await writeFile(statePath, JSON.stringify(state));
  const read = await readCodexTurn(directory);
  assert.equal(read.lastStep, safeStep);
  assert.equal(read.lastActivity, safeStep);
  assert.deepEqual(read.messages, safeMessages);
  assert.deepEqual((await backend.history()).messages, safeMessages);
  await writeJsonFile(directory, 'state.json', state);
  const upgraded = JSON.parse(await readFile(statePath, 'utf8'));
  assert.equal(upgraded.lastActivity, safeStep);
  assert.deepEqual(upgraded.toolCalls, [{ name: safeTool, state: 'completed' }]);
  assert.deepEqual(upgraded.messages, safeMessages);
});

test('legacy Codex diagnostics scan long colon-free words in linear time', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'fa-codex-legacy-long-word-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const requestId = 'legacy-long-word';
  await writeFile(path.join(directory, 'turn.json'), JSON.stringify({ requestId, route: { mode: 'proxy', proxyUrl: IDN_PROXY } }));
  const timings = [];
  for (const size of [8192, 16384, 32768, 65536]) {
    const word = 'x'.repeat(size);
    const message = `Retry via ${IDN_PROXY} | ${word}`;
    await writeFile(path.join(directory, 'state.json'), JSON.stringify({ requestId, state: 'failed', error: { message } }));
    const runs = [];
    for (let sample = 0; sample < 3; sample++) {
      const started = process.cpuUsage();
      const read = await readCodexTurn(directory);
      const cpu = process.cpuUsage(started);
      runs.push((cpu.user + cpu.system) / 1000);
      assert.equal(read.error?.message, `Retry via http://${IDN_ENDPOINT} | ${word}`);
    }
    timings.push(Math.min(...runs));
  }
  t.diagnostic('8/16/32/64 KiB CPU ms: ' + timings.map(value => value.toFixed(2)).join(' / '));
  assert.ok(Math.max(...timings) < 100, JSON.stringify(timings));
  for (let index = 1; index < timings.length; index++) {
    assert.ok(timings[index] <= timings[index - 1] * 2.5 + 16, JSON.stringify(timings));
  }
});

test('Codex redacts Home prefixes cut by the last-step and tool-call limits', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'fa-codex-clipped-home-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const label = 'one  two  home';
  const accounts = path.join(process.platform === 'win32' ? 'C:' + path.sep : path.sep, 'Accounts');
  const home = path.join(accounts, label, 'long-account-component'.repeat(5), label);
  const ordinaryError = 'Error reading ' + accounts;
  const requestId = 'clipped-home';
  const route = { mode: 'inherit', codexHome: home };
  await writeFile(path.join(directory, 'turn.json'), JSON.stringify({ requestId, route }));
  const spellings = [home, pathToFileURL(home).href];
  if (process.platform === 'win32') {
    spellings.push(home.toLowerCase().replace(/\\/g, '/'), JSON.stringify(home).slice(1, -1));
  }
  for (const spelling of spellings) {
    // Reproduce a worker that did not yet know this command's Home.
    const state = createCodexTurnState({ requestId });
    const item = {
      id: 'command', type: 'command_execution', command: 'type ' + spelling,
      aggregated_output: 'ordinary tool output',
    };
    applyCodexLine(state, JSON.stringify({ type: 'item.started', item }));
    const normalizedSpelling = spelling.replace(/\s+/g, ' ');
    const expectedPrefix = ('shell: type ' + normalizedSpelling).slice(0, MAX_LAST_STEP_CHARS - 3);
    assert.equal(state.lastStep, expectedPrefix + '...');
    assert.equal(state.lastActivity, state.lastStep);
    assert.equal(state.toolCalls[0].name, 'shell:' + ('type ' + spelling).slice(0, 80));
    applyCodexLine(state, JSON.stringify({ type: 'item.completed', item }));
    assert.equal(state.messages[0].tool, state.toolCalls[0].name);
    Object.assign(state, {
      state: 'failed', phase: 'exited', error: { message: ordinaryError },
      rawTail: [ordinaryError], warnings: [{ message: ordinaryError }],
    });
    state.messages.push({ tool: 'shell:' + ordinaryError, text: 'another tool output' });
    const statePath = path.join(directory, 'state.json');
    await writeFile(statePath, JSON.stringify(state));
    const read = await readCodexTurn(directory);
    const stepLabel = normalizedSpelling === spelling ? label : label.replace(/\s+/g, ' ');
    assert.equal(read.lastStep, `shell: type ${stepLabel}...`);
    assert.equal(read.lastActivity, read.lastStep);
    assert.deepEqual(read.messages, [{ ...state.messages[0], tool: `shell:type ${label}` }, state.messages[1]]);
    assert.equal(read.error.message, ordinaryError);

    const proxyUrl = 'http://user:123 pass word@' + IDN_ENDPOINT;
    await writeJsonFile(directory, 'state.json', { ...state, route: { ...route, proxyUrl } });
    const published = JSON.parse(await readFile(statePath, 'utf8'));
    assert.equal(published.toolCalls[0].name, `shell:type ${label}`);
    assert.equal(published.lastStep, read.lastStep);
    assert.equal(published.lastActivity, read.lastActivity);
    assert.deepEqual(published.messages, read.messages);
    assert.equal(published.error.message, ordinaryError);
    assert.deepEqual(published.rawTail, [ordinaryError]);
    assert.deepEqual(published.warnings, [{ message: ordinaryError }]);
    assert.equal(published.route.proxyUrl, 'http://' + IDN_ENDPOINT);
  }
});

test('Codex scans diagnostics once per matcher with 8, 16, and 32 configured proxies', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'fa-codex-multiple-proxies-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const requestId = 'multi-proxy';
  const short = 256;
  const work = [];
  for (const count of [8, 16, 32]) {
    const credentials = Array.from({ length: count }, (_, index) => 'login:' + 'a'.repeat(index + 1));
    const urls = credentials.map(userInfo => `http://${userInfo}@proxy.example`);
    await writeFile(path.join(directory, 'turn.json'), JSON.stringify({ requestId,
      codexHomePool: { homes: urls.map(proxy => ({ proxy })) },
    }));
    const input = `failed ${urls[count - 1]} | bare ${credentials[count - 1]} | ${credentials[0]} | end\n`;
    const expected = 'failed http://proxy.example | bare [redacted] | [redacted] | end\n';
    const steps = [];
    for (const repeats of [short, short * 2]) {
      await writeFile(path.join(directory, 'state.json'), JSON.stringify({ requestId, state: 'failed',
        diagnosticsRedacted: 5, error: { code: 'fixture', message: input.repeat(repeats) },
      }));
      const replaceAll = String.prototype.replaceAll;
      const get = Map.prototype.get;
      let replacements = 0;
      let transitions = 0;
      let outcome;
      String.prototype.replaceAll = function (...args) {
        replacements++;
        return replaceAll.call(this, ...args);
      };
      Map.prototype.get = function (key) {
        if (typeof key === 'string' && key.length === 1) transitions++;
        return get.call(this, key);
      };
      try { outcome = await readCodexTurn(directory); }
      finally {
        Map.prototype.get = get;
        String.prototype.replaceAll = replaceAll;
      }
      assert.equal(outcome.error.message, expected.repeat(repeats));
      assert.equal(replacements, 0, `${count} proxies, ${repeats} lines`);
      steps.push(transitions);
    }
    // Remove the fixed cost of compiling the context and bound the additional
    // transitions by the input length, with the same bound for every proxy count.
    const stepsPerCharacter = (steps[1] - steps[0]) / (short * input.length);
    assert.ok(stepsPerCharacter >= 1 && stepsPerCharacter <= 3, String(stepsPerCharacter));
    work.push(stepsPerCharacter);
  }
  assert.ok(Math.max(...work) - Math.min(...work) < 0.5, JSON.stringify(work));
});

test('detached Codex worker failures redact stderr and worker.stderr.log before and after loading the turn', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'fa-codex-worker-diagnostic-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const userInfo = 'env-user:123 pass';
  const proxy = 'http://' + userInfo + '@myproxy';
  const diagnostic = [SIGNOFF_DIAGNOSTIC_INPUT, userInfo, proxy, IDN_SPACE_PROXY, 'tester:123 pass',
    'connect ' + NUMERIC_PASSWORD_PROXY + ' failed: contact ops@example.org', ...CLEAN_PROXY_DIAGNOSTICS].join(' | ');
  const expected = [SIGNOFF_DIAGNOSTIC_EXPECTED, '[redacted]', 'http://myproxy', 'http://' + IDN_ENDPOINT, '[redacted]',
    'connect ' + CLEAN_PROXY_DIAGNOSTICS[0], ...CLEAN_PROXY_DIAGNOSTICS].join(' | ');
  const runner = new URL('../src/codex-cli-runner.mjs', import.meta.url).href;
  const script = `
    import { runDetachedCodexTurn } from ${JSON.stringify(runner)};
    await runDetachedCodexTurn(process.argv[1], async () => { throw new Error(process.env.FA_TEST_DIAGNOSTIC); });
  `;
  const env = { ...process.env, FUTUREAIDE_CODEX_CLI_PROXY: proxy, HTTP_PROXY: IDN_PROXY, HTTPS_PROXY: IDN_SPACE_PROXY,
    FA_TEST_DIAGNOSTIC: diagnostic };

  for (const [name, turn] of [['loaded', JSON.stringify({ requestId: 'loaded' })], ['malformed', userInfo]]) {
    const directory = path.join(root, name);
    await mkdir(directory);
    await writeFile(path.join(directory, 'turn.json'), turn);
    const result = spawnSync(process.execPath, ['--input-type=module', '--eval', script, directory], {
      env, encoding: 'utf8', timeout: 10000, windowsHide: true,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 1);
    const log = (await readFile(path.join(directory, 'worker.stderr.log'), 'utf8')).trim();
    assert.equal(log, result.stderr.split(/\r?\n/).find(line => line.startsWith(CODEX_WORKER_ERROR_PREFIX)));
    assert.doesNotMatch(result.stderr, /user:123 pass/);
    if (name === 'loaded') {
      assert.equal(log, CODEX_WORKER_ERROR_PREFIX + expected);
      assert.equal(redactProxyCredentials(log), log);
      const outcome = await readCodexTurn(directory);
      assert.equal(outcome.error?.code, 'codex-turn-worker-lost');
      assert.ok(outcome.error.message.endsWith(expected.slice(0, 400)), outcome.error.message);
      assert.equal(redactProxyCredentials(outcome.error.message), outcome.error.message);
    } else {
      assert.equal(log, CODEX_WORKER_ERROR_PREFIX + 'Codex CLI turn.json record contains invalid JSON.');
    }
  }
});

test('probe selecting a fallback preserves the implicit default Home for detached rotation', { timeout: 30000 }, async t => {
  const { root, first, second, env, cli, statePath, config, setMode, run, calls } =
    await codexHomeFixture(t, { implicitDefault: true });
  const fallbackOnly = { ...config, workspace: root, codexFallbackHomes: [second] };
  await writeFile(statePath, JSON.stringify({ activeHome: second }));
  const probe = await probeCodexCli({ cli, config: fallbackOnly, env, codexHomesStatePath: statePath });
  assert.equal(probe.ok, true, probe.error);
  assert.equal(probe.auth.detail, 'Logged in as two');
  assert.equal(probe.route.codexHome, second);
  assert.equal(probe.authReady, true);
  await setMode(second, 'json');
  const outcome = await run('back-to-default', { config: fallbackOnly, route: probe.route });
  assert.equal(outcome.state, 'ended', JSON.stringify(outcome.error));
  assert.equal(outcome.threadId, 'one-back-to-default');
  assert.deepEqual((await calls()).map(call => call.home), [second, first]);
});

test('explicitly disabled Codex Homes are rejected before probing or spawning', { timeout: 30000 }, async t => {
  const { root, first, second, env, cli } = await codexHomeFixture(t);
  const configFile = path.join(root, 'config.json');
  await writeFile(configFile, JSON.stringify({ codexHomes: [{ home: second, enabled: false }] }));
  const loaded = await loadConfig(configFile);
  const direct = async () => DIRECT_ROUTE;
  const missingHome = path.join(root, 'missing-home');
  const apiEnv = { ...env, OPENAI_API_KEY: 'fixture-api-key' };
  const cases = [
    [loaded, apiEnv],
    [{ codexFallbackHomes: [{ home: second, enabled: false }] }, { ...env, CODEX_HOME: missingHome }],
    [{ codexHomes: [] }, apiEnv],
    [{ codexHomes: [missingHome] }, apiEnv],
  ];
  for (const [config, runEnv] of cases) {
    const probe = await probeCodexCli({
      cli, config, env: runEnv, resolveRoute: direct,
      exec: async () => assert.fail('The disabled Codex Home was probed'),
    });
    assert.equal(probe.ok, false);
    assert.equal(probe.code, 'codex-cli-no-enabled-home');
    assert.match(probe.error, /No enabled Codex Home/);
    const directory = path.join(root, 'blocked-disabled-home');
    await assert.rejects(startCodexTurn({ cli, config, workspace: root, directory, route: DIRECT_ROUTE }, {
      env: runEnv, spawnWorker: async () => assert.fail('The disabled Codex Home was dispatched'),
    }), { code: 'codex-cli-no-enabled-home', terminal: true, notSent: true });
    await assert.rejects(readFile(path.join(directory, 'turn.json')), { code: 'ENOENT' });
  }
  const available = await probeCodexCli({
    cli, config: { codexFallbackHomes: [{ home: first, enabled: false }] }, env, resolveRoute: direct,
  });
  assert.equal(available.ok, true, available.error);
  assert.equal(available.route.codexHome, first);
  const explicit = await probeCodexCli({ cli, config: { codexHomes: [second] }, env, resolveRoute: direct });
  assert.equal(explicit.ok, true, explicit.error);
  assert.equal(explicit.route.codexHome, second);
});

test('empty, disabled, and enabled fallback lists retain CLI login on an existing primary Codex Home', { timeout: 30000 }, async t => {
  const { first, second, cli, env, config, statePath, run, calls } = await codexHomeFixture(t);
  const authPath = path.join(first, 'auth.json');
  await rm(authPath);
  env.FA_TEST_CLI_LOGIN = 'fixture-cli-login';
  for (const [kind, codexFallbackHomes] of [['empty', []], ['disabled', [{ codexHome: second, enabled: false }]], ['enabled', [second]]]) {
    const settings = { ...config, codexFallbackHomes };
    const probe = await probeCodexCli({ cli, config: settings, env, codexHomesStatePath: statePath });
    assert.equal(probe.ok, true, probe.error);
    assert.equal(probe.auth?.detail, 'Logged in as fixture-cli-login');
    assert.equal(probe.route.codexHome, first);
    const requestId = `cli-login-${kind}-fallback`;
    const outcome = await run(requestId, { config: settings, route: probe.route });
    assert.equal(outcome.state, 'ended', JSON.stringify(outcome.error));
    assert.equal(outcome.threadId, 'fixture-cli-login-' + requestId);
  }
  assert.deepEqual((await calls()).map(call => call.home), [first, first, first]);
  await assert.rejects(readFile(authPath), { code: 'ENOENT' });
});

test('an unsigned primary Codex Home is bypassed by probe and rotated by the worker', { timeout: 45000 }, async t => {
  for (const hasAuth of [false, true]) {
    await t.test(hasAuth ? 'stale auth.json and HTTP 401' : 'no auth.json and login required', async t => {
      const { first, second, auth, cli, env, config, statePath, setMode, run, calls, state } = await codexHomeFixture(t);
      const authPath = path.join(first, 'auth.json');
      const settings = { ...config, codexFallbackHomes: [second] };
      if (hasAuth) await setMode(first, 'stale-login');
      else await rm(authPath);
      await setMode(second, 'stale-login');
      const exhausted = await probeCodexCli({ cli, config: settings, env, codexHomesStatePath: statePath });
      assert.equal(exhausted.ok, false);
      assert.equal(exhausted.code, 'codex-cli-auth-required');
      assert.equal(exhausted.route.codexHome, first);
      assert.equal(exhausted.codexHome, first);
      await setMode(second, 'success');
      const probe = await probeCodexCli({ cli, config: settings, env, codexHomesStatePath: statePath });
      assert.equal(probe.ok, true, probe.error);
      assert.equal(probe.auth.detail, 'Logged in as two');
      assert.equal(probe.route.codexHome, second);

      const resumeThreadId = 'owned-by-primary';
      await writeFile(statePath, JSON.stringify({ activeHome: first, threadHomes: { [resumeThreadId]: first } }));
      const outcome = await run('rotate-auth', { config: settings, resumeThreadId });
      assert.equal(outcome.state, 'ended', JSON.stringify(outcome.error));
      assert.equal(outcome.threadId, 'two-rotate-auth');
      assert.deepEqual((await calls()).map(({ home, args }) => [home, args[1] === 'resume']), [[first, true], [second, false]]);
      const poolState = await state();
      assert.equal(poolState.activeHome, second);
      assert.deepEqual(poolState.exhaustedHomes, {});
      assert.equal(poolState.threadHomes[outcome.threadId], second);
      if (hasAuth) assert.deepEqual(await readFile(authPath), auth);
      else await assert.rejects(readFile(authPath), { code: 'ENOENT' });
      assert.equal(await readFile(path.join(second, 'auth.json'), 'utf8'), '{"account":"two"}');
    });
  }
});

test('Codex does not retry an auth failure after a tool may have changed files', { timeout: 30000 }, async t => {
  const { first, run, calls, setMode, state } = await codexHomeFixture(t);
  await setMode(first, 'tool-auth-failure');
  const outcome = await run('tool-auth-failure');
  assert.equal(outcome.state, 'failed');
  assert.match(outcome.error?.message, /Not logged in/);
  assert.deepEqual((await calls()).map(call => call.home), [first]);
  assert.equal((await state()).activeHome, first);
});

test('Codex publishes an auth failure when no Home pool is configured', { timeout: 30000 }, async t => {
  const { first, run, calls, setMode } = await codexHomeFixture(t);
  await setMode(first, 'stale-login');
  const outcome = await run('single-home-auth-failure', { config: {}, route: DIRECT_ROUTE });
  assert.equal(outcome.state, 'failed');
  assert.equal(outcome.error?.code, 'codex-cli-exit-nonzero');
  assert.match(outcome.error.message, /401 Unauthorized/);
  assert.deepEqual((await calls()).map(call => call.home), [first]);
});

test('Codex probe and dispatch use the fallback Home when only its proxy is reachable', { timeout: 30000 }, async t => {
  const { second, shared, startProxy, run, config, cli, env, statePath, calls } = await codexHomeFixture(t);
  const dedicated = await startProxy();
  await shared.close();
  const settings = { ...config, codexFallbackHomes: [{ home: second, proxyPort: dedicated.port }] };
  const probe = await probeCodexCli({ cli, config: settings, env, codexHomesStatePath: statePath });
  assert.equal(probe.ok, true, probe.error);
  assert.equal(probe.route.codexHome, second);
  assert.equal(probe.route.port, dedicated.port);
  const outcome = await run('reachable-fallback', { config: settings, route: probe.route });
  assert.equal(outcome.state, 'ended', JSON.stringify(outcome.error));
  assert.deepEqual((await calls()).map(({ home, proxy }) => [home, proxy]), [[second, `http://127.0.0.1:${dedicated.port}`]]);
});

test('empty or disabled fallback lists retain API-key authentication on the primary Codex Home', { timeout: 30000 }, async t => {
  const { first, second, cli, env, config, statePath, run, calls } = await codexHomeFixture(t);
  const authPath = path.join(first, 'auth.json');
  await rm(authPath);
  env.OPENAI_API_KEY = 'fixture-api-key';
  for (const codexFallbackHomes of [[], [{ codexHome: second, enabled: false }]]) {
    const settings = { ...config, codexFallbackHomes };
    const probe = await probeCodexCli({ cli, config: settings, env, codexHomesStatePath: statePath });
    assert.equal(probe.ok, true, probe.error);
    assert.equal(probe.auth?.detail, 'env:OPENAI_API_KEY');
    assert.equal(probe.route.codexHome, first);
    const requestId = codexFallbackHomes.length ? 'disabled-fallback' : 'empty-fallback';
    const outcome = await run(requestId, { config: settings, route: probe.route });
    assert.equal(outcome.state, 'ended', JSON.stringify(outcome.error));
    assert.equal(outcome.threadId, 'api-key-' + requestId);
  }
  assert.deepEqual((await calls()).map(call => call.home), [first, first]);
  await assert.rejects(readFile(authPath), { code: 'ENOENT' });

  delete env.OPENAI_API_KEY;
  env.FIXTURE_PROVIDER_KEY = 'fixture-provider-key';
  await writeFile(path.join(first, 'config.toml'), [
    'model_provider = "fixture"',
    '[model_providers.fixture]',
    'env_key = "FIXTURE_PROVIDER_KEY"',
  ].join('\n'));
  const custom = await probeCodexCli({
    cli, config: { ...config, codexFallbackHomes: [{ codexHome: second, enabled: false }] },
    env, codexHomesStatePath: statePath,
  });
  assert.equal(custom.ok, true, custom.error);
  assert.equal(custom.auth?.detail, 'model_provider:fixture');
});

test('an isolated Codex Home checks inherited proxies at probe and immediately before launch', { timeout: 30000 }, async t => {
  const { root, first, second, env, cli, statePath, shared, run, calls } = await codexHomeFixture(t);
  const config = { codexFallbackHomes: [second] };
  const inheritedEnv = { ...env };
  delete inheritedEnv.FUTUREAIDE_CODEX_CLI_PROXY_PORT;
  const proxy = `http://fixture-proxy-user:fixture-proxy-password@127.0.0.1:${shared.port}`;
  const probeCLI = options => probeCodexCli({ cli, config, codexHomesStatePath: statePath, ...options });
  for (const key of ['HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY']) {
    const blocked = await probeCLI({ env: { ...inheritedEnv, [key]: proxy },
      exec: async () => assert.fail('Codex probed an unbound inherited proxy') });
    assert.equal(blocked.code, 'proxy-required', key);
    assert.doesNotMatch(blocked.error, /fixture-proxy-user|fixture-proxy-password/);
  }
  const bound = { ...config, cliRoutes: { 'codex-cli': proxy } };
  await writeFile(statePath, JSON.stringify({ activeHome: second }));
  const probe = await probeCLI({ config: bound, env: inheritedEnv });
  assert.equal(probe.ok, true, probe.error);
  assert.equal(probe.route.source, 'manual');
  assert.equal(probe.route.codexHome, second);
  const outcome = await run('bound-proxy', { config: bound, route: probe.route }, { env: inheritedEnv });
  assert.equal(outcome.state, 'ended', JSON.stringify(outcome.error));
  assert.deepEqual((await calls()).map(call => [call.home, call.proxy]), [[second, proxy]]);
  await shared.close();
  const blocked = await run('dead-proxy', { config: bound, route: probe.route }, { env: inheritedEnv,
    spawnWorker: async () => assert.fail('Worker launched with an unavailable explicit route') })
    .catch(error => ({ state: 'failed', error, notSent: error.notSent }));
  assert.equal(blocked.state, 'failed');
  assert.equal(blocked.error?.code, 'proxy-unavailable');
  assert.equal(blocked.notSent, true);
  assert.doesNotMatch(blocked.error.message, /fixture-proxy-user|fixture-proxy-password/);
  assert.equal(JSON.parse(await readFile(statePath, 'utf8')).activeHome, second);
  assert.equal((await calls()).length, 1);
});

test('all Codex homes report insufficient quota, recheck the earliest and recover after cooldown', { timeout: 45000 }, async t => {
  const fixture = await codexHomeFixture(t);
  const { first, second, statePath, setMode, run, state, calls } = fixture;
  const threadHomes = Object.fromEntries(Array.from({ length: 500 }, (_, index) => ['old-' + index, second]));
  await writeFile(statePath, JSON.stringify({ threadHomes }));
  await setMode(first, 'mixed-stdout');
  await setMode(second, 'json');
  const rejected = await run('exhaustion');
  assert.equal(rejected.state, 'failed');
  assert.equal(rejected.error?.code, 'insufficient_quota');
  const exhausted = await state();
  assert.equal(Object.keys(exhausted.threadHomes).length, 500);
  assert.equal(exhausted.threadHomes['old-0'], undefined);
  assert.equal(exhausted.threadHomes['two-exhaustion'], second);
  assert.deepEqual(Object.keys(exhausted.exhaustedHomes), [first, second]);
  assert.equal((await run('cooling')).error?.code, 'insufficient_quota');
  assert.deepEqual((await calls()).map(({ home }) => home), [first, second, first]);
  const cooled = await state();
  cooled.exhaustedHomes[second].cooldownUntil = Date.now() - 1;
  await writeFile(statePath, JSON.stringify(cooled));
  await setMode(second, 'success');
  const recovered = await run('recovered');
  assert.equal(recovered.state, 'ended', JSON.stringify(recovered.error));
  assert.equal(recovered.threadId, 'two-recovered');
  assert.equal((await state()).exhaustedHomes[second], undefined);
  const backOnDefault = await state();
  backOnDefault.activeHome = first;
  backOnDefault.exhaustedHomes[first].cooldownUntil = Date.now() - 1;
  await writeFile(statePath, JSON.stringify(backOnDefault));
  await setMode(first, 'success');
  const fresh = await run('evicted-thread', { resumeThreadId: 'old-0' });
  assert.equal(fresh.threadId, 'one-evicted-thread');
  assert.equal((await calls()).at(-1).home, first);
  assert.ok(!(await calls()).at(-1).args.includes('resume'));
  const switched = await state();
  assert.equal(switched.hasSwitched, true);
  await writeFile(statePath, JSON.stringify({ ...switched, threadHomes: {} }));
  const singleHomeConfig = { ...fixture.config, codexFallbackHomes: [] };
  const afterShrink = await run('after-shrink', { config: singleHomeConfig, resumeThreadId: 'external-old' });
  assert.equal(afterShrink.threadId, 'one-after-shrink');
  assert.ok(!(await calls()).at(-1).args.includes('resume'));
  assert.deepEqual(await readFile(path.join(first, 'auth.json')), fixture.auth);
});

test('a tool side effect prevents replaying a quota-failed Codex turn', { timeout: 30000 }, async t => {
  const fixture = await codexHomeFixture(t);
  const { first, second, setMode, run, calls } = fixture;
  await setMode(first, 'tool-stderr');
  const failed = await run('after-tool');
  assert.equal(failed.error?.code, 'insufficient_quota');
  assert.deepEqual((await calls()).map(({ home }) => home), [first]);
  const next = await run('following-tool');
  assert.equal(next.state, 'ended', JSON.stringify(next.error));
  assert.deepEqual((await calls()).map(({ home }) => home), [first, second]);
});

test('detached Codex identifies plain stderr quota with no fallback configured', { timeout: 30000 }, async t => {
  const fixture = await codexHomeFixture(t);
  await fixture.setMode(fixture.first, 'raw-stderr');
  const outcome = await fixture.run('no-pool', { config: {}, route: DIRECT_ROUTE });
  assert.equal(outcome.state, 'failed');
  assert.equal(outcome.error?.code, 'insufficient_quota');
  await assert.rejects(readFile(fixture.statePath), { code: 'ENOENT' });
  await assert.rejects(readFile(path.join(fixture.first, 'futureaide-control', 'owned-threads.json')), { code: 'ENOENT' });
});

test('a no-pool managed turn records its thread in the launch Home and can resume from that record', { timeout: 30000 }, async t => {
  const { first, second, auth, run, calls, statePath } = await codexHomeFixture(t);
  const input = { config: {}, route: { ...DIRECT_ROUTE, codexHome: second } };
  const directory = path.join(first, 'futureaide-control');
  const ownedPath = path.join(directory, 'owned-threads.json');
  const oldThreads = Array.from({ length: 500 }, (_, index) => `old-${index}`);
  await mkdir(directory);
  await writeFile(ownedPath, JSON.stringify(oldThreads));

  const fresh = await run('owned-no-pool', input);
  assert.equal(fresh.state, 'ended', JSON.stringify(fresh.error));
  assert.equal(fresh.threadId, 'one-owned-no-pool');
  assert.deepEqual(JSON.parse(await readFile(ownedPath, 'utf8')), [...oldThreads.slice(1), fresh.threadId]);
  if (process.platform !== 'win32') assert.equal((await stat(ownedPath)).mode & 0o777, 0o600);
  await assert.rejects(readFile(path.join(second, 'futureaide-control', 'owned-threads.json')), { code: 'ENOENT' });

  const resumed = await run('resume-owned-no-pool', { ...input, resumeThreadId: fresh.threadId });
  assert.equal(resumed.state, 'ended', JSON.stringify(resumed.error));
  assert.equal(resumed.threadId, fresh.threadId);
  assert.deepEqual((await calls()).at(-1).args.slice(-2), [fresh.threadId, '-']);
  assert.equal((await calls()).at(-1).args[1], 'resume');
  assert.deepEqual(await readFile(path.join(first, 'auth.json')), auth);
  await assert.rejects(readFile(statePath), { code: 'ENOENT' });
});

test('no-pool resume and ownership use the CLI environment overlays', { timeout: 30000 }, async t => {
  const relativeHome = ' relative Home';
  const { root, first, second, auth, env, statePath, run, calls, setMode } = await codexHomeFixture(t, { firstName: relativeHome });
  const profile = path.join(root, 'profile');
  const defaultHome = path.join(profile, '.codex');
  const profileKey = process.platform === 'win32' ? 'USERPROFILE' : 'HOME';
  const codexHomeKey = process.platform === 'win32' ? 'codex_home' : 'CODEX_HOME';
  await mkdir(defaultHome, { recursive: true });
  await writeFile(path.join(defaultHome, 'auth.json'), auth);
  await setMode(defaultHome, 'success');
  await writeFile(statePath, JSON.stringify({
    threadHomes: { defaultThread: defaultHome, explicitThread: second, relativeThread: first },
  }));
  const launchEnv = { ...env };
  delete launchEnv.CODEX_HOME;
  const scenarios = [
    ['defaultThread', defaultHome, { [profileKey]: profile }],
    ['explicitThread', second, { [codexHomeKey]: second }],
    ['relativeThread', first, { [codexHomeKey]: relativeHome }],
  ];
  for (const [threadId, home, callerEnv] of scenarios) {
    const outcome = await run(threadId, { config: {}, route: DIRECT_ROUTE, resumeThreadId: threadId, callerEnv }, { env: launchEnv });
    assert.equal(outcome.state, 'ended', JSON.stringify(outcome.error));
    const call = (await calls()).at(-1);
    assert.equal(call.home, home);
    assert.equal(call.args[1], 'resume');
    assert.deepEqual(JSON.parse(await readFile(path.join(home, 'futureaide-control', 'owned-threads.json'), 'utf8')), [threadId]);
  }
});

test('no-pool ownership requires a CLI-emitted ID and warns throughout attempts with damaged records', { timeout: 30000 }, async t => {
  const { root, first, auth, setMode, run, statePath, calls } = await codexHomeFixture(t);
  const input = { config: {}, route: DIRECT_ROUTE };
  const directory = path.join(first, 'futureaide-control');
  const ownedPath = path.join(directory, 'owned-threads.json');
  const threadId = 'saved-thread';
  await writeFile(statePath, JSON.stringify({ threadHomes: { [threadId]: first } }));
  await setMode(first, 'success-without-thread');
  const resumed = await run('no-observation', { ...input, resumeThreadId: threadId });
  assert.equal(resumed.state, 'ended');
  assert.equal(resumed.sessionStarted, true);
  assert.equal((await calls()).at(-1).args[1], 'resume');
  await assert.rejects(readFile(ownedPath), { code: 'ENOENT' });

  await mkdir(directory);
  for (const [name, contents, finalState = 'ended'] of [
    ['truncated', '{unfinished'], ['null', 'null'], ['number', '["saved-thread",7]'],
    ['null-element', '[null]'], ['blank-string', '["  "]'], ['object-element', '[{}]', 'failed'],
  ]) {
    await t.test(name, async () => {
      const success = finalState === 'ended';
      await setMode(first, success ? 'delayed-success' : 'delayed-failure');
      const bytes = Buffer.from(contents + '\r\n');
      await writeFile(ownedPath, bytes);
      const original = await stat(ownedPath);
      let running;
      const fresh = await run(name, { ...input, resumeThreadId: 'unknown-thread' }, {}, snapshot => {
        if (snapshot.state === 'running' && (snapshot.turnCompleted || snapshot.turnFailed)) running ??= snapshot;
      });
      assert.equal(fresh.state, finalState);
      assert.equal(fresh.threadId, 'one-' + name);
      assert.equal((await calls()).at(-1).args[1], '--json');
      assert.deepEqual(await readFile(ownedPath), bytes);
      assert.equal((await stat(ownedPath)).mtimeMs, original.mtimeMs);
      assert.deepEqual(await readFile(path.join(first, 'auth.json')), auth);
      const terminal = JSON.parse(await readFile(path.join(root, name, 'state.json'), 'utf8'));
      assert.equal(terminal.phase, 'exited');
      assert.equal(terminal.exitCode, success ? 0 : 1);
      assert.ok(running, 'published the protocol result while the CLI was alive');
      const ownershipWarnings = snapshot => snapshot.warnings.filter(warning =>
        warning.code === 'codex-thread-ownership-unavailable');
      assert.equal(ownershipWarnings(running).length, 1);
      assert.deepEqual(ownershipWarnings(terminal), ownershipWarnings(running));
    });
  }
});

test('concurrent Codex workers retain both thread bindings in the config directory', { timeout: 30000 }, async t => {
  const fixture = await codexHomeFixture(t);
  const config = { ...fixture.config, configFile: path.join(fixture.root, 'config.json') };
  const input = { config, codexHomesStatePath: undefined };
  const outcomes = await Promise.all([fixture.run('one-parallel', input), fixture.run('two-parallel', input)]);
  assert.deepEqual(outcomes.map(({ state }) => state), ['ended', 'ended']);
  const pool = JSON.parse(await readFile(path.join(fixture.root, 'codex-homes-state.json'), 'utf8'));
  assert.deepEqual(pool.threadHomes, {
    'one-one-parallel': fixture.first,
    'one-two-parallel': fixture.first,
  });
  const owned = JSON.parse(await readFile(path.join(fixture.first, 'futureaide-control', 'owned-threads.json'), 'utf8'));
  assert.deepEqual(owned.sort(), ['one-one-parallel', 'one-two-parallel']);
});
