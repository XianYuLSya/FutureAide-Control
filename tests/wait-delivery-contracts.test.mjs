import { startLoopbackConnectProxy } from './helpers/loopback-connect-proxy.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { ownerIdForSource, TRUSTED_CALLER } from '../src/calling-context.mjs';
import { loginWithCliRoute } from '../src/cli.mjs';
import { stageTaskFailureNotice } from '../src/control-errors.mjs';
import { RosterStore } from '../src/roster-store.mjs';
import { createScopedAgents } from '../src/scoped-agents.mjs';
import { compactCurrentWait, compactWait } from '../src/tool-view.mjs';

const exec = promisify(execFile);
const reportDirectory = fixture => path.join(fixture.workspace, 'reports');
const failure = { code: 'fixture-failed', message: 'The fixture ended in failure.' };

async function fixture(t) {
  const workspace = await mkdtemp(path.join(tmpdir(), 'fa-wait-'));
  const config = { workspace, configFile: path.join(workspace, 'config.json'),
    stateDirectory: path.join(workspace, 'state'), idleSessionCleanup: false, antigravityColdStartMonitor: false };
  const filename = path.join(config.stateDirectory, 'roster.sqlite');
  const store = new RosterStore(filename);
  const conversationId = 'receipt-fixture';
  const ownerId = ownerIdForSource('antigravity', conversationId);
  const extra = { contract: '2.6', [TRUSTED_CALLER]: { source: 'antigravity', conversationId, workspace } };
  store.saveOwner({ ownerId, source: 'antigravity', conversationId, workspace });
  const service = createScopedAgents(config, { store, startSharedMonitor: async () => true });
  await writeFile(config.configFile, JSON.stringify(config));
  t.after(async () => {
    await service.flushSettlements();
    store.close();
    await rm(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 });
  });
  function seed(name, lifetime = 'persistent') {
    const at = new Date().toISOString();
    const requestId = 'request-' + name;
    const record = { name, agentId: 'agent-' + name, ownerId, sessionId: 'session-' + name,
      workspace, target: 'agy-cli', state: 'running', lifetime, created: true, createdAt: at,
      task: { taskId: 'task-' + name, requestId, state: 'running', startedAt: at, reports: [], answers: [],
        dispatches: [{ requestId, kind: 'task', accepted: true, state: 'running' }] } };
    store.insert(record);
    const key = store.saveTaskKey(ownerId, record.agentId, requestId, record.task.taskId);
    return { record, key };
  }
  function fail({ record }) {
    const fresh = store.get(record.agentId);
    fresh.state = fresh.task.state = 'failed';
    fresh.error = fresh.task.failure = failure;
    stageTaskFailureNotice(fresh, failure, 'CLI');
    assert.equal(store.save(fresh), true);
    return fresh;
  }
  function complete(record, message) {
    const { submissionId } = store.submitParentMessage(record.agentId, { kind: 'report', final: true, message });
    const fresh = store.get(record.agentId);
    fresh.state = 'delivery_pending';
    fresh.task.state = 'completed';
    assert.equal(store.save(fresh), true);
    return submissionId;
  }
  async function cli(args, { archive, mismatch, conversation = conversationId } = {}) {
    const preload = archive ? ['--import', 'data:text/javascript;base64,' + Buffer.from(`
      import { RosterStore } from ${JSON.stringify(new URL('../src/roster-store.mjs', import.meta.url).href)};
      const locked = RosterStore.prototype.locked;
      RosterStore.prototype.locked = function (agentId, action, options) {
        if (agentId !== ${JSON.stringify(archive)}) return locked.call(this, agentId, action, options);
        const record = this.get(agentId);
        if (record?.task.reports.some(report => report.final && report.delivery?.state === 'delivered')) {
          this.saveAgentStub({ ...record, rootOwnerId: record.ownerId });
          this.remove(record, { deliveredReceipt: true });
          if (${Boolean(mismatch)}) this.db.prepare('UPDATE task_keys SET finalSubmissionId=? WHERE agent=?')
            .run('different-fixture-submission', agentId);
        }
        return Promise.resolve();
      };
    `).toString('base64')] : [];
    const { stdout } = await exec(process.execPath, ['--no-warnings', ...preload, 'src/cli.mjs',
      'wait', '--config', config.configFile, '--conv', conversation, '--timeout', '0', ...args], {
      cwd: new URL('../', import.meta.url), timeout: 10000, windowsHide: true,
      env: { ...process.env, ANTIGRAVITY_CONVERSATION_ID: conversation, FUTUREAIDE_ROSTER_PATH: filename },
    });
    return JSON.parse(stdout);
  }
  return { workspace, store, ownerId, seed, fail, complete, cli, wake: service.notifyWait,
    wait: args => service.wait({ timeoutSeconds: 0, ...args }, extra) };
}

