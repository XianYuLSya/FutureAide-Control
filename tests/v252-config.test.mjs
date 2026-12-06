import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { boardPrompt } from '../src/board-routing.mjs';
import { absentClaudeReportReminder } from '../src/claude-report-reminder.mjs';
import { loadConfig, loadManagedRosterConfig } from '../src/config.mjs';
import { validateCurrentToolArgs, validateToolArgs } from '../src/tool-contract.mjs';

test('base, named and managed configurations ignore stored task limits without rewriting config', async t => {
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
  const selected = await loadConfig(filename, 'test');
  const managed = await loadManagedRosterConfig(filename, path.join(selected.stateDirectory, 'roster.sqlite'));
  for (const config of [base, selected, managed]) {
    for (const field of ['timeoutTiers', 'turnTimeoutMs', 'turnTimeoutMinutes']) assert.ok(!Object.hasOwn(config, field));
  }
  for (const timeoutTiers of [{ medium: -1 }, { low: 1.5 }, { max: '0' }, { ultra: 900 }, []]) {
    const old = JSON.stringify({ workspace, timeoutTiers, turnTimeoutMs: 1234, turnTimeoutMinutes: 45 });
    await writeFile(profile, old);
    const current = await loadConfig(filename, 'test');
    assert.equal(current.timeoutTiers, undefined);
    assert.equal(current.turnTimeoutMs, undefined);
    assert.equal(current.turnTimeoutMinutes, undefined);
    assert.equal(await readFile(profile, 'utf8'), old);
  }
});

test('v2.5.2 board and Claude prompts point to the current callable tools', () => {
  const board = boardPrompt('owner', '@worker check this');
  const boardTool = board.match(/\b(?:fac|futureaide)_\w+\b/)?.[0];
  assert.equal(boardTool, 'fac_board');
  assert.doesNotMatch(board, /futureaide_board_post|report_parent/);
  assert.deepEqual(validateToolArgs(boardTool, { message: 'checked' }), { message: 'checked' });

  const reminder = absentClaudeReportReminder({ name: 'worker', summary: 'Result' });
  const [, inspectTool, view] = reminder.body.match(/\b(FAC_team)\(\{ action: "inspect", name, view: "(\w+)" \}\)/) ?? [];
  assert.equal(inspectTool, 'FAC_team');
  assert.equal(view, 'messages');
  assert.doesNotMatch(reminder.body, /futureaide_inspect_agent|detail=true/);
  assert.deepEqual(validateCurrentToolArgs(inspectTool, { action: 'inspect', name: 'worker', view }),
    { action: 'inspect', name: 'worker', view });
});
