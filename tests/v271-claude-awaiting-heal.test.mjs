import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createClaudeCliBackend } from '../src/claude-cli-backend.mjs';
import { applyClaudeLine, CLAUDE_TURN_FILES, createClaudeTurnState, readClaudeTurn } from '../src/claude-cli-runner.mjs';
import { RosterStore } from '../src/roster-store.mjs';
import { createScopedAgents } from '../src/scoped-agents.mjs';

const requestId = 'request-fixture';
const taskId = 'task-fixture';
const sessionId = 'session-fixture';
const inputUuid = 'business-input-fixture';
const agentId = 'agent-fixture';
const ownerId = 'owner-fixture';
const workerPid = 2_147_483_646;
const cliPid = 2_147_483_645;

async function fixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'fa-claude-heal-'));
  const directory = path.join(root, 'scoped', ownerId, agentId, 'claude-cli', 'turns', requestId);
  await mkdir(directory, { recursive: true });
  const save = (name, value) => writeFile(path.join(directory, CLAUDE_TURN_FILES[name]), JSON.stringify(value));
  const running = {
    ...createClaudeTurnState({ requestId, sessionId, workspace: root }),
    pid: cliPid, phase: 'running', sessionStarted: true, businessSubmitted: true, inputUuid,
  };
  await save('turn', { requestId, sessionId, inputUuid, stagedControl: true, workerPid });
  await save('state', running);
  let cliAlive = false;
  let startCalls = 0;
  const read = () => readClaudeTurn(directory, { isAlive: pid => pid === workerPid || cliAlive && pid === cliPid });
  const store = new RosterStore(path.join(root, 'roster.sqlite'));
  store.insert({
    name: 'claude-fixture', agentId, ownerId, sessionId, workspace: root, target: 'claude-cli',
    state: 'awaiting_report', created: true,
    task: { taskId, requestId, state: 'awaiting_report', startedAt: running.startedAt,
      dispatches: [{ requestId, state: 'running', accepted: true }], reports: [], questions: [],
      treeProtocol: 1, reportProtocol: 1 },
  });
  store.saveBackendState(agentId, { active: requestId, requests: { [requestId]: { taskId, status: 'accepted' } } });
  const service = createScopedAgents({ stateDirectory: root, workspace: root, idleSessionCleanup: false,
    agentAutoCleanup: false }, {
    store, startSharedMonitor: async () => true,
    backendAdapters: { 'claude-cli': (record, deps) => createClaudeCliBackend(record, {
      ...deps, runner: { readClaudeTurn: read, async startClaudeTurn() { startCalls++; throw new Error('Unexpected replay'); } },
    }) },
  });
  t.after(async () => {
    await service.drainPolls();
    service.close();
    await rm(root, { recursive: true, force: true });
  });
  return { save, read, running, store, stdout: path.join(directory, CLAUDE_TURN_FILES.stdout),
    setCliAlive: () => { cliAlive = true; },
    poll: () => service.poll(agentId),
    startCalls: () => startCalls,
  };
}

function completed(running, resultSession = sessionId) {
  const state = structuredClone(running);
  applyClaudeLine(state, JSON.stringify({
    type: 'result', subtype: 'success', is_error: false, result: 'Finished processing', session_id: resultSession,
  }));
  return { ...state, state: 'ended', phase: 'exited', exitCode: 0 };
}

test('Claude reads the owned terminal snapshot after CLI exit and settles awaiting_report once', async t => {
  const box = await fixture(t);
  await box.save('terminal', completed(box.running));
  const native = await box.read();
  assert.equal(native.state, 'ended');
  assert.equal(native.businessAccepted, true);
  await box.poll();
  let current = box.store.get(agentId);
  assert.equal(current.state, 'failed', JSON.stringify(current.error));
  assert.equal(current.task.failure.code, 'headless-callback-missing');
  const failure = current.task.failure;
  await box.poll();
  current = box.store.get(agentId);
  assert.deepEqual(current.task.failure, failure);
  assert.equal(box.startCalls(), 0);
});

test('Claude binds new and legacy terminal results to the native session from initialization', async t => {
  const box = await fixture(t);
  const nativeSession = 'native-session-fixture';
  const state = completed({ ...box.running, cliSessionId: nativeSession }, nativeSession);
  await box.save('terminal', state);
  assert.equal((await box.read()).businessAccepted, true);

  const legacy = { ...state, version: 1 };
  delete legacy.businessResultSeen;
  await box.save('terminal', legacy);
  const result = { type: 'result', subtype: 'success', is_error: false, result: 'Finished processing' };
  const log = session => writeFile(box.stdout, JSON.stringify({ ...result, session_id: session }) + '\n');
  await log(nativeSession);
  assert.equal((await box.read()).state, 'ended');
  await log('other-session');
  assert.equal((await box.read()).error.code, 'claude-input-unconfirmed');
  await box.save('terminal', { ...legacy, businessResultSeen: true, businessAccepted: true });
  await log(box.running.sessionId);
  assert.equal((await box.read()).error.code, 'claude-input-unconfirmed');
  await log(nativeSession);
  assert.equal((await box.read()).businessAccepted, true);
});

test('Claude refuses to use a result from another session as business-input evidence', async t => {
  const box = await fixture(t);
  await box.save('terminal', completed(box.running, 'other-session'));
  const native = await box.read();
  assert.equal(native.state, 'failed');
  assert.equal(native.error.code, 'claude-input-unconfirmed');
  assert.equal(native.businessAccepted, false);
});

test('Claude ignores an unowned terminal snapshot and retains a live CLI turn', async t => {
  const box = await fixture(t);
  await box.save('terminal', { ...completed(box.running), sessionId: 'other-session' });
  assert.equal((await box.read()).state, 'running');
  await box.save('terminal', completed(box.running));
  box.setCliAlive();
  assert.equal((await box.read()).state, 'running');
});
