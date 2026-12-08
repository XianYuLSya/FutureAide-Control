import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs, { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { readClaudeTurn, startClaudeTurn } from '../src/claude-cli-runner.mjs';
import { runClaudeTurn } from '../src/claude-cli-worker.mjs';
import { canResumeClaudeSession, claudeHomeEntries, homeKey, noAvailableClaudeHome, readClaudeHomesState,
  selectClaudeHome, updateClaudeHomesState } from '../src/claude-homes.mjs';

const fixture = fileURLToPath(new URL('../fixtures/claude-home-failover.mjs', import.meta.url));
const scratch = fileURLToPath(new URL('../.work/tmp/claude-home-state/', import.meta.url));
const writeJson = (file, data) => writeFile(file, JSON.stringify(data));
const readJson = async file => JSON.parse(await readFile(file, 'utf8'));

async function workspaceFor(t) {
  await mkdir(scratch, { recursive: true });
  const workspace = await mkdtemp(path.join(scratch, 'home-'));
  t.after(() => rm(workspace, { recursive: true, force: true, maxRetries: 3 }));
  return workspace;
}

test('first canonical entry controls whether a configured Home is enabled', async t => {
  const workspace = await workspaceFor(t);
  const primary = path.join(workspace, 'primary');
  const backup = path.join(workspace, 'backup');
  const disabledFirst = [{ home: backup, enabled: false }, { home: backup + path.sep + '.' }];
  const entries = (config) => claudeHomeEntries({ claudeConfigDir: primary, ...config }, {}, workspace);
  assert.deepEqual(await entries({ claudeHomes: disabledFirst }), []);
  assert.deepEqual(await entries({ claudeFallbackHomes: disabledFirst }), [{ claudeConfigDir: primary }]);
  const enabled = await entries({ claudeHomes: [{ home: backup, label: 'first' }, { home: backup, enabled: false }] });
  assert.deepEqual(enabled.map(home => [home.claudeConfigDir, home.label]), [[backup, 'first']]);
  // A fallback entry cannot remove the implicit primary, or revive its disabled override.
  assert.deepEqual(await entries({ claudeFallbackHomes: [
    { home: primary, enabled: false, proxyPort: 18081 }, { home: primary, proxyPort: 18082 },
  ] }), [{ claudeConfigDir: primary }]);
});

test('a saved owner takes precedence over a transcript copied into a second Home', async t => {
  const workspace = await workspaceFor(t);
  const session = randomUUID();
  const original = path.join(workspace, 'primary');
  const copy = path.join(workspace, 'backup');
  const project = path.join(copy, 'projects', 'fixture-project');
  await mkdir(project, { recursive: true });
  await writeFile(path.join(project, session + '.jsonl'), '{}\n');
  const owners = { [session]: original };
  assert.equal(await canResumeClaudeSession(original, session, owners), true);
  assert.equal(await canResumeClaudeSession(copy, session, owners), false);
  assert.equal(await canResumeClaudeSession(copy, session, {}, original), false);
  assert.equal(await canResumeClaudeSession(original, session, {}, original), true);
  assert.equal(await canResumeClaudeSession(copy, session, owners, copy), false);
  assert.equal(await canResumeClaudeSession(copy, session, {}), true);
  assert.equal(await canResumeClaudeSession(original, session, Object.create(owners)), false);
});

test('persisted cooldown keys preserve the latest Windows mark and POSIX case distinctions', async t => {
  const workspace = await workspaceFor(t);
  const file = path.join(workspace, 'claude-homes-state.json');
  const primary = path.join(workspace, 'Primary');
  const backup = path.join(workspace, 'backup');
  const now = Date.now();
  const latest = { code: 'proxy-unavailable', exhaustedAt: now, cooldownUntil: now + 60000 };
  const expired = { code: 'insufficient_quota', exhaustedAt: now - 5000, cooldownUntil: now - 100 };
  await writeJson(file, { exhaustedHomes: { [primary.toUpperCase()]: latest, [primary.toLowerCase()]: expired } });
  const pool = { homes: [{ claudeConfigDir: primary }, { claudeConfigDir: backup }] };
  const state = await readClaudeHomesState(file);
  if (process.platform === 'win32') {
    assert.equal(selectClaudeHome(pool, state).claudeConfigDir, backup);
    assert.equal(noAvailableClaudeHome({ homes: [pool.homes[0]] }, state).code, latest.code);
    await updateClaudeHomesState(file, () => {});
    assert.deepEqual((await readJson(file)).exhaustedHomes, { [homeKey(primary)]: latest });
  } else {
    assert.equal(selectClaudeHome(pool, state).claudeConfigDir, primary);
    assert.deepEqual(Object.keys(state.exhaustedHomes), [primary.toUpperCase(), primary.toLowerCase()]);
  }
});

async function workerFixture(t, scenarios) {
  const workspace = await workspaceFor(t);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(FUTUREAIDE_|CLAUDE_|ANTHROPIC_|CODEX_|.*_PROXY$)/i.test(key)));
  const homes = scenarios.map((_, index) => path.join(workspace, 'home-' + index));
  for (const [index, home] of homes.entries()) {
    await mkdir(home);
    await writeJson(path.join(home, 'fixture-scenario.json'), scenarios[index]);
    await writeJson(path.join(home, '.credentials.json'), {});
  }
  const statePath = path.join(workspace, 'claude-homes-state.json');
  const config = { claudeConfigDir: homes[0], claudeFallbackHomes: homes.slice(1), cliRoutes: { 'claude-cli': 'direct' } };
  async function run(requestId, input = {}) {
    const directory = path.join(workspace, requestId);
    await startClaudeTurn({ directory, workspace, requestId, sessionId: randomUUID(), message: 'Read the report.',
      stagedControl: true, claudeHomesStatePath: statePath, config,
      cli: { command: process.execPath, prefixArgs: [fixture] }, ...input }, { env, spawnWorker: async () => ({}) });
    await runClaudeTurn({ directory, env, pollMs: 10, killTree: pid => process.kill(pid) });
    return readClaudeTurn(directory);
  }
  return { workspace, homes, statePath, run };
}

