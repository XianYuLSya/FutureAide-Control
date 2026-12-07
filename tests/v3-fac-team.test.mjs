import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { BACKEND_METHODS } from '../src/agent-backend.mjs';
import { ownerIdForSource, TRUSTED_CALLER } from '../src/calling-context.mjs';
import { verifyManagedCaller } from '../src/managed-cli-policy.mjs';
import { scopedManagement } from '../src/mcp-server.mjs';
import { activeManagedRequestId } from '../src/roster-store.mjs';
import { createScopedAgents } from '../src/scoped-agents.mjs';
import { memberNameCandidates, memberPromptField } from '../src/team-folders.mjs';

const text = result => result.content[0].text;
const call = async (client, name, args = {}) => JSON.parse(text(await client.callTool({ name, arguments: args })));
const callText = async (client, name, args = {}) => text(await client.callTool({ name, arguments: args }));

function fixtureBackend() {
  const model = { provider: 'fixture', model: 'alpha' };
  const running = new Map();
  const adapter = (record, { load }) => ({
    probe: async () => ({ identity: { application: record.target }, methods: BACKEND_METHODS, treeProtocol: 1, reportProtocol: 1 }),
    create: async () => ({ sessionId: load().sessionId, modelRequestsStarted: 0 }),
    beginTask: async () => ({ treeProtocol: 1, reportProtocol: 1, throughSeq: 0 }),
    cursor: async () => ({ throughSeq: 0 }),
    model: async () => model,
    models: async () => ({ groups: [{ id: model.provider, models: [{ id: 'alpha', reasoningEfforts: ['low', 'high'] }] }],
      default: model, routableProviders: [model.provider] }),
    selectModel: async () => ({ accepted: true }),
    history: async () => ({ messages: [], hasMore: false }),
    answer: async () => ({ consumedQuestionIds: [] }),
    observe: async () => {
      const current = load();
      const busy = running.get(current.agentId) === true;
      return { sessionId: current.sessionId, taskId: current.task?.taskId, throughSeq: 0, running: busy,
        questions: [], reports: [], changes: [],
        tree: { running: busy, settled: !busy, nodes: [{ sessionId: current.sessionId, parentSessionId: null,
          name: current.name, status: busy ? 'running' : 'idle', activity: busy ? 'running' : 'idle', changes: [] }] } };
    },
    deliver: async () => {
      running.set(load().agentId, true);
      return { accepted: true, status: 'accepted', delivery: 'new-turn', turnId: `turn-${randomUUID()}`, afterSeq: 0 };
    },
    preemptTurn: async () => { running.set(load().agentId, false); return { ok: true, preempted: true, stopped: true }; },
    receipt: async () => undefined,
    turn: async () => running.get(load().agentId) ? { state: 'running', correlation: 'request-id' }
      : { state: 'ended', completionReason: { kind: 'completed' } },
    cancel: async () => { running.set(load().agentId, false); return { cancelRequested: true }; },
    destroy: async () => { running.set(load().agentId, false); return { destroyed: true, nativeSessionRetained: false }; },
  });
  return { adapter, running };
}

