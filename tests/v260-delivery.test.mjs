import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { access, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { createAgyCliBackend } from '../src/agy-cli-backend.mjs';
import { createScopedAgents } from '../src/scoped-agents.mjs';
import { RosterStore, submissionRef } from '../src/roster-store.mjs';
import { ownerIdForSource, TRUSTED_CALLER } from '../src/calling-context.mjs';
import { verifyManagedCaller } from '../src/managed-cli-policy.mjs';
import { stageTaskFailureNotice } from '../src/control-errors.mjs';

const exec = promisify(execFile);

async function fixture(t, backendAdapters) {
  const dir = await mkdtemp(path.join(tmpdir(), 'fa260-delivery-'));
  const config = { workspace: dir, stateDirectory: path.join(dir, 'state'), configFile: path.join(dir, 'config.json'),
    idleSessionCleanup: false, antigravityColdStartMonitor: false };
  const file = path.join(config.stateDirectory, 'roster.sqlite');
  const store = new RosterStore(file);
  const peer = new RosterStore(file);
  const conversationId = 'v260-delivery';
  const ownerId = ownerIdForSource('antigravity', conversationId);
  const owner = { ownerId, source: 'antigravity', conversationId, workspace: dir };
  const extra = { contract: '2.6', [TRUSTED_CALLER]: { source: 'antigravity', conversationId, workspace: dir } };
  store.saveOwner(owner);
  const service = createScopedAgents(config, { store, backendAdapters, startSharedMonitor: async () => true });
  const at = new Date().toISOString();
  function seed(name, { state = 'running', lifetime = 'persistent', parentAgentId, ownerId: recipient = ownerId,
    role, roleTier } = {}) {
    const requestId = 'request-' + name;
    const record = { name, agentId: 'agent-' + randomUUID(), ownerId: recipient, sessionId: 'session-' + name, parentAgentId,
      state, lifetime, role, roleTier, target: 'agy-cli', created: true, createdAt: at, workspace: dir,
      task: { taskId: 'task-' + randomUUID(), requestId, state, startedAt: at, answers: [], reports: [],
        dispatches: [{ requestId, kind: 'task', accepted: true }] } };
    store.insert(record);
    return { record, key: store.saveTaskKey(recipient, record.agentId, requestId, record.task.taskId) };
  }
  function complete(record, message) {
    const receipt = peer.submitParentMessage(record.agentId, { kind: 'report', final: true, message });
    const fresh = peer.get(record.agentId);
    fresh.state = 'delivery_pending';
    fresh.task.state = 'completed';
    peer.save(fresh);
    return receipt.submissionId;
  }
  t.after(async () => {
    await service.flushSettlements();
    peer.close();
    store.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 });
  });
  return { dir, config, file, store, peer, ownerId, extra, seed, complete, wait: service.wait, service };
}

async function invokeWaitCli(f, args, { preload, extra = f.extra } = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('FUTUREAIDE_')));
  const { stdout } = await exec(process.execPath, ['--no-warnings', ...(preload ? ['--import', preload] : []),
    'src/cli.mjs', 'wait', '--config', f.config.configFile, ...args], {
    cwd: new URL('../', import.meta.url), timeout: 10000, windowsHide: true,
    env: { ...env, CODEX_THREAD_ID: '', ANTIGRAVITY_CONVERSATION_ID: extra[TRUSTED_CALLER].conversationId,
      FUTUREAIDE_ROSTER_PATH: f.file },
  });
  return JSON.parse(stdout);
}

const cliWait = (f, ...args) => invokeWaitCli(f, ['--timeout', '0', ...args]);

function startCliWait(f, agentId, args) {
  const marker = path.join(f.dir, 'wait-entered');
  const source = `
    import { writeFileSync } from 'node:fs';
    import { RosterStore } from ${JSON.stringify(new URL('../src/roster-store.mjs', import.meta.url).href)};
    const read = RosterStore.prototype.submissionsInOrder;
    RosterStore.prototype.submissionsInOrder = function (...args) {
      if (args[0] === ${JSON.stringify(agentId)}) writeFileSync(${JSON.stringify(marker)}, '');
      return read.apply(this, args);
    };
  `;
  const preload = 'data:text/javascript;base64,' + Buffer.from(source).toString('base64');
  const result = invokeWaitCli(f, args, { preload });
  result.catch(() => {});
  async function entered() {
    for (let i = 0; i < 200; i++) {
      if (await access(marker).then(() => true, () => false)) return;
      await delay(20);
    }
    await access(marker);
  }
  return { result, entered };
}

function serviceWait(service, extra) {
  return async ({ name, timeout_seconds, ...args }) => {
    const names = typeof name === 'string' ? [name] : name;
    try {
      const result = await service.wait({ names, timeoutSeconds: timeout_seconds ?? 0, ...args }, extra);
      return { error: false, result };
    } catch (error) {
      return { error: true, result: { error } };
    }
  };
}

function finishTeam(f, count) {
  return Array.from({ length: count }, (_, index) => {
    const message = 'result-' + index;
    const member = f.seed('member-' + index);
    f.complete(member.record, message);
    return { ...member, message };
  });
}

test('v2.6 naked wait returns empty with a foreign task and settled idle member', async t => {
  const f = await fixture(t);
  f.seed('idle', { state: 'idle' });
  f.seed('foreign', { ownerId: 'other-owner' });
  const result = await f.wait({ timeoutSeconds: 0, barrier: 'all' }, f.extra);
  assert.equal(result.reason, 'empty');
  assert.deepEqual(result.items, []);
});

test('v2.6 compact wait preserves Unicode bodies and returns large finals together', async t => {
  const f = await fixture(t);
  const members = [6000, 20000, 24999, 25000, 25000].map((size, i) => ({
    ...f.seed('complete-' + i), message: Array.from('文\n"𠮷'.repeat(size)).slice(0, size).join(''),
  }));
  for (const member of members) f.complete(member.record, member.message);
  const result = await f.wait({ taskKeys: members.map(member => member.key), barrier: 'all', timeoutSeconds: 0 }, f.extra);
  for (const member of members) {
    const event = result.events.find(event => event.taskKey === member.key && event.type === 'final');
    assert.equal(event?.message, member.message);
    assert.ok(event.submissionRef);
  }
  assert.deepEqual((await f.wait({ timeoutSeconds: 0 }, f.extra)).events, []);
});

