import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { after } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { readAgyTurn } from '../src/agy-cli-runner.mjs';
import { readClaudeTurn } from '../src/claude-cli-runner.mjs';
import { readCodexTurn } from '../src/codex-cli-runner.mjs';
import { FALLBACK_PROXY_ENV_KEY, TARGET_ENV_KEYS } from '../src/cli-proxy.mjs';
import { checkWorkerCapacity, getWorkerCapacitySnapshot, queryWin32ProcessInfo, reserveWorkerSlot,
  spawnHeadlessWorker, spawnWin32Monitor, workerExclusiveWaitMs } from '../src/process-cage.mjs';
import { monitorSpawn } from '../src/shared-monitor.mjs';

const windows = { skip: process.platform !== 'win32', timeout: 30000 };
const moduleUrl = name => JSON.stringify(new URL('../src/' + name + '.mjs', import.meta.url).href);
const readJson = async file => JSON.parse(await readFile(file, 'utf8'));
const admissionParent = process.env.FUTUREAIDE_TEST_ADMISSION_BASE || tmpdir();
await mkdir(admissionParent, { recursive: true });
const admissionBase = await mkdtemp(path.join(admissionParent, 'v271-admission-'));
process.env.FUTUREAIDE_TEST_ADMISSION_BASE = admissionBase;
after(() => rm(admissionBase, { recursive: true, force: true }));

async function eventually(read, label, timeoutMs = 7000) {
  const deadline = performance.now() + timeoutMs;
  do {
    const result = await read().catch(error => {
      if (error.code === 'ENOENT' || error instanceof SyntaxError) return undefined;
      throw error;
    });
    if (result) return result;
    await delay(30);
  } while (performance.now() < deadline);
  assert.fail('Timed out waiting for ' + label);
}

test('monitor spawn keeps the injected spawn contract and rejects a managed worker', async () => {
  const lease = 'monitor-' + randomUUID();
  const child = new EventEmitter();
  child.pid = 1234;
  let unref = false;
  child.unref = () => { unref = true; };
  const configFile = path.resolve('fixture config.json');
  const spawnProcess = (exe, args, options) => {
    assert.equal(exe, process.execPath);
    assert.equal(path.basename(args[0]), 'scoped-worker.mjs');
    assert.deepEqual(args.slice(1), ['--config', configFile, '--lease', lease, '--profile', 'fixture']);
    assert.deepEqual(options, { detached: true, stdio: 'ignore', windowsHide: true,
      env: { NO_PROXY: '127.0.0.1,localhost,::1', KEEP: 'yes' } });
    return child;
  };
  const started = monitorSpawn(configFile, lease, { spawnProcess, config: { profile: 'fixture' },
    env: { HTTPS_PROXY: 'unused', KEEP: 'yes' } });
  child.emit('spawn');
  assert.equal(await started, 1234);
  assert.equal(unref, true);
  assert.throws(() => monitorSpawn(configFile, lease, { spawnProcess,
    env: { FUTUREAIDE_MANAGED_CLI: '1' } }), /Only the host/);
});

test('the exclusive wait override can only shorten the 15 second ceiling', () => {
  for (const value of [undefined, '0', '-1', '1.5', '15000', '15001', '600000']) {
    assert.equal(workerExclusiveWaitMs(value), 15000);
  }
  assert.equal(workerExclusiveWaitMs('1'), 1);
  assert.equal(workerExclusiveWaitMs('900'), 900);
});

test('a brokered monitor cannot launch another monitor', async () => {
  const lease = 'monitor-' + randomUUID();
  const env = { FUTUREAIDE_MONITOR_BROKERED: '1' };
  const denied = { code: 'monitor-broker-recursion' };
  assert.throws(() => monitorSpawn('fixture.json', lease, { env, spawnProcess: assert.fail }), denied);
  await assert.rejects(spawnWin32Monitor(['scoped-worker.mjs'], env, { invokeWmi: assert.fail }), denied);

  const previous = process.env.FUTUREAIDE_MONITOR_BROKERED;
  process.env.FUTUREAIDE_MONITOR_BROKERED = '1';
  try {
    await assert.rejects(spawnWin32Monitor(['scoped-worker.mjs'], {}, { invokeWmi: assert.fail }), denied);
  } finally {
    if (previous === undefined) delete process.env.FUTUREAIDE_MONITOR_BROKERED;
    else process.env.FUTUREAIDE_MONITOR_BROKERED = previous;
  }
});

test('Windows monitor launch rejects case-insensitive duplicate application keys', windows, async () => {
  await assert.rejects(monitorSpawn(path.join(admissionBase, 'fixture.json'), 'monitor-' + randomUUID(), {
    env: { FUTUREAIDE_CODEX_FALLBACK_HOMES: 'first', futureaide_codex_fallback_homes: 'second' },
    invokeWmi: assert.fail,
  }), /Invalid monitor launch arguments or environment/);
});

// This Job forbids breakaway and closes its fixture descendants if the wrapper dies.
const hostJob = String.raw`
using System;
using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
public static class TestJob {
  [StructLayout(LayoutKind.Sequential)]
  private struct Basic {
    public long processTime, jobTime;
    public uint flags;
    public UIntPtr min, max;
    public uint active;
    public UIntPtr affinity;
    public uint priority, scheduling;
  }
  [StructLayout(LayoutKind.Sequential)]
  private struct Extended {
    public Basic basic;
    public ulong read, write, other, readBytes, writeBytes, otherBytes;
    public UIntPtr processMemory, jobMemory, peakProcess, peakJob;
  }
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  private static extern IntPtr CreateJobObject(IntPtr attributes, string name);
  [DllImport("kernel32.dll", SetLastError=true)]
  private static extern bool SetInformationJobObject(IntPtr job, int kind, ref Extended value, int size);
  [DllImport("kernel32.dll", SetLastError=true)]
  private static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport("kernel32.dll")]
  private static extern IntPtr GetCurrentProcess();
  private static void Join(string jobName, uint flags) {
    IntPtr process = GetCurrentProcess();
    IntPtr job = CreateJobObject(IntPtr.Zero, jobName);
    Extended info = new Extended();
    info.basic.flags = flags;
    if (job == IntPtr.Zero || !SetInformationJobObject(job, 9, ref info, Marshal.SizeOf(info))
        || !AssignProcessToJobObject(job, process)) throw new Win32Exception();
  }
  public static int Run(string jobName, string exe, string script, uint flags) {
    // Silent breakaway leaves the inner Job, so give this fixture a restricted
    // ancestor even when the test runner itself is outside a Job.
    if (flags == 0x1800) Join(jobName + ".Outer", 0x2000);
    Join(jobName, flags);
    var start = new ProcessStartInfo(exe, "\"" + script + "\"");
    start.UseShellExecute = false;
    start.CreateNoWindow = true;
    start.WindowStyle = ProcessWindowStyle.Hidden;
    start.RedirectStandardOutput = true;
    start.RedirectStandardError = true;
    using (Process child = Process.Start(start)) {
      var stdout = child.StandardOutput.ReadToEndAsync();
      var stderr = child.StandardError.ReadToEndAsync();
      child.WaitForExit();
      Console.Write(stdout.Result);
      Console.Error.Write(stderr.Result);
      return child.ExitCode;
    }
  }
}
`;