async function setup(t, config = {}) {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'fa-v3-team-')));
  const workspace = path.join(dir, 'workspace');
  const root = path.join(dir, 'project');
  await mkdir(workspace);
  await mkdir(root);
  // claude-cli and agy-cli members read their route from the config file.
  await writeFile(path.join(dir, 'config.json'), '{}');
  const backend = fixtureBackend();
  const service = createScopedAgents({
    workspace,
    stateDirectory: path.join(dir, 'state'),
    configFile: path.join(dir, 'config.json'),
    idleSessionCleanup: false,
    agentAutoCleanup: false,
    antigravityColdStartMonitor: false,
    presets: { worker: { target: 'codex-cli', model: 'alpha', effort: 'high', prompt: 'PRESET RULE' } },
    ...config,
  }, {
    backendAdapters: { 'codex-cli': backend.adapter, 'claude-cli': backend.adapter, 'agy-cli': backend.adapter },
    startSharedMonitor: async () => true,
    getWorkerCapacitySnapshot: async () => ({}),
  });
  const clients = [];
  const connect = async caller => {
    const server = new McpServer({ name: 'team-fixture', version: '3.0.0' });
    scopedManagement({ service })({ server, trusted: () => caller,
      ...(caller.source === 'managed-cli' ? { managedCaller: caller } : {}) });
    const client = new Client({ name: 'team-client', version: '1.0.0' });
    const [left, right] = InMemoryTransport.createLinkedPair();
    await server.connect(left);
    await client.connect(right);
    clients.push(async () => { await client.close(); await server.close(); });
    return client;
  };
  const chat = async conversationId => {
    const caller = { source: 'antigravity', conversationId, workspace };
    const ownerId = ownerIdForSource('antigravity', conversationId);
    service.store.saveOwner({ ...caller, ownerId });
    return { client: await connect(caller), ownerId };
  };
  const { client: owner, ownerId } = await chat('team-conv');
  t.after(async () => {
    try {
      for (const close of clients.reverse()) await close();
      await service.drainPolls();
      await service.flushSettlements();
      service.close();
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 5 });
    }
  });
  const record = name => service.store.named(ownerId, name);
  const managed = async name => {
    await service.poll(record(name).agentId);
    const lead = record(name);
    const caller = verifyManagedCaller(service.store, { agentId: lead.agentId, taskId: lead.task.taskId,
      requestId: activeManagedRequestId(lead.task), target: lead.target });
    return { caller, client: await connect(caller) };
  };
  return { dir, root, workspace, service, owner, ownerId, chat, record, managed, backend };
}

test('FAC_new_T takes the lowest free team number once per chat', async t => {
  const f = await setup(t);
  await mkdir(path.join(f.root, '.agents', 'team1'), { recursive: true });
  assert.equal(await callText(f.owner, 'FAC_new_T', { root: f.root }), 'team2 创建成功');
  const team = path.join(f.root, '.agents', 'team2');
  assert.ok((await stat(path.join(team, 'teams'))).isDirectory());
  assert.deepEqual(f.service.store.owner(f.ownerId).team, { name: 'team2', root: f.root, dir: team });

  assert.equal(await callText(f.owner, 'FAC_new_T', { root: f.root + path.sep }), 'team2 已存在');
  const elsewhere = path.join(f.dir, 'elsewhere');
  await mkdir(elsewhere);
  assert.equal((await call(f.owner, 'FAC_new_T', { root: elsewhere })).error.code, 'team-exists');
  assert.equal((await call(f.owner, 'FAC_new_T', { root: 'relative/project' })).error.code, 'invalid-arguments');
  assert.equal((await call(f.owner, 'FAC_new_T', { root: path.join(f.dir, 'missing') })).error.code, 'invalid-arguments');

  const other = await f.chat('other-conv');
  assert.equal(await callText(other.client, 'FAC_new_T', { root: f.root }), 'team3 创建成功');
  assert.deepEqual((await readdir(path.join(f.root, '.agents'))).sort(), ['team1', 'team2', 'team3']);
});

