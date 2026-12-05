import { mkdirSync } from 'node:fs';
import path from 'node:path';

export function isolatedEnvironment(root, temp = path.join(root, 'tmp')) {
  const home = path.join(root, 'home');
  const roaming = path.join(home, 'AppData', 'Roaming');
  const local = path.join(home, 'AppData', 'Local');
  for (const directory of [temp, roaming, local]) mkdirSync(directory, { recursive: true });
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(?:PATH|PATHEXT|SYSTEMROOT|WINDIR|SYSTEMDRIVE|COMSPEC|PROGRAMFILES(?:\(X86\))?|PROGRAMDATA|PROCESSOR_ARCHITECTURE|NUMBER_OF_PROCESSORS|OS|LANG|LC_ALL)$/i.test(key)));
  const drive = path.parse(home).root.slice(0, 2);
  return { ...env, HOME: home, USERPROFILE: home, HOMEDRIVE: drive, HOMEPATH: home.slice(drive.length),
    APPDATA: roaming, LOCALAPPDATA: local, TEMP: temp, TMP: temp, TMPDIR: temp,
    XDG_CONFIG_HOME: path.join(home, '.config'), XDG_DATA_HOME: path.join(home, '.local', 'share'),
    CLAUDE_CONFIG_DIR: path.join(home, '.claude'),
    AGY_HOME: path.join(home, '.agy'), GEMINI_CLI_HOME: home,
    ANTIGRAVITY_APP_DATA_DIR: path.join(home, 'antigravity'),
    FUTUREAIDE_TEST_ADMISSION_BASE: temp,
    PSModuleAnalysisCachePath: path.join(temp, 'PSModuleAnalysisCache'),
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(home, 'gitconfig'),
    GIT_TERMINAL_PROMPT: '0', npm_config_userconfig: path.join(home, 'npmrc'),
    npm_config_globalconfig: path.join(home, 'global-npmrc'),
    npm_config_cache: path.join(root, 'npm-cache'),
    npm_config_offline: 'true', npm_config_update_notifier: 'false' };
}
