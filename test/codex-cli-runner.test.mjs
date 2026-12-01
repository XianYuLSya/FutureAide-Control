import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  CODEX_DISABLE_APP_TOOLS_ARGS,
  buildCodexCliArgs,
  probeCodexCli,
  startCodexTurn,
} from '../src/codex-cli-runner.mjs';

const DIRECT_ROUTE = Object.freeze({ ok: true, source: 'direct', mode: 'direct' });

function hasArgPair(args, flag, value) {
  for (let i = 0; i < args.length - 1; i++) {
    if (args[i] === flag && args[i + 1] === value) return true;
  }
  return false;
}

test('CODEX_DISABLE_APP_TOOLS_ARGS is frozen and injected into fresh and resumed exec args', () => {
  assert.ok(Object.isFrozen(CODEX_DISABLE_APP_TOOLS_ARGS));
  assert.deepEqual(CODEX_DISABLE_APP_TOOLS_ARGS, [
    '-c',
    'plugins."codex-app-tools@openai-bundled".enabled=false',
  ]);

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
  assert.ok(hasArgPair(fresh, CODEX_DISABLE_APP_TOOLS_ARGS[0], CODEX_DISABLE_APP_TOOLS_ARGS[1]));
  assert.ok(fresh.includes('--cd'));
  assert.equal(fresh.at(-1), '-');

  const resumed = buildCodexCliArgs({
    workspace: 'D:\\repo',
    threadId: 'thread-xyz',
    resume: true,
    model: 'gpt-5.4',
  });
  assert.deepEqual(resumed.slice(0, 2), ['exec', 'resume']);
  assert.ok(hasArgPair(resumed, CODEX_DISABLE_APP_TOOLS_ARGS[0], CODEX_DISABLE_APP_TOOLS_ARGS[1]));
  assert.ok(!resumed.includes('--cd'));
  assert.deepEqual(resumed.slice(-2), ['thread-xyz', '-']);
});

test('probeCodexCli keeps --version untouched and disables app-tools on login status', async () => {
  const calls = [];
  const exec = async (_command, args) => {
    calls.push(args);
    if (args[0] === '--version') return { stdout: 'codex-cli 0.175.0\n', stderr: '' };
    if (args[0] === 'login' && args[1] === 'status') return { stdout: 'Logged in using ChatGPT\n', stderr: '' };
    throw new Error(`Unexpected args: ${args.join(' ')}`);
  };

  const result = await probeCodexCli({
    cli: 'codex.exe',
    env: {},
    resolveRoute: async () => DIRECT_ROUTE,
    exec,
  });

  assert.equal(result.ok, true);
  assert.equal(result.version, 'codex-cli 0.175.0');
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0], ['--version']);
  assert.deepEqual(calls[1], ['login', 'status', ...CODEX_DISABLE_APP_TOOLS_ARGS]);
});

test('startCodexTurn managed MCP discovery skips plugin-synthesized servers absent from config.toml', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'fa-codex-mcp-disable-'));
  try {
    await writeFile(path.join(root, 'config.toml'), '[mcp_servers.ext]\ncommand = "node"\n', 'utf8');
    const fakeCli = path.join(root, 'fake-codex.mjs');
    const argvFile = path.join(root, 'mcp-argv.json');
    await writeFile(fakeCli, [
      'import { writeFileSync } from "node:fs";',
      `writeFileSync(${JSON.stringify(argvFile)}, JSON.stringify(process.argv.slice(2)));`,
      'console.log(JSON.stringify([',
      '  { name: "ext", enabled: true, transport: { type: "stdio", command: "node" } },',
      '  { name: "codex_app", enabled: false, transport: { type: "stdio", command: "cmd.exe" } },',
      '  { name: "cua_repl", enabled: true, transport: { type: "stdio", command: "node_repl.exe" } },',
      ']));',
    ].join('\n'), 'utf8');

    const turnDir = path.join(root, 'turn-1');
    const started = await startCodexTurn({
      cli: fakeCli,
      directory: turnDir,
      workspace: root,
      requestId: 'req-mcp-1',
      message: 'hello',
      route: { mode: 'direct', codexHome: root },
      reportConfig: {
        serverName: 'futureaide_report',
        command: process.execPath,
        args: ['bridge.mjs'],
        callerEnv: { FUTUREAIDE_MANAGED_CLI: '1', FUTUREAIDE_CALLER_ROLE: '后端执行师' },
      },
    }, {
      env: {},
      spawnWorker: async () => ({ pid: 42 }),
    });

    assert.equal(started.accepted, true);
    const seenArgv = JSON.parse(await readFile(argvFile, 'utf8'));
    assert.deepEqual(seenArgv, ['mcp', 'list', '--json']);

    const turn = JSON.parse(await readFile(path.join(turnDir, 'turn.json'), 'utf8'));
    assert.ok(hasArgPair(turn.args, CODEX_DISABLE_APP_TOOLS_ARGS[0], CODEX_DISABLE_APP_TOOLS_ARGS[1]));
    assert.ok(turn.args.includes('mcp_servers.ext.enabled=false'));
    assert.ok(!turn.args.includes('mcp_servers.codex_app.enabled=false'));
    assert.ok(!turn.args.includes('mcp_servers.cua_repl.enabled=false'));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('probeCodexCli accepts OPENAI_API_KEY env fallback when login status reports Not logged in', async () => {
  const exec = async (_command, args) => {
    if (args[0] === '--version') return { stdout: 'codex-cli 0.175.0\n', stderr: '' };
    const err = Object.assign(new Error('not logged in'), { code: 1, stdout: 'Not logged in\n', stderr: '' });
    throw err;
  };

  let readCalled = false;
  const result = await probeCodexCli({
    cli: 'codex.exe',
    env: { OPENAI_API_KEY: 'sk-openai-live' },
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
  }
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
  } finally {
    await rm(codexHome, { recursive: true, force: true });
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
      route: DIRECT_ROUTE,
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
