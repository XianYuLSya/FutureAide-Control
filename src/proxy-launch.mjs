import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { open, stat, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const DEFAULT_STARTUP_MS = 15000;
const POLL_MS = 300;
const LAUNCHER_TIMEOUT_MS = 30000;
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

const invalid = message => Object.assign(new Error(message), { code: 'invalid-proxy-config' });

function launchEntry(key, spec, baseDir) {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) throw invalid(`proxyLaunch.${key} must be an object with a command.`);
  if (typeof spec.command !== 'string' || !spec.command.trim()) throw invalid(`proxyLaunch.${key}.command must be a non-empty path.`);
  const args = spec.args ?? [];
  if (!Array.isArray(args) || args.some(arg => typeof arg !== 'string' || arg.includes('\0'))) {
    throw invalid(`proxyLaunch.${key}.args must be an array of strings.`);
  }
  if (spec.cwd !== undefined && (typeof spec.cwd !== 'string' || !spec.cwd.trim())) throw invalid(`proxyLaunch.${key}.cwd must be a non-empty path.`);
  const startupTimeoutMs = spec.startupTimeoutMs ?? DEFAULT_STARTUP_MS;
  if (!Number.isSafeInteger(startupTimeoutMs) || startupTimeoutMs < 1000 || startupTimeoutMs > 120000) {
    throw invalid(`proxyLaunch.${key}.startupTimeoutMs must be an integer between 1000 and 120000.`);
  }
  const command = path.resolve(baseDir, spec.command.trim());
  return { command, args: [...args], cwd: spec.cwd !== undefined ? path.resolve(baseDir, spec.cwd.trim()) : path.dirname(command),
    startupTimeoutMs };
}

/** proxyLaunch maps a local proxy port to the command that starts it; paths resolve from the config file. */
export function normalizeProxyLaunch(value, baseDir) {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid('proxyLaunch must map local proxy ports to launch commands.');
  return Object.fromEntries(Object.entries(value).map(([key, spec]) => {
    if (!/^[1-9]\d{0,4}$/.test(key) || Number(key) > 65535) throw invalid(`proxyLaunch key "${key}" must be a port number.`);
    return [key, launchEntry(key, spec, baseDir)];
  }));
}

/** The launch command configured for a bound proxy, only when it listens on this machine. */
export function proxyLaunchFor(config, proxyUrl, port) {
  const spec = config?.proxyLaunch?.[String(port)];
  if (!spec) return undefined;
  let host;
  try { host = new URL(proxyUrl).hostname.toLowerCase(); }
  catch { return undefined; }
  if (!LOCAL_HOSTS.has(host)) return undefined;
  return launchEntry(String(port), spec, config.configFile ? path.dirname(config.configFile) : process.cwd());
}

// Win32_Process.Create starts the proxy from the WMI service, outside every Job this process
// belongs to: it keeps running, at normal priority, when a FutureAide process or Job ends.
const WMI_LAUNCH_SCRIPT = String.raw`
  $ErrorActionPreference = 'Stop'
  $ProgressPreference = 'SilentlyContinue'
  [Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
  $payload = ConvertFrom-Json -InputObject ([Console]::In.ReadToEnd())
  $item = Get-Item -LiteralPath $payload.command -Force
  if ($item.PSIsContainer) { throw 'The proxy launch command is a directory.' }
  $startup = ([wmiclass]'Win32_ProcessStartup').CreateInstance()
  $startup.SetPropertyValue('ShowWindow', [uint16]0)
  $startup.SetPropertyValue('CreateFlags', [uint32]0x08000000)
  $process = [wmiclass]'Win32_Process'
  $request = $process.GetMethodParameters('Create')
  $request.SetPropertyValue('CommandLine', [string]$payload.commandLine)
  $request.SetPropertyValue('CurrentDirectory', [string]$payload.cwd)
  $request.SetPropertyValue('ProcessStartupInformation', $startup)
  $result = $process.InvokeMethod('Create', $request, $null)
  if ($result.ReturnValue -eq 21) {
    # The WMI host passes a Unicode environment block, which some hosts only accept with this flag.
    $startup.SetPropertyValue('CreateFlags', [uint32]0x08000400)
    $request.SetPropertyValue('ProcessStartupInformation', $startup)
    $result = $process.InvokeMethod('Create', $request, $null)
  }
  if ($result.ReturnValue -ne 0) { throw ('Win32_Process.Create failed: ' + $result.ReturnValue) }
  [Console]::WriteLine('LAUNCHED' + [char]9 + $result.ProcessId)
`;

