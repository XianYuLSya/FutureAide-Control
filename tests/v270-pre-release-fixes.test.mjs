import assert from 'node:assert/strict';
import childProcess, { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { BACKEND_METHODS } from '../src/agent-backend.mjs';
import { TRUSTED_CALLER, ownerIdForSource } from '../src/calling-context.mjs';
import { RosterStore } from '../src/roster-store.mjs';
import { ensureSharedMonitor, monitorSpawn } from '../src/shared-monitor.mjs';
import { createCodexCliBackend } from '../src/codex-cli-backend.mjs';
import { cancelCodexTurn, readCodexTurn } from '../src/codex-cli-runner.mjs';
import { createClaudeCliBackend } from '../src/claude-cli-backend.mjs';
import { cancelClaudeTurn, readClaudeTurn } from '../src/claude-cli-runner.mjs';
import { createAgyCliBackend } from '../src/agy-cli-backend.mjs';
import { killProcessCage } from '../src/process-cage.mjs';
import { cancelAgyTurn, readAgyTurn } from '../src/agy-cli-runner.mjs';
import { managedReader, publicResult } from '../src/scoped-projections.mjs';
import { createScopedAgents } from '../src/scoped-agents.mjs';
import { createScopedReports } from '../src/scoped-reports.mjs';
import {
  CURRENT_CONTRACT, CURRENT_SURFACE, PUBLIC_TOOL_DEFINITIONS, answerSchema, forwardCall, inspectSchema, publicTool, teamSchema,
} from '../src/tool-contract.mjs';

const rawExec = promisify(execFile);
const exec = (file, args, options) => rawExec(file, args, { windowsHide: true, ...options });

async function tempDirectory(t, name) {
  const dir = await mkdtemp(path.join(tmpdir(), name));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

const hostEnv = () => Object.fromEntries(Object.entries(process.env).filter(([k]) =>
  !/^(FUTUREAIDE_|DSH_CONTROL_|CODEX_|ANTIGRAVITY_|CLAUDE_|AGY_|NODE_OPTIONS)/i.test(k)));

test('roster saves preserve concurrent reparenting and honor explicit parent edits and new turns', async t => {
  const dir = await tempDirectory(t, 'fa-roster-parent-');
  const dbPath = path.join(dir, 'roster.sqlite');
  const store = new RosterStore(dbPath);
  const peer = new RosterStore(dbPath);
  try {
    const oldParent = 'parent-old';
    const newParent = 'parent-new';
    const id = 'worker';
    const member = { agentId: id, ownerId: 'owner', name: id, state: 'running', parentAgentId: oldParent };
    for (const parentId of [oldParent, newParent]) {
      store.insert({ agentId: parentId, ownerId: member.ownerId, name: parentId, state: 'running' });
    }
    store.insert(member);
    const storedBody = () => JSON.parse(peer.db.prepare('SELECT body FROM agents WHERE id=?').get(id).body);
    assert.equal(member.parentBaseline, oldParent);
    assert.equal(storedBody().parentBaseline, oldParent);
    const duplicate = { ...member, parentBaseline: 'unsaved' };
    assert.throws(() => store.insert(duplicate, { intake: true }), { code: 'name-in-use' });
    assert.equal(duplicate.parentBaseline, 'unsaved');

    const stale = store.get(id);
    peer.reparentAgent(id, null);
    assert.equal(store.save(stale), true);
    assert.equal(Object.hasOwn(stale, 'parentAgentId'), false);
    assert.equal(Object.hasOwn(peer.get(id), 'parentAgentId'), false);

    const moved = peer.reparentAgent(id, newParent);
    assert.equal(store.save(stale), true);
    assert.equal(stale.parentAgentId, newParent);
    assert.equal(peer.get(id).parentAgentId, newParent);
    assert.equal(store.save(member), true);
    assert.equal(member.parentAgentId, newParent);

    const edited = store.get(id);
    delete edited.parentAgentId;
    assert.equal(store.save(edited), true);
    assert.equal(Object.hasOwn(peer.get(id), 'parentAgentId'), false);
    assert.equal(peer.save(moved), true);
    assert.equal(Object.hasOwn(moved, 'parentAgentId'), false);

    edited.parentAgentId = oldParent;
    assert.equal(store.save(edited), true);
    assert.equal(peer.get(id).parentAgentId, oldParent);
    assert.equal(store.save({ ...edited, parentAgentId: newParent }), true);
    assert.equal(peer.get(id).parentAgentId, newParent);

    const nextTurn = store.get(id);
    peer.reparentAgent(id, oldParent);
    nextTurn.task = { taskId: 'task-next', state: 'running' };
    assert.equal(store.save(nextTurn), true);
    const persisted = peer.get(id);
    assert.equal(persisted.task.taskId, 'task-next');
    assert.equal(persisted.parentAgentId, newParent);

    peer.db.prepare("UPDATE agents SET body=json_set(body,'$.parentAgentId',NULL,'$.parentBaseline',?) WHERE id=?")
      .run(newParent, id);
    assert.equal(storedBody().parentBaseline, newParent);
    const legacy = store.get(id);
    assert.equal(legacy.parentAgentId, null);
    assert.equal(legacy.parentBaseline, null);
    peer.db.prepare("UPDATE agents SET body=json_set(body,'$.parentBaseline',NULL) WHERE id=?").run(id);
    const normalizedBaseline = store.get(id);
    const changes = store.agentChanges();
    assert.equal(store.save(normalizedBaseline), true);
    assert.ok(store.agentChanges() > changes);
    assert.equal(Object.hasOwn(storedBody(), 'parentAgentId'), false);
    assert.equal(store.save(legacy), true);
    assert.equal(Object.hasOwn(legacy, 'parentAgentId'), false);
    assert.equal(Object.hasOwn(peer.get(id), 'parentAgentId'), false);
    assert.equal(storedBody().parentBaseline, null);

    store.reparentAgent(id, oldParent);
    const orphan = store.get(id);
    delete orphan.parentAgentId;
    assert.equal(store.save({ ...orphan }), true);
    assert.equal(Object.hasOwn(peer.get(id), 'parentAgentId'), false);
  } finally {
    peer.close();
    store.close();
  }
});

test('shallow roster saves preserve reparenting with and without expectedTurn', async t => {
  const dir = await tempDirectory(t, 'fa-roster-parent-copy-');
  const dbPath = path.join(dir, 'roster.sqlite');
  const store = new RosterStore(dbPath);
  const peer = new RosterStore(dbPath);
  try {
    const oldParent = 'parent-old';
    const newParent = 'parent-new';
    const id = 'worker';
    const ownerId = 'owner';
    for (const agentId of [oldParent, newParent]) {
      store.insert({ agentId, ownerId, name: agentId, state: 'running' });
    }
    store.insert({ agentId: id, ownerId, name: id, state: 'running', parentAgentId: oldParent });

    for (const parent of [null, newParent]) {
      for (const [label, reparentingStore, useExpectedTurn, readAfterReparent] of [
        ['peer reparent with expectedTurn', peer, true],
        ['peer reparent without expectedTurn', peer, false],
        ['peer reparent followed by a read without expectedTurn', peer, false, true],
        ['local reparent with an older expectedTurn snapshot', store, true],
      ]) {
        await t.test(`${label} to ${parent ?? 'root'}`, () => {
          store.reparentAgent(id, oldParent);
          const snapshot = store.get(id);
          const copies = [1, 2].map(step => ({ ...snapshot, observation: { step } }));
          reparentingStore.reparentAgent(id, parent);
          if (readAfterReparent) assert.equal(store.get(id).parentAgentId, parent ?? undefined);

          const options = useExpectedTurn ? { expectedTurn: snapshot } : undefined;
          for (const updated of copies) {
            assert.equal(store.save(updated, options), true);
            const persisted = peer.get(id);
            for (const record of [persisted, updated, ...(useExpectedTurn ? [snapshot] : [])]) {
              assert.equal(record.parentAgentId, parent ?? undefined);
              assert.equal(Object.hasOwn(record, 'parentAgentId'), parent !== null);
            }
            assert.deepEqual(persisted.observation, updated.observation);
          }
        });
      }
    }

    await t.test('an unchanged save refreshes an older expectedTurn snapshot', () => {
      store.reparentAgent(id, oldParent);
      const snapshot = store.get(id);
      peer.reparentAgent(id, null);
      const current = store.get(id);
      const changes = store.agentChanges();

      assert.equal(store.save(current, { expectedTurn: snapshot }), true);
      assert.equal(store.agentChanges(), changes);
      assert.equal(Object.hasOwn(snapshot, 'parentAgentId'), false);
      assert.equal(snapshot.updatedAt, current.updatedAt);
    });
  } finally {
    peer.close();
    store.close();
  }
});

test('roster saves track the parent baseline of each snapshot and copy', async t => {
  const dir = await tempDirectory(t, 'fa-roster-parent-baseline-');
  const dbPath = path.join(dir, 'roster.sqlite');
  const store = new RosterStore(dbPath);
  const peer = new RosterStore(dbPath);
  const id = 'worker';
  const ownerId = 'owner';
  try {
    for (const agentId of ['seed', 'parent-old', 'parent-new', 'parent-3', 'p_old', 'p_new', 'p_latest']) {
      store.insert({ agentId, ownerId, name: agentId, state: 'running' });
    }
    store.insert({ agentId: id, ownerId, name: id, state: 'running', parentAgentId: 'seed' });

    for (const parent of [null, 'parent-new']) {
      await t.test(`both copies of a saved snapshot preserve a peer move to ${parent ?? 'root'}`, () => {
        peer.reparentAgent(id, 'seed');
        const snap = store.get(id);
        snap.parentAgentId = 'parent-old';
        assert.equal(store.save(snap), true);
        const copy1 = { ...snap, observation: { step: 1 } };
        const copy2 = Object.assign({}, snap, { observation: { step: 2 } });

        peer.reparentAgent(id, parent);
        for (const copy of [copy1, copy2]) {
          assert.equal(store.save(copy, { expectedTurn: snap }), true);
          const saved = peer.get(id);
          for (const record of [saved, copy, snap]) {
            assert.equal(record.parentAgentId, parent ?? undefined);
            assert.equal(Object.hasOwn(record, 'parentAgentId'), parent !== null);
          }
          assert.deepEqual(saved.observation, copy.observation);
        }
      });
    }

    await t.test('an explicit parent edit leaves its expectedTurn snapshot consistent', () => {
      peer.reparentAgent(id, 'parent-old');
      const snap = store.get(id);
      assert.equal(store.save({ ...snap, parentAgentId: 'parent-new' }, { expectedTurn: snap }), true);
      assert.equal(peer.get(id).parentAgentId, 'parent-new');
      assert.equal(snap.parentAgentId, 'parent-old');

      snap.observation = 'later';
      assert.equal(store.save(snap), true);
      assert.equal(snap.parentAgentId, 'parent-new');
      assert.equal(peer.get(id).parentAgentId, 'parent-new');
      assert.equal(peer.get(id).observation, 'later');

      snap.parentAgentId = 'parent-3';
      assert.equal(store.save(snap), true);
      assert.equal(peer.get(id).parentAgentId, 'parent-3');
    });

    for (const previous of [null, 'p_old']) {
      await t.test(`a fresh copy can explicitly restore the earlier parent ${previous ?? 'root'}`, () => {
        peer.reparentAgent(id, previous);
        assert.equal(store.get(id).parentAgentId, previous ?? undefined);
        peer.reparentAgent(id, 'p_new');
        const fresh = store.get(id);
        assert.equal(fresh.parentAgentId, 'p_new');
        const edited = { ...fresh };
        if (previous === null) delete edited.parentAgentId;
        else edited.parentAgentId = previous;

        assert.equal(store.save(edited), true);
        const saved = peer.get(id);
        assert.equal(saved.parentAgentId, previous ?? undefined);
        assert.equal(Object.hasOwn(saved, 'parentAgentId'), previous !== null);
      });
    }

    await t.test('a stale copy preserves a newer edit after a fresh read on the same connection', () => {
      peer.reparentAgent(id, 'p_old');
      const stale = { ...store.get(id), observation: 'bg' };
      peer.reparentAgent(id, 'p_new');
      const fresh = store.get(id);
      assert.equal(fresh.parentAgentId, 'p_new');
      assert.equal(store.save({ ...fresh, parentAgentId: 'p_latest' }), true);

      assert.equal(store.save(stale), true);
      assert.equal(stale.parentAgentId, 'p_latest');
      const saved = peer.get(id);
      assert.equal(saved.parentAgentId, 'p_latest');
      assert.equal(saved.observation, 'bg');
    });

    for (const [label, cloneRecord] of [['structured clone', structuredClone], ['JSON round trip', record => JSON.parse(JSON.stringify(record))]]) {
      await t.test(`an older ${label} preserves a peer move after a fresh read`, () => {
        peer.reparentAgent(id, 'p_old');
        const snap = store.get(id);
        const clone = cloneRecord(snap);
        assert.equal(snap.parentBaseline, 'p_old');
        assert.equal(clone.parentBaseline, 'p_old');

        peer.reparentAgent(id, 'p_new');
        const fresh = store.get(id);
        assert.equal(store.save(clone, { expectedTurn: fresh }), true);
        assert.equal(peer.get(id).parentAgentId, 'p_new');
        assert.equal(clone.parentAgentId, 'p_new');
        assert.equal(clone.parentBaseline, 'p_new');

        const clear = structuredClone(fresh);
        fresh.parentAgentId = 'p_old';
        assert.equal(store.save(fresh), true);
        assert.equal(peer.get(id).parentAgentId, 'p_old');
        assert.equal(fresh.parentBaseline, 'p_old');
        clear.parentAgentId = null;
        assert.equal(store.save(clear, { expectedTurn: fresh }), true);
        assert.equal(Object.hasOwn(clear, 'parentAgentId'), false);
        assert.equal(clear.parentBaseline, null);
        const saved = JSON.parse(peer.db.prepare('SELECT body FROM agents WHERE id=?').get(id).body);
        assert.equal(Object.hasOwn(saved, 'parentAgentId'), false);
        assert.equal(saved.parentBaseline, null);
      });
    }

    await t.test('a peer can save an older copy using a refreshed snapshot from another connection', () => {
      store.reparentAgent(id, 'p_old');
      const snap = store.get(id);
      const clone = structuredClone(snap);
      peer.reparentAgent(id, 'p_new');
      assert.equal(store.save(snap), true);
      assert.equal(snap.parentBaseline, 'p_new');
      assert.equal(clone.parentBaseline, 'p_old');
      assert.equal(peer.save(clone, { expectedTurn: snap }), true);
      assert.equal(store.get(id).parentAgentId, 'p_new');
      assert.equal(clone.parentBaseline, 'p_new');
    });

    for (const [label, copyRecord, quiet] of [
      ['shallow quiet', record => ({ ...record }), true],
      ['deep write', structuredClone, false],
    ]) {
      await t.test(`${label} saves leave unrelated objects and pending parent edits intact`, () => {
        peer.reparentAgent(id, 'p_old');
        const snap = store.get(id);
        const copy = copyRecord(snap);
        snap.parentAgentId = 'parent-3';
        if (!quiet) peer.reparentAgent(id, 'p_new');
        const changes = store.agentChanges();
        assert.equal(store.save(copy, { expectedTurn: snap }), true);
        assert.equal(store.agentChanges() === changes, quiet);
        assert.equal(copy.parentAgentId, quiet ? 'p_old' : 'p_new');
        assert.equal(snap.parentAgentId, 'parent-3');
        assert.equal(snap.parentBaseline, 'p_old');
        assert.equal(store.save(snap), true);
        assert.equal(peer.get(id).parentAgentId, 'parent-3');

        const other = store.get('parent-old');
        const original = structuredClone(other);
        const current = store.get(id);
        if (!quiet) current.observation = 'write with a different agent as expectedTurn';
        assert.equal(store.save(current, { expectedTurn: other }), true);
        assert.deepEqual(other, original);
      });
    }
  } finally {
    peer.close();
    store.close();
  }
});

test('structured roster clones retain their parent baseline across snapshot saves', async t => {
  const dir = await tempDirectory(t, 'fa-roster-clone-parent-');
  const dbPath = path.join(dir, 'roster.sqlite');
  const store = new RosterStore(dbPath);
  const peer = new RosterStore(dbPath);
  const id = 'worker';
  const ownerId = 'owner';
  const oldParent = 'p_old';
  const newParent = 'p_new';
  const frozen = '2026-12-02T18:30:00.123Z';
  const earlier = '2001-02-03T04:05:06.789Z';
  t.mock.timers.enable({ apis: ['Date'], now: new Date(frozen) });
  try {
    for (const agentId of [oldParent, newParent]) {
      store.insert({ agentId, ownerId, name: agentId, state: 'running' });
    }
    store.insert({ agentId: id, ownerId, name: id, state: 'running', parentAgentId: oldParent });

    function assertParent(record, parent) {
      assert.equal(record.parentAgentId, parent ?? undefined);
      assert.equal(Object.hasOwn(record, 'parentAgentId'), parent !== null);
      assert.equal(record.parentBaseline, parent);
    }

    function saveObservation(record, observation, parent, expectedTurn) {
      record.observation = observation;
      assert.equal(store.save(record, expectedTurn ? { expectedTurn } : undefined), true);
      const saved = peer.get(id);
      assertParent(saved, parent);
      assertParent(record, parent);
      assert.equal(saved.observation, observation);
      assert.equal(saved.updatedAt, record.updatedAt);
      assert.match(saved.updatedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
      assert.equal(saved.updatedAt.length, 24);
    }

    for (const parent of [null, newParent]) {
      for (const useExpectedTurn of [true, false]) {
        const optionsLabel = useExpectedTurn ? 'with expectedTurn' : 'without expectedTurn';
        await t.test(`saving the snapshot first preserves the peer move to ${parent ?? 'root'} ${optionsLabel}`, () => {
          peer.reparentAgent(id, oldParent);
          const snap = store.get(id);
          const copy = structuredClone(snap);

          const moved = peer.reparentAgent(id, parent);
          assert.equal(copy.updatedAt, frozen);
          assert.equal(moved.updatedAt, frozen);
          saveObservation(snap, 'snapshot first', parent);
          assert.equal(snap.updatedAt, frozen);
          saveObservation(copy, 'older clone second', parent, useExpectedTurn ? snap : undefined);
        });

        for (const editedParent of parent === null ? [oldParent] : [oldParent, null]) {
          await t.test(`a clone refreshed to ${parent ?? 'root'} can set ${editedParent ?? 'root'} ${optionsLabel}`, () => {
            peer.reparentAgent(id, oldParent);
            const snap = store.get(id);
            peer.reparentAgent(id, parent);
            saveObservation(snap, 'snapshot refreshed', parent);
            const freshClone = structuredClone(snap);
            if (editedParent === null) delete freshClone.parentAgentId;
            else freshClone.parentAgentId = editedParent;

            saveObservation(freshClone, 'clone edited', editedParent, useExpectedTurn ? snap : undefined);
            assertParent(snap, parent);
          });
        }
      }

      await t.test(`saving both older clones first preserves the peer move to ${parent ?? 'root'}`, () => {
        peer.reparentAgent(id, oldParent);
        const snap = store.get(id);
        const copy1 = structuredClone(snap);
        const copy2 = structuredClone(snap);
        peer.reparentAgent(id, parent);

        saveObservation(copy1, 'first clone', parent, snap);
        assertParent(snap, parent);
        assert.equal(snap.updatedAt, copy1.updatedAt);
        saveObservation(copy2, 'second clone', parent, snap);
        assertParent(snap, parent);
        assert.equal(snap.updatedAt, copy2.updatedAt);
        saveObservation(snap, 'snapshot last', parent);
      });
    }

    await t.test('identical timestamps, a legacy fractional stamp and a clock rollback preserve the latest parent', () => {
      peer.reparentAgent(id, oldParent);
      const snap = store.get(id);
      const frozenCopy = structuredClone(snap);
      peer.db.prepare("UPDATE agents SET body=json_set(body,'$.updatedAt',?) WHERE id=?")
        .run('2026-12-02T18:30:00.123999Z', id);
      assert.equal(peer.reparentAgent(id, newParent).updatedAt, frozen);
      saveObservation(snap, 'same millisecond', newParent);
      assert.equal(snap.updatedAt, frozen);
      const beforeRollback = structuredClone(snap);

      t.mock.timers.setTime(Date.parse(earlier));
      assert.equal(peer.reparentAgent(id, null).updatedAt, earlier);
      saveObservation(frozenCopy, 'first older clone', null, snap);
      saveObservation(beforeRollback, 'second older clone', null);
      assert.equal(frozenCopy.updatedAt, earlier);
      assert.equal(beforeRollback.updatedAt, earlier);
      assert.equal(peer.reparentAgent(id, newParent).updatedAt, earlier);
      saveObservation(structuredClone(frozenCopy), 'clone made after the rollback', newParent);
      assert.equal(peer.get(id).updatedAt, earlier);
    });
  } finally {
    peer.close();
    store.close();
  }
});

test('roster parent baselines survive same-session dispatch changes and inline answer retries', async t => {
  const dir = await tempDirectory(t, 'fa-roster-parent-dispatch-');
  const dbPath = path.join(dir, 'roster.sqlite');
  const store = new RosterStore(dbPath);
  const peer = new RosterStore(dbPath);
  const ownerId = 'owner';
  const taskId = 'task';
  const sessionId = 'session';
  const oldParent = 'old';
  const newParent = 'new';
  const targetParent = 'target';
  try {
    for (const agentId of [oldParent, newParent, targetParent]) {
      store.insert({ agentId, ownerId, name: agentId, state: 'running' });
    }

    await t.test('a clone after d1 to d2 keeps the dispatch and the peer move', () => {
      const agentId = 'dispatch-worker';
      store.insert({ agentId, ownerId, name: agentId, state: 'running', sessionId, parentAgentId: oldParent,
        task: { taskId, state: 'running', dispatches: [{ requestId: 'd1' }] } });
      const snap = store.get(agentId);
      snap.task.dispatches.push({ requestId: 'd2', kind: 'supplement' });
      assert.equal(store.save(snap), true);
      const copy = structuredClone(snap);
      peer.reparentAgent(agentId, newParent);
      copy.observation = { activity: 'after d2' };
      assert.equal(store.save(copy), true);
      const saved = peer.get(agentId);
      assert.equal(saved.parentAgentId, newParent);
      assert.equal(saved.parentBaseline, newParent);
      assert.equal(copy.parentBaseline, newParent);
      assert.equal(saved.task.taskId, taskId);
      assert.equal(saved.sessionId, sessionId);
      assert.deepEqual(saved.task.dispatches.map(dispatch => dispatch.requestId), ['d1', 'd2']);
      assert.equal(Object.hasOwn(publicResult(saved, { fullResult: true }), 'parentBaseline'), false);
    });

    for (const editParent of [false, true]) {
      await t.test(`an inline answer retry ${editParent ? 'applies an explicit move' : 'preserves a peer move'}`, sub => {
        const agentId = editParent ? 'editing-worker' : 'stale-worker';
        const requestId = 'active-dispatch';
        const answerId = `answer-${agentId}`;
        const binding = { agentId, ownerId, taskId, requestId };
        store.insert({ agentId, ownerId, name: agentId, state: 'running', sessionId, parentAgentId: oldParent,
          task: { taskId, state: 'running', dispatches: [{ requestId, kind: 'task', accepted: true }], answers: [{
            answerId, questionIds: ['question'], message: 'Yes', continuation: 'Parent answer:\nYes',
          }] } });
        const copy = structuredClone(store.get(agentId));
        copy.observation = { activity: 'poll after wait' };
        if (editParent) copy.parentAgentId = targetParent;

        const prepare = store.db.prepare.bind(store.db);
        let attempts = 0;
        sub.mock.method(store.db, 'prepare', sql => {
          if (sql.startsWith('UPDATE agents SET body=') && sql.includes('RETURNING body, json_extract')) {
            assert.equal(copy.parentBaseline, oldParent);
            if (++attempts === 1) {
              // Commit between the poll's merge read and its first fenced UPDATE.
              peer.reparentAgent(agentId, newParent);
              peer.db.exec('BEGIN IMMEDIATE');
              try {
                assert.deepEqual(peer.parentAnswers(binding, { consume: true }), [{
                  answerId, questionIds: ['question'], message: 'Parent answer:\nYes',
                }]);
                peer.db.exec('COMMIT');
              } catch (error) {
                peer.db.exec('ROLLBACK');
                throw error;
              }
            }
          }
          return prepare(sql);
        });

        assert.equal(store.save(copy), true);
        assert.equal(attempts, 2);
        const saved = peer.get(agentId);
        const savedParent = editParent ? targetParent : newParent;
        assert.equal(saved.parentAgentId, savedParent);
        assert.equal(saved.parentBaseline, savedParent);
        assert.equal(copy.parentBaseline, savedParent);
        assert.equal(saved.task.answers[0].answerId, answerId);
        assert.equal(saved.task.answers[0].inlineWait, true);
        assert.equal(saved.task.answers[0].message, 'Yes');
        assert.deepEqual(saved.task.dispatches.map(dispatch => dispatch.requestId), [answerId, requestId]);
        assert.equal(saved.task.dispatches[0].inlineWait, true);
        assert.deepEqual(saved.observation, copy.observation);
      });
    }
  } finally {
    peer.close();
    store.close();
  }
});

async function deliveryRosterFixture(t, source) {
  const workspace = await realpath(await tempDirectory(t, 'fa-delivery-parent-'));
  const config = { workspace, stateDirectory: workspace };
  const dbPath = path.join(workspace, 'roster.sqlite');
  const store = new RosterStore(dbPath);
  const peer = new RosterStore(dbPath);
  const ownerId = 'owner';
  const threadId = 'codex-owner-thread';
  store.saveOwner({ ownerId, workspace, source, threadId });
  for (const agentId of ['parent-a', 'parent-b', 'parent-c']) {
    store.insert({ agentId, ownerId, name: agentId, state: 'running' });
  }
  const seed = (agentId, reports = []) => {
    store.insert({ agentId, ownerId, name: agentId, workspace, target: 'codex-cli',
      state: 'running', lifetime: 'persistent', parentAgentId: 'parent-a',
      task: { taskId: 'task-' + agentId, state: 'running', reports, answers: [] },
      observation: { running: true } });
    return store.get(agentId);
  };
  return { config, store, peer, threadId, seed };
}

test('report delivery refreshes the parent baseline for the original record and its copies', async t => {
  const { config, store, peer, seed } = await deliveryRosterFixture(t, 'antigravity');
  const reports = createScopedReports({ config, store, claudeInbox: {} });
  try {
    for (const parent of ['parent-c', null]) {
      const createdAt = new Date().toISOString();
      const record = seed(`worker-${parent ?? 'root'}`, [{ id: 'report', message: 'progress',
        createdAt, delivery: { state: 'pending', createdAt } }]);
      const { agentId } = record;
      assert.equal(record.parentAgentId, 'parent-a');
      assert.equal(record.parentBaseline, 'parent-a');
      peer.reparentAgent(agentId, 'parent-b');

      const report = record.task.reports[0];
      await reports.deliver(record, report.delivery, report.message, { reportSummary: report.message });
      assert.equal(peer.get(agentId).task.reports[0].delivery.state, 'pull_ready');
      assert.equal(record.parentAgentId, 'parent-b');
      assert.equal(record.parentBaseline, 'parent-b');
      const snapshots = { shallow: { ...record }, deep: structuredClone(record), original: record };
      peer.reparentAgent(agentId, parent);

      for (const [kind, snapshot] of Object.entries(snapshots)) {
        snapshot.observation = { activity: kind };
        assert.equal(store.save(snapshot), true);
        const saved = peer.get(agentId);
        assert.equal(saved.parentAgentId, parent ?? undefined, `${kind} save must preserve the peer move`);
        assert.equal(Object.hasOwn(saved, 'parentAgentId'), parent !== null);
        assert.equal(saved.parentBaseline, parent);
        assert.deepEqual(saved.observation, { activity: kind });
      }
    }
  } finally {
    peer.close();
    store.close();
  }
});

test('submission delivery conflict refreshes the poll record before the error save', async t => {
  const { config, store, peer, threadId, seed } = await deliveryRosterFixture(t, 'codex-desktop');
  const { agentId, ownerId, task: { taskId } } = seed('worker');
  const id = 'competing-report';
  assert.equal(store.enqueueSubmission({ id, ownerId, agentId, taskId, kind: 'report', message: 'progress' }), true);

  let peerWonDelivery = false;
  const touched = store.touched.bind(store);
  t.mock.method(store, 'touched', touchedAgentId => {
    // Commit the move after the failed delivery write ends its transaction and
    // before the conflict handler reloads the record. Its first refresh saw A.
    if (peerWonDelivery && touchedAgentId === agentId && !store.db.isTransaction) {
      peerWonDelivery = false;
      const root = peer.reparentAgent(agentId, null);
      delete root.observation;
      assert.equal(peer.save(root), true);
    }
    return touched(touchedAgentId);
  });
  let errorSave;
  let pollRecord;
  const save = store.save.bind(store);
  t.mock.method(store, 'save', (record, options) => {
    if (!errorSave && record.error?.code === 'submission-delivery-changed') {
      errorSave = { ...record };
      pollRecord = record;
    }
    return save(record, options);
  });

  const service = createScopedAgents(config, { store, callCodex: async (requestedThread, tool, args) => {
    assert.equal(requestedThread, threadId);
    if (tool === 'read_thread') return { thread: { id: threadId, cwd: config.workspace } };
    assert.equal(tool, 'send_message_to_thread');
    const [row] = peer.submissionsInOrder(agentId, taskId);
    assert.equal(row.delivery.state, 'sending');
    const latest = peer.get(agentId);
    assert.equal(latest.parentAgentId, 'parent-a');
    const delivery = { ...row.delivery, state: 'delivered', deliveredAt: new Date().toISOString() };
    latest.task.reports[0].delivery = delivery;
    assert.equal(peer.saveSubmissionDelivery(id, delivery, { expected: row.deliveryVersion, record: latest }), true);
    peerWonDelivery = true;
    return { item: { type: 'userMessage', id: 'local-receipt', text: args.prompt } };
  } });
  try {
    await service.poll(agentId);
    assert.ok(errorSave, 'the concurrent delivery must reach the poll error save');
    assert.equal(Object.hasOwn(errorSave, 'parentAgentId'), false);
    assert.equal(errorSave.parentBaseline, null);
    assert.equal(Object.hasOwn(errorSave, 'observation'), false);
    assert.equal(errorSave.task.reports[0].delivery.state, 'delivered');

    const root = store.get(agentId);
    assert.equal(Object.hasOwn(root, 'parentAgentId'), false, 'the poll error save must preserve the root');
    assert.equal(root.parentBaseline, null);
    assert.equal(root.error.code, 'submission-delivery-changed');
    const observation = { activity: 'observed after delivery conflict' };
    pollRecord.observation = observation;
    assert.equal(store.save(pollRecord), true);
    const saved = peer.get(agentId);
    assert.equal(Object.hasOwn(saved, 'parentAgentId'), false);
    assert.equal(saved.parentBaseline, null);
    assert.deepEqual(saved.observation, observation);
    assert.equal(peer.submissionsInOrder(agentId, taskId)[0].delivery.state, 'delivered');
  } finally {
    peer.close();
    service.close();
  }
});

async function monitorFixture(t, { beforeObserve, treeFor, cancelAdapter } = {}) {
  const workspace = await mkdtemp(path.join(tmpdir(), 'fa-v270-prerelease-'));
  const stateDirectory = path.join(workspace, 'state');
  await mkdir(stateDirectory, { recursive: true });
  const runningSet = new Set();
  const failures = new Map();
  const cancelResponses = new Map();
  const fixtureAdapter = (_record, { load }) => ({
    probe: async () => ({ identity: { application: load().target }, methods: BACKEND_METHODS, treeProtocol: 1, reportProtocol: 1 }),
    create: async () => ({ sessionId: load().sessionId, modelRequestsStarted: 0 }),
    beginTask: async () => ({ treeProtocol: 1, reportProtocol: 1, throughSeq: 0 }),
    cursor: async () => ({ throughSeq: 0 }),
    model: async () => ({ provider: 'openai', model: 'gpt-5.4' }),
    selectModel: async () => ({ provider: 'openai', model: 'gpt-5.4' }),
    models: async () => ({ groups: [{ id: 'openai', models: [{ id: 'gpt-5.4', reasoningEfforts: ['high'] }] }], default: { provider: 'openai', model: 'gpt-5.4' } }),
    history: async () => ({ messages: [], hasMore: false }),
    observe: async () => {
      const current = load();
      beforeObserve?.(current);
      const running = runningSet.has(current.agentId);
      const failInfo = !running ? failures.get(current.agentId) : undefined;
      return {
        sessionId: current.sessionId,
        taskId: current.task?.taskId,
        running,
        throughSeq: 0,
        ...(failInfo ? { turnFailure: failInfo } : {}),
        reports: [],
        questions: [],
        changes: [],
        tree: {
          running,
          settled: !running,
          ...(failInfo ? { rootSummary: { ready: true, state: 'failed', reply: failInfo.message } } : {}),
          nodes: [{ sessionId: current.sessionId, status: running ? 'running' : 'idle' }],
          ...treeFor?.(current),
        },
      };
    },
    deliver: async input => {
      const current = load();
      runningSet.add(current.agentId);
      return { accepted: true, status: 'accepted', delivery: 'new-turn', turnId: input.requestId, afterSeq: 0 };
    },
    receipt: async () => undefined,
    turn: async ({ requestId }) => {
      const current = load();
      if (runningSet.has(current.agentId)) return { state: 'running', correlation: 'request-id' };
      const failInfo = failures.get(current.agentId);
      return {
        state: 'ended',
        correlation: 'request-id',
        completionReason: failInfo ? { kind: 'error', error: failInfo } : { kind: 'cancelled' },
        ...(failInfo ? { failure: failInfo } : {}),
        requestId,
      };
    },
    answer: async () => ({ consumedQuestionIds: [] }),
    cancel: async () => {
      if (cancelResponses.has(load().agentId)) return cancelResponses.get(load().agentId);
      runningSet.delete(load().agentId);
      return { cancelRequested: true };
    },
    destroy: async () => ({ destroyed: true }),
  });
  const adapter = (record, deps) => record.task?.cancelRequested && cancelAdapter
    ? cancelAdapter(record, deps) : fixtureAdapter(record, deps);

  const store = new RosterStore(path.join(stateDirectory, 'roster.sqlite'));
  const service = createScopedAgents({
    workspace, stateDirectory, antigravityColdStartMonitor: false, idleSessionCleanup: false,
  }, {
    store,
    backendAdapters: { 'codex-desktop': adapter, 'codex-cli': adapter, 'claude-cli': adapter },
    backendAdapterLoader: async () => adapter,
    codexProbeRegistration: async () => ({ ready: true, registered: true, tools: ['ask_parent', 'report_parent'] }),
    startSharedMonitor: async () => true,
  });
  t.after(async () => { await service.drainPolls(); service.close(); await rm(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });
  const extra = { contract: CURRENT_CONTRACT, [TRUSTED_CALLER]: { source: 'antigravity', conversationId: 'conv-prerelease', workspace } };

  const run = async (name, target = 'codex-cli') => {
    const receipt = await service.run({ name, target, message: 'coordinate', lifetime: 'persistent' },
      extra, { surface: CURRENT_SURFACE });
    const record = store.named(store.list()[0].ownerId, name);
    await service.poll(record.agentId);
    return { record: store.get(record.agentId), taskKey: receipt.taskKey };
  };
  return { store, service, workspace, extra, run, runningSet, failures, cancelResponses };
}

function insertPullReadyChild(store, parent) {
  const childId = 'child-pull-ready';
  store.insert({
    agentId: childId,
    ownerId: parent.ownerId,
    name: 'child-helper',
    parentAgentId: parent.agentId,
    target: 'codex-cli',
    workspace: parent.workspace,
    created: true,
    lifetime: 'once',
    state: 'delivery_pending',
    sessionId: 'sess-child',
    observation: {
      sessionId: 'sess-child',
      taskId: 'task-child',
      capturedAt: new Date().toISOString(),
      running: false,
      questions: [],
      tree: { running: false, settled: true, nodes: [] },
    },
    task: {
      taskId: 'task-child',
      requestId: 'req-child',
      state: 'completed',
      startedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
      dispatches: [{ requestId: 'req-child', state: 'completed', accepted: true }],
      answers: [],
      reports: [{ id: 'submission:sub-child', final: true, message: 'done', delivery: { state: 'pull_ready' } }],
    },
  });
  store.enqueueSubmission({
    id: 'sub-child', ownerId: parent.ownerId, agentId: childId, taskId: 'task-child',
    kind: 'report', message: 'done', final: true, created: new Date().toISOString(),
  });
  store.db.prepare("UPDATE submissions SET state='consumed', delivery=? WHERE id=?")
    .run(JSON.stringify({ state: 'pull_ready' }), 'sub-child');
  return store.get(childId);
}

test('stopped terminal child with pull_ready report does not block parent settlement or stop convergence', async t => {
  const { store, service, extra, run, runningSet, failures } = await monitorFixture(t);
  const { record: parent } = await run('parent-node');
  insertPullReadyChild(store, parent);
  runningSet.delete(parent.agentId);
  const parentLatest = store.get(parent.agentId);
  const reqId = parentLatest.task.dispatches[0].requestId;
  failures.set(parent.agentId, { requestId: reqId, code: 'insufficient_quota', message: 'Quota exhausted.' });
  await service.poll(parent.agentId);
  assert.equal(store.get(parent.agentId).state, 'failed');
  assert.equal(store.get(parent.agentId).task.state, 'failed');
  assert.equal(store.get(parent.agentId).observation.tree.settled, true);
  assert.equal(store.get(parent.agentId).observation.tree.running, false);

  const { record: stoppable, taskKey } = await run('stoppable-cli', 'claude-cli');
  assert.equal(store.get(stoppable.agentId).state, 'running');

  const waitPromise = service.wait({ taskKeys: [taskKey], timeoutSeconds: 5 }, extra);
  const cancelRes = await service.cancel({ name: 'stoppable-cli' }, extra, { surface: CURRENT_SURFACE });
  assert.equal(cancelRes.state, 'cancelling');
  await service.poll(stoppable.agentId);
  const waited = await waitPromise;
  assert.equal(waited.timedOut, false);
  assert.equal(waited.events.some(evt => evt.type === 'cancelled'), true);
  assert.equal(store.get(stoppable.agentId).state, 'cancelled');
  assert.equal(store.get(stoppable.agentId).task.cancelTreeSettled, true);
});

test('parent final requires a current, stopped child observation before bypassing pull_ready', async t => {
  const { store, service, run, runningSet } = await monitorFixture(t);
  const { record: parent } = await run('parent-final');
  const child = insertPullReadyChild(store, parent);
  const stopped = child.observation;
  runningSet.delete(parent.agentId);
  store.enqueueSubmission({ id: 'parent-final', ownerId: parent.ownerId, agentId: parent.agentId,
    taskId: parent.task.taskId, kind: 'report', message: 'parent done', final: true, created: new Date().toISOString() });
  for (const observation of [undefined, { ...stopped, taskId: 'old-round' },
    { ...stopped, stale: true, tree: { ...stopped.tree, settled: false } },
    { ...stopped, running: true }, { ...stopped, tree: { ...stopped.tree, running: true } },
    { ...stopped, tree: { ...stopped.tree, nodes: [{ sessionId: child.sessionId, status: 'running' }] } }]) {
    store.save({ ...store.get(child.agentId), observation });
    await service.poll(parent.agentId);
    const current = store.get(parent.agentId);
    assert.equal(current.observation.tree.running, true);
    assert.equal(current.observation.tree.settled, false);
    const final = current.task.reports.find(report => report.final);
    assert.ok(final);
    assert.notEqual(final.treeSettledConfirmed, true);
    assert.notEqual(current.task.state, 'completed');
  }
  store.save({ ...store.get(child.agentId), observation: stopped });
  await service.poll(parent.agentId);
  const done = store.get(parent.agentId);
  assert.equal(done.task.reports.find(report => report.final).treeSettledConfirmed, true);
  assert.equal(done.task.state, 'completed');
});

test('stop keeps wait pending until both the backend and the running child confirm exit', async t => {
  const { store, service, run, extra, runningSet, cancelResponses } = await monitorFixture(t);
  const { record: parent, taskKey } = await run('parent-stop');
  const { record: child } = await run('child-stop');
  store.save({ ...child, parentAgentId: parent.agentId });
  runningSet.delete(parent.agentId); // The parent turn file is terminal before the OS process exits.
  const pollPending = async (record, key) => {
    await service.poll(record.agentId);
    const current = store.get(record.agentId);
    assert.notEqual(current.state, 'cancelled');
    assert.notEqual(current.task.cancelVerified, true);
    assert.notEqual(current.task.cancelTreeSettled, true);
    const wait = await service.wait({ taskKeys: [key], timeoutSeconds: 0 }, extra);
    assert.equal(wait.timedOut, true);
    assert.ok(!wait.events.some(event => event.type === 'cancelled'));
  };
  await service.cancel({ name: parent.name }, extra, { surface: CURRENT_SURFACE });
  await pollPending(parent, taskKey); // Parent accepted stop, but the managed child is still running.
  assert.equal(store.get(parent.agentId).task.cancelAccepted, true);
  await service.poll(child.agentId);
  assert.equal(store.get(child.agentId).state, 'cancelled');

  const stoppedChild = store.get(child.agentId);
  for (const observation of [undefined, { ...stoppedChild.observation, stale: true }]) {
    store.save({ ...stoppedChild, observation });
    await pollPending(parent, taskKey);
  }
  store.save(stoppedChild);
  const waiting = service.wait({ taskKeys: [taskKey], timeoutSeconds: 5 }, extra);
  await service.poll(parent.agentId);
  assert.equal((await waiting).events.some(event => event.type === 'cancelled'), true);
  assert.equal(store.get(parent.agentId).task.cancelTreeSettled, true);

  const { record, taskKey: key } = await run('terminal-file');
  runningSet.delete(record.agentId);
  await service.cancel({ name: record.name }, extra, { surface: CURRENT_SURFACE });
  for (const response of [{ cancelRequested: true, stopped: false }, { cancelRequested: false }]) {
    cancelResponses.set(record.agentId, response);
    await pollPending(record, key);
    assert.equal(store.get(record.agentId).task.cancelPending, true);
  }
  cancelResponses.delete(record.agentId);
  const retry = store.get(record.agentId).nextAttemptAt;
  if (retry > Date.now()) await delay(retry - Date.now() + 1);
  await service.poll(record.agentId);
  assert.equal(store.get(record.agentId).state, 'cancelled');
  assert.equal(store.get(record.agentId).task.cancelTreeSettled, true);
});

test('Codex terminal file keeps a live worker addressable until process exit', async t => {
  const dir = await tempDirectory(t, 'fa-terminal-pid-');
  const worker = spawn(process.execPath, ['-e', 'process.stdin.resume()'], { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true });
  const exited = once(worker, 'exit');
  t.after(async () => { worker.stdin.end(); await exited; });
  const record = { sessionId: 'session', task: { taskId: 'task', cancelRequested: true } };
  const turnDir = path.join(dir, 'codex-cli', 'turns', 'request');
  await mkdir(turnDir, { recursive: true });
  await writeFile(path.join(turnDir, 'turn.json'), JSON.stringify({ requestId: 'request', workerPid: worker.pid }));
  await writeFile(path.join(turnDir, 'terminal.json'), JSON.stringify({ requestId: 'request', phase: 'exited', state: 'completed' }));
  await writeFile(path.join(turnDir, 'state.json'), await readFile(path.join(turnDir, 'terminal.json')));
  let native = { active: 'request', requests: { request: { taskId: 'task', status: 'accepted' } } };
  let cancelCalls = 0;
  const backend = createCodexCliBackend(record, {
    runner: { readCodexTurn, cancelCodexTurn: async directory => {
      assert.equal(directory, turnDir);
      cancelCalls++;
      return { stopped: cancelCalls === 3 };
    } },
    requestDirectory: () => dir, readNativeState: () => structuredClone(native),
    writeNativeState: value => { native = value; }, readParentSubmissions: async () => ({}),
  });
  assert.equal((await readCodexTurn(turnDir)).state, 'ended');
  const live = await backend.observe();
  assert.equal(live.running, true);
  assert.equal(live.tree.settled, false);
  assert.equal((await backend.cancel()).cancelRequested, false);
  const active = structuredClone(native);
  delete native.active; // Legacy refresh discarded this key on seeing the terminal file.
  native.requests.request.terminal = { endSeq: 1, completionReason: { kind: 'completed' } };
  assert.equal((await backend.cancel()).cancelRequested, false);
  native = active;
  worker.stdin.end();
  await exited;
  assert.equal((await backend.cancel()).cancelRequested, true);
  assert.equal((await backend.observe()).tree.settled, true);
  assert.equal(native.active, undefined);
  assert.equal((await backend.cancel()).cancelRequested, true);
  assert.equal(cancelCalls, 3);
});

async function terminalBackend(t, target, createBackend, runner, killCage) {
  const root = await tempDirectory(t, 'fa-stop-proof-');
  const dir = path.join(root, target, 'turns', 'request');
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'turn.json'), JSON.stringify({ requestId: 'request' }));
  const writeTerminal = async pids => {
    const receipt = JSON.stringify({ requestId: 'request', phase: 'exited', state: 'ended', ...pids });
    await writeFile(path.join(dir, 'state.json'), receipt);
    await writeFile(path.join(dir, 'terminal.json'), receipt);
  };
  await writeTerminal({});
  const record = { sessionId: 'session', task: { taskId: 'task', cancelRequested: true, cancelPending: true } };
  let native = { active: 'request', requests: { request: { taskId: 'task', status: 'accepted' } } };
  const backend = createBackend(record, { runner, killCage, requestDirectory: () => root,
    readNativeState: () => structuredClone(native), writeNativeState: value => { native = value; },
    readParentSubmissions: async () => ({}) });
  return { backend, record, dir, writeTerminal, active: () => native.active, state: () => native };
}

for (const [target, createBackend, read, cancel] of [
  ['codex-cli', createCodexCliBackend, readCodexTurn, cancelCodexTurn],
  ['claude-cli', createClaudeCliBackend, readClaudeTurn, cancelClaudeTurn],
  ['agy-cli', createAgyCliBackend, readAgyTurn, cancelAgyTurn],
]) {
  for (const state of ['running', 'ended']) {
    test(`${target} spares a PID reused between the direct kill and the ${state} cage sweep`, async t => {
      const dir = await tempDirectory(t, 'fa-reused-pid-');
      const pid = 12345;
      const requestId = 'request-reused-pid';
      const receipt = JSON.stringify({ requestId, state, pid });
      await writeFile(path.join(dir, 'turn.json'), JSON.stringify({ requestId }));
      await writeFile(path.join(dir, 'state.json'), receipt);
      if (state === 'ended') await writeFile(path.join(dir, 'terminal.json'), receipt);

      let owner = dir;
      const kills = [];
      const sweeps = [];
      const killTree = id => {
        assert.equal(id, pid);
        kills.push(owner);
        owner = 'unrelated-process';
      };
      await cancel(dir, {
        isAlive: id => id === pid && owner !== null,
        commandLines: () => new Map([[pid, { ok: true, text: owner }]]),
        killTree,
        killCage: ({ pids, turnDir, runId }) => {
          sweeps.push({ owner, pids, turnDir, runId });
          for (const id of pids) killTree(id);
          owner = null; // The replacement exits on its own after the sweep.
          return { ok: true, killed: pids };
        },
      });
      assert.deepEqual(kills, [dir]);
      assert.deepEqual(sweeps, [{ owner: 'unrelated-process', pids: [], turnDir: dir, runId: requestId }]);
    });
  }

  test(`${target} retries a scoped sweep when terminal PID identity lookup throws`, async t => {
    const pid = process.pid;
    const lookups = [];
    const kills = [];
    const sweeps = [];
    const turn = await terminalBackend(t, target, createBackend, {
      [read.name]: read,
      [cancel.name]: (dir, options) => cancel(dir, { ...options,
        commandLines: ids => { lookups.push(ids); throw new Error('identity lookup unavailable'); },
        killTree: id => kills.push(id),
      }),
    }, ({ pids, turnDir, runId }) => {
      sweeps.push({ pids, turnDir, runId });
      return { ok: true, killed: [] };
    });
    await turn.writeTerminal({ pid });

    for (let attempt = 1; attempt <= 2; attempt++) {
      const result = await turn.backend.cancel();
      assert.equal(result.cancelPending, true);
      assert.equal(result.stopped, false);
      assert.equal(turn.state().requests.request.cageStopPending, true);
      assert.deepEqual(turn.state().requests.request.cageStopPids, [pid]);
      assert.equal(sweeps.length, attempt);
      assert.deepEqual(sweeps.at(-1), { pids: [], turnDir: turn.dir, runId: 'request' });
    }
    assert.deepEqual(lookups, [[pid], [pid]]);
    assert.deepEqual(kills, []);
  });

  test(`${target} sweeps each poll while a retained PID is unreadable and releases a confirmed reused PID`, async t => {
    const pid = process.pid;
    let poll = 0;
    const sweeps = [];
    const turn = await terminalBackend(t, target, createBackend, {
      [read.name]: read,
      [cancel.name]: (dir, options) => cancel(dir, { ...options,
        killTree: () => assert.fail('unverified PID passed to killTree'),
        commandLines: async ids => {
          assert.deepEqual(ids, [pid]);
          if (poll === 2) throw new Error('identity lookup unavailable');
          return new Map([[pid, poll === 1 ? { ok: false } : { ok: true, text: 'unrelated-process' }]]);
        },
      }),
    }, targets => {
      assert.deepEqual(targets, { pids: [], turnDir: turn.dir, runId: 'request', sessionId: undefined });
      sweeps.push(poll);
      return killProcessCage(targets, { findOrphans: () => {
        if (poll === 3) throw new Error('enumeration failed');
        return [];
      } });
    });
    delete turn.state().active;
    Object.assign(turn.state().requests.request, { cageStopPending: true, cageStopPids: [pid] });
    await rm(path.join(turn.dir, 'terminal.json'));
    await writeFile(path.join(turn.dir, 'state.json'), JSON.stringify({ requestId: 'request', state: 'running', pid }));

    for (poll = 1; poll <= 3; poll++) {
      assert.equal((await turn.backend.cancel()).cancelPending, true);
      assert.equal(turn.state().requests.request.cageStopPending, true);
      assert.deepEqual(turn.state().requests.request.cageStopPids, [pid]);
      assert.equal((await turn.backend.observe()).tree.settled, false);
    }
    assert.deepEqual(sweeps.filter(i => i <= 2), [1, 2]);
    assert.ok(sweeps.includes(3));
    assert.deepEqual(await turn.backend.cancel(), { cancelRequested: true });
    assert.equal(sweeps.at(-1), 4);
    assert.equal(turn.state().requests.request.cageStopPending, undefined);
    assert.equal(turn.state().requests.request.cageStopPids, undefined);
    assert.equal(turn.active(), undefined);
    assert.equal((await turn.backend.observe()).tree.settled, true);
  });

  test(`${target} retries its missing turn's cage until both the sweep and PID exit are confirmed`, async t => {
    const worker = spawn(process.execPath, ['-e', 'process.stdin.resume()'], { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true });
    const exited = once(worker, 'exit');
    t.after(async () => { worker.stdin.end(); await exited; });
    const sweeps = [];
    let ok = false;
    const turn = await terminalBackend(t, target, createBackend, {
      [read.name]: read,
      [cancel.name]: (dir, options) => cancel(dir, { ...options, commandLines: async () => new Map() }),
    }, async targets => { sweeps.push(targets); return { ok, killed: [] }; });
    await turn.writeTerminal(target === 'codex-cli' ? { workerPid: worker.pid } : { pid: worker.pid });

    const pending = async () => {
      const previous = sweeps.length;
      assert.equal((await turn.backend.cancel()).stopped, false);
      assert.equal(turn.state().requests.request.cageStopPending, true);
      assert.equal((await turn.backend.observe()).tree.settled, false);
      assert.equal((await turn.backend.turn({ requestId: 'request' })).state, 'running');
      assert.ok(sweeps.length > previous);
    };
    await pending();
    const initialSweeps = sweeps.length;
    assert.deepEqual(turn.state().requests.request.cageStopPids, [worker.pid]);
    delete turn.state().active;
    turn.state().requests.request.terminal = { endSeq: 1, completionReason: { kind: 'cancelled' } };
    await rm(turn.dir, { recursive: true });
    await assert.rejects(read(turn.dir), { code: target.replace('-cli', '-turn-not-found') });
    await pending();
    ok = true;
    await pending(); // The cage sweep succeeded while the last recorded PID was still alive.
    worker.stdin.end();
    await exited;
    ok = false;
    await pending(); // PID exit alone cannot acknowledge a refused sweep.
    ok = true;
    assert.deepEqual(await turn.backend.cancel(), { cancelRequested: true });
    assert.equal(turn.state().requests.request.cageStopPending, undefined);
    assert.equal(turn.state().requests.request.cageStopPids, undefined);
    assert.equal((await turn.backend.observe()).tree.settled, true);
    assert.equal((await turn.backend.turn({ requestId: 'request' })).state, 'ended');
    assert.deepEqual(sweeps.slice(initialSweeps), Array(4).fill({ turnDir: turn.dir, runId: 'request' }));
  });
}

test('a missing turn with no retained PIDs stays pending until enumeration succeeds', async t => {
  let poll = 0;
  const proofs = [];
  const turn = await terminalBackend(t, 'codex-cli', createCodexCliBackend, { readCodexTurn }, async targets => {
    assert.deepEqual(targets, { turnDir: turn.dir, runId: 'request' });
    const proof = await killProcessCage(targets, { findOrphans: () => {
      if (++poll === 1) throw new Error('enumerator unavailable');
      return poll === 2 ? { ok: false } : [];
    } });
    proofs.push(proof);
    return proof;
  });
  delete turn.state().active;
  turn.state().requests.request.cageStopPending = true;
  await rm(turn.dir, { recursive: true });
  for (let i = 0; i < 2; i++) {
    assert.equal((await turn.backend.cancel()).cancelPending, true);
    assert.deepEqual(proofs[i], { ok: false, code: 'cage-enumeration-failed', killed: [] });
    assert.equal(turn.state().requests.request.cageStopPending, true);
    assert.equal((await turn.backend.observe()).tree.settled, false);
  }
  assert.deepEqual(await turn.backend.cancel(), { cancelRequested: true });
  assert.deepEqual(proofs[2], { ok: true, killed: [] });
  assert.equal(turn.state().requests.request.cageStopPending, undefined);
  assert.equal((await turn.backend.observe()).tree.settled, true);
});

test('Windows orphan enumeration checks helper and CIM exit and launch errors', { skip: process.platform !== 'win32' }, async t => {
  const original = spawn;
  const calls = [];
  let failure = 'exit';
  const mock = t.mock.method(childProcess, 'spawn', (file, args, options) => {
    const helper = args[0] === 'find-orphans';
    if (!helper && file !== 'powershell.exe') return original(file, args, options);
    calls.push(helper ? 'helper' : 'CIM');
    if (failure === 'launch') return original('missing-cage-test-executable', [], options);
    // Use real pipes and an actual nonzero exit, including partial output before failure.
    const code = helper || failure === 'exit' ? 1 : 0;
    return original(process.execPath, ['-e',
      `process.stdin.resume(); process.stdin.on('end', () => { if (${code}) console.log(process.ppid); process.exitCode = ${code}; });`],
    options);
  });
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  for (failure of ['exit', 'launch', 'recovered']) {
    calls.length = 0;
    const proof = await killProcessCage({ runId: 'orphan-enumeration-fixture' });
    assert.deepEqual(calls, ['helper', 'CIM']);
    assert.deepEqual(proof, failure === 'recovered' ? { ok: true, killed: [] }
      : { ok: false, code: 'cage-enumeration-failed', killed: [] });
  }
});

test('ordinary Codex stop retries a refused terminal cage sweep even with no recorded live pid', async t => {
  let attempts = 0;
  const { backend, active } = await terminalBackend(t, 'codex-cli', createCodexCliBackend, {
    readCodexTurn,
    async cancelCodexTurn(dir, options) {
      assert.equal(options?.expectedRequestId, undefined);
      const result = await cancelCodexTurn(dir, { killCage: async () => ({ ok: ++attempts >= 3, killed: [] }) });
      assert.equal(result.stopped, attempts >= 3);
      return result;
    },
  });
  for (let attempt = 1; attempt <= 2; attempt++) {
    assert.equal((await backend.cancel()).stopped, false);
    assert.equal((await backend.observe()).tree.settled, false);
    assert.equal(active(), 'request');
  }
  assert.equal((await backend.cancel()).cancelRequested, true);
  assert.equal((await backend.observe()).tree.settled, true);
  assert.equal(attempts, 3);
});

test('monitor retries a persisted stop without active or turn files and wakes wait on the confirmed poll', async t => {
  const sweeps = [];
  let ok = false;
  const { store, service, run, extra } = await monitorFixture(t, {
    cancelAdapter: (record, deps) => createCodexCliBackend(record, { ...deps,
      killCage: async targets => { sweeps.push(targets.runId); return { ok, killed: [] }; } }),
  });
  const { record, taskKey } = await run('missing-stop');
  const { requestId, taskId } = record.task;
  store.saveBackendState(record.agentId, { requests: { [requestId]: { taskId, status: 'accepted', cageStopPending: true } } });
  await service.cancel({ name: record.name }, extra, { surface: CURRENT_SURFACE });
  for (let attempt = 1; attempt <= 2; attempt++) {
    await service.poll(record.agentId);
    assert.equal(store.get(record.agentId).task.cancelTreeSettled, false);
    assert.equal(store.get(record.agentId).observation.tree.settled, false);
    assert.equal(store.backendState(record.agentId).requests[requestId].cageStopPending, true);
    assert.equal(sweeps.length, attempt);
    assert.deepEqual((await service.wait({ taskKeys: [taskKey], timeoutSeconds: 0 }, extra)).events, []);
  }
  const waiting = service.wait({ taskKeys: [taskKey], timeoutSeconds: 5 }, extra);
  ok = true;
  await service.poll(record.agentId);
  assert.deepEqual(sweeps, [requestId, requestId, requestId]);
  assert.equal(store.backendState(record.agentId).requests[requestId].cageStopPending, undefined);
  assert.equal(store.get(record.agentId).task.cancelTreeSettled, true);
  assert.equal(store.get(record.agentId).task.state, 'cancelled');
  assert.ok((await waiting).events.some(event => event.type === 'cancelled'));
});

test('a final crossing its deadline during a failed stop observation cannot publish cancelled', async t => {
  let failObservation = false;
  const start = Date.now();
  let clock = start;
  t.mock.method(Date, 'now', () => clock);
  const { store, service, run, extra, cancelResponses } = await monitorFixture(t, {
    beforeObserve() {
      if (failObservation) {
        clock = start + 2;
        throw new Error('stop observation unavailable');
      }
    },
  });
  const { record, taskKey } = await run('failed-stop-read');
  await service.cancel({ name: record.name }, extra, { surface: CURRENT_SURFACE });
  cancelResponses.set(record.agentId, { cancelRequested: true, stopped: false });
  const stopping = store.get(record.agentId);
  stopping.task.reports.push({ id: 'final', final: true, message: 'done', createdAt: new Date(start - 119_999).toISOString(),
    delivery: { state: 'pull_ready' } });
  store.save(stopping);
  failObservation = true;
  await service.poll(record.agentId);
  const pending = store.get(record.agentId);
  assert.equal(pending.observation.stale, true);
  assert.equal(pending.task.reports[0].treeReleased, true);
  assert.equal(pending.task.cancelTreeSettled, false);
  assert.notEqual(pending.task.state, 'cancelled');
  assert.equal(pending.task.result, undefined);
  const waited = await service.wait({ taskKeys: [taskKey], timeoutSeconds: 0 }, extra);
  assert.ok(!waited.events.some(event => event.type === 'cancelled'));
  await service.flushSettlements();

  failObservation = false;
  cancelResponses.delete(record.agentId);
  clock = Math.max(clock, pending.nextAttemptAt ?? 0) + 1;
  await service.poll(record.agentId);
  assert.equal(store.get(record.agentId).task.cancelTreeSettled, true);
  assert.equal(store.get(record.agentId).task.state, 'cancelled');
});

test('Claude and Agy stop a terminal turn through the runner while its worker or CLI pid is alive', async t => {
  const worker = spawn(process.execPath, ['-e', 'process.stdin.resume()'], { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true });
  const exited = once(worker, 'exit');
  t.after(async () => { worker.stdin.end(); await exited; });
  const turns = [];
  for (const [target, createBackend, read, cancel] of [
    ['claude-cli', createClaudeCliBackend, readClaudeTurn, 'cancelClaudeTurn'],
    ['agy-cli', createAgyCliBackend, readAgyTurn, 'cancelAgyTurn'],
  ]) {
    let calls = 0;
    const turn = await terminalBackend(t, target, createBackend, {
      [read.name]: read, [cancel]: async () => { calls++; return { stopped: true }; },
    });
    turn.record.task.cancelPending = false;
    for (const pids of [{ workerPid: worker.pid }, { pid: worker.pid }]) {
      await turn.writeTerminal(pids);
      const view = await turn.backend.observe();
      assert.equal(view.running, true, target);
      assert.equal(view.tree.settled, false, target);
      assert.equal(turn.active(), 'request', target);
      assert.equal((await turn.backend.cancel()).stopped, false, target);
    }
    assert.equal(calls, 2, target);
    turns.push(turn);
  }
  worker.stdin.end();
  await exited;
  for (const turn of turns) {
    assert.equal((await turn.backend.cancel()).cancelRequested, true);
    assert.equal((await turn.backend.observe()).tree.settled, true);
    assert.equal(turn.active(), undefined);
  }
});

test('Desktop cancellation waits for a fresh settled native tree even without managed descendants', async t => {
  let tree;
  const { store, service, run, extra } = await monitorFixture(t, { treeFor: () => tree });
  const { record, taskKey } = await run('desktop-stop', 'codex-desktop');
  await service.cancel({ name: record.name }, extra, { surface: CURRENT_SURFACE });
  for (tree of [{ settled: false }, { settled: true, stale: true }]) {
    await service.poll(record.agentId);
    const pending = store.get(record.agentId);
    assert.equal(pending.observation.running, false);
    assert.equal(pending.task.cancelAccepted, true);
    assert.equal(pending.task.cancelTreeSettled, false);
    assert.equal(pending.task.state, 'running');
    assert.deepEqual((await service.wait({ taskKeys: [taskKey], timeoutSeconds: 0 }, extra)).events, []);
  }
  tree = { settled: true };
  await service.poll(record.agentId);
  assert.equal(store.get(record.agentId).task.cancelTreeSettled, true);
  assert.equal(store.get(record.agentId).task.state, 'cancelled');
});

test('a running parent counts the pull_ready debt even when it has no managed reader', async t => {
  const { store, service, run, runningSet } = await monitorFixture(t);
  const { record } = await run('desktop-parent', 'codex-desktop');
  const child = insertPullReadyChild(store, record);
  assert.equal(managedReader(store, child), undefined);
  const debt = t.mock.method(store, 'submissionDebt');
  await service.poll(record.agentId);
  assert.equal(store.get(record.agentId).observation.running, true);
  assert.ok(debt.mock.calls.some(call => call.arguments[0] === child.agentId && call.result > 0));
  assert.equal(store.submissionWork(child.agentId)[0].delivery.state, 'pull_ready');
  runningSet.delete(record.agentId);
  await service.poll(record.agentId);
  assert.equal(store.get(record.agentId).observation.tree.settled, true);
});

test('a managed reader needs a child tree even when the latest child snapshot is idle', async t => {
  const { store, service, run, runningSet } = await monitorFixture(t);
  const { record } = await run('reading-parent');
  const child = insertPullReadyChild(store, record);
  delete child.observation.tree;
  store.save(child);
  runningSet.delete(record.agentId);
  assert.equal(managedReader(store, child)?.agentId, record.agentId);
  await service.poll(record.agentId);
  const pending = store.get(record.agentId);
  assert.equal(pending.observation.running, false);
  assert.equal(pending.observation.tree.settled, false);
  assert.equal(pending.observation.tree.running, true);
  assert.equal(store.submissionWork(child.agentId)[0].delivery.state, 'pull_ready');
  child.observation.tree = { running: false, settled: true, nodes: [] };
  store.save(child);
  await service.poll(record.agentId);
  assert.equal(store.get(record.agentId).observation.tree.settled, true);
});

test('only a stopped readerless leaf may omit the child tree during parent cancellation', async t => {
  const { store, service, run, extra } = await monitorFixture(t);
  const { record, taskKey } = await run('child-unsettled');
  await service.cancel({ name: record.name }, extra, { surface: CURRENT_SURFACE });
  const child = insertPullReadyChild(store, record);
  // Keep the child's own stopped round and current observation; only tree proof is missing.
  for (const flags of [{ settled: false }, { settled: undefined }, { settled: true, stale: true }]) {
    Object.assign(child.observation.tree, flags);
    store.save(child);
    await service.poll(record.agentId);
    const pending = store.get(record.agentId);
    assert.equal(pending.observation.tree.settled, false);
    assert.equal(pending.task.cancelTreeSettled, false);
    const waited = await service.wait({ taskKeys: [taskKey], timeoutSeconds: 0 }, extra);
    assert.deepEqual(waited.events, []);
  }
  assert.equal(managedReader(store, child), undefined);
  assert.deepEqual(store.childrenOf(child.agentId), []);
  delete child.observation.tree;
  store.save(child);
  await service.poll(record.agentId);
  assert.equal(store.get(record.agentId).task.cancelTreeSettled, true);
  assert.equal(store.get(record.agentId).task.state, 'cancelled');
});

test('standalone futureaide-wait CLI calls ensureIdleMonitor before blocking when monitor is stopped', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'fa-v270-wait-heal-'));
  const workspace = path.join(dir, 'ws');
  const stateDirectory = path.join(dir, 'state');
  await mkdir(workspace, { recursive: true });
  await mkdir(stateDirectory, { recursive: true });
  const configFile = path.join(dir, 'config.json');
  await writeFile(configFile, JSON.stringify({ workspace, stateDirectory }));
  const rosterPath = path.join(stateDirectory, 'roster.sqlite');
  const store = new RosterStore(rosterPath);
  const nativeSessionId = '12345678-4321-4321-4321-123456789012';
  const healOwnerId = ownerIdForSource('claude-desktop', nativeSessionId);
  store.saveOwner({ ownerId: healOwnerId, workspace, source: 'claude-desktop', nativeSessionId });
  store.insert({ agentId: 'agent-heal', ownerId: healOwnerId, name: 'worker', target: 'codex-cli', workspace, state: 'running', lifetime: 'once', task: { taskId: 'task-heal' } });
  store.close();
  const marker = path.join(dir, 'healed.count');
  const preload = path.join(dir, 'preload.mjs');
  const targetUrl = new URL('../src/scoped-agents.mjs', import.meta.url).href;
  await writeFile(preload, [
    "import { registerHooks } from 'node:module';",
    `const target = ${JSON.stringify(targetUrl)};`,
    'registerHooks({ load(url, context, next) {',
    '  if (url !== target) return next(url, context);',
    '  return { format: "module", shortCircuit: true, source: ' + JSON.stringify([
      'import { writeFileSync } from "node:fs";',
      'let count = 0;',
      'export const createScopedAgents = () => ({',
      '  store: {},',
      `  async ensureIdleMonitor() { count += 1; writeFileSync(${JSON.stringify(marker)}, String(count)); return true; },`,
      '  async wait() { return { events: [{ name: "worker", type: "final", message: "healed" }], timedOut: false }; },',
      '  flushSettlements() {},',
      '  close() {},',
      '});',
    ].join('\n')) + ' };',
    '} });',
  ].join('\n'));
  t.after(async () => { await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });
  const cliPath = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
  const { stdout } = await exec(process.execPath, [
    '--no-warnings', '--import', pathToFileURL(preload).href, cliPath,
    'wait', '--config', configFile, '--timeout', '5',
  ], { cwd: workspace, env: hostEnv(), encoding: 'utf8', timeout: 10000 });
  const parsed = JSON.parse(stdout);
  assert.equal(parsed.done, true);
  assert.equal(await readFile(marker, 'utf8'), '1');
});