test('FAC_new_A numbers taken names and gives each member a folder; FAC_run only continues', async t => {
  const f = await setup(t);
  await callText(f.owner, 'FAC_new_T', { root: f.root });
  const team = path.join(f.root, '.agents', 'team1');

  const first = await call(f.owner, 'FAC_new_A', { name: 'worker', message: 'one' });
  assert.deepEqual(Object.keys(first), ['name', 'result', 'taskKey', 'wakeCmd']);
  assert.equal(first.name, 'worker');
  assert.equal(first.result, 'worker 创建成功');
  const second = await call(f.owner, 'FAC_new_A', { name: 'worker', message: 'two' });
  assert.equal(second.name, 'worker2');
  assert.equal(second.result, 'worker2 创建成功');
  assert.equal((await call(f.owner, 'FAC_new_A', { name: 'worker1', message: 'three' })).name, 'worker1');
  assert.equal((await call(f.owner, 'FAC_new_A', { name: 'worker1', message: 'four' })).name, 'worker3');
  assert.equal((await call(f.owner, 'FAC_new_A', { name: 'teams', message: 'shared folder name' })).name, 'teams2');
  assert.equal((await call(f.owner, 'FAC_new_A', { name: 'a:b', message: 'bad folder' })).error.code, 'invalid-name');
  assert.equal((await call(f.owner, 'FAC_new_A', { name: 'lead/child', message: 'path' })).error.code, 'invalid-name');
  // com2…com9 are device names on Windows, so the numbering skips them.
  assert.equal((await call(f.owner, 'FAC_new_A', { name: 'com', message: 'device stem' })).name, 'com');
  assert.equal((await call(f.owner, 'FAC_new_A', { name: 'com', message: 'device stem' })).name, 'com10');
  assert.deepEqual((await readdir(team)).sort(), ['com', 'com10', 'teams', 'teams2', 'worker', 'worker1', 'worker2', 'worker3']);

  const member = f.record('worker2');
  assert.equal(member.team, 'team1');
  assert.equal(member.teamDir, team);
  assert.equal(member.teamFolder, path.join(team, 'worker2'));
  assert.equal(member.presetPrompt, 'PRESET RULE');
  assert.equal(member.target, 'codex-cli');
  assert.equal(memberPromptField(member).presetPrompt,
    `你的目录：${path.join(team, 'worker2')}。你自己测试用的临时脚本、工具、文档放这里；公用、非你专项使用的放 ${path.join(team, 'teams')}。\n\nPRESET RULE`);

  const missing = await call(f.owner, 'FAC_run', { name: 'ghost', message: 'hello' });
  assert.equal(missing.error.code, 'agent-not-found');
  assert.match(missing.error.message, /FAC_new_A/);
  const continued = await call(f.owner, 'FAC_run', { name: 'worker2', message: 'next step' });
  assert.equal(continued.name, 'worker2');
  assert.equal(continued.result, undefined);
  assert.ok(continued.taskKey);
  assert.equal(f.record('worker2').agentId, member.agentId);
  assert.equal(f.service.store.list(f.ownerId).length, 7);
});

test('managed members join the lead\'s team, cannot create one, and numbering spans branches', async t => {
  const f = await setup(t);
  await callText(f.owner, 'FAC_new_T', { root: f.root });
  const team = path.join(f.root, '.agents', 'team1');
  await call(f.owner, 'FAC_new_A', { name: 'lead', message: 'lead the branch' });
  await call(f.owner, 'FAC_new_A', { name: 'worker', message: 'sibling branch' });
  const { caller, client } = await f.managed('lead');

  const tools = (await client.listTools()).tools.map(tool => tool.name);
  assert.ok(!tools.includes('FAC_new_T'));
  assert.ok(tools.includes('FAC_new_A'));
  assert.equal((await call(client, 'FAC_new_T', { root: f.root })).error.code, 'unknown-tool');
  await assert.rejects(f.service.newTeam({ root: f.root }, { [TRUSTED_CALLER]: caller }), { code: 'permission-denied' });

  const child = await call(client, 'FAC_new_A', { name: 'worker', message: 'child task' });
  assert.equal(child.name, 'worker2');
  assert.equal(child.result, 'worker2 创建成功');
  const record = f.record('worker2');
  assert.equal(record.parentAgentId, f.record('lead').agentId);
  assert.equal(record.teamFolder, path.join(team, 'worker2'));
  assert.equal((await call(client, 'FAC_run', { name: 'worker', message: 'not mine' })).error.code, 'permission-denied');
  assert.equal((await call(client, 'FAC_run', { name: 'worker2', message: 'mine' })).name, 'worker2');
});

