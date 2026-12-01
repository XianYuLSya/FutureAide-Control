import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { before, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const plugin = fileURLToPath(new URL('../', import.meta.url));
const harnessDir = path.join(plugin, 'docs', 'project', 'doing', 'v2.5-slim-and-purge', 'E');
const hasInternalHarness = fs.existsSync(path.join(harnessDir, 'suites.mjs'));
const { baselineSha, isolatedEnvironment, runSuite } = hasInternalHarness
  ? await import(pathToFileURL(path.join(harnessDir, 'suites.mjs')).href)
  : {};
const { archive, isHistory, isTestFile, pack, project, run, scannerControls } = hasInternalHarness
  ? await import(pathToFileURL(path.join(harnessDir, 'public-scan.mjs')).href)
  : {};

const privateRoots = [homedir(), process.env.FA_F12_PRIVATE_ROOT, process.env.FA_V25_PRIVATE_ROOT];
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
let scratch, execution, env, repository, prefix, sha, candidate, baseline, candidateFiles;

if (!hasInternalHarness) {
  test('monorepo release-evidence harness', { skip: 'Internal release-evidence harness is omitted from standalone public distribution' }, () => {});
} else {
before(() => {
  const parent = process.env.FA_V25_EVIDENCE_DIR ?? tmpdir();
  scratch = fs.mkdtempSync(path.join(path.resolve(parent), 'fa-v25-'));
  execution = fs.mkdtempSync(path.join(path.resolve(process.env.FA_V25_EXECUTION_TMP ?? tmpdir()), 'fa-'));
  if (process.platform === 'win32') {
    assert.ok(path.join(execution, 'b', 'astra', 'tmp').length <= 94,
      'Choose a shorter test-only FA_V25_EXECUTION_TMP so the frozen long-path fixture can open SQLite.');
  }
  env = isolatedEnvironment(path.join(scratch, 'gate-env'));
  repository = run('git', ['rev-parse', '--show-toplevel'], { cwd: plugin, env }).trim();
  prefix = run('git', ['rev-parse', '--show-prefix'], { cwd: plugin, env }).trim().replace(/\/$/, '');
  assert.equal(prefix, 'plugins/futureaide-control', 'Run in the isolated repository worktree');
  sha = run('git', ['rev-parse', '--verify', 'HEAD^{commit}'], { cwd: plugin, env }).trim();
  assert.match(sha, /^[a-f0-9]{40}$/);
  const checkoutConfig = process.platform === 'win32' ? ['-c', 'core.autocrlf=true'] : [];
  assert.equal(run('git', [...checkoutConfig, 'status', '--porcelain=v1', '--untracked-files=all', '--', prefix], { cwd: repository, env }),
    '', 'Commit plugin changes before generating release evidence');
  // Both snapshots share the same read-only dependency input from this worktree.
  // No install hook or network is involved.
  const dependencies = path.join(plugin, 'node_modules');
  fs.accessSync(path.join(dependencies, '@modelcontextprotocol', 'sdk', 'package.json'));
  candidate = path.join(scratch, 'candidate', prefix);
  baseline = path.join(scratch, 'frozen-夹具', prefix);
  for (const target of [candidate, baseline]) fs.mkdirSync(path.dirname(target), { recursive: true });
  candidateFiles = archive(repository, sha, prefix, candidate, env);
  archive(repository, baselineSha, prefix, baseline, env);
  for (const target of [candidate, baseline]) {
    fs.symlinkSync(dependencies, path.join(target, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
  }
  privateRoots.push(repository, candidate, baseline, plugin, process.env.USERPROFILE);
  console.log('Candidate', sha, 'frozen', baselineSha, 'evidence directory', path.basename(scratch));
});

function record(name, object) {
  fs.writeFileSync(path.join(scratch, name + '.json'), JSON.stringify(object, null, 2) + '\n');
}

function evidenceFile(name) {
  return path.join(candidate, 'docs/project/doing/v2.5-slim-and-purge/E', name);
}

function checkSuites(names, candidateOnly = []) {
  const errors = [];
  const summaries = {};
  for (const [label, cwd] of [['frozen', baseline], ['candidate', candidate]]) {
    const directory = path.join(scratch, 'tap-' + label);
    fs.mkdirSync(directory, { recursive: true });
    summaries[label] = {};
    for (const name of label === 'candidate' ? [...names, ...candidateOnly] : names) {
      try {
        summaries[label][name] = runSuite(name, cwd, directory, {
          baseline: label === 'frozen', execution: path.join(execution, label === 'frozen' ? 'b' : 'c'),
        });
      } catch (error) {
        errors.push(new Error(label + '/' + name + ' failed; see its TAP and receipt', { cause: error }));
      }
    }
  }
  assert.equal(errors.length, 0, errors.map(error => error.message + ': ' + error.cause.message).join('\n'));
  console.log(JSON.stringify(summaries));
}

test('R01 freezes eleven F12 assertions and H01 through H11', () => checkSuites(['f12']));
test('R02 freezes twenty-four Astra regressions', () => checkSuites(['astra']));
test('R03 freezes 143 V2 cases and 42 current headless and process cases', () => checkSuites(['v2', 'headless'], ['scoped']));

test('R04 scans the Git public projection, isolated tests and the actual unpacked npm package', () => {
  const directory = path.join(scratch, 'r04');
  fs.mkdirSync(directory);
  const publicRoot = path.join(directory, 'public');
  const testRoot = path.join(directory, 'tests');
  const history = candidateFiles.filter(isHistory);
  const publicFiles = candidateFiles.filter(file => !isHistory(file));
  const testFiles = publicFiles.filter(isTestFile);
  assert.ok(publicFiles.includes('README.md') && publicFiles.includes('src/mcp-server.mjs'));
  assert.ok(publicFiles.includes('docs/agent-auto-cleanup.md') && testFiles.includes('tests/v25-release-gates.test.mjs'));
  project(candidate, publicRoot, publicFiles);
  project(candidate, testRoot, testFiles);
  const controls = scannerControls(path.join(directory, 'controls'));
  assert.equal(controls.length, 12);
  const { root: packRoot, manifest, digest } = pack(publicRoot, directory, env);
  const approved = JSON.parse(fs.readFileSync(evidenceFile('approved-paths.json'), 'utf8'));
  assert.ok(approved.every(entry => publicFiles.includes(entry.file)), 'Approval names a nonpublic file');
  const scanner = spawnSync(process.execPath, ['--expose-internals',
    evidenceFile('public-scan.mjs')], {
    input: JSON.stringify({ roots: { public: publicRoot, tests: testRoot, package: packRoot },
      options: { approved, privateRoots } }),
    env, encoding: 'utf8', maxBuffer: 16 * 1024 ** 2, timeout: 120000, windowsHide: true,
  });
  assert.ifError(scanner.error);
  assert.equal(scanner.status, 0, 'Public scan could not run: ' + scanner.stderr);
  const results = JSON.parse(scanner.stdout);
  record('r04', { sha, history, controls, package: { version: manifest.version, files: manifest.files.length, digest }, results });
  for (const [name, result] of Object.entries(results)) {
    assert.deepEqual(result.faults, [], name + ' failed privacy scan; see r04.json');
    console.log(name, result.files, 'files', JSON.stringify(result.counts));
  }
});

test('R05 checks the frozen dependency graph and binds the independent-review evidence to this SHA', () => {
  const graphScript = evidenceFile('graph.mjs');
  const result = spawnSync(process.execPath, ['--expose-internals', graphScript, baseline, candidate], {
    env, encoding: 'utf8', maxBuffer: 16 * 1024 ** 2, timeout: 120000, windowsHide: true,
  });
  assert.ifError(result.error);
  assert.ok(result.stdout, 'AST process returned no graph: ' + result.stderr);
  const graph = JSON.parse(result.stdout);
  record('dependency-graph', { sha, baselineSha, ...graph });
  const currentTap = path.join(scratch, 'tap-candidate');
  fs.mkdirSync(currentTap, { recursive: true });
  let worktree, worktreeError;
  try {
    worktree = runSuite('worktree', candidate, currentTap, { execution: path.join(execution, 'c') });
  } catch (error) {
    worktreeError = error;
  }
  const externalSuites = [
    ['H01–H11', 'tests/f12-agent-lifecycle.test.mjs', 'tests/f12-managed-bridge.test.mjs'],
    ['W01–W07 / journaling', 'tests/v25-worktree.test.mjs', 'src/scoped-worktree.mjs'],
    ['D01–D07 / I01–I04', 'tests/v25-retirement.test.mjs', 'scripts/install-plugin.mjs'],
    ['T01–T08 / L01–L05 / N01–N06 / U01–U05', 'tests/v25-surface.test.mjs', 'tests/v25-lifecycle.test.mjs'],
    ['Retained scoped and native assembly', 'tests/scoped-agents.test.mjs',
      'test/codex-caller-model-assembly.test.mjs', 'src/codex-host.mjs'],
    ['Review 1 / 2 / 13', 'tests/codex-answer-delivery.test.mjs', 'tests/v25-worker-exit.test.mjs',
      'tests/v25-managed-reliability.test.mjs'],
    ['Review 3 / 9 / 10 / 11 / 12', 'tests/v25-review-server.test.mjs', 'tests/v25-surface.test.mjs',
      'src/scoped-input.mjs', 'src/mcp-server.mjs', 'src/cli.mjs'],
    ['Review 4 / 5 / 6', 'tests/f12-astra-regressions.test.mjs', 'tests/v25-worktree.test.mjs', 'src/scoped-team.mjs'],
    ['Review 7 / 8', 'tests/v25-retirement.test.mjs', 'tests/roster-store-cas.test.mjs',
      'tests/team-governance-v22.test.mjs', 'src/monitor-handover.mjs'],
  ];
  const sourceAnchors = externalSuites.map(([ids, ...files]) => ({
    ids, files: files.map(file => {
      const bytes = fs.readFileSync(path.join(candidate, file));
      const anchors = bytes.toString('utf8').split(/\r?\n/).flatMap((line, index) =>
        /^(?:test\(['"][A-Z]\d{2} |export async function)/.test(line) ? [index + 1] : []);
      return { file, sha256: sha256(bytes), lines: anchors };
    }),
  }));
  const evidence = {};
  for (const file of ['tap-candidate/f12.tap', 'tap-candidate/astra.tap', 'tap-candidate/v2.tap',
    'tap-candidate/headless.tap', 'tap-candidate/scoped.tap', 'tap-candidate/worktree.tap', 'r04.json', 'dependency-graph.json']) {
    const filename = path.join(scratch, file);
    if (fs.existsSync(filename)) evidence[file] = sha256(fs.readFileSync(filename));
  }
  record('review-input', { sha, baselineSha, sourceAnchors, evidence, worktree,
    worktreePassed: !worktreeError,
    independentReview: 'pending', requiresSameSha: true });
  assert.equal(run('git', ['rev-parse', 'HEAD'], { cwd: repository, env }).trim(), sha);
  assert.ifError(worktreeError);
  assert.equal(graph.baseline.dead.length, 0);
  assert.deepEqual(graph.controls, { 'static-cycle': true, 'dynamic-cycle': true, 'retired-worker': true });
  assert.ok(graph.frozenRetiredEdges.length >= 15, 'Frozen retirement graph was not exercised');
  assert.equal(graph.candidate.dead.length, 0, 'Unresolved local dependency; see dependency-graph.json');
  assert.equal(graph.retiredFiles.length + graph.retiredEdges.length, 0, 'Live retirement edges; see dependency-graph.json');
  assert.equal(graph.candidate.newCycles.length, 0, 'New dependency cycles; see dependency-graph.json');
  assert.equal(result.status, 0);
});
}
