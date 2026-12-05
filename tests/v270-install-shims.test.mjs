import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { installCliShims } from '../scripts/install-plugin.mjs';

const windows = process.platform === 'win32';

test('S01 installed launchers forward the same arguments and status from Node in shell and native Windows', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'fa-shims-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const home = path.join(root, 'home');
  const sourceRoot = path.join(root, "runtime Ci \u4e2d 'quote %kept%");
  const binDir = path.join(home, 'bin \u4e2d');
  const configFile = path.join(root, "config \u4e2d '%kept%.json");
  const customConfig = path.join(root, 'override \u4e2d.json');
  const nodeExecutable = path.join(sourceRoot, path.basename(process.execPath));
  await mkdir(path.join(sourceRoot, 'src'), { recursive: true });
  await mkdir(home);
  await copyFile(process.execPath, nodeExecutable);
  await writeFile(path.join(sourceRoot, 'src', 'cli.mjs'), [
    'console.log(JSON.stringify({ config: process.env.FUTUREAIDE_CONFIG, executable: process.execPath,',
    '  args: process.argv.slice(2), warnings: process.execArgv.includes("--no-warnings") }));',
    'process.exitCode = Number(process.argv.at(-1));',
  ].join('\n'));

  const installed = await installCliShims({ sourceRoot, binDir, configFile, nodeExecutable });
  const names = ['fac', 'fac-wait', 'futureaide', 'futureaide-wait'];
  const expectedFiles = [...names, ...(windows ? names.map(name => name + '.cmd') : [])].sort();
  assert.deepEqual(installed.files.map(file => path.basename(file)).sort(), expectedFiles);
  const vars = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(?:PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC)$/i.test(key)));
  const env = {
    ...vars, PATH: binDir + path.delimiter + process.env.PATH,
    HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, XDG_CONFIG_HOME: home,
    TEMP: root, TMP: root, TMPDIR: root, CODEX_HOME: path.join(home, '.codex'),
    CLAUDE_CONFIG_DIR: path.join(home, '.claude'), GEMINI_CLI_HOME: home, AGY_HOME: path.join(home, '.agy'),
    FUTUREAIDE_TEST_ADMISSION_BASE: root,
  };
  const args = ['--names', 'one/\u4e2d\u6587 with space', '/slash-prefix', "one'quote", 'two"quotes', '', 'folder\\', '19'];
  let shell = 'sh';
  if (windows) {
    const where = spawnSync('where.exe', ['git.exe'], { env, encoding: 'utf8', timeout: 10000, windowsHide: true });
    assert.equal(where.status, 0, where.stderr);
    shell = path.resolve(path.dirname(where.stdout.split(/\r?\n/)[0]), '..', 'bin', 'bash.exe');
  }
  for (const name of names) {
    const prefix = name.endsWith('-wait') ? ['wait'] : [];
    const expectedConfig = prefix.length ? customConfig : configFile;
    const runEnv = { ...env, ...(prefix.length ? { FUTUREAIDE_CONFIG: customConfig } : {}) };
    const options = { env: runEnv, cwd: root, encoding: 'utf8', timeout: 15000, windowsHide: true };
    const expected = { config: expectedConfig, executable: nodeExecutable, args: [...prefix, ...args], warnings: true };
    const sh = await readFile(path.join(binDir, name), 'utf8');
    assert.ok(sh.startsWith('#!') && !sh.includes('\r') && sh.includes('\nexec '));
    const shellQuote = value => "'" + value.replaceAll("'", "'\\''") + "'";
    const posix = spawnSync(shell, [...(windows ? ['--noprofile', '--norc'] : []), '-s'], {
      ...options, input: 'exec ' + [name, ...args].map(shellQuote).join(' ') + '\n',
    });
    assert.ifError(posix.error);
    assert.equal(posix.stderr, '');
    assert.equal(posix.status, 19, posix.stdout);
    assert.deepEqual(JSON.parse(posix.stdout), expected);
    if (windows) {
      const shim = path.join(binDir, name + '.cmd');
      const batch = await readFile(shim, 'utf8');
      assert.match(batch, /"%futureaide_node%" --no-warnings "%futureaide_cli%"/);
      assert.doesNotMatch(batch, /powershell|\.ps1/i);
      const quote = arg => '"' + arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1') + '"';
      const command = '"' + [shim, ...args].map(quote).join(' ') + '"';
      const cmd = spawnSync(process.env.ComSpec, ['/d', '/s', '/c', command],
        { ...options, windowsVerbatimArguments: true });
      assert.ifError(cmd.error);
      assert.equal(cmd.stderr, '');
      assert.equal(cmd.status, 19, cmd.stdout);
      assert.deepEqual(JSON.parse(cmd.stdout), expected);
    }
  }
});