test('managed CLI wait times out without claiming or spawning a shared monitor', async t => {
  const dir = await tempDirectory(t, 'fa-managed-wait-');
  const configFile = path.join(dir, 'config.json');
  const config = { configFile, workspace: dir, stateDirectory: path.join(dir, 'state') };
  const rosterPath = path.join(config.stateDirectory, 'roster.sqlite');
  await writeFile(configFile, JSON.stringify(config));
  const store = new RosterStore(rosterPath);
  try {
    const ownerId = 'owner-wait';
    for (const name of ['parent', 'child']) {
      store.insert({ name, agentId: name, ownerId, target: 'codex-cli', workspace: dir, created: true,
        parentAgentId: name === 'child' ? 'parent' : undefined, state: 'running', sessionId: 'sid-' + name,
        task: { taskId: 'task-' + name, requestId: 'req-' + name, state: 'running', answers: [], reports: [],
          dispatches: [{ requestId: 'req-' + name, accepted: true, state: 'running' }] } });
      store.saveTaskKey(ownerId, name, 'req-' + name, 'task-' + name);
    }
    store.saveBackendState('child', { active: 'req-child' }); // Eligible for host self-healing.
    const env = { ...hostEnv(), TEMP: dir, TMP: dir, TMPDIR: dir, FUTUREAIDE_MANAGED_CLI: '1', FUTUREAIDE_PARENT_AGENT_ID: 'parent',
      FUTUREAIDE_PARENT_TASK_ID: 'task-parent', FUTUREAIDE_PARENT_REQUEST_ID: 'req-parent',
      FUTUREAIDE_MANAGED_TARGET: 'codex-cli', FUTUREAIDE_CONFIG: configFile, FUTUREAIDE_ROSTER_PATH: rosterPath };
    const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
    const { stdout } = await exec(process.execPath, [cli, 'wait', '--names', 'child', '--timeout', '1'],
      { cwd: dir, env, encoding: 'utf8', timeout: 10000 });
    assert.equal(JSON.parse(stdout).timedOut, true);
    assert.ok(!store.lease('idle-monitor'));
    assert.ok(!(await readdir(dir)).includes('futureaide-process-cage'), 'wait must not compile a cold priority helper');

    // Check the service entry point independently of the CLI's guard.
    store.claimLease = () => assert.fail('managed process attempted to claim a lease');
    const spawnProcess = () => assert.fail('managed process attempted to spawn a monitor');
    assert.equal(await ensureSharedMonitor(config, store, { env, spawnProcess }), false);
    assert.throws(() => monitorSpawn(configFile, 'monitor-00000000-0000-4000-8000-000000000000',
      { env, spawnProcess }), /Only the host/);
  } finally { store.close(); }
});

