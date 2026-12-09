import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { RosterStore, submissionRef } from '../src/roster-store.mjs';
import { ownerIdForSource, TRUSTED_CALLER } from '../src/calling-context.mjs';
import { createScopedAgents } from '../src/scoped-agents.mjs';
import { compactCurrentWait } from '../src/tool-view.mjs';

const exec = promisify(execFile);
const root = fileURLToPath(new URL('../', import.meta.url));
const conversationId = 'v252-delivery-fixture';
const ownerId = ownerIdForSource('antigravity', conversationId);

async function fixture(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'fa252-delivery-'));
  const stateDirectory = path.join(dir, 'state');
  const filename = path.join(stateDirectory, 'roster.sqlite');
  const configFile = path.join(dir, 'config.json');
  const config = { workspace: dir, stateDirectory, configFile };
  await writeFile(configFile, JSON.stringify(config));
  const store = new RosterStore(filename), peer = new RosterStore(filename);
  t.after(async () => {
    peer.close();
    store.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 });
  });
  const extra = { [TRUSTED_CALLER]: { source: 'antigravity', conversationId, workspace: dir } };
  store.saveOwner({ ownerId, source: 'antigravity', conversationId, workspace: dir });
  const seed = (name, { lifetime = 'persistent', state = 'running', worktreePath, parentAgentId } = {}) => {
    const at = new Date().toISOString();
    const record = { agentId: 'agent-' + name, ownerId, name, sessionId: 'session-' + name, target: 'agy-cli',
      lifetime, workspace: dir, worktreePath, parentAgentId, state, created: true, createdAt: at, updatedAt: at,
      task: { taskId: 'task-' + name, requestId: 'request-' + name, state, startedAt: at,
        message: 'fixture task', answers: [], reports: [], dispatches: [{ kind: 'task', accepted: true, requestId: 'request-' + name }] } };
    store.insert(record);
    const key = store.saveTaskKey(ownerId, record.agentId, record.task.requestId, record.task.taskId);
    return { record, key };
  };
  const submit = (record, id, { kind = 'report', final = false, message = id, recipient, mirror = false,
    taskId = record.task.taskId, targetOwner = record.ownerId } = {}) => {
    store.enqueueSubmission({ id, kind, final, message, agentId: record.agentId, taskId, ownerId: targetOwner });
    let delivery = row(id).delivery;
    if (recipient) {
      delivery = { ...delivery, recipient };
      assert.equal(store.saveSubmissionDelivery(id, delivery, { expected: row(id).deliveryVersion }), true);
    }
    if (mirror) {
      const current = store.get(record.agentId);
      current.task.reports.push({ id: submissionRef(id), sharedSubmission: id, final, message, delivery,
        taskId, treeSettledConfirmed: final });
      store.save(current);
    }
    return id;
  };
  const row = id => {
    const value = peer.db.prepare('SELECT state,delivery,message FROM submissions WHERE id=?').get(id);
    return { ...value, deliveryVersion: value.delivery, delivery: JSON.parse(value.delivery) };
  };
  const mark = (id, fields) => {
    const value = row(id);
    return store.saveSubmissionDelivery(id, { ...value.delivery, ...fields }, { expected: value.deliveryVersion });
  };
  return { dir, filename, config, configFile, store, peer, extra, seed, submit, row, mark };
}

