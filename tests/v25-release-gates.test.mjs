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
const pluginPrefix = 'plugins/futureaide-control';
const evidencePrefix = 'fa-v25-';
let scratch, execution, env, repository, prefix, sha, candidate, baseline, candidateFiles;

function evidenceLayout(root) {
  const r04 = path.join(root, 'r04');
  return {
    candidate: path.join(root, 'candidate', pluginPrefix),
    baseline: path.join(root, 'frozen-夹具', pluginPrefix),
    r04,
    publicRoot: path.join(r04, 'public'),
  };
}

function windowsGateDirectories(executionParent, evidenceParent) {
  const hint = 'Set FA_V25_EXECUTION_TMP and FA_V25_EVIDENCE_DIR to short, existing directories on a non-system drive.';
  let executionRoot, evidenceRoot, executionVolume, evidenceVolume, systemVolume;
  try {
    const systemRoot = path.parse(process.env.SystemRoot).root;
    executionRoot = fs.realpathSync.native(executionParent);
    evidenceRoot = fs.realpathSync.native(evidenceParent);
    systemVolume = fs.lstatSync(systemRoot, { bigint: true }).dev;
    const volume = directory => {
      const info = fs.statSync(directory, { bigint: true });
      if (!info.isDirectory()) throw new Error('Expected a directory.');
      return info.dev;
    };
    executionVolume = volume(executionRoot);
    evidenceVolume = volume(evidenceRoot);
  } catch (cause) {
    throw new Error('Windows release-gate directories could not be resolved. ' + hint, { cause });
  }
  const installerDrive = directory => path.parse(directory).root.slice(0, 2).toLowerCase() === 'c:';
  assert.ok(executionVolume !== systemVolume && evidenceVolume !== systemVolume
    && !installerDrive(executionRoot) && !installerDrive(evidenceRoot),
    'Windows release gates require a real cross-volume junction to the system drive and the installer requires a non-C: package. ' + hint);
  // mkdtemp adds six characters to the prefix. R02 opens SQLite under this path.
  assert.ok(path.join(executionRoot, 'fa-XXXXXX', 'b', 'astra', 'tmp').length <= 94,
    'Windows release-gate execution path exceeds the frozen SQLite fixture budget. ' + hint);
  const layout = evidenceLayout(path.join(evidenceRoot, evidencePrefix + 'XXXXXX'));
  // The suites run with each export as their cwd.
  // R04 uses publicRoot for npm pack and passes unpacked to tar -C.
  const longestCwd = Math.max(...[layout.candidate, layout.baseline, layout.publicRoot, path.join(layout.r04, 'unpacked')]
    .map(directory => directory.length));
  // Win32 working directories need space for the trailing separator and terminating NUL.
  const cwdLimit = 260 - 2;
  assert.ok(longestCwd <= cwdLimit,
    `Windows release-gate evidence working directory is ${longestCwd} characters. The limit is ${cwdLimit}. ` + hint);
  // The frozen R03 fixtures create directories under the export, even with a short execution TMP.
  // team-board.test.mjs and scoped-mcp.test.mjs also reserve their full mkdtemp suffixes.
  const frozenFixtureLength = Math.max(...[
    path.join(layout.baseline, '.runtime', 'tests', 'install-XXXXXX'),
    path.join(layout.baseline, '.runtime', 'tests', 'board-devpage-XXXXXX'),
    path.join(layout.baseline, 'clean', 'scoped-mcp-tests', 'run-XXXXXX'),
  ].map(directory => directory.length));
  // Windows mkdtemp uses the Win32 directory budget with room for an 8.3 name and NUL.
  const fixtureLimit = 260 - 12 - 1;
  assert.ok(frozenFixtureLength <= fixtureLimit,
    `Windows release-gate evidence fixture directory is ${frozenFixtureLength} characters. The limit is ${fixtureLimit}. ` + hint);
  return [executionRoot, evidenceRoot];
}