test('service and CLI waits share exact Unicode finals and a single publication across selectors', { timeout: 30000 }, async t => {
  for (const firstRead of ['service', 'CLI']) {
    const f = await fixture(t);
    await writeFile(f.config.configFile, JSON.stringify(f.config));
    const short = f.seed('short');
    const long = f.seed('long');
    const shortText = '𠮷'.repeat(24997) + '文\n\0';
    const longText = shortText + '🙂';
    const shortId = f.complete(short.record, shortText);
    const longId = f.complete(long.record, longText);
    const wait = serviceWait(f.service, f.extra);
    const serviceNames = () => wait({ name: ['short', 'long'] }).then(response => response.result.events);
    const serviceKeys = () => wait({ taskKeys: [short.key, long.key] }).then(response => response.result.events);
    const names = ['--names', 'short,long'];
    const keys = ['--task-keys', [short.key, long.key].join(',')];
    const rawKeys = () => cliWait(f, ...keys, '--raw').then(result => result.events);
    const modes = [serviceKeys, () => cliWait(f, ...names).then(result => result.results),
      () => cliWait(f, ...keys).then(result => result.results),
      () => cliWait(f, ...names, '--raw').then(result => result.events),
      () => cliWait(f, ...keys, '--follow-chain', '--raw').then(result => result.events)];
    let stablePath;
    for (const read of firstRead === 'service' ? [serviceNames, rawKeys, ...modes] : [rawKeys, serviceNames, ...modes]) {
      const events = await read();
      const inline = events?.find(event => event.taskKey === short.key && event.type === 'final');
      const file = events?.find(event => event.taskKey === long.key && event.type === 'final');
      assert.equal(inline?.message === shortText, true, `${firstRead} first: expected 25000 code points inline, got ${inline?.message?.length} UTF-16 units`);
      assert.equal(inline.submissionRef ?? inline.submission_ref, submissionRef(shortId));
      assert.equal(inline.reportFile, undefined);
      assert.ok(file?.reportFile, firstRead + ' first: expected a report file for 25001 code points');
      assert.equal(file.message, undefined);
      assert.equal(file.submissionRef ?? file.submission_ref, submissionRef(longId));
      assert.deepEqual(await readFile(file.reportFile), Buffer.from(longText));
      stablePath ??= file.reportFile;
      assert.equal(file.reportFile, stablePath);
      for (const [member, id] of [[short, shortId], [long, longId]]) {
        assert.equal(f.store.submissionForDelivery(id).delivery.pullAck.ownerId, f.ownerId);
        assert.equal(f.store.hasFinalDeliveryReceipt(member.record.agentId, f.ownerId, member.record.task.taskId), true);
      }
    }
    assert.deepEqual(await readdir(path.dirname(stablePath)), [path.basename(stablePath)]);
    const page = await f.service.readReport({ taskKey: short.key, submissionId: submissionRef(shortId), limit: 14 }, f.extra);
    assert.equal(page.text, shortText.slice(0, 14));
  }
});

test('CLI raw signs only after publication and reports genuine once reclamation on archived reads', { timeout: 30000 }, async t => {
  const destroyed = [];
  const f = await fixture(t, { 'agy-cli': record => ({
    ...createAgyCliBackend(record),
    async observe() {
      return { sessionId: record.sessionId, taskId: record.task.taskId, running: false, questions: [],
        tree: { settled: true, running: false, nodes: [{ sessionId: record.sessionId, status: 'idle' }] } };
    },
    async destroy() {
      destroyed.push(record.agentId);
      if (record.name === 'failed-cleanup') return { destroyed: false, message: 'Fixture cleanup failed' };
      return { destroyed: true, nativeSessionRetained: false };
    },
  }) });
  await writeFile(f.config.configFile, JSON.stringify(f.config));
  const member = f.seed('one-shot', { lifetime: 'once' });
  const body = '文🙂\n'.repeat(8334);
  const id = f.complete(member.record, body);
  const selectable = ['--task-keys', member.key, '--raw'];
  await assert.rejects(cliWait(f, ...selectable, '--conv', 'foreign'),
    error => /task-receipt-unavailable/.test(error.stderr + error.stdout));
  await assert.rejects(access(path.join(f.dir, 'reports')), { code: 'ENOENT' });
  const before = f.peer.get(member.record.agentId);
  before.state = before.task.state = 'running';
  assert.equal(f.peer.save(before), true);
  const pending = (await cliWait(f, ...selectable)).events.find(event => event.type === 'final');
  assert.equal(pending?.pendingRelease, true);
  assert.equal(pending.reportFile, undefined);
  assert.equal(pending.reclaimed, undefined);
  assert.equal(f.store.submissionForDelivery(id).delivery.state, 'pending');
  const finished = f.peer.get(member.record.agentId);
  finished.state = 'delivery_pending';
  finished.task.state = 'completed';
  assert.equal(f.peer.save(finished), true);
  const directory = path.join(f.dir, 'reports');
  await writeFile(directory, 'publication blocker');
  await assert.rejects(cliWait(f, ...selectable), error => /EEXIST|report directory/.test(error.stderr + error.stdout));
  assert.equal(f.store.submissionForDelivery(id).delivery.state, 'pending');
  await rm(directory);

  const agentDir = path.join(f.config.stateDirectory, 'scoped', f.ownerId, member.record.agentId);
  await mkdir(agentDir, { recursive: true });
  const marker = path.join(agentDir, 'local-artifact');
  await writeFile(marker, 'fixture');
  assert.equal(f.store.get(member.record.agentId).lifetime, 'once');
  // A settled result is the same monitor input the ordinary pull settlement consumes.
  function attachSettledResult(record, submissionId) {
    const ready = f.peer.get(record.agentId);
    ready.task.result = { state: 'completed' };
    ready.task.treeSettledConfirmed = true;
    ready.task.reports = [{ id: submissionId, final: true, sharedSubmission: submissionId, message: body,
      treeSettledConfirmed: true, delivery: { state: 'pending' } }];
    assert.equal(f.peer.save(ready), true);
  }
  attachSettledResult(member.record, id);
  const wait = serviceWait(f.service, f.extra);
  const signed = (await wait({ name: member.record.name })).result.events.find(event => event.type === 'final');
  assert.ok(signed?.reportFile);
  await f.service.flushSettlements();
  assert.deepEqual(destroyed, [member.record.agentId]);
  assert.equal(f.store.get(member.record.agentId), undefined);
  await assert.rejects(access(marker), { code: 'ENOENT' });
  const raw = await cliWait(f, ...selectable);
  const archived = raw.events.find(event => event.type === 'delivered');
  assert.equal(archived?.reclaimed, true);
  assert.equal(archived.delivery, 'delivered');
  assert.equal(archived.reportFile, signed.reportFile);
  assert.equal(archived.message, undefined);
  assert.deepEqual(await readFile(archived.reportFile), Buffer.from(body));
  assert.deepEqual((await cliWait(f, ...selectable, '--after', raw.nextCursor)).events, []);
  const legacyArgs = ['--keys', member.key, '--raw'];
  const legacy = await cliWait(f, ...legacyArgs);
  const legacyArchive = legacy.events.find(event => event.type === 'delivered');
  assert.equal(legacyArchive?.reportFile, signed.reportFile);
  assert.equal(legacyArchive.message, undefined);
  assert.equal(legacyArchive.truncated, undefined);
  assert.equal(legacyArchive.body.submissionId, id);
  assert.deepEqual((await cliWait(f, ...legacyArgs, '--after', legacy.nextCursor)).events, []);
  const compact = (await cliWait(f, '--task-keys', member.key)).results.find(event => event.type === 'delivered');
  assert.equal(compact?.reclaimed, true);
  assert.equal(compact.delivery, 'delivered');
  assert.equal(compact.reportFile, signed.reportFile);
  const publicArchive = (await wait({ taskKeys: [member.key] })).result.events.find(event => event.type === 'delivered');
  assert.equal(publicArchive?.reportFile, signed.reportFile);
  assert.deepEqual(await readdir(directory), [path.basename(signed.reportFile)]);

  const retained = f.seed('failed-cleanup', { lifetime: 'once' });
  const retainedId = f.complete(retained.record, body);
  attachSettledResult(retained.record, retainedId);
  const retainedFinal = (await wait({ name: retained.record.name })).result.events.find(event => event.type === 'final');
  assert.ok(retainedFinal?.reportFile);
  await f.service.flushSettlements();
  assert.deepEqual(destroyed, [member.record.agentId, retained.record.agentId]);
  assert.equal(f.store.get(retained.record.agentId).state, 'cleanup_failed');
  const cleanup = await cliWait(f, '--task-keys', retained.key, '--raw');
  assert.ok(cleanup.events.some(event => event.type === 'failed' && event.error?.message === 'Fixture cleanup failed'),
    JSON.stringify(cleanup.events));
  assert.ok(cleanup.events.every(event => event.reclaimed === undefined));

  const unmerged = f.seed('unmerged', { lifetime: 'once' });
  const unmergedId = f.complete(unmerged.record, body);
  const tree = f.peer.get(unmerged.record.agentId);
  tree.worktreePath = path.join(f.dir, 'unmerged-tree');
  await mkdir(tree.worktreePath);
  await writeFile(path.join(tree.worktreePath, 'unmerged-content'), 'keep');
  assert.equal(f.peer.save(tree), true);
  attachSettledResult(unmerged.record, unmergedId);
  const unmergedFinal = (await wait({ name: unmerged.record.name })).result.events.find(event => event.type === 'final');
  assert.ok(unmergedFinal?.reportFile);
  await f.service.flushSettlements();
  assert.equal(f.store.get(unmerged.record.agentId).unmergedWorktree, true);
  assert.equal(await readFile(path.join(tree.worktreePath, 'unmerged-content'), 'utf8'), 'keep');
  const signedUnmerged = (await cliWait(f, '--task-keys', unmerged.key)).results.find(event => event.type === 'final');
  assert.equal(signedUnmerged?.reportFile, unmergedFinal.reportFile);
  assert.equal(signedUnmerged.delivery, undefined);
  assert.equal(signedUnmerged.reclaimed, undefined);
  assert.equal(f.store.submissionForDelivery(unmergedId).delivery.state, 'delivered');
});

