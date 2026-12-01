import assert from 'node:assert/strict';
import test from 'node:test';
import { boardPrompt } from '../src/board-routing.mjs';
import { absentClaudeReportReminder } from '../src/claude-report-reminder.mjs';
import { validateToolArgs } from '../src/tool-contract.mjs';

test('v2.5.2 board and Claude prompts point to the current callable tools', () => {
  const board = boardPrompt('owner', '@worker check this');
  const [boardTool] = board.match(/\bfutureaide_\w+/);
  assert.equal(boardTool, 'futureaide_board');
  assert.doesNotMatch(board, /futureaide_board_post|report_parent/);
  assert.deepEqual(validateToolArgs(boardTool, { message: 'checked' }), { message: 'checked' });

  const reminder = absentClaudeReportReminder({ name: 'worker', summary: 'Result' });
  const [, inspectTool, view] = reminder.body.match(/\b(futureaide_\w+)\(view="(\w+)"\)/);
  assert.equal(inspectTool, 'futureaide_inspect');
  assert.equal(view, 'messages');
  assert.doesNotMatch(reminder.body, /futureaide_inspect_agent|detail=true/);
  assert.deepEqual(validateToolArgs(inspectTool, { name: 'worker', view }), { name: 'worker', view });
});
