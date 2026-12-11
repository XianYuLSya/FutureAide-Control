import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { BACKEND_METHODS, isWaitInvocation } from '../src/agent-backend.mjs';
import { createAgyCliBackend } from '../src/agy-cli-backend.mjs';
import { applyAgyLine, createAgyTurnState } from '../src/agy-cli-runner.mjs';
import { TRUSTED_CALLER } from '../src/calling-context.mjs';
import { createClaudeCliBackend } from '../src/claude-cli-backend.mjs';
import { applyClaudeLine, createClaudeTurnState } from '../src/claude-cli-runner.mjs';
import { createCodexCliBackend } from '../src/codex-cli-backend.mjs';
import { applyCodexLine, createCodexTurnState } from '../src/codex-cli-runner.mjs';
import { registerScopedTools } from '../src/mcp-server.mjs';
import { RosterStore } from '../src/roster-store.mjs';
import { createScopedAgents } from '../src/scoped-agents.mjs';
import { publicResult, publicTree, waitItem } from '../src/scoped-projections.mjs';
import { createScopedWait } from '../src/scoped-wait.mjs';
import { compactCurrentList, compactCurrentWait } from '../src/tool-view.mjs';

const WAITING = '等待下属收工';
const WAIT_CMD = 'fac-wait --task-keys "k1" --follow-chain';
const WAIT_STEP = 'shell: ' + WAIT_CMD;
const BUSY_STEP = 'shell: node --test';
const baseMs = Date.parse('2026-11-28T04:00:00.000Z');

function backendFor(kind, record, readTurn, clock) {
  let saved = { seq: 0, active: 'req-1', requests: { 'req-1': { status: 'accepted', taskId: 'task-1', afterSeq: 0 } },
    answers: {}, answered: [] };
  const common = {
    load: () => record, now: () => clock.ms, requestDirectory: () => record.workspace,
    readNativeState: () => saved, writeNativeState: value => { saved = structuredClone(value); return true; },
    readParentSubmissions: async () => ({ questions: [], reports: [] }),
  };
  if (kind === 'codex-cli') return createCodexCliBackend(record, { ...common,
    codexCliReportConfig: () => ({ command: process.execPath, args: [] }),
    runner: { probeCodexCli: async () => ({ ok: true }), readCodexTurn: async () => readTurn() } });
  if (kind === 'claude-cli') return createClaudeCliBackend(record, { ...common,
    claudeReportConfig: () => ({ mcpServers: {} }),
    runner: { probeClaudeCli: async () => ({ auth: { loggedIn: true } }),
      readClaudeTurn: async () => ({ ...readTurn(), businessAccepted: true }) } });
  return createAgyCliBackend(record, { ...common, callerEnv: {},
    runner: { probeAgyCli: async () => ({ ok: true }), readAgyTurn: async () => readTurn() } });
}