test('worker records only sent sessions and keeps the latest 500 owners', async t => {
  const { homes: [home], statePath, run } = await workerFixture(t, [{}]);
  const ids = Array.from({ length: 500 }, () => randomUUID());
  const sessionHomes = Object.fromEntries(ids.map(id => [id, home]));
  await writeJson(statePath, { sessionHomes });
  const refused = await run('refused', { model: 'unavailable-model' });
  assert.equal(refused.sessionStarted, true);
  assert.equal(refused.error?.notSent, true);
  assert.deepEqual((await readJson(statePath)).sessionHomes, sessionHomes);
  const started = await run('sent');
  assert.equal(started.state, 'ended', JSON.stringify(started.error));
  const saved = (await readJson(statePath)).sessionHomes;
  assert.deepEqual(Object.keys(saved), [...ids.slice(1), started.cliSessionId]);
  assert.equal(saved[started.cliSessionId], home);
});

test('worker archives the previous attempt before the next CLI receives the business input', async t => {
  const { workspace, homes, statePath, run } = await workerFixture(t, [{ error: 'insufficient_quota' }, {}]);
  const sessionId = randomUUID();
  for (const home of homes) {
    const project = path.join(home, 'projects', 'fixture-project');
    await mkdir(project, { recursive: true });
    await writeFile(path.join(project, sessionId + '.jsonl'), '{}\n');
  }
  await writeJson(statePath, { sessionHomes: { [sessionId]: homes[0] } });
  let transientErrors = 0;
  if (process.platform === 'win32') {
    const rename = fs.rename;
    const stub = t.mock.method(fs, 'rename', async (source, target) => {
      if (target.endsWith('.attempt-1') && transientErrors < 2) {
        const code = transientErrors++ === 0 ? 'EBUSY' : 'EPERM';
        throw Object.assign(new Error(code), { syscall: 'rename', code });
      }
      return rename(source, target);
    });
    syncBuiltinESMExports();
    t.after(() => { stub.mock.restore(); syncBuiltinESMExports(); });
  }
  const result = await run('archived', { sessionId, resume: true });
  assert.equal(result.state, 'ended', JSON.stringify(result.error));
  if (process.platform === 'win32') assert.equal(transientErrors, 2);
  const log = await readFile(path.join(workspace, 'business-inputs.jsonl'), 'utf8');
  const attempts = log.trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(attempts.map(attempt => attempt.home), homes);
  assert.equal(attempts[0].resumed, true);
  assert.equal(attempts[0].sessionId, sessionId);
  assert.equal(attempts[1].resumed, false);
  assert.notEqual(attempts[1].sessionId, sessionId);
  const first = await readFile(path.join(workspace, 'archived', 'stdout.stream.jsonl.attempt-1'), 'utf8');
  assert.match(first, /insufficient_quota/);
});
