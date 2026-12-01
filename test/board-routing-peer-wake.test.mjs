import assert from 'node:assert/strict';
import test from 'node:test';
import { boardPrompt, nextPeerBoardWake } from '../src/board-routing.mjs';

const alice = 'agent-1';
const bob = 'agent-2';
const fromAlice = { authorId: alice, targetId: bob, isPeer: true };
const fromBob = { authorId: bob, targetId: alice, isPeer: true };

test('either direction uses the pair state and the fourth alternating mention locks it', () => {
  let state = null;
  for (const [event, rounds, wake] of [
    [fromAlice, 1, true],
    [fromBob, 2, true],
    [fromAlice, 3, true],
    [fromBob, 4, false],
  ]) {
    const next = nextPeerBoardWake(state, event);
    assert.deepEqual(next, { wake, state: { lastAuthorId: event.authorId, rounds } });
    state = next.state;
  }
  assert.deepEqual(nextPeerBoardWake(state, fromBob), { wake: false, state });
  assert.deepEqual(nextPeerBoardWake(state, fromAlice), { wake: false, state });
});

test('a same-direction mention restarts an unlocked pair at one', () => {
  const previous = Object.freeze({ lastAuthorId: alice, rounds: 3 });
  const first = { wake: true, state: { lastAuthorId: alice, rounds: 1 } };
  assert.deepEqual(nextPeerBoardWake(previous, fromAlice), first);
  assert.deepEqual(nextPeerBoardWake(first.state, fromAlice), first);
  assert.deepEqual(nextPeerBoardWake(first.state, fromBob), {
    wake: true, state: { lastAuthorId: bob, rounds: 2 },
  });
});

test('reset clears even a locked pair before processing the current mention', () => {
  const previous = Object.freeze({ lastAuthorId: bob, rounds: 4 });
  assert.deepEqual(nextPeerBoardWake(previous, { ...fromAlice, reset: true }), {
    wake: true, state: { lastAuthorId: alice, rounds: 1 },
  });
  assert.deepEqual(nextPeerBoardWake(previous, { ...fromBob, isPeer: false, reset: true }), {
    wake: true, state: null,
  });
});

test('manager, report, Boss and self mentions do not accumulate peer rounds', () => {
  for (const [authorId, targetId] of [[alice, bob], [bob, alice], [null, bob], [alice, alice]]) {
    assert.deepEqual(nextPeerBoardWake(null, { authorId, targetId, isPeer: false }), {
      wake: true, state: null,
    });
  }
  assert.deepEqual(nextPeerBoardWake(null, { ...fromAlice, targetId: alice }), {
    wake: true, state: null,
  });
  const previous = Object.freeze({ lastAuthorId: alice, rounds: 4 });
  assert.deepEqual(nextPeerBoardWake(previous, { ...fromBob, isPeer: false }), { wake: true, state: previous });
});

test('board prompt limits replies and ends standby on a closed task with no reply due', () => {
  const prompt = boardPrompt('Boss', '接口字段已变更');
  assert.match(prompt, /来自 Boss.*\n接口字段已变更/);
  assert.match(prompt, /仅在.*明确提问.*接口变更.*futureaide_board.*回帖/);
  assert.match(prompt, /纯确认或待命.*禁止.*@/);
  assert.match(prompt, /原任务已结案且无需回复时，结束待命/);
});