test('compact CLI claims a backlog of 101 finals and raw can still resume a small cursor', async t => {
  const f = await fixture(t);
  await writeFile(f.config.configFile, JSON.stringify(f.config));
  const members = finishTeam(f, 101);
  await assert.rejects(f.wait({ timeoutSeconds: 0, taskKeys: members.map(member => member.key) }, f.extra),
    { code: 'invalid-arguments' });
  const result = await cliWait(f);
  assert.equal('nextCursor' in result, false);
  assert.deepEqual(result.results.map(item => item.message).sort(), members.map(member => member.message).sort());
  assert.deepEqual((await cliWait(f)).results ?? [], []);
  const { record } = f.seed('raw-cursor');
  f.peer.submitParentMessage(record.agentId, { kind: 'ask', message: 'Raw question' });
  const page = await cliWait(f, '--raw');
  assert.equal(page.events[0]?.message, 'Raw question');
  assert.ok(page.nextCursor);
  assert.deepEqual((await cliWait(f, '--raw', '--after', page.nextCursor)).events, []);
});

test('raw CLI resumes its original rounds, adds newly available rounds and acknowledges visible pages', async t => {
  const f = await fixture(t);
  await writeFile(f.config.configFile, JSON.stringify(f.config));
  const members = finishTeam(f, 64);
  const first = await cliWait(f, '--raw');
  assert.ok(first.nextCursor?.length <= 20000);
  assert.ok(first.events.length > 0 && first.events.length < members.length);
  const debt = () => members.reduce((sum, { record }) => sum + f.store.submissionDebt(record.agentId), 0);
  assert.equal(debt(), members.length - first.events.length);
  const late = f.seed('added-after-cursor');
  f.complete(late.record, 'Newly available final');
  const next = await cliWait(f, '--raw', '--after', first.nextCursor);
  const returned = [...first.events, ...next.events].map(event => event.taskKey).sort();
  assert.deepEqual(returned, [...members, late].map(member => member.key).sort());
  assert.equal(debt(), 0);
  assert.equal(f.store.submissionDebt(late.record.agentId), 0);
});

test('an implicit service wait returns 64 finals and can resume its signed cursor', async t => {
  const f = await fixture(t);
  const members = finishTeam(f, 63);
  const long = f.seed('large-final');
  const body = '文🙂'.repeat(12501);
  f.complete(long.record, body);
  members.push(long);
  const wait = serviceWait(f.service, f.extra);
  const page = await wait({});
  assert.equal(page.error, false, JSON.stringify(page.result.error));
  assert.ok(page.result.nextCursor?.startsWith('_') && page.result.nextCursor.length <= 20000);
  const file = page.result.events.find(event => event.taskKey === long.key)?.reportFile;
  assert.ok(file);
  assert.deepEqual(await readFile(file), Buffer.from(body));
  assert.deepEqual(page.result.events.map(event => event.taskKey).sort(), members.map(member => member.key).sort());
  const cursor = page.result.nextCursor;
  const tampered = await wait({ after: cursor.slice(0, -1) + (cursor.endsWith('A') ? 'B' : 'A') });
  assert.equal(tampered.result.error?.code, 'invalid-cursor');
  const resumed = await wait({ after: cursor });
  assert.equal(resumed.error, false, JSON.stringify(resumed.result.error));
  assert.deepEqual(resumed.result.events, []);
});

