import { lstat, readdir } from 'node:fs/promises';
import path from 'node:path';

async function listDirectory(list, directory) {
  try { return await list(directory); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
}

async function isRegularFile(candidate) {
  try { return (await lstat(candidate)).isFile(); }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

// Versions compare as numbers, so 2.1.317 ranks above 2.1.309 and 10.0.0 above 9.0.0.
function compareVersions(left, right) {
  const parts = value => value.split('.').map(part => Number.parseInt(part, 10) || 0);
  const a = parts(left);
  const b = parts(right);
  for (let index = 0; index < Math.max(a.length, b.length); index++) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference) return difference;
  }
  return 0;
}

async function claudeOnPath(env = process.env) {
  // npm's shell shims need cmd.exe, so only real executables are usable here.
  const names = process.platform === 'win32' ? ['claude.exe'] : ['claude'];
  for (const directory of (env.PATH || '').split(path.delimiter).filter(Boolean)) {
    for (const name of names) {
      const candidate = path.join(directory, name);
      if (await isRegularFile(candidate)) return candidate;
    }
  }
  return undefined;
}

/**
 * Resolve the Claude Code CLI without assuming it is on PATH: Claude Desktop ships
 * its own claude.exe under %LOCALAPPDATA%\Claude-Data and keeps older versions.
 */
export async function findClaudeCli({
  explicit,
  env = process.env,
  localAppData = env.LOCALAPPDATA || env.LocalAppData,
  onPath = () => claudeOnPath(env),
  list = readdir,
  isFile = isRegularFile,
} = {}) {
  if (explicit) return explicit;
  if (env.CLAUDE_CLI) return env.CLAUDE_CLI;
  const fromPath = await onPath();
  if (fromPath) return fromPath;
  if (!localAppData) return undefined;
  const claudeData = path.join(localAppData, 'Claude-Data');
  const found = [];
  for (const install of await listDirectory(list, claudeData)) {
    const codeRoot = path.join(claudeData, install, 'claude-code');
    for (const version of await listDirectory(list, codeRoot)) {
      const versionRoot = path.join(codeRoot, version);
      for (const build of await listDirectory(list, versionRoot)) {
        const candidate = path.join(versionRoot, build, 'claude.exe');
        if (await isFile(candidate)) found.push({ version, cli: candidate });
      }
    }
  }
  found.sort((left, right) => compareVersions(right.version, left.version));
  return found[0]?.cli;
}