async function cliFixture(f) {
  const preload = path.join(f.dir, 'delivery-cli.mjs');
  const url = file => pathToFileURL(path.join(root, 'src', file)).href;
  await writeFile(preload, `
    import { registerHooks } from 'node:module';
    import { BACKEND_METHODS } from ${JSON.stringify(url('agent-backend.mjs'))};
    registerHooks({ load(url, context, nextLoad) {
      const data = nextLoad(url, context);
      const source = Buffer.from(data.source ?? '').toString();
      if (url === ${JSON.stringify(url('scoped-reports.mjs'))} && process.env.DELIVERY_STOP_AFTER_ACK) {
        return { ...data, source: source.replace(
          'function schedulePullSettlement({ agentId, taskId, ownerId }) {',
          'function schedulePullSettlement({ agentId, taskId, ownerId }) { process.exit(72);') };
      }
      if (url !== ${JSON.stringify(url('scoped-agents.mjs'))}) return data;
      return { ...data, source: source.replace('export function createScopedAgents', 'function createBase') + `
        + JSON.stringify(`
        export function createScopedAgents(config, options) {
          return createBase(config, {
            ...options, startSharedMonitor: async () => true,
            backendAdapters: { 'agy-cli': (_record, deps) => {
              const unused = Object.fromEntries(globalThis.deliveryRequiredMethods.map(method => [method, async () => {
                throw new Error('Unexpected fixture backend call: ' + method);
              }]));
              return { ...unused, target: 'agy-cli', requiredMethods: globalThis.deliveryRequiredMethods,
                async probe() { return { identity: { application: 'agy-cli' }, methods: globalThis.deliveryRequiredMethods }; },
                async observe() {
                  const record = deps.load();
                  const running = record.name.startsWith('active-');
                  return { sessionId: record.sessionId, taskId: record.task.taskId, running, questions: [], reports: [],
                    tree: { running, settled: !running, nodes: [{ sessionId: record.sessionId, status: running ? 'running' : 'idle' }] } };
                },
                async destroy() { return { destroyed: true }; },
              };
            } },
          });
        }
      `) + ` };
    }});
    globalThis.deliveryRequiredMethods = BACKEND_METHODS;
  `);
  return async (args, env = {}) => {
    try {
      const result = await exec(process.execPath, ['--no-warnings', '--import', pathToFileURL(preload).href,
        path.join(root, 'src/cli.mjs'), 'wait', '--config', f.configFile, '--conv', conversationId, ...args],
      { cwd: root, env: { ...process.env, FUTUREAIDE_ROSTER_PATH: f.filename, ...env }, timeout: 9000, windowsHide: true });
      return { code: 0, result: JSON.parse(result.stdout) };
    } catch (error) {
      if (typeof error.code !== 'number') throw error;
      return { code: error.code, stderr: error.stderr, stdout: error.stdout };
    }
  };
}

test('D1 final receipts fence progress by owner, recipient, task, agent and insertion order', async t => {
  const f = await fixture(t);
  const { record } = f.seed('same');
  const other = f.seed('other').record;
  const first = f.submit(record, 'first', { mirror: true });
  const second = f.submit(record, 'second', { mirror: true });
  f.submit(record, 'old-round', { taskId: 'archived-task' });
  f.submit(record, 'other-owner', { targetOwner: 'foreign-owner' });
  f.submit(record, 'other-recipient', { recipient: 'another-binding' });
  f.submit(other, 'other-agent', { taskId: record.task.taskId });
  f.submit(record, 'question', { kind: 'ask' });
  f.mark(f.submit(record, 'blocked'), { state: 'blocked', error: { code: 'test-blocked' } });
  f.mark(f.submit(record, 'in-flight'), { state: 'unknown' });
  const final = f.submit(record, 'final', { final: true, mirror: true });
  f.submit(record, 'later');
  f.mark(final, { state: 'pull_ready' });
  assert.equal(f.row(first).state, 'pending');
  assert.equal(f.store.reconcileFinalDeliveries(record), false);

  f.store.db.exec("CREATE TRIGGER fail_cover BEFORE UPDATE OF delivery ON submissions WHEN OLD.id='second' AND json_extract(NEW.delivery,'$.supersededByFinal') IS NOT NULL BEGIN SELECT RAISE(ABORT,'rolled back'); END");
  assert.throws(() => f.mark(final, { state: 'delivered', pullAck: { ownerId } }), /rolled back/);
  assert.equal(f.row(final).delivery.state, 'pull_ready');
  assert.equal(f.row(first).state, 'pending');
  f.store.db.exec('DROP TRIGGER fail_cover');
  assert.equal(f.mark(final, { state: 'delivered', pullAck: { ownerId } }), true);
  assert.equal(f.mark(final, { state: 'delivered', pullAck: { ownerId } }), false);
  for (const id of [first, second]) {
    const value = f.row(id);
    assert.equal(value.state, 'consumed');
    assert.equal(value.message, id);
    assert.equal(value.delivery.state, 'blocked');
    assert.equal(value.delivery.supersededByFinal, final);
    assert.deepEqual(f.peer.get(record.agentId).task.reports.find(report => report.sharedSubmission === id).delivery, value.delivery);
  }
  for (const id of ['old-round', 'other-owner', 'other-recipient', 'other-agent', 'blocked', 'in-flight', 'later']) {
    assert.equal(f.row(id).delivery.supersededByFinal, undefined, id);
  }
  assert.equal(f.row('question').delivery.supersededByFinal, final);
  assert.deepEqual(f.peer.autoCleanupHold(record.agentId), { pending: 5, blocked: 1 });
});