test('service and CLI raw any deliver the durable failure before and after restart', { timeout: 30000 }, async t => {
  const failure = { code: 'codex-turn-worker-lost', message: 'The turn record could not be recovered.' };
  const backendAdapters = { 'agy-cli': record => ({
    ...createAgyCliBackend(record),
    async models() {
      const model = { provider: 'google', model: 'fixture-model' };
      return { default: model, groups: [{ id: 'google', provider: 'google', models: [model] }] };
    },
    async model() { return undefined; },
  }) };
  for (const transport of ['service', 'CLI']) {
    const f = await fixture(t, backendAdapters);
    const member = f.seed('member');
    const other = f.seed('still-running');
    const selector = { name: member.record.name, barrier: 'any' };
    const args = ['--names', member.record.name, '--barrier', 'any', '--raw'];
    let entered;
    const waiting = new Promise(resolve => { entered = resolve; });
    const read = f.store.submissionsInOrder.bind(f.store);
    f.store.submissionsInOrder = (...input) => {
      if (input[0] === member.record.agentId) entered();
      return read(...input);
    };
    const wait = serviceWait(f.service, f.extra);
    await writeFile(f.config.configFile, JSON.stringify(f.config));
    const cli = transport === 'CLI' ? startCliWait(f, member.record.agentId, ['--timeout', '5', ...args]) : undefined;
    const pending = cli?.result ?? wait({ ...selector, timeout_seconds: 5 }).then(response => response.result);
    pending.catch(() => {});
    if (cli) await cli.entered();
    else await Promise.race([waiting, pending.then(() => assert.fail('Service returned before reading the active round'))]);
    const failedAt = performance.now();
    const failed = f.peer.get(member.record.agentId);
    failed.state = failed.task.state = failed.task.dispatches[0].state = 'failed';
    failed.task.failure = failed.error = failure;
    stageTaskFailureNotice(failed, failure, 'CLI');
    assert.equal(f.peer.save(failed), true);
    const first = await pending;
    assert.ok(performance.now() - failedAt < 1500, transport + ' should wake while the other member is still running');
    function assertFailure(result, key) {
      assert.equal(result.timedOut, false, JSON.stringify(result));
      assert.deepEqual(result.events.map(event => [event.name, event.type, event.taskKey, event.error?.code, event.error?.message]),
        [[member.record.name, 'failed', key, failure.code, failure.message]]);
    }
    assertFailure(first, member.key);
    assert.equal(f.store.get(failed.agentId).task.reports.find(report => report.failure)?.delivery.state, 'delivered');
    assert.equal(f.store.get(other.record.agentId).state, 'running');

    const reopened = new RosterStore(f.file);
    try {
      const service = createScopedAgents(f.config, { store: reopened, backendAdapters, startSharedMonitor: async () => true });
      const restarted = serviceWait(service, f.extra);
      const poll = (after, byKey = false) => transport === 'service'
        ? restarted({ ...(byKey ? { taskKeys: [member.key], barrier: 'any' } : selector), ...(after ? { after } : {}) }).then(response => response.result)
        : cliWait(f, ...(byKey ? ['--task-keys', member.key, '--barrier', 'any', '--raw'] : args), ...(after ? ['--after', after] : []));
      assert.deepEqual((await poll(first.nextCursor)).events, []);
      assertFailure(await poll(), member.key);
      const foreign = { ...f.extra, [TRUSTED_CALLER]: { ...f.extra[TRUSTED_CALLER], conversationId: 'foreign' } };
      const denied = serviceWait(service, foreign);
      assert.equal((await denied({ taskKeys: [member.key] })).result.error?.code, 'task-receipt-unavailable');
      await assert.rejects(invokeWaitCli(f, ['--timeout', '0', '--conv', 'foreign',
        '--task-keys', member.key, '--barrier', 'any', '--raw'], { extra: foreign }),
        error => /task-receipt-unavailable/.test(error.stderr + error.stdout));

      const receipt = await service.send({ name: member.record.name, message: 'Continue the same member' }, f.extra);
      assert.ok(receipt.wakeCmd, JSON.stringify(receipt));
      const next = f.peer.get(member.record.agentId);
      assert.notEqual(next.task.taskId, failed.task.taskId);
      assert.notEqual(receipt.taskKey, member.key);
      assertFailure(await poll(undefined, true), member.key);
      assert.deepEqual((await poll()).events, []);
      next.state = next.task.state = 'failed';
      next.task.failure = next.error = failure;
      stageTaskFailureNotice(next, failure, 'CLI');
      assert.equal(f.peer.save(next), true);
      assertFailure(await poll(), receipt.taskKey);
      const [command, ...wakeArgs] = receipt.wakeCmd.split(' ');
      assert.equal(command, 'fac-wait');
      const implicitArgs = [...wakeArgs, '--barrier', 'any', '--raw'];
      const wake = await cliWait(f, ...implicitArgs);
      assert.deepEqual(wake.events, []);
      assert.deepEqual((await cliWait(f, ...implicitArgs, '--after', wake.nextCursor)).events, []);

      const explicitArgs = ['--task-keys', receipt.taskKey, '--barrier', 'any', '--raw'];
      const reread = await cliWait(f, ...explicitArgs);
      assertFailure(reread, receipt.taskKey);
      assert.deepEqual((await cliWait(f, ...explicitArgs, '--after', reread.nextCursor)).events, []);
    } finally { reopened.close(); }
  }
});

test('CLI wait without --timeout survives the admission clock and returns the worker failure', { timeout: 15000 }, async t => {
  const f = await fixture(t);
  await writeFile(f.config.configFile, JSON.stringify(f.config));
  const { record, key } = f.seed('finite-turn');
  Object.assign(record.task.dispatches[0], {
    admittedAt: new Date(Date.now() - 60_000).toISOString(), timeoutMs: 1000, state: 'running',
  });
  assert.equal(f.peer.save(record), true);
  const args = ['--task-keys', key, '--barrier', 'any', '--raw'];
  const wait = startCliWait(f, record.agentId, args);
  await wait.entered();
  const explicit = await invokeWaitCli(f, [...args, '--timeout', '1']);
  assert.equal(explicit.timedOut, true);
  assert.deepEqual(explicit.events, []);
  const failed = f.peer.get(record.agentId);
  failed.state = failed.task.state = 'failed';
  failed.task.failure = { code: 'turn-timeout', message: 'Worker reported inactivity.' };
  assert.equal(f.peer.save(failed), true);
  const result = await wait.result;
  assert.equal(result.timedOut, false, JSON.stringify(result));
  assert.equal(result.events.find(event => event.type === 'failed')?.error.code, 'turn-timeout');
});

test('service and CLI waits resolve name arrays in the caller’s roster', async t => {
  const f = await fixture(t);
  const wait = serviceWait(f.service, f.extra);
  assert.deepEqual((await wait({})).result.events, []);
  const members = finishTeam(f, 50);
  const names = members.map(member => member.record.name);
  for (const [count, barrier, timeout_seconds] of [
    [2, 'all', undefined], [3, 'any', 45], [7, 'all', undefined],
    [1, 'all', 0], [50, 'all', 0],
  ]) {
    await t.test(`name array with ${count} strings, barrier ${barrier}`, async () => {
      const response = await wait({ name: names.slice(0, count), barrier, timeout_seconds });
      assert.equal(response.error, false, JSON.stringify(response.result.error));
      assert.equal(response.result.timedOut, false);
      assert.deepEqual(response.result.events.map(event => event.taskKey).sort(),
        members.slice(0, count).map(member => member.key).sort());
    });
  }
  const scalar = await wait({ name: names[0] });
  assert.equal(scalar.error, false, JSON.stringify(scalar.result.error));
  assert.equal(scalar.result.events[0]?.taskKey, members[0].key);
  for (const args of [
    { name: [names[0], names[0]] }, { name: [] }, { name: [[names[0]]] },
    { name: [names[0]], taskKeys: [members[0].key] },
  ]) {
    const invalid = await wait(args);
    assert.equal(invalid.error, true, JSON.stringify(args));
    assert.equal(invalid.result.error?.code, 'invalid-arguments');
  }
  await writeFile(f.config.configFile, JSON.stringify(f.config));
  const selected = members.slice(0, 3);
  for (const args of [['--names', JSON.stringify(names.slice(0, 3))], ['--task-keys', selected.map(member => member.key).join(',')]]) {
    const result = await cliWait(f, ...args, '--raw', '--barrier', 'all');
    assert.deepEqual(result.events.filter(event => event.final).map(event => event.taskKey).sort(),
      selected.map(member => member.key).sort());
  }
});