test('C-01 explicit terminal reads sign the failure and still permit explicit rereads', async t => {
  for (const mode of ['name', 'raw task key', 'legacy raw key']) {
    const f = await fixture(t);
    const member = f.seed('member');
    const record = f.fail(member);
    const read = mode === 'name' ? () => f.wait({ names: ['member'] })
      : () => f.cli([mode === 'raw task key' ? '--task-keys' : '--keys', member.key, '--raw']);
    for (let attempt = 0; attempt < 2; attempt++) {
      assert.deepEqual((await read()).events.map(event => [event.type, event.taskKey]), [['failed', member.key]], mode);
      assert.equal(f.store.waitFailureClaimed(record), true, mode);
      assert.deepEqual((await f.wait({ barrier: 'any' })).events, [], mode);
    }
  }
});

test('H1-02 concurrent unnamed any waits project only transaction events', async t => {
  const f = await fixture(t);
  const member = f.seed('member');
  const { key } = member;
  let scanned = 0;
  const original = f.store.submissionsInOrder.bind(f.store);
  let resolveRead;
  const selected = new Promise(resolve => { resolveRead = resolve; });
  f.store.submissionsInOrder = (...args) => {
    if (args[0] === member.record.agentId && ++scanned === 4) resolveRead();
    return original(...args);
  };
  const pending = Promise.all([f.wait({ barrier: 'any', timeoutSeconds: 1 }), f.wait({ barrier: 'any', timeoutSeconds: 1 })]);
  await Promise.race([selected, pending.then(() => assert.fail('Both waiters should select the original round.'))]);
  f.fail(member);
  f.wake();
  const results = await pending;
  assert.deepEqual(results.flatMap(result => compactCurrentWait(result, { barrier: 'any' }).events)
    .map(event => [event.type, event.taskKey]), [['failed', key]]);
  const snapshot = results.find(result => !result.events.length);
  assert.deepEqual(compactWait({ items: snapshot.items }).events.map(event => [event.type, event.taskKey]), [['failed', key]]);
});

test('H1-03 a stored failure delivered by key signs the same live terminal round', async t => {
  const f = await fixture(t);
  const member = f.seed('member');
  const record = f.fail(member);
  f.store.db.prepare('UPDATE task_keys SET failureReason=?, failure=? WHERE key=?')
    .run(failure.code, JSON.stringify(failure), member.key);
  const read = () => f.wait({ taskKeys: [member.key], raw: true, barrier: 'any' });
  assert.equal((await read()).events[0]?.error.code, failure.code);
  assert.equal(f.store.waitFailureClaimed(record), true);
  assert.equal(f.store.get(record.agentId).task.reports.find(report => report.failure)?.delivery.state, 'delivered');
  assert.deepEqual((await f.wait({ barrier: 'any' })).events, []);
  assert.equal((await read()).events[0]?.taskKey, member.key);
});

test('H1-04 aliases publish one original report while each event keeps its own key', async t => {
  const f = await fixture(t);
  const { record, key } = f.seed('member');
  const alias = f.store.saveTaskKey(f.ownerId, record.agentId, 'alias-request', record.task.taskId);
  const body = 'L'.repeat(25001);
  f.complete(record, body);
  const read = async taskKey => (await f.wait({ taskKeys: [taskKey] })).events.find(event => event.type === 'final');
  const [first, second] = [await read(alias), await read(key)];
  assert.deepEqual([first?.taskKey, second?.taskKey], [alias, key]);
  assert.equal(first?.reportFile, second?.reportFile);
  assert.deepEqual(await readdir(reportDirectory(f)), [path.basename(first.reportFile)]);
  assert.equal(await readFile(first.reportFile, 'utf8'), body);
});

test('H1-05 named raw wait advances past a first over-budget final only after preparation', async t => {
  const f = await fixture(t);
  const { record, key } = f.seed('member');
  const body = '\0'.repeat(25001);
  const id = f.complete(record, body);
  const read = args => f.wait({ names: [record.name], raw: true, ...args });
  await writeFile(reportDirectory(f), 'fixture publication blocker');
  await assert.rejects(read(), { code: 'EEXIST' });
  assert.equal(f.store.submissionForDelivery(id).delivery.state, 'pending');
  await rm(reportDirectory(f));
  const page = await read();
  assert.deepEqual(page.events.map(event => [event.taskKey, event.submissionId, event.delivery]), [[key, id, 'delivered']]);
  assert.equal(await readFile(page.events[0].reportFile, 'utf8'), body);
  assert.deepEqual((await read({ after: page.nextCursor })).events, []);
});

