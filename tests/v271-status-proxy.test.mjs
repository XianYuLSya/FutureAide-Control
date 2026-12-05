import assert from 'node:assert/strict';
import test from 'node:test';
import { BACKEND_METHODS, diagnoseTarget } from '../src/agent-backend.mjs';
import { createAgyCliBackend } from '../src/agy-cli-backend.mjs';
import { probeAgyCli } from '../src/agy-cli-runner.mjs';
import { createClaudeCliBackend } from '../src/claude-cli-backend.mjs';
import { publicRouteSummary } from '../src/cli-proxy.mjs';
import { createScopedContext } from '../src/scoped-context.mjs';

test('each status read checks the configured protocol separately for each CLI target', async () => {
  const workspace = process.cwd();
  const config = { stateDirectory: workspace, workspace, cliRoutes: {
    'codex-cli': 8123, 'claude-cli': 'https://127.0.0.1:8123',
  } };
  const adapter = (_record, { resolveRoute }) => ({
    ...Object.fromEntries(BACKEND_METHODS.map(method => [method, () => {}])),
    async probe() {
      const route = await resolveRoute();
      if (!route.ok) throw Object.assign(new Error(route.error), { code: route.code, route: publicRouteSummary(route) });
      return { treeProtocol: 1, reportProtocol: 1, route: publicRouteSummary(route), authReady: true };
    },
  });
  const calls = [];
  let available = true;
  const { entryStatus } = createScopedContext({
    config, store: { get: () => undefined },
    backendAdapterLoader: target => ['codex-cli', 'claude-cli'].includes(target) ? adapter : undefined,
    checkCliProxy: async url => {
      calls.push(new URL(url).protocol);
      return { ok: available && url.startsWith('http:'), error: 'connection refused' };
    },
  });
  for (const expected of [true, false]) {
    const status = await entryStatus();
    assert.equal(status.backends['codex-cli'].ready, expected);
    assert.equal(status.backends['codex-cli'].authReady, expected ? true : null);
    assert.equal(status.backends['claude-cli'].ready, false);
    assert.equal(status.backends['claude-cli'].authReady, null);
    assert.deepEqual(calls.splice(0).sort(), ['http:', 'https:']);
    available = false;
  }
});

test('Codex status treats native auth evidence and provider readiness independently', async t => {
  const cases = [
    ['signed in', { authReady: true }, true, true],
    ['signed out with a usable provider', { authReady: false }, true, false],
    ['provider only', { auth: { loggedIn: true } }, true, null],
    ['invalid evidence', { authReady: 'false' }, true, null],
    ['signed out without a provider', { code: 'codex-cli-auth-required', authReady: false }, false, false],
    ['login probe failed', { code: 'codex-cli-probe-failed' }, false, null],
  ];
  for (const [label, evidence, ready, authReady] of cases) {
    await t.test(label, async () => {
      const codex = () => ({
        ...Object.fromEntries(BACKEND_METHODS.map(method => [method, () => assert.fail(`Unexpected ${method}`)])),
        async probe() {
          if (evidence.code) throw Object.assign(new Error(label), evidence);
          return { treeProtocol: 1, reportProtocol: 1, ...evidence };
        },
        async models() { return { groups: [] }; },
      });
      const status = await diagnoseTarget('codex-cli', { adapters: { 'codex-cli': codex } });
      assert.equal(status.ready, ready);
      assert.equal(status.authReady, authReady);
      assert.equal(status.reason?.code, evidence.code);
    });
  }
});

test('Claude status retains native evidence when CLI preflight refuses a turn', async t => {
  const cases = [
    ['subscription sign-in', { authReady: true, auth: { loggedIn: true } }, true, true],
    ['native sign-out', { code: 'claude-cli-auth-required', authReady: false }, false, false],
    ['legacy sign-out result', { auth: { loggedIn: false } }, false, null],
    ['unsupported sign-in', { code: 'claude-cli-auth-unsupported', authReady: true }, false, true],
    ['auth JSON lacks a login field', { code: 'claude-cli-auth-required', authReady: null }, false, null],
    ['malformed auth output', { code: 'claude-cli-probe-failed' }, false, null],
  ];
  for (const [label, evidence, ready, authReady] of cases) {
    await t.test(label, async () => {
      const runner = {
        async probeClaudeCli() {
          if (evidence.code) throw Object.assign(new Error(label), evidence);
          return { cli: process.execPath, ...evidence };
        },
        async discoverClaudeModels() { return { groups: [] }; },
        async startClaudeTurn() { assert.fail('A status read started a model turn'); },
      };
      const status = await diagnoseTarget('claude-cli', { deps: {
        runner, readParentSubmissions: async () => ({}), claudeReportConfig: () => ({}),
      } });
      assert.equal(status.ready, ready);
      assert.equal(status.authReady, authReady);
      assert.equal(status.reason?.code, evidence.code ?? (ready ? undefined : 'claude-cli-auth-required'));
    });
  }

  const existing = createClaudeCliBackend({ created: true }, {
    runner: { probeClaudeCli: () => assert.fail('An existing member triggered auth preflight') },
  });
  assert.equal((await existing.probe()).treeProtocol, 1);
});

test('Agy version and legacy login flags leave status without native auth evidence', async () => {
  const commands = [];
  const agy = (record, deps) => createAgyCliBackend(record, { ...deps, runner: {
    probeAgyCli: options => probeAgyCli({ ...options, cli: process.execPath, env: {}, exec: async (_cli, args) => {
      commands.push(args);
      return { stdout: 'agy 1.2.3' };
    } }),
    readAgyCliModels: async () => ({ groups: [] }),
  } });
  const status = await diagnoseTarget('agy-cli', {
    adapters: { 'agy-cli': agy },
    deps: {
      resolveRoute: async () => ({ ok: true, mode: 'direct' }),
      readParentSubmissions: async () => ({}), agyCliReportConfig: () => ({}),
    },
  });
  assert.equal(status.ready, true, JSON.stringify(status.reason));
  assert.equal(status.authReady, null);
  assert.ok(commands.length > 0);
  assert.ok(commands.every(args => args.join(' ') === '--version'));
});

test('unprobed and disabled headless targets have an explicit null auth state', async () => {
  const config = { disabledTargets: ['claude-cli'] };
  for (const target of ['codex-cli', 'claude-cli', 'agy-cli']) {
    const status = await diagnoseTarget(target, { config, adapterLoader: async () => undefined });
    assert.equal(status.ready, false);
    assert.equal(status.authReady, null);
  }
});