test('a legacy final with a truncated SQLite TEXT value publishes its full saved report', async t => {
  const f = await fixture(t);
  const { record, key } = f.seed('legacy-nul');
  const body = 'A\u0000' + '𠮷'.repeat(24999);
  const id = f.complete(record, body);
  const fresh = f.peer.get(record.agentId);
  fresh.task.reports.push({ id: submissionRef(id), taskId: fresh.task.taskId, final: true, message: body,
    sharedSubmission: id, treeSettledConfirmed: true, delivery: { state: 'pull_ready' } });
  assert.equal(f.peer.save(fresh), true);
  f.peer.db.prepare('DELETE FROM report_bodies WHERE submission=?').run(id);
  assert.equal(f.store.submissionsInOrder(record.agentId, record.task.taskId)[0].message, 'A');
  const { events: [event] } = await f.wait({ timeoutSeconds: 0 }, f.extra);
  assert.ok(event?.reportFile);
  assert.equal(await readFile(event.reportFile, 'utf8'), body);
  assert.equal(event.submissionRef, submissionRef(id));
  assert.equal(event.taskKey, key);
  assert.deepEqual((await f.wait({ timeoutSeconds: 0 }, f.extra)).events, []);
});

test('v2.6 publishes one exact Markdown file and a failed publication leaves the report claimable', async t => {
  const f = await fixture(t);
  const { record, key } = f.seed('../unsafe');
  const body = '𠮷'.repeat(25000) + '\n';
  const id = f.complete(record, body);
  const blocked = path.join(f.dir, 'reports');
  await writeFile(blocked, 'blocked');
  await assert.rejects(f.wait({ taskKeys: [key], timeoutSeconds: 0 }, f.extra));
  assert.equal(f.store.submissionsInOrder(record.agentId, record.task.taskId)[0].delivery.state, 'pending');
  await rm(blocked);
  const args = { taskKeys: [key], timeoutSeconds: 0 };
  const first = (await f.wait(args, f.extra)).events[0];
  const retry = (await f.wait(args, f.extra)).events[0];
  assert.equal(first.reportFile, retry.reportFile);
  assert.equal(path.dirname(first.reportFile), blocked);
  assert.equal(first.submissionRef, submissionRef(id));
  assert.equal(await readFile(first.reportFile, 'utf8'), body);
});

test('a partial file write removes its temporary file and leaves both finals claimable', async t => {
  const f = await fixture(t);
  const short = f.seed('partial-write-short');
  const long = f.seed('partial-write-long');
  const body = '𠮷'.repeat(25001);
  f.complete(short.record, 'short report');
  f.complete(long.record, body);
  const directory = path.join(f.dir, 'reports');
  const writeFileSync = fs.writeFileSync;
  fs.writeFileSync = (file, bytes, options) => {
    if (typeof file === 'string' && path.dirname(file) === directory && path.basename(file).startsWith('.report-')) {
      writeFileSync(file, bytes.subarray(0, 8192), options);
      throw Object.assign(new Error('Injected partial report write'), { code: 'ENOSPC' });
    }
    return writeFileSync(file, bytes, options);
  };
  syncBuiltinESMExports();
  try {
    await assert.rejects(f.wait({ timeoutSeconds: 0 }, f.extra), { code: 'ENOSPC' });
  } finally {
    fs.writeFileSync = writeFileSync;
    syncBuiltinESMExports();
  }
  assert.deepEqual(await readdir(directory), []);
  for (const { record } of [short, long]) assert.equal(f.store.submissionDebt(record.agentId), 1);
  const { events } = await f.wait({ timeoutSeconds: 0 }, f.extra);
  assert.equal(events.length, 2);
  assert.equal(events.find(event => event.taskKey === short.key)?.message, 'short report');
  const file = events.find(event => event.taskKey === long.key)?.reportFile;
  assert.equal(await readFile(file, 'utf8'), body);
  assert.deepEqual(await readdir(directory), [path.basename(file)]);
});

test('production progress stays in report history with no debt or wait event', async t => {
  const f = await fixture(t);
  const { record, key } = f.seed('progress');
  for (const message of ['first milestone', 'latest milestone']) {
    assert.equal(f.peer.submitParentMessage(record.agentId, { kind: 'report', message }).silent, true);
  }
  const [first] = f.store.submissionsInOrder(record.agentId, record.task.taskId);
  const { record: sibling } = f.seed('other-progress');
  const changes = f.store.changed();
  const delivered = { state: 'delivered' };
  const matching = f.store.get(record.agentId);
  matching.error = { code: 'should-not-save-mirror' };
  const ack = { expected: first.deliveryVersion, acknowledge: true };
  assert.equal(f.store.saveSubmissionDelivery(first.id, delivered), true);
  assert.equal(f.store.saveSubmissionDelivery(first.id, first.delivery, { ...ack, record: matching }), true);
  assert.equal(f.store.saveSubmissionDelivery(first.id, delivered, { ...ack, record: sibling }), false);
  assert.equal(f.store.saveSubmissionDelivery(first.id, delivered, { expected: null }), false);
  assert.equal(f.store.saveSubmissionDelivery(first.id, { ...delivered, id: 'other-notice' }, ack), false);
  assert.equal(f.store.saveSubmissionDelivery(first.id, { ...delivered, recipient: 'other-owner' }, ack), false);
  for (const state of ['pending', 'blocked']) {
    assert.equal(f.store.saveSubmissionDelivery(first.id, { state }, ack), false);
  }
  assert.equal(f.store.changed(), changes);
  assert.deepEqual(f.peer.submissionsInOrder(record.agentId, record.task.taskId)[0], first);
  assert.equal(f.store.submissionDebt(record.agentId), 0);
  assert.deepEqual(f.store.submissionsInOrder(record.agentId, record.task.taskId).map(row => row.message),
    ['first milestone', 'latest milestone']);
  for (const raw of [false, true]) {
    const result = await f.wait({ taskKeys: [key], raw, timeoutSeconds: 0.03 }, f.extra);
    assert.equal(result.timedOut, true);
    assert.deepEqual(result.events, []);
  }
});

test('CLI --reports wakes for one new FAC_report, stays in flight, and preserves the final', async t => {
  const f = await fixture(t);
  await writeFile(f.config.configFile, JSON.stringify(f.config));
  const { record, key } = f.seed('building');
  const sibling = f.seed('sibling');
  const args = ['--task-keys', [key, sibling.key].join(','), '--barrier', 'any', '--reports'];
  const waiting = startCliWait(f, record.agentId, [...args, '--timeout', '5']);
  await waiting.entered();
  const receipt = f.peer.submitParentMessage(record.agentId, { kind: 'report', message: 'package A ready', final: false });
  assert.equal(receipt.silent, true);
  const progress = await waiting.result;
  assert.deepEqual(progress, { done: false, timedOut: false, results: [
    { name: record.name, taskKey: key, type: 'report', final: false, message: 'package A ready' },
  ] });
  assert.equal(f.store.get(record.agentId).state, 'running');
  assert.equal(f.store.submissionDebt(record.agentId), 0);
  const second = await cliWait(f, ...args);
  assert.equal(second.timedOut, true);
  assert.equal(second.results.some(row => row.type === 'report'), false);
  f.complete(record, 'finished A');
  const last = await cliWait(f, ...args);
  assert.equal(last.done, true);
  assert.deepEqual(last.results.map(row => [row.type, row.final, row.message]), [['final', true, 'finished A']]);
  assert.equal(f.store.get(sibling.record.agentId).state, 'running');
});