if (!hasInternalHarness) {
  test('monorepo release-evidence harness', { skip: 'Internal release-evidence harness is omitted from standalone public distribution' }, () => {});
} else {
before(() => {
  let executionParent = path.resolve(process.env.FA_V25_EXECUTION_TMP ?? tmpdir());
  let evidenceParent = path.resolve(process.env.FA_V25_EVIDENCE_DIR ?? tmpdir());
  if (process.platform === 'win32') {
    [executionParent, evidenceParent] = windowsGateDirectories(executionParent, evidenceParent);
  }
  scratch = fs.mkdtempSync(path.join(evidenceParent, evidencePrefix));
  execution = fs.mkdtempSync(path.join(executionParent, 'fa-'));
  env = isolatedEnvironment(path.join(scratch, 'gate-env'));
  repository = run('git', ['rev-parse', '--show-toplevel'], { cwd: plugin, env }).trim();
  prefix = run('git', ['rev-parse', '--show-prefix'], { cwd: plugin, env }).trim().replace(/\/$/, '');
  assert.equal(prefix, pluginPrefix, 'Run in the isolated repository worktree');
  sha = run('git', ['rev-parse', '--verify', 'HEAD^{commit}'], { cwd: plugin, env }).trim();
  assert.match(sha, /^[a-f0-9]{40}$/);
  const checkoutConfig = process.platform === 'win32' ? ['-c', 'core.autocrlf=true'] : [];
  assert.equal(run('git', [...checkoutConfig, 'status', '--porcelain=v1', '--untracked-files=all', '--', prefix], { cwd: repository, env }),
    '', 'Commit plugin changes before generating release evidence');
  // Both snapshots share the same read-only dependency input from this worktree.
  // No install hook or network is involved.
  const dependencies = path.join(plugin, 'node_modules');
  fs.accessSync(path.join(dependencies, '@modelcontextprotocol', 'sdk', 'package.json'));
  ({ candidate, baseline } = evidenceLayout(scratch));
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
test('R03 freezes 143 historical V2 cases, 153 candidate V2 cases, 42 historical headless cases, and 46 candidate headless cases',
  () => checkSuites(['v2', 'headless'], ['scoped']));

test('R04 scans the Git public projection, isolated tests and the actual unpacked npm package', () => {
  const { r04: directory, publicRoot } = evidenceLayout(scratch);
  fs.mkdirSync(directory);
  const testRoot = path.join(directory, 'tests');
  const history = candidateFiles.filter(isHistory);
  const publicFiles = candidateFiles.filter(file => !isHistory(file));
  const testFiles = publicFiles.filter(isTestFile);
  assert.ok(publicFiles.includes('README.md') && publicFiles.includes('src/mcp-server.mjs'));
  assert.ok(publicFiles.includes('docs/agent-auto-cleanup.md') && testFiles.includes('tests/v25-release-gates.test.mjs'));
  const skill = 'skills/futureaide-control/SKILL.md';
  const skillReference = 'skills/futureaide-control/REFERENCE.md';
  assert.deepEqual(publicFiles.filter(file => file.startsWith('skills/')), [skillReference, skill]);
  assert.deepEqual(fs.readFileSync(path.join(candidate, skillReference)), fs.readFileSync(path.join(candidate, 'REFERENCE.md')));
  project(candidate, publicRoot, publicFiles);
  project(candidate, testRoot, testFiles);
  const controls = scannerControls(path.join(directory, 'controls'));
  assert.equal(controls.length, 12);
  const { root: packRoot, manifest, digest } = pack(publicRoot, directory, env);
  const packagePaths = new Set(['.claude-plugin/plugin.json', '.codex-plugin/plugin.json', '.mcp.json',
    'CHANGELOG.md', 'LICENSE', 'README.md', 'REFERENCE.md', 'THIRD_PARTY_NOTICES.md',
    'docs/agent-auto-cleanup.md', 'install.ps1', 'package.json', 'recover.cmd', skillReference, skill]);
  for (const file of packagePaths) assert.ok(publicFiles.includes(file), file);
  assert.deepEqual(manifest.files.map(entry => entry.path).sort(),
    publicFiles.filter(file => packagePaths.has(file) || /^(assets|fixtures|scripts|src)\//.test(file)).sort(),
    'The actual npm archive must contain exactly the approved distribution files');
  const readJson = (root, file) => JSON.parse(fs.readFileSync(path.join(root, file), 'utf8'));
  assert.equal(manifest.version, '3.0.0');
  for (const file of ['package.json', '.codex-plugin/plugin.json', '.claude-plugin/plugin.json']) {
    assert.equal(readJson(packRoot, file).version, manifest.version, file);
  }
  const lock = readJson(publicRoot, 'package-lock.json');
  assert.equal(lock.version, manifest.version);
  assert.equal(lock.packages[''].version, manifest.version);
  assert.equal(readJson(packRoot, '.mcp.json').mcpServers.futureaide.tool_timeout_sec, 300);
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
  const suites = {};
  const suiteErrors = [];
  for (const name of ['worktree', 'installShims']) {
    try {
      suites[name] = runSuite(name, candidate, currentTap, { execution: path.join(execution, 'c') });
    } catch (error) {
      suiteErrors.push(new Error(name, { cause: error }));
    }
  }
  const externalSuites = [
    ['H01–H11', 'tests/f12-agent-lifecycle.test.mjs', 'tests/f12-managed-bridge.test.mjs'],
    ['W01–W07 / journaling', 'tests/v25-worktree.test.mjs', 'src/scoped-worktree.mjs'],
    ['D01–D07 / I01–I04', 'tests/v25-retirement.test.mjs', 'scripts/install-plugin.mjs'],
    ['v2.7 installed CLI launchers', 'tests/v270-install-shims.test.mjs', 'scripts/install-plugin.mjs', '.mcp.json'],
    ['v2.7 stall waiting and visible models', 'tests/v270-stall-waiting.test.mjs', 'tests/v270-visible-models.test.mjs',
      'tests/v270-pre-release-fixes.test.mjs', 'tests/v270-members.test.mjs', 'tests/v270-tool-surface.test.mjs',
      'test/process-cage-priority.test.mjs', 'src/wait-invocation.mjs', 'src/scoped-projections.mjs'],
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
    'tap-candidate/headless.tap', 'tap-candidate/scoped.tap', 'tap-candidate/worktree.tap',
    'tap-candidate/installShims.tap', 'r04.json', 'dependency-graph.json']) {
    const filename = path.join(scratch, file);
    if (fs.existsSync(filename)) evidence[file] = sha256(fs.readFileSync(filename));
  }
  record('review-input', { sha, baselineSha, sourceAnchors, evidence, suites,
    worktree: suites.worktree, worktreePassed: Object.hasOwn(suites, 'worktree'),
    independentReview: 'pending', requiresSameSha: true });
  assert.equal(run('git', ['rev-parse', 'HEAD'], { cwd: repository, env }).trim(), sha);
  assert.equal(suiteErrors.length, 0, suiteErrors.map(error => error.message + ': ' + error.cause.message).join('\n'));
  assert.equal(graph.baseline.dead.length, 0);
  assert.deepEqual(graph.controls, { 'static-cycle': true, 'dynamic-cycle': true, 'retired-worker': true });
  assert.ok(graph.frozenRetiredEdges.length >= 15, 'Frozen retirement graph was not exercised');
  assert.equal(graph.candidate.dead.length, 0, 'Unresolved local dependency; see dependency-graph.json');
  assert.equal(graph.retiredFiles.length + graph.retiredEdges.length, 0, 'Live retirement edges; see dependency-graph.json');
  assert.equal(graph.candidate.newCycles.length, 0, 'New dependency cycles; see dependency-graph.json');
  assert.equal(result.status, 0);
});
}