// -EncodedCommand reports errors as CLIXML; keep the first error record's text.
function powerShellError(stderr) {
  const text = stderr.trim();
  if (!text.startsWith('#< CLIXML')) return text.split(/\r?\n/)[0];
  return (/<S S="Error">([\s\S]*?)<\/S>/.exec(text)?.[1] ?? '')
    .replace(/_x([0-9a-f]{4})_/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&')
    .trim();
}

const quoteWindowsArg = value => '"' + value.replace(/(\\*)"/g, '$1$1\\"').replace(/\\+$/, '$&$&') + '"';

async function runHiddenPowerShell(script, input) {
  const exe = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const args = ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand',
    Buffer.from(script, 'utf16le').toString('base64')];
  const child = spawn(exe, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], signal: AbortSignal.timeout(LAUNCHER_TIMEOUT_MS) });
  let stdout = '', stderr = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  child.stdin.on('error', () => {});
  child.stdin.end(input);
  const [code] = await once(child, 'close');
  if (code !== 0) throw new Error(powerShellError(stderr) || 'The proxy launcher failed.');
  return stdout;
}

/** Start the proxy hidden and detached from this process; returns its PID. */
export async function launchDetachedProxy(spec) {
  if (process.platform !== 'win32') {
    const child = spawn(spec.command, spec.args, { cwd: spec.cwd, detached: true, stdio: 'ignore' });
    await once(child, 'spawn');
    child.unref();
    return { pid: child.pid };
  }
  const payload = JSON.stringify({ command: spec.command, cwd: spec.cwd,
    commandLine: [spec.command, ...spec.args].map(quoteWindowsArg).join(' ') });
  const launched = /LAUNCHED\t([1-9]\d*)/.exec(await runHiddenPowerShell(WMI_LAUNCH_SCRIPT, Buffer.from(payload, 'utf8')));
  if (!launched) throw new Error('The proxy launcher did not report a process.');
  return { pid: Number(launched[1]) };
}

/**
 * Bring a bound local proxy up: one process launches it under a lock, every caller waits
 * for the probe to pass until the startup timeout. A port that gained a listener in the
 * meantime is waited on, not launched again.
 */
export async function ensureProxyLaunched({ port, spec, probe, lockDir = tmpdir(), launch = launchDetachedProxy, sleep = delay } = {}) {
  const lockFile = path.join(lockDir, `futureaide-proxy-${port}.lock`);
  let handle;
  try { handle = await open(lockFile, 'wx'); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const age = Date.now() - ((await stat(lockFile).catch(() => undefined))?.mtimeMs ?? 0);
    if (age >= spec.startupTimeoutMs + 10000) {
      await unlink(lockFile).catch(() => {});
      handle = await open(lockFile, 'wx').catch(() => undefined);
    }
  }
  const deadline = Date.now() + spec.startupTimeoutMs;
  let launched, launchError, last;
  try {
    if (handle) {
      last = await probe();
      if (last.ok) return { ok: true, probe: last, lockHeld: true };
      if (!last.listening) {
        try { launched = await launch(spec); }
        catch (error) { launchError = error; }
      }
    }
    while (!launchError) {
      last = await probe();
      if (last.ok || Date.now() >= deadline) break;
      await sleep(POLL_MS);
    }
    return { ok: last?.ok === true, probe: last, lockHeld: Boolean(handle),
      ...(launched ? { launched } : {}), ...(launchError ? { launchError } : {}) };
  } finally {
    if (handle) {
      await handle.close().catch(() => {});
      await unlink(lockFile).catch(() => {});
    }
  }
}