test('CLI wakeCmd --reports is opt-in and ignores older input, finished rounds and foreign readers', async t => {
  const f = await fixture(t);
  await writeFile(f.config.configFile, JSON.stringify(f.config));
  const { record, key } = f.seed('active');
  const progress = message => f.peer.submitParentMessage(record.agentId, { kind: 'report', final: false, message });
  progress('before new input');
  const supplement = f.store.saveTaskKey(f.ownerId, record.agentId, 'next-input', record.task.taskId);
  progress('本轮进度'.repeat(200));
  assert.equal((await cliWait(f, '--task-keys', key)).timedOut, true);
  assert.equal((await cliWait(f, '--task-keys', key, '--raw')).timedOut, true);
  await assert.rejects(cliWait(f, '--conv', 'foreign', '--task-keys', key, '--reports'));
  for (const legacy of ['--raw', '--follow-chain']) {
    await assert.rejects(cliWait(f, '--task-keys', key, '--reports', legacy),
      error => /invalid-arguments/.test(error.stdout + error.stderr));
  }
  const selected = await cliWait(f, '--task-keys', supplement, '--reports');
  assert.deepEqual(selected.results.map(row => row.message), ['本轮进度'.repeat(125) + '…']);
  f.seed('other');
  const implicit = await cliWait(f, '--reports');
  assert.equal(implicit.done, false);
  assert.deepEqual(implicit.results.map(row => row.message), ['before new input']);
  assert.equal((await cliWait(f, '--reports')).timedOut, true);
  progress('now superseded');
  f.complete(record, 'ready');
  const last = await cliWait(f, '--reports', '--task-keys', key);
  assert.deepEqual(last.results.map(row => row.message), ['ready']);
  assert.equal(last.done, true);
});

test('concurrent CLI --reports claims a progress submission once and the losing waiter times out', async t => {
  const f = await fixture(t);
  await writeFile(f.config.configFile, JSON.stringify(f.config));
  const { record, key } = f.seed('race');
  f.peer.submitParentMessage(record.agentId, { kind: 'report', final: false, message: 'unlock once' });
  const args = ['--reports', '--task-keys', key, '--barrier', 'any'];
  // Hold each real CLI process after its first read so both see the same unread submission.
  const contender = index => {
    const source = `
      import { existsSync, writeFileSync } from 'node:fs';
      import { RosterStore } from ${JSON.stringify(new URL('../src/roster-store.mjs', import.meta.url).href)};
      const read = RosterStore.prototype.submissionsInOrder;
      RosterStore.prototype.submissionsInOrder = function (...args) {
        const snapshot = read.apply(this, args);
        if (args[0] !== ${JSON.stringify(record.agentId)}) return snapshot;
        RosterStore.prototype.submissionsInOrder = read;
        writeFileSync(${JSON.stringify(path.join(f.dir, 'reader-' + index))}, '');
        const until = Date.now() + 5000;
        while (!existsSync(${JSON.stringify(path.join(f.dir, 'reader-' + (1 - index)))})) {
          if (Date.now() > until) throw Error('Second wait did not take its snapshot');
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
        }
        return snapshot;
      };
    `;
    return invokeWaitCli(f, [...args, '--timeout', '0'], {
      preload: 'data:text/javascript;base64,' + Buffer.from(source).toString('base64'),
    });
  };
  const replies = await Promise.all([contender(0), contender(1)]);
  assert.equal(replies.filter(reply => reply.timedOut).length, 1);
  assert.deepEqual(replies.flatMap(reply => reply.results.filter(row => row.type === 'report').map(row => row.message)),
    ['unlock once']);
  assert.equal(f.peer.submissionDebt(record.agentId), 0);
  assert.equal(f.peer.submissionsInOrder(record.agentId, record.task.taskId)[0].delivery.silent, true);
});

test('fatal failure on another connection interrupts an all barrier while its subtree runs', async t => {
  const f = await fixture(t);
  const stalled = f.seed('stalled', { lifetime: 'once' });
  const ongoing = f.seed('ongoing');
  const child = f.seed('child', { parentAgentId: stalled.record.agentId });
  const observed = f.peer.get(child.record.agentId);
  observed.observation = { sessionId: observed.sessionId, taskId: observed.task.taskId, running: true };
  assert.equal(f.peer.save(observed), true);
  const args = { taskKeys: [stalled.key, ongoing.key], barrier: 'all' };
  const pending = f.wait({ ...args, timeoutSeconds: 30 }, { ...f.extra, signal: AbortSignal.timeout(2000) });
  const error = { code: 'quota-exhausted', message: 'Quota exhausted', lastActivity: 'Reading test output' };
  const failed = f.peer.get(stalled.record.agentId);
  failed.state = failed.task.state = 'failed';
  failed.error = failed.task.error = error;
  assert.equal(f.peer.save(failed), true);
  const result = await pending;
  assert.equal(result.timedOut, false);
  const event = result.events.find(event => event.type === 'failed');
  assert.equal(event.taskKey, stalled.key);
  assert.deepEqual(event.error, { ...error, action: 'Run the task again.' });
  assert.equal(f.store.get(child.record.agentId).observation.running, true);
  assert.equal(f.store.get(ongoing.record.agentId).state, 'running');
});

test('a stale running child in the parent tree does not delay or repeat its failure', async t => {
  const f = await fixture(t, { 'agy-cli': record => ({
    ...createAgyCliBackend(record),
    async observe() {
      return { sessionId: record.sessionId, taskId: record.task.taskId, running: false, questions: [], reports: [],
        tree: { running: false, settled: true, nodes: [{ sessionId: record.sessionId, status: 'idle' }] } };
    },
    async turn() { return { state: 'running', correlation: 'request-id' }; },
  }) });
  const parent = f.seed('failed-parent');
  const other = f.seed('unrelated');
  const child = f.seed('managed-child', { parentAgentId: parent.record.agentId });
  const running = f.peer.get(child.record.agentId);
  running.observation = { sessionId: running.sessionId, taskId: running.task.taskId, running: true,
    tree: { running: true, settled: false, nodes: [{ sessionId: running.sessionId, status: 'running' }] } };
  assert.equal(f.peer.save(running), true);
  const initial = f.peer.get(parent.record.agentId);
  Object.assign(initial.task, { reportProtocol: 1, treeProtocol: 1 });
  initial.task.dispatches[0].state = 'running';
  assert.equal(f.peer.save(initial), true);
  await f.service.poll(parent.record.agentId);
  const parentCachedChild = () => f.peer.get(parent.record.agentId).observation.tree.nodes
    .find(node => node.backendKey === child.record.agentId);
  assert.equal(parentCachedChild()?.status, 'running');

  const failed = f.peer.get(parent.record.agentId);
  failed.state = failed.task.state = failed.task.dispatches[0].state = 'failed';
  failed.error = failed.task.error = { code: 'turn-failed', message: 'Parent worker exited' };
  assert.equal(f.peer.save(failed), true);
  const args = { taskKeys: [parent.key, other.key], barrier: 'all' };
  const result = await f.wait({ ...args, timeoutSeconds: 0 }, f.extra);
  assert.equal(result.timedOut, false);
  assert.deepEqual(result.events.map(event => [event.taskKey, event.type, event.error]),
    [[parent.key, 'failed', { ...failed.error, action: 'Resume the member to retry.' }]]);
  assert.equal(f.store.get(child.record.agentId).observation.running, true);

  const stopped = f.peer.get(child.record.agentId);
  stopped.state = stopped.task.state = stopped.task.dispatches[0].state = 'failed';
  stopped.observation = { sessionId: stopped.sessionId, taskId: stopped.task.taskId, running: false,
    tree: { running: false, settled: true, nodes: [{ sessionId: stopped.sessionId, status: 'idle' }] } };
  assert.equal(f.peer.save(stopped), true);
  assert.equal(parentCachedChild().status, 'running');
  const repeated = await f.wait({ ...args, after: result.nextCursor, timeoutSeconds: 0 }, f.extra);
  assert.deepEqual(repeated.events, []);
});

