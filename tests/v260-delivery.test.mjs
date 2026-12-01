import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { createAgyCliBackend } from '../src/agy-cli-backend.mjs';
import { registerScopedTools } from '../src/mcp-server.mjs';
import { createScopedAgents } from '../src/scoped-agents.mjs';
import { RosterStore, submissionRef } from '../src/roster-store.mjs';
import { ownerIdForSource, TRUSTED_CALLER } from '../src/calling-context.mjs';
import { verifyManagedCaller } from '../src/managed-cli-policy.mjs';

const exec = promisify(execFile);

async function fixture(t, backendAdapters) {
  const dir = await mkdtemp(path.join(tmpdir(), 'fa260-delivery-'));
  const config = { workspace: dir, stateDirectory: path.join(dir, 'state'), configFile: path.join(dir, 'config.json'),
    idleSessionCleanup: false };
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

async function cliWait(f, ...args) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('FUTUREAIDE_')));
  const { stdout } = await exec(process.execPath, ['--no-warnings', 'src/cli.mjs', 'wait',
    '--config', f.config.configFile, '--timeout', '0', ...args], {
    cwd: new URL('../', import.meta.url), timeout: 10000, windowsHide: true,
    env: { ...env, CODEX_THREAD_ID: '', ANTIGRAVITY_CONVERSATION_ID: f.extra[TRUSTED_CALLER].conversationId,
      FUTUREAIDE_ROSTER_PATH: f.file },
  });
  return JSON.parse(stdout);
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

test('raw CLI resumes the original 64 rounds and acknowledges only each visible page', async t => {
  const f = await fixture(t);
  await writeFile(f.config.configFile, JSON.stringify(f.config));
  const members = finishTeam(f, 64);
  const first = await cliWait(f, '--raw');
  assert.ok(first.nextCursor?.length <= 20000);
  assert.ok(first.events.length > 0 && first.events.length < members.length);
  const debt = () => members.reduce((sum, { record }) => sum + f.store.submissionDebt(record.agentId), 0);
  assert.equal(debt(), members.length - first.events.length);
  const late = f.seed('added-after-cursor');
  f.complete(late.record, 'outside the selected rounds');
  const next = await cliWait(f, '--raw', '--after', first.nextCursor);
  const returned = [...first.events, ...next.events].map(event => event.taskKey).sort();
  assert.deepEqual(returned, members.map(member => member.key).sort());
  assert.equal(debt(), 0);
  assert.equal(f.store.submissionDebt(late.record.agentId), 1);
});

test('MCP naked wait returns 64 finals and can resume its signed cursor', async t => {
  const f = await fixture(t);
  const members = finishTeam(f, 64);
  const server = new McpServer({ name: 'delivery-test', version: '1' });
  const client = new Client({ name: 'delivery-client', version: '1' });
  registerScopedTools(server, { service: f.service, extraFor: () => f.extra });
  const [left, right] = InMemoryTransport.createLinkedPair();
  t.after(async () => { await client.close(); await server.close(); });
  await server.connect(left);
  await client.connect(right);
  async function wait(args) {
    const response = await client.callTool({ name: 'futureaide_wait', arguments: { timeout_seconds: 0, ...args } });
    return { error: response.isError === true, result: JSON.parse(response.content[0].text) };
  }
  const page = await wait({});
  assert.equal(page.error, false, JSON.stringify(page.result.error));
  assert.ok(page.result.nextCursor?.length <= 20000);
  assert.deepEqual(page.result.events.map(event => event.taskKey).sort(), members.map(member => member.key).sort());
  const cursor = page.result.nextCursor;
  const tampered = await wait({ after: cursor.slice(0, -1) + (cursor.endsWith('A') ? 'B' : 'A') });
  assert.equal(tampered.result.error?.code, 'invalid-cursor');
  const resumed = await wait({ after: cursor });
  assert.equal(resumed.error, false, JSON.stringify(resumed.result.error));
  assert.deepEqual(resumed.result.events, []);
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

test('fatal failure on another connection releases all once its subtree stops', async t => {
  const f = await fixture(t);
  const stalled = f.seed('stalled', { lifetime: 'once' });
  const ongoing = f.seed('ongoing');
  const child = f.seed('child', { parentAgentId: stalled.record.agentId });
  const observed = f.peer.get(child.record.agentId);
  observed.observation = { sessionId: observed.sessionId, taskId: observed.task.taskId, running: true };
  assert.equal(f.peer.save(observed), true);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('failure was not delivered in two seconds')), 2000);
  t.after(() => clearTimeout(timer));
  let returned = false;
  const pending = f.wait({ taskKeys: [stalled.key, ongoing.key], barrier: 'all', timeoutSeconds: 30 },
    { ...f.extra, signal: controller.signal }).then(result => { returned = true; return result; });
  const failure = { code: 'quota-exhausted', message: 'Quota exhausted', lastActivity: 'Reading test output' };
  peerState(stalled.record, 'failed', failure);
  await new Promise(resolve => setTimeout(resolve, 50));
  const returnedBeforeChild = returned;
  const ended = f.peer.get(child.record.agentId);
  ended.state = ended.task.state = ended.task.dispatches[0].state = 'failed';
  ended.observation.stale = true;
  assert.equal(f.peer.save(ended), true);
  const result = await pending;
  assert.equal(returnedBeforeChild, false);
  assert.deepEqual(result.events.find(event => event.type === 'failed')?.reason, failure);
  assert.equal(f.store.get(ongoing.record.agentId).state, 'running');
  function peerState(record, state, error) {
    const fresh = f.peer.get(record.agentId);
    Object.assign(fresh, { state, error });
    Object.assign(fresh.task, { state, error });
    f.peer.save(fresh);
  }
});

