import { mkdir, rmdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { plainDirectoryPath, worktreePathKey } from './worktree-guard.mjs';

export const TEAM_AGENTS_DIR = '.agents';
export const TEAM_SHARED_DIR = 'teams';
const TEAM_PREFIX = 'team';
const MAX_NUMBER = 9999;

const fail = (code, message) => Object.assign(new Error(message), { code });

/** An absolute path to an existing directory, normalized. */
export async function resolveProjectRoot(root) {
  if (typeof root !== 'string' || !root.trim()) throw fail('invalid-arguments', 'Provide root, the absolute path of the project directory.');
  const value = root.trim();
  if (!path.isAbsolute(value)) throw fail('invalid-arguments', 'root must be an absolute path to the project directory.');
  const resolved = path.resolve(value);
  const info = await stat(resolved).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!info?.isDirectory()) throw fail('invalid-arguments', `The project directory does not exist: ${resolved}`);
  return resolved;
}

export const sameTeamRoot = (left, right) => worktreePathKey(left) === worktreePathKey(right);

/** Create <root>/.agents/team<N> with the lowest free N, plus its shared folder. */
export async function createTeamDirectory(projectRoot) {
  const agentsDir = path.join(projectRoot, TEAM_AGENTS_DIR);
  await mkdir(agentsDir, { recursive: true });
  for (let number = 1; number <= MAX_NUMBER; number++) {
    const name = TEAM_PREFIX + number;
    const dir = path.join(agentsDir, name);
    try { await mkdir(dir); }
    catch (error) {
      if (error.code === 'EEXIST') continue;
      throw error;
    }
    await mkdir(path.join(dir, TEAM_SHARED_DIR), { recursive: true });
    return { name, root: projectRoot, dir };
  }
  throw fail('team-number-exhausted', `No free team number under ${agentsDir}.`);
}

/** Undo createTeamDirectory while both folders are still empty. */
export async function releaseTeamDirectory(team) {
  await rmdir(path.join(team.dir, TEAM_SHARED_DIR)).catch(() => {});
  await rmdir(team.dir).catch(() => {});
}

const RESERVED_DEVICE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

export const isFolderName = name => !(name === '.' || name === '..' || /[<>:"/\\|?*]/.test(name) || /[. ]$/.test(name)
  || RESERVED_DEVICE.test(name));

/** A member in a team owns a folder of the same name, so the name must be one path segment. */
export function assertFolderName(name) {
  if (!isFolderName(name)) {
    throw fail('invalid-name', `“${name}” cannot be a folder name. In a team, use a member name without <>:"/\\|?*, a trailing dot or space, or a device name.`);
  }
  return name;
}

/** The given name first, then the same stem with the next numbers: worker, worker2…; worker1, worker2… */
export function* memberNameCandidates(base) {
  yield base;
  const match = /^(.*?)(\d+)$/.exec(base);
  const stem = match ? match[1] : base;
  let next = match ? Number(match[2]) + 1 : 2;
  for (let count = 0; count < MAX_NUMBER; count++, next++) yield stem + next;
}

/** Create <team>/<name> exclusively; undefined when the name is already taken there. */
export async function reserveMemberFolder(team, name) {
  // The team folder may have been cleared since the team was created.
  await mkdir(path.join(team.dir, TEAM_SHARED_DIR), { recursive: true });
  const folder = path.join(team.dir, name);
  try {
    await mkdir(folder);
    return folder;
  } catch (error) {
    if (error.code === 'EEXIST') return undefined;
    throw error;
  }
}

/** Remove a reserved folder that no member took; a folder with content stays. */
export async function releaseMemberFolder(folder) {
  if (folder) await rmdir(folder).catch(() => {});
}

/** The prompt a member receives: its folders first, then its preset prompt. */
export function memberPromptField(record) {
  const folders = record?.teamFolder && record?.teamDir
    ? `你的目录：${record.teamFolder}。你自己测试用的临时脚本、工具、文档放这里；公用、非你专项使用的放 ${path.join(record.teamDir, TEAM_SHARED_DIR)}。`
    : undefined;
  const preset = typeof record?.presetPrompt === 'string' && record.presetPrompt.trim() ? record.presetPrompt.trim() : undefined;
  const prompt = [folders, preset].filter(Boolean).join('\n\n');
  return prompt ? { presetPrompt: prompt } : {};
}

/** Delete a removed member's folder: only a direct child of its team folder, reached without links. */
export async function removeMemberFolder(record, removeTree) {
  if (!record?.teamFolder || !record?.teamDir) return false;
  const folder = path.resolve(record.teamFolder);
  const teamDir = path.resolve(record.teamDir);
  const base = path.basename(folder);
  if (worktreePathKey(path.dirname(folder)) !== worktreePathKey(teamDir)
      || (process.platform === 'win32' ? base.toLowerCase() : base) === TEAM_SHARED_DIR) return false;
  if (!(await plainDirectoryPath(teamDir, folder))) return false;
  await removeTree(folder, { recursive: true, force: true });
  return true;
}
