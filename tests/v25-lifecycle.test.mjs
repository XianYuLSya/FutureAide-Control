import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { BACKEND_METHODS } from '../src/agent-backend.mjs';
import { submitCliCallback } from '../src/cli-callback-bridge.mjs';
import { TRUSTED_CALLER, ownerIdForSource } from '../src/calling-context.mjs';
import { RosterStore, submissionRef } from '../src/roster-store.mjs';
import { createScopedAgents } from '../src/scoped-agents.mjs';
import { compactList } from '../src/tool-view.mjs';

const rawExec = promisify(execFile);
const exec = (file, args, options) => rawExec(file, args, { windowsHide: true, ...options });
const root = fileURLToPath(new URL('..', import.meta.url));
const frozenSha = '98028c7dc33e29fcac36b2a4b17696f9350cd815';
const publicFrozenSha = '1fc8a8288e51876969a0ef388499e8f15b75da0e';
const ORPHAN_BASELINE_SKIP = 'Historical v2.4 baseline commit is omitted from stateless orphan public repository';
const storeModule = new URL('../src/roster-store.mjs', import.meta.url).href;
const version = { surface: 'v2.5' };
const targets = ['codex-cli', 'claude-cli', 'agy-cli'];
const started = '2026-01-01T00:00:00.000Z';
const model = { provider: 'openai', model: 'gpt-5.4' };
const tick = () => new Promise(resolve => setImmediate(resolve));