test('concurrent cold helper callers compile one executable across processes', { skip: process.platform !== 'win32' }, async t => {
  const dir = await tempDirectory(t, 'fa-helper-cold-');
  const helper = new URL('../src/process-cage.mjs', import.meta.url).href;
  const env = { ...hostEnv(), TEMP: dir, TMP: dir, TMPDIR: dir };
  const count = 8;
  const script = `
    import childProcess from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    import { appendFileSync } from 'node:fs';
    import { readdir, writeFile } from 'node:fs/promises';
    import { setTimeout as delay } from 'node:timers/promises';
    const original = childProcess.execFile;
    childProcess.execFile = function (file, args, ...options) {
      if (file.toLowerCase().endsWith('csc.exe')) appendFileSync('compile-' + process.pid, JSON.stringify(args) + '\\n');
      return original.call(this, file, args, ...options);
    };
    syncBuiltinESMExports();
    const { ensureWin32Helper, lowerBackgroundProcessPriority } = await import(${JSON.stringify(helper)});
    lowerBackgroundProcessPriority({ cachedOnly: true });
    await writeFile('ready-' + process.pid, '');
    while ((await readdir('.')).filter(name => name.startsWith('ready-')).length < ${count}) await delay(20);
    process.stdout.write(await ensureWin32Helper());
  `;
  const results = await Promise.allSettled(Array.from({ length: count }, () =>
    exec(process.execPath, ['--input-type=module', '-e', script], { cwd: dir, env, encoding: 'utf8', timeout: 30000 })));
  const paths = results.map(result => {
    if (result.status === 'rejected') throw result.reason;
    return result.value.stdout;
  });
  assert.equal(new Set(paths).size, 1);
  const calls = (await readdir(dir)).filter(name => name.startsWith('compile-'));
  assert.equal(calls.length, 1);
  const args = JSON.parse(await readFile(path.join(dir, calls[0]), 'utf8')); // Exactly one invocation in the winning process.
  const compiledTo = args.find(arg => arg.startsWith('/' + 'out:')).slice(5);
  assert.notEqual(compiledTo, paths[0]);
  const { stdout } = await exec(paths[0], ['query-priorities', String(process.pid)], { timeout: 5000 });
  assert.match(stdout.trim(), /^\d+\s+\d+\s+\d+$/);
  assert.deepEqual((await readdir(path.dirname(paths[0]))).filter(name => name.endsWith('.exe')), [path.basename(paths[0])]);
});