test('naked parallel waits claim ready results once, including new rounds', async t => {
  for (const raw of [true, false]) {
    await t.test(raw ? 'raw readers can both see the question' : 'compact delivers the question once', async t => {
      const f = await fixture(t);
      const a = f.seed('once-claim');
      const b = f.seed('remaining');
      f.complete(a.record, 'Final A');
      const taskChainKey = f.store.taskChainKey.bind(f.store);
      let selected = 0;
      const frozen = Promise.withResolvers();
      t.mock.method(f.store, 'taskChainKey', (agentId, taskId) => {
        const key = taskChainKey(agentId, taskId);
        if (agentId === b.record.agentId && ++selected === 2) frozen.resolve();
        return key;
      });
      const args = { timeoutSeconds: 2, raw };
      const waits = [f.wait(args, f.extra), f.wait(args, f.extra)];
      await Promise.race([frozen.promise, Promise.race(waits).then(() => assert.fail('Both waits must select the active round'))]);
      const c = f.seed('new-after-start');
      f.complete(c.record, 'Newly available final');
      const question = f.peer.submitParentMessage(b.record.agentId, { kind: 'ask', message: 'Question B?' });
      const results = await Promise.all(waits);
      const events = results.flatMap(result => result.events);
      assert.equal(events.filter(event => event.message === 'Final A').length, 1);
      assert.equal(events.filter(event => event.taskKey === c.key).length, 1);
      const receivedQuestion = result => result.events.some(event => event.questionId === submissionRef(question.submissionId));
      if (raw) assert.ok(results.every(receivedQuestion));
      if (!raw) {
        assert.equal(results.filter(receivedQuestion).length, 1);
        const remaining = results.find(result => !receivedQuestion(result));
        assert.equal(remaining.timedOut, true);
        assert.deepEqual(remaining.events, []);
        assert.equal(f.store.submissionForDelivery(question.submissionId).delivery.state, 'delivered');
      }
      const delivered = results.find(receivedQuestion);
      const resumed = await f.wait({ timeoutSeconds: 0, raw, after: delivered.nextCursor }, f.extra);
      assert.deepEqual(resumed.events, []);
      assert.equal(f.store.submissionDebt(c.record.agentId), 0);
    });
  }
});

test('raw wait retains legacy ask pagination and signs the visible page only', async t => {
  const f = await fixture(t);
  const names = ['first', 'second', 'third', 'fourth', 'fifth', 'sixth'];
  const keys = names.map(name => {
    const { key, record } = f.seed(name);
    f.peer.submitParentMessage(record.agentId, { kind: 'ask', message: name + '?'.repeat(3990) });
    return key;
  });
  const args = { taskKeys: keys, surface: 'v2.5', raw: true, timeoutSeconds: 0 };
  const page = await f.wait(args, f.extra);
  assert.ok(page.events.length > 0 && page.events.length < names.length);
  assert.equal(f.store.db.prepare("SELECT count(*) AS n FROM submissions WHERE state='consumed'").get().n, page.events.length);
  const next = await f.wait({ ...args, after: page.nextCursor }, f.extra);
  assert.equal(next.events.length + page.events.length, names.length);
  assert.equal(f.store.db.prepare("SELECT count(*) AS n FROM submissions WHERE state='consumed'").get().n, names.length);
});

test('archive keeps the latest report and original references after once deletion', async t => {
  const f = await fixture(t);
  const { record, key } = f.seed('archived', { lifetime: 'once' });
  const progress = f.store.submitParentMessage(record.agentId, { kind: 'report', message: 'Progress' });
  const body = '𠮷"\n'.repeat(4000);
  const id = f.complete(record, body);
  f.store.saveAgentStub({ ...record, rootOwnerId: f.ownerId, agentPath: record.name });
  f.store.remove(f.store.get(record.agentId), { deliveredReceipt: true });
  const [member] = f.store.archivedReportMembers(f.ownerId);
  assert.equal(member.name, record.name);
  assert.equal(member.taskKey, key);
  assert.deepEqual(f.store.reportCatalog(f.ownerId, key), [
    { submission_ref: submissionRef(progress.submissionId), final: false, characters: 8 },
    { submission_ref: submissionRef(id), final: true, characters: 12000 },
  ]);
  assert.equal((await f.service.readReport({ taskKey: key }, f.extra)).text, body);
  const page = await f.service.readReport({ taskKey: key, submissionId: submissionRef(id), limit: 14 }, f.extra);
  assert.equal(page.text, body.slice(0, 14));
  const outsider = { ...f.extra, [TRUSTED_CALLER]: { ...f.extra[TRUSTED_CALLER], conversationId: 'foreign' } };
  await assert.rejects(f.service.readReport({ taskKey: key }, outsider));
});

test('the latest live and archived report can be a native final from the same millisecond as progress', async t => {
  const f = await fixture(t);
  const { record, key } = f.seed('mixed-reports', { lifetime: 'once' });
  const progress = f.peer.submitParentMessage(record.agentId, { kind: 'report', message: 'earlier progress' });
  const [row] = f.store.submissionsInOrder(record.agentId, record.task.taskId);
  const createdAt = row.created;
  const final = { id: 'native-final', taskId: record.task.taskId, message: 'later native final', final: true, createdAt,
    treeSettledConfirmed: true, delivery: { state: 'delivered', deliveredAt: createdAt } };
  const fresh = f.store.get(record.agentId);
  fresh.task.reports.push(final);
  fresh.task.state = 'completed';
  fresh.state = 'idle';
  assert.equal(f.store.save(fresh), true);
  assert.equal(f.store.saveReportBody({ ownerId: f.ownerId, agentId: record.agentId, taskId: record.task.taskId,
    submissionId: final.id, body: final.message, created: createdAt }), true);
  const explicit = await f.service.readReport({ taskKey: key, submissionId: submissionRef(final.id) }, f.extra);
  assert.equal(explicit.text, final.message);
  const order = () => f.store.reportCatalog(f.ownerId, key).map(item => item.submission_ref);
  const expected = [submissionRef(progress.submissionId), submissionRef(final.id)];
  assert.deepEqual(order(), expected);
  assert.equal((await f.service.readReport({ taskKey: key }, f.extra)).text, final.message);
  f.store.saveAgentStub({ ...record, rootOwnerId: f.ownerId, agentPath: record.name });
  f.store.remove(f.store.get(record.agentId), { deliveredReceipt: true });
  assert.deepEqual(order(), expected);
  assert.equal((await f.service.readReport({ taskKey: key }, f.extra)).text, final.message);
});

