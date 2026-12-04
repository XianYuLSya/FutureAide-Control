import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { agyFamily, filterModelCatalog } from './model-selection.mjs';
import { replaceStateFile } from './replace-state-file.mjs';

export const MODEL_TARGETS = Object.freeze(['codex-cli', 'claude-cli', 'agy-cli']);
export const INSTALLED_MODEL_DEFAULTS_FOR = 'FUTUREAIDE_DEFAULT_MODELS_FOR';
const installedConfig = fileURLToPath(new URL('../.runtime/config.json', import.meta.url));
export const defaultModelsConfigPath = (home = homedir()) =>
  path.join(home, '.config', 'futureaide-control', 'models.json');

const modelError = (code, message) => Object.assign(new Error(message), { code });
const modelConfigError = message => modelError('invalid-models-config', message);
const isObject = value => value && typeof value === 'object' && !Array.isArray(value);

function modelList(value, target) {
  if (!Array.isArray(value) || value.some(id => typeof id !== 'string' || !id.trim() || /[\s,]/u.test(id.trim()))) {
    throw modelConfigError(`models.${target} must be an array of model IDs.`);
  }
  const models = new Map();
  const families = new Set();
  for (const id of value) {
    const trimmed = id.trim();
    const family = target === 'agy-cli' ? agyFamily(trimmed) : undefined;
    if (family && !family.tier) families.add(family.family);
    const key = trimmed.toLowerCase();
    if (!models.has(key)) models.set(key, { id: family ? key : trimmed, family });
  }
  return [...models.values()].filter(({ family }) => !family?.tier || !families.has(family.family)).map(({ id }) => id);
}

function normalizeModels(value) {
  if (value === undefined) return {};
  if (!isObject(value)) throw modelConfigError('models must map backend names to arrays of model IDs.');
  for (const target of Object.keys(value)) {
    if (!MODEL_TARGETS.includes(target)) throw modelConfigError(`Unknown models backend "${target}".`);
  }
  return Object.fromEntries(Object.entries(value).map(([target, list]) => [target, modelList(list, target)]));
}

async function readObject(filename) {
  let data;
  try { data = await readFile(filename, 'utf8'); }
  catch (error) {
    if (error.code === 'ENOENT') return {};
    throw error;
  }
  try {
    const value = JSON.parse(data.replace(/^\uFEFF/, ''));
    if (isObject(value)) return value;
  } catch { /* Report the source below. */ }
  throw modelConfigError(`Cannot parse model settings in ${filename}; provide a JSON object.`);
}

function resolveModelsPath(value, filename) {
  if (typeof value !== 'string' || !value.trim()) throw modelConfigError('modelsConfigPath must be a non-empty path.');
  return path.resolve(filename ? path.dirname(filename) : process.cwd(), value.trim());
}

function hasModelSettings(value) {
  return value.models !== undefined || value.modelsConfigPath !== undefined;
}

function sameConfigPath(filename, other) {
  if (!other) return false;
  const resolved = path.resolve(other);
  return process.platform === 'win32'
    ? filename.toLowerCase() === resolved.toLowerCase()
    : filename === resolved;
}

function officialRuntime(filename) {
  // A launcher can supply the old default through FUTUREAIDE_CONFIG. Bind its
  // fallback to that file so another explicit configuration stays isolated.
  return sameConfigPath(filename, installedConfig)
    || (sameConfigPath(filename, process.env[INSTALLED_MODEL_DEFAULTS_FOR])
      && sameConfigPath(filename, process.env.FUTUREAIDE_CONFIG));
}

export async function loadModelSettings({ filename, profileFile, useDefault }) {
  const envFile = process.env.FUTUREAIDE_MODELS_CONFIG?.trim();
  const readModelSettings = async () => {
    if (envFile) {
      const file = resolveModelsPath(envFile);
      return { file, external: true, models: normalizeModels(await readObject(file)) };
    }
    let file = filename;
    let value = await readObject(file);
    if (profileFile) {
      const profile = await readObject(profileFile);
      if (hasModelSettings(profile)) {
        value = profile;
        file = profileFile;
      }
    }
    if (value.models !== undefined) return { file, external: false, models: normalizeModels(value.models) };
    if (value.modelsConfigPath !== undefined || useDefault || officialRuntime(filename)) {
      file = value.modelsConfigPath === undefined
        ? defaultModelsConfigPath()
        : resolveModelsPath(value.modelsConfigPath, file);
      return { file, external: true, models: normalizeModels(await readObject(file)) };
    }
    return { file, external: false, models: {} };
  };
  const { models, file, external } = await readModelSettings();
  return { models, modelsConfigPath: external ? file : undefined, readModelSettings };
}

export async function configuredModelList(config, target) {
  if (!MODEL_TARGETS.includes(target)) return undefined;
  if (config?.readModelSettings) return (await config.readModelSettings()).models[target];
  if (config?.models !== undefined) return normalizeModels(config.models)[target];
  if (config?.modelsConfigPath !== undefined) {
    return normalizeModels(await readObject(resolveModelsPath(config.modelsConfigPath, config.configFile)))[target];
  }
  return undefined;
}

const boundReaders = new WeakSet();

export function visibleModelReader(target, config, readCatalog, receiver) {
  if (!MODEL_TARGETS.includes(target) || boundReaders.has(readCatalog)) return readCatalog;
  const read = async options => {
    const models = await configuredModelList(config(), target);
    if (models === undefined) return readCatalog.call(receiver, options);
    let catalog;
    try {
      if (models.length || options?.requestedModel !== undefined) {
        catalog = await readCatalog.call(receiver, { ...options, configuredModels: models });
      }
    } catch (error) {
      return { ...filterModelCatalog(undefined, target, models), modelError: error };
    }
    return filterModelCatalog(catalog, target, models);
  };
  boundReaders.add(read);
  return read;
}

async function updateModelsFile(file, external, update) {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const lock = file + '.models-lock';
  let handle;
  for (let attempt = 0; ; attempt++) {
    try { handle = await open(lock, 'wx', 0o600); break; }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      if (attempt === 100) throw modelError('models-write-busy', `Model settings are locked at ${lock}. Retry when the other write finishes.`);
      await delay(20);
    }
  }
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    const raw = await readObject(file);
    const models = normalizeModels(external ? raw : raw.models);
    update(models);
    const next = external ? models : { ...raw, models };
    await writeFile(temp, JSON.stringify(next, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    await replaceStateFile(temp, file);
    return models;
  } finally {
    await Promise.all([handle.close(), rm(temp, { force: true })]);
    await rm(lock);
  }
}

export async function modelsCommand(config, args) {
  const [action, target, ids, ...rest] = args;
  const invalid = () => modelError('invalid-arguments',
    'Use models, models set <codex-cli|claude-cli|agy-cli> m1,m2, or models reset [target].');
  if (action !== undefined && (rest.length || (target !== undefined && !MODEL_TARGETS.includes(target))
    || (action === 'set' ? !target || !ids : action !== 'reset' || ids !== undefined))) throw invalid();
  const { file, external, models } = await config.readModelSettings();
  if (action === undefined) return { models };
  const next = await updateModelsFile(file, external, current => {
    if (action === 'set') current[target] = modelList(ids.split(','), target);
    else for (const key of target ? [target] : MODEL_TARGETS) delete current[key];
  });
  return { models: next };
}
