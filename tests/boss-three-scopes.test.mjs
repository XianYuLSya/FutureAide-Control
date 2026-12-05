import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

import { makeScopedServer, scopedManagement } from '../src/mcp-server.mjs';
import { TRUSTED_CALLER } from '../src/calling-context.mjs';
import { RosterStore } from '../src/roster-store.mjs';
import { compactAgent, compactCreate, compactList, compactWait } from '../src/tool-view.mjs';
import { startAntigravityCallerBridge } from '../src/antigravity-caller-bootstrap.mjs';
import { startHttpService, startReportService } from '../src/claude-report-server.mjs';

const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function withTempDir(t, prefix = 'boss-three-scopes-') {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  t.after(async () => { await rm(dir, { recursive: true, force: true }).catch(() => {}); });
  return dir;
}

async function connectMcp(service, { env, configPath } = {}) {
  const server = makeScopedServer({
    configPath: configPath ?? path.join(pluginRoot, 'clean', 'scoped-mcp-config-absent.json'),
    scopedFactory: () => service,
    ...(env ? { env } : {}),
  });
  const client = new Client({ name: 'lane-c-test', version: '1.0.0' });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  await client.connect(clientSide);
  return {
    client,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

// ---------------------------------------------------------------------------
// 1. MCP 工具参数、三档名单、等待、黑板与受管 CLI 身份
// ---------------------------------------------------------------------------

test('MCP dispatch and views use the public fields and accept cached operation arguments', async (t) => {
  const calls = [];

  const mockService = {
    async resume() {},
    async create(args, extra) {
      calls.push({ op: 'create', args, caller: extra[TRUSTED_CALLER] });
      return {
        created: true,
        name: args.name,
        lifetime: args.lifetime,
        state: 'idle',
        target: args.target ?? 'codex-cli',
        actualModel: 'gpt-6.2-sol',
        requestedEffort: 'high',
        selectedEffort: 'high',
        effortSource: 'explicit',
        actualEffort: 'high',
        actualEffortSource: 'turn',
        effortAdjustment: 'exact',
        modelLocked: false,
      };
    },
    async run(args, extra) {
      calls.push({ op: 'run', args, caller: extra[TRUSTED_CALLER] });
      return {
        created: true,
        accepted: true,
        name: args.name,
        state: 'running',
        taskKey: `tk-${args.name}`,
        wakeCmd: 'fac-wait',
      };
    },
    async list(_extra, opts) {
      calls.push({ op: 'list', opts });
      if (opts.scope === 'agent') {
        return {
          scope: 'agent',
          agent: {
            name: opts.name ?? 'sample-b1',
            role: 'sample-role-b',
            target: 'codex-cli',
            state: 'awaiting_input',
            lifetime: 'once',
            actualModel: 'gpt-6.2-sol',
            actualEffort: 'high',
            requestedEffort: 'high',
            effortSource: 'default',
            agentPath: ['sample-c1', 'sample-b1'],
            parentName: 'sample-c1',
            task: { text: '实现数据库迁移与索引优化' },
            questions: [{ id: 'q-1', state: 'pending', message: '迁移脚本是否需要兼容旧字段？' }],
            reports: { latest: { summary: '已完成初版建表语句', final: false, delivery: 'pull_ready' } },
            changes: { count: 1, files: [{ path: 'src/db.mjs', operation: 'update', agentPath: ['sample-c1', 'sample-b1'] }] },
          },
        };
      }
      if (opts.scope === 'all') {
        return {
          scope: 'all',
          teams: [
            {
              ownerId: 'owner-agy-1',
              source: 'antigravity',
              workspace: 'D:\\Work\\demo-workspace',
              hasHierarchy: true,
              items: [
                {
                  name: 'sample-c1',
                  role: 'sample-role-c',
                  target: 'codex-cli',
                  state: 'running',
                  lifetime: 'once',
                  tree: {
                    nodes: [
                      { name: 'sample-c1', depth: 0, status: 'running' },
                      { name: 'sample-b1', role: 'sample-role-b', agentPath: ['sample-c1', 'sample-b1'], depth: 1, status: 'running', activity: '写 SQL', changes: [{ path: 'a.mjs' }] },
                    ],
                  },
                },
              ],
            },
            {
              ownerId: 'owner-codex-2',
              source: 'codex-desktop',
              workspace: 'D:\\OtherProject',
              hasHierarchy: false,
              items: [
                { name: 'sample-g1', role: 'sample-role-g', target: 'claude-cli', state: 'idle', lifetime: 'once' },
              ],
            },
          ],
        };
      }
      return {
        scope: opts.scope ?? 'team',
        items: [
          {
            name: 'sample-b1',
            role: 'sample-role-b',
            target: 'codex-cli',
            state: 'running',
            lifetime: 'once',
            requestedEffort: 'max',
            selectedEffort: 'high',
            actualEffort: 'high',
          },
          {
            name: 'sample-a1',
            role: 'sample-role-a',
            target: 'claude-cli',
            state: 'running',
            lifetime: 'once',
          },
        ],
      };
    },
    async wait(opts) {
      calls.push({ op: 'wait', opts });
      return {
        reason: 'event',
        timedOut: false,
        nextCursor: 'cur-1',
        items: [{ name: 'sample-b1', role: 'sample-role-b', state: 'awaiting_input', lifetime: 'once' }],
        notListed: [],
        events: [
          {
            id: 'ev-1',
            taskKey: 'tk-sample-b1',
            name: 'sample-b1',
            type: 'question',
            message: '接口超时定 5s 还是 10s？',
          },
        ],
      };
    },
    async postBoard(payload) {
      calls.push({ op: 'postBoard', payload });
      return { posted: true, seq: 1, mentions: ['sample-c1/sample-b2'], woken: ['sample-b2'] };
    },
    async readBoard(payload) {
      calls.push({ op: 'readBoard', payload });
      return {
        messages: [
          { seq: 1, author: 'Boss', text: '@sample-c1/sample-b2 请确认分页上限', authorAgentId: 'internal-author', mentions: ['sample-c1/sample-b2'] },
        ],
      };
    },
    async manageCliProxy(payload) {
      calls.push({ op: 'manageCliProxy', payload });
      return { ok: true, ...payload };
    },
  };

  const mcp = await connectMcp(mockService);
  t.after(() => mcp.close());

  const directory = (await mcp.client.listTools()).tools;
  assert.equal(directory.length, 8);
  assert.equal(directory.some(({ name }) => ['futureaide_create_agent', 'futureaide_cli_proxy'].includes(name)), false);

  const badCreate = await mcp.client.callTool({
    name: 'futureaide_create_agent',
    arguments: { lifetime: 'once', target: 'codex-cli' },
  });
  assert.equal(badCreate.isError, true);
  assert.equal(JSON.parse(badCreate.content[0].text).error.code, 'invalid-arguments');

  const badRun = await mcp.client.callTool({
    name: 'fac_run',
    arguments: { message: '干活' },
  });
  assert.equal(badRun.isError, true);
  assert.equal(JSON.parse(badRun.content[0].text).error.code, 'invalid-arguments');
  const reservation = await mcp.client.callTool({ name: 'fac_run', arguments: { name: 'reserved' } });
  assert.equal(JSON.parse(reservation.content[0].text).error.code, 'invalid-arguments');
  assert.deepEqual(calls, []);

  const c1 = await mcp.client.callTool({
    name: 'futureaide_create_agent',
    arguments: { name: 'sample-b1', lifetime: 'once', target: 'codex-cli', worktree: true, proxy: 7890 },
  });
  assert.notEqual(c1.isError, true);
  const c1Body = JSON.parse(c1.content[0].text);
  assert.equal(c1Body.name, 'sample-b1');
  assert.equal(c1Body.actualEffort, 'high');
  for (const noisy of ['requestedEffort', 'effortSource', 'selectedEffort', 'actualEffortSource', 'effortAdjustment', 'modelLocked']) {
    assert.equal(noisy in c1Body, false, `${noisy} must be stripped from default compact view`);
  }
  assert.deepEqual(calls[0].args, {
    name: 'sample-b1',
    lifetime: 'once',
    target: 'codex-cli',
    worktree: true,
    workspaceMode: 'worktree',
    proxy: 7890,
  });

  const r2 = await mcp.client.callTool({
    name: 'fac_run',
    arguments: { name: 'sample-b2', message: '补齐迁移测试', worktree: false, client: 'codex-cli', timeout_minutes: 75, proxy: 'direct' },
  });
  assert.notEqual(r2.isError, true);
  const r2Body = JSON.parse(r2.content[0].text);
  assert.deepEqual(r2Body, { name: 'sample-b2', taskKey: 'tk-sample-b2', wakeCmd: 'fac-wait' });
  assert.equal(calls[1].args.worktree, false);
  assert.equal(calls[1].args.workspaceMode, 'inherit');
  assert.equal(calls[1].args.proxy, 'direct');
  assert.equal(calls[1].args.target, 'codex-cli');
  assert.equal(calls[1].args.timeoutMinutes, undefined);

  const retiredFilter = await mcp.client.callTool({
    name: 'futureaide_list_agents',
    arguments: { scope: 'team', role: 'sample-role-b' },
  });
  assert.equal(retiredFilter.isError, true);
  assert.equal(JSON.parse(retiredFilter.content[0].text).error.code, 'invalid-arguments');
  const roster = JSON.parse((await mcp.client.callTool({
    name: 'futureaide_list_agents',
    arguments: { scope: 'team' },
  })).content[0].text);
  assert.equal(roster.scope, 'team');
  assert.deepEqual(roster.items.map(item => item.name), ['sample-b1', 'sample-a1']);
  assert.equal('requestedEffort' in roster.items[0], false);
  assert.doesNotMatch(JSON.stringify(roster), /"role":/);
  const currentRoster = JSON.parse((await mcp.client.callTool({ name: 'fac_list', arguments: {} })).content[0].text);
  assert.deepEqual(currentRoster.items.map(item => item.name), ['sample-b1', 'sample-a1']);
  assert.doesNotMatch(JSON.stringify(currentRoster), /"role":/);

  const agentDetail = JSON.parse((await mcp.client.callTool({
    name: 'futureaide_list_agents',
    arguments: { scope: 'agent', name: 'sample-c1/sample-b1' },
  })).content[0].text);
  assert.equal(agentDetail.scope, 'agent');
  assert.equal(agentDetail.agent.path, 'sample-c1/sample-b1');
  assert.equal(agentDetail.agent.parent, 'sample-c1');
  assert.equal(agentDetail.agent.questions[0].message, '迁移脚本是否需要兼容旧字段？');
  assert.equal(agentDetail.agent.changes.files[0].path, 'src/db.mjs');
  assert.doesNotMatch(JSON.stringify(agentDetail), /"role":/);

  const allOverview = JSON.parse((await mcp.client.callTool({
    name: 'futureaide_list_agents',
    arguments: { scope: 'all' },
  })).content[0].text);
  assert.equal(allOverview.scope, 'all');
  assert.equal(allOverview.totalTeams, 2);
  assert.equal(allOverview.teams[0].source, 'antigravity');
  assert.equal(allOverview.teams[0].hasHierarchy, true);
  assert.deepEqual(allOverview.teams[0].items[0].team, [
    { path: 'sample-b1', state: 'running', activity: '写 SQL', files: 1 },
  ]);
  assert.equal(allOverview.teams[1].hasHierarchy, false);

  const waitRes = JSON.parse((await mcp.client.callTool({
    name: 'fac_wait',
    arguments: { name: 'sample-b1', barrier: 'all' },
  })).content[0].text);
  const { names, barrier, timeoutSeconds } = calls.find(c => c.op === 'wait').opts;
  assert.deepEqual([names, barrier, timeoutSeconds], [['sample-b1'], 'all', 45]);
  assert.equal(waitRes.events[0].message, '接口超时定 5s 还是 10s？');
  assert.equal(waitRes.events[0].id, undefined);
  assert.equal(waitRes.events[0].taskKey, 'tk-sample-b1');

  // 5) 团队会议室黑板 post / read
  const posted = JSON.parse((await mcp.client.callTool({
    name: 'futureaide_board_post',
    arguments: { message: '@sample-c1/sample-b2 请确认分页上限' },
  })).content[0].text);
  assert.equal(posted.posted, true);

  const boardRead = JSON.parse((await mcp.client.callTool({
    name: 'fac_board',
    arguments: { limit: 15, after_seq: 0 },
  })).content[0].text);
  assert.equal(boardRead.messages[0].text, '@sample-c1/sample-b2 请确认分页上限');
  assert.equal(boardRead.messages[0].authorAgentId, undefined);
  assert.deepEqual(calls.find(c => c.op === 'readBoard').payload, { limit: 15, afterSeq: 0 });

  // 6) CLI 代理绑定工具 futureaide_cli_proxy
  const proxyStatus = JSON.parse((await mcp.client.callTool({
    name: 'futureaide_cli_proxy',
    arguments: {},
  })).content[0].text);
  assert.deepEqual(proxyStatus, { ok: true, action: 'status', target: 'all' });

  const proxyBind = JSON.parse((await mcp.client.callTool({
    name: 'fac_team',
    arguments: { action: 'proxy', target: 'codex-cli', proxy: 17913 },
  })).content[0].text);
  assert.deepEqual(proxyBind, { ok: true, action: 'bind', target: 'codex-cli', proxy: 17913 });
});

test('FUTUREAIDE_MANAGED_CLI=1 requires a dispatch and exposes the same tools for every verified member', async (t) => {
  const managedEnv = { FUTUREAIDE_MANAGED_CLI: '1', FUTUREAIDE_PARENT_AGENT_ID: 'agent-lead-001' };
  assert.throws(() => makeScopedServer({ env: managedEnv }), /Missing managed codex-cli dispatch\./);

  const workspace = await withTempDir(t);
  const stateDirectory = path.join(workspace, 'state');
  await mkdir(stateDirectory);
  const store = new RosterStore(path.join(stateDirectory, 'roster.sqlite'));
  const tokenFile = path.join(workspace, 'desktop-token.json');
  const configPath = path.join(workspace, 'config.json');
  await writeFile(configPath, JSON.stringify({ workspace }));
  const ownerId = 'owner-root-boss';
  let capturedCaller = null;
  const service = {
    store,
    async run(args, extra) {
      capturedCaller = extra[TRUSTED_CALLER];
      return { name: args.name, state: 'running', taskKey: 'tk-' + args.name };
    },
  };
  try {
    const report = await startReportService({ store, port: 0,
      antigravityCallerTokenFile: tokenFile, management: scopedManagement({ service }) });
    try {
      for (const [index, role] of ['lead', 'review', 'base'].entries()) {
        const agentId = 'agent-lead-' + index;
        const taskId = 'task-lead-' + index;
        const requestId = 'request-lead-' + index;
        const name = role + '1';
        store.insert({ agentId, name, role, ownerId, workspace, target: 'codex-cli', state: 'running',
          task: { taskId, state: 'running', dispatches: [{ requestId }] } });
        const mcp = await connectMcp(service, { configPath, env: {
          ...managedEnv,
          FUTUREAIDE_PARENT_AGENT_ID: agentId,
          FUTUREAIDE_PARENT_TASK_ID: taskId,
          FUTUREAIDE_PARENT_REQUEST_ID: requestId,
          FUTUREAIDE_ROSTER_PATH: store.location,
          FUTUREAIDE_ANTIGRAVITY_CALLER_TOKEN_FILE: tokenFile,
        } });
        try {
          const { tools } = await mcp.client.listTools();
          const names = tools.map(item => item.name);
          assert.deepEqual(names, ['ask_parent', 'report_parent', 'feedback', 'fac_run', 'fac_wait',
            'fac_answer', 'fac_list', 'fac_board', 'fac_team', 'fac_status', 'fac_inspect']);
          const denied = await mcp.client.callTool({ name: 'fac_team', arguments: { action: 'strays' } });
          assert.equal(JSON.parse(denied.content[0].text).error.code, 'permission-denied');
          const ran = await mcp.client.callTool({
            name: 'fac_run', arguments: { name: 'worker', message: '处理子任务' },
          });
          assert.notEqual(ran.isError, true, ran.content[0].text);
          assert.deepEqual(capturedCaller, {
            source: 'managed-cli', nativeSessionId: agentId, callerAgentId: agentId, parentAgentId: agentId,
            callerTaskId: taskId, callerRequestId: requestId, target: 'codex-cli',
            ownerId, workspace, rootOwnerId: ownerId, callerName: name, callerPath: name,
          });
        } finally { await mcp.close(); }
      }
    } finally { await report.close(); }
  } finally { store.close(); }
});

// ---------------------------------------------------------------------------
// 2. tool-view 独立单元测试：6 冗余字段剔除、三档格式化与内联 wait 正文兜底
// ---------------------------------------------------------------------------

test('tool-view strips 6 noisy effort fields and formats flat all-scope items by caller', () => {
  const noisyEntry = {
    name: 'sample-b1',
    role: 'sample-role-b',
    target: 'codex-cli',
    state: 'running',
    lifetime: 'once',
    actualModel: 'gpt-6.2-sol',
    requestedEffort: 'max',
    effortSource: 'explicit',
    selectedEffort: 'high',
    actualEffort: 'high',
    actualEffortSource: 'turn-confirmed',
    effortAdjustment: 'clamped',
    modelLocked: true,
    ownerId: 'owner-1',
    source: 'antigravity',
    workspace: 'D:\\RepoA',
    agentPath: ['sample-c1', 'sample-b1'],
  };

  const single = compactAgent(noisyEntry);
  assert.equal('role' in single, false);
  assert.equal(single.path, 'sample-c1/sample-b1');
  assert.equal(single.actualEffort, 'high');
  for (const field of ['requestedEffort', 'effortSource', 'selectedEffort', 'actualEffortSource', 'effortAdjustment', 'modelLocked']) {
    assert.equal(field in single, false);
    assert.equal(field in compactCreate({ ...noisyEntry, created: true }), false);
  }

  const grouped = compactList({ items: [noisyEntry] }, { scope: 'all' });
  assert.equal(grouped.scope, 'all');
  assert.equal(grouped.teams.length, 1);
  assert.equal(grouped.teams[0].ownerId, 'owner-1');
  assert.equal(grouped.teams[0].hasHierarchy, true);

  const waited = compactWait({
    items: [],
    notListed: [],
    events: [{ id: 'e1', type: 'final', name: 'sample-b1', body: { text: '全部接口已联调通过' } }],
  });
  assert.equal(waited.events[0].message, '全部接口已联调通过');
});

// ---------------------------------------------------------------------------
// 3. antigravity-caller-bootstrap 动态刷新 tools/list 与断连缓存回退
// ---------------------------------------------------------------------------

test('antigravity-caller-bootstrap dynamically refreshes tools/list and falls back to last cached schema on error', async (t) => {
  const dir = await withTempDir(t, 'agy-dyn-schema-');
  const tokenFile = path.join(dir, 'antigravity-caller.json');
  let exposeNewTools = false;
  let forceOffline = false;

  const remoteService = await startHttpService({
    port: 0,
    antigravityCallerTokenFile: tokenFile,
    resolveCaller: async () => { throw Object.assign(new Error('not claude'), { code: 'caller-unresolved' }); },
    management: ({ server }) => {
      server.registerTool('fac_status', { description: 'Status v1', inputSchema: {} }, async () => ({
        content: [{ type: 'text', text: '{"ok":true}' }],
      }));
      if (exposeNewTools) {
        server.registerTool('fac_board', { description: 'Post to team board', inputSchema: {} }, async () => ({
          content: [{ type: 'text', text: '{"posted":true}' }],
        }));
      }
    },
  });
  t.after(() => remoteService.close());

  const bridge = await startAntigravityCallerBridge({
    port: remoteService.port,
    tokenFile,
    coldStartMonitor: false,
    env: { ANTIGRAVITY_CONVERSATION_ID: 'conv-schema-refresh', ANTIGRAVITY_WORKSPACE: dir },
    request: async (opts) => {
      if (forceOffline) throw Object.assign(new Error('ECONNREFUSED'), { code: 'ECONNREFUSED' });
      const { postLoopbackJsonRpc } = await import('../src/antigravity-caller-bootstrap.mjs');
      return postLoopbackJsonRpc(opts);
    },
    log: () => {},
  });
  t.after(() => bridge.close());

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'agy-schema-client', version: '1.0.0' });
  await bridge.server.connect(serverTransport);
  await client.connect(clientTransport);
  t.after(() => client.close());

  // 初始只有 1 个工具
  const firstList = await client.listTools();
  assert.deepEqual(firstList.tools.map(x => x.name), ['fac_status']);

  // 远端升级暴露新工具后，无需重启 bridge，再次 listTools 动态拿到新 schema
  exposeNewTools = true;
  const secondList = await client.listTools();
  assert.deepEqual(secondList.tools.map(x => x.name), ['fac_status', 'fac_board']);

  // 远端瞬时不可达时，回退上次成功缓存的 2 个工具而非空列表
  forceOffline = true;
  const fallbackList = await client.listTools();
  assert.deepEqual(fallbackList.tools.map(x => x.name), ['fac_status', 'fac_board']);
});