test('S02 isWaitInvocation matches real MCP and shell waits while rejecting grep, rg and test arguments', () => {
  const slash = '/';
  assert.equal(isWaitInvocation({ command: 'fac wait --timeout 0' }), true);
  assert.equal(isWaitInvocation('mcp__futureaide__futureaide_wait'), true);
  const winShim = ['D:', 'tools', 'bin', 'futureaide-wait.cmd'].join('\\');
  const cliScript = ['D:', 'plugins', 'futureaide-control', 'src', 'cli.mjs'].join('\\');
  const posixBash = ['', 'bin', 'bash'].join(slash);
  const cmdSwitch = flag => slash + flag;

  assert.equal(isWaitInvocation({ tool: 'fac_wait' }), true);
  assert.equal(isWaitInvocation({ tool: 'mcp__futureaide__fac_wait' }), true);
  assert.equal(isWaitInvocation({ tool: 'mcp__futureaide-control_futureaide__fac_wait' }), true);
  assert.equal(isWaitInvocation({ tool: ['futureaide', 'fac_wait'].join(slash) }), true);
  assert.equal(isWaitInvocation('mcp: fac_wait'), true);
  assert.equal(isWaitInvocation({ tool: 'call_mcp_tool', arguments: { ToolName: 'fac_wait' } }), true);
  assert.equal(isWaitInvocation({
    tool_name: 'run_command',
    tool_info: { name: 'run_command', parameters: { CommandLine: WAIT_CMD } },
  }), true);

  assert.equal(isWaitInvocation({ command: WAIT_CMD }), true);
  assert.equal(isWaitInvocation({ command: `"${winShim}" --task-keys "k1"` }), true);
  assert.equal(isWaitInvocation({ command: `powershell.exe -NoProfile -Command "& '${winShim}' --names helper"` }), true);
  assert.equal(isWaitInvocation({ command: `pwsh -Command "Set-Location .; futureaide-wait --task-keys k1"` }), true);
  assert.equal(isWaitInvocation({ command: ['cmd.exe', cmdSwitch('d'), cmdSwitch('s'), cmdSwitch('c'), `"${WAIT_CMD}"`].join(' ') }), true);
  assert.equal(isWaitInvocation({ command: `${posixBash} -lc 'FUTUREAIDE_CONFIG=cfg.json futureaide-wait --names a'` }), true);
  assert.equal(isWaitInvocation({ command: `node --no-warnings "${cliScript}" wait --task-keys k1` }), true);
  assert.equal(isWaitInvocation({ command: 'cd repo && futureaide-wait' }), true);
  assert.equal(isWaitInvocation({ command: 'export FUTUREAIDE_CONFIG=cfg.json && pushd repo && futureaide-wait --names a' }), true);
  assert.equal(isWaitInvocation({ command: "$env:FUTUREAIDE_CONFIG = 'cfg.json'; Set-Location repo; futureaide-wait" }), true);
  assert.equal(isWaitInvocation({ command: `node "${cliScript}" -c 12345678a wait` }), true);

  assert.equal(isWaitInvocation({ command: 'futureaide-wait --task-keys k1 && node --test' }), false);
  assert.equal(isWaitInvocation({ command: 'futureaide-wait --names a; sleep 300' }), false);
  assert.equal(isWaitInvocation({ command: 'futureaide-wait || echo fallback' }), false);
  assert.equal(isWaitInvocation({ command: 'futureaide-wait | cat' }), false);
  assert.equal(isWaitInvocation({ command: 'futureaide-wait &' }), false);
  assert.equal(isWaitInvocation({ command: `node "${cliScript}" --author wait board post --message hi` }), false);
  assert.equal(isWaitInvocation({ tool: 'board_post', arguments: { command: 'futureaide-wait' } }), false);
  assert.equal(isWaitInvocation({
    tool_name: 'write_file',
    tool_info: { name: 'write_file', parameters: { CommandLine: 'futureaide-wait', command: 'futureaide-wait' } },
  }), false);
  assert.equal(isWaitInvocation({ name: 'mcp__futureaide__fac_board', input: { command: 'futureaide-wait' } }), false);
  assert.equal(isWaitInvocation({ command: 'grep futureaide-wait README.md' }), false);
  assert.equal(isWaitInvocation({ command: 'rg -n futureaide-wait src' }), false);
  assert.equal(isWaitInvocation({ command: 'node --test futureaide-wait' }), false);
  assert.equal(isWaitInvocation({ command: 'node --no-warnings --test tests' }), false);
  assert.equal(isWaitInvocation({ command: `node "${cliScript}" team run helper --message "futureaide-wait"` }), false);
  assert.equal(isWaitInvocation({ command: `${posixBash} -lc "grep futureaide-wait src"` }), false);
  assert.equal(isWaitInvocation({ command: 'powershell -Command "Select-String futureaide-wait README.md"' }), false);
  assert.equal(isWaitInvocation({ command: 'futureaide-wait --help' }), false);
  assert.equal(isWaitInvocation({ tool: 'fac_list' }), false);
  assert.equal(isWaitInvocation(undefined), false);
});