const hiddenPowerShell = script => [
  '-NoLogo', '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden',
  '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64'),
];
const powershell = () => path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

async function runHostFixture(script, env, flags = 0x2000) {
  const argv = hiddenPowerShell(`
    $ErrorActionPreference = 'Stop'
    $ProgressPreference = 'SilentlyContinue'
    Add-Type -TypeDefinition @'
${hostJob}
'@
    exit [TestJob]::Run($env:FA_TEST_JOB, $env:FA_TEST_NODE, $env:FA_TEST_SCRIPT, [uint32]$env:FA_TEST_FLAGS)
  `);
  try {
    return await promisify(execFile)(powershell(), argv, {
      cwd: path.dirname(script), windowsHide: true, timeout: 28000, env: {
        ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^FUTUREAIDE_/i.test(key))), ...env,
        FA_TEST_JOB: 'Local\\FutureAide.TestHost.' + randomUUID(),
        FA_TEST_NODE: process.execPath, FA_TEST_SCRIPT: script, FA_TEST_FLAGS: String(flags),
      },
    });
  } catch (error) {
    throw new Error([error.stdout?.trim(), error.stderr?.trim()].filter(Boolean).join('\n')
      || 'The restricted Job fixture stopped before reporting a result.');
  }
}

async function availablePort() {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return port;
}

