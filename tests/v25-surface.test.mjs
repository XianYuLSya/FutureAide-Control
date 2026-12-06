import assert from 'node:assert/strict';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import test, { after } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { RosterStore, activeManagedRequestId } from '../src/roster-store.mjs';
import { createScopedAgents } from '../src/scoped-agents.mjs';
import { startHttpService } from '../src/claude-report-server.mjs';
import { runMonitorHandover } from '../src/monitor-handover.mjs';
import { MONITOR_LEASE } from '../src/shared-monitor.mjs';
import { scopedManagement } from '../src/mcp-server.mjs';
import { allowedCallbackTools, claudeTurnArguments } from '../src/claude-cli-runner.mjs';
import { buildCodexCliArgs } from '../src/codex-cli-runner.mjs';
import { submitCliCallback } from '../src/cli-callback-bridge.mjs';
import { TRUSTED_CALLER, ownerIdFor, ownerIdForSource } from '../src/calling-context.mjs';
import { inboxPath } from '../src/feedback-inbox.mjs';
import { inputWakeCursor } from '../src/scoped-wait.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const runProcess = promisify(execFile);
const frozenSha = '98028c7dc33e29fcac36b2a4b17696f9350cd815';
const publicFrozenSha = '1fc8a8288e51876969a0ef388499e8f15b75da0e';
const ORPHAN_BASELINE_SKIP = 'Historical v2.4 baseline commit is omitted from stateless orphan public repository';
const sessionId = '853adcf6-0864-4cad-a235-54fbd71341b1';
const conversationId = 'v25-offline-owner';
const targets = ['codex-cli', 'claude-cli', 'agy-cli'];
const operations = ['run', 'wait', 'answer', 'list', 'board', 'team', 'status', 'inspect'];
const publicNames = ['FAC_run', 'FAC_answer', 'FAC_team'];
const v25Names = operations.map(name => 'futureaide_' + name);
const callbacks = ['ask_parent', 'report_parent', 'feedback'];
const currentCallbacks = ['FAC_ask', 'FAC_report'];
const frozenBase = [...callbacks, 'futureaide_board_post', 'futureaide_board_read'];
const frozenReview = [...frozenBase, ...['run_agent', 'answer_agent', 'list_agents', 'wait_agents', 'read_report', 'cancel_agent'].map(name => 'futureaide_' + name)];
const frozenLead = [...frozenBase, ...['run_agent', 'create_agent', 'send_agent', 'answer_agent', 'list_agents', 'wait_agents',
  'team', 'read_report', 'agent_changes', 'inspect_agent', 'cancel_agent', 'delete_agent'].map(name => 'futureaide_' + name)];
const frozenOwner = ['feedback', 'status', 'cli_proxy', 'run_agent', 'create_agent', 'send_agent', 'answer_agent',
  'list_agents', 'wait_agents', 'board_post', 'board_read', 'team', 'read_report', 'agent_changes', 'inspect_agent',
  'cancel_agent', 'delete_agent'].map(name => 'futureaide_' + name);
const managedNames = [...currentCallbacks, ...publicNames];

const isolatedEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
  !/^(?:FUTUREAIDE_|DSH_|WORK_WORKFLOW_|ANTIGRAVITY_|AGY_|CLAUDE_|CODEX_|GIT_|OPENAI_|ANTHROPIC_|GOOGLE_|GEMINI_|HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY|NODE_OPTIONS)/i.test(name)));
function sandboxEnv(home) {
  return { ...isolatedEnv, HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home,
    XDG_CONFIG_HOME: home, CODEX_HOME: path.join(home, '.codex'), CLAUDE_CONFIG_DIR: path.join(home, '.claude'),
    AGY_HOME: path.join(home, '.agy'), TEMP: home, TMP: home, TMPDIR: home,
    GIT_CONFIG_GLOBAL: path.join(home, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1', NO_PROXY: '127.0.0.1,localhost' };
}

let frozen;
let freezeDirectory;
after(async () => {
  if (freezeDirectory) await rm(freezeDirectory, { recursive: true, force: true, maxRetries: 5 });
});

async function frozenPackage() {
  return frozen ??= (async () => {
    freezeDirectory = await mkdtemp(path.join(tmpdir(), 'fa-v25-frozen-'));
    const env = sandboxEnv(freezeDirectory);
    const repo = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: root, env, encoding: 'utf8', windowsHide: true }).trim();
    const prefix = execFileSync('git', ['rev-parse', '--show-prefix'], { cwd: root, env, encoding: 'utf8', windowsHide: true }).trim().replace(/\/$/, '');
    if (!prefix && spawnSync('git', ['-C', repo, 'cat-file', '-e', `${publicFrozenSha}^{commit}`], { env, windowsHide: true }).status !== 0) {
      return null;
    }
    const targetSha = prefix ? frozenSha : publicFrozenSha;
    const sources = ['/src', '/package.json'].map(item => prefix ? prefix + item : item.slice(1));
    if (process.platform === 'win32') {
      const archive = path.join(freezeDirectory, 'frozen.zip');
      const out = path.join(freezeDirectory, 'tree');
      execFileSync('git', ['archive', '--format=zip', '--output=' + archive, targetSha, ...sources], { cwd: repo, env, windowsHide: true });
      execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        'Add-Type -AssemblyName System.IO.Compression.FileSystem; [IO.Compression.ZipFile]::ExtractToDirectory($env:FA_FIXTURE_ZIP,$env:FA_FIXTURE_TREE,[Text.Encoding]::UTF8)'],
      { env: { ...env, FA_FIXTURE_ZIP: archive, FA_FIXTURE_TREE: out }, windowsHide: true });
    } else {
      const archive = path.join(freezeDirectory, 'frozen.tar');
      const out = path.join(freezeDirectory, 'tree');
      await mkdir(out);
      execFileSync('git', ['archive', '--format=tar', '--output=' + archive, targetSha, ...sources], { cwd: repo, env, windowsHide: true });
      execFileSync('tar', ['-xf', archive, '-C', out], { env, windowsHide: true });
    }
    const folder = prefix ? path.join(freezeDirectory, 'tree', prefix) : path.join(freezeDirectory, 'tree');
    await symlink(path.join(root, 'node_modules'), path.join(folder, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
    const load = name => import(pathToFileURL(path.join(folder, 'src', name + '.mjs')).href);
    const [mcp, report, claude, scoped] = await Promise.all(['mcp-server', 'claude-report-server', 'claude-cli-runner', 'scoped-agents'].map(load));
    return { folder, mcp, report, claude, scoped };
  })();
}

async function fixture(t, { backendProvider, claudeInbox } = {}) {
  const home = await mkdtemp(path.join(tmpdir(), 'fa-v25-surface-'));
  const workspace = path.join(home, 'workspace');
  const configFile = path.join(home, 'config.json');
  const stateDirectory = path.join(home, 'state');
  const desktop = path.join(home, 'desktop-token.json');
  const managed = path.join(home, 'managed-cli-caller.json');
  const env = sandboxEnv(home);
  await mkdir(workspace);
  const teamConfigPath = path.join(home, 'roles.md');
  const config = { configFile, workspace, stateDirectory, teamConfigPath, idleSessionCleanup: false, antigravityColdStartMonitor: false,
    antigravityCallerTokenFile: desktop, disabledTargets: ['dsh', 'codex-desktop'], reportPort: 0 };
  await writeFile(configFile, JSON.stringify(config));
  const store = new RosterStore(path.join(stateDirectory, 'roster.sqlite'), { teamConfigPath });
  const trace = { create: [], deliver: [], answer: [], cancel: [], destroy: [], history: [], preempt: [] };
  const ownerId = ownerIdForSource('antigravity', conversationId);
  const close = [];
  const cleanup = fn => close.push(fn);
  t.after(async () => {
    try { for (const end of close.reverse()) await end(); }
    finally {
      store.close();
    await rm(home, { recursive: true, force: true, maxRetries: 8 });
    }
  });
  const known = { treeProtocol: 1, reportProtocol: 1, methods: [] };
  const backend = target => (record, { load }) => {
    const mark = (kind, args) => trace[kind].push({ target, id: record.agentId, readOnly: record.readOnlyScout, ...args });
    return {
      probe: async () => ({ ...known, identity: { application: target } }),
      models: async () => ({ groups: [{ id: target, models: [
        { id: 'offline-fixture', reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'medium' },
      ] }], default: { provider: target, model: 'offline-fixture', reasoningEffort: 'medium' } }),
      model: async () => ({ model: 'offline-fixture', reasoningEffort: 'medium' }),
      create: async () => { mark('create'); return { sessionId: record.sessionId, modelRequestsStarted: 0 }; },
      beginTask: async () => known, cursor: async () => ({ throughSeq: 0 }),
      observe: async () => {
        const current = load();
        const running = trace.deliver.some(delivery => delivery.id === current.agentId) && current.task?.cancelRequested !== true;
        return { sessionId: current.sessionId, taskId: current.task?.taskId, running, throughSeq: 0,
          reports: [], questions: [], tree: { settled: !running, running, nodes: [] } };
      },
      history: async () => { mark('history'); return { messages: [{ role: 'assistant', text: 'private test conversation' }], hasMore: false }; },
      receipt: async () => undefined,
      selectModel: async () => ({ accepted: true }),
      deliver: async args => { mark('deliver', args); return { accepted: true, status: 'accepted', afterSeq: 0 }; },
      turn: async () => ({ state: 'running' }),
      preemptTurn: async (_record, args) => { mark('preempt', args); return { ok: true, stopped: true, sessionResumable: true, sessionId }; },
      answer: async args => { mark('answer', args); return { consumedQuestionIds: args.questionIds ?? [] }; },
      cancel: async () => { mark('cancel'); return { cancelRequested: true, cancelVerified: true }; },
      destroy: async () => { mark('destroy'); return { destroyed: true }; },
    };
  };
  const options = { store, backendAdapters: Object.fromEntries(targets.map(target => [target, backendProvider?.(target, backend(target)) ?? backend(target)])),
    startSharedMonitor: async () => true, notifyDesktop: async () => ({ delivered: false }), ...(claudeInbox ? { claudeInbox } : {}) };
  const service = createScopedAgents(config, options);

  const member = (name, { role = 'builder', target = 'codex-cli', parent, owner = ownerId, scout = false, running = true,
    worktreePath, lifetime = 'once', message = 'seed task' } = {}) => {
    const agentId = 'agent-' + name;
    const taskId = 'task-' + name;
    const requestId = 'request-' + name;
    const record = { agentId, name, role, target, ownerId: parent?.ownerId ?? owner, parentAgentId: parent?.agentId,
      readOnlyScout: scout, workspace, rootWorkspace: workspace, lifetime, state: running ? 'running' : 'idle',
      created: true, sessionId: 'sid-' + name, ...(worktreePath ? { workspace: worktreePath, worktreePath } : {}),
      task: { taskId, requestId, state: running ? 'running' : 'completed', message, startedAt: new Date().toISOString(),
        reports: [], answers: [], dispatches: [{ requestId, accepted: true, state: 'running', message }] } };
    store.insert(record);
    record.taskKey = store.saveTaskKey(record.ownerId, agentId, requestId, taskId);
    return record;
  };
  async function listener({ older, useService, resolveCaller } = {}) {
    const report = older ? older.report : { startHttpService };
    const management = older ? older.mcp.scopedManagement : scopedManagement;
    const selectedService = useService ?? (older ? older.scoped.createScopedAgents(config, options) : service);
    const server = await report.startHttpService({ store, rosterId: store.identity(), port: 0, antigravityCallerTokenFile: desktop, managedCliTokenFile: managed,
      teamConfigPath, management: management({ service: selectedService }), resolveCaller: resolveCaller ?? (async () => ({ sessionId, cwd: workspace, pid: process.pid })) });
    cleanup(() => server.close());
    await writeFile(configFile, JSON.stringify({ ...config, reportPort: server.port }));
    return server;
  }
  return { home, env, config, configFile, desktop, managed, workspace, store, service, trace, member, listener, cleanup, ownerId };
}

async function stdio(box, script, { args = [], env = {}, folder = root, cleanup = true, entry } = {}) {
  const transport = new StdioClientTransport({ command: entry?.command ?? process.execPath,
    args: entry ? [path.resolve(folder, entry.args[0]), ...entry.args.slice(1)] : [path.join(folder, 'src', script + '.mjs'), ...args],
    cwd: box.workspace, env: { ...box.env, FUTUREAIDE_CONFIG: box.configFile, ...env }, stderr: 'pipe' });
  const client = new Client({ name: 'v25-surface-test', version: '1.0.0' });
  await client.connect(transport);
  if (cleanup) box.cleanup(() => client.close());
  return { client, transport };
}

function managedEnv(box, record, overrides) {
  return { FUTUREAIDE_MANAGED_CLI: '1', FUTUREAIDE_ROSTER_PATH: box.store.location,
    FUTUREAIDE_MANAGED_CLI_TOKEN_FILE: box.managed, FUTUREAIDE_MANAGED_TARGET: record.target,
    FUTUREAIDE_PARENT_AGENT_ID: record.agentId, FUTUREAIDE_PARENT_TASK_ID: record.task.taskId,
    FUTUREAIDE_PARENT_REQUEST_ID: activeManagedRequestId(record.task), FUTUREAIDE_CALLER_OWNER_ID: record.ownerId,
    FUTUREAIDE_CALLER_WORKSPACE: box.workspace, FUTUREAIDE_CALLER_ROLE: record.role, ...overrides };
}

async function bridge(box, record, { folder = root, env = {}, cleanup = true } = {}) {
  const args = ['--' + record.target + '-reports', box.store.location, record.agentId, record.task.taskId, activeManagedRequestId(record.task), box.configFile];
  return stdio(box, 'cli-callback-bridge', { folder, env: managedEnv(box, record, env), args, cleanup });
}

async function runOfflineClaudeArgv(box, record, folder, runner, calls) {
  const mcpFile = path.join(box.home, 'claude-mcp.json');
  const mcpServer = {
    command: process.execPath,
    args: [path.join(folder, 'src', 'cli-callback-bridge.mjs'), '--claude-cli-reports',
      box.store.location, record.agentId, record.task.taskId, activeManagedRequestId(record.task), box.configFile],
    env: { ...box.env, ...managedEnv(box, record) },
    cwd: box.workspace,
    stderr: 'pipe',
  };
  await writeFile(mcpFile, JSON.stringify({ mcpServers: { test_relay: mcpServer } }));
  const stub = path.join(box.home, 'offline-claude.mjs');
  const sdk = part => pathToFileURL(path.join(root, 'node_modules', '@modelcontextprotocol/sdk/dist/esm/client', part + '.js')).href;
  await writeFile(stub, `
    import { readFile } from 'node:fs/promises';
    import { Client } from ${JSON.stringify(sdk('index'))};
    import { StdioClientTransport } from ${JSON.stringify(sdk('stdio'))};
    const args = process.argv.slice(2);
    const allowed = new Set(args[args.indexOf('--allowedTools') + 1].split(','));
    const config = JSON.parse(await readFile(args[args.indexOf('--mcp-config') + 1], 'utf8'));
    const client = new Client({ name: 'offline-claude', version: '1' });
    await client.connect(new StdioClientTransport(config.mcpServers.test_relay));
    try {
      const results = [];
      for (const call of JSON.parse(process.env.FA_FIXTURE_CALLS)) {
        if (!allowed.has('mcp__test_relay__' + call.name)) throw new Error('Claude argv does not permit ' + call.name);
        const response = await client.callTool(call);
        results.push(JSON.parse(response.content[0].text));
      }
      console.log(JSON.stringify(results));
    } finally { await client.close(); }
  `);
  const argv = runner.claudeTurnArguments({ sessionId, mcpFile, allowedTools: runner.allowedCallbackTools('test_relay', 'lead') });
  const { stdout } = await runProcess(process.execPath, [stub, ...argv], { cwd: box.workspace,
    env: { ...box.env, FA_FIXTURE_CALLS: JSON.stringify(calls) }, timeout: 15000, encoding: 'utf8', windowsHide: true });
  return JSON.parse(stdout);
}