test('S03 all three CLI runners track in-flight waits and restore 180s stall detection once wait returns', async t => {
  const workspace = await mkdtemp(path.join(tmpdir(), 'fa-v270-stall-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));

  const cases = [
    {
      kind: 'codex-cli',
      createState: () => createCodexTurnState({ requestId: 'req-1', sessionId: 'sess-codex-cli', workspace, message: 'go' }),
      init: state => applyCodexLine(state, JSON.stringify({ type: 'thread.started', thread_id: 'th-1', model: 'gpt-test' })),
      startShellWait: state => applyCodexLine(state, JSON.stringify({
        type: 'item.started', item: { id: 'w-1', type: 'command_execution', command: WAIT_CMD, status: 'in_progress' },
      })),
      endShellWait: state => applyCodexLine(state, JSON.stringify({
        type: 'item.completed', item: { id: 'w-1', type: 'command_execution', command: WAIT_CMD, aggregated_output: '{"done":true}' },
      })),
      startMcpWait: state => applyCodexLine(state, JSON.stringify({
        type: 'item.started', item: { id: 'w-2', type: 'mcp_tool_call', server: 'futureaide', tool: 'fac_wait' },
      })),
      endMcpWait: state => applyCodexLine(state, JSON.stringify({
        type: 'item.completed', item: { id: 'w-2', type: 'mcp_tool_call', server: 'futureaide', tool: 'fac_wait', result: '{}' },
      })),
      startAnonymousWait: state => applyCodexLine(state, JSON.stringify({
        type: 'item.started', item: { type: 'command_execution', command: WAIT_CMD, status: 'in_progress' },
      })),
      endAnonymousOmitted: state => applyCodexLine(state, JSON.stringify({
        type: 'item.completed', item: { type: 'command_execution', aggregated_output: '{}' },
      })),
      startFalsePositive: (state, cmd, id) => applyCodexLine(state, JSON.stringify({
        type: 'item.started', item: { id, type: 'command_execution', command: cmd, status: 'in_progress' },
      })),
    },
    {
      kind: 'claude-cli',
      createState: () => createClaudeTurnState({ requestId: 'req-1', sessionId: 'sess-claude-cli', workspace, message: 'go' }),
      init: state => applyClaudeLine(state, JSON.stringify({
        type: 'system', subtype: 'init', session_id: 'sess-claude-cli', model: 'claude-test', permissionMode: 'auto',
      })),
      startShellWait: state => applyClaudeLine(state, JSON.stringify({
        type: 'assistant', message: { role: 'assistant', content: [
          { type: 'tool_use', id: 'tu-1', name: 'Bash', input: { command: WAIT_CMD } },
        ] },
      })),
      endShellWait: state => applyClaudeLine(state, JSON.stringify({
        type: 'user', message: { role: 'user', content: [
          { type: 'tool_result', tool_use_id: 'tu-1', content: '{"done":true}' },
        ] },
      })),
      startMcpWait: state => applyClaudeLine(state, JSON.stringify({
        type: 'assistant', message: { role: 'assistant', content: [
          { type: 'tool_use', id: 'tu-2', name: 'mcp__futureaide__fac_wait', input: { timeout_seconds: 30 } },
        ] },
      })),
      endMcpWait: state => applyClaudeLine(state, JSON.stringify({
        type: 'user', message: { role: 'user', content: [
          { type: 'tool_result', tool_use_id: 'tu-2', content: '{}' },
        ] },
      })),
      startAnonymousWait: state => applyClaudeLine(state, JSON.stringify({
        type: 'assistant', message: { role: 'assistant', content: [
          { type: 'tool_use', name: 'Bash', input: { command: WAIT_CMD } },
        ] },
      })),
      endAnonymousOmitted: state => applyClaudeLine(state, JSON.stringify({
        type: 'user', message: { role: 'user', content: [
          { type: 'tool_result', content: '{}' },
        ] },
      })),
      startFalsePositive: (state, cmd, id) => applyClaudeLine(state, JSON.stringify({
        type: 'assistant', message: { role: 'assistant', content: [
          { type: 'tool_use', id, name: 'Bash', input: { command: cmd } },
        ] },
      })),
    },
    {
      kind: 'agy-cli',
      createState: () => createAgyTurnState({ requestId: 'req-1', sessionId: 'sess-agy-cli', workspace, message: 'go' }),
      init: state => applyAgyLine(state, JSON.stringify({ event: 'init', conversation_id: 'conv-1', init: { model: 'gemini-test' } })),
      startShellWait: state => applyAgyLine(state, JSON.stringify({
        type: 'step_update',
        step_index: 0,
        state: 'ACTIVE',
        tool_name: 'run_command',
        tool_info: { name: 'run_command', parameters: { CommandLine: WAIT_CMD } },
      })),
      endShellWait: state => applyAgyLine(state, JSON.stringify({
        type: 'step_update',
        step_index: 0,
        state: 'DONE',
      })),
      startMcpWait: state => applyAgyLine(state, JSON.stringify({
        type: 'step_update',
        step_index: 1,
        state: 'ACTIVE',
        tool_name: 'mcp__futureaide-control_futureaide__fac_wait',
        tool_info: { name: 'mcp__futureaide-control_futureaide__fac_wait', parameters: {} },
      })),
      endMcpWait: state => applyAgyLine(state, JSON.stringify({
        type: 'step_update',
        step_index: 1,
        state: 'ERROR',
      })),
      startAnonymousWait: state => applyAgyLine(state, JSON.stringify({
        type: 'step_update',
        state: 'ACTIVE',
        tool_name: 'run_command',
        tool_info: { name: 'run_command', parameters: { CommandLine: WAIT_CMD } },
      })),
      endAnonymousOmitted: state => applyAgyLine(state, JSON.stringify({
        type: 'step_update',
        state: 'DONE',
      })),
      startFalsePositive: (state, cmd, id) => applyAgyLine(state, JSON.stringify({
        type: 'step_update',
        step_index: id,
        state: 'ACTIVE',
        tool_name: 'run_command',
        tool_info: { name: 'run_command', parameters: { CommandLine: cmd } },
      })),
    },
  ];

  for (const entry of cases) {
    await t.test(entry.kind, async () => {
      const state = entry.createState();
      entry.init(state);
      assert.equal(state.waitingInFlight, false);

      const record = { agentId: 'agent-' + entry.kind, ownerId: 'owner-1', name: 'lead',
        sessionId: 'sess-' + entry.kind, workspace, target: entry.kind, created: true, task: { taskId: 'task-1' } };
      const clock = { ms: baseMs };
      const readTurn = () => ({
        state: 'running',
        sessionStarted: true,
        model: state.model ?? 'fixture-model',
        waitingInFlight: state.waitingInFlight === true,
        lastStep: state.lastStep,
        lastEventAt: state.lastEventAt,
        startedAt: state.startedAt,
        messages: state.messages,
      });
      const backend = backendFor(entry.kind, record, readTurn, clock);

      // 1. Shell fac-wait in-flight: silent for 400s -> waiting, never stalled.
      entry.startShellWait(state);
      state.lastEventAt = new Date(baseMs).toISOString();
      clock.ms = baseMs + 400_000;
      assert.equal(state.waitingInFlight, true);
      const inFlightShell = await backend.observe();
      assert.equal(inFlightShell.running, true);
      assert.equal(inFlightShell.waitingInFlight, true);
      assert.equal(inFlightShell.stalled, false);
      assert.equal(inFlightShell.activity, WAITING);
      assert.equal(inFlightShell.tree.nodes[0].activity, WAITING);
      assert.equal(inFlightShell.tree.nodes[0].stalled, undefined);

      // 2. Shell futureaide-wait completed: lastStep still names fac-wait / run_command,
      //    but waitingInFlight is false, so a subsequent 200s hang MUST report stalled: true!
      entry.endShellWait(state);
      assert.equal(state.waitingInFlight, false);
      assert.match(String(state.lastStep), /fac-wait|run_command|command/i);
      const returnMs = baseMs + 410_000;
      state.lastEventAt = new Date(returnMs).toISOString();
      clock.ms = returnMs + 200_000;
      const stalledAfterReturn = await backend.observe();
      assert.equal(stalledAfterReturn.waitingInFlight, false);
      assert.equal(stalledAfterReturn.stalled, true);
      assert.match(stalledAfterReturn.activity, /^⚠ 已静默 200s · /);
      assert.equal(stalledAfterReturn.tree.nodes[0].stalled, true);

      // 3. MCP fac_wait in-flight -> waiting; after completion + 185s silence -> stalled: true!
      entry.startMcpWait(state);
      const mcpStartMs = returnMs + 210_000;
      state.lastEventAt = new Date(mcpStartMs).toISOString();
      clock.ms = mcpStartMs + 300_000;
      assert.equal(state.waitingInFlight, true);
      const inFlightMcp = await backend.observe();
      assert.equal(inFlightMcp.waitingInFlight, true);
      assert.equal(inFlightMcp.stalled, false);
      assert.equal(inFlightMcp.activity, WAITING);

      entry.endMcpWait(state);
      assert.equal(state.waitingInFlight, false);
      const mcpEndMs = mcpStartMs + 310_000;
      state.lastEventAt = new Date(mcpEndMs).toISOString();
      clock.ms = mcpEndMs + 185_000;
      const stalledAfterMcp = await backend.observe();
      assert.equal(stalledAfterMcp.stalled, true);
      assert.match(stalledAfterMcp.activity, /^⚠ 已静默 185s · /);

      // 3b. Anonymous (no-ID) wait start followed by a terminal frame that omits both ID and tool/command
      //     must unconditionally clear __anonymous_wait__ and resume 180s stall reporting.
      entry.startAnonymousWait(state);
      assert.equal(state.waitingInFlight, true);
      entry.endAnonymousOmitted(state);
      assert.equal(state.waitingInFlight, false);
      const anonEndMs = mcpEndMs + 200_000;
      state.lastEventAt = new Date(anonEndMs).toISOString();
      clock.ms = anonEndMs + 185_000;
      assert.equal((await backend.observe()).stalled, true);

      // 4. False-positive guard: grep / node --test / chained post-wait commands past 180s MUST report stalled: true.
      const falsePositives = [
        'grep futureaide-wait README.md',
        'node --test futureaide-wait',
        'futureaide-wait --task-keys k1 && node --test',
        'futureaide-wait --names a; sleep 300',
      ];
      for (const [idx, cmd] of falsePositives.entries()) {
        entry.startFalsePositive(state, cmd, `fp-${idx}`);
        assert.equal(state.waitingInFlight, false, cmd);
        const fpStartMs = anonEndMs + 300_000 + idx * 300_000;
        state.lastEventAt = new Date(fpStartMs).toISOString();
        clock.ms = fpStartMs + 190_000;
        const fpObserved = await backend.observe();
        assert.equal(fpObserved.waitingInFlight, false, cmd);
        assert.equal(fpObserved.stalled, true, cmd);
        assert.match(fpObserved.activity, /^⚠ 已静默 190s · /, cmd);
      }
    });
  }
});

function runningRecord(observation, extra = {}) {
  const startedAt = new Date(baseMs).toISOString();
  return { ownerId: 'owner-1', agentId: 'agent-lead', sessionId: 'sess-lead', target: 'codex-cli', name: 'lead',
    lifetime: 'persistent', state: 'running', workspace: tmpdir(),
    task: { taskId: 'task-1', requestId: 'req-1', state: 'running', message: 'coordinate helpers',
      startedAt, reports: [], answers: [],
      dispatches: [{ requestId: 'req-1', kind: 'task', accepted: true, startedAt, state: 'running' }] },
    observation, ...extra };
}

function stalledObservation(step, extra = {}) {
  const activity = '⚠ 已静默 400s · ' + step;
  return { running: true, stalled: true, waitingInFlight: false, activity, lastStep: step,
    tree: { settled: false, running: true, nodes: [
      { sessionId: 'sess-lead', parentSessionId: null, name: 'lead', status: 'running', activity, stalled: true },
    ] }, ...extra };
}

test('S04 publicTree, list, wait, changes and inspect unify waiting activity and never leak stalled', async t => {
  const stale = runningRecord(stalledObservation(BUSY_STEP));

  // Control: no helpers and waitingInFlight === false keeps stall at both levels, even if lastStep mentions futureaide-wait.
  for (const step of [BUSY_STEP, WAIT_STEP]) {
    const control = waitItem(runningRecord(stalledObservation(step)), 'k1');
    assert.equal(control.stalled, true);
    assert.equal(control.tree.nodes[0].stalled, true);
  }

  // Running helpers OR in-flight wait unify activity, lastStep, tree node activity, and clear stalled.
  const inFlightRecord = runningRecord(stalledObservation(WAIT_STEP, { waitingInFlight: true }));
  for (const item of [
    waitItem(stale, 'k1', undefined, { runningChildren: 2 }),
    publicResult(stale, { runningChildren: 1 }),
    waitItem(inFlightRecord, 'k1'),
    publicResult(inFlightRecord),
  ]) {
    assert.equal(item.stalled, undefined);
    assert.equal(item.activity, WAITING);
    assert.equal(item.lastStep, WAITING);
    assert.equal(item.tree.nodes[0].stalled, undefined);
    assert.equal(item.tree.nodes[0].activity, WAITING);
    assert.doesNotMatch(JSON.stringify(item), /已静默/);
  }

  // Multi-level nested publicTree: nested parent with running grandchild AND nested node with waitingInFlight: true.
  const nestedObs = stalledObservation(BUSY_STEP);
  nestedObs.tree.nodes.push(
    { sessionId: 'sess-mid', parentSessionId: 'sess-lead', name: 'mid', status: 'running',
      activity: '⚠ 已静默 350s · ' + BUSY_STEP, stalled: true },
    { sessionId: 'sess-leaf', parentSessionId: 'sess-mid', name: 'leaf', status: 'running',
      activity: '3s前 · ' + BUSY_STEP },
    { sessionId: 'sess-waiter', parentSessionId: 'sess-lead', name: 'waiter', status: 'running',
      waitingInFlight: true, activity: '⚠ 已静默 250s · ' + WAIT_STEP, stalled: true },
  );
  const tree = publicTree(runningRecord(nestedObs), nestedObs);
  const byName = Object.fromEntries(tree.nodes.map(node => [node.name, node]));
  assert.equal(byName.lead.activity, WAITING);
  assert.equal(byName.lead.stalled, undefined);
  assert.equal(byName.mid.activity, WAITING);
  assert.equal(byName.mid.stalled, undefined);
  assert.equal(byName.waiter.activity, WAITING);
  assert.equal(byName.waiter.stalled, undefined);
  assert.equal(byName.leaf.activity, '3s前 · ' + BUSY_STEP);
  assert.equal(byName.leaf.stalled, undefined);

  // Full MCP service integration: list, wait, changes, and inspect (default/summary/messages).
  const workspace = await mkdtemp(path.join(tmpdir(), 'fa-v270-stall-proj-'));
  const store = new RosterStore(path.join(workspace, 'roster.sqlite'));
  const protocols = { treeProtocol: 1, reportProtocol: 1, methods: BACKEND_METHODS };
  const liveObservations = new Map();
  const adapter = (record, { load }) => ({
    probe: async () => ({ ...protocols, identity: { application: 'codex-cli' } }),
    models: async () => ({ groups: [{ id: 'codex-cli', models: [{ id: 'gpt-test' }] }] }),
    model: async () => ({ provider: 'openai', model: 'gpt-test' }),
    create: async () => ({ sessionId: record.sessionId, modelRequestsStarted: 0 }),
    beginTask: async () => ({ ...protocols, throughSeq: 0 }),
    cursor: async () => ({ throughSeq: 0 }),
    observe: async () => {
      const current = load();
      const obs = liveObservations.get(current.agentId) ?? current.observation ?? {};
      return { sessionId: current.sessionId, taskId: current.task?.taskId, throughSeq: 0,
        questions: [], reports: [], changes: [], coverage: { source: 'codex-cli', complete: false }, ...obs };
    },
    history: async () => ({ messages: [{ role: 'assistant', text: 'working' }], hasMore: false }),
    receipt: async () => undefined,
    selectModel: async () => ({ accepted: true }),
    deliver: async input => ({ accepted: true, status: 'accepted', afterSeq: 0, turnId: input.requestId }),
    turn: async () => ({ state: 'running' }),
    answer: async () => ({ consumedQuestionIds: [] }),
    cancel: async () => ({ cancelRequested: true }),
    destroy: async () => ({ destroyed: true }),
  });

  const config = { stateDirectory: workspace, workspace, antigravityColdStartMonitor: false, idleSessionCleanup: false };
  const service = createScopedAgents(config, {
    store,
    backendAdapters: { 'codex-cli': adapter },
    backendAdapterLoader: async target => (target === 'codex-cli' ? adapter : undefined),
    startSharedMonitor: async () => true,
    checkWorkerCapacity: async () => {},
  });
  const server = new McpServer({ name: 'stall-projection-fixture', version: '1.0.0' });
  const trusted = { source: 'antigravity', conversationId: 'conv-stall-proj', workspace };
  const extra = { [TRUSTED_CALLER]: trusted };
  registerScopedTools(server, { service, extraFor: req => ({ ...req, ...extra }) });
  const client = new Client({ name: 'stall-projection-client', version: '1.0.0' });
  const [left, right] = InMemoryTransport.createLinkedPair();
  await server.connect(left);
  await client.connect(right);
  t.after(async () => {
    await client.close();
    await server.close();
    await service.drainPolls();
    service.close();
    await rm(workspace, { recursive: true, force: true });
  });

  const team = async (args = {}) => {
    const result = await client.callTool({ name: 'FAC_team', arguments: args });
    assert.notEqual(result.isError, true, result.content[0].text);
    return JSON.parse(result.content[0].text);
  };
  // Register owner context in store first so direct inserts share the exact ownerId.
  const { ownerId } = await service.list(extra);

  const lead = runningRecord(stalledObservation(BUSY_STEP), { ownerId, workspace });
  liveObservations.set(lead.agentId, lead.observation);
  store.insert(lead);
  const key = store.saveTaskKey(ownerId, lead.agentId, lead.task.requestId, lead.task.taskId);

  // Control: alone without helpers or in-flight wait -> stalled in list, wait, and service.inspect.
  assert.equal((await team()).items[0].stalled, true);
  assert.equal((await service.inspect({ name: 'lead', view: 'summary' }, { ...extra, contract: '2.6' })).stalled, true);

  // Case A: runningChildren > 0 (helper active) across list, wait, changes, and inspect (summary & messages).
  const helper = runningRecord({ running: true, stalled: false, activity: '2s前 · ' + BUSY_STEP,
    tree: { settled: false, running: true, nodes: [
      { sessionId: 'sess-helper', parentSessionId: null, name: 'helper', status: 'running', activity: '2s前 · ' + BUSY_STEP },
    ] } }, {
    ownerId, agentId: 'agent-helper', sessionId: 'sess-helper', name: 'helper', parentAgentId: lead.agentId, workspace,
  });
  helper.task = { ...helper.task, taskId: 'task-helper', requestId: 'req-helper',
    dispatches: [{ ...helper.task.dispatches[0], requestId: 'req-helper' }] };
  liveObservations.set(helper.agentId, helper.observation);
  store.insert(helper);

  const mcpList = await team();
  assert.equal(mcpList.items.find(i => i.name === 'lead').stalled, false);
  assert.equal(mcpList.items.find(i => i.name === 'lead').activity.step, WAITING);

  for (const scope of ['team', 'all', 'agent']) {
    const args = scope === 'agent' ? { scope, name: 'lead' } : { scope };
    const rawList = await service.list(extra, { ...args, surface: 'v2.5' });
    const listed = compactCurrentList(rawList, args);
    const row = scope === 'agent' ? listed.agent : scope === 'all' ? listed.teams[0].items.find(i => i.name === 'lead')
      : listed.items.find(i => i.name === 'lead');
    assert.equal(row.stalled, false, `list ${scope}`);
    assert.equal(row.activity.step, WAITING, `list ${scope}`);
  }

  const waitedWithChild = compactCurrentWait(await service.wait(
    { taskKeys: [key], timeoutSeconds: 0, surface: 'v2.5' },
    { ...extra, contract: '2.6' },
  ));
  const waitLeadChild = waitedWithChild.items.find(i => i.name === 'lead');
  assert.equal(waitLeadChild.stalled, undefined);
  assert.equal(waitLeadChild.activity, WAITING);

  const inspectDefaultChild = await team({ action: 'inspect', name: 'lead' });
  assert.equal(inspectDefaultChild.activity, WAITING);
  assert.equal(inspectDefaultChild.stalled, undefined);
  assert.doesNotMatch(JSON.stringify(inspectDefaultChild), /"stalled":true|已静默/);

  const inspectMessagesChild = await team({ action: 'inspect', name: 'lead', view: 'messages' });
  assert.equal(inspectMessagesChild.activity, WAITING);
  assert.equal(inspectMessagesChild.stalled, undefined);
  assert.equal(inspectMessagesChild.tree.nodes[0].activity, WAITING);
  assert.equal(inspectMessagesChild.tree.nodes[0].stalled, undefined);

  const inspectChangesMcp = await team({ action: 'inspect', name: 'lead', view: 'changes' });
  assert.doesNotMatch(JSON.stringify(inspectChangesMcp), /"stalled":true|已静默/);

  const rawInspectChild = await service.inspect({ name: 'lead', view: 'summary' }, { ...extra, contract: '2.6' });
  assert.equal(rawInspectChild.activity, WAITING);
  assert.equal(rawInspectChild.stalled, undefined);

  const changesChild = await service.changes({ name: 'lead' }, { ...extra, contract: '2.6' });
  assert.equal(changesChild.tree.nodes[0].activity, WAITING);
  assert.equal(changesChild.tree.nodes[0].stalled, undefined);

  // Case B: helper completes (runningChildren === 0), lead has waitingInFlight === true -> still waiting everywhere!
  const finishedHelper = store.get(helper.agentId);
  finishedHelper.state = finishedHelper.task.state = 'completed';
  finishedHelper.observation = { running: false, stalled: false, activity: 'idle',
    tree: { settled: true, running: false, nodes: [{ sessionId: 'sess-helper', parentSessionId: null, name: 'helper', status: 'idle', activity: 'idle' }] } };
  liveObservations.set(helper.agentId, finishedHelper.observation);
  store.save(finishedHelper);

  const inFlightObs = stalledObservation(WAIT_STEP, { waitingInFlight: true });
  const updatedLead = store.get(lead.agentId);
  updatedLead.observation = inFlightObs;
  liveObservations.set(lead.agentId, inFlightObs);
  store.save(updatedLead);

  const listInFlight = (await team()).items.find(i => i.name === 'lead');
  assert.equal(listInFlight.stalled, false);
  assert.equal(listInFlight.activity.step, WAITING);

  const scopedWait = createScopedWait({
    config: {}, store, runtime: { pollGeneration: 0 }, queryContext: async () => ({ ownerId, workspace }),
    context: async () => ({ ownerId, workspace }), resolveTeamRootOwnerId: () => ownerId,
    rootOwnerIdForRecord: () => ownerId, permittedRecords: () => store.list(ownerId),
    managedPath: member => member.name, canAccessMember: () => true, acknowledgePulledDeliveries: () => undefined,
  });
  const rawWaitInFlight = (await scopedWait.entryWait({ timeoutSeconds: 0, taskKeys: [key], raw: true }, { contract: '2.6' }))
    .items.find(item => item.name === 'lead');
  assert.equal(rawWaitInFlight.activity, WAITING);
  assert.equal(rawWaitInFlight.stalled, undefined);
  assert.equal(rawWaitInFlight.tree.nodes[0].activity, WAITING);
  assert.equal(rawWaitInFlight.tree.nodes[0].stalled, undefined);

  const inspectInFlight = await team({ action: 'inspect', name: 'lead', view: 'messages' });
  assert.equal(inspectInFlight.activity, WAITING);
  assert.equal(inspectInFlight.stalled, undefined);
  assert.equal(inspectInFlight.tree.nodes[0].activity, WAITING);
  assert.equal(inspectInFlight.tree.nodes[0].stalled, undefined);

  // Case C: wait returns (waitingInFlight === false) and model hangs -> stalled: true returns everywhere!
  const hungAfterWait = stalledObservation(WAIT_STEP, { waitingInFlight: false });
  const latestLead = store.get(lead.agentId);
  latestLead.observation = hungAfterWait;
  liveObservations.set(lead.agentId, hungAfterWait);
  store.save(latestLead);

  assert.equal((await team()).items.find(i => i.name === 'lead').stalled, true);
  assert.equal((await service.inspect({ name: 'lead', view: 'summary' }, { ...extra, contract: '2.6' })).stalled, true);
});