for (const scenario of ['ready', 'benign', 'unavailable', 'expired lease', 'still in Job', 'bad binding']) {
  test('restricted Windows host monitor startup: ' + scenario, windows, async t => {
    const root = await mkdtemp(path.join(tmpdir(), 'v271-monitor-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const stateDirectory = path.join(root, 'state');
    const configFile = path.join(root, 'config with spaces.json');
    const cli = path.join(root, 'cli.mjs');
    const workerProof = path.join(root, 'caged-run.json');
    const workerExit = path.join(root, 'caged-run-exit');
    const proxy = Object.fromEntries([FALLBACK_PROXY_ENV_KEY, ...new Set(Object.values(TARGET_ENV_KEYS).flat())]
      .map((key, i) => [key, key.endsWith('_PORT') ? String(21000 + i) : 'direct']));
    const applicationEnv = {
      ...proxy,
      AGY_CLI: cli, CLAUDE_CLI: path.join(root, 'claude-fixture'), CODEX_CLI: path.join(root, 'codex-fixture'),
      OPENAI_API_KEY: 'offline-fixture-key',
      FUTUREAIDE_CODEX_SERVICE_TIER: 'priority',
      FUTUREAIDE_CODEX_FALLBACK_HOMES: JSON.stringify([path.join(root, 'codex-\u5907\u7528')]),
      FUTUREAIDE_DISABLE_PROCESS_CAGE: '0',
    };
    if (scenario === 'ready' || scenario === 'benign') {
      await writeFile(cli, `
        import { access, writeFile } from 'node:fs/promises';
        import { setTimeout as delay } from 'node:timers/promises';
        if (process.argv.includes('--version')) console.log('1.0.0');
        else if (process.argv.includes('models')) console.log('gemini-4-flash\\tGemini 4 Flash');
        else {
          await writeFile(${JSON.stringify(workerProof)}, JSON.stringify({ workerPid: process.ppid,
            directory: process.env.FUTUREAIDE_TURN_DIR, brokered: process.env.FUTUREAIDE_MONITOR_BROKERED,
            app: Object.fromEntries(${JSON.stringify(Object.keys(applicationEnv))}.map(key => [key, process.env[key]])),
            admissionBase: process.env.FUTUREAIDE_TEST_ADMISSION_BASE, systemRoot: process.env.SystemRoot,
            startup: process.env.FUTUREAIDE_MONITOR_STARTUP }));
          const deadline = performance.now() + 10000;
          while (performance.now() < deadline
            && !await access(${JSON.stringify(workerExit)}).then(() => true, () => false)) await delay(25);
          console.log(JSON.stringify({ type: 'result', status: 'success' }));
        }
      `);
    }
    await writeFile(configFile, JSON.stringify({ workspace: root, maxGlobalRunning: 93, cliRoutes: { 'agy-cli': 'direct' } }));
    const port = await availablePort();
    const script = path.join(root, 'launch.mjs');
    await writeFile(script, `
      import assert from 'node:assert/strict';
      import childProcess, { execFile, spawn } from 'node:child_process';
      import { once } from 'node:events';
      import { request } from 'node:http';
      import { createConnection } from 'node:net';
      import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
      import { watch } from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      import { DatabaseSync } from 'node:sqlite';
      import { setTimeout as delay } from 'node:timers/promises';
      import { promisify } from 'node:util';
      import { RosterStore } from ${moduleUrl('roster-store')};
      import { ensureWin32Helper, queryWin32ProcessInfo, queryWin32WorkerJob } from ${moduleUrl('process-cage')};
      import { readReportStatus, reportUrl } from ${moduleUrl('report-endpoint')};
      import { currentContractHeaders } from ${moduleUrl('tool-contract')};
      import { ANTIGRAVITY_CALLER_TOKEN_FILENAME } from ${moduleUrl('claude-report-server')};
      import path from 'node:path';
      import { ensureSharedMonitor, monitorProcess, MONITOR_LEASE, MONITOR_PROCESS_LEASE, MONITOR_READY_LEASE } from ${moduleUrl('shared-monitor')};
      const config = { configFile: ${JSON.stringify(configFile)}, stateDirectory: ${JSON.stringify(stateDirectory)} };
      const store = new RosterStore(${JSON.stringify(path.join(stateDirectory, 'roster.sqlite'))});
      const workspace = ${JSON.stringify(root)};
      const app = ${JSON.stringify(applicationEnv)};
      const genericProxy = { HTTP_PROXY: 'http://127.0.0.1:21998', HTTPS_PROXY: 'http://127.0.0.1:21999',
        ALL_PROXY: 'http://127.0.0.1:22000', NO_PROXY: 'fixture.invalid' };
      // A plain object retains both inherited http_proxy and fixture HTTP_PROXY.
      // Replace each fixture key using the host's case-insensitive semantics.
      const env = { ...process.env };
      for (const key of Object.keys(env)) {
        if (Object.hasOwn(genericProxy, key.toUpperCase()) || Object.hasOwn(app, key.toUpperCase())) delete env[key];
      }
      Object.assign(env, app, genericProxy, { FUTUREAIDE_REPORT_PORT: '${port}' });
      delete env.FUTUREAIDE_CODEX_FALLBACK_HOMES;
      env.futureaide_codex_fallback_homes = app.FUTUREAIDE_CODEX_FALLBACK_HOMES;
      const monitorKeys = [MONITOR_LEASE, MONITOR_READY_LEASE, MONITOR_PROCESS_LEASE];
      const scenario = ${JSON.stringify(scenario)};
      const waitFor = ${eventually.toString()};
      assert.equal(await ensureWin32Helper({ cachedOnly: true }), null);
      const launchArtifact = name => /^(?:FutureAide[.]MonitorLaunch|monitor-launch-|monitor-probe-)/i.test(path.basename(name ?? ''));
      async function noLaunchFiles() {
        for (const base of [process.env.TEMP, process.env.FUTUREAIDE_TEST_ADMISSION_BASE]) {
          assert.deepEqual((await readdir(base, { recursive: true })).filter(launchArtifact), []);
        }
      }

      if (scenario === 'expired lease') {
        const old = 'monitor-00000000-0000-4000-8000-000000000000';
        const barrier = path.join(workspace, 'start-race');
        const release = path.join(workspace, 'release-race');
        const id = process.argv[2];
        if (id) {
          const claim = store.claimLease.bind(store);
          let claims = 0;
          store.claimLease = (...args) => { if (args[0] === MONITOR_LEASE) claims++; return claim(...args); };
          try {
            await writeFile(path.join(workspace, 'contender-' + id), 'ready');
            await waitFor(() => readFile(barrier, 'utf8'), 'race barrier');
            assert.equal(await ensureSharedMonitor(config, store, { env, invokeWmi: async (_args, { launch }) => {
              await writeFile(path.join(workspace, 'wmi-' + id), 'starting');
              const started = await launch();
              await writeFile(path.join(workspace, 'started-' + id), 'started');
              await waitFor(() => readFile(release, 'utf8'), 'release to claim the lease');
              return started;
            } }), true);
            await writeFile(path.join(workspace, 'claims-' + id), String(claims));
          } finally { store.close(); }
          process.exit(0);
        }
        assert.equal(store.claimLease(MONITOR_LEASE, old, -1), true);
        const contenders = ['1', '2'].map(id => spawn(process.execPath, [process.argv[1], id], {
          windowsHide: true, stdio: 'inherit', env,
        }));
        const exited = contenders.map(child => once(child, 'close'));
        let holder;
        let identity;
        try {
          await waitFor(() => readFile(path.join(workspace, 'contender-1'), 'utf8'), 'first host');
          await waitFor(() => readFile(path.join(workspace, 'contender-2'), 'utf8'), 'second host');
          await writeFile(barrier, 'start');
          await waitFor(async () => (await readdir(workspace)).some(name => name.startsWith('started-')), 'one WMI contender', 14000);
          const pending = store.lease(MONITOR_LEASE);
          assert.equal(pending.holder, old);
          assert.ok(pending.expires <= Date.now());
          assert.equal([...store.leases(monitorKeys)].length, 1);
          assert.equal((await readdir(workspace)).filter(name => name.startsWith('wmi-')).length, 1);
          await writeFile(release, 'claim');
          assert.deepEqual(await Promise.all(exited), [[0, null], [0, null]]);
          const claimCounts = await Promise.all(['1', '2'].map(id => readFile(path.join(workspace, 'claims-' + id), 'utf8')));
          assert.deepEqual(claimCounts.sort(), ['0', '1']);
          assert.equal((await readdir(workspace)).filter(name => name.startsWith('wmi-')).length, 1);
          holder = store.lease(MONITOR_LEASE).holder;
          assert.notEqual(holder, old);
          identity = await waitFor(async () => monitorProcess(store, holder), 'new monitor identity');
          await waitFor(async () => store.lease(MONITOR_READY_LEASE)?.holder === holder, 'new monitor readiness');
          await noLaunchFiles();
          console.log('two hosts, one confirmed WMI launch and one owner claim');
        } finally {
          try {
            await writeFile(release, 'claim');
            await Promise.allSettled(exited);
            holder ??= store.lease(MONITOR_LEASE)?.holder;
            identity ??= holder && monitorProcess(store, holder);
            if (holder) store.releaseLease(MONITOR_LEASE, holder);
            if (identity) await waitFor(async () => (await queryWin32ProcessInfo(identity.pid))?.startTime !== identity.procStart, 'race monitor exit');
            assert.deepEqual([...store.leases(monitorKeys)], []);
          } finally { store.close(); }
        }
      } else if (scenario === 'bad binding') {
        const callerStore = new RosterStore(path.join(workspace, 'other', 'roster.sqlite'));
        try {
          const { loadConfig } = await import(${moduleUrl('config')});
          const configA = await loadConfig(config.configFile);
          assert.equal(configA.stateDirectory, config.stateDirectory);
          await assert.rejects(ensureSharedMonitor(configA, callerStore,
            { env, invokeWmi: assert.fail }), { code: 'handover-binding-changed' });
          const leaseInCallerRoster = Boolean(callerStore.lease(MONITOR_LEASE));
          assert.equal(leaseInCallerRoster, false);
          assert.deepEqual([...store.leases(monitorKeys)], []);
          await noLaunchFiles();
          console.log('mismatched roster binding produced no startup lease');
        } finally { callerStore.close(); store.close(); }
      } else if (scenario === 'unavailable' || scenario === 'still in Job') {
        let attempts = 0, claims = 0, exited, callerAdmissionBase;
        const admissionBase = process.env.FUTUREAIDE_TEST_ADMISSION_BASE;
        if (scenario === 'unavailable') {
          delete process.env.FUTUREAIDE_TEST_ADMISSION_BASE;
          delete env.FUTUREAIDE_TEST_ADMISSION_BASE;
          env.futureaide_test_admission_base = 'caller-scope';
        }
        const claim = store.claimLease.bind(store);
        store.claimLease = (...args) => { claims++; return claim(...args); };
        try {
          await assert.rejects(ensureSharedMonitor(config, store, { env, invokeWmi: async ([exe, ...args], { breakawayError, env: childEnv }) => {
            attempts++;
            if (scenario === 'unavailable') {
              callerAdmissionBase = childEnv.FUTUREAIDE_TEST_ADMISSION_BASE;
              throw new Error('WMI unavailable');
            }
            assert.equal(breakawayError.win32Error, 5);
            assert.equal(exe, process.execPath);
            assert.equal(childEnv.FUTUREAIDE_MONITOR_BROKERED, '1');
            const child = spawn(exe, args, { detached: true, stdio: 'ignore', windowsHide: true, env: childEnv });
            exited = once(child, 'exit');
            await once(child, 'spawn');
            return 'LAUNCHED\\t' + child.pid;
          } }), error => {
            assert.equal(error.code, 'monitor-host-job-restricted');
            if (scenario === 'still in Job') assert.equal(error.cause.errors[1].win32Error, 5);
            return true;
          });
          assert.equal(attempts, 1, 'the non-breakaway host needed WMI');
          if (scenario === 'unavailable') assert.equal(callerAdmissionBase, undefined);
          assert.equal(claims, 0);
          assert.deepEqual([...store.leases(monitorKeys)], []);
          if (exited) assert.deepEqual(await exited, [1, null]);
          assert.equal((await readReportStatus({ port: ${port} })).ready, false);
          process.env.FUTUREAIDE_TEST_ADMISSION_BASE = admissionBase;
          await noLaunchFiles();
          console.log('restricted, no lease or listener');
        } finally { store.close(); }
      } else {
        let identity, holder, worker;
        let directLaunches = 0, wmiLaunches = 0, rejectedPid, startupPort;
        const originalSpawn = spawn;
        childProcess.spawn = (exe, args, options) => {
          if (exe === process.execPath && path.basename(args[0] ?? '') === 'scoped-worker.mjs') {
            directLaunches++;
            assert.deepEqual(Object.fromEntries(Object.keys(app).map(key => [key, options.env[key]])), app);
            assert.equal(options.env.FUTUREAIDE_TEST_ADMISSION_BASE, 'host-scope');
          }
          return originalSpawn(exe, args, options);
        };
        syncBuiltinESMExports();
        const helperDirectory = path.join(process.env.TEMP, 'futureaide-process-cage');
        await mkdir(helperDirectory);
        const startupFiles = [];
        const watchers = [process.env.TEMP, process.env.FUTUREAIDE_TEST_ADMISSION_BASE].map(base =>
          watch(base, { recursive: true }, (_event, name) => {
            if (name?.endsWith('.exe') || launchArtifact(name) || path.basename(name ?? '') === 'worker-job.ready') startupFiles.push(name);
          }));
        try {
          const systemRoot = process.env.SystemRoot;
          const bootstrapKeys = ['CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'XDG_CONFIG_HOME',
            'ANTIGRAVITY_APP_DATA_DIR', 'DSH_CONTROL_CONFIG'];
          for (const key of Object.keys(env)) if (bootstrapKeys.includes(key.toUpperCase())) delete env[key];
          for (const key of bootstrapKeys) {
            if (scenario === 'ready') process.env[key] = path.join(workspace, 'host-' + key);
            else delete process.env[key];
            env[scenario === 'ready' ? key.toLowerCase() : key] = path.join(workspace, 'caller-' + key);
          }
          for (const key of Object.keys(env)) if (key.toUpperCase() === 'SYSTEMROOT') delete env[key];
          env.systemRoot = path.join(workspace, 'untrusted');
          delete env.FUTUREAIDE_TEST_ADMISSION_BASE;
          if (scenario === 'benign') env.futureaide_test_admission_base = 'caller-scope';
          assert.equal(await ensureSharedMonitor(config, store, { env, invokeWmi: async ([exe], { launch, breakawayError, env: handoff }) => {
            wmiLaunches++;
            assert.ok(breakawayError.win32Error === 5 || breakawayError.enclosed);
            assert.equal(exe, process.execPath);
            assert.equal(handoff.FUTUREAIDE_MONITOR_BROKERED, '1');
            assert.equal(handoff.FUTUREAIDE_TEST_ADMISSION_BASE, 'host-scope');
            assert.equal(handoff.SYSTEMROOT, systemRoot);
            assert.deepEqual(Object.fromEntries(bootstrapKeys.map(key => [key, handoff[key]])),
              Object.fromEntries(bootstrapKeys.map(key => [key, process.env[key]])));
            assert.deepEqual(Object.fromEntries(Object.keys(app).map(key => [key, handoff[key]])), app);
            assert.deepEqual(Object.fromEntries(Object.keys(genericProxy).map(key => [key, handoff[key]])),
              { ...genericProxy, NO_PROXY: '127.0.0.1,localhost,::1,fixture.invalid' });
            const { port, launchToken, roster } = JSON.parse(handoff.FUTUREAIDE_MONITOR_STARTUP);
            startupPort = port;
            assert.equal(roster, store.identity());
            assert.match(launchToken, /^[a-f0-9]{64}$/);
            const signal = (token, binding) => fetch('http://127.0.0.1:' + port + '/' + 'host-ready', {
              method: 'POST', signal: AbortSignal.timeout(10000),
              headers: { 'x-monitor-token': token, 'x-monitor-roster': binding, 'x-monitor-pid': String(process.pid) },
            }).then(response => response.status);
            assert.equal(await signal(launchToken, '0'.repeat(64)), 403);
            const invalidToken = '0'.repeat(64);
            for (const [token, framing, body, status] of [
              [invalidToken, { 'Content-Length': '1' }, undefined, 413],
              [invalidToken, {}, undefined, 403],
              [launchToken, { 'Content-Length': '1' }, 'x', 413],
              [launchToken, { 'Transfer-Encoding': 'chunked' }, 'x', 413],
            ]) {
              const malformed = request({ host: '127.0.0.1', port, path: '/' + 'host-ready', method: 'POST',
                signal: AbortSignal.timeout(3000), headers: { ...framing, 'x-monitor-token': token,
                  'x-monitor-roster': roster, 'x-monitor-pid': String(process.pid) } });
              const closed = once(malformed, 'socket').then(([socket]) => once(socket, 'close'));
              malformed.end(body);
              const [response] = await once(malformed, 'response');
              response.resume();
              assert.equal(response.statusCode, status);
              assert.equal(response.headers.connection, 'close');
              await closed;
              assert.equal(store.lease(MONITOR_READY_LEASE), undefined);
            }
            rejectedPid = signal(launchToken, roster).catch(error => error);
            return launch();
          } }), true);
          holder = store.lease(MONITOR_LEASE)?.holder;
          assert.ok(holder);
          assert.equal(directLaunches, 1);
          assert.equal(wmiLaunches, 1);
          identity = await waitFor(async () => monitorProcess(store, holder), 'monitor identity');
          assert.equal(await rejectedPid, 403);
          const replay = createConnection(startupPort, '127.0.0.1');
          try { await assert.rejects(once(replay, 'connect'), { code: 'ECONNREFUSED' }); }
          finally { replay.destroy(); }
          assert.equal(await ensureWin32Helper({ cachedOnly: true }), null, 'monitor startup must leave the helper cache cold');
          const ready = await waitFor(async () => {
            const status = await readReportStatus({ port: ${port}, expectedRoster: store.identity(), requireManagement: true });
            return status.ready && status.health;
          }, 'report service health');
          assert.deepEqual([ready.ok, ready.management, store.lease(MONITOR_READY_LEASE)?.holder], [true, true, holder]);
          const ps = ${powershell.toString()};
          const hidden = ${hiddenPowerShell.toString()};
          const noWindow = await promisify(execFile)(ps(), hidden(
            '[Console]::WriteLine((Get-Process -Id ([int]$env:FA_TEST_PID)).MainWindowHandle.ToInt64())'
          ), { windowsHide: true, timeout: 5000, env: { ...process.env, FA_TEST_PID: String(identity.pid) } });
          assert.equal(noWindow.stdout.trim(), '0');
          watchers.forEach(watcher => watcher.close());
          assert.deepEqual(startupFiles, [], 'cold startup made a launch file or compiled a helper EXE');
          assert.deepEqual(await readdir(helperDirectory), []);
          const { token } = JSON.parse(await readFile(path.join(config.stateDirectory, ANTIGRAVITY_CALLER_TOKEN_FILENAME), 'utf8'));
          const response = await fetch('http://127.0.0.1:${port}/healthz', {
            headers: { 'x-futureaide-caller': 'antigravity', authorization: 'Bearer ' + token },
          });
          assert.equal(response.status, 200);
          const health = await response.json();
          assert.deepEqual([health.pid, health.authenticatedCaller], [identity.pid, 'antigravity']);
          await noLaunchFiles();

          async function callTool(id, name, args) {
            const response = await fetch(reportUrl(${port}), { method: 'POST', headers: {
              ...currentContractHeaders, 'content-type': 'application/json', accept: 'application/json, text/event-stream',
              'x-futureaide-caller': 'antigravity', authorization: 'Bearer ' + token,
              'x-antigravity-conversation-id': 'monitor-admission-fixture',
              'x-antigravity-workspace-b64': Buffer.from(workspace).toString('base64'),
            }, body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }) });
            assert.equal(response.status, 200);
            const rpc = await response.json();
            assert.equal(rpc.id, id);
            assert.equal(rpc.error, undefined, JSON.stringify(rpc));
            assert.notEqual(rpc.result?.isError, true, JSON.stringify(rpc));
            return rpc.result.content[0].text;
          }
          assert.match(await callTool(1, 'FAC_new_T', { root: workspace }), /^team[0-9]+ 创建成功$/);
          const receipt = JSON.parse(await callTool(2, 'FAC_new_A', {
            name: 'once:monitor-admission', target: 'agy-cli', message: 'Offline fixture',
          }));
          assert.equal(receipt.name, 'monitor-admission');
          assert.ok(receipt.taskKey);
          const proof = await waitFor(async () => JSON.parse(await readFile(${JSON.stringify(workerProof)}, 'utf8')), 'real CLI launched by the monitor');
          assert.deepEqual(proof.app, app);
          assert.equal(proof.systemRoot, systemRoot);
          assert.equal(proof.admissionBase, 'host-scope');
          assert.equal(proof.startup, undefined);
          worker = { pid: proof.workerPid, ...(await queryWin32ProcessInfo(proof.workerPid)) };
          assert.equal((await queryWin32WorkerJob(process.env.FA_TEST_JOB, identity.pid))?.member ?? false, false);
          if (scenario === 'benign') {
            assert.equal((await queryWin32WorkerJob(process.env.FA_TEST_JOB + '.Outer', identity.pid))?.member ?? false, false);
          }
          assert.equal((await queryWin32ProcessInfo(identity.pid)).startTime, identity.procStart);
          const limits = JSON.parse(await readFile(path.join(proof.directory, 'worker-limits.json'), 'utf8'));
          assert.equal((await queryWin32ProcessInfo(limits.cagePid))?.parentPid, identity.pid);
          assert.deepEqual([limits.mode, limits.sharedError, limits.exclusive, proof.brokered],
            ['aggregate', 0, false, wmiLaunches ? '1' : undefined]);
          const db = new DatabaseSync(path.join(process.env.FUTUREAIDE_TEST_ADMISSION_BASE, 'FutureAide.WorkerAdmission.v2', 'slots.sqlite'), { readOnly: true });
          try {
            const slot = db.prepare('SELECT single_tree, running_limit, executing FROM worker_slots WHERE pid=?').get(worker.pid);
            assert.deepEqual([slot.single_tree, slot.running_limit, slot.executing], [0, 93, 1]);
          } finally { db.close(); }
          console.log(scenario + ': direct environment verified, WMI ready, host-ready rejected token/PID/roster/body, aggregate admission 93, zero startup handles/files/EXEs');
        } finally {
          childProcess.spawn = originalSpawn;
          syncBuiltinESMExports();
          watchers.forEach(watcher => watcher.close());
          try {
            await writeFile(${JSON.stringify(workerExit)}, '');
            if (worker?.startTime) await waitFor(async () => (await queryWin32ProcessInfo(worker.pid))?.startTime !== worker.startTime, 'CLI worker exit');
          } finally {
            if (holder) {
              identity ??= monitorProcess(store, holder);
              store.releaseLease(MONITOR_LEASE, holder);
            }
            try {
              if (identity) await waitFor(async () => (await queryWin32ProcessInfo(identity.pid))?.startTime !== identity.procStart, 'monitor exit');
            } finally { store.close(); }
          }
        }
      }
    `);
    const fixtureBase = scenario === 'ready' || scenario === 'benign' ? 'host-scope' : path.join(admissionBase, scenario);
    await mkdir(path.resolve(root, fixtureBase, 'FutureAide.WorkerAdmission.v2'), { recursive: true });
    let peer;
    const stopPeer = path.join(root, 'stop-peer');
    if (scenario === 'still in Job') {
      const script = path.join(root, 'peer.mjs');
      const peerDir = path.join(root, 'peer');
      await mkdir(peerDir);
      await writeFile(script, `
        import { access, writeFile } from 'node:fs/promises';
        import { setTimeout as delay } from 'node:timers/promises';
        import { attachCurrentProcessToJobCage } from ${moduleUrl('process-cage')};
        const limits = await attachCurrentProcessToJobCage();
        await writeFile(${JSON.stringify(path.join(peerDir, 'executing'))}, limits.mode);
        const deadline = performance.now() + 15000;
        while (performance.now() < deadline && !await access(${JSON.stringify(stopPeer)}).then(() => true, () => false)) await delay(25);
      `);
      const admission = await reserveWorkerSlot({ maxGlobalRunning: 93 }, {
        root: path.join(fixtureBase, 'FutureAide.WorkerAdmission.v2'), freeMemory: () => 8 * 1024 ** 3,
      });
      const { pid } = await spawnHeadlessWorker(script, peerDir, { admission,
        env: { ...process.env, FUTUREAIDE_TEST_ADMISSION_BASE: fixtureBase } });
      peer = { pid, ...(await queryWin32ProcessInfo(pid)) };
      assert.equal(await eventually(() => readFile(path.join(peerDir, 'executing'), 'utf8'), 'live aggregate job'), 'aggregate');
    }
    let stdout;
    try {
      ({ stdout } = await runHostFixture(script, { TEMP: root, TMP: root, FUTUREAIDE_TEST_ADMISSION_BASE: fixtureBase },
        scenario === 'benign' ? 0x1800 : 0x2000));
    } finally {
      if (peer) {
        await writeFile(stopPeer, '');
        await waitForProcessExit(peer.pid, peer.startTime, 'aggregate peer exit');
      }
    }
    const expected = {
      ready: /ready: direct environment verified, WMI ready, host-ready rejected token\/PID\/roster\/body, aggregate admission 93/,
      benign: /benign: direct environment verified, WMI ready, host-ready rejected token\/PID\/roster\/body, aggregate admission 93/,
      'expired lease': /two hosts, one confirmed WMI launch and one owner claim/,
      unavailable: /restricted, no lease or listener/,
      'still in Job': /restricted, no lease or listener/,
      'bad binding': /mismatched roster binding produced no startup lease/,
    };
    assert.match(stdout, expected[scenario]);
    t.diagnostic(stdout.trim());
  });
}

async function waitForProcessExit(pid, startTime, label) {
  await eventually(async () => (await queryWin32ProcessInfo(pid))?.startTime !== startTime, label);
}

for (const boundary of ['before commit', 'during commit']) {
  test('exclusive deadline ' + boundary + ' with a live timed-out worker', windows, async t => {
    const directory = await mkdtemp(path.join(tmpdir(), 'v271-deadline-'));
    const config = { maxGlobalRunning: 93 };
    const options = { root: directory, freeMemory: () => 8 * 1024 ** 3 };
    const { token, slot, policy } = await reserveWorkerSlot(config, options);
    const filename = path.join(directory, 'slots.sqlite');
    const releasedFile = path.join(directory, 'released-tokens.sqlite');
    const duringCommit = boundary === 'during commit';
    let reader;
    if (duringCommit) {
      const setup = new DatabaseSync(releasedFile);
      try {
        setup.exec('PRAGMA journal_mode=WAL; CREATE TABLE released_tokens (token TEXT PRIMARY KEY, released_at INTEGER NOT NULL)');
      } finally { setup.close(); }
      reader = new DatabaseSync(releasedFile, { readOnly: true });
      reader.exec('BEGIN');
      assert.equal(reader.prepare('SELECT token FROM released_tokens WHERE token=?').get(token), undefined);
    }
    const script = path.join(directory, 'deadline.mjs');
    await writeFile(path.join(directory, 'state.json'), JSON.stringify({ state: 'running', phase: 'starting' }));
    // The real admission transaction runs against a prebound fallback result.
    await writeFile(path.join(directory, 'worker-job.ready'), '0\n\n\n');
    await writeFile(script, `
      import { DatabaseSync } from 'node:sqlite';
      import { attachCurrentProcessToJobCage } from ${moduleUrl('process-cage')};
      const filename = ${JSON.stringify(filename)};
      const duringCommit = ${duringCommit};
      const now = Date.now;
      const advanceClock = () => { Date.now = () => now() + 3000; };
      const exec = DatabaseSync.prototype.exec;
      const prepare = DatabaseSync.prototype.prepare;
      const probe = new DatabaseSync(':memory:');
      const statement = Object.getPrototypeOf(probe.prepare('SELECT 1'));
      const run = statement.run;
      probe.close();
      let promotionTransaction, promoted = false, commits = 0, busy = 0, blocker;
      DatabaseSync.prototype.prepare = function (sql) {
        if (sql.startsWith('UPDATE worker_slots SET executing=1')) promotionTransaction = this;
        return prepare.call(this, sql);
      };
      statement.run = function (...params) {
        const result = run.apply(this, params);
        if (this.sourceSQL.startsWith('UPDATE worker_slots SET executing=1') && result.changes) {
          promoted = true;
          if (!duringCommit) advanceClock();
        }
        return result;
      };
      DatabaseSync.prototype.exec = function (sql) {
        try {
          const result = exec.call(this, sql);
          if (sql === 'COMMIT' && this === promotionTransaction) {
            commits++;
            if (duringCommit) {
              advanceClock();
              blocker = new DatabaseSync(filename);
              exec.call(blocker, 'BEGIN EXCLUSIVE');
            }
          }
          return result;
        } catch (error) {
          if (blocker && sql === 'BEGIN IMMEDIATE' && (error.errcode & 255) === 5) busy++;
          throw error;
        }
      };
      process.stderr.write = (_message, done) => {
        process.stdout.write(JSON.stringify({ promoted, commits, busy }) + '\\n');
        process.stdin.setEncoding('utf8');
        process.stdin.on('data', command => {
          if (command.trim() === 'unlock') {
            blocker?.close();
            process.stdout.write('unlocked\\n');
          } else done();
        });
      };
      await attachCurrentProcessToJobCage();
      process.exit(99);
    `);
    const child = spawn(process.execPath, [script, '--turn', directory], {
      windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, NODE_NO_WARNINGS: '1', FUTUREAIDE_EXCLUSIVE_WAIT_TIMEOUT_MS: '2000',
        FUTUREAIDE_WORKER_SLOT: JSON.stringify({ root: directory, slot, token, policy, directory, prebound: true }) },
    });
    const exited = once(child, 'close');
    let output = '', stderr = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { output += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    t.after(async () => {
      reader?.close();
      if (child.exitCode === null) child.kill();
      await exited;
      await rm(directory, { recursive: true, force: true });
    });
    await eventually(async () => output.includes('\n') || (child.exitCode !== null && assert.fail(stderr)), 'exclusive timeout');
    assert.deepEqual(JSON.parse(output.split('\n')[0]), { promoted: true,
      commits: duringCommit ? 1 : 0, busy: duringCommit ? 5 : 0 });
    assert.equal(child.exitCode, null);
    const capacity = await getWorkerCapacitySnapshot(config, options);
    assert.deepEqual([capacity.maxRunning, capacity.runningCount], [93, 0]);
    const state = await readJson(path.join(directory, 'state.json'));
    assert.deepEqual([state.phase, state.notSent, state.error.code], ['exited', true, 'worker-cage-exclusive-timeout']);
    const lifetime = new DatabaseSync(path.join(directory, 'slot-' + slot + '.sqlite'));
    try { lifetime.exec('BEGIN IMMEDIATE'); } finally { lifetime.close(); }
    const db = new DatabaseSync(filename, { readOnly: true });
    const released = duringCommit ? new DatabaseSync(releasedFile, { readOnly: true }) : undefined;
    try {
      const executing = db.prepare('SELECT executing FROM worker_slots WHERE token=?');
      assert.equal(executing.get(token)?.executing, duringCommit ? 1 : undefined);
      const marker = released?.prepare('SELECT token FROM released_tokens WHERE token=?');
      if (duringCommit) {
        assert.equal(released.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
        assert.equal(marker.get(token)?.token, token);
        assert.equal(reader.prepare('SELECT token FROM released_tokens WHERE token=?').get(token), undefined);
        const held = new DatabaseSync(path.join(directory, 'slot-' + slot + '.sqlite'));
        try {
          held.exec('BEGIN EXCLUSIVE');
          const snapshot = await getWorkerCapacitySnapshot(config, options);
          assert.deepEqual([snapshot.maxRunning, snapshot.runningCount], [93, 0]);
        } finally { held.close(); }
      }
      child.stdin.write('unlock\n');
      await eventually(async () => output.includes('unlocked'), 'release the admission writer');
      await checkWorkerCapacity(config, options);
      assert.equal(executing.get(token), undefined);
      assert.equal(marker?.get(token), undefined);
      if (duringCommit) t.diagnostic('exclusive main writer + live WAL reader: snapshot [93, 0], token reaped');
    } finally { released?.close(); db.close(); }
    child.stdin.end('exit\n');
    assert.deepEqual(await exited, [1, null]);
  });
}

test('exclusive expiry fences each CLI and reopens capacity under busy locks', { ...windows, timeout: 40000 }, async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'v271-exclusive-'));
  const config = { maxGlobalRunning: 93 };
  const options = { root: path.join(root, 'slots'), freeMemory: () => 8 * 1024 ** 3 };
  const waitMs = 1500;
  const stopFile = path.join(root, 'stop');
  const owned = new Map();
  let locker, closed;
  async function track(pid) {
    const identity = await queryWin32ProcessInfo(pid);
    if (identity) owned.set(pid, identity.startTime);
  }
  t.after(async () => {
    locker?.stdin.end();
    await closed;
    await writeFile(stopFile, '');
    for (const [pid, startedAt] of owned) await waitForProcessExit(pid, startedAt, 'owned test process exit');
    await rm(root, { recursive: true, force: true });
  });
  const holderScript = path.join(root, 'holder.mjs');
  const peerDir = path.join(root, 'peer');
  const outerDir = path.join(root, 'outer');
  await Promise.all([mkdir(peerDir), mkdir(outerDir)]);
  await writeFile(holderScript, `
    import { access, writeFile } from 'node:fs/promises';
    import path from 'node:path';
    import { setTimeout as delay } from 'node:timers/promises';
    import { attachCurrentProcessToJobCage } from ${moduleUrl('process-cage')};
    const limits = await attachCurrentProcessToJobCage();
    await writeFile(path.join(process.argv.at(-1), 'executing.json'), JSON.stringify(limits));
    const deadline = performance.now() + 35000;
    while (performance.now() < deadline && !await access(${JSON.stringify(stopFile)}).then(() => true, () => false)) await delay(20);
  `);
  const peer = await spawnHeadlessWorker(holderScript, peerDir, { admission: await reserveWorkerSlot(config, options) });
  await track(peer.pid);
  const peerStart = owned.get(peer.pid);
  assert.ok(peerStart);
  const peerLimits = await eventually(() => readJson(path.join(peerDir, 'executing.json')), 'aggregate peer');
  assert.equal(peerLimits.mode, 'aggregate');

  const cli = path.join(root, 'unused-cli.cjs');
  const cliMarker = path.join(root, 'cli-called');
  await writeFile(cli, 'require("node:fs").writeFileSync(' + JSON.stringify(cliMarker) + ', "sent");');
  const outerScript = path.join(root, 'outer.mjs');
  await writeFile(outerScript, `
    import { access, writeFile } from 'node:fs/promises';
    import path from 'node:path';
    import { setTimeout as delay } from 'node:timers/promises';
    import { attachCurrentProcessToJobCage } from ${moduleUrl('process-cage')};
    import { startAgyTurn } from ${moduleUrl('agy-cli-runner')};
    import { startClaudeTurn } from ${moduleUrl('claude-cli-runner')};
    import { startCodexTurn } from ${moduleUrl('codex-cli-runner')};
    const limits = await attachCurrentProcessToJobCage();
    if (!limits.ok) throw new Error('The fixture did not enter its outer Job.');
    const root = ${JSON.stringify(root)};
    const exists = file => access(file).then(() => true, () => false);
    for (const [name, start] of Object.entries({ agy: startAgyTurn, claude: startClaudeTurn,
      'publish-error': startAgyTurn, codex: startCodexTurn })) {
      const directory = path.join(root, name);
      const result = await start({
        directory, config: { ...${JSON.stringify(config)}, cliRoutes: { [name === 'publish-error' ? 'agy-cli' : name + '-cli']: 'direct' } }, workspace: root,
        sessionId: ${JSON.stringify(randomUUID())}, requestId: name, message: 'Offline fixture', managedResources: true,
        cli: { command: process.execPath, prefixArgs: [${JSON.stringify(cli)}] }, timeoutMs: 2000,
      }, { workerAdmission: { root: ${JSON.stringify(options.root)}, freeMemory: () => 8 * 1024 ** 3 },
        env: { ...process.env, FUTUREAIDE_EXCLUSIVE_WAIT_TIMEOUT_MS: name === 'agy' ? '3500' : '${waitMs}' } });
      await writeFile(path.join(directory, 'receipt.json'), JSON.stringify(result));
      const proceed = path.join(directory, 'continue');
      const deadline = performance.now() + 15000;
      while (!await exists(proceed)) {
        if (performance.now() >= deadline) throw new Error('Fixture continuation timed out.');
        if (await exists(path.join(root, 'abort'))) process.exit(0);
        await delay(25);
      }
    }
  `);
  // Boot PowerShell before the worker's exclusive deadline starts. The file
  // lock then races only the first state write, independent of shell startup.
  locker = spawn(powershell(), hiddenPowerShell(`
    $ErrorActionPreference = 'Stop'
    $deadline = [DateTime]::UtcNow.AddSeconds(15)
    [Console]::WriteLine('booted')
    do {
      try { $held = [IO.File]::Open($env:FA_TEST_STATE, 'Open', 'Read', 'ReadWrite') }
      catch [IO.IOException] { Start-Sleep -Milliseconds 20 }
    } while (-not $held -and [DateTime]::UtcNow -lt $deadline)
    if (-not $held) { throw 'The state file did not appear.' }
    try { [Console]::WriteLine('locked'); [void][Console]::In.ReadLineAsync().Wait(15000) }
    finally { $held.Dispose() }
  `), { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'], env: { ...process.env,
    FA_TEST_STATE: path.join(root, 'agy', 'state.json') } });
  closed = once(locker, 'close');
  let lockerOutput = '';
  locker.stdout.setEncoding('utf8').on('data', chunk => { lockerOutput += chunk; });
  await eventually(async () => lockerOutput.includes('booted'), 'state locker boot');
  const outer = await spawnHeadlessWorker(outerScript, outerDir, {
    admission: await reserveWorkerSlot(config, { ...options, root: path.join(root, 'outer-slots') }),
  });
  await track(outer.pid);

  const filename = path.join(options.root, 'slots.sqlite');
  const readTurns = { agy: readAgyTurn, claude: readClaudeTurn, 'publish-error': undefined, codex: readCodexTurn };
  try {
    for (const [name, readTurn] of Object.entries(readTurns)) {
      const directory = path.join(root, name);
      const stateFile = path.join(directory, 'state.json');
      const { workerPid } = await eventually(() => readJson(path.join(directory, 'receipt.json')), name + ' receipt');
      await track(workerPid);
      const limitsFile = path.join(directory, 'worker-limits.json');
      const limits = await eventually(() => readJson(limitsFile), name + ' limits');
      assert.deepEqual([limits.sharedError, limits.exclusive], [5, true]);
      await eventually(async () => (await getWorkerCapacitySnapshot(config, options)).maxRunning === 1, name + ' exclusive slot');
      await assert.rejects(checkWorkerCapacity(config, options), { code: 'worker-capacity', reason: 'slots' });

      if (name === 'agy') {
        const db = new DatabaseSync(filename);
        try {
          await eventually(async () => lockerOutput.includes('locked'), 'state file locked');
          db.exec('BEGIN IMMEDIATE');
          await eventually(async () => (await readdir(directory)).some(file => /^state\.json\..+\.tmp$/.test(file)), 'state replacement while locked');
          assert.equal((await readJson(stateFile)).state, 'running');
          assert.equal((await queryWin32ProcessInfo(workerPid))?.startTime, owned.get(workerPid));
          assert.deepEqual(db.prepare('SELECT single_tree, executing, running_limit FROM worker_slots WHERE pid=?').get(workerPid),
            Object.assign(Object.create(null), { single_tree: 1, executing: 0, running_limit: 1 }));
          const snapshot = await getWorkerCapacitySnapshot(config, options);
          assert.deepEqual([snapshot.maxRunning, snapshot.runningCount], [93, 1]);
          db.exec('ROLLBACK');
          await checkWorkerCapacity(config, options);
          t.diagnostic('persistent SQLite busy released the slot while the live worker was retrying its terminal write');
        } finally {
          db.close();
          locker.stdin.end();
          assert.deepEqual(await closed, [0, null]);
        }
      } else if (name === 'publish-error') {
        await unlink(stateFile);
        const diagnostic = await eventually(() => readFile(path.join(directory, 'worker.stderr.log'), 'utf8'), 'explicit state publication error');
        assert.match(diagnostic, /Failed to publish the worker terminal state/);
      } else if (name === 'codex') {
        const db = new DatabaseSync(filename);
        try {
          db.exec('BEGIN IMMEDIATE');
          assert.equal((await queryWin32ProcessInfo(peer.pid))?.startTime, peerStart);
          const { mtimeMs } = await stat(limitsFile);
          await delay(Math.max(0, mtimeMs + waitMs - Date.now()));
          await writeFile(stopFile, '');
          await waitForProcessExit(peer.pid, peerStart, 'peer exit at the exclusive deadline');
          owned.delete(peer.pid);
          db.exec('ROLLBACK');
        } finally { db.close(); }
      }

      if (readTurn) {
        const failed = await eventually(async () => {
          const state = await readJson(stateFile);
          return state.state === 'failed' && state;
        }, name + ' durable failure');
        assert.deepEqual([failed.phase, failed.notSent, failed.error.code], ['exited', true, 'worker-cage-exclusive-timeout']);
        const observed = await readTurn(directory);
        assert.deepEqual([observed.state, observed.notSent, observed.error.code, observed.executionPending],
          ['failed', true, 'worker-cage-exclusive-timeout', undefined]);
      }
      await checkWorkerCapacity(config, options);
      const db = new DatabaseSync(filename, { readOnly: true });
      try {
        // A concurrent final WAL connection can briefly take the checkpoint lock.
        db.exec('PRAGMA busy_timeout=250');
        const rows = db.prepare('SELECT pid, executing, single_tree FROM worker_slots').all();
        assert.deepEqual(rows.map(row => [row.pid, row.executing, row.single_tree]), name === 'codex' ? [] : [[peer.pid, 1, 0]]);
      } finally { db.close(); }
      const capacity = await getWorkerCapacitySnapshot(config, options);
      assert.deepEqual([capacity.maxRunning, capacity.runningCount], [93, name === 'codex' ? 0 : 1]);
      await assert.rejects(readFile(cliMarker), { code: 'ENOENT' });
      await waitForProcessExit(workerPid, owned.get(workerPid), name + ' worker exit');
      owned.delete(workerPid);
      await writeFile(path.join(directory, 'continue'), '');
    }
  } finally { await writeFile(path.join(root, 'abort'), ''); }
});
