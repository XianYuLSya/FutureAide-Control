import assert from 'node:assert/strict';
import test from 'node:test';
import { BACKEND_METHODS } from '../src/agent-backend.mjs';
import { publicRouteSummary } from '../src/cli-proxy.mjs';
import { createScopedContext } from '../src/scoped-context.mjs';

test('one status read shares a TCP check between CLI targets and the next read checks again', async () => {
  const workspace = process.cwd();
  const config = { stateDirectory: workspace, workspace, cliRoutes: {
    'codex-cli': 8123, 'claude-cli': 'https://127.0.0.1:8123',
  } };
  const adapter = (_record, { resolveRoute }) => ({
    ...Object.fromEntries(BACKEND_METHODS.map(method => [method, () => {}])),
    async probe() {
      const route = await resolveRoute();
      if (!route.ok) throw Object.assign(new Error(route.error), { code: route.code, route: publicRouteSummary(route) });
      return { treeProtocol: 1, reportProtocol: 1, route: publicRouteSummary(route) };
    },
  });
  let calls = 0;
  const { entryStatus } = createScopedContext({
    config, store: { get: () => undefined },
    backendAdapterLoader: target => ['codex-cli', 'claude-cli'].includes(target) ? adapter : undefined,
    checkCliProxy: async () => ({ ok: ++calls === 1, error: 'connection refused' }),
  });
  for (const [expectedCalls, reachable] of [[1, true], [2, false]]) {
    const status = await entryStatus();
    for (const target of ['codex-cli', 'claude-cli']) {
      assert.equal(status.backends[target].ready, reachable);
      assert.equal(status.backends[target].route.proxyReachable, reachable);
    }
    assert.equal(calls, expectedCalls);
  }
});