test('failure uses the current managed child state when the parent monitor tree still shows it running', async t => {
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
  assert.equal((await f.wait({ ...args, timeoutSeconds: 0 }, f.extra)).timedOut, true);
  const stopped = f.peer.get(child.record.agentId);
  stopped.state = stopped.task.state = stopped.task.dispatches[0].state = 'failed';
  stopped.observation = { sessionId: stopped.sessionId, taskId: stopped.task.taskId, running: false,
    tree: { running: false, settled: true, nodes: [{ sessionId: stopped.sessionId, status: 'idle' }] } };
  assert.equal(f.peer.save(stopped), true);
  assert.equal(parentCachedChild().status, 'running');
  const result = await f.wait({ ...args, timeoutSeconds: 0.13 }, f.extra);
  assert.equal(result.timedOut, false);
  assert.deepEqual(result.events.map(event => event.reason), [failed.error]);
});

test('naked parallel waits claim a ready result once and preserve their original selection', async t => {
  const f = await fixture(t);
  const a = f.seed('once-claim');
  const b = f.seed('remaining');
  f.complete(a.record, 'Final A');
  const waits = [f.wait({ timeoutSeconds: 2 }, f.extra), f.wait({ timeoutSeconds: 2 }, f.extra)];
  await new Promise(resolve => setTimeout(resolve, 20));
  const c = f.seed('new-after-start');
  const question = f.peer.submitParentMessage(b.record.agentId, { kind: 'ask', message: 'Question B?' });
  const results = await Promise.all(waits);
  assert.equal(results.flatMap(result => result.events).filter(event => event.message === 'Final A').length, 1);
  for (const result of results) {
    assert.ok(result.events.some(event => event.questionId === submissionRef(question.submissionId)));
    assert.ok(!result.items.some(item => item.name === c.record.name));
  }
  const resumed = await f.wait({ timeoutSeconds: 0, after: results[0].nextCursor }, f.extra);
  assert.deepEqual(resumed.events, []);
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
  const f = await fixture(t, { 'agy-cli': record => {
    const native = createAgyCliBackend(record, { readNativeState: () => ({ requests: {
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
  await f.service.poll(record.agentId);
  await f.service.poll(record.agentId);
  const settled = f.store.get(record.agentId);
  assert.deepEqual(lookedUp, [record.task.requestId]);
  assert.equal(settled.state, 'awaiting_report');
  const [answer, task] = settled.task.dispatches;
  assert.equal(task.requestId, record.task.requestId);
  assert.equal(task.state, 'completed');
  assert.equal(answer.requestId, answerId);
  assert.deepEqual(answer.answerIds, questionIds);
  assert.equal(answer.accepted, true);
  assert.equal(answer.delivery, 'answered');
  assert.equal(answer.state, 'completed');
});
