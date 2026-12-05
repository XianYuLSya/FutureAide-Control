import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { writeSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { AGY_TURN_FILES } from '../src/agy-cli-runner.mjs';
import { runAgyTurn } from '../src/agy-cli-worker.mjs';
import { CLAUDE_TURN_FILES } from '../src/claude-cli-runner.mjs';
import { runClaudeTurn } from '../src/claude-cli-worker.mjs';
import { CODEX_TURN_FILES } from '../src/codex-cli-runner.mjs';
import { runCodexTurn } from '../src/codex-cli-worker.mjs';
import { activeManagedRequestId, isCancelledRound, RosterStore } from '../src/roster-store.mjs';
import { openTurnFinalReceipt } from '../src/turn-final-receipt.mjs';

const conversationId = 'fixture-conversation';
const requestId = 'fixture-request';
const workerSession = 'fixture-session';
const agy = {
  files: AGY_TURN_FILES,
  run: runAgyTurn,
  init: [{ event: 'init', conversation_id: conversationId }],
};

function line(event) {
  return JSON.stringify(event) + '\n';
}

async function runTimeline(t, host, schedule, prepareTurn) {
  const { files, run, init } = host;
  const directory = await mkdtemp(path.join(tmpdir(), 'native-activity-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(path.join(directory, files.prompt), 'Offline fixture');
  await writeFile(path.join(directory, files.turn), JSON.stringify({
    requestId, sessionId: workerSession, workspace: directory, command: 'fixture',
    args: ['fixture'], prompt: 'Offline fixture', timeoutMs: 60_000,
    routeConfig: { cliRoutes: { 'agy-cli': 'direct', 'codex-cli': 'direct', 'claude-cli': 'direct' } },
    ...prepareTurn?.(directory),
  }));
  const epoch = Date.now();
  let now = 0;
  t.mock.method(Date, 'now', () => epoch + now);
  t.mock.method(performance, 'now', () => now);
  let stdout;
  let next = 0;
  let killedAt;
  let reapedAt;
  const child = Object.assign(new EventEmitter(), { pid: 123_456, exitCode: null, signalCode: null,
    kill() { killedAt = now; child.exitCode = 1; child.emit('exit', 1); },
  });
  const emitDue = () => {
    while (schedule[next]?.at <= now) {
      const { bytes = '', action } = schedule[next++];
      action?.();
      if (bytes) writeSync(stdout, bytes);
    }
  };
  const outcome = await run({
    directory, pollMs: 30_000, heartbeatMs: 1000, env: {},
    spawn(_command, _args, options) {
      stdout = options.stdio[1];
      writeSync(stdout, init.map(line).join(''));
      emitDue();
      return child;
    },
    sleep: async ms => {
      now = Math.min(now + ms, schedule[next]?.at ?? Infinity);
      assert.ok(now < 250_000, 'fixture exceeded its clock bound');
      emitDue();
    },
    killTree: async () => ({ ok: true }),
    killCage: async () => { reapedAt ??= now; return { ok: true }; },
  });
  const state = JSON.parse(await readFile(path.join(directory, files.state), 'utf8'));
  return { outcome, killedAt, reapedAt, state };
}

const agentId = 'fixture-agent';
const taskId = 'fixture-task';
const ownerId = 'fixture-owner';
function receiptInbox(directory, target) {
  const store = new RosterStore(path.join(directory, 'roster.sqlite'));
  const record = { agentId, ownerId, sessionId: workerSession, workspace: directory, target,
    state: 'running', name: 'fixture', task: { taskId, state: 'running', dispatches: [{ requestId }] } };
  store.insert(record);
  const turn = { agentId, taskId, requestId, sessionId: workerSession, callerEnv: {
    FUTUREAIDE_MANAGED_CLI: '1', FUTUREAIDE_ROSTER_PATH: store.location, FUTUREAIDE_CALLER_OWNER_ID: ownerId,
    FUTUREAIDE_PARENT_AGENT_ID: agentId, FUTUREAIDE_PARENT_TASK_ID: taskId,
    FUTUREAIDE_PARENT_REQUEST_ID: requestId, FUTUREAIDE_SESSION_ID: workerSession,
  } };
  let nextId = 0;
  return {
    store, turn, record,
    enqueue: fields => store.enqueueSubmission({ id: `fixture-submission-${++nextId}`,
      ownerId, agentId, taskId, message: 'Offline fixture', kind: 'report', final: true, ...fields }),
    publish: () => store.submitParentMessage(agentId, { kind: 'report', final: true, message: 'Offline fixture' },
      { requestId, taskId, target }),
    update: fields => store.db.prepare('UPDATE agents SET body=? WHERE id=?')
      .run(JSON.stringify({ ...record, ...fields }), agentId),
    lock() {
      assert.equal(store.db.prepare('PRAGMA journal_mode=DELETE').get().journal_mode, 'delete');
      store.db.exec('BEGIN EXCLUSIVE');
      const reader = new DatabaseSync(store.location, { readOnly: true });
      try {
        assert.throws(() => reader.prepare('SELECT body FROM agents').get(), { errcode: 5 });
      } finally { reader.close(); }
    },
    unlock: () => store.db.exec('ROLLBACK'),
    open: options => openTurnFinalReceipt(turn, target, { activeManagedRequestId, isCancelledRound, ...options }),
  };
}

async function directInbox(t) {
  const directory = await mkdtemp(path.join(tmpdir(), 'final-receipt-'));
  const inbox = receiptInbox(directory, 'codex-cli');
  t.after(async () => {
    inbox.store.close();
    await rm(directory, { recursive: true, force: true });
  });
  return inbox;
}

function flatStep(step_index, state, fields) {
  return { event: 'step_update', step_index, state, tool_name: 'fixture-tool', ...fields };
}

test('H2-01 Agy pairs flat ACTIVE and DONE/ERROR in its bound conversation', async t => {
  const { outcome, killedAt, reapedAt } = await runTimeline(t, agy, [
    { at: 59_999, bytes: line(flatStep(0, 'ACTIVE')) + line(flatStep(1, undefined, { status: 'ACTIVE' })) },
    { at: 90_000, bytes: line(flatStep('0', 'DONE')) },
    { at: 110_000, bytes: line(flatStep(1, 'ERROR', { conversation_id: 'different-conversation' })) },
    { at: 160_000, bytes: line(flatStep('1', 'ERROR', { tool_name: undefined })) },
    { at: 219_999, bytes: line(flatStep(1, 'ACTIVE')) },
    { at: 230_000, bytes: line(hosts.agy.result) },
  ]);
  assert.deepEqual([outcome.state, killedAt, reapedAt], ['ended', undefined, 235_000]);
});

test('H2-01 Agy ignores foreign and anonymous flat tool starts', async t => {
  const { outcome, killedAt, reapedAt } = await runTimeline(t, agy, [
    { at: 59_999, bytes: line(flatStep(2, 'ACTIVE', { conversation_id: 'different-conversation' }))
      + line(flatStep(undefined, 'ACTIVE')) + line(flatStep(3, 'ACTIVE', { step_type: 'system_message' })) },
    { at: 70_000, bytes: line(hosts.agy.result) },
  ]);
  assert.deepEqual([outcome.state, killedAt, reapedAt], ['ended', undefined, 75_000]);
});

const threadId = 'fixture-thread';
const nativeTurnId = 'fixture-native-turn';
const sessionId = 'fixture-native-session';
const toolId = 'fixture-tool-use';
const codexTool = { type: 'command_execution', id: toolId, command: 'fixture' };
const claudeMessage = (type, part) => ({ type, session_id: sessionId, message: { content: [part] } });
const usage = { input_tokens: 37, output_tokens: 11 };
const hosts = {
  agy: {
    ...agy,
    start: flatStep(2, 'ACTIVE'),
    done: flatStep(2, 'DONE'),
    foreign: { conversation_id: 'different-conversation' },
    unkeyed: flatStep(undefined, 'ACTIVE'),
    result: { event: 'result', status: 'SUCCESS', response: 'finished', conversation_id: conversationId, usage },
    ledger: state => state.toolCalls.map(call => call.state),
    expected: ['ACTIVE', 'DONE'],
  },
  codex: {
    files: CODEX_TURN_FILES, run: runCodexTurn,
    init: [{ type: 'thread.started', thread_id: threadId }, { type: 'turn.started', turn_id: nativeTurnId }],
    start: { type: 'item.started', turn_id: nativeTurnId, item: codexTool },
    done: { type: 'item.completed', turn_id: nativeTurnId, item: codexTool },
    foreign: { turn_id: 'different-native-turn' },
    unkeyed: { type: 'item.started', item: { ...codexTool, id: undefined } },
    result: { type: 'turn.completed', usage },
    ledger: state => [...state.toolCalls.map(call => call.state), ...state.messages.map(message => message.role)],
    expected: ['completed', 'user', 'tool'],
  },
  claude: {
    files: CLAUDE_TURN_FILES, run: runClaudeTurn,
    init: [{ type: 'system', subtype: 'init', session_id: sessionId, permissionMode: 'auto' }],
    start: claudeMessage('assistant', { type: 'tool_use', id: toolId, name: 'Fixture' }),
    done: claudeMessage('user', { type: 'tool_result', tool_use_id: toolId, content: 'finished' }),
    foreign: { session_id: 'different-session' },
    unkeyed: claudeMessage('assistant', { type: 'tool_use', name: 'Fixture' }),
    result: { type: 'result', subtype: 'success', is_error: false, result: 'finished', session_id: sessionId, usage },
    ledger: state => state.messages.flatMap(message => [
      ...(message.tools?.map(tool => tool.id) ?? []), ...(message.toolUseId ? [message.toolUseId] : []),
    ]),
    expected: [toolId, toolId],
  },
};

for (const [name, host] of Object.entries(hosts)) {
  for (const [tail, checkpoints] of [
    ['previously buffered', [{ at: 59_000 }]],
    ['first read at the cutoff', [{ at: 59_700 }, { at: 59_970 }]],
  ]) {
    test(`H2-02 ${name} folds a complete tool start ${tail} without LF`, async t => {
      const { outcome, killedAt, reapedAt, state } = await runTimeline(t, host, [
        ...checkpoints, { at: 59_999, bytes: JSON.stringify(host.start) },
        { at: 90_000, bytes: '\n' + line(host.done) },
        { at: 149_999, bytes: JSON.stringify(host.result) },
      ]);
      assert.deepEqual([outcome.state, killedAt, reapedAt], ['ended', undefined, 154_999]);
      assert.deepEqual(host.ledger(state), host.expected);
      assert.equal(state.usage.outputTokens, 11);
    });
  }

  for (const [tail, bytes] of [
    ['partial JSON', JSON.stringify(host.start).slice(0, -1)],
    ['foreign start', JSON.stringify({ ...host.start, ...host.foreign })],
    ['unkeyed start', JSON.stringify(host.unkeyed)],
  ]) {
    test(`H2-02 ${name} waits for the native result following a ${tail}`, async t => {
      const { outcome, killedAt, reapedAt, state } = await runTimeline(t, host, [
        { at: 59_999, bytes }, { at: 70_000, bytes: '\n' + line(host.result) },
      ]);
      assert.deepEqual([outcome.state, killedAt, reapedAt], ['ended', undefined, 75_000]);
      assert.equal(state.usage.outputTokens, 11);
    });
  }

  test(`H2-03 ${name} re-reads a current committed final after the launch inbox is busy`, async t => {
    let inbox;
    try {
      const { outcome, killedAt, reapedAt, state } = await runTimeline(t, host, [
        { at: 50_000, action: () => inbox.unlock() },
        { at: 60_000, action: () => {
          assert.equal(inbox.publish().accepted, true);
          const stored = inbox.store.db.prepare('SELECT callbackRequest FROM submissions').get();
          assert.equal(stored.callbackRequest, requestId);
        } },
      ], directory => {
        inbox = receiptInbox(directory, `${name}-cli`);
        inbox.lock();
        return inbox.turn;
      });
      assert.deepEqual([outcome.state, killedAt, reapedAt], ['ended', undefined, name === 'agy' ? 60_350 : 65_000]);
      assert.equal(state.warnings.filter(warning => warning.code.endsWith('final-receipt-read-failed')).length, 1);
    } finally {
      inbox?.store.close();
    }
  });
}

test('H2-03 an old keyed final after launch cannot satisfy the current request', async t => {
  const inbox = await directInbox(t);
  using receipt = await inbox.open();
  receipt.beforeLaunch();
  assert.equal(inbox.enqueue({ callbackRequest: 'prior-request' }), true);
  assert.equal(receipt.found(), false);
});

test('H2-03 the candidate final and active roster must match the worker', async t => {
  const inbox = await directInbox(t);
  using receipt = await inbox.open();
  receipt.beforeLaunch();
  for (const fields of [{ ownerId: 'another-owner' }, { agentId: 'another-agent' }, { taskId: 'another-task' }, { final: false }]) {
    assert.equal(inbox.enqueue({ callbackRequest: requestId, ...fields }), true);
  }
  assert.equal(receipt.found(), false);
  assert.equal(inbox.enqueue({ callbackRequest: requestId }), true);
  assert.equal(receipt.found(), true);
  inbox.update({ task: { ...inbox.record.task, preemption: { requestId: 'next-request' } } });
  assert.equal(receipt.found(), false);
});

test('H2-03 a revoked round cannot use later keyed or native receipts', async t => {
  const inbox = await directInbox(t);
  using receipt = await inbox.open();
  receipt.beforeLaunch();
  assert.equal(inbox.publish().accepted, true);
  inbox.update({ task: { ...inbox.record.task, cancelRequested: true } });
  receipt.startTool(toolId, { final: true });
  receipt.finishTool(toolId, { accepted: true, kind: 'report', taskId, submissionId: 'fixture-native-receipt' });
  assert.equal(receipt.found(), false);
});

for (const [launch, expected] of [['empty', true], ['busy', false], ['existing final', false], ['old schema', true]]) {
  test(`H2-03 a legacy final with ${launch} at launch uses the startup proof`, async t => {
    const inbox = await directInbox(t);
    if (launch === 'busy') inbox.lock();
    if (launch === 'existing final') inbox.enqueue();
    if (launch === 'old schema') inbox.store.db.exec('ALTER TABLE submissions DROP COLUMN callbackRequest');
    using receipt = await inbox.open();
    receipt.beforeLaunch();
    if (launch === 'busy') inbox.unlock();
    if (launch === 'old schema') inbox.store.db.prepare(`INSERT INTO submissions(id,owner,agent,task,kind,message,final,created,state)
      VALUES ('fixture-legacy',?,?,?,'report','Offline fixture',1,'fixture-date','pending')`).run(ownerId, agentId, taskId);
    else if (launch !== 'existing final') inbox.enqueue();
    assert.equal(receipt.found(), expected);
  });
}

test('H2-03 a paired native final remains usable while SQLite is busy', async t => {
  const inbox = await directInbox(t);
  inbox.lock();
  using receipt = await inbox.open();
  receipt.beforeLaunch();
  receipt.startTool(toolId, { final: true });
  receipt.finishTool(toolId, { accepted: true, kind: 'report', taskId, submissionId: 'fixture-native-receipt' });
  assert.equal(receipt.found(), true);
  inbox.unlock();
});
