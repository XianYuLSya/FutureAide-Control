import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { access, readdir, readFile } from 'node:fs/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const read = relative => readFile(new URL(relative, import.meta.url), 'utf8');
const skillDir = new URL('../skills/futureaide-control/', import.meta.url);

test('the default skill is self-contained and gives only common dispatch and callback rules', async () => {
  const skill = await read('../skills/futureaide-control/SKILL.md');
  const files = (await readdir(skillDir)).sort();
  const reference = skill.match(/\]\((?:\.\/)?(REFERENCE\.md)\)/)?.[1];
  assert.deepEqual(files, reference ? ['REFERENCE.md', 'SKILL.md'] : ['SKILL.md']);
  const guidance = reference ? skill + '\n' + await read('../skills/futureaide-control/REFERENCE.md') : skill;
  for (const tool of ['run', 'answer', 'list', 'wait', 'board', 'team', 'inspect', 'status']) {
    assert.match(guidance, new RegExp('\\bfutureaide_' + tool + '\\b'));
  }
  assert.match(skill, /explicit.*name.*nonempty.*message/i);
  assert.match(guidance, /same name[\s\S]*distinct names/i);
  assert.match(guidance, /action: "merge".*name|`merge`.*`name`/);
  assert.match(skill, /report_parent\b/);
  assert.match(guidance, /report_parent.*final: true/);
  assert.doesNotMatch(skill, /\b(?:role|DSH|role_tier|timeout_minutes)\b|codex_thread_id/i);
});

test('the skill and README explain dispatch, waiting, and recovery', async () => {
  const skill = await read('../skills/futureaide-control/SKILL.md');
  assert.match(skill, /\bwakeCmd\b/);
  assert.match(skill, /\bask_parent\b/);
  const readme = await read('../README.md');
  assert.match(readme, /^# FutureAide Control v2\.7\.1$/m);
  assert.match(readme, /futureaide_run.*name.*message/);
  assert.match(readme, /\.cmd.*Git Bash/);
  assert.match(readme, /`wakeCmd` in the background.*final reports, questions, and failures/);
  assert.match(readme, /45 seconds.*futureaide_wait\(\{\}\).*once.*still pending.*wakeCmd/);
  assert.match(readme, /report_parent.*final: false.*report_parent.*final: true/);
  assert.match(readme, /board mentions.*active siblings with the same parent/);
  assert.match(readme, /\(REFERENCE\.md\)/);
  const references = ['../REFERENCE.md'];
  if ((await readdir(skillDir)).includes('REFERENCE.md')) references.push('../skills/futureaide-control/REFERENCE.md');
  for (const location of references) {
    const reference = await read(location);
    assert.match(reference, /queue.*adds work after current inputs/);
    assert.match(reference, /urgent.*prioritizes/);
    assert.match(reference, /backend may refuse when it cannot verify/i);
    assert.match(reference, /write-outcome-unknown.*original operation/);
  }

  const impactScript = fileURLToPath(new URL('../scripts/test-impact-map.mjs', import.meta.url));
  const options = { encoding: 'utf8', timeout: 10000, windowsHide: true };
  assert.match(readme, /npm run test:core/);
  assert.match(readme, /node scripts\/test-impact-map\.mjs --run src\/scoped-wait\.mjs src\/scoped-reports\.mjs/);
  const mapped = spawnSync(process.execPath, [impactScript,
    'plugins/futureaide-control/src/scoped-wait.mjs', 'src\\scoped-reports.mjs', './src/scoped-wait.mjs',
    'src/scoped-input.mjs'], options);
  assert.ifError(mapped.error);
  assert.equal(mapped.status, 0, mapped.stderr);
  assert.equal(mapped.stdout.trim(), 'node --expose-internals --test --test-concurrency=2 '
    + 'tests/input-mode-inspect.test.mjs tests/report-contract.test.mjs tests/v23-surface-and-docs.test.mjs '
    + 'tests/v25-managed-reliability.test.mjs tests/v270-members.test.mjs tests/v270-wait-runtime.test.mjs '
    + 'tests/v271-name-presets.test.mjs tests/v271-worktree-ff-merge.test.mjs tests/v271-worktree-guard-and-kick.test.mjs');
  const unmapped = spawnSync(process.execPath, [impactScript, '--run', 'src/scoped-wait.mjs', 'src/unknown.mjs'], options);
  assert.ifError(unmapped.error);
  assert.equal(unmapped.status, 1);
  assert.equal(unmapped.stderr.trim(), 'No focused test mapping for: src/unknown.mjs');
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