test('one managed wait claims a current parent answer, which then clears the final gate', async t => {
  const f = await fixture(t);
  const { record: lead } = f.seed('lead', { role: '领队', roleTier: 'lead' });
  const child = f.seed('lead-child', { parentAgentId: lead.agentId });
  const explicit = f.peer.submitParentMessage(lead.agentId, { kind: 'ask', message: 'What should I use?' });
  const binding = { agentId: lead.agentId, ownerId: lead.ownerId, taskId: lead.task.taskId, requestId: lead.task.requestId,
    target: lead.target, workspace: lead.workspace, role: lead.role };
  const extra = { ...f.extra, [TRUSTED_CALLER]: verifyManagedCaller(f.store, binding) };
  const reportFinal = () => f.peer.submitParentMessage(lead.agentId,
    { kind: 'report', final: true, message: 'Final after answer' }, binding);
  assert.throws(reportFinal, { code: 'question-unanswered' });
  const waits = Promise.all([f.wait({ timeoutSeconds: 0.75 }, extra), f.wait({ timeoutSeconds: 0.75 }, extra)]);
  await new Promise(resolve => setTimeout(resolve, 20));
  const answered = f.peer.get(lead.agentId);
  answered.task.answers.push({ answerId: 'answer-test', questionIds: [submissionRef(explicit.submissionId)],
    message: 'Use the prior sample', continuation: 'Parent answer:\nUse the prior sample' });
  assert.ok(f.peer.saveAnswerWithTaskKey(answered, 'answer-test'));
  assert.throws(reportFinal, { code: 'answer-undelivered' });
  const stale = f.store.get(lead.agentId);
  const results = await waits;
  assert.equal(f.store.parentAnswers({ ...binding, taskId: 'another-round' }).length, 0);
  assert.deepEqual(results.flatMap(result => result.parentAnswers), [{
    answerId: 'answer-test', questionIds: [submissionRef(explicit.submissionId)], message: 'Parent answer:\nUse the prior sample',
  }]);
  assert.ok(results.some(result => result.timedOut));
  for (const result of results) assert.ok(result.items.some(item => item.name === child.record.name));
  assert.deepEqual((await f.wait({ timeoutSeconds: 0 }, extra)).parentAnswers, []);
  assert.deepEqual(f.store.openQuestions(f.store.get(lead.agentId)), { unanswered: 0, undelivered: 0 });
  stale.task.dispatches.push({ requestId: 'answer-test', kind: 'answer', state: 'sending' });
  assert.equal(f.store.claimNativeAnswer(stale, 'answer-test', ['answer-test']), false);
  assert.equal(f.store.get(child.record.agentId).state, 'running');
  assert.equal(reportFinal().accepted, true);
});

test('native sending and transaction rollback preserve exclusive ownership of parent answers', async t => {
  const f = await fixture(t);
  const { record } = f.seed('native');
  const question = f.store.submitParentMessage(record.agentId, { kind: 'ask', message: 'Test?' });
  const queued = f.store.get(record.agentId);
  const answer = { answerId: 'native-answer', questionIds: [submissionRef(question.submissionId)],
    message: 'Yes', continuation: 'Parent answer:\nYes' };
  queued.task.answers.push(answer);
  assert.ok(f.store.saveAnswerWithTaskKey(queued, answer.answerId));
  const binding = { agentId: record.agentId, ownerId: record.ownerId, taskId: record.task.taskId, requestId: record.task.requestId };
  f.store.db.exec('BEGIN IMMEDIATE');
  try {
    assert.equal(f.store.parentAnswers(binding, { consume: true }).length, 1);
  } finally {
    f.store.db.exec('ROLLBACK');
    f.store.touched(record.agentId);
  }
  assert.equal(f.peer.parentAnswers(binding).length, 1);
  const native = f.peer.get(record.agentId);
  native.task.answers[0].dispatched = true;
  native.task.dispatches.push({ requestId: answer.answerId, kind: 'answer', state: 'sending', answerIds: answer.questionIds });
  assert.equal(f.peer.claimNativeAnswer(native, answer.answerId, [answer.answerId]), true);
  assert.deepEqual(f.store.parentAnswers(binding), []);
});

test('the monitor settles the original turn after a managed wait receives an inline answer', async t => {
  const lookedUp = [];
  const f = await fixture(t, { 'agy-cli': (record, deps) => {
    const native = createAgyCliBackend(record, { ...deps, readNativeState: () => ({ requests: {
      [record.task.requestId]: { status: 'accepted', terminal: { completionReason: 'completed' } },
    } }) });
    return {
      ...native,
      async observe() {
        return { sessionId: record.sessionId, taskId: record.task.taskId, running: false, questions: [], reports: [],
          tree: { running: false, settled: true, nodes: [{ sessionId: record.sessionId, status: 'idle' }] } };
      },
      async turn(args) {
        lookedUp.push(args.requestId);
        return native.turn(args);
      },
    };
  } });
  const { record } = f.seed('inline-monitor', { role: '领队', roleTier: 'lead' });
  const question = f.peer.submitParentMessage(record.agentId, { kind: 'ask', message: 'Which sample?' });
  const queued = f.peer.get(record.agentId);
  Object.assign(queued.task, { reportProtocol: 1, treeProtocol: 1 });
  queued.task.dispatches[0].state = 'running';
  const answerId = 'answer-inline-monitor';
  const questionIds = [submissionRef(question.submissionId)];
  queued.task.answers.push({ answerId, questionIds, message: 'Use A', continuation: 'Parent answer:\nUse A' });
  assert.equal(f.peer.saveAnswerWithTaskKey(queued, answerId), true);
  const caller = verifyManagedCaller(f.store, { agentId: record.agentId, taskId: record.task.taskId,
    requestId: record.task.requestId, target: record.target, workspace: record.workspace, ownerId: record.ownerId, role: record.role });
  const wait = await f.wait({ timeoutSeconds: 0 }, { ...f.extra, [TRUSTED_CALLER]: caller });
  assert.equal(wait.parentAnswers[0]?.answerId, answerId);
  const continuing = f.store.get(record.agentId);
  assert.equal(continuing.state, 'running');
  assert.equal(continuing.task.dispatches.at(-1).requestId, record.task.requestId);
  assert.equal(continuing.task.dispatches.at(-1).state, 'running');
  await f.service.poll(record.agentId);
  await f.service.poll(record.agentId);
  const settled = f.store.get(record.agentId);
  assert.deepEqual(lookedUp, [record.task.requestId]);
  assert.equal(settled.state, 'failed');
  assert.equal(settled.task.failure?.code, 'headless-callback-missing');
  assert.equal(settled.task.failure?.requestId, record.task.requestId);
  const [answer, task] = settled.task.dispatches;
  assert.equal(task.requestId, record.task.requestId);
  assert.equal(task.state, 'completed');
  assert.equal(answer.requestId, answerId);
  assert.deepEqual(answer.answerIds, questionIds);
  assert.equal(answer.accepted, true);
  assert.equal(answer.delivery, 'answered');
  assert.equal(answer.state, 'completed');
});