test('H1-06 legacy CLI raw keys prepare live and archived finals before exposing a receipt', async t => {
  const f = await fixture(t);
  const { record, key } = f.seed('member', 'once');
  const body = '\u{1f642}'.repeat(25001);
  const id = f.complete(record, body);
  const args = ['--keys', key, '--raw'];
  await assert.rejects(f.cli(args, { conversation: 'other-fixture' }), error => /task-receipt-unavailable/.test(error.stdout + error.stderr));
  await assert.rejects(readdir(reportDirectory(f)), { code: 'ENOENT' });
  await writeFile(reportDirectory(f), 'fixture publication blocker');
  await assert.rejects(f.cli(args), error => /EEXIST/.test(error.stderr + error.stdout));
  assert.equal(f.store.submissionForDelivery(id).delivery.state, 'pending');
  await rm(reportDirectory(f));
  const live = (await f.cli(args, { archive: record.agentId })).events.find(event => event.type === 'final');
  assert.equal(live?.submissionId, id);
  assert.equal(live.message, undefined);
  assert.equal(await readFile(live.reportFile, 'utf8'), body);
  const archived = (await f.cli(args)).events.find(event => event.type === 'delivered');
  assert.equal(archived?.reportFile, live.reportFile);
  assert.equal(archived.taskKey, key);
  assert.equal(archived.submissionId, id);
});

test('H1-07 first raw CLI task-key result reflects the original once receipt archived at flush', async t => {
  const f = await fixture(t);
  const { record, key } = f.seed('member', 'once');
  const id = f.complete(record, 'The complete report.');
  const args = ['--task-keys', key, '--raw'];
  const page = await f.cli(args, { archive: record.agentId });
  const mapping = f.store.resolveTaskKey(f.ownerId, key, { readOnly: true });
  assert.equal(f.store.get(record.agentId), undefined);
  assert.equal(mapping.receipt?.finalSubmissionId, id);
  assert.equal(mapping.baseline?.reportArchive?.member?.lifetime, 'once');
  const final = page.events.find(event => event.type === 'final');
  assert.deepEqual([final.taskKey, final.submissionId, final.reclaimed, final.message], [key, id, true, 'The complete report.']);
  assert.deepEqual((await f.cli([...args, '--after', page.nextCursor])).events, []);

  const other = f.seed('different-receipt', 'once');
  const otherId = f.complete(other.record, 'Another report.');
  const mismatched = await f.cli(['--task-keys', other.key, '--raw'], { archive: other.record.agentId, mismatch: true });
  const otherFinal = mismatched.events.find(event => event.type === 'final');
  assert.equal(otherFinal?.submissionId, otherId);
  assert.equal(otherFinal?.reclaimed, undefined);
});

async function loginFixture(t, f, { enabled = true } = {}) {
  const proxy = await startLoopbackConnectProxy();
  t.after(proxy.close);
  const home = path.join(f.workspace, 'selected-home');
  const starts = [];
  const login = () => loginWithCliRoute({ target: 'codex', args: ['--device-auth'] }, {
    env: { CODEX_HOME: path.join(f.workspace, 'inherited-home'),
      CoDeX_HoMe: path.join(f.workspace, 'other-inherited-home'), https_proxy: 'http://127.0.0.1:8999' },
    load: async () => ({ workspace: f.workspace, codexHomes: [{ home, enabled, proxyPort: proxy.port }] }),
    findCli: async () => ({ command: 'fixture-codex', prefixArgs: ['fixture-wrapper'] }),
    spawnChild(command, args, { env }) {
      starts.push({ command, args, home: env.CODEX_HOME, proxy: env.HTTPS_PROXY, proxyLower: env.https_proxy,
        homeKeys: Object.keys(env).filter(key => /^CODEX_HOME$/i.test(key)) });
      const child = new EventEmitter();
      queueMicrotask(() => child.emit('exit', 0));
      return child;
    },
    write: () => {},
  });
  return { login, starts, home, proxyUrl: proxy.proxyUrl };
}

test('H4-01 Codex login uses the configured home and its verified proxy', async t => {
  const { login, starts, home, proxyUrl } = await loginFixture(t, await fixture(t));
  assert.equal(await login(), 0);
  assert.deepEqual(starts, [{ command: 'fixture-codex', args: ['fixture-wrapper', 'login', '--device-auth'],
    home, proxy: proxyUrl, proxyLower: proxyUrl, homeKeys: ['CODEX_HOME'] }]);
});

test('H4-01 Codex login does not spawn when the configured home is disabled', async t => {
  const { login, starts } = await loginFixture(t, await fixture(t), { enabled: false });
  await assert.rejects(login, { code: 'codex-cli-no-enabled-home' });
  assert.deepEqual(starts, []);
});
