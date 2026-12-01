import assert from 'node:assert/strict';
import { access, readFile } from 'node:fs/promises';
import test from 'node:test';

const read = relative => readFile(new URL(relative, import.meta.url), 'utf8');

test('the default skill documents slim V2.1 subagent tools without DSH bloat and keeps legacy dispatch in its reference', async () => {
  const skill = await read('../skills/futureaide-control/SKILL.md');
  for (const tool of ['run', 'answer', 'list', 'wait', 'board', 'team', 'inspect', 'status']) {
    assert.match(skill, new RegExp('\\bfutureaide_' + tool + '\\b'));
  }
  const compatibility = await read('../skills/futureaide-control/references/legacy-workflows.md');
  for (const tool of [
    'run_agent',
    'create_agent',
    'send_agent',
    'answer_agent',
    'list_agents',
    'wait_agents',
    'board_post',
    'board_read',
    'team',
    'cli_proxy',
    'agent_changes',
    'inspect_agent',
    'cancel_agent',
    'delete_agent',
    'status',
  ]) {
    assert.match(compatibility, new RegExp('\\b' + tool + '\\b'));
  }
  assert.doesNotMatch(skill, /futureaide_spawn_agent|codex_thread_id/);
  assert.doesNotMatch(skill, /\bDSH\b|target:\s*"dsh"/i, 'obsolete DSH instructions must be removed from SKILL.md');
  assert.match(skill, /merge.*taskKey/);
  assert.match(skill, /Follow the user.s existing project workflow/i);
  assert.doesNotMatch(skill, /\u0077\u006f\u0072\u006b-\u0077\u006f\u0072\u006b\u0066\u006c\u006f\u0077|\u56e2\u961f\u914d\u7f6e\.md/i);
  assert.match(skill, /references\/legacy-workflows\.md/);
  assert.match(compatibility, /Old DSH and peers commands return retirement errors/);
});

test('the skill and README explain busy-time mode and delivery by target', async () => {
  const skill = await read('../skills/futureaide-control/SKILL.md');
  assert.match(skill, /busy default is queue/i);
  assert.match(skill, /mode: "urgent"/);
  assert.match(skill, /uncertain outcome, inspect the original operation/i);
  assert.match(skill, /futureaide_answer.*question_id/);
  const readme = await read('../README.md');
  assert.match(readme, /\(REFERENCE\.md\)/);
  const reference = await read('../REFERENCE.md');
  assert.match(reference, /queue.*adds work after current inputs/);
  assert.match(reference, /urgent.*steer.*prioritize/);
  assert.match(reference, /backend may refuse when it cannot verify/i);
  assert.match(reference, /write-outcome-unknown.*original operation/);
});

test('public README links resolve inside the distributable package', async () => {
  const readme = await read('../README.md');
  const root = new URL('../', import.meta.url);
  const links = [...readme.matchAll(/!?\[[^\]]*\]\(([^)]+)\)/g)].map(match => match[1]);
  assert.ok(links.length > 0);
  for (const target of links) {
    if (/^(?:https?:|#)/.test(target)) continue;
    const resolved = new URL(target.split('#')[0], root);
    assert.ok(resolved.href.startsWith(root.href), `Link escapes the package: ${target}`);
    await access(resolved);
  }
});
