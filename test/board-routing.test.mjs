import assert from 'node:assert/strict';
import test from 'node:test';
import { boardPrompt, extractBoardMentions, isDescendant, ownerDisplayName, resolveBoardMention } from '../src/board-routing.mjs';

test('explicit names and full paths resolve without inferring a role from a name', () => {
  const members = [
    { name: '接口2', path: '甲/接口2' },
    { name: '接口2', path: '乙/接口2' },
    { name: '接口3', path: '甲/接口3' },
  ];
  assert.deepEqual(extractBoardMentions('@甲/接口2 @接口3', ['@接口3']), ['甲/接口2', '接口3']);
  const lookup = name => resolveBoardMention(name, members, row => row.path);
  assert.equal(lookup('接口'), undefined);
  assert.equal(lookup('接口2'), undefined);
  assert.equal(lookup('甲/接口2'), members[0]);
  assert.equal(lookup('接口3'), members[2]);
});

test('board routing distinguishes descendants from siblings and ancestors', () => {
  const records = [
    { agentId: 'a' }, { agentId: 'b', parentAgentId: 'a' },
    { agentId: 'c', parentAgentId: 'a' }, { agentId: 'd', parentAgentId: 'b' },
  ];
  const store = new Map(records.map(row => [row.agentId, row]));
  assert.equal(isDescendant(store, store.get('d'), 'a'), true);
  assert.equal(isDescendant(store, store.get('d'), 'b'), true);
  assert.equal(isDescendant(store, store.get('c'), 'b'), false);
  assert.equal(isDescendant(store, store.get('a'), 'b'), false);
});

test('board prompt identifies the owner and ends standby on a closed task with no reply due', () => {
  assert.equal(ownerDisplayName, 'owner');
  const prompt = boardPrompt(ownerDisplayName, '接口字段已变更');
  assert.match(prompt, /来自 owner.*\n接口字段已变更/);
  assert.match(prompt, /仅在.*明确提问.*接口变更.*futureaide_board.*回帖/);
  assert.match(prompt, /纯确认或待命.*禁止.*@/);
  assert.match(prompt, /原任务已结案且无需回复时，结束待命/);
});