async function rpc(box, listener, method, params = {}, { surface = 'v2.5', record, desktopSource = 'agy', headers = {}, signal } = {}) {
  const tokenPath = record ? box.managed : box.desktop;
  const token = JSON.parse(await readFile(tokenPath, 'utf8')).token;
  const identity = record ? {
    'x-futureaide-caller': 'managed-cli', 'x-futureaide-roster-id': box.store.identity(),
    'x-futureaide-agent-id': record.agentId, 'x-futureaide-task-id': record.task.taskId, 'x-futureaide-request-id': activeManagedRequestId(record.task),
    'x-futureaide-target': record.target, authorization: 'Bearer ' + token,
  } : desktopSource === 'agy' ? {
    'x-futureaide-caller': 'antigravity', 'x-antigravity-conversation-id': conversationId,
    'x-antigravity-workspace-b64': Buffer.from(box.workspace).toString('base64'), authorization: 'Bearer ' + token,
  } : {};
  return fetch(listener.url, { method: 'POST', headers: { 'content-type': 'application/json',
    accept: 'application/json, text/event-stream', ...(surface ? { 'x-futureaide-surface': surface, 'x-futureaide-contract': '2.6' } : {}), ...identity, ...headers },
  body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal });
}

const list = async client => (await client.listTools()).tools.map(tool => tool.name);
function unwrap(result) {
  const raw = result?.content?.[0]?.text;
  try { return JSON.parse(raw); } catch { assert.fail('Expected a JSON tool result, got ' + raw); }
}
const call = async (client, name, args = {}, opts) => unwrap(await client.callTool({ name, arguments: args }, undefined, opts));
async function httpCall(box, server, name, args = {}, opts) {
  const response = await rpc(box, server, 'tools/call', { name, arguments: args }, opts);
  const envelope = await response.json();
  assert.ok(envelope.result, JSON.stringify(envelope));
  return unwrap(envelope.result);
}
async function sseResult(response) {
  assert.match(response.headers.get('content-type'), /text\/event-stream/);
  const frames = (await response.text()).split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => JSON.parse(line.slice(5)));
  return unwrap(frames.find(frame => frame.id === 1).result);
}
const counts = store => Object.fromEntries(['owners', 'agents', 'leases', 'task_keys', 'team_board_messages', 'team_board_routes', 'supplements', 'submissions']
  .map(table => [table, store.db.prepare('SELECT count(*) AS n FROM ' + table).get().n]));

test('T01 installed stdio and verified desktop transports expose eight strict tools', async t => {
  const box = await fixture(t);
  const older = await frozenPackage();
  box.store.saveOwner({ ownerId: ownerIdFor(sessionId), source: 'codex-desktop', threadId: sessionId, workspace: box.workspace });
  const manifest = JSON.parse(await readFile(path.join(root, '.mcp.json'), 'utf8'));
  const { client } = await stdio(box, 'mcp-server', { entry: manifest.mcpServers.fac });
  assert.deepEqual(await list(client), publicNames);
  const legacy = await client.callTool({ name: 'futureaide_board_read', arguments: {}, _meta: { threadId: sessionId } });
  assert.equal(unwrap(legacy).latestSeq, 0);
  const server = await box.listener();
  for (const desktopSource of ['agy', 'claude']) {
    const found = await rpc(box, server, 'tools/list', {}, { desktopSource, surface: 'fac-v3' });
    assert.deepEqual((await found.json()).result.tools.map(tool => tool.name), publicNames);
  }
  if (older) {
    const frozenStdio = await stdio(box, 'mcp-server', { folder: older.folder });
    assert.deepEqual((await list(frozenStdio.client)).filter(name => !callbacks.includes(name)), frozenOwner);
  }
  const before = counts(box.store);
  for (const [name, args, code] of [
    ['futureaide_run', { role: 'builder', extra: 'unknown' }, 'invalid-arguments'],
    ['futureaide_board', { message: 'test', after_seq: 1 }, 'invalid-arguments'],
    ['futureaide_team', { action: 'unknown' }, 'invalid-arguments'],
    ['futureaide_status', { detail: 'true' }, 'invalid-arguments'],
    ['futureaide_absent', {}, 'unknown-tool'],
  ]) assert.equal((await call(client, name, args)).error.code, code);
  const retired = await stdio(box, 'mcp-server', { env: { FUTUREAIDE_LEGACY_TOOLS: '1' } });
  assert.deepEqual(await list(retired.client), []);
  assert.equal((await call(retired.client, 'futureaide_cancel_agent', { agent_id: 'old-id' })).error.code, 'target-retired');
  assert.equal((await call(retired.client, 'futureaide_register_peer', { workspace: box.workspace })).error.code, 'legacy-surface-retired');
  assert.deepEqual(counts(box.store), before);

  const member = box.member('desktop-callback', { target: 'codex-desktop' });
  const childThread = '12e45678-1234-4321-abcd-1234567890aa';
  box.store.saveBackendState(member.agentId, { binding: { sessionId: childThread, owned: true } });
  // Keep the managed stdio child from spawning a detached monitor for this fixture.
  assert.equal(box.store.claimLease(MONITOR_LEASE, 'monitor-00000000-0000-4000-8000-000000000001', 60_000), true);
  const privateStdio = await stdio(box, 'mcp-server', { env: { FUTUREAIDE_CODEX_REPORT_SURFACE: 'managed' } });
  assert.deepEqual(await list(privateStdio.client), [...publicNames, ...currentCallbacks]);
  const report = (threadId, message) => privateStdio.client.callTool({
    name: 'report_parent', arguments: { message }, _meta: { threadId },
  }).then(unwrap);
  const beforeReport = counts(box.store);
  assert.equal((await report(sessionId, 'not an active managed caller')).error.code, 'submission-not-owned');
  assert.deepEqual(counts(box.store), beforeReport);
  assert.equal((await report(childThread, 'desktop test progress')).accepted, true);
  assert.equal(box.store.submissions(member.agentId, member.task.taskId)[0].message, 'desktop test progress');
  assert.deepEqual(await list(client), publicNames);
  if (!older) t.skip(ORPHAN_BASELINE_SKIP);
});

test('T02 genuine frozen and current bridges negotiate four generations and Claude argv permissions', async t => {
  const older = await frozenPackage();
  if (!older) {
    t.skip(ORPHAN_BASELINE_SKIP);
    return;
  }
  for (const legacyService of [true, false]) {
    const box = await fixture(t);
    box.store.saveOwner({ ownerId: box.ownerId, source: 'antigravity', conversationId, workspace: box.workspace });
    const lead = box.member('leader', { role: 'lead', target: 'claude-cli' });
    const reviewer = box.member('reviewer', { role: 'reviewer', target: 'claude-cli', parent: lead });
    const waiting = box.member('waiting', { parent: lead });
    const report = await box.listener({ older: legacyService ? older : undefined });
    for (const legacyBridge of [true, false]) {
      const runner = legacyBridge ? older.claude : { allowedCallbackTools, claudeTurnArguments };
      const argv = runner.claudeTurnArguments({ sessionId, mcpFile: path.join(box.home, 'callback.json'),
        allowedTools: runner.allowedCallbackTools('test_relay', 'lead') });
      const permissions = new Set(argv[argv.indexOf('--allowedTools') + 1].split(','));
      const { client } = await bridge(box, lead, { folder: legacyBridge ? older.folder : root });
      if (!legacyBridge || legacyService) assert.deepEqual(await list(client), legacyBridge ? frozenLead : managedNames);
      const authorized = (tool, args) => {
        assert.ok(permissions.has('mcp__test_relay__' + tool));
        return call(client, tool, args);
      };
      const [run, wait] = await runOfflineClaudeArgv(box, lead, legacyBridge ? older.folder : root, runner, [
        { name: legacyBridge ? 'futureaide_run_agent' : 'fac_run',
          arguments: { name: legacyBridge ? 'frozen-dispatch' : 'current-dispatch', message: 'offline dispatch' } },
        { name: legacyBridge ? 'futureaide_wait_agents' : 'fac_wait', arguments: { taskKeys: [waiting.taskKey], timeout_seconds: 0 } },
      ]);
      if (!legacyBridge && legacyService) assert.equal(run.error?.code, 'surface-upgrade-required');
      else assert.ok(run.taskKey, JSON.stringify(run));
      assert.equal(wait.error, undefined, JSON.stringify(wait));
      const review = await bridge(box, reviewer, { folder: legacyBridge ? older.folder : root });
      if (!legacyBridge || legacyService) assert.deepEqual(await list(review.client), legacyBridge ? frozenReview : managedNames);
      if (!legacyBridge && legacyService) {
        assert.equal((await authorized('fac_wait', { taskKeys: [waiting.taskKey], followChain: true })).error.code, 'surface-upgrade-required');
        assert.equal((await authorized('fac_board', { message: '@waiting', urgent: true })).error.code, 'surface-upgrade-required');
        assert.equal((await authorized('fac_team', { action: 'merge', target: waiting.name, taskKey: waiting.taskKey })).error.code, 'surface-upgrade-required');
        const before = counts(box.store);
        const runArgs = { name: 'old-timeout', message: 'dispatch', timeout: 'max' };
        for (const args of [runArgs, { tasks: [runArgs] }, { timeout: 'max', tasks: [{ name: 'inherited-timeout', message: 'dispatch' }] }]) {
          assert.equal((await authorized('fac_run', args)).error.code, 'surface-upgrade-required');
        }
        assert.deepEqual(counts(box.store), before);
      }
    }
    if (!legacyService) {
      const oldList = await rpc(box, report, 'tools/list', {}, { surface: 'v2.4' });
      assert.deepEqual((await oldList.json()).result.tools.map(tool => tool.name), frozenOwner);
      const oldTeam = await rpc(box, report, 'tools/list', {}, { surface: 'v2.5', record: lead });
      const tools = (await oldTeam.json()).result.tools;
      assert.deepEqual(tools.map(tool => tool.name), [...callbacks, ...v25Names]);
      const team = tools.find(tool => tool.name === 'futureaide_team');
      assert.ok(team.inputSchema.properties.action.enum.includes('merge'));
      assert.equal(team.inputSchema.properties.taskKey, undefined);
      const absent = counts(box.store);
      assert.match((await httpCall(box, report, 'futureaide_send_agent', { name: 'missing', message: 'test' })).error.message, /missing|subagent/i);
      assert.deepEqual(counts(box.store), absent);
      const reserved = await httpCall(box, report, 'futureaide_create_agent', { name: 'old-reserved', lifetime: 'persistent', target: 'codex-cli' });
      assert.equal(reserved.created, true);
      const sent = await httpCall(box, report, 'futureaide_send_agent', { name: reserved.name, message: 'old first dispatch', detail: true });
      assert.ok(sent.taskKey, JSON.stringify(sent));
      const created = box.store.named(box.ownerId, reserved.name);
      await box.service.poll(created.agentId);
      const sentRecord = box.store.get(created.agentId);
      const steered = await httpCall(box, report, 'futureaide_send_agent', { name: reserved.name, message: 'old unsupported steer', mode: 'steer' });
      assert.equal(steered.error?.code, 'mode-unsupported', JSON.stringify(steered));
      assert.ok(steered.error.supportedModes.includes('queue'));
      const oldMember = await bridge(box, sentRecord, { folder: older.folder });
      const asked = await call(oldMember.client, 'ask_parent', { message: 'old question' });
      assert.ok(asked.submissionId, JSON.stringify(asked));
      assert.equal((await httpCall(box, report, 'futureaide_answer_agent', {
        name: reserved.name, question_id: asked.submissionId, message: 'old answer',
      })).error, undefined);
      const nonfinal = await call(oldMember.client, 'report_parent', { message: 'old report' });
      assert.ok(nonfinal.submissionId);
      assert.equal((await httpCall(box, report, 'futureaide_read_report', { task_key: sent.taskKey, submission_ref: nonfinal.submissionId })).text, 'old report');
      assert.equal((await httpCall(box, report, 'futureaide_agent_changes', { name: reserved.name })).error, undefined);
      assert.equal((await httpCall(box, report, 'futureaide_inspect_agent', { name: reserved.name })).error, undefined);
      for (const [tool, args] of [['futureaide_wait_agent', { agent_id: 'DSH' }], ['futureaide_list_agents', { workspace: box.workspace }]]) {
        assert.ok(['target-retired', 'legacy-surface-retired'].includes((await httpCall(box, report, tool, args)).error.code));
      }
    }
  }
});

test('T03 real scoped dispatch and batch admission require explicit names and messages', async t => {
  const box = await fixture(t);
  const server = await box.listener();
  const lead = box.member('leader', { role: 'lead' });
  const review = box.member('reviewer', { role: 'reviewer', parent: lead });
  const own = { name: 'existing' };
  assert.equal((await httpCall(box, server, 'futureaide_run', own)).error.code, 'invalid-arguments');
  assert.equal(box.trace.deliver.length, 0);
  for (const target of targets) {
    const dispatched = await httpCall(box, server, 'futureaide_run', { name: `${target}-worker`, target, message: 'work' });
    assert.ok(dispatched.taskKey, JSON.stringify(dispatched));
    const starting = box.store.named(box.ownerId, dispatched.name);
    assert.equal(starting.target, target);
    await box.service.poll(starting.agentId);
    const agent = box.store.get(starting.agentId);
    const child = await bridge(box, agent);
    const asked = await call(child.client, 'ask_parent', { message: 'Can I continue?' });
    assert.ok(asked.submissionId, JSON.stringify({ asked, state: agent.state, task: agent.task }));
    const waiting = await rpc(box, server, 'tools/call', { name: 'futureaide_wait',
      arguments: { taskKeys: [dispatched.taskKey], followChain: true, timeout_seconds: 0 } });
    const question = (await sseResult(waiting)).events.find(event => event.type === 'question');
    assert.ok(question?.question_id);
    const reply = await httpCall(box, server, 'futureaide_answer', { name: dispatched.name, message: 'Proceed', question_id: question.question_id, detail: true });
    assert.equal(reply.error, undefined, JSON.stringify(reply));
  }
  const reservedFirst = await httpCall(box, server, 'futureaide_run', { name: own.name, message: 'begin', detail: true });
  assert.ok(reservedFirst.taskKey);
  await box.service.poll(box.store.named(box.ownerId, own.name).agentId);
  const queued = await httpCall(box, server, 'futureaide_run', { name: own.name, message: 'queued supplement', detail: true });
  assert.ok(queued.taskKey, JSON.stringify(queued));
  assert.equal(box.store.supplements(box.store.named(box.ownerId, own.name).agentId).some(item => item.message === 'queued supplement'), true);
  const leading = { record: lead };
  assert.ok((await httpCall(box, server, 'futureaide_run', { name: 'lead-child', message: 'start child' }, leading)).taskKey);
  for (const size of [1, 20]) {
    const batch = await httpCall(box, server, 'futureaide_run', { tasks: Array.from({ length: size }, (_, index) => ({
      name: `batch-${size}-${index}`, message: 'batch input ' + index, ...(index === 0 ? { target: 'claude-cli' } : {}),
    })) });
    assert.equal(batch.items?.length, size, JSON.stringify(batch));
    assert.ok(batch.items.every(item => item.taskKey));
    assert.equal(new Set(batch.items.map(item => item.name)).size, size);
  }
  const before = counts(box.store);
  const deliveryCount = box.trace.deliver.length;
  const reviewOptions = { record: review };
  for (const args of [
    { name: 'own-child' }, { message: 'work' },
    { tasks: [{ name: 'first', message: 'work' }, { message: 'missing name' }] },
    { tasks: [{ name: 'first', message: 'work' }, { name: own.name, message: 'outside subtree' }] },
    { tasks: Array.from({ length: 21 }, (_, index) => ({ name: `large-${index}`, message: 'work' })) },
    { message: 'top', tasks: [{ name: 'nested', message: 'nested' }] },
  ]) assert.ok((await httpCall(box, server, 'futureaide_run', args, reviewOptions)).error, JSON.stringify(args));
  assert.equal((await httpCall(box, server, 'futureaide_answer', {
    name: own.name, message: 'duplicate', questionIds: ['same', 'same'],
  })).error.code, 'invalid-question-selector');
  assert.deepEqual(counts(box.store), before);
  assert.equal(box.trace.deliver.length, deliveryCount);
  const allowed = await httpCall(box, server, 'futureaide_run', { name: 'own-child', message: 'work', target: 'claude-cli' }, reviewOptions);
  assert.ok(allowed.taskKey, JSON.stringify(allowed));
  assert.equal(box.store.named(box.ownerId, allowed.name).parentAgentId, review.agentId);
  assert.ok((await httpCall(box, server, 'futureaide_run', { name: allowed.name, message: 'follow up' }, reviewOptions)).taskKey);
});