test('D1 stored native evidence repairs a legacy row while a synthetic resume delivery stays ineligible', async t => {
  const f = await fixture(t);
  const retired = f.seed('retired', { state: 'failed' }).record;
  f.submit(retired, 'retired-progress', { mirror: true });
  f.submit(retired, 'retired-final', { final: true, mirror: true });
  const previous = f.store.get(retired.agentId);
  assert.equal(f.store.resetTaskForResume({ ...previous, state: 'idle', task: null }, previous, previous.task), true);
  assert.equal(f.row('retired-final').delivery.state, 'delivered');
  assert.equal(f.row('retired-progress').delivery.supersededByFinal, undefined);
  assert.equal(f.store.hasFinalDeliveryReceipt(retired.agentId, ownerId, retired.task.taskId), false);

  const { record } = f.seed('repair');
  f.submit(record, 'progress', { mirror: true });
  const final = f.submit(record, 'terminal', { final: true });
  const delivered = { ...f.row(final).delivery, state: 'delivered', deliveredAt: record.updatedAt };
  f.store.db.prepare("UPDATE submissions SET state='consumed',delivery=? WHERE id=?").run(JSON.stringify(delivered), final);
  assert.equal(f.peer.reconcileFinalDeliveries(record), false);
  assert.equal(f.row('progress').state, 'pending');
  f.store.saveOwner({ ownerId: 'native-owner', source: 'codex-desktop', threadId: 'native-thread', workspace: f.dir });
  f.store.db.prepare('UPDATE submissions SET owner=? WHERE agent=?').run('native-owner', record.agentId);
  const projection = f.store.get(record.agentId);
  f.store.db.prepare("UPDATE agents SET owner='native-owner',body=json_set(body,'$.ownerId','native-owner') WHERE id=?").run(projection.agentId);
  f.store.db.prepare('UPDATE submissions SET delivery=? WHERE id=?')
    .run(JSON.stringify({ ...delivered, receipt: { via: 'native-item-page', threadId: 'native-thread', itemId: 'item' } }), final);
  assert.equal(f.peer.reconcileFinalDeliveries({ ...record, ownerId: 'native-owner' }), true);
  assert.equal(f.peer.reconcileFinalDeliveries({ ...record, ownerId: 'native-owner' }), false);
  assert.equal(f.row('progress').delivery.supersededByFinal, final);
  assert.deepEqual(f.peer.autoCleanupHold(record.agentId), { pending: 0, blocked: 0 });
  const repaired = f.peer.get(record.agentId);
  const next = { ...repaired, task: { ...repaired.task, taskId: 'next-task', requestId: 'next-request', reports: [] } };
  assert.equal(f.peer.replaceTask(next, repaired, repaired.task), true);
  assert.equal(f.store.get(record.agentId).task.taskId, 'next-task');
});

test('v2.5.2 legacy pull proof requires the live matching receipt and survives the next round', async t => {
  const f = await fixture(t);
  const { record } = f.seed('legacy-receipt', { state: 'completed' });
  const progress = f.submit(record, 'legacy-progress', { mirror: true });
  const final = f.submit(record, 'legacy-final', { final: true, mirror: true });
  const deliveredAt = new Date().toISOString();
  assert.equal(f.mark(final, { state: 'delivered', deliveredAt }), true);
  const current = f.peer.get(record.agentId);
  const mirror = current.task.reports.find(report => report.final);
  mirror.delivery = { ...f.row(final).delivery, deliveredAt: '2026-01-01T00:00:00Z' };
  f.peer.save(current);
  assert.equal(f.store.hasFinalDeliveryReceipt(record.agentId, ownerId, record.task.taskId), false);
  assert.equal(f.store.reconcileFinalDeliveries(record), false);
  assert.equal(f.row(progress).state, 'pending');

  mirror.delivery.deliveredAt = deliveredAt;
  f.peer.save(current);
  assert.equal(f.store.hasFinalDeliveryReceipt(record.agentId, ownerId, record.task.taskId), true);
  assert.equal(f.store.reconcileFinalDeliveries(record), true);
  const repaired = f.store.get(record.agentId);
  const next = { ...repaired, task: { ...repaired.task, taskId: 'next-legacy-task', requestId: 'next-legacy-request', reports: [] } };
  assert.equal(f.store.replaceTask(next, repaired, repaired.task), true);
  assert.equal(f.peer.hasFinalDeliveryReceipt(record.agentId, ownerId, record.task.taskId), true);
  assert.equal(f.row(progress).delivery.supersededByFinal, final);
  assert.deepEqual(f.peer.autoCleanupHold(record.agentId), { pending: 0, blocked: 0 });
});