test('removing a member deletes its folder but never what a link inside points to', async t => {
  const f = await setup(t, { agentAutoCleanup: true });
  await callText(f.owner, 'FAC_new_T', { root: f.root });
  const team = path.join(f.root, '.agents', 'team1');

  await call(f.owner, 'FAC_new_A', { name: 'scratch', message: 'make notes' });
  const folder = path.join(team, 'scratch');
  await writeFile(path.join(folder, 'note.md'), 'temporary');
  const outside = path.join(f.dir, 'outside');
  await mkdir(outside);
  await writeFile(path.join(outside, 'precious.txt'), 'keep me');
  await symlink(outside, path.join(folder, 'linked'), 'junction');
  await f.service.poll(f.record('scratch').agentId);
  const deleted = await call(f.owner, 'FAC_team', { action: 'delete', name: 'scratch' });
  assert.equal(deleted.ok, true, JSON.stringify(deleted));
  await assert.rejects(lstat(folder), { code: 'ENOENT' });
  assert.equal(await readFile(path.join(outside, 'precious.txt'), 'utf8'), 'keep me');
  assert.ok((await stat(path.join(team, 'teams'))).isDirectory());

  await call(f.owner, 'FAC_new_A', { name: 'done', message: 'finish' });
  const member = f.record('done');
  await f.service.poll(member.agentId);
  f.backend.running.set(member.agentId, false);
  const finished = f.record('done');
  finished.state = 'completed';
  finished.task.state = 'completed';
  finished.task.finishedAt = new Date(Date.now() - 60000).toISOString();
  finished.task.reports = [{ id: randomUUID(), final: true, message: 'done', delivery: { state: 'delivered' } }];
  f.service.store.save(finished);
  const collected = await f.service.gc({ onceRetentionMs: 0, idleRetentionMs: 0, nowMs: Date.now() + 2 * 86400000 });
  assert.deepEqual(collected.removed.map(entry => entry.name), ['done']);
  await assert.rejects(lstat(path.join(team, 'done')), { code: 'ENOENT' });
});

test('without a team FAC_new_A still numbers names and creates no folders', async t => {
  const f = await setup(t);
  assert.equal((await call(f.owner, 'FAC_new_A', { name: 'worker', message: 'one' })).name, 'worker');
  assert.equal((await call(f.owner, 'FAC_new_A', { name: 'worker', message: 'two' })).name, 'worker2');
  assert.equal((await call(f.owner, 'FAC_new_A', { name: 'a:b', message: 'plain name' })).name, 'a:b');
  assert.equal(f.record('worker2').teamFolder, undefined);
  assert.deepEqual(memberPromptField(f.record('worker2')), { presetPrompt: 'PRESET RULE' });
  await assert.rejects(lstat(path.join(f.root, '.agents')), { code: 'ENOENT' });
  await assert.rejects(lstat(path.join(f.workspace, '.agents')), { code: 'ENOENT' });
});

test('FAC_new_A takes an explicit target, model and effort over the preset', async t => {
  const f = await setup(t);
  const created = await call(f.owner, 'FAC_new_A', { name: 'worker', message: 'one', target: 'claude-cli', effort: 'low' });
  assert.equal(created.result, 'worker 创建成功');
  const member = f.record('worker');
  assert.equal(member.target, 'claude-cli');
  assert.equal(member.modelPin?.model, 'alpha', 'the preset still supplies the model');
  assert.equal(member.modelPin?.reasoningEffort, 'low');
  assert.equal(member.presetPrompt, 'PRESET RULE');

  await call(f.owner, 'FAC_new_A', { name: 'solo', message: 'two', target: 'agy-cli', model: 'alpha', effort: 'high' });
  assert.equal(f.record('solo').target, 'agy-cli');
  assert.equal(f.record('solo').modelPin?.reasoningEffort, 'high');
  assert.equal((await call(f.owner, 'FAC_new_A', { name: 'bad', message: 'x', target: 'codex-desktop' })).error.code,
    'invalid-arguments');
});

test('numbered names continue the trailing number', () => {
  const take = (base, count) => { const names = memberNameCandidates(base); return Array.from({ length: count }, () => names.next().value); };
  assert.deepEqual(take('worker', 3), ['worker', 'worker2', 'worker3']);
  assert.deepEqual(take('reviewer1', 3), ['reviewer1', 'reviewer2', 'reviewer3']);
  assert.deepEqual(take('check-09', 2), ['check-09', 'check-10']);
});