test('T04 board admission, urgent subtree routes and sealed offline writes', async t => {
  const box = await fixture(t);
  const lead = box.member('lead', { role: 'lead', target: 'claude-cli' });
  const review = box.member('review', { role: 'reviewer', parent: lead, target: 'claude-cli' });
  const scout = box.member('scout', { role: 'scout', parent: review, scout: true });
  const writer = box.member('writer', { role: 'builder', parent: review });
  box.member('foreign', { owner: 'owner-foreign' });
  const { client } = await bridge(box, review);
  assert.deepEqual(await list(client), managedNames);
  const offline = await call(client, 'futureaide_board_post', { message: '@scout offline', urgent: true });
  assert.deepEqual(offline.deferred, ['lead/review/scout']);
  assert.equal(box.store.boardRoutes(scout.agentId)[0].authorAgentId, review.agentId);
  const before = counts(box.store);
  for (const [name, args] of [
    ['futureaide_board', { message: '  ' }], ['futureaide_board', { urgent: true }],
    ['futureaide_board', { message: 'test', limit: 1 }], ['futureaide_board', { message: '@foreign' }],
    ['futureaide_board_post', { message: '@scout @lead mixed', urgent: true }],
  ]) assert.ok((await call(client, name, args)).error, JSON.stringify(args));
  assert.deepEqual(counts(box.store), before);
  const server = await box.listener();
  const online = await httpCall(box, server, 'futureaide_board', { message: '@scout online', urgent: true, detail: true }, { record: review });
  assert.equal(online.posted, true, JSON.stringify(online));
  assert.equal((await httpCall(box, server, 'futureaide_board', { message: '@writer', urgent: true }, { record: review })).posted, true);
  const frozen = await frozenPackage();
  const old = frozen ? await bridge(box, lead, { folder: frozen.folder }) : null;
  const dml = installAudit(box.store);
  const boardTriggers = () => box.store.db.prepare(
    "SELECT name FROM sqlite_schema WHERE type='trigger' AND tbl_name IN ('team_board_messages','team_board_routes') ORDER BY name",
  ).all().map(row => row.name);
  const originalTriggers = boardTriggers();
  box.store.setIntakeSealed(true);
  assert.equal(boardTriggers().length, originalTriggers.length + 2);
  const sealedCounts = counts(box.store);
  const sealedWrites = dml();
  if (old) {
    assert.equal((await call(old.client, 'futureaide_board_post', { message: 'frozen behind ready seal' })).error.code, 'intake-sealed');
  }
  await server.close();
  assert.equal((await call(client, 'futureaide_board_post', { message: '@scout sealed offline', urgent: true })).error.code, 'intake-sealed');
  assert.deepEqual(counts(box.store), sealedCounts);
  if (old) {
    const legal = await call(old.client, 'report_parent', { message: 'Frozen in-flight report', final: false });
    assert.ok(legal.submissionId);
    const frozenOffline = await call(old.client, 'futureaide_board_post', { message: '@scout frozen offline sealed' });
    assert.ok(frozenOffline.error, JSON.stringify(frozenOffline));
    assert.deepEqual(counts(box.store), { ...sealedCounts, submissions: sealedCounts.submissions + 1 });
  }
  for (const table of ['team_board_messages', 'team_board_routes']) {
    assert.deepEqual(dml()[table], sealedWrites[table]);
  }
  box.store.setIntakeSealed(false);
  assert.deepEqual(boardTriggers(), originalTriggers);
  const reopened = await call(client, 'futureaide_board_post', { message: '@scout offline reopened' });
  assert.equal(reopened.posted, true, JSON.stringify(reopened));
  const stale = await bridge(box, writer, { env: { FUTUREAIDE_CALLER_OWNER_ID: 'stale-owner' } });
  assert.equal((await call(stale.client, 'futureaide_board_post', { message: 'stale dispatch' })).error.code, 'permission-denied');
  await assertSealedBoardRestore(t);
  if (!frozen) t.skip(ORPHAN_BASELINE_SKIP);
});

async function assertSealedBoardRestore(t) {
  const box = await fixture(t, { backendProvider: (_target, adapter) => (record, ...args) => {
    const backend = adapter(record, ...args);
    if (record.name !== 'unprepared-archive') return backend;
    return { ...backend, create: async () => { throw Object.assign(new Error('Fixture native session unavailable.'), {
      code: 'native-session-unavailable',
    }); } };
  } });
  const listener = await box.listener();
  const { store, ownerId, workspace } = box;
  store.saveOwner({ ownerId, source: 'antigravity', conversationId, workspace });
  const parent = box.member('closed-archive-parent', { running: false });
  const closed = store.get(parent.agentId);
  closed.closed = true;
  assert.equal(store.save(closed), true);
  const branch = box.member('open-archive-parent', { running: false });
  const archived = [['valid-archive', branch], ['blocked-archive', parent], ['unprepared-archive', null]];
  for (const [name, archivedParent] of archived) {
    assert.equal(store.saveAgentStub({ agentId: 'stub-' + name, ownerId, rootOwnerId: ownerId,
      name, target: 'codex-cli', parentAgentId: archivedParent?.agentId,
      agentPath: archivedParent ? archivedParent.name + '/' + name : name, workspace }), true);
    assert.equal(store.claimLease('stub-' + name, 'fixture-admission', 60000), true);
  }
  const posted = await httpCall(box, listener, 'futureaide_board', {
    message: '@valid-archive @blocked-archive @unprepared-archive in flight', detail: true,
  });
  assert.equal(posted.posted, true, JSON.stringify(posted));
  assert.deepEqual(posted.deferred, ['open-archive-parent/valid-archive', 'closed-archive-parent/blocked-archive', 'unprepared-archive']);
  store.setIntakeSealed(true);
  for (const [name] of archived) store.releaseLease('stub-' + name, 'fixture-admission');
  const pending = store.boardRoutes('stub-valid-archive')[0];
  assert.throws(() => store.insert({ agentId: 'unrelated', ownerId, name: 'valid-archive', target: 'codex-cli',
    state: 'creating', revivedFrom: 'stub-valid-archive' }, { intake: true, boardRoute: { ...pending, requestId: 'stale-route' } }),
  { code: 'board-route-stale' });
  await box.service.monitorScan({ force: true });
  const delivered = store.listBoardMessages(ownerId, { afterSeq: posted.seq - 1 }).messages[0].routed;
  assert.equal(delivered[0].action, 'revived', JSON.stringify(delivered));
  assert.ok(delivered[0].taskKey);
  assert.equal(store.named(ownerId, 'valid-archive').agentId, delivered[0].targetAgentId);
  assert.equal(store.get(delivered[0].targetAgentId).parentAgentId, branch.agentId);
  assert.equal(delivered[1].action, 'failed', JSON.stringify(delivered));
  assert.equal(delivered[1].error.code, 'parent-closed');
  assert.equal(store.named(ownerId, 'blocked-archive'), undefined);
  assert.equal(delivered[2].action, 'failed', JSON.stringify(delivered));
  assert.equal(delivered[2].error.code, 'native-session-unavailable');
  assert.equal(store.named(ownerId, 'unprepared-archive').state, 'failed');
  assert.ok(store.findAgentStubGlobal('stub-unprepared-archive', ownerId));
  assert.equal(store.boardRouteAgents().length, 0);
  assert.equal(store.intakeSealed(), true);
}

function installAudit(store) {
  const internal = store.db.prepare('SELECT name FROM sqlite_schema WHERE type=? ORDER BY name').all('table').map(row => row.name);
  const tables = internal.filter(name => !name.startsWith('sqlite_'));
  store.db.exec('CREATE TABLE v25_dml_audit (table_name TEXT, operation TEXT)');
  for (const table of tables) {
    assert.match(table, /^\w+$/);
    for (const operation of ['INSERT', 'UPDATE', 'DELETE']) {
      store.db.exec(`CREATE TRIGGER audit_${table}_${operation} AFTER ${operation} ON "${table}" BEGIN
        INSERT INTO v25_dml_audit VALUES ('${table}', '${operation}'); END`);
    }
  }
  return () => Object.fromEntries(tables.map(table => [table,
    Object.fromEntries(['INSERT', 'UPDATE', 'DELETE'].map(op => [op, store.db.prepare(
      'SELECT count(*) AS n FROM v25_dml_audit WHERE table_name=? AND operation=?').get(table, op).n]))]));
}

function feedbackCount(file) {
  let db;
  try {
    db = new DatabaseSync(inboxPath(file), { readOnly: true });
    return db.prepare('SELECT count(*) AS n FROM occurrences').get().n;
  } catch (error) {
    if (error.code === 'ERR_SQLITE_ERROR' && /unable to open database file/i.test(error.message)) return 0;
    throw error;
  } finally { db?.close(); }
}

test('T05 status read-only DML across every table, and proxy, feedback and inspect routes', async t => {
  const box = await fixture(t, { claudeInbox: {
    bind: async () => { throw Object.assign(new Error('stale Claude owner'), { code: 'claude-session-stale' }); },
    discover: async () => [],
  } });
  const server = await box.listener();
  const claimant = ownerIdForSource('claude-desktop', sessionId);
  const staleBinding = { sessionId, pid: 123, directory: path.join(box.home, 'gone'), recordFile: path.join(box.home, 'gone.json') };
  box.store.saveOwner({ ownerId: claimant, source: 'claude-desktop', nativeSessionId: sessionId, workspace: box.workspace, binding: staleBinding });
  const claimantBefore = box.store.owner(claimant);
  const audit = installAudit(box.store);
  const before = audit();
  const sequence = () => box.store.db.prepare('SELECT name, seq FROM sqlite_sequence ORDER BY name').all();
  const sequenceBefore = sequence();
  assert.ok(Object.hasOwn(before, 'owners'));
  const configBytes = await readFile(box.configFile);
  for (const options of [{}, { surface: 'v2.4' }, { desktopSource: 'claude' }]) {
    const status = await httpCall(box, server, 'futureaide_status', { detail: true }, options);
    if (options.surface === 'v2.4') assert.equal(status.toolsLoaded, true, JSON.stringify(status));
    else assert.deepEqual(Object.keys(status).sort(), ['backends', 'capacity', 'ready']);
  }
  for (const field of ['proxy', 'feedback', 'target', 'action', 'unknown']) {
    assert.equal((await httpCall(box, server, 'futureaide_status', { [field]: 'anything' })).error.code, 'invalid-arguments');
  }
  const after = audit();
  assert.deepEqual(after, before);
  assert.deepEqual(sequence(), sequenceBefore);
  assert.equal(box.store.owner(box.ownerId), undefined);
  assert.deepEqual(box.store.owner(claimant), claimantBefore);
  assert.deepEqual(await readFile(box.configFile), configBytes);
  assert.equal(feedbackCount(box.configFile), 0);
  t.diagnostic(`status statements across ${Object.keys(after).length} tables (I/U/D): 0/0/0, owners 0/0/0`);

  for (const args of [{ action: 'proxy', proxy: 'direct', target: 'invalid' }, { action: 'proxy', proxy: 'direct', message: 'mixed' },
    { action: 'feedback', kind: 'problem', message: 'mixed', target: 'all' }]) {
    assert.equal((await httpCall(box, server, 'futureaide_team', args)).error.code, 'invalid-arguments');
  }
  const proxy = await httpCall(box, server, 'futureaide_team', { action: 'proxy', target: 'codex-cli', proxy: 'direct' });
  assert.equal(proxy.error, undefined, JSON.stringify(proxy));
  const oldProxy = await httpCall(box, server, 'futureaide_cli_proxy', { action: 'bind', target: 'agy-cli', proxy: 'direct' });
  assert.equal(oldProxy.error, undefined, JSON.stringify(oldProxy));
  const persisted = JSON.parse(await readFile(box.configFile, 'utf8'));
  assert.deepEqual(persisted.cliRoutes, { 'codex-cli': 'direct', 'agy-cli': 'direct' });
  assert.deepEqual(Object.fromEntries(Object.entries(persisted).filter(([key]) => key !== 'cliRoutes')), JSON.parse(configBytes.toString('utf8')));
  for (const [tool, args] of [
    ['futureaide_team', { action: 'feedback', kind: 'problem', message: 'v25 fixture feedback' }],
    ['futureaide_feedback', { kind: 'friction', message: 'legacy fixture feedback' }],
  ]) {
    const begun = performance.now();
    assert.equal((await httpCall(box, server, tool, args)).saved, true);
    assert.ok(performance.now() - begun < 2400);
  }
  assert.equal(feedbackCount(box.configFile), 2);

  const agent = box.member('inspected', { message: '🧭'.repeat(120) });
  const raw = 'A🧭B⛵C'.repeat(5);
  const { submissionId } = box.store.submitParentMessage(agent.agentId, { kind: 'report', message: raw }, {
    target: agent.target, taskId: agent.task.taskId, requestId: agent.task.requestId,
  });
  const one = await httpCall(box, server, 'futureaide_list', { scope: 'agent', name: agent.name });
  assert.deepEqual(Object.keys(one), ['agent', 'total']);
  assert.ok(Array.from(one.agent.task).length <= 80);
  assert.equal((await httpCall(box, server, 'futureaide_list_agents', { scope: 'agent', name: agent.name })).items.length, 1);
  const messages = await httpCall(box, server, 'futureaide_inspect', { view: 'messages', name: agent.name, detail: true });
  assert.match(JSON.stringify(messages), /private test conversation/);
  const summary = await httpCall(box, server, 'futureaide_inspect', { name: agent.name, detail: true });
  assert.doesNotMatch(JSON.stringify(summary), /private test conversation/);
  const nativeHistoryCalls = box.trace.history.length;
  assert.equal((await httpCall(box, server, 'futureaide_inspect', { view: 'changes', name: agent.name })).error, undefined);
  assert.equal(box.trace.history.length, nativeHistoryCalls);
  assert.equal((await httpCall(box, server, 'futureaide_inspect', { view: 'report', name: agent.name })).text, raw);
  const reportKey = { view: 'report', task_key: agent.taskKey, submission_ref: submissionId };
  const first = await httpCall(box, server, 'futureaide_inspect', { ...reportKey, limit: 5 });
  assert.equal(first.nextOffset, 5);
  const rest = await httpCall(box, server, 'futureaide_inspect', { ...reportKey, offset: first.nextOffset });
  assert.equal((first.text ?? first.message) + (rest.text ?? rest.message), raw);
  const foreign = box.member('foreign-report', { owner: 'owner-foreign' });
  assert.ok((await httpCall(box, server, 'futureaide_inspect', { ...reportKey, task_key: foreign.taskKey })).error);
});