test('D2 Antigravity CLI commits ACK and once cleanup before exit and recovers after interrupted ACK', async t => {
  const f = await fixture(t);
  const cli = await cliFixture(f);
  const before = f.seed('before', { lifetime: 'once', state: 'completed' });
  f.submit(before.record, 'before-final', { final: true, mirror: true });
  const first = await cli(['--keys', before.key, '--raw', '--timeout', '0']);
  assert.equal(first.code, 0, first.stderr);
  assert.equal(first.result.events.find(event => event.type === 'final').delivery, 'delivered');
  assert.equal(f.peer.get(before.record.agentId), undefined);
  assert.equal(f.peer.resolveTaskKey(ownerId, before.key).receipt.finalSubmissionId, 'before-final');

  const later = f.seed('during', { lifetime: 'once' });
  f.submit(later.record, 'during-progress', { mirror: true });
  const timer = setTimeout(() => {
    const current = f.store.get(later.record.agentId);
    current.state = current.task.state = 'completed';
    f.store.save(current);
    f.submit(later.record, 'during-final', { final: true, mirror: true });
  }, 700);
  t.after(() => clearTimeout(timer));
  const args = ['--task-keys', later.key, '--follow-chain', '--barrier', 'all', '--timeout', '4'];
  const stopped = await cli(args, { DELIVERY_STOP_AFTER_ACK: '1' });
  assert.equal(stopped.code, 72, stopped.stderr);
  assert.equal(stopped.stdout, '');
  assert.equal(f.row('during-final').delivery.pullAck.ownerId, ownerId);
  assert.equal(f.row('during-progress').delivery.supersededByFinal, 'during-final');
  assert.ok(f.peer.get(later.record.agentId));
  const retry = await cli(args);
  assert.equal(retry.code, 0, retry.stderr);
  assert.equal(retry.result.results.find(event => event.final).message, 'during-final');
  assert.equal(f.peer.get(later.record.agentId), undefined);
  assert.equal(f.peer.resolveTaskKey(ownerId, later.key).receipt.finalSubmissionId, 'during-final');
});

test('D2 timeout ACKs only returned events and a genuine once running state survives', async t => {
  const f = await fixture(t);
  const cli = await cliFixture(f);
  const active = f.seed('active-member', { lifetime: 'once' });
  const quiet = f.seed('wait-for-more');
  const empty = await cli(['--task-keys', quiet.key, '--follow-chain', '--barrier', 'all', '--timeout', '0', '--raw']);
  assert.equal(empty.code, 0, empty.stderr);
  assert.deepEqual(empty.result.events, []);
  assert.equal(empty.result.timedOut, true);
  f.submit(active.record, 'active-final', { final: true, mirror: true });
  const timed = await cli(['--task-keys', active.key + ',' + quiet.key, '--follow-chain', '--barrier', 'all', '--timeout', '0', '--raw']);
  assert.equal(timed.code, 0, timed.stderr);
  assert.equal(timed.result.timedOut, true);
  assert.equal(timed.result.events.find(event => event.type === 'final').delivery, 'delivered');
  assert.equal(f.row('active-final').delivery.pullAck.ownerId, ownerId);
  assert.equal(f.peer.get(active.record.agentId).observation.running, true);
  assert.equal(f.peer.get(active.record.agentId).closed, undefined);

  const protectedTree = f.seed('worktree', { lifetime: 'once', state: 'completed', worktreePath: path.join(f.dir, 'owned-tree') });
  f.submit(protectedTree.record, 'worktree-final', { final: true, mirror: true });
  const retained = await cli(['--keys', protectedTree.key, '--raw', '--timeout', '0']);
  assert.equal(retained.code, 0, retained.stderr);
  const kept = f.peer.get(protectedTree.record.agentId);
  assert.equal(kept.state, 'idle');
  assert.equal(kept.unmergedWorktree, true);
  assert.equal(kept.task.autoCleanupPending, undefined);
  assert.equal(kept.worktreePath, protectedTree.record.worktreePath);
});