async function fixture(t, { unsupported = false } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'fa25-a-'));
  const workspace = path.join(dir, 'repo');
  await mkdir(workspace);
  const filename = path.join(dir, 'roster.sqlite');
  const teamConfigPath = path.join(dir, 'roles.md');
  const store = new RosterStore(filename, { teamConfigPath });
  const configFile = path.join(dir, 'config.json');
  const config = { configFile, stateDirectory: dir, workspace, teamConfigPath, agentAutoCleanup: false,
    idleSessionCleanup: false, disabledTargets: ['dsh'] };
  await writeFile(configFile, JSON.stringify(config));
  const controls = { sends: [], stops: [], answers: [], probes: 0, histories: 0, workers: 0 };
  const live = new Map();
  const adapters = Object.fromEntries([...targets, 'codex-desktop'].map(target => [target, (_record, deps) => {
    const current = () => deps.load();
    const native = () => ({ answered: [], answers: {}, ...deps.readNativeState() });
    const questions = () => (deps.readParentSubmissions ?? deps.readCodexReportState)().questions
      .map(q => ({ ...q, state: native().answered.includes(q.id) ? 'answered' : 'pending' }));
    return {
      target, labels: { host: 'Offline fixture' }, requiredMethods: BACKEND_METHODS,
      async probe() {
        controls.probes++;
        return { identity: { application: target }, methods: BACKEND_METHODS, treeProtocol: 1, reportProtocol: 1 };
      },
      async create() { return { sessionId: current().sessionId, modelRequestsStarted: 0 }; },
      async beginTask() { return { treeProtocol: 1, reportProtocol: 1, throughSeq: 0 }; },
      async cursor() { return { throughSeq: 0 }; },
      async model() { return model; },
      async selectModel() { return model; },
      async models() {
        return { groups: [{ id: 'openai', provider: 'openai',
          models: [{ id: model.model, reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'] }] }],
          default: model, routableProviders: ['openai'] };
      },
      async observe() {
        const record = current();
        const running = live.get(record.agentId)?.running === true;
        return { running, sessionId: record.sessionId, taskId: record.task?.taskId, throughSeq: 0, currentModel: model,
          questions: questions(), reports: [], changes: [], tree: { running, settled: !running,
            nodes: [{ sessionId: record.sessionId, status: running ? 'running' : 'idle' }] } };
      },
      async history() { controls.histories++; return { messages: [], hasMore: false }; },
      async rootTurn() {
        const round = live.get(current().agentId);
        return { known: true, running: Boolean(round?.running), turnId: round?.requestId };
      },
      async deliver(input) {
        assert.equal(input.writeBlockReason(), undefined);
        const record = current();
        live.set(record.agentId, { running: true, requestId: input.requestId });
        controls.sends.push({ ...input, cwd: record.workspace, taskId: record.task.taskId });
        return { accepted: true, status: 'accepted', delivery: 'new-turn', turnId: input.requestId, afterSeq: 0 };
      },
      async receipt({ requestId }) {
        return controls.sends.some(item => item.requestId === requestId) ? { status: 'accepted', result: { accepted: true, requestId } } : undefined;
      },
      async turn({ requestId }) {
        const round = live.get(current().agentId);
        return requestId === round?.requestId && round.running ? { state: 'running', correlation: 'request-id' }
          : { state: 'ended', correlation: 'request-id', completionReason: { kind: 'completed' } };
      },
      ...(!unsupported && target !== 'codex-desktop' ? {
        async preemptTurn(record, { expectedRequestId }) {
          assert.equal(current().task.preemption.oldRequestId, expectedRequestId);
          const old = live.get(record.agentId);
          controls.stops.push(expectedRequestId);
          await controls.beforeStop?.(record);
          if (controls.refuseStop || old?.requestId !== expectedRequestId) return { ok: false, stopped: false };
          old.running = false;
          return { ok: true, stopped: true, sessionResumable: !controls.restartFresh, sessionId: 'fixture-native', sessionCwd: record.workspace };
        },
      } : {}),
      async answer({ answerId, message, questionIds }) {
        const state = native();
        controls.answers.push(questionIds);
        state.answered.push(...questionIds);
        const result = { consumedQuestionIds: questionIds, continuation: 'Parent answer: ' + message, taskId: current().task.taskId };
        state.answers[answerId] = result;
        deps.writeNativeState(state);
        return result;
      },
      async cancel() { return { cancelRequested: true }; },
      async destroy() { return { destroyed: true }; },
    };
  }]));
  const openService = (connection, settings = {}) => createScopedAgents(config, {
    store: connection, backendAdapters: adapters, startSharedMonitor: async () => { controls.workers++; return true; }, ...settings,
  });
  const service = openService(store);
  t.after(async () => {
    await service.drainPolls();
    service.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  const boss = (id = 'fixture-boss') => ({ [TRUSTED_CALLER]: { source: 'antigravity', conversationId: id, workspace } });
  const ownerId = ownerIdForSource('antigravity', 'fixture-boss');
  const find = name => store.list().find(record => record.name === name);
  const run = async (name, input = {}, caller = boss()) => {
    const receipt = await service.run({ name, message: 'Original task', target: 'codex-cli', lifetime: 'persistent', ...input }, caller, version);
    assert.equal(receipt.error, undefined, JSON.stringify(receipt));
    const created = find(name);
    if (!created.task.dispatches.length) await service.poll(created.agentId);
    const record = find(name);
    assert.equal(record.task.dispatches.at(-1)?.accepted, true, JSON.stringify(record.error));
    return { receipt, record };
  };
  const list = (options = {}, caller = boss()) => service.list(caller, { ...version, ...options });
  const wait = (options = {}, caller = boss()) => service.wait({ ...version, timeoutSeconds: 0, ...options }, caller);
  const post = (record, kind, message, final = false, requestId = record.task.dispatches.at(-1).requestId) =>
    store.submitParentMessage(record.agentId, { kind, message, final },
      { target: record.target, taskId: record.task.taskId, requestId });
  const finish = async record => {
    const current = store.get(record.agentId);
    const state = live.get(record.agentId);
    if (state) state.running = false;
    current.task.state = current.state = 'completed';
    current.task.reportProtocol = 1;
    current.task.finishedAt = new Date().toISOString();
    current.observation = { running: false, questions: [], tree: { settled: true, running: false } };
    store.save(current);
    service.notifyWait();
    return current;
  };
  const seed = (index, fields = {}) => {
    store.saveOwner({ ownerId, conversationId: 'fixture-boss', workspace, source: 'antigravity', createdAt: started });
    const record = { agentId: 'agent-seed-' + index, ownerId, name: 'member-' + index, sessionId: 'private-native-' + index,
      workspace, created: true, state: 'running', lifetime: 'persistent', target: 'codex-cli',
      createdAt: started, updatedAt: started, ...fields };
    record.task ??= { taskId: 'task-' + index, requestId: 'request-' + index,
      state: 'running', startedAt: started, message: 'Task ' + index, reports: [], answers: [],
      dispatches: [{ accepted: true, state: 'running', kind: 'task', requestId: 'request-' + index }] };
    store.insert(record);
    return record;
  };
  return { service, store, openService, filename, workspace, dir, configFile, controls, live, boss, ownerId, find, run, list, wait, post, finish, seed };
}

async function frozenSource(dir) {
  const output = path.join(dir, 'frozen.zip');
  const { stdout } = await exec('git', ['rev-parse', '--show-prefix'], { cwd: root });
  const prefix = stdout.trim().replace(/\/$/, '');
  if (!prefix && spawnSync('git', ['-C', root, 'cat-file', '-e', `${publicFrozenSha}^{commit}`], { windowsHide: true }).status !== 0) {
    return null;
  }
  const tree = prefix ? frozenSha + ':' + prefix : publicFrozenSha;
  await exec('git', ['archive', '--format=zip', '-o', output, tree, 'src'], { cwd: dir, env: {
    ...process.env, GIT_DIR: (await exec('git', ['rev-parse', '--absolute-git-dir'], { cwd: root })).stdout.trim(),
  } });
  if (process.platform === 'win32') {
    await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      "Add-Type -AssemblyName System.IO.Compression.FileSystem; [IO.Compression.ZipFile]::ExtractToDirectory((Join-Path (Get-Location) 'frozen.zip'), (Join-Path (Get-Location) 'frozen'), [Text.Encoding]::UTF8)"],
    { cwd: dir });
  } else {
    await exec('unzip', ['-q', output, '-d', path.join(dir, 'frozen')], { cwd: dir });
  }
  const frozen = path.join(dir, 'frozen');
  await symlink(path.join(root, 'node_modules'), path.join(frozen, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
  const source = path.join(frozen, 'src');
  return module => import(pathToFileURL(path.join(source, module)).href);
}

async function legacyListSnapshot(f, records) {
  const load = await frozenSource(f.dir);
  if (!load) return false;
  const [{ createScopedAgents: createFrozen }, { RosterStore: FrozenStore }, { compactList: compactFrozen }] =
    await Promise.all([load('scoped-agents.mjs'), load('roster-store.mjs'), load('tool-view.mjs')]);
  const frozenStore = new FrozenStore(':memory:');
  const baseline = createFrozen({ workspace: f.workspace, stateDirectory: f.dir, idleSessionCleanup: false }, {
    store: frozenStore, startSharedMonitor: async () => true,
  });
  try {
    frozenStore.saveOwner(f.store.owner(f.ownerId));
    for (const record of records) frozenStore.insert(record);
    for (const scope of ['team', 'all', 'agent']) {
      for (const detail of [false, true]) {
        const options = { scope, detail, ...(scope === 'agent' ? { name: records[0].name } : {}) };
        const frozen = await baseline.list(f.boss(), options);
        const legacy = await f.service.list(f.boss(), options);
        const withoutRole = result => JSON.parse(JSON.stringify(result, (key, value) => key === 'role' ? undefined : value));
        assert.deepEqual(withoutRole(detail ? legacy : compactList(legacy, options)),
          withoutRole(detail ? frozen : compactFrozen(frozen, options)));
      }
    }
  } finally { baseline.close(); }
  return true;
}

function auditWrites(store) {
  const tables = store.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all();
  store.db.exec('CREATE TEMP TABLE audited_writes(tableName TEXT, operation TEXT)');
  for (const { name } of tables) {
    assert.match(name, /^[a-z_]+$/);
    for (const operation of ['INSERT', 'UPDATE', 'DELETE']) {
      store.db.exec(`CREATE TEMP TRIGGER audit_${name}_${operation} AFTER ${operation} ON main.${name}
        BEGIN INSERT INTO audited_writes VALUES ('${name}','${operation}'); END`);
    }
  }
  return () => store.db.prepare('SELECT tableName,operation FROM audited_writes').all().map(row => ({ ...row }));
}

function insertMilestone(f, record, id, message, final = false, kind = 'report') {
  return f.store.enqueueSubmission({ id, ownerId: record.ownerId, agentId: record.agentId, taskId: record.task.taskId,
    kind, final, message, created: started });
}

test('L01 single canonical member has one object and Unicode budget; legacy retains both mirrors', async t => {
  const f = await fixture(t);
  const message = '😀界\n'.repeat(24997) + 'FULL_TAIL';
  const { record } = await f.run('unicode', { message });
  const single = await f.list({ scope: 'agent', name: record.name });
  assert.equal(single.total, 1);
  assert.equal(single.items, undefined);
  assert.equal([...single.agent.task.text].length, 80);
  assert.equal(single.agent.task.text.at(-1), '…');
  assert.equal(single.agent.task.text.includes('FULL_TAIL'), false);
  const detail = await f.list({ scope: 'agent', name: record.name, detail: true });
  assert.equal(detail.items, undefined);
  assert.equal(detail.agent.task.text, message);
  const original = await f.service.list(f.boss(), { scope: 'agent', name: record.name });
  const legacy = compactList(original, { scope: 'agent' });
  assert.deepEqual(legacy.agent, legacy.items[0]);
  assert.ok(legacy.agent.task.length <= 4001 && legacy.agent.task.length > 3900);
  const comparedFrozen = await legacyListSnapshot(f, [f.store.get(record.agentId)]);
  await assert.rejects(f.list({ scope: 'agent', name: record.name }, f.boss('foreign')), { code: 'agent-not-found' });
  f.store.saveAgentStub({ agentId: 'agent-archive', rootOwnerId: f.ownerId, ownerId: f.ownerId,
    name: 'archived', target: 'codex-cli', lastTaskSummary: message.slice(0, 120) });
  for (const detail of [true, false]) {
    const archived = await f.list({ scope: 'agent', name: 'archived', detail });
    assert.equal(archived.items, undefined);
    assert.equal(archived.agent.state, 'archived_stub');
  }
  if (!comparedFrozen) t.skip(ORPHAN_BASELINE_SKIP);
});

test('L02 active business rounds and unapplied FIFO counts are projected independently', async t => {
  const f = await fixture(t);
  const { record } = await f.run('progress');
  const series = [];
  for (const message of ['secret input A', 'secret input B', 'secret input C']) {
    const result = await f.service.run({ name: record.name, message }, f.boss(), version);
    assert.equal(result.queued, true);
    series.push(result.requestId);
  }
  const activity = async () => (await f.list({ scope: 'agent', name: record.name })).agent.activity;
  assert.deepEqual(await activity(), { round: 1, pendingSupplements: 3 });
  f.store.setSupplement(series[0], 'sending');
  f.store.setSupplement(series[1], 'unknown');
  assert.equal((await activity()).pendingSupplements, 3);
  f.store.setSupplement(series[1], 'blocked', 'fixture');
  assert.equal((await activity()).pendingSupplements, 2);
  f.store.setSupplement(series[0], 'queued');
  for (const [round, count] of [[2, 1], [3, 0]]) {
    f.live.get(record.agentId).running = false;
    await f.service.poll(record.agentId);
    assert.equal((await activity()).round, round);
    assert.equal((await activity()).pendingSupplements, count);
  }
  assert.equal(JSON.stringify(await f.list()).includes('secret input'), false);
});

test('L03 milestone uses durable insertion order across absorption and reopening', async t => {
  const f = await fixture(t);
  const { record } = await f.run('milestones');
  assert.equal(insertMilestone(f, record, 'z-old', 'first'), true);
  assert.equal(insertMilestone(f, record, 'a-new', 'later'), true);
  assert.equal(insertMilestone(f, record, 'a-new', 'duplicate'), false);
  insertMilestone(f, record, 'q', 'ignore question', false, 'ask');
  insertMilestone(f, record, 'empty', ' \n ');
  insertMilestone(f, record, 'final', 'ignore final', true);
  f.store.consumeSubmission('a-new');
  f.store.consumeSubmission('z-old');
  const show = service => service.list(f.boss(), { ...version, scope: 'agent', name: record.name });
  const reopened = f.openService(new RosterStore(f.filename));
  try {
    for (const service of [f.service, f.service, reopened]) {
      assert.deepEqual((await show(service)).agent.activity.milestone, { at: started, text: 'later' });
    }
  } finally { reopened.close(); }
});

test('L04 lists 1, 30 and 123 members with a constant activity query count', async t => {
  const f = await fixture(t);
  let queries = 0;
  const impl = f.store.listActivity.bind(f.store);
  f.store.listActivity = records => { queries++; return impl(records); };
  for (let size = 1, seeded = 0; size <= 123; size = size === 1 ? 30 : size === 30 ? 123 : 124) {
    while (seeded < size) {
      const member = f.seed(seeded++);
      insertMilestone(f, member, 'ask-' + seeded, 'question ' + seeded, false, 'ask');
    }
    for (const scope of ['team', 'all']) {
      queries = 0;
      const result = await f.list({ scope });
      assert.equal(result.total, size);
      assert.ok(queries <= 2);
      const members = scope === 'team' ? result.items : result.teams.find(team => team.ownerId === f.ownerId).members;
      assert.equal(members.length, size);
      assert.equal(members.find(member => member.name === 'member-0').questions[0].question_id, 'submission:ask-1');
    }
  }
  assert.deepEqual([f.controls.probes, f.controls.histories, f.controls.workers], [0, 0, 0]);
  const connection = new RosterStore(f.filename);
  const writes = auditWrites(connection);
  const sessionId = '2b739ae3-00ce-417b-884c-ef1192bd42da';
  const claudeOwner = ownerIdForSource('claude-desktop', sessionId);
  const stale = { socketPath: 'offline', recordFile: path.join(f.dir, 'gone.json'), transcriptFile: path.join(f.dir, 'gone.jsonl') };
  connection.saveOwner({ ownerId: claudeOwner, nativeSessionId: sessionId, source: 'claude-desktop', workspace: f.workspace,
    binding: stale, createdAt: started });
  assert.deepEqual(writes(), [{ tableName: 'owners', operation: 'INSERT' }]);
  connection.db.exec('DELETE FROM audited_writes');
  let probed = 0;
  const readonly = f.openService(connection, {
    codexToolsStatus: async () => ({ registered: true, tools: ['ask_parent', 'report_parent'] }),
    claudeInbox: {
      discover: async () => ({ sessions: [{ sessionId, pid: process.pid }] }),
      bind: async () => { probed++; return { ...stale, pid: process.pid }; },
    },
  });
  try {
    const configBefore = await readFile(f.configFile);
    const first = await readonly.status(f.boss('first-status'));
    const repeat = await readonly.status(f.boss('first-status'));
    const claude = await readonly.status({ [TRUSTED_CALLER]: { source: 'claude-desktop', nativeSessionId: sessionId, workspace: f.workspace } });
    assert.deepEqual([first.contextVerified, repeat.contextVerified, claude.contextVerified, probed], [true, true, true, 1]);
    assert.deepEqual(writes(), []);
    assert.deepEqual(connection.owner(claudeOwner).binding, stale);
    assert.deepEqual(await readFile(f.configFile), configBefore);
    t.diagnostic('status DML 0 across all roster tables (cold, repeated and stale Claude); positive owners DML control 1');
  } finally { readonly.close(); }
});

test('L05 legacy compact budget and canonical preview do not carry native bindings', async t => {
  const f = await fixture(t);
  for (let index = 0; index < 31; index++) {
    const record = f.seed(index);
    record.task.message = '界'.repeat(20000);
    f.store.save(record);
  }
  for (const scope of ['team', 'all', 'agent']) {
    const result = await f.list({ scope, ...(scope === 'agent' ? { name: 'member-0' } : {}) });
    const encoded = JSON.stringify(result);
    assert.equal(encoded.includes('private-native-'), false);
    assert.equal(encoded.includes('界'.repeat(81)), false);
    assert.equal(JSON.parse(encoded).total, scope === 'agent' ? 1 : 31);
  }
});

test('N01 original keys follow urgent rounds and never jump to a replacement name', async t => {
  const f = await fixture(t);
  const { record, receipt } = await f.run('same');
  const urgent = await f.service.run({ name: record.name, message: 'urgent input', mode: 'urgent' }, f.boss(), version);
  assert.equal(urgent.accepted, true);
  assert.match(receipt.wakeCmd, /--task-keys "[a-f0-9-]+" --follow-chain$/);
  const wait = { taskKeys: [receipt.taskKey], followChain: true };
  assert.equal((await f.wait(wait)).timedOut, true);
  await f.finish(record);
  assert.deepEqual((await f.wait(wait)).events.map(event => event.type), ['completed']);
  f.store.remove(f.store.get(record.agentId), { deliveredReceipt: true });
  const replacement = (await f.run('same')).record;
  await assert.rejects(f.wait(wait), { code: 'task-receipt-unavailable' });
  assert.notEqual(replacement.agentId, record.agentId);
  const before = f.store.changed();
  await assert.rejects(f.service.manageTeam({ action: 'merge', target: replacement.name }, f.boss()),
    { code: 'worktree-binding-changed' });
  await assert.rejects(f.service.manageTeam({ action: 'merge', target: replacement.name, taskKey: receipt.taskKey }, f.boss(), version),
    { code: 'worktree-binding-changed' });
  assert.equal(f.store.changed(), before);
  const parent = f.seed('long-path-parent', { name: 'a'.repeat(80) });
  const child = f.seed('long-path-child', { name: 'b'.repeat(79), parentAgentId: parent.agentId, ownerId: 'owner-long-path' });
  const address = parent.name + '/' + child.name;
  assert.equal(address.length, 160);
  await f.finish(child);
  assert.equal((await f.wait({ names: [address] })).events[0].name, child.name);
  await assert.rejects(f.wait({ names: [address + 'b'] }), { code: 'invalid-name' });
});

test('N02 successive urgent requests fence both older rounds and once-only final delivery', async t => {
  const f = await fixture(t);
  const { record, receipt } = await f.run('chain');
  const requests = [receipt.requestId];
  for (const message of ['urgent A', 'urgent B']) {
    const result = await f.service.send({ name: record.name, mode: 'urgent', message }, f.boss());
    assert.equal(result.accepted, true);
    requests.push(result.requestId);
  }
  assert.deepEqual(f.controls.stops, requests.slice(0, 2));
  const current = f.store.get(record.agentId);
  for (const request of requests.slice(0, 2)) {
    assert.throws(() => f.post(current, 'report', 'late old report', true, request));
  }
  assert.equal(f.post(current, 'report', 'progress only').accepted, true);
  const options = { taskKeys: [receipt.taskKey], followChain: true };
  const waiting = await f.wait(options);
  assert.equal(waiting.timedOut, true);
  assert.deepEqual(waiting.events, []);
  assert.equal(f.post(current, 'report', 'correct final', true).accepted, true);
  await f.finish(current);
  const all = await f.wait({ ...options, after: waiting.nextCursor });
  assert.equal(all.events.filter(event => event.final).length, 1);
  assert.equal(all.events[0].message, 'correct final');
  assert.deepEqual((await f.wait({ ...options, after: all.nextCursor })).events, []);
});

test('N03 all returns actionable question IDs and a cursor on every headless target', async t => {
  const f = await fixture(t);
  for (const target of targets) {
    const { record, receipt } = await f.run(target, { target });
    const ask = await submitCliCallback({ roster: f.filename, agentId: record.agentId, taskId: record.task.taskId,
      requestId: record.task.dispatches.at(-1).requestId, target, kind: 'ask', message: 'select an answer', env: {},
      getStore: () => f.store });
    const params = { taskKeys: [receipt.taskKey], followChain: true, barrier: 'all' };
    const result = await f.wait(params);
    assert.equal(result.events[0].question_id, submissionRef(ask.submissionId));
    assert.equal(result.events[0].type, 'question');
    assert.ok(result.nextCursor);
    assert.deepEqual((await f.wait({ ...params, after: result.nextCursor })).events, []);
    const answered = await f.service.answer({ name: record.name, question_id: result.events[0].question_id, message: 'yes' }, f.boss());
    assert.equal(answered.answered, true, JSON.stringify(answered));
  }
});

test('N04 scope and cursor checks precede reading same-name or foreign task data', async t => {
  const f = await fixture(t);
  const alpha = await f.run('alpha');
  const beta = await f.run('beta');
  const options = { names: ['alpha', 'beta'], barrier: 'all' };
  const waiting = await f.wait(options);
  assert.equal(waiting.timedOut, true);
  await assert.rejects(f.wait({ ...options, after: waiting.nextCursor + 'x' }), { code: 'invalid-cursor' });
  await assert.rejects(f.wait({ ...options, taskKeys: [alpha.receipt.taskKey] }), /not both/);
  await assert.rejects(f.wait({ names: ['alpha'], after: waiting.nextCursor }), { code: 'invalid-cursor' });
  await assert.rejects(f.wait({ names: ['alpha'] }, f.boss('different')), { code: 'task-receipt-unavailable' });
  await f.finish(alpha.record);
  assert.equal((await f.wait(options)).timedOut, true);
  await f.finish(beta.record);
  const result = await f.wait({ ...options, after: waiting.nextCursor });
  assert.deepEqual(result.events.map(event => event.name), ['alpha', 'beta']);

  const archived = [];
  for (const branch of ['left', 'right']) {
    const caller = f.boss(branch);
    const { source, conversationId } = caller[TRUSTED_CALLER];
    const ownerId = ownerIdForSource(source, conversationId);
    const member = f.seed(branch, { name: 'helper', lifetime: 'once', ownerId });
    const key = f.store.saveTaskKey(member.ownerId, member.agentId, member.task.requestId, member.task.taskId);
    const report = f.post(member, 'report', branch + ' final', true);
    const current = await f.finish(member);
    current.task.reports = [{ id: submissionRef(report.submissionId), final: true, message: branch + ' final',
      delivery: { state: 'delivered', deliveredAt: started } }];
    current.worktreeMerge = { key: 'merge-' + branch, worktreeRemoved: true };
    f.store.save(current);
    const stub = { rootOwnerId: f.ownerId, ownerId: member.ownerId, agentId: member.agentId,
      name: member.name, agentPath: branch + '/helper', target: member.target };
    const receipt = { ok: true, applied: true, worktreeRemoved: true, recordClosed: true, stubSaved: true };
    const close = () => f.store.closeMergedOnce(current, { taskKey: key, stub, receipt });
    if (branch === 'left') {
      f.store.db.exec("CREATE TEMP TRIGGER blocked_close BEFORE DELETE ON main.agents BEGIN SELECT RAISE(ABORT,'fixture-close'); END");
      assert.throws(close, /fixture-close/);
      f.store.db.exec('DROP TRIGGER blocked_close');
      assert.ok(f.store.get(member.agentId));
      assert.equal(f.store.agentStub(member.agentId), undefined);
      assert.equal(f.store.mergeReceipt(key), undefined);
    }
    assert.equal(close().stubSaved, true);
    archived.push({ stub, key, caller, submissionId: report.submissionId });
  }
  const load = await frozenSource(f.dir);
  if (load) {
    const { RosterStore: FrozenStore } = await load('roster-store.mjs');
    // Exercise the frozen writer against a roster with its historical columns.
    f.store.db.exec('ALTER TABLE team_agent_stubs ADD COLUMN role TEXT; ALTER TABLE team_agent_stubs ADD COLUMN readOnlyScout INTEGER');
    const writer = new FrozenStore(f.filename);
    try {
      writer.saveAgentStub({ agentId: 'agent-frozen-write', rootOwnerId: f.ownerId, ownerId: f.ownerId,
        name: 'helper', agentPath: 'third/helper', target: 'codex-cli' });
      for (const { key, stub, submissionId } of archived) {
        assert.equal(writer.getAgentStub(f.ownerId, stub.agentPath).agentId, stub.agentId);
        assert.equal(writer.resolveTaskKey(stub.ownerId, key).receipt.finalSubmissionId, submissionId);
      }
    } finally { writer.close(); }
  }
  for (const { key, stub, caller, submissionId } of archived) {
    assert.equal(f.store.getAgentStub(f.ownerId, stub.agentPath).agentId, stub.agentId);
    const replay = { taskKeys: [key], followChain: true };
    const exit = await f.wait(replay, caller);
    assert.equal(exit.events[0].submissionId, submissionId);
    await f.wait(replay).then(
      result => assert.deepEqual(result.events, []),
      error => assert.equal(error.code, 'task-receipt-unavailable'),
    );
  }
  await assert.rejects(f.list({ scope: 'agent', name: 'helper' }), { code: 'node-ambiguous' });
  if (!load) t.skip(ORPHAN_BASELINE_SKIP);
});

test('N05 second process commit wakes the subscribed wait without saving a selection key', async t => {
  const f = await fixture(t);
  const { record } = await f.run('external');
  let keyWrites = 0;
  const saveKey = f.store.saveTaskKey.bind(f.store);
  f.store.saveTaskKey = (...args) => { keyWrites++; return saveKey(...args); };
  const waiting = f.wait({ names: [record.name], timeoutSeconds: 5 });
  const mark = `const [{RosterStore}, filename, id] = [await import(process.argv[1]), ...process.argv.slice(2)];
    const s=new RosterStore(filename); const r=s.get(id); r.state=r.task.state='completed'; s.save(r); s.close();`;
  await exec(process.execPath, ['--input-type=module', '-e', mark, storeModule, f.filename, record.agentId]);
  const result = await waiting;
  assert.equal(result.events[0].type, 'completed');
  assert.equal(keyWrites, 0);
});

test('N06 connecting and delivery-pending states wait; refresh, abort and original cursor stay scoped', async t => {
  const f = await fixture(t);
  const { record, receipt } = await f.run('reconnect');
  const options = { taskKeys: [receipt.taskKey], followChain: true };
  for (const state of ['reconnecting', 'idle', 'awaiting_report', 'delivery_pending']) {
    const current = f.store.get(record.agentId);
    current.state = state;
    f.store.save(current);
    const wait = await f.wait(options);
    assert.equal(wait.timedOut, true);
    assert.ok(wait.nextCursor);
    assert.equal(f.store.get(record.agentId).state, state);
  }
  const controller = new AbortController();
  const aborted = f.wait({ ...options, timeoutSeconds: 9 }, { ...f.boss(), signal: controller.signal });
  await tick();
  controller.abort();
  await assert.rejects(aborted, { name: 'AbortError' });
  await f.finish(record);
  assert.equal((await f.wait(options)).events[0].type, 'completed');
});

test('U01 urgent shares the native stop/new-turn path across three adapters and replays one intent', async t => {
  const f = await fixture(t);
  for (const target of targets) {
    const { record, receipt } = await f.run(target, { target });
    const requestId = 'request-urgent-' + target;
    const args = { name: record.name, mode: 'urgent', requestId, message: 'Exact urgent body' };
    const first = await f.service.send(args, f.boss());
    assert.equal(first.accepted, true);
    const replay = await f.service.send(args, f.boss());
    assert.equal(replay.taskKey, first.taskKey);
    assert.equal(f.controls.sends.filter(item => item.requestId === requestId).length, 1);
    assert.ok(f.controls.stops.includes(receipt.requestId));
    const sent = f.controls.sends.find(item => item.requestId === requestId);
    assert.equal(sent.message, args.message);
    assert.equal(sent.cwd, record.workspace);
    assert.equal(sent.taskId, record.task.taskId);
  }
  assert.equal((await f.service.readBoard({}, f.boss())).messages.length, 0);
});

test('U02 pre-init restart retains original input once and an unproven stop starts zero turns', async t => {
  const f = await fixture(t);
  const { record } = await f.run('restart');
  f.controls.refuseStop = true;
  const before = f.controls.sends.length;
  const failed = await f.service.send({ name: record.name, message: 'not yet', mode: 'urgent' }, f.boss());
  assert.equal(failed.error.code, 'preemption-unconfirmed');
  assert.equal(f.controls.sends.length, before);
  f.controls.refuseStop = false;
  f.controls.restartFresh = true;
  const result = await f.service.send({ name: record.name, message: 'replacement input', mode: 'urgent' }, f.boss());
  assert.equal(result.accepted, true);
  const body = f.controls.sends.at(-1).message;
  assert.equal(body, 'Original task\n\nreplacement input');
});

test('U03 urgent never answers or consumes pending questions and final remains fenced', async t => {
  const f = await fixture(t);
  const { record } = await f.run('questions');
  const first = f.post(record, 'ask', 'first question');
  const second = f.post(record, 'ask', 'second question');
  const urgent = await f.service.send({ name: record.name, message: 'do the urgent side step', mode: 'urgent' }, f.boss());
  assert.equal(urgent.accepted, true);
  const current = f.store.get(record.agentId);
  assert.equal(f.store.openQuestions(current).unanswered, 2);
  assert.throws(() => f.post(current, 'report', 'premature final', true));
  assert.deepEqual(f.controls.answers, []);
  for (const receipt of [first, second]) {
    await f.service.answer({ name: record.name, question_id: submissionRef(receipt.submissionId), message: 'resolved' }, f.boss());
  }
  assert.deepEqual(f.controls.answers, [[submissionRef(first.submissionId)], [submissionRef(second.submissionId)]]);
});

test('U04 modern steer and legacy steer stay distinct and unsupported preemption writes no queue', async t => {
  const f = await fixture(t, { unsupported: true });
  const { record } = await f.run('unsupported');
  const baseline = f.controls.sends.length;
  const refused = await f.service.run({ name: record.name, message: 'try it', mode: 'steer' }, f.boss(), version);
  assert.equal(refused.error.code, 'mode-unsupported');
  assert.equal(f.store.supplements(record.agentId).length, 0);
  assert.equal(f.controls.sends.length, baseline);
  const legacy = await f.service.run({ name: record.name, message: 'legacy steer', mode: 'steer' }, f.boss());
  assert.equal(legacy.error.code, 'mode-unsupported');
  const ordinary = await f.service.run({ name: record.name, message: 'ordinary' }, f.boss(), version);
  assert.equal(ordinary.queued, true);
  assert.equal(ordinary.mode, 'queue');
});

test('U05 two processes order queue, final, cancellation and urgent through SQLite fences', async t => {
  const f = await fixture(t);
  const { record, receipt } = await f.run('concurrent');
  const external = new RosterStore(f.filename);
  try {
    f.controls.beforeStop = async current => {
      const changes = external.changed();
      assert.equal(external.requestCancel(record), false);
      assert.throws(() => external.submitParentMessage(record.agentId, { kind: 'report', message: 'old final', final: true },
        { target: record.target, taskId: record.task.taskId, requestId: receipt.requestId }));
      assert.equal(external.changed(), changes);
      assert.equal(external.get(record.agentId).task.preemption.requestId, current.task.preemption.requestId);
      const probe = `const [{RosterStore}, filename, proof] = [await import(process.argv[1]), ...process.argv.slice(2)];
        const store=new RosterStore(filename); const record=JSON.parse(proof); const before=store.changed();
        const cancelled=store.requestCancel(record); let error;
        try { store.submitParentMessage(record.agentId,{kind:'report',message:'late',final:true},
          {target:record.target,taskId:record.task.taskId,requestId:record.task.requestId}); }
        catch(failure){error=failure.code;}
        process.stdout.write(JSON.stringify({cancelled,error,writes:store.changed()-before})); store.close();`;
      const { stdout } = await exec(process.execPath, ['--input-type=module', '-e', probe, storeModule, f.filename, JSON.stringify(record)]);
      const crossProcess = JSON.parse(stdout);
      assert.equal(crossProcess.cancelled, false);
      assert.ok(crossProcess.error);
      assert.equal(crossProcess.writes, 0);
    };
    const result = await f.service.send({ name: record.name, mode: 'urgent', message: 'winning input' }, f.boss());
    assert.equal(result.accepted, true);
    assert.equal(f.controls.sends.filter(item => item.requestId === result.requestId).length, 1);
    assert.equal(external.requestCancel(record), false);
    const first = (await f.run('queue-first')).record;
    const second = (await f.run('final-first')).record;
    const postInput = await f.service.send({ name: first.name, mode: 'queue', message: 'first accepted' }, f.boss());
    assert.equal(postInput.queued, true);
    assert.throws(() => external.submitParentMessage(first.agentId, { kind: 'report', message: 'too late', final: true },
      { taskId: first.task.taskId, requestId: first.task.requestId, target: first.target }), { code: 'supplement-undelivered' });
    assert.equal(external.submitParentMessage(second.agentId, { kind: 'report', message: 'first final', final: true },
      { taskId: second.task.taskId, requestId: second.task.requestId, target: second.target }).accepted, true);
    await assert.rejects(f.service.send({ name: second.name, mode: 'queue', message: 'too late' }, f.boss()));
    assert.equal(f.store.supplements(second.agentId).length, 0);
  } finally { external.close(); }
});