test('T06 three managed transports deny scope escalation, proxy writes and forged identity', async t => {
  const box = await fixture(t);
  const server = await box.listener();
  const bytes = await readFile(box.configFile);
  for (const target of targets) {
    const leaf = box.member(target + '-builder', { target });
    const review = box.member(target + '-review', { role: 'reviewer', target });
    const lead = box.member(target + '-lead', { role: 'lead', target });
    const foreign = box.member(target + '-foreign', { owner: 'owner-foreign', target });
    const before = counts(box.store);
    const writes = box.trace.deliver.length;
    for (const record of [leaf, review, lead]) {
      const transport = target === 'agy-cli'
        ? await stdio(box, 'antigravity-caller-bootstrap', { env: managedEnv(box, record) })
        : await bridge(box, record);
      assert.deepEqual(await list(transport.client), managedNames);
      const old = await rpc(box, server, 'tools/list', {}, { record, surface: 'v2.5' });
      assert.deepEqual((await old.json()).result.tools.map(tool => tool.name), [...callbacks, ...v25Names]);
      for (const [tool, args] of [
        ['futureaide_team', { action: 'proxy', target, proxy: 'direct' }],
        ['futureaide_cli_proxy', { action: 'bind', target, proxy: 'direct' }],
        ['futureaide_list', { scope: 'all' }],
        ['futureaide_cancel_agent', { name: foreign.name }],
        ['futureaide_board', { message: '@' + foreign.name, urgent: true }],
      ]) assert.equal((await call(transport.client, tool, args)).error.code, 'permission-denied');
    }
    const cli = options => execFileSync(process.execPath, [path.join(root, 'src', 'cli.mjs'), 'proxy', 'bind', target, 'direct', '--config', box.configFile],
      { cwd: box.workspace, encoding: 'utf8', env: { ...box.env, FUTUREAIDE_CONFIG: box.configFile, ...managedEnv(box, lead, options) }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    assert.throws(() => cli(), error => /permission-denied/.test(error.stderr));
    assert.throws(() => cli({ FUTUREAIDE_CALLER_OWNER_ID: 'fake-owner' }), error => /permission-denied/.test(error.stderr));
    for (const overrides of [{ 'x-futureaide-roster-id': 'foreign' }, { 'x-futureaide-request-id': 'stale' }, { authorization: 'Bearer stale' }]) {
      const denied = await rpc(box, server, 'tools/call', { name: 'futureaide_board', arguments: { message: 'unauthorized' } }, { record: lead, headers: overrides });
      assert.equal(denied.status, Object.hasOwn(overrides, 'authorization') ? 401 : 403);
      await denied.text();
    }
    assert.deepEqual(counts(box.store), before);
    assert.equal(box.trace.deliver.length, writes);
    assert.deepEqual(await readFile(box.configFile), bytes);
  }
  assert.deepEqual(buildCodexCliArgs({ readOnly: true }), buildCodexCliArgs());
});

async function responseCutoff(box, server, decide) {
  const proxy = http.createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const raw = Buffer.concat(chunks).toString('utf8');
      const body = raw && JSON.parse(raw);
      const policy = decide(body);
      if (policy === 'before') return res.destroy();
      const response = await fetch(new URL(req.url, server.url), { method: req.method, headers: req.headers, ...(raw ? { body: raw } : {}) });
      const payload = Buffer.from(await response.arrayBuffer());
      if (policy === 'after') {
        res.writeHead(response.status, { 'content-type': response.headers.get('content-type') ?? 'application/json' });
        res.write(' ', () => res.destroy());
        return;
      }
      res.writeHead(response.status, { 'content-type': response.headers.get('content-type') ?? 'application/json' });
      res.end(payload);
    } catch { res.destroy(); }
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  box.cleanup(() => new Promise(resolve => { proxy.close(resolve); proxy.closeAllConnections(); }));
  const port = proxy.address().port;
  await writeFile(box.configFile, JSON.stringify({ ...box.config, reportPort: port }));
  for (const tokenFile of [box.desktop, box.managed]) {
    const token = JSON.parse(await readFile(tokenFile, 'utf8'));
    await writeFile(tokenFile, JSON.stringify({ ...token, port }));
  }
  return port;
}

test('T07 real SSE cancellation and write response loss never resend a durable write', async t => {
  const box = await fixture(t);
  const lead = box.member('leader', { role: 'lead', target: 'claude-cli' });
  const waiting = box.member('waiting', { parent: lead });
  const server = await box.listener();
  const { client } = await bridge(box, lead);
  for (const name of ['futureaide_wait_agents', 'futureaide_wait']) {
    const response = await rpc(box, server, 'tools/call', {
      name, arguments: { taskKeys: [waiting.taskKey], timeout_seconds: 0 },
    }, { record: lead });
    assert.equal((await sseResult(response)).error, undefined);
    const controller = new AbortController();
    let sawProgress;
    const progress = new Promise(resolve => { sawProgress = resolve; });
    const result = call(client, name, { taskKeys: [waiting.taskKey] }, { signal: controller.signal, onprogress: sawProgress });
    const premature = result.then(() => assert.fail('Wait returned before forwarding SSE progress'));
    const guard = AbortSignal.timeout(10000);
    await Promise.race([progress, premature, once(guard, 'abort').then(() => assert.fail('SSE progress timed out'))]);
    controller.abort();
    await assert.rejects(result);
  }
  const eofBridge = await bridge(box, lead, { cleanup: false });
  let release;
  const active = new Promise(resolve => { release = resolve; });
  const outstanding = call(eofBridge.client, 'fac_wait', { taskKeys: [waiting.taskKey] }, { onprogress: release }).catch(() => undefined);
  await Promise.race([active, outstanding.then(() => assert.fail('Wait ended before EOF')), once(AbortSignal.timeout(10000), 'abort').then(() => assert.fail('Wait never started'))]);
  const eofStart = performance.now();
  await eofBridge.transport.close();
  await outstanding;
  assert.ok(performance.now() - eofStart < 1600, 'stdio EOF must release active waits before transport kill');
  const older = await frozenPackage();
  for (const oldService of (older ? [false, true] : [false])) {
    const cutBox = await fixture(t);
    const source = cutBox.member('source', { role: 'lead', target: 'claude-cli' });
    let proxyCommits = 0;
    let attempts = 0;
    let statusAttempts = 0;
    let cutNextStatus = false;
    const old = oldService ? older : undefined;
    const upstream = await cutBox.listener({ older: old, useService: {
      ...cutBox.service,
      manageCliProxy: async (...args) => {
        const result = await cutBox.service.manageCliProxy(...args);
        if (args[0]?.action === 'bind' && !result.error) proxyCommits += 1;
        return result;
      },
    } });
    await responseCutoff(cutBox, upstream, body => {
      if (body?.method !== 'tools/call') return;
      const { name, arguments: args = {} } = body.params;
      if (name === 'futureaide_status' || name === 'fac_status') {
        statusAttempts += 1;
        if (cutNextStatus) { cutNextStatus = false; return 'after'; }
        return;
      }
      if (args.message === 'not handed over') { attempts += 1; return 'before'; }
      if (args.message?.startsWith('commit') || (name === 'futureaide_cli_proxy' && args.action === 'bind') || args.action === 'proxy') {
        attempts += 1;
        return 'after';
      }
    });
    const candidates = oldService || !older ? [root] : [root, older.folder];
    if (!oldService && older) {
      for (const script of ['antigravity-caller-bootstrap', 'claude-report-bootstrap']) {
        const bootstrapOptions = { folder: older.folder,
          args: ['--config', cutBox.configFile, ...(script.startsWith('antigravity') ? ['--cold-start'] : [])],
          env: { ANTIGRAVITY_CONVERSATION_ID: conversationId, ANTIGRAVITY_WORKSPACE: cutBox.workspace } };
        const { client: frozenBootstrap } = await stdio(cutBox, script, bootstrapOptions);
        const prior = statusAttempts;
        cutNextStatus = true;
        assert.equal(typeof (await call(frozenBootstrap, 'futureaide_status')).ready, 'boolean');
        assert.equal(statusAttempts, prior + 2);
        const { client: cleanBootstrap } = await stdio(cutBox, script, bootstrapOptions);
        const malformed = await call(cleanBootstrap, 'futureaide_status', { action: 'proxy' });
        assert.equal(malformed.error?.code, 'invalid-arguments', `${script}: ${JSON.stringify(malformed)}`);
        assert.equal(statusAttempts, prior + 3);
      }
    }
    for (const folder of candidates) {
      const { client: managed } = await bridge(cutBox, source, { folder });
      const variants = older && folder === older.folder ? ['futureaide_board_post'] : ['fac_board', 'futureaide_board_post'];
      for (const name of variants) {
        const before = counts(cutBox.store).team_board_messages;
        const message = 'commit managed ' + name;
        assert.equal((await call(managed, name, { message })).error.code, 'write-outcome-unknown');
        assert.equal(counts(cutBox.store).team_board_messages, before + 1);
      }
      const before = counts(cutBox.store).team_board_messages;
      assert.equal((await call(managed, 'futureaide_board_post', { message: 'not handed over' })).error.code, 'write-outcome-unknown');
      assert.equal(counts(cutBox.store).team_board_messages, before);
      const { client: desktop } = await stdio(cutBox, 'antigravity-caller-bootstrap', { folder,
        args: ['--config', cutBox.configFile], env: { ANTIGRAVITY_CONVERSATION_ID: conversationId, ANTIGRAVITY_WORKSPACE: cutBox.workspace } });
      const writes = [
        ['futureaide_cli_proxy', { action: 'bind', proxy: 'direct', target: 'codex-cli' }],
        ['futureaide_feedback', { kind: 'friction', message: 'commit legacy feedback' }],
        ...(folder === root ? [
          ['fac_team', { action: 'proxy', proxy: 'direct', target: 'agy-cli' }],
          ['fac_team', { action: 'feedback', kind: 'friction', message: 'commit current feedback' }],
        ] : []),
      ];
      for (const [name, args] of writes) {
        const no = attempts;
        const beforeProxy = proxyCommits;
        const beforeFeedback = feedbackCount(cutBox.configFile);
        const outcome = await call(desktop, name, args);
        assert.equal(outcome.error?.code, 'write-outcome-unknown', `${name}: ${JSON.stringify(outcome)}`);
        assert.equal(attempts, no + 1);
        assert.equal(proxyCommits - beforeProxy, Number(args.proxy !== undefined));
        assert.equal(feedbackCount(cutBox.configFile) - beforeFeedback, Number(args.kind !== undefined));
      }
    }
    t.diagnostic(`${oldService ? 'frozen' : 'current'} service: ${attempts} write RPC attempts, ${proxyCommits} persisted proxy bindings, ${feedbackCount(cutBox.configFile)} feedback rows`);
  }
  if (!older) t.skip(ORPHAN_BASELINE_SKIP);
});

test('T08 stop preserves the worktree and member, and old cancel and governance stay scoped', async t => {
  const box = await fixture(t);
  const tree = path.join(box.home, 'isolated-worktree');
  await mkdir(tree);
  await writeFile(path.join(tree, 'notes.txt'), 'local work product');
  const lead = box.member('leader', { role: 'lead' });
  const member = box.member('worker', { parent: lead, worktreePath: tree });
  const child = box.member('descendant', { parent: member });
  const foreign = box.member('foreign-stop', { owner: 'owner-foreign' });
  const server = await box.listener();
  assert.equal((await httpCall(box, server, 'futureaide_team', {
    action: 'merge', target: member.name, taskKey: member.taskKey,
  })).error !== undefined, true);
  assert.equal((await httpCall(box, server, 'futureaide_team', {
    action: 'merge', target: member.name, taskKey: foreign.taskKey,
  }, { record: lead })).error.code, 'permission-denied');
  assert.equal((await httpCall(box, server, 'futureaide_team', { action: 'stop', target: foreign.name }, { record: lead })).error.code, 'permission-denied');
  const stopped = await httpCall(box, server, 'futureaide_team', { action: 'stop', target: lead.name, detail: true });
  assert.equal(stopped.error, undefined, JSON.stringify(stopped));
  for (const record of [lead, member, child]) assert.equal(box.store.get(record.agentId).task.cancelRequested, true);
  assert.equal(box.store.get(foreign.agentId).task.cancelRequested, undefined);
  assert.equal(box.trace.destroy.length, 0);
  assert.equal(await readFile(path.join(tree, 'notes.txt'), 'utf8'), 'local work product');
  const old = box.member('old-cancel');
  assert.equal((await httpCall(box, server, 'futureaide_cancel_agent', { name: old.name })).error, undefined);
  assert.equal(box.store.get(old.agentId).task.cancelRequested, true);
  const late = box.member('late-stop');
  const exec = box.store.db.exec.bind(box.store.db);
  const concurrent = new RosterStore(box.store.location);
  let advanced = false;
  const hook = t.mock.method(box.store.db, 'exec', sql => {
    if (sql === 'BEGIN IMMEDIATE' && !advanced) {
      const newer = concurrent.get(late.agentId);
      newer.task.dispatches.push({ requestId: 'new-round', accepted: true, state: 'running' });
      concurrent.save(newer);
      advanced = true;
    }
    return exec(sql);
  });
  try {
    const stale = await httpCall(box, server, 'futureaide_team', { action: 'stop', target: late.name, detail: true });
    assert.equal(stale.error, undefined, JSON.stringify(stale));
    assert.equal(stale.accepted, false);
    const newRound = box.store.get(late.agentId).task;
    assert.equal(newRound.dispatches.at(-1).requestId, 'new-round');
    assert.notEqual(newRound.cancelRequested, true);
  } finally {
    hook.mock.restore();
    concurrent.close();
  }
  const protectedDelete = await httpCall(box, server, 'futureaide_delete_agent', { name: member.name });
  assert.ok(protectedDelete.error);
  assert.equal(await readFile(path.join(tree, 'notes.txt'), 'utf8'), 'local work product');
  const idle = box.member('old-kick', { running: false });
  const foster = box.member('promoted', { parent: idle, running: false });
  const kicked = await httpCall(box, server, 'futureaide_team', { action: 'kick', target: idle.name, detail: true });
  assert.equal(kicked.error, undefined, JSON.stringify(kicked));
  assert.equal(box.store.get(foster.agentId).parentAgentId, undefined);
});

test('A07 a replacement loopback listener uses the same scoped bearer tokens and rejects an unrelated roster', async t => {
  const box = await fixture(t);
  const original = await box.listener();
  const parent = box.member('token-leader', { role: 'lead' });
  const managedBytes = await readFile(box.managed);
  const desktop = JSON.parse(await readFile(box.desktop, 'utf8')).token;
  const managed = JSON.parse(managedBytes).token;
  const options = { store: box.store, rosterId: box.store.identity(), port: original.port,
    antigravityCallerTokenFile: box.desktop, managedCliTokenFile: box.managed, reuseCallerTokens: true,
    management: scopedManagement({ service: box.service }) };
  await assert.rejects(startHttpService(options), { code: 'handover-caller-tokens-unverified' });
  const config = { ...box.config, reportPort: original.port, antigravityCallerTokenFile: box.desktop };
  assert.equal((await runMonitorHandover(config, box.store, 'seal')).phase, 'sealed');
  await original.close();
  const changed = JSON.stringify({ ...JSON.parse(managedBytes), token: 'b'.repeat(64) });
  await writeFile(box.managed, changed);
  await assert.rejects(startHttpService(options), { code: 'handover-caller-tokens-unverified' });
  assert.equal(await readFile(box.managed, 'utf8'), changed);
  await writeFile(box.managed, managedBytes);
  const replacement = await startHttpService(options);
  box.cleanup(() => replacement.close());
  for (const [token, record] of [[desktop, undefined], [managed, parent]]) {
    const response = await rpc(box, replacement, 'tools/list', {}, { record, surface: record ? 'v2.5' : 'fac-v3',
      headers: { authorization: 'Bearer ' + token } });
    assert.equal(response.status, 200);
    assert.ok((await response.json()).result.tools.some(tool => tool.name === (record ? 'futureaide_run' : 'FAC_run')));
  }
  const bytes = await Promise.all([readFile(box.desktop), readFile(box.managed)]);
  await assert.rejects(startHttpService({ ...options, rosterId: 'foreign-roster' }), { code: 'handover-caller-tokens-unverified' });
  assert.deepEqual(await Promise.all([readFile(box.desktop), readFile(box.managed)]), bytes);
});

test('A09 each tool generation returns accepted batch keys and individual failures and rejects an unauthorized batch before writes', async t => {
  const box = await fixture(t);
  const listener = await box.listener();
  for (const [index, tool] of ['futureaide_run', 'futureaide_run_agent'].entries()) {
    const surface = index === 0 ? 'v2.5' : null;
    const acceptedName = 'accepted-' + index;
    const failedName = 'unavailable-tree-' + index;
    const response = await rpc(box, listener, 'tools/call', { name: tool, arguments: {
      target: 'codex-cli',
      tasks: [{ name: failedName, message: 'needs a Git worktree', worktree: true },
        { name: acceptedName, message: 'run without a worktree' }],
    } }, { surface });
    const envelope = await response.json();
    assert.notEqual(envelope.result?.isError, true, JSON.stringify(envelope));
    const result = unwrap(envelope.result);
    const [failed, accepted] = index ? result.agents : result.items;
    assert.equal(failed.name, failedName);
    assert.ok(failed.error?.code);
    assert.equal(failed.taskKey, undefined);
    assert.equal(accepted.name, acceptedName);
    assert.ok(accepted.taskKey);
    assert.match(result.wakeCmd, /^fac-wait\b/);
    if (index) {
      assert.ok(result.wakeCmd.includes(accepted.taskKey));
      assert.deepEqual(result.errors, [{ name: failedName, error: failed.error }]);
    }
    assert.equal(box.store.named(box.ownerId, failedName), undefined);
    const row = box.store.named(box.ownerId, acceptedName);
    assert.equal(box.store.resolveTaskKey(box.ownerId, accepted.taskKey).agentId, row.agentId);
    await box.service.poll(row.agentId);
    assert.equal(box.trace.deliver.filter(item => item.id === row.agentId).length, 1);
  }
  const reviewer = box.member('reviewer', { role: 'reviewer' });
  const sibling = box.member('outside', { role: 'lead' });
  const before = counts(box.store);
  const refused = await httpCall(box, listener, 'futureaide_run', { tasks: [
    { name: 'authorized-first', message: 'work', target: 'codex-cli' },
    { name: sibling.name, message: 'outside subtree', target: 'codex-cli' },
  ] }, { record: reviewer });
  assert.equal(refused.error.code, 'permission-denied');
  assert.deepEqual(counts(box.store), before);
});

test('A10 creation rechecks the managed parent identity at the SQLite insert after asynchronous backend discovery', async t => {
  for (const which of ['remove', 'close', 'task', 'request', 'workspace']) {
    await t.test(which, async sub => {
      const entered = Promise.withResolvers();
      const resume = Promise.withResolvers();
      const box = await fixture(sub, { backendProvider: (_target, base) => (record, deps) => {
        const adapter = base(record, deps);
        return { ...adapter, async probe() {
          if (record.name === 'racing-child') { entered.resolve(); await resume.promise; }
          return adapter.probe();
        } };
      } });
      const parent = box.member('leader', { role: 'lead' });
      const listener = await box.listener();
      const pending = httpCall(box, listener, 'futureaide_run', { name: 'racing-child', target: 'codex-cli', message: 'work' }, { record: parent });
      try {
        await Promise.race([entered.promise, pending.then(result => assert.fail('Creation stopped before its probe: ' + JSON.stringify(result)))]);
        const peer = new RosterStore(box.store.location);
        try {
          const current = peer.get(parent.agentId);
          if (which === 'remove') peer.remove(current);
          else if (which === 'task') {
            const requestId = 'replacement-request';
            assert.equal(peer.replaceTask({ ...current, task: { ...current.task,
              taskId: 'replacement-task', requestId, dispatches: [{ requestId, state: 'running', accepted: true }],
            } }, current), true);
          } else {
            if (which === 'close') current.closed = true;
            if (which === 'request') current.task.dispatches.push({ requestId: 'replacement-request', state: 'running', accepted: true });
            if (which === 'workspace') current.workspace = path.join(box.home, 'relocated');
            assert.equal(peer.save(current), true);
          }
        } finally { peer.close(); }
      } finally { resume.resolve(); }
      const result = await pending;
      assert.equal(result.error?.code, ({ remove: 'parent-missing', close: 'parent-closed',
        workspace: 'worktree-binding-changed' })[which] ?? 'permission-denied', JSON.stringify(result));
      assert.equal(box.store.list().some(row => row.name === 'racing-child'), false);
      assert.equal(box.trace.create.some(row => row.id !== parent.agentId), false);
    });
  }
  const box = await fixture(t);
  const listener = await box.listener();
  const lead = box.member('positive-lead', { role: 'lead' });
  const allowed = await httpCall(box, listener, 'futureaide_run', { name: 'allowed-child', target: 'codex-cli', message: 'work' }, { record: lead });
  assert.ok(allowed.taskKey, JSON.stringify(allowed));
  assert.equal(box.store.named(box.ownerId, 'allowed-child').parentAgentId, lead.agentId);
  for (const role of ['reviewer', 'builder']) {
    const actor = box.member(role, { role });
    const before = counts(box.store);
    const denied = await httpCall(box, listener, 'futureaide_run', {
      name: 'elevated-' + role, role_tier: 'lead', target: 'codex-cli', message: 'try upper tier',
    }, { record: actor });
    assert.ok(denied.error, JSON.stringify(denied));
    assert.deepEqual(counts(box.store), before);
  }
});

test('A11 host CLI maintenance and archive reads require an unbound owner', async t => {
  const box = await fixture(t);
  const binary = path.join(root, 'src', 'cli.mjs');
  const run = (args, environment = {}) => runProcess(process.execPath,
    [binary, ...args, '--config', box.configFile], { cwd: box.workspace,
      env: { ...box.env, NODE_NO_WARNINGS: '1', ...environment }, windowsHide: true });
  for (const command of [['feedback-pending'], ['feedback-organize'], ['feedback-todos'], ['cleanup', 'reclaim'],
    ['cleanup', 'archive'], ['cleanup', 'status'], ['cleanup', 'cutover', 'seal'],
    ['profile-create'], ['profiles'], ['codex-status']]) {
    for (const markers of [{ FUTUREAIDE_MANAGED_CLI: '1' }, { FUTUREAIDE_RUN_ID: 'old-dispatch-binding' }]) {
      await assert.rejects(run(command, markers), error => error.code === 1 && JSON.parse(error.stderr).code === 'permission-denied');
    }
  }
  const feedback = JSON.parse((await run(['feedback-pending'])).stdout);
  assert.equal(feedback.error, undefined);
  const archive = JSON.parse((await run(['cleanup', 'archive'])).stdout);
  assert.deepEqual(archive, []);
  assert.deepEqual(JSON.parse((await run(['cleanup', 'cutover', 'status'])).stdout), { phase: 'open' });
});

test('A12 unsafe conversation identifiers never reach either generation of wake commands and safe receipts still work', async t => {
  const box = await fixture(t);
  const listener = await box.listener();
  const invalidIds = ['bad"id', 'bad%id', 'bad & id', 'bad`id', '-unexpected'];
  for (const [index, tool] of ['futureaide_run', 'futureaide_run_agent'].entries()) {
    const surface = index === 0 ? 'v2.5' : null;
    const before = counts(box.store);
    for (const id of invalidIds) {
      const response = await rpc(box, listener, 'tools/call', { name: tool, arguments: {
        name: 'untrusted-' + index, target: 'codex-cli', message: 'ignored invalid identity',
      } }, { surface, headers: { 'x-antigravity-conversation-id': id } });
      assert.equal(response.status, 400);
      assert.equal((await response.json()).error.data.code, 'invalid-antigravity-conversation-id');
    }
    assert.deepEqual(counts(box.store), before);
    const safe = await httpCall(box, listener, tool, { name: 'safe-wake-' + index, target: 'codex-cli', message: 'safe' }, { surface });
    assert.ok(safe.taskKey);
    if (!index) assert.equal(safe.wakeCmd, 'fac-wait');
    else {
      assert.ok(safe.wakeCmd.includes(safe.taskKey));
      assert.ok(safe.wakeCmd.includes('--keys'));
    }
    const historic = await box.service.run({ name: 'historic-wake-' + index, target: 'codex-cli', message: 'compatibility' },
      { [TRUSTED_CALLER]: { source: 'antigravity', conversationId: 'historic%id', workspace: box.workspace } }, { surface });
    assert.ok(historic.taskKey);
    assert.equal(historic.wakeCmd, undefined);
  }
});

function wakeOwner(box, source = 'claude-desktop', nativeId = sessionId, { legacy = false } = {}) {
  const ownerId = ownerIdForSource(source, nativeId);
  const identity = source === 'codex-desktop' ? { threadId: nativeId }
    : source === 'antigravity' && !legacy ? { conversationId: nativeId }
      : { nativeSessionId: nativeId, ...(source === 'claude-desktop' ? { hostSessionId: nativeId } : {}) };
  const owner = { ownerId, ...(legacy ? {} : { source }), ...identity, workspace: box.workspace, pid: 123,
    binding: { sessionId: nativeId, pid: 123, directory: path.join(box.home, 'saved-binding') } };
  box.store.saveOwner(owner);
  const extra = source === 'codex-desktop' ? { _meta: { threadId: nativeId } }
    : { [TRUSTED_CALLER]: { source, ...identity, workspace: box.workspace } };
  return { ...owner, extra };
}

function wakeSubmission(box, member, { kind = 'report', suffix = '', final = false, ready = false, message } = {}) {
  const record = box.store.get(member.agentId);
  const { ownerId, agentId, task } = record;
  const id = 'submission-' + record.name + suffix;
  const body = message ?? 'offline ' + kind + ' for ' + record.name + suffix;
  assert.equal(box.store.enqueueSubmission({ id, ownerId, agentId, taskId: task.taskId, kind, final, message: body }), true);
  const notice = box.store.submissionWork(agentId, task.taskId).find(row => row.id === id).delivery;
  if (kind === 'report') {
    (task.reports ??= []).push({ id: 'submission:' + id, sharedSubmission: id, taskId: task.taskId,
      message: body, final, ...(ready ? { treeSettledConfirmed: true } : {}), delivery: notice });
    assert.equal(box.store.save(record), true);
  }
  return { id, body, notice, member };
}

function wakeNotice(box, { id, member }) {
  const db = new DatabaseSync(box.store.location, { readOnly: true });
  try {
    const row = db.prepare('SELECT owner,state,delivery FROM submissions WHERE id=?').get(id);
    const record = JSON.parse(db.prepare('SELECT body FROM agents WHERE id=?').get(member.agentId)?.body ?? 'null');
    const mirror = record?.task?.reports?.find(report => report.sharedSubmission === id)?.delivery
      ?? record?.task?.questionNotices?.['submission:' + id];
    return { ownerId: row.owner, state: row.state, notice: JSON.parse(row.delivery), mirror };
  } finally { db.close(); }
}

async function wakeCli(box) {
  const preload = path.join(box.home, 'offline-cli.mjs');
  const trace = path.join(box.home, 'cli-trace');
  await writeFile(trace, '');
  await writeFile(preload, `
    import { registerHooks } from 'node:module';
    import { appendFileSync } from 'node:fs';
    import { RosterStore } from ${JSON.stringify(pathToFileURL(path.join(root, 'src', 'roster-store.mjs')).href)};
    const event = kind => appendFileSync(process.env.FA_WAKE_TRACE, kind + '\\n');
    const native = kind => async () => {
      event(kind);
      throw new Error('Unexpected native call in the offline CLI fixture.');
    };
    globalThis.offlineWakeService = (create, config, options) => {
      const service = create(config, {
        ...options, startSharedMonitor: async () => true,
        callCodex: native('codex'), notifyDesktop: native('popup'),
        claudeInbox: { bind: native('bind'), discover: native('discover'), readEvents: native('read'), send: native('send') },
        backendAdapters: Object.fromEntries(['codex-cli', 'claude-cli', 'agy-cli'].map(target => [target, () => ({
          observe: native('observe'), send: native('backend-send'), destroy: native('destroy'),
        })])),
      });
      const flush = service.flushSettlements.bind(service);
      service.flushSettlements = async () => { await flush(); event('flushed'); };
      const race = JSON.parse(process.env.FA_WAKE_RACE || 'null');
      if (!race) return service;
      const store = service.store;
      const exec = store.db.exec.bind(store.db);
      let entered = false;
      store.db.exec = sql => {
        if (sql === 'BEGIN IMMEDIATE' && !entered) {
          entered = true;
          if (store.db.isTransaction) throw Error('The peer must write before the batch takes its lock.');
          const peer = new RosterStore(store.location);
          try {
            const id = race.peerId ?? race.id;
            if (race.mode === 'transfer') peer.transferAgentsToOwner([race.agentId], race.ownerId);
            else if (race.mode === 'native' || race.mode === 'sibling') {
              const row = peer.submissionWork(race.agentId).find(row => row.id === id);
              const evidence = { ...row.delivery, id: 'native-proof', state: 'delivered',
                deliveredAt: '2026-01-02T03:04:05.000Z', receipt: { accepted: true, source: 'fixture' } };
              const record = peer.get(race.agentId);
              record.task.reports.find(report => report.sharedSubmission === id).delivery = evidence;
              if (!peer.saveSubmissionDelivery(id, evidence, { expected: row.deliveryVersion, record })) throw Error('Native race lost.');
            } else {
              const updates = race.mode === 'conflict' ? 3 : 1;
              for (let generation = 1; generation <= updates; generation++) {
                const row = peer.submissionWork(race.agentId).find(row => row.id === id);
                // The conflict tests fence version changes on an eligible notice.
                const state = race.mode === 'conflict' ? 'pending' : race.mode;
                const delivery = { ...row.delivery, state, generation };
                if (!peer.saveSubmissionDelivery(id, delivery, { expected: row.deliveryVersion })) throw Error('Race setup lost.');
                event('race-' + race.mode);
              }
              if (race.mode === 'conflict') {
                const literal = peer.db.prepare('SELECT quote(?) AS value').get(id).value;
                peer.db.exec("CREATE TRIGGER wake_fixture_refuse BEFORE UPDATE OF delivery ON submissions WHEN OLD.id=" + literal
                  + " AND json_extract(NEW.delivery,'$.state')='delivered' BEGIN SELECT RAISE(IGNORE); END");
              }
            }
          } finally { peer.close(); }
          if (['transfer', 'native', 'sibling'].includes(race.mode)) event('race-' + race.mode);
        }
        return exec(sql);
      };
      if (race.traceWrites) {
        const write = store.saveSubmissionDelivery.bind(store);
        store.saveSubmissionDelivery = (id, notice, opts) => {
          if (!store.db.isTransaction || opts.record) throw Error('This notice must share the batch transaction.');
          const saved = write(id, notice, opts);
          event('race-write-' + id + '-' + saved);
          return saved;
        };
      }
      return service;
    };
    const serviceUrl = ${JSON.stringify(pathToFileURL(path.join(root, 'src', 'scoped-agents.mjs')).href)};
    registerHooks({ load(url, context, nextLoad) {
      const data = nextLoad(url, context);
      if (url !== serviceUrl) return data;
      const source = Buffer.from(data.source).toString().replace('export function createScopedAgents', 'function offlineBase');
      return { ...data, source: source + '\\nexport const createScopedAgents = (...args) => globalThis.offlineWakeService(offlineBase, ...args);' };
    } });
  `);
  const run = async (args, env = {}) => {
    try {
      const { stdout } = await runProcess(process.execPath,
        ['--no-warnings', '--import', pathToFileURL(preload).href, path.join(root, 'src', 'cli.mjs'), ...args],
        { cwd: box.workspace, env: { ...box.env, FUTUREAIDE_CONFIG: box.configFile, FA_WAKE_TRACE: trace, ...env },
          timeout: 10000, windowsHide: true });
      return { status: 0, out: JSON.parse(stdout) };
    } catch (error) {
      assert.equal(error.code, 1, error.stderr ?? error.message);
      assert.equal(error.stdout, '');
      assert.match(error.stderr, /^\s*\{/, error.stderr);
      return { status: error.code, error: JSON.parse(error.stderr) };
    }
  };
  run.trace = async () => (await readFile(trace, 'utf8')).trim().split(/\r?\n/).filter(Boolean);
  return run;
}

function wakeArgs(command) {
  assert.match(command, /^fac-wait /);
  const args = Array.from(command.matchAll(/"([^"]*)"|(\S+)/g), match => match[1] ?? match[2]);
  return ['wait', ...args.slice(1), '--timeout', '0'];
}

function rawWake(owner, key, chain = true) {
  return ['wait', '--conv', owner, ...(chain ? ['--task-keys', key, '--follow-chain'] : ['--keys', key]), '--timeout', '0', '--raw'];
}

function expectWakeError(result, code) {
  assert.equal(result.status, 1);
  assert.equal(result.error.code, code);
}

function verifyNotice(box, submission) {
  const saved = wakeNotice(box, submission);
  assert.equal(saved.state, 'consumed');
  assert.equal(saved.notice.state, 'delivered');
  assert.deepEqual(saved.mirror, saved.notice);
  return saved.notice;
}

test('host CLI wake C1 original Claude commands and names persist final delivery and resume cursors', async t => {
  const box = await fixture(t);
  const cli = await wakeCli(box);
  const owner = wakeOwner(box);
  const fingerprint = value => createHash('sha256').update(value).digest('hex').slice(0, 12);
  for (const [label, surface] of [['legacy', undefined], ['chain', 'v2.5'], ['names', 'v2.5']]) {
    await t.test(label, async sub => {
      const name = 'wake-' + label;
      const started = await box.service.run({ name, target: 'codex-cli', message: 'offline wake input' }, owner.extra, { surface });
      const member = box.store.named(owner.ownerId, name);
      assert.equal(started.taskKey, box.store.taskKeyForRequest(owner.ownerId, member.task.requestId));
      member.state = 'delivery_pending';
      member.task.state = 'completed';
      assert.equal(box.store.save(member), true);
      const submission = wakeSubmission(box, member, { final: true, ready: label === 'legacy' });
      const before = wakeNotice(box, submission);
      const args = label === 'names'
        ? ['wait', '--conv', owner.ownerId, '--names', name, '--timeout', '0']
        : wakeArgs(started.wakeCmd);
      assert.ok(args.includes(owner.ownerId));
      const original = await cli(args);
      if (original.status !== 0) sub.diagnostic(JSON.stringify({ label, exit: original.status,
        error: original.error.code, before: before.notice.state, after: wakeNotice(box, submission).notice.state }));
      assert.equal(original.status, 0, JSON.stringify(original.error));
      assert.ok(original.out.results.some(event => event.final === true && event.name === name
        && event.taskKey === started.taskKey && event.message === submission.body));
      const persisted = verifyNotice(box, submission);
      assert.equal(persisted.id, before.notice.id);
      assert.equal(original.out.nextCursor, undefined);
      const first = await cli([...args, '--raw']);
      assert.ok(first.out.nextCursor);
      const resumed = await cli([...args, '--raw', '--after', first.out.nextCursor]);
      assert.deepEqual(resumed.out.events, []);
      sub.diagnostic(JSON.stringify({ label, exit: original.status, before: before.notice.state, after: persisted.state,
        notice: fingerprint(persisted.id), sameNotice: before.notice.id === persisted.id, matchingMirror: true,
        terminalBody: submission.body, cursor: fingerprint(first.out.nextCursor),
        acceptsReturnedCursor: resumed.status === 0, resumedEvents: resumed.out.events.length }));
    });
  }
  assert.deepEqual(new Set(await cli.trace()), new Set(['flushed']));
});

test('host CLI wake C2 denies unknown owners, conflicting identities and managed out-of-scope waits', async t => {
  const box = await fixture(t);
  const cli = await wakeCli(box);
  const owner = wakeOwner(box);
  const other = wakeOwner(box, 'antigravity', conversationId);
  const ambiguous = wakeOwner(box, 'codex-desktop', sessionId);
  const badOwner = ownerIdForSource('claude-desktop', 'fixture-conflict');
  box.store.saveOwner({ ownerId: badOwner, workspace: box.workspace, source: 'antigravity',
    conversationId: 'fixture-conflict' });
  const synthetic = 'owner-' + 'f'.repeat(32);
  box.store.saveOwner({ ownerId: synthetic, source: 'managed-cli', workspace: box.workspace, nativeSessionId: sessionId });
  const parent = box.member('scope-parent', { owner: owner.ownerId, role: 'lead', lifetime: 'persistent' });
  const child = box.member('scope-child', { parent });
  const sibling = box.member('scope-sibling', { owner: owner.ownerId });
  const foreign = box.member('scope-foreign', { owner: other.ownerId });
  const ownReceipt = wakeSubmission(box, child, { kind: 'ask' });
  const foreignReceipt = wakeSubmission(box, foreign, { final: true, ready: true });
  const audit = installAudit(box.store);
  const before = audit();
  const watched = ['owners', 'agents', 'task_keys', 'team_board_messages', 'submissions'];
  const unchanged = () => {
    const after = audit();
    for (const table of watched) assert.deepEqual(after[table], before[table], table);
  };
  const wait = ['wait', '--task-keys', child.taskKey, '--follow-chain', '--timeout', '0'];
  const team = ['team', 'stop', child.name];
  const board = ['board', 'post', 'forbidden sentinel'];
  const unknown = 'owner-' + '0'.repeat(32);
  const reserved = '  MaNaGeD-cLi:' + parent.agentId + '  ';
  for (const command of [wait, team, board]) {
    const ownerFlag = command === wait ? '--conv' : '--owner';
    for (const id of [unknown, badOwner, synthetic, reserved]) {
      expectWakeError(await cli([...command, ownerFlag, id]), 'permission-denied');
    }
    expectWakeError(await cli([...command, '--conversation', reserved]), 'permission-denied');
    expectWakeError(await cli(command, { ANTIGRAVITY_CONVERSATION_ID: reserved }), 'permission-denied');
    expectWakeError(await cli([...command, '--conv', sessionId]), 'permission-denied');
  }
  expectWakeError(await cli(rawWake('ordinary-unknown', child.taskKey)), 'task-receipt-unavailable');
  const empty = await cli(['wait', '--conv', 'ordinary-unknown', '--timeout', '0', '--raw']);
  assert.equal(empty.status, 0);
  assert.deepEqual(empty.out.items, []);
  for (const chain of [true, false]) {
    expectWakeError(await cli(rawWake(owner.ownerId, foreign.taskKey, chain)), 'task-receipt-unavailable');
    expectWakeError(await cli(rawWake(ambiguous.ownerId, child.taskKey, chain)), 'task-receipt-unavailable');
  }
  const parentsEnv = managedEnv(box, parent);
  for (const target of [parent, sibling, foreign]) {
    for (const chain of [true, false]) {
      const denied = await cli(rawWake(owner.ownerId, target.taskKey, chain), parentsEnv);
      assert.equal(denied.status, 1);
      assert.ok(['permission-denied', 'task-receipt-unavailable'].includes(denied.error.code));
    }
  }
  const incomplete = { FUTUREAIDE_RUN_ID: parent.task.requestId };
  for (const command of [wait, team, board]) {
    expectWakeError(await cli([...command, '--conv', owner.ownerId], incomplete), 'permission-denied');
  }
  expectWakeError(await cli(rawWake(owner.ownerId, child.taskKey),
    managedEnv(box, parent, { FUTUREAIDE_PARENT_REQUEST_ID: 'stale-request' })), 'permission-denied');
  expectWakeError(await cli(rawWake(other.ownerId, child.taskKey), parentsEnv), 'permission-denied');
  expectWakeError(await cli([...rawWake(owner.ownerId, child.taskKey), '--conversation', other.ownerId], parentsEnv),
    'permission-denied');
  const hostCursor = await cli(rawWake(owner.ownerId, parent.taskKey));
  assert.equal(hostCursor.status, 0);
  expectWakeError(await cli([...rawWake(owner.ownerId, child.taskKey), '--after', hostCursor.out.nextCursor], parentsEnv),
    'invalid-cursor');
  unchanged();
  assert.equal(wakeNotice(box, foreignReceipt).notice.state, 'pending');
  const own = await cli(rawWake(owner.ownerId, child.taskKey), parentsEnv);
  assert.equal(own.status, 0);
  assert.ok(own.out.events.some(event => event.type === 'question' && event.message === ownReceipt.body));
  const ownBoard = await cli(['board', 'read', '--conv', other.ownerId], parentsEnv);
  assert.equal(ownBoard.status, 0);
  assert.equal(ownBoard.out.rootOwnerId, owner.ownerId);
});

test('host CLI wake C3 preserves team and board aliases, saved workspace and urgent authority', async t => {
  const box = await fixture(t);
  const cli = await wakeCli(box);
  const claude = wakeOwner(box);
  const agy = wakeOwner(box, 'antigravity', conversationId);
  const thread = '973adcf6-0864-4cad-a235-54fbd71341b1';
  const codex = wakeOwner(box, 'codex-desktop', thread);
  for (const [owner, select, env, label] of [
    [claude, ['--owner', claude.ownerId, '--conv', agy.ownerId], {}, 'owner priority'],
    [claude, ['--conversation', sessionId], {}, 'native session'],
    [codex, ['--conv', thread.toUpperCase()], {}, 'known thread'],
    [agy, ['--owner', conversationId], {}, 'ordinary owner alias'],
    [agy, [], { ANTIGRAVITY_CONVERSATION_ID: conversationId }, 'environment'],
  ]) {
    const msg = 'board probe ' + label;
    const posted = await cli(['board', 'post', msg, '--workspace', box.home, ...select], env);
    assert.equal(posted.status, 0, JSON.stringify(posted.error));
    const read = await cli(['board', 'read', '--owner', owner.ownerId, '--workspace', box.home]);
    assert.equal(read.out.rootOwnerId, owner.ownerId);
    assert.ok(read.out.messages.some(entry => entry.text === msg), JSON.stringify(read.out));
    for (const foreign of [claude, agy, codex].filter(value => value !== owner)) {
      assert.ok(!box.store.listBoardMessages(foreign.ownerId).messages.some(entry => entry.text === msg));
    }
    assert.deepEqual(box.store.owner(owner.ownerId), Object.fromEntries(Object.entries(owner).filter(([key]) => key !== 'extra')));
  }
  const foreign = box.member('team-foreign', { owner: agy.ownerId, running: false });
  const own = box.member('team-target', { owner: claude.ownerId });
  assert.equal((await cli(['team', 'stop', foreign.name, '--owner', claude.ownerId])).status, 1);
  assert.equal((await cli(['team', 'stop', own.name, '--owner', claude.ownerId, '--workspace', box.home])).status, 0);
  assert.equal(box.store.get(own.agentId).task.cancelRequested, true);
  assert.notEqual(box.store.get(foreign.agentId).task.cancelRequested, true);
  box.member('canvas-target', { owner: claude.ownerId });
  const canvas = await cli(['board', 'read']);
  assert.equal(canvas.out.rootOwnerId, claude.ownerId);
  for (const [nativeId, owner] of [[sessionId, claude], [thread, codex], [conversationId, agy]]) {
    const sent = await cli(['board-post', 'urgent fixture ' + nativeId, '--urgent', '--conv', nativeId]);
    assert.equal(sent.status, 0, JSON.stringify(sent.error));
    assert.equal(sent.out.message.rootOwnerId, owner.ownerId);
  }
  for (const selector of [[], ['--owner', claude.ownerId], ['--conv', claude.ownerId], ['--conv', 'uncertified-session']]) {
    expectWakeError(await cli(['board', 'post', 'urgent denied', '--urgent', ...selector]), 'permission-denied');
  }
});

test('host CLI wake C4 fences a two-connection delivery race and leaves other notices for their recipient', async t => {
  const sending = Promise.withResolvers();
  const release = Promise.withResolvers();
  const box = await fixture(t, { claudeInbox: {
    send: async () => { sending.resolve(); await release.promise; return { status: 'written' }; },
  } });
  const cli = await wakeCli(box);
  const owner = wakeOwner(box);
  const other = wakeOwner(box, 'antigravity', conversationId);
  const runRace = (submission, mode, args) => cli(args ?? rawWake(owner.ownerId, submission.member.taskKey),
    { FA_WAKE_RACE: JSON.stringify({ id: submission.id, agentId: submission.member.agentId, mode, ownerId: other.ownerId }) });
  const races = [];
  for (const [mode, chain] of [['sending', true], ['unknown', false], ['native', true], ['transfer', false], ['conflict', true]]) {
    const member = box.member('race-' + mode, { owner: owner.ownerId, running: false, lifetime: 'persistent' });
    const submission = wakeSubmission(box, member, { final: true, ready: true });
    const args = rawWake(owner.ownerId, member.taskKey, chain);
    const raw = await runRace(submission, mode, args);
    if (mode === 'transfer' || mode === 'conflict') {
      expectWakeError(raw, 'submission-delivery-changed');
      assert.equal(raw.error.retryable, true);
      const saved = wakeNotice(box, submission);
      assert.equal(saved.ownerId, mode === 'transfer' ? other.ownerId : owner.ownerId);
      assert.equal(saved.notice.state, 'pending');
      assert.equal(saved.mirror.state, 'pending');
      if (mode === 'conflict') {
        assert.equal(saved.notice.generation, 3);
        box.store.db.exec('DROP TRIGGER wake_fixture_refuse');
        const retry = await cli(args);
        assert.equal(retry.status, 0);
        assert.ok(retry.out.events.some(event => event.type === 'final' && event.delivery === 'delivered'));
        verifyNotice(box, submission);
      } else {
        expectWakeError(await cli(args), 'task-receipt-unavailable');
      }
    } else if (mode === 'sending') {
      assert.equal(raw.status, 0, JSON.stringify(raw.error));
      assert.deepEqual(raw.out.events, []);
      const saved = wakeNotice(box, submission);
      assert.equal(saved.notice.state, 'sending');
      assert.equal(saved.mirror.state, 'pending');
    } else {
      assert.equal(raw.status, 0, JSON.stringify(raw.error));
      assert.ok(raw.out.events.some(event => event.type === 'final' && event.delivery === 'delivered'));
      const stored = verifyNotice(box, submission);
      assert.equal(box.store.submissionDebt(member.agentId), 0);
      if (mode === 'native') {
        assert.equal(stored.id, 'native-proof');
        assert.equal(stored.deliveredAt, '2026-01-02T03:04:05.000Z');
        assert.deepEqual(stored.receipt, { accepted: true, source: 'fixture' });
      } else {
        assert.equal(stored.id, submission.notice.id);
        assert.equal(stored.generation, 1);
      }
    }
    races.push([mode, raw.status]);
  }
  const pages = [];
  const singleDebt = box.member('next-after-single-notice', { owner: owner.ownerId, running: false, lifetime: 'persistent' });
  const finished = box.store.get(singleDebt.agentId);
  assert.equal(box.store.save({ ...finished, state: 'delivery_pending' }), true);
  const onlyNotice = wakeSubmission(box, singleDebt, { final: true, ready: true });
  const closed = await cli(rawWake(owner.ownerId, singleDebt.taskKey));
  assert.equal(closed.status, 0, JSON.stringify(closed.error));
  verifyNotice(box, onlyNotice);
  assert.equal(box.store.submissionDebt(singleDebt.agentId), 0);
  const next = await box.service.send({ name: singleDebt.name, message: 'offline next round' }, owner.extra);
  assert.equal(next.queued, true, JSON.stringify(next));
  assert.notEqual(next.taskKey, singleDebt.taskKey);
  assert.notEqual(box.store.get(singleDebt.agentId).task.taskId, finished.task.taskId);
  await box.service.poll(singleDebt.agentId);
  assert.ok(box.trace.deliver.some(entry => entry.id === singleDebt.agentId));
  for (const chain of [true, false]) {
    const member = box.member('page-' + (chain ? 'chain' : 'legacy'), { owner: owner.ownerId });
    const asks = Array.from({ length: 6 }, (_, index) =>
      wakeSubmission(box, member, { kind: 'ask', suffix: '-' + index, message: String(index).repeat(4000) }));
    const args = rawWake(owner.ownerId, member.taskKey, chain);
    const first = await cli(args);
    assert.equal(first.status, 0, JSON.stringify(first.error));
    const returned = new Set(first.out.events.map(event => event.message));
    assert.ok(returned.size > 0 && returned.size < asks.length);
    for (const ask of asks) {
      if (returned.has(ask.body)) verifyNotice(box, ask);
      else assert.equal(wakeNotice(box, ask).notice.state, 'pending');
    }
    const second = await cli([...args, '--after', first.out.nextCursor]);
    assert.equal(second.status, 0, JSON.stringify(second.error));
    assert.equal(second.out.events.length, asks.length - returned.size);
    for (const event of second.out.events) assert.ok(!returned.has(event.message));
    asks.forEach(ask => verifyNotice(box, ask));
    pages.push([chain ? 'chain' : 'legacy', returned.size, second.out.events.length]);
  }
  const parent = box.member('final-with-child', { owner: owner.ownerId, running: false });
  const child = box.member('cross-owner-child', { parent });
  box.store.transferAgentsToOwner([child.agentId], other.ownerId);
  const blocked = wakeSubmission(box, parent, { final: true });
  const childAsk = wakeSubmission(box, child, { kind: 'ask' });
  const pending = await cli(rawWake(owner.ownerId, parent.taskKey, false));
  assert.equal(pending.status, 0);
  assert.ok(pending.out.events.some(event => event.type === 'final' && event.advance === false));
  const repeat = await cli([...rawWake(owner.ownerId, parent.taskKey, false), '--after', pending.out.nextCursor]);
  assert.ok(repeat.out.events.some(event => event.type === 'final' && event.advance === false));
  const withheld = await cli(rawWake(owner.ownerId, parent.taskKey));
  assert.equal(withheld.status, 0);
  assert.equal(withheld.out.events.filter(event => event.type === 'final').length, 0);
  for (const chain of [true, false]) {
    const visible = await cli(rawWake(owner.ownerId, child.taskKey, chain));
    assert.equal(visible.status, 0);
    assert.ok(visible.out.events.some(event => event.message === childAsk.body));
  }
  for (const submission of [blocked, childAsk]) assert.equal(wakeNotice(box, submission).notice.state, 'pending');

  const appended = box.member('appended-choice', { owner: owner.ownerId, running: false });
  const prior = wakeSubmission(box, appended, { suffix: '-before' });
  const key = box.store.saveTaskKey(owner.ownerId, appended.agentId, 'later-input', appended.task.taskId,
    { wakeTaskId: appended.task.taskId });
  const cursor = inputWakeCursor(box.store, owner, owner.ownerId, [key]);
  assert.ok(cursor);
  const added = wakeSubmission(box, appended, { suffix: '-after' });
  const received = await cli([...rawWake(owner.ownerId, key), '--after', cursor]);
  assert.equal(received.status, 0, JSON.stringify(received.error));
  assert.ok(received.out.events.some(event => event.message === added.body));
  assert.ok(!received.out.events.some(event => event.message === prior.body));
  assert.equal(wakeNotice(box, prior).notice.state, 'pending');
  verifyNotice(box, added);

  const native = box.member('native-wait', { owner: owner.ownerId, running: false });
  const nativeSubmission = wakeSubmission(box, native, { final: true, ready: true });
  const beforeNative = wakeNotice(box, nativeSubmission);
  const server = await box.listener();
  const nativeMcp = await sseResult(await rpc(box, server, 'tools/call', {
    name: 'futureaide_wait', arguments: { taskKeys: [native.taskKey], followChain: true, timeout_seconds: 0, detail: true },
  }, { desktopSource: 'claude', headers: { 'x-futureaide-contract': '2.5' } }));
  assert.ok(nativeMcp.events.some(event => event.message === nativeSubmission.body && event.delivery === 'pending'),
    JSON.stringify(nativeMcp));
  assert.deepEqual(wakeNotice(box, nativeSubmission), beforeNative);
  assert.deepEqual(box.store.owner(owner.ownerId).binding, owner.binding);

  const waitingOwner = wakeOwner(box, 'claude-desktop', '893adcf6-0864-4cad-a235-54fbd71341b1');
  const binding = { ...waitingOwner.binding, socketPath: 'offline', recordFile: path.join(box.home, 'binding'),
    transcriptFile: path.join(box.home, 'transcript') };
  box.store.rebindOwner(waitingOwner.ownerId, binding);
  const activePush = box.member('native-in-flight', { owner: waitingOwner.ownerId, running: false, lifetime: 'persistent' });
  const inFlight = wakeSubmission(box, activePush, { final: true, ready: true });
  const poll = box.service.poll(activePush.agentId);
  try {
    await Promise.race([sending.promise, poll.then(() => assert.fail('The fake native send was never entered.'))]);
    assert.equal(wakeNotice(box, inFlight).notice.state, 'sending');
    const local = await cli(rawWake(waitingOwner.ownerId, activePush.taskKey, false));
    assert.equal(local.status, 0, JSON.stringify(local.error));
    verifyNotice(box, inFlight);
  } finally {
    release.resolve();
    await poll;
  }
  assert.equal(verifyNotice(box, inFlight).id, inFlight.notice.id);
  assert.deepEqual(box.store.owner(waitingOwner.ownerId).binding, binding);
  const trace = await cli.trace();
  assert.deepEqual(trace.filter(event => event !== 'flushed' && !event.startsWith('race-')), []);
  assert.equal(trace.filter(event => event === 'race-conflict').length, 3);
  t.diagnostic(JSON.stringify({ races, pages, flushes: trace.filter(event => event === 'flushed').length,
    nativeDiscovery: 0, nativeSend: 0, popup: 0, nativeMcpUntouched: true,
    cliWinsDuringNativeSend: true, nextDispatchDeliveredByOfflineWorker: true }));
});

test('host CLI wake C5 reuses source-less owners, old report IDs, archived keys and native aliases', async t => {
  const box = await fixture(t);
  const cli = await wakeCli(box);
  const claude = wakeOwner(box, 'claude-desktop', sessionId, { legacy: true });
  const thread = '983adcf6-0864-4cad-a235-54fbd71341b1';
  const codex = wakeOwner(box, 'codex-desktop', thread, { legacy: true });
  const agy = wakeOwner(box, 'antigravity', conversationId, { legacy: true });
  for (const [label, owner, selector, chain] of [
    ['claude', claude, claude.ownerId, true], ['codex', codex, thread, false], ['agy', agy, conversationId, true],
  ]) {
    const member = box.member('compat-' + label, { owner: owner.ownerId, running: false, lifetime: 'persistent' });
    const receipt = wakeSubmission(box, member, { final: true, ready: true });
    const args = rawWake(selector, member.taskKey, chain);
    const first = await cli(args);
    assert.equal(first.status, 0, JSON.stringify(first.error));
    const after = verifyNotice(box, receipt);
    assert.equal(after.id, receipt.notice.id);
    assert.equal(first.out.events.find(event => event.type === 'final')?.message, receipt.body);
    assert.deepEqual(box.store.owner(owner.ownerId),
      Object.fromEntries(Object.entries(owner).filter(([key]) => key !== 'extra')));
    if (label === 'agy') continue;
    const persistent = box.store.get(member.agentId);
    box.store.remove(persistent, { deliveredReceipt: true });
    const before = counts(box.store);
    const replay = await cli(args);
    assert.equal(replay.status, 0, JSON.stringify(replay.error));
    assert.ok(replay.out.events.some(event => event.type === 'delivered' && event.submissionId === receipt.id));
    const resumed = await cli([...args, '--after', first.out.nextCursor]);
    assert.deepEqual(resumed.out.events, []);
    assert.deepEqual(counts(box.store), before);
  }
  for (const chain of [true, false]) {
    const member = box.member('report-only-' + chain, { owner: claude.ownerId, running: false, lifetime: 'persistent' });
    const record = box.store.get(member.agentId);
    const id = 'historic-report-' + chain;
    const noticeId = 'historic-notice-' + chain;
    record.state = 'delivery_pending';
    record.task.reports.push({ id, taskId: record.task.taskId, final: true, message: 'existing report body',
      treeSettledConfirmed: true, delivery: { id: noticeId, state: 'pending' } });
    assert.equal(box.store.save(record), true);
    const before = counts(box.store).submissions;
    const pulled = await cli(rawWake(claude.ownerId, member.taskKey, chain));
    assert.equal(pulled.status, 0, JSON.stringify(pulled.error));
    assert.ok(pulled.out.events.some(event => event.type === 'final' && event.delivery === 'delivered'));
    assert.equal(counts(box.store).submissions, before);
    const updated = box.store.get(member.agentId);
    assert.equal(updated.task.reports[0].id, id);
    assert.equal(updated.task.reports[0].delivery.id, noticeId);
    assert.equal(updated.task.reports[0].delivery.state, 'delivered');
    assert.equal(updated.state, 'idle');
  }
});

test('host CLI wake W01 rolls back all returned notices and replays the original cursor on a fenced failure', async t => {
  const box = await fixture(t);
  const cli = await wakeCli(box);
  const { ownerId } = wakeOwner(box);
  const member = box.member('batch-rollback', { owner: ownerId });
  const args = rawWake(ownerId, member.taskKey);
  const start = await cli(args);
  assert.equal(start.status, 0);
  assert.deepEqual(start.out.events, []);
  const first = wakeSubmission(box, member, { kind: 'ask', suffix: '-first' });
  const second = wakeSubmission(box, member, { kind: 'ask', suffix: '-second' });
  const before = wakeNotice(box, first);
  const after = [...args, '--after', start.out.nextCursor];
  const failed = await cli(after, { FA_WAKE_RACE: JSON.stringify({
    mode: 'conflict', id: second.id, agentId: member.agentId, traceWrites: true,
  }) });
  expectWakeError(failed, 'submission-delivery-changed');
  assert.equal(failed.error.retryable, true);
  const trace = await cli.trace();
  assert.deepEqual(trace.slice(-2), ['race-write-' + first.id + '-true', 'race-write-' + second.id + '-false']);
  assert.deepEqual(wakeNotice(box, first), before);
  const competing = wakeNotice(box, second);
  assert.equal(competing.state, 'pending');
  assert.equal(competing.notice.state, 'pending');
  assert.equal(competing.notice.generation, 3);
  assert.equal(competing.mirror, undefined);
  box.store.db.exec('DROP TRIGGER wake_fixture_refuse');
  const retry = await cli(after);
  assert.equal(retry.status, 0, JSON.stringify(retry.error));
  assert.deepEqual(retry.out.events.map(event => event.message), [first.body, second.body]);
  assert.equal(verifyNotice(box, first).id, first.notice.id);
  assert.equal(verifyNotice(box, second).id, second.notice.id);
  t.diagnostic('Peer committed three versions before the lock. First fenced write succeeded, second was refused, both CLI writes rolled back, and the same cursor returned both asks.');
});

test('host CLI wake W02 rereads the task after a peer commits another notice in the same round', async t => {
  const enteredNative = Promise.withResolvers();
  const finishNative = Promise.withResolvers();
  const box = await fixture(t, { claudeInbox: {
    send: async () => { enteredNative.resolve(); await finishNative.promise; return { status: 'written' }; },
  } });
  const cli = await wakeCli(box);
  const { ownerId, binding } = wakeOwner(box);
  const member = box.member('batch-sibling', { owner: ownerId });
  const ask = wakeSubmission(box, member, { kind: 'ask' });
  const progress = wakeSubmission(box, member, { suffix: '-progress' });
  const result = await cli(rawWake(ownerId, member.taskKey), { FA_WAKE_RACE: JSON.stringify({
    mode: 'sibling', id: ask.id, peerId: progress.id, agentId: member.agentId, traceWrites: true,
  }) });
  assert.equal(result.status, 0, JSON.stringify(result.error));
  assert.deepEqual(result.out.events.map(event => event.message), [ask.body]);
  assert.equal(verifyNotice(box, ask).id, ask.notice.id);
  const saved = verifyNotice(box, progress);
  assert.equal(saved.id, 'native-proof');
  assert.equal(saved.deliveredAt, '2026-01-02T03:04:05.000Z');
  assert.deepEqual(saved.receipt, { accepted: true, source: 'fixture' });
  assert.deepEqual(await cli.trace(), ['race-sibling', 'race-write-' + ask.id + '-true', 'flushed']);

  box.store.rebindOwner(ownerId, { ...binding, socketPath: 'offline',
    recordFile: path.join(box.home, 'binding'), transcriptFile: path.join(box.home, 'transcript') });
  const overlap = box.member('batch-sibling-reverse', { owner: ownerId });
  const inFlight = wakeSubmission(box, overlap);
  const native = box.service.handleCliSubmission({ agentId: overlap.agentId });
  let laterAsk;
  try {
    await Promise.race([enteredNative.promise, native.then(() => assert.fail('The fake native send was never entered.'))]);
    assert.equal(wakeNotice(box, inFlight).notice.state, 'sending');
    laterAsk = wakeSubmission(box, overlap, { kind: 'ask', suffix: '-later' });
    const pulled = await cli(rawWake(ownerId, overlap.taskKey));
    assert.equal(pulled.status, 0, JSON.stringify(pulled.error));
    assert.deepEqual(pulled.out.events.map(event => event.message), [laterAsk.body]);
    verifyNotice(box, laterAsk);
  } finally {
    finishNative.resolve();
    await native;
  }
  assert.equal(wakeNotice(box, inFlight).notice.state, 'unknown');
  assert.equal(verifyNotice(box, laterAsk).id, laterAsk.notice.id);
  t.diagnostic('Peer native receipt, notice ID and deliveredAt survived in both tables while CLI acknowledged only the returned ask.');
  t.diagnostic('An actual in-flight native adapter resumed its sibling write after the CLI committed. Both mirrors kept their committed state.');
});

test('host CLI wake W03 old and current Antigravity owners never settle a different recipient or an unread report', async t => {
  for (const legacy of [true, false]) {
    const box = await fixture(t);
    const cli = await wakeCli(box);
    const agy = wakeOwner(box, 'antigravity', conversationId, { legacy });
    const foreign = wakeOwner(box);
    const parent = box.member('agy-owned', { owner: agy.ownerId });
    const child = box.member('agy-cross-owner', { parent });
    box.store.transferAgentsToOwner([child.agentId], foreign.ownerId);
    const ownAsk = wakeSubmission(box, parent, { kind: 'ask' });
    const ownUnread = wakeSubmission(box, parent, { suffix: '-unread' });
    const foreignAsk = wakeSubmission(box, child, { kind: 'ask' });
    const foreignUnread = wakeSubmission(box, child, { suffix: '-unread' });
    const otherBefore = [ownUnread, foreignAsk, foreignUnread].map(row => wakeNotice(box, row));
    const keys = [parent.taskKey, child.taskKey].join(',');
    const result = await cli(rawWake(conversationId, keys));
    assert.equal(result.status, 0, JSON.stringify(result.error));
    assert.deepEqual(new Set(result.out.events.map(event => event.message)), new Set([ownAsk.body, foreignAsk.body]));
    assert.equal(verifyNotice(box, ownAsk).id, ownAsk.notice.id);
    assert.deepEqual([ownUnread, foreignAsk, foreignUnread].map(row => wakeNotice(box, row)), otherBefore);
    assert.deepEqual(await cli.trace(), ['flushed']);
    assert.deepEqual(box.store.owner(agy.ownerId).binding, agy.binding);
  }
  t.diagnostic('Both Antigravity formats delivered only the owner ask. Other rows and bindings matched the original snapshot, with zero native calls at flush.');
});

test('host CLI wake W03 ordinary Antigravity legacy keys release a lone final and allow the next round', async t => {
  for (const absorbed of [false, true]) {
    const deliveredTasks = new Set();
    let finishedTask;
    const box = await fixture(t, { backendProvider: (_target, base) => (record, deps) => {
      const adapter = base(record, deps);
      return {
        ...adapter,
        deliver: async args => {
          deliveredTasks.add(deps.load().task.taskId);
          return adapter.deliver(args);
        },
        observe: async () => {
          const observed = await adapter.observe();
          const running = deliveredTasks.has(observed.taskId) && observed.taskId !== finishedTask;
          return { ...observed, running, tree: { ...observed.tree, settled: !running, running } };
        },
      };
    } });
    const cli = await wakeCli(box);
    const owner = wakeOwner(box, 'antigravity', conversationId);
    const started = await box.service.run({
      name: 'legacy-repeatable', lifetime: 'persistent', target: 'codex-cli', message: 'first round',
    }, owner.extra);
    const args = wakeArgs(started.wakeCmd).slice(0, -2);
    assert.deepEqual(args, ['wait', '--conv', conversationId, '--keys', started.taskKey]);
    const member = box.store.named(owner.ownerId, 'legacy-repeatable');
    await box.service.poll(member.agentId);
    const running = box.store.get(member.agentId);
    assert.equal(running.task.state, 'running');
    assert.ok(running.task.dispatches.some(dispatch => dispatch.accepted));
    const body = 'Antigravity owner final';
    const accepted = await submitCliCallback({ getStore: () => box.store, agentId: member.agentId,
      taskId: running.task.taskId, requestId: activeManagedRequestId(running.task), target: running.target,
      kind: 'report', message: body, final: true });
    assert.equal(accepted.accepted, true);
    finishedTask = running.task.taskId;
    const submission = { member, id: accepted.submissionId };
    if (absorbed) await box.service.handleCliSubmission({ agentId: member.agentId });
    const before = wakeNotice(box, submission);
    assert.equal(box.store.get(member.agentId).task.state, 'running');
    assert.equal(box.store.submissionDebt(member.agentId), 1);
    assert.equal(before.state, absorbed ? 'consumed' : 'pending');
    assert.equal(before.mirror?.state, absorbed ? 'pending' : undefined);

    const waited = await cli(args);
    assert.equal(waited.status, 0, JSON.stringify(waited.error));
    assert.equal(waited.out.done, true, JSON.stringify(waited.out));
    assert.equal(waited.out.timedOut, false);
    assert.deepEqual(waited.out.results, [{ name: member.name, taskKey: started.taskKey, type: 'final', final: true, message: body }]);
    const persisted = verifyNotice(box, submission);
    assert.equal(persisted.id, before.notice.id);
    assert.equal(box.store.submissionDebt(member.agentId), 0);
    assert.equal(box.store.get(member.agentId).state, 'idle');
    assert.equal(box.store.get(member.agentId).task.result.state, 'completed');
    assert.deepEqual(await cli.trace(), ['flushed']);

    const next = await box.service.send({ name: member.name, message: 'second round' }, owner.extra);
    assert.equal(next.queued, true, JSON.stringify(next));
    assert.notEqual(next.taskKey, started.taskKey);
    const nextRound = box.store.get(member.agentId).task.taskId;
    assert.notEqual(nextRound, finishedTask);
    await box.service.poll(member.agentId);
    assert.ok(deliveredTasks.has(nextRound));
    t.diagnostic(JSON.stringify({ mode: absorbed ? 'absorbed' : 'just-submitted', waitExit: waited.status,
      done: waited.out.done, notice: 'same in both rows', debt: 0, nextRoundDispatched: true, nativeCalls: 0 }));
  }

  const box = await fixture(t);
  const cli = await wakeCli(box);
  const owner = wakeOwner(box, 'antigravity', conversationId);
  const foreign = wakeOwner(box, 'antigravity', 'other-wake-conversation');
  const parent = box.member('other-owner-branch', { owner: owner.ownerId });
  const child = box.member('other-owner-final', { parent, lifetime: 'persistent' });
  box.store.transferAgentsToOwner([child.agentId], foreign.ownerId);
  const receipt = wakeSubmission(box, child, { final: true });
  const before = wakeNotice(box, receipt);
  const read = await cli(rawWake(conversationId, child.taskKey, false));
  assert.equal(read.status, 0, JSON.stringify(read.error));
  assert.ok(read.out.events.some(event => event.type === 'final' && event.advance === false && event.pendingRelease));
  assert.deepEqual(wakeNotice(box, receipt), before);
  const own = await cli(rawWake(foreign.conversationId, child.taskKey, false));
  assert.equal(own.status, 0, JSON.stringify(own.error));
  assert.ok(own.out.events.some(event => event.type === 'final' && event.delivery === 'delivered'));
  assert.equal(verifyNotice(box, receipt).id, before.notice.id);

  const active = box.member('agy-held-final', { owner: owner.ownerId, lifetime: 'persistent' });
  box.member('agy-held-child', { parent: active });
  const held = wakeSubmission(box, active, { final: true });
  const heldBefore = wakeNotice(box, held);
  const paused = await cli(rawWake(conversationId, active.taskKey, false).filter(argument => argument !== '--raw'));
  assert.equal(paused.status, 0);
  assert.equal(paused.out.done, false);
  assert.equal(paused.out.results[0].state, 'delivery_pending');
  assert.deepEqual(wakeNotice(box, held), heldBefore);
  assert.deepEqual(await cli.trace(), ['flushed', 'flushed', 'flushed']);
  t.diagnostic('The wrong recipient and the owner with a live child left the final untouched. The verified actual recipient could collect its final.');
});

test('host CLI wake W04 rejects unknown selectors before writable legacy roster migration', async t => {
  const box = await fixture(t);
  const cli = await wakeCli(box);
  const { ownerId } = wakeOwner(box);
  const member = box.member('inline-history', { owner: ownerId, running: false, lifetime: 'persistent' });
  const receipt = wakeSubmission(box, member, { final: true, ready: true });
  const historic = { taskId: 'inline-old-round', state: 'completed', message: 'saved inline' };
  box.store.db.prepare("UPDATE agents SET body=json_set(body,'$.history',json(?)) WHERE id=?")
    .run(JSON.stringify([historic]), member.agentId);
  box.store.db.prepare('DELETE FROM schema_meta WHERE key=?').run('agent-history-table-v1');
  const snapshot = () => {
    const db = new DatabaseSync(box.store.location, { readOnly: true });
    try {
      const schema = db.prepare('SELECT type,name,sql FROM sqlite_schema ORDER BY type,name').all();
      return [schema, ...schema.filter(row => row.type === 'table').map(({ name }) => {
        assert.match(name, /^\w+$/);
        return db.prepare('SELECT * FROM "' + name + '"').all().map(row => JSON.stringify(row)).sort();
      })];
    } finally { db.close(); }
  };
  const unknown = 'owner-' + '0'.repeat(32);
  const before = snapshot();
  for (const [args, code] of [
    [rawWake('unknown-ordinary', member.taskKey), 'task-receipt-unavailable'],
    [rawWake('unknown-ordinary', member.taskKey, false), 'task-receipt-unavailable'],
    [rawWake(unknown, member.taskKey), 'permission-denied'],
    [['team', 'stop', member.name, '--owner', unknown], 'permission-denied'],
    [['board', 'read', '--conv', unknown], 'permission-denied'],
    [['board', 'post', 'no post', '--owner', unknown], 'permission-denied'],
  ]) {
    expectWakeError(await cli(args), code);
    assert.deepEqual(snapshot(), before);
  }
  assert.deepEqual(await cli.trace(), []);
  const accepted = await cli(rawWake(ownerId, member.taskKey));
  assert.equal(accepted.status, 0, JSON.stringify(accepted.error));
  verifyNotice(box, receipt);
  assert.deepEqual(box.store.historyFor(member.agentId), [historic]);
  assert.ok(box.store.db.prepare('SELECT value FROM schema_meta WHERE key=?').get('agent-history-table-v1'));
  const newConversation = 'ordinary-board-first-use';
  const posted = await cli(['board', 'post', 'first scoped post', '--conv', newConversation]);
  assert.equal(posted.status, 0, JSON.stringify(posted.error));
  assert.equal(posted.out.message.rootOwnerId, ownerIdForSource('antigravity', newConversation));
  assert.deepEqual(box.store.listBoardMessages(ownerId).messages, []);
  t.diagnostic('Six denied legacy requests preserved schema and every row, including inline history and schema_meta. A registered owner migrated history and read its receipt. A new ordinary board stayed in its own scope.');
});

test('host CLI wake W05 compact legacy waits show pending release and resume its final from the same cursor', async t => {
  for (const [source, nativeId] of [['claude-desktop', sessionId], ['codex-desktop', sessionId]]) {
    const box = await fixture(t);
    const cli = await wakeCli(box);
    const { ownerId } = wakeOwner(box, source, nativeId);
    const root = box.member('held-final', { owner: ownerId, running: false });
    const child = box.member('held-child', { parent: root });
    const receipt = wakeSubmission(box, root, { final: true });
    const before = wakeNotice(box, receipt);
    const args = rawWake(source === 'codex-desktop' ? nativeId : ownerId, root.taskKey, false);
    const compactArgs = args.filter(arg => arg !== '--raw');
    const pending = await cli(args);
    assert.equal(pending.status, 0);
    assert.ok(pending.out.events.some(event => event.type === 'final' && event.advance === false && event.pendingRelease));
    for (const barrier of ['any', 'all']) {
      const shown = await cli([...compactArgs, '--barrier', barrier]);
      assert.equal(shown.status, 0);
      assert.equal(shown.out.done, false);
      assert.equal(shown.out.timedOut, barrier === 'all');
      assert.deepEqual(shown.out.results, [{ name: root.name, taskKey: root.taskKey, state: 'delivery_pending' }]);
      assert.deepEqual(wakeNotice(box, receipt), before);
    }
    const finished = box.store.get(child.agentId);
    finished.state = finished.task.state = 'completed';
    assert.equal(box.store.save(finished), true);
    const released = await cli([...compactArgs, '--after', pending.out.nextCursor]);
    assert.equal(released.status, 0, JSON.stringify(released.error));
    assert.equal(released.out.done, true);
    assert.ok(released.out.results.some(event => event.type === 'final' && event.final && event.message === receipt.body));
    verifyNotice(box, receipt);
    assert.deepEqual(new Set(await cli.trace()), new Set(['flushed']));
  }
  t.diagnostic('Claude and Codex compact legacy polls remained unfinished for any/all while the child ran, then the original raw cursor returned the released final.');
});

test('8c77 CLI wait shows a lead with running helpers or a blocking wait as waiting, never stalled', async t => {
  const box = await fixture(t);
  const cli = await wakeCli(box);
  const { ownerId } = wakeOwner(box);
  const silence = step => ({ running: true, stalled: true, activity: '⚠ 已静默 400s · ' + step, lastStep: step,
    tree: { settled: false, running: true, nodes: [{ sessionId: 'sid-stall-lead', parentSessionId: null,
      name: 'stall-lead', status: 'running', activity: '⚠ 已静默 400s · ' + step, stalled: true }] } });
  const lead = box.member('stall-lead', { owner: ownerId });
  const observe = observation => {
    const current = box.store.get(lead.agentId);
    current.observation = observation;
    assert.equal(box.store.save(current), true);
  };
  const args = ['wait', '--conv', ownerId, '--task-keys', lead.taskKey, '--timeout', '0'];
  const compact = async () => {
    const shown = await cli(args);
    assert.equal(shown.status, 0, JSON.stringify(shown.error));
    return shown.out.results.find(row => row.name === 'stall-lead');
  };
  const raw = async () => {
    const shown = await cli([...args, '--raw']);
    assert.equal(shown.status, 0, JSON.stringify(shown.error));
    return shown.out.items.find(row => row.name === 'stall-lead');
  };

  // Control: ordinary silence with no helper is still reported.
  observe(silence('shell: node --test'));
  assert.equal((await compact()).stalled, true);

  const helper = box.member('stall-helper', { parent: lead });
  for (const shown of [await compact(), await raw()]) {
    assert.equal(shown.state, 'running');
    assert.equal(shown.stalled, undefined);
    assert.equal(shown.activity, '等待下属收工');
  }
  const tree = (await raw()).tree.nodes[0];
  assert.equal(tree.stalled, undefined);
  assert.equal(tree.activity, '等待下属收工');

  const finished = box.store.get(helper.agentId);
  finished.state = finished.task.state = 'completed';
  assert.equal(box.store.save(finished), true);
  observe({ ...silence('shell: fac-wait --task-keys "k1" --follow-chain'), waitingInFlight: true });
  const blocked = await compact();
  assert.equal(blocked.stalled, undefined);
  assert.equal(blocked.activity, '等待下属收工');
  assert.doesNotMatch(JSON.stringify(await raw()), /"stalled":true/);

  observe({ ...silence('shell: fac-wait --task-keys "k1" --follow-chain'), waitingInFlight: false });
  assert.equal((await compact()).stalled, true);
});