test('D3 expired questions leave the pending views and answer intent wins its own round', async t => {
  const f = await fixture(t);
  const { record, key } = f.seed('expiry');
  const expired = f.submit(record, 'expired', { kind: 'ask' });
  const valid = f.submit(record, 'valid', { kind: 'ask' });
  const blocked = f.submit(record, 'other-block', { kind: 'ask' });
  const queued = f.peer.get(record.agentId);
  queued.observation = { questions: [expired, valid, blocked].map(id => ({ id: submissionRef(id), state: 'pending' })) };
  f.peer.save(queued);
  const late = f.peer.get(record.agentId);
  late.task.answers.push({ answerId: 'too-late', questionIdsSeen: [submissionRef(expired)] });
  f.mark(expired, { state: 'blocked', error: { code: 'delivery-expired' } });
  f.mark(blocked, { state: 'blocked', error: { code: 'delivery-unconfirmed' } });
  assert.equal(f.peer.saveAnswerWithTaskKey(late, 'too-late'), false);
  assert.equal(f.peer.taskKeyForRequest(ownerId, 'too-late'), undefined);
  assert.deepEqual(f.peer.get(record.agentId).observation.questions.map(question => question.id),
    [submissionRef(valid), submissionRef(blocked)]);
  assert.deepEqual(f.peer.listActivity([record]).get(record.agentId).questions.map(question => question.id), [valid, blocked]);

  const service = createScopedAgents(f.config, { store: new RosterStore(f.filename), startSharedMonitor: async () => true });
  try {
    for (const followChain of [false, true]) {
      const preview = await service.wait({ taskKeys: [key], timeoutSeconds: 0, followChain }, f.extra, 'preview-only');
      assert.equal(preview.events.some(event => event.message === expired), false);
      assert.equal(preview.events.some(event => event.message === valid), true);
    }
  } finally { service.close(); }
  const intent = f.peer.get(record.agentId);
  intent.task.answers.push({ answerId: 'in-flight-answer', questionIdsSeen: [submissionRef(valid)], dispatched: false });
  assert.equal(f.peer.saveAnswerWithTaskKey(intent, 'in-flight-answer'), true);
  assert.equal(f.mark(valid, { state: 'blocked', error: { code: 'delivery-expired' } }), false);
  const postFinal = () => f.store.submitParentMessage(record.agentId, { kind: 'report', message: 'done', final: true });
  assert.throws(postFinal, { code: 'answer-undelivered', message: /立即结束当前轮以接收续轮答复后再交 final/ });
  const current = f.peer.get(record.agentId);
  current.task.answers[0].questionIds = [submissionRef(valid)];
  f.peer.save(current);
  assert.equal(f.mark(valid, { state: 'blocked', error: { code: 'delivery-expired' } }), true);
  assert.throws(postFinal, { code: 'answer-undelivered' });
  current.task.answers[0].dispatched = true;
  current.task.dispatches.push({ kind: 'answer', requestId: 'in-flight-answer', accepted: true, answerIds: [submissionRef(valid)] });
  f.peer.save(current);
  assert.throws(postFinal, { code: 'question-unanswered' });
  f.store.db.prepare("UPDATE submissions SET delivery=json_set(delivery,'$.error.code','delivery-expired') WHERE id=?").run(blocked);
  assert.equal(postFinal().accepted, true);
});

