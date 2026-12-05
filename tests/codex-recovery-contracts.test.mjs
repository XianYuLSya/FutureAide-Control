import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import {
  applyCodexLine, codexLaunchEnvironment, createCodexTurnState, readCodexTurn, writeJsonFile,
} from '../src/codex-cli-runner.mjs';
import { runCodexTurn } from '../src/codex-cli-worker.mjs';

const exec = promisify(execFile);
const requestId = 'fixture-request';
const route = { ok: true, source: 'explicit', mode: 'direct' };
const record = (directory, name, value) => writeFile(path.join(directory, `${name}.json`), JSON.stringify(value));
const malformed = (directory, name) => writeFile(path.join(directory, `${name}.json`), '{"fixture-tag": true,}');
const day = 86_400_000;
const now = 1_800_000_000_000;

async function fixture(t) {
  const directory = await mkdtemp(path.join(tmpdir(), 'codex-contract-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

test('H4-01 the bound login Home owns the child environment alongside the selected proxy', () => {
  const root = path.resolve('fixture-workspace');
  const boundHome = path.join(root, 'selected');
  const inheritedHome = path.join(root, 'inherited');
  const proxyUrl = 'http://selected.invalid:8102';
  const childEnv = codexLaunchEnvironment({
    workspace: root, codexHome: boundHome, route: { mode: 'proxy', proxyUrl },
    reportConfig: { env: { CODEX_HOME: inheritedHome, http_proxy: 'http://ignored.invalid' } },
  }, { CODEX_HOME: inheritedHome, CoDeX_HoMe: inheritedHome, HTTPS_PROXY: 'http://ignored.invalid' });
  assert.deepEqual(Object.entries(childEnv).filter(([key]) => key.toUpperCase() === 'CODEX_HOME'), [['CODEX_HOME', boundHome]]);
  assert.deepEqual(Object.entries(childEnv).filter(([key]) => /^(http|https|all)_proxy$/i.test(key)),
    ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy'].map(key => [key, proxyUrl]));
  assert.match(childEnv.NO_PROXY, /(?:^|,)127\.0\.0\.1(?:,|$)/);
});

test('H4-02 the worker reports only the durable filename and error kind', async t => {
  const directory = await fixture(t);
  const run = () => runCodexTurn({ directory, spawnImpl: () => assert.fail('No CLI should launch') });
  await malformed(directory, 'turn');
  await record(directory, 'state', { requestId });
  await assert.rejects(run(), {
    name: 'SyntaxError', message: 'Codex CLI turn.json record contains invalid JSON.', completeRecordFile: 'turn.json',
  });
  await record(directory, 'turn', { requestId });
  await malformed(directory, 'state');
  await assert.rejects(run(), {
    name: 'SyntaxError', message: 'Codex CLI state.json record contains invalid JSON.', completeRecordFile: 'state.json',
  });
  await rm(path.join(directory, 'state.json'));
  await mkdir(path.join(directory, 'state.json'));
  await assert.rejects(run(), { code: 'EISDIR', message: 'Codex CLI state.json record could not be read (EISDIR).' });
});

test('H4-03 recovery ties legacy diagnostics to the matching snapshot route and omits unverified diagnostics', async t => {
  const directory = await fixture(t);
  await malformed(directory, 'turn');
  const home = path.join(directory, 'fixture-home');
  const userInfo = 'fixture:example';
  const snapshot = {
    requestId, state: 'failed', phase: 'exited',
    error: { code: 'fixture-failure', message: `Rejected ${home} using ${userInfo}` },
    lastStep: 'Reading ' + home,
    lastActivity: 'Processing ' + home,
    route: { mode: 'proxy', proxyUrl: `http://${userInfo}@route.invalid:8102`, codexHome: home },
  };
  const read = () => readCodexTurn(directory, { expectedRequestId: requestId, isAlive: () => false });
  await record(directory, 'state', snapshot);
  const bound = await read();
  assert.equal(bound.error.code, snapshot.error.code);
  assert.equal(bound.error.message, 'Rejected fixture-home using [redacted]');
  assert.equal(bound.lastStep, 'Reading fixture-home');
  await record(directory, 'state', { ...snapshot, route: { mode: 'proxy' } });
  const missingProof = await read();
  assert.equal(missingProof.error.code, snapshot.error.code);
  assert.equal(missingProof.error.message, 'Legacy diagnostic omitted (fixture-failure).');
  assert.equal(missingProof.lastActivity, 'Legacy diagnostic omitted.');
  await record(directory, 'state', { ...snapshot, route: undefined });
  assert.equal((await read()).error.message, 'Legacy diagnostic omitted (fixture-failure).');
  await record(directory, 'state', { ...snapshot, requestId: 'other-request' });
  assert.equal((await read()).error.code, 'codex-turn-worker-lost');
});

test('H4-04 corrupt optional terminal records leave matching active state intact', async t => {
  const directory = await fixture(t);
  const workerPid = 123;
  await record(directory, 'turn', { requestId });
  await record(directory, 'state', {
    requestId, state: 'running', phase: 'streaming',
    heartbeatAt: new Date().toISOString(), lastStep: 'Fixture step',
  });
  await malformed(directory, 'terminal');
  const read = () => readCodexTurn(directory, { expectedRequestId: requestId, isAlive: pid => pid === workerPid });
  const active = await read();
  assert.equal(active.state, 'running');
  assert.equal(active.lastStep, 'Fixture step');
  await record(directory, 'terminal', { requestId, phase: 'exited', state: 'ended' });
  assert.equal((await read()).state, 'ended');
  await malformed(directory, 'terminal');
  await record(directory, 'turn', { requestId, workerPid });
  await record(directory, 'state', { requestId: 'other-request', state: 'running', workerPid });
  assert.ok((await read()).executionPending);
});

test('H4-05 decoded assistant prose preserves literal quotes and backslashes', async t => {
  const directory = await fixture(t);
  const home = path.join(directory, 'fixture-home');
  const userInfo = 'fixture:example';
  const boundRoute = { mode: 'proxy', codexHome: home, proxyUrl: `http://${userInfo}@route.invalid:8102` };
  const state = createCodexTurnState({ requestId, route: boundRoute });
  const prose = String.raw`Saved "notes\draft.txt" successfully.`;
  const text = `${prose} Used ${home} and ${boundRoute.proxyUrl}.`;
  const expected = `${prose} Used fixture-home and http://route.invalid:8102.`;
  await record(directory, 'turn', { requestId, route: boundRoute });
  applyCodexLine(state, JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text } }));
  assert.equal(state.messages.at(-1).text, expected);
  await writeJsonFile(directory, 'state.json', state);
  assert.equal((await readCodexTurn(directory)).messages.at(-1).text, expected);
  await record(directory, 'state', { ...state, messages: [{ role: 'assistant', text }] });
  assert.equal((await readCodexTurn(directory)).messages.at(-1).text, expected);
});

const runner = new URL('../src/codex-cli-runner.mjs', import.meta.url).href;
const runPoolFixture = `
  import { appendFile, writeFile } from 'node:fs/promises';
  import path from 'node:path';
  import { applyCodexLine, createCodexTurnState, runDetachedCodexTurn, writeJsonFile } from ${JSON.stringify(runner)};
  const [directory, statePath, operation, clock, replacement] = process.argv.slice(1);
  const attempt = Number(clock);
  const day = 86400000;
  Date.now = () => attempt;
  await runDetachedCodexTurn(directory, async ({ home }) => {
    await appendFile(path.join(directory, 'calls'), 'fixture\\n');
    const snapshot = createCodexTurnState({ requestId: 'fixture-request' });
    if (operation === 'weekly') {
      Date.now = () => attempt + 2 * day;
      applyCodexLine(snapshot, JSON.stringify({ type: 'turn.failed', error: {
        type: 'usage_limit_reached', limit_window_minutes: 10080, resets_at: (attempt + 8 * day) / 1000,
      } }));
      Date.now = () => attempt;
    }
    if (replacement) {
      await writeFile(statePath, JSON.stringify({ activeHome: home.codexHome,
        exhaustedHomes: { [home.codexHome]: JSON.parse(replacement) } }));
    }
    await writeJsonFile(directory, 'state.json', { ...snapshot, phase: 'exited',
      ...(operation === 'weekly' ? { state: 'failed', error: { code: 'insufficient_quota', message: 'Fixture quota.' } }
        : { state: 'ended' }),
    });
  });
`;

async function replayPool(t, saved, operation = 'success', replacement) {
  const directory = await fixture(t);
  const home = path.join(directory, 'fixture-home');
  const statePath = path.join(directory, 'pool.json');
  await mkdir(home);
  await record(directory, 'pool', { activeHome: home, exhaustedHomes: saved ? { [home]: saved } : {} });
  await record(directory, 'turn', {
    requestId, workspace: directory, route, routeConfig: { cliRoutes: { 'codex-cli': 'direct' } },
    codexHomePool: { homes: [{ codexHome: home }], defaultHome: home,
      statePath, baseRoute: route, cooldownMs: 1800000 },
  });
  await exec(process.execPath, ['--input-type=module', '--eval', runPoolFixture, directory, statePath,
    operation, String(now), replacement ? JSON.stringify(replacement) : ''], { timeout: 12000, windowsHide: true });
  const calls = await readFile(path.join(directory, 'calls'), 'utf8').catch(error => {
    if (error.code === 'ENOENT') return '';
    throw error;
  });
  const snapshot = JSON.parse(await readFile(statePath, 'utf8'));
  return { calls, saved: snapshot.exhaustedHomes[home] };
}

test('H4-06 weekly reset bounds use receipt evidence and survive clock rollback', async t => {
  const reset = now + 8 * day;
  const saved = { exhaustedAt: now + 2 * day, cooldownUntil: reset, weeklyResetAt: reset, code: 'insufficient_quota' };
  const results = await Promise.all([replayPool(t, undefined, 'weekly'), replayPool(t, saved)]);
  assert.deepEqual(results, [{ calls: 'fixture\n', saved }, { calls: '', saved }]);
});

test('H4-07 success clears expired legacy pool records and preserves concurrent updates', async t => {
  const old = { cooldownUntil: now - 1 };
  const replacement = { exhaustedAt: now + 1, cooldownUntil: now + day };
  const legacyReplacement = { cooldownUntil: now + day };
  const results = await Promise.all([
    replayPool(t, old), replayPool(t, old, 'success', replacement), replayPool(t, old, 'success', legacyReplacement),
  ]);
  assert.deepEqual(results, [
    { calls: 'fixture\n', saved: undefined },
    { calls: 'fixture\n', saved: replacement },
    { calls: 'fixture\n', saved: legacyReplacement },
  ]);
});