test('forwardCall honors semver/contract metadata and rejects task keys unsupported by pre-2.6 peers', () => {
  const modernPeer = PUBLIC_TOOL_DEFINITIONS;
  const inspect = { view: 'report', name: 'worker' };
  const answer = { agent: 'worker', task_key: 'k1', questionId: 'q1', message: 'yes' };
  const normalizedAnswer = { name: 'worker', task_key: 'k1', question_id: 'q1', message: 'yes' };
  const resume = { action: 'resume', name: 'worker', timeout: 'max' };
  assert.deepEqual(forwardCall('fac_inspect', inspect, modernPeer),
    { name: 'FAC_team', arguments: { action: 'inspect', ...inspect } });
  assert.deepEqual(forwardCall('fac_answer', answer, modernPeer), { name: 'FAC_answer', arguments: normalizedAnswer });
  assert.deepEqual(forwardCall('fac_team', resume, modernPeer),
    { name: 'FAC_team', arguments: { action: 'resume', name: 'worker' } });

  const v25Peer = [
    { ...publicTool('futureaide_inspect', 'inspect', inspectSchema), _meta: { 'futureaide/version': '2.7.1' } },
    { ...publicTool('futureaide_answer', 'answer', answerSchema), _meta: { 'futureaide/contract': '2.6' } },
    { ...publicTool('futureaide_team', 'team', teamSchema), _meta: { 'futureaide/contract': '2.6', 'futureaide/version': '2.6.0' } },
  ];
  assert.deepEqual(forwardCall('fac_inspect', inspect, v25Peer), { name: 'futureaide_inspect', arguments: inspect });
  assert.deepEqual(forwardCall('fac_answer', answer, v25Peer), { name: 'futureaide_answer', arguments: normalizedAnswer });
  assert.throws(() => forwardCall('fac_team', resume, v25Peer), { code: 'surface-upgrade-required' });

  const pre26Peer = [
    { name: 'futureaide_board' },
    publicTool('futureaide_answer', 'answer', answerSchema),
    publicTool('futureaide_inspect', 'inspect', inspectSchema),
    publicTool('futureaide_team', 'team', teamSchema),
  ];
  assert.deepEqual(forwardCall('fac_answer', { agent: 'worker', questionId: 'q1', message: 'go' }, pre26Peer),
    { name: 'futureaide_answer', arguments: { name: 'worker', question_id: 'q1', message: 'go' } });
  assert.deepEqual(forwardCall('fac_inspect', { name: 'worker', view: 'summary' }, pre26Peer),
    { name: 'futureaide_inspect', arguments: { name: 'worker', view: 'summary' } });
  assert.deepEqual(forwardCall('fac_team', { action: 'stop', name: 'worker' }, pre26Peer),
    { name: 'futureaide_team', arguments: { action: 'stop', target: 'worker' } });
  assert.throws(() => forwardCall('fac_answer', { agent: 'worker', task_key: 'k1', questionId: 'q1', message: 'go' }, pre26Peer),
    { code: 'surface-upgrade-required' });
  assert.throws(() => forwardCall('fac_inspect', { name: 'worker', taskKey: 'k1', view: 'summary' }, pre26Peer),
    { code: 'surface-upgrade-required' });
  assert.throws(() => forwardCall('fac_team', { action: 'stop', name: 'worker', task_key: 'k1' }, pre26Peer),
    { code: 'surface-upgrade-required' });
  assert.throws(() => forwardCall('fac_inspect', { task_key: 'only-key', view: 'summary' }, pre26Peer),
    { code: 'surface-upgrade-required' });
});