test('C2 current long report pointer and a legacy pointer read the same exact pages', async t => {
  const f = await fixture(t);
  const { record, key } = f.seed('report', { state: 'completed' });
  const body = 'a🙂\n'.repeat(5000);
  const progress = f.submit(record, 'report-progress', { mirror: true });
  const id = f.submit(record, 'long-report', { final: true, mirror: true, message: body });
  f.mark(id, { state: 'pull_ready' });
  const scoped = createScopedAgents(f.config, { store: new RosterStore(f.filename), startSharedMonitor: async () => true });
  try {
    const raw = await scoped.wait({ taskKeys: [key], timeoutSeconds: 0, followChain: true }, f.extra, 'preview-only');
    const pointer = raw.events.find(event => event.type === 'final').body;
    assert.deepEqual(pointer, { taskKey: key, submissionId: id, tool: 'fac_inspect', view: 'report', characters: body.length, pages: 3 });
    const compact = compactCurrentWait(raw).events.find(event => event.type === 'final');
    assert.equal(compact.submission_ref, submissionRef(id));
    assert.equal(compact.submissionRef, undefined);
    assert.equal(f.row(id).delivery.state, 'pull_ready');
    const legacy = { ...pointer, tool: 'futureaide_read_report' };
    const eof = await scoped.readReport({ taskKey: key, submissionId: id, offset: body.length }, f.extra);
    assert.equal(eof.pageCharacters, 0);
    assert.equal(f.row(id).delivery.state, 'pull_ready');
    assert.equal(f.peer.submissionDebt(record.agentId), 2);
    let rebuilt = '', offset = 0;
    do {
      const page = await scoped.readReport({ taskKey: legacy.taskKey, submissionId: legacy.submissionId, offset }, f.extra);
      const current = await scoped.inspect({ view: 'report', task_key: key, submission_ref: compact.submission_ref, offset },
        { ...f.extra, contract: '2.6' });
      assert.deepEqual([current.text, current.nextOffset], [page.text, page.nextOffset]);
      rebuilt += page.text;
      offset = page.nextOffset;
    } while (offset !== null);
    assert.equal(rebuilt, body);
    assert.equal(f.row(id).delivery.state, 'delivered');
    assert.equal(f.row(progress).delivery.supersededByFinal, id);
    assert.equal(f.peer.submissionDebt(record.agentId), 0);
    await scoped.flushSettlements();
    const delivered = f.peer.get(record.agentId);
    const next = { ...delivered, task: { ...delivered.task, taskId: 'after-read', requestId: 'after-read', reports: [] } };
    assert.equal(f.peer.replaceTask(next, delivered, delivered.task), true);
    const archived = await scoped.readReport({ taskKey: key, submissionId: id, offset: 8000 }, f.extra);
    assert.equal(archived.text, body.slice(8000, 16000));
    assert.equal(f.peer.get(record.agentId).task.taskId, 'after-read');
  } finally {
    await scoped.flushSettlements();
    scoped.close();
  }
});

test('v2.5.2 held final pages preserve the CLI release gate and a retry signs after release', async t => {
  const f = await fixture(t);
  const cli = await cliFixture(f);
  const { record, key } = f.seed('held-parent', { state: 'completed' });
  const child = f.seed('active-child', { parentAgentId: record.agentId }).record;
  const body = 'abcd'.repeat(2040);
  const id = f.submit(record, 'held-final', { final: true, message: body });
  const preview = await cli(['--keys', key, '--raw', '--timeout', '0']);
  assert.equal(preview.code, 0, preview.stderr);
  const final = preview.result.events.find(event => event.type === 'final');
  assert.equal(final.pendingRelease, true);
  assert.equal(final.advance, false);
  const chain = ['--task-keys', key, '--follow-chain', '--barrier', 'all', '--timeout', '0'];
  const scoped = createScopedAgents(f.config, { store: new RosterStore(f.filename), startSharedMonitor: async () => true });
  const read = offset => scoped.readReport({ taskKey: final.body.taskKey, submissionId: final.body.submissionId, offset, limit: 1000 }, f.extra);
  try {
    for (const offset of [body.length, 0]) {
      const page = await read(offset);
      assert.equal(page.pageCharacters, offset === 0 ? 1000 : 0);
      await scoped.flushSettlements();
      assert.equal(f.row(id).state, 'pending');
      assert.equal(f.row(id).delivery.state, 'pending');
      assert.equal(f.peer.submissionDebt(record.agentId), 1);
      const waiting = await cli(chain);
      assert.equal(waiting.code, 0, waiting.stderr);
      assert.equal(waiting.result.done, false);
      assert.equal(waiting.result.timedOut, true);
      assert.equal(f.peer.get(child.agentId).state, 'running');
    }
    const settledChild = f.peer.get(child.agentId);
    settledChild.state = 'idle';
    settledChild.task.state = 'completed';
    f.peer.save(settledChild);
    assert.equal((await read(0)).text, body.slice(0, 1000));
    await scoped.flushSettlements();
    assert.equal(f.row(id).delivery.state, 'delivered');
    assert.equal(f.peer.submissionDebt(record.agentId), 0);
    const finished = await cli(chain);
    assert.equal(finished.code, 0, finished.stderr);
    assert.equal(finished.result.done, true);
    assert.equal(finished.result.results.find(event => event.final).type, 'final');
  } finally {
    await scoped.flushSettlements();
    scoped.close();
  }
});
