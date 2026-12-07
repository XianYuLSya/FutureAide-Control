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
  for (const tool of ['FAC_new_T', 'FAC_new_A', 'FAC_run', 'FAC_answer', 'FAC_team', 'FAC_ask', 'FAC_report']) {
    assert.match(guidance, new RegExp('\\b' + tool + '\\b'));
  }
  assert.match(skill, /description:\s*调度子代理。/);
  assert.match(skill, /FAC_run\(\{ name, message \}\)/);
  assert.match(skill, /FAC_new_T\(\{ root \}\)/);
  assert.match(skill, /FAC_new_A\(\{ name, message \}\)/);
  assert.match(skill, /同名自动编号，后续用回执里的 `name`/);
  assert.match(skill, /忙时插队打断当前轮/);
  assert.doesNotMatch(guidance, /FAC_say/);
  assert.doesNotMatch(skill, /或/);
  assert.doesNotMatch(skill, /\b(?:status|resume|adopt|priority|kick)\b/);
  assert.match(guidance, /先 `inspect\(view="changes"\)` 审查隔离改动.*合并/);
  assert.match(skill, /FAC_report\(\{ message, final: true \}\)/);
  assert.match(skill, /后台跑一次回执里的 `wakeCmd`/);
  assert.doesNotMatch(skill, /\b(?:tasks|worktree|workdir|baseSha)\b/);
  assert.match(skill, /可另传 `target`\/`model`\/`effort` 直接指定执行端、模型、推理强度/);
  assert.match(guidance, /每个受管 CLI 都须绑定代理端口\/URL，支持显式选择 `direct`/);
  assert.doesNotMatch(skill, /\b(?:role|DSH|role_tier|timeout_minutes)\b|codex_thread_id/i);
});

test('the skill and README explain dispatch, waiting, and recovery', async () => {
  const skill = await read('../skills/futureaide-control/SKILL.md');
  assert.match(skill, /\bwakeCmd\b/);
  assert.match(skill, /\bFAC_ask\b/);
  const readme = await read('../README.md');
  assert.match(readme, /^# FutureAide Control v3\.0\.0$/m);
  assert.match(readme, /FAC_run/);
  assert.match(readme, /FAC_new_T/);
  assert.match(readme, /FAC_new_A/);
  assert.doesNotMatch(readme, /FAC_say/);
  assert.match(readme, /FAC_team/);
  assert.match(readme, /FAC_answer/);
  assert.match(readme, /FAC_ask/);
  assert.match(readme, /FAC_report/);
  assert.match(readme, /delete/);
  assert.match(readme, /\.cmd.*Git Bash/);
  assert.match(readme, /wakeCmd/);
  assert.match(readme, /\(REFERENCE\.md\)/);
  const references = ['../REFERENCE.md', '../skills/futureaide-control/REFERENCE.md'];
  const [rootReference, skillReference] = await Promise.all(references.map(location => readFile(new URL(location, import.meta.url))));
  assert.deepEqual(rootReference, skillReference);
  for (const location of references) {
    const reference = await read(location);
    assert.match(reference, /queue.*新任务排在当前输入之后/);
    assert.match(reference, /urgent.*优先投递/);
    assert.match(reference, /后端无法确认当前轮次能否安全停止时，可以拒绝请求/);
    assert.match(reference, /write-outcome-unknown.*核实原操作，再决定是否重试/);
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
