import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { boardPrompt } from '../src/board-routing.mjs';
import { absentClaudeReportReminder } from '../src/claude-report-reminder.mjs';
import { loadConfig, loadManagedRosterConfig } from '../src/config.mjs';
import { validateToolArgs } from '../src/tool-contract.mjs';
import { resolveTurnTimeoutMs } from '../src/turn-timeout.mjs';

test('base, named and managed configurations merge timeout tiers per key', async t => {
  const workspace = await mkdtemp(path.join(tmpdir(), 'fa-tiers-'));
  t.after(() => rm(workspace, { recursive: true, force: true, maxRetries: 4 }));
  const filename = path.join(workspace, 'config.json');
  const profiles = path.join(workspace, 'profiles');
  await mkdir(profiles);
  await writeFile(filename, JSON.stringify({ workspace, teamConfigPath: 'missing-roles.md', timeoutTiers: { low: 40, max: 360 } }));
  const profile = path.join(profiles, 'test.json');
  await writeFile(profile, JSON.stringify({ workspace, timeoutTiers: { medium: 160, max: null } }));
  const base = await loadConfig(filename);
  assert.equal(base.teamConfigPath, undefined);
  assert.deepEqual(base.timeoutTiers, { low: 40, medium: 120, max: 360 });
  const selected = await loadConfig(filename, 'test');
  assert.deepEqual(selected.timeoutTiers, { low: 40, medium: 160, max: null });
  const managed = await loadManagedRosterConfig(filename, path.join(selected.stateDirectory, 'roster.sqlite'));
  assert.deepEqual(managed.timeoutTiers, selected.timeoutTiers);
  assert.equal(resolveTurnTimeoutMs({ timeout: 'max', config: managed }), 0);
  for (const timeoutTiers of [{ medium: -1 }, { low: 1.5 }, { max: '0' }, { ultra: 900 }, []]) {
    await writeFile(profile, JSON.stringify({ workspace, timeoutTiers }));
    await assert.rejects(loadConfig(filename, 'test'), { code: 'invalid-timeout' });
  }
});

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
