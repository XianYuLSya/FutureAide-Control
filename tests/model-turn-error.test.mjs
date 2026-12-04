import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import { createClaudeCliBackend } from '../src/claude-cli-backend.mjs';
import { modelTurnError } from '../src/control-errors.mjs';

const reason = { kind: 'error', error: { code: 'SERVER', message: '503: ' + JSON.stringify({
  code: 'no_healthy_account', message: 'all accounts are temporarily unavailable',
  headers: { authorization: 'Bearer private-key' }, request: { prompt: 'private-prompt' },
}) } };
const expected = { source: 'model', code: 'no_healthy_account', httpStatus: 503,
  message: 'The model gateway has no healthy account available.' };

test('model failure summary retains stable cause while omitting remote payloads and unknown messages', () => {
  assert.deepEqual(modelTurnError(reason), expected);
  assert.doesNotMatch(JSON.stringify(modelTurnError(reason)), /private|headers|request|authorization/);
  assert.deepEqual(modelTurnError({ kind: 'error', error: { code: 'SERVER', message: 'HTTP 502: private upstream message' } }),
    { source: 'model', code: 'SERVER', httpStatus: 502, message: 'The model request failed. Check the provider status and retry.' });
  assert.equal(modelTurnError({ kind: 'error', error: { code: 'sk-private-key', message: 'private' } }).code, 'model-turn-failed');
  assert.equal(modelTurnError({ kind: 'completed' }), undefined);
  assert.equal(modelTurnError({ kind: 'cancelled' }), undefined);
});

test('wait exposes only the requested turn failure and a later successful turn has no old error', async () => {
  const workspace = process.cwd();
  const record = { sessionId: 'session', workspace, target: 'claude-cli', task: { taskId: 'fixture-task' } };
  const turns = new Map();
  let saved;
  let active;
  const backend = await createClaudeCliBackend(record, {
    load: () => record,
    requestDirectory: () => path.join(workspace, 'fixture-runtime'),
    readNativeState: () => saved,
    writeNativeState: value => { saved = structuredClone(value); return true; },
    withHostLock: action => action(),
    claudeReportConfig: () => ({ mcpServers: { fixture: { command: 'node', args: ['fixture.mjs'] } } }),
    runner: {
      probeClaudeCli: async () => ({ cli: 'offline-fixture' }),
      startClaudeTurn: async ({ directory }) => {
        active = directory;
        turns.set(directory, { state: 'running', businessAccepted: true, messages: [] });
        return { accepted: true };
      },
      readClaudeTurn: async directory => turns.get(directory),
    },
  });
  await backend.deliver({ requestId: 'failed-request', message: 'first' });
  turns.set(active, { state: 'failed', businessAccepted: true, error: reason.error, messages: [] });
  const failed = await backend.turn({ requestId: 'failed-request' });
  assert.equal(failed.state, 'ended');
  assert.equal(failed.correlation, 'request-id');
  assert.deepEqual(modelTurnError(failed.completionReason), expected);
  assert.doesNotMatch(JSON.stringify(modelTurnError(failed.completionReason)), /private|"headers"|"request"|"authorization"/);
  await backend.deliver({ requestId: 'successful-request', message: 'second' });
  turns.set(active, { state: 'completed', businessAccepted: true, messages: [] });
  const success = await backend.turn({ requestId: 'successful-request' });
  assert.equal(success.state, 'ended');
  assert.equal(success.correlation, 'request-id');
  assert.equal(modelTurnError(success.completionReason), undefined);
  assert.equal(success.failure, undefined);
  assert.deepEqual(await backend.turn({ requestId: 'failed-request' }), failed);
});
