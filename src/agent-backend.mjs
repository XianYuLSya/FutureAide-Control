// The one boundary between the shared name-addressed state machine and whichever
// target application executes the work. Each CLI and Codex Desktop supplies its own adapter.
//
// Contract (one instance per recorded name; every method async; failures throw an
// Error with a `code`, they never return a stand-in value):
//   probe()            {identity, methods, treeProtocol, reportProtocol, authReady?}
//                      Headless adapters may report current native sign-in evidence
//                      as a boolean on either the probe result or its Error.
//   create()           {sessionId, modelRequestsStarted: 0, model?} — reserve a
//                      logical session with zero model turns; a native session may
//                      be established by the first deliver and mapped internally.
//   beginTask(input)   {treeProtocol: 1, reportProtocol: 1, throughSeq?, currentModel?}
//                      currentModel here is the real control read at task start.
//   observe()          {sessionId, taskId, running, throughSeq, currentModel,
//                      modelSelectionObserved?, changes, coverage,
//                      questions[{id,state,message}],
//                      reports[{id,taskId,message,final}], tree{settled,running,nodes}}
//                      Questions and reports carry the target's stable ids; the
//                      shared layer owns delivery, backoff and cleanup thresholds.
//                      currentModel counts as the next input's model only when the
//                      backend observed the live selection. A
//                      backend that reads it back from history sets
//                      modelSelectionObserved:false, and the shared layer then calls
//                      model() for the real control instead of trusting it.
//   history(input)     {messages, hasMore, note?, failure?} — already normalized,
//                      at most maxMessages; the target's own event format never
//                      leaves the adapter.
//   answer(input)      {consumedQuestionIds, continuation?} — empty ids is an error.
//   deliver(input)     {accepted, status, afterSeq?} — one idempotent request.
//                      For an explicitly selected Codex name, model contains
//                      the frozen selection and explicitModel is true.
//   receipt(input)     {status, afterSeq?, result?} | undefined — undefined means
//                      no write was ever attempted, never "no native marker found".
//   turn(input)        {state: 'running'|'ended', correlation?, completionReason?, endSeq?, failure?}
//   models() / model() Ordered catalog of the target's models, their efforts
//                      and its default selection, and the target's real
//                      current selection for this session. model() must report
//                      what the target would actually use; it must not echo an
//                      assumed default to avoid a missing capability.
//   selectModel(input) {accepted} — Codex applies its selection at turn start.
//   cancel()           {cancelRequested}   destroy() {destroyed, message?, nativeSessionRetained?}
//   cursor()           {throughSeq} baseline used only when no observation exists.
//   history(input)     (above) already normalized, at most maxMessages.
//
// Adapter dependencies, supplied by the shared layer and never by a tool
// argument (all configuration stays inside the plugin):
//   load()                The live roster record; re-read it, do not cache it.
//   requestDirectory()    This name's private state directory for receipts.
//   readNativeState()     The target's stored state (binding, cursor, projection).
//   writeNativeState(v)   Replace that state in its own row beside the roster;
//                         false means the name is already gone. Never write into
//                         the shared record: its next save would overwrite you.
//   withHostLock(fn,{key}) Serialize host-wide work across names and processes
//                         through the shared lease table, per target (+ optional
//                         key); reuses store.locked, no second locking scheme.
//
// Headless Claude gets claudeReportConfig(requestId) for its turn-scoped stdio MCP
// and readParentSubmissions() for the same durable questions and reports as Codex.
//
// Codex Desktop deps:
//   ensureCodexReports()  Preflight, called once before a name is created. Read-only:
//                         it verifies this project's effective MCP registration points
//                         at the DEV entry over this same roster and that the entry's
//                         tools/list carries ask_parent and report_parent. It must never
//                         start a Codex session (a zero-model create stays zero-model)
//                         and never treats a healthy HTTP endpoint as evidence.
//                         -> {ready, registered:true, tools:[...], evidence?, reason?}
//   readCodexReportStatus() Same evidence, read-only, for probe()/status; it fills
//                         reportProtocol. Never starts anything, never sends a turn.
//                         -> {ready, registered, tools?, evidence?, reason?}
//   readCodexReportState() The pending explicit ask/report this name received. Both
//                         lists carry taskId (the backend filters by it).
//                         -> {questions:[{id,taskId,state,message,createdAt}],
//                         reports:[{id,taskId,message,final,createdAt}]}; read-only.
//                         Consumption belongs to the shared state machine, which owns
//                         the one queue; a backend never marks a submission consumed.
//   nativeRequest()       Codex Desktop only: the one native RPC transport used for
//                         create, send, observe, interrupt and delete. No anchor and
//                         no create_thread path exists.
import { modelCatalogSummary } from './model-selection.mjs';
import { ACTIVE_TARGETS } from './config.mjs';
import { visibleModelReader } from './visible-models.mjs';

export const TARGETS = ACTIVE_TARGETS;
export const DEFAULT_TARGET = 'codex-cli';
// Explicitly retired application targets retained in roster history.
export const REMOVED_TARGETS = Object.freeze(['claude-desktop']);
// Deliveries and terminal cleanup stay in the shared state machine; a backend
// only observes, delivers one idempotent request, and reports its own receipt.
export const BACKEND_METHODS = Object.freeze(['probe', 'create', 'beginTask', 'observe', 'history', 'answer',
  'deliver', 'receipt', 'turn', 'models', 'model', 'selectModel', 'cancel', 'destroy', 'cursor']);

const fail = (code, message) => Object.assign(new Error(message), { code });
export { isWaitInvocation, isWaitShellCommand, isWaitToolName } from './wait-invocation.mjs';
export const backendNotReady = (target, missing = []) => fail('backend-not-ready',
  `The ${target} backend is not available in this build${missing.length ? `: it does not provide ${missing.join(', ')}` : ''}. No subagent was created and no task was sent to another backend.`);
export const invalidTarget = value => fail('invalid-target',
  `target must be one of ${TARGETS.join(' / ')}; received ${JSON.stringify(value)}.`);
export const retiredDsh = () => fail('target-retired', 'The DSH target is retired. Its existing records are read-only.');
export const removedTarget = target => fail('backend-not-ready',
  `The ${target} target was removed from this build: it drove the user's own application window by simulating the mouse, keyboard and clipboard. This record is read-only and no local work is attempted for it; create a subagent on ${TARGETS.join(' / ')} instead.`);
export const isTargetDisabled = (target, config) =>
  Array.isArray(config?.disabledTargets) && config.disabledTargets.includes(String(target ?? '').trim().toLowerCase());
export const targetDisabled = target => fail('target-disabled',
  `The ${target} target is disabled in this installation's configuration (disabledTargets).`);

export function normalizeTarget(value) {
  if (value === undefined || value === null) return DEFAULT_TARGET;
  if (value === 'dsh') throw retiredDsh();
  if (!TARGETS.includes(value)) throw invalidTarget(value);
  return value;
}
// Older roster entries can reference an unavailable backend. Keep them readable.
export const isUnavailableStoredTarget = target => typeof target === 'string' && target.length > 0 && !TARGETS.includes(target);
export function targetOf(record) {
  const value = record?.target ?? 'dsh';
  return isUnavailableStoredTarget(value) ? value : normalizeTarget(value);
}

// Display name of the application behind a target, used in user-facing text.
// DSH keeps its historical wording; a removed target falls back to its own id.
export const TARGET_LABELS = Object.freeze({ dsh: 'DSH', 'codex-desktop': 'Codex Desktop', 'codex-cli': 'Codex CLI', 'claude-cli': 'Claude CLI', 'agy-cli': 'Antigravity CLI' });
export function hostLabel(record) {
  const target = targetOf(record);
  return TARGET_LABELS[target] ?? target;
}

const reason = error => ({ code: error?.code ?? 'operation-failed', message: String(error?.message ?? error).slice(0, 400),
  ...(error?.discoveryReason ? { discoveryReason: error.discoveryReason } : {}) });

export { codexCleanupPreflightError, isCodexTransientTimeout } from './codex-native-errors.mjs';

// Catalog reads are diagnostic: an unavailable catalog must not hide the
// registration evidence or substitute a default from the other application.
export async function readStatusModels(readCatalog) {
  try {
    const catalog = await readCatalog();
    const summary = modelCatalogSummary(catalog);
    return { ...summary, ...(catalog?.visibleModelTarget ? { configuredModels: summary.models } : {}),
      ...(catalog?.modelError ? { modelError: reason(catalog.modelError) } : {}) };
  }
  catch (error) { return { models: [], defaultModel: null, modelError: reason(error) }; }
}

/**
 * Readiness of one target without starting a model or a session: import the
 * adapter, check the whole contract, then read its readiness and model catalog. An adapter that is
 * absent, incomplete, or reports unfinished protocols is ready:false with the
 * concrete reason; nothing here ever answers for another target.
 * @param {string} target TARGETS entry.
 * @param {object} options Injected adapters, a probe record, and the adapter's
 * private request directory. Probe must not write anything.
 */
export async function diagnoseTarget(target, { adapters = {}, record = {}, requestDirectory = () => '', deps = {}, adapterLoader = adapterFactory,
  config, probeOptions } = {}) {
  const wanted = normalizeTarget(target);
  const headless = ['claude-cli', 'codex-cli', 'agy-cli'].includes(wanted);
  const authStatus = evidence => headless
    ? { authReady: typeof evidence?.authReady === 'boolean' ? evidence.authReady : null }
    : {};
  const modelConfig = () => config ?? deps.config;
  const unavailable = async status => {
    const models = await readStatusModels(visibleModelReader(wanted, modelConfig, async () => undefined));
    return { ...status, ...authStatus(), ...(models.configuredModels || models.modelError ? models : {}) };
  };
  if (isTargetDisabled(wanted, config ?? deps?.config)) {
    return unavailable({ ready: false, present: true, disabled: true, reason: reason(targetDisabled(wanted)) });
  }
  let factory;
  try { factory = await adapterLoader(wanted, adapters); }
  catch (error) { return unavailable({ ready: false, present: true, reason: reason(error) }); }
  if (typeof factory !== 'function') return unavailable({ ready: false, present: false, reason: reason(backendNotReady(wanted)) });
  let backend;
  try { backend = await factory(record, { load: () => record, requestDirectory, config, ...deps }); }
  catch (error) { return unavailable({ ready: false, present: true, reason: reason(error) }); }
  const missing = BACKEND_METHODS.filter(method => typeof backend?.[method] !== 'function');
  if (missing.length) return unavailable({ ready: false, present: true, reason: reason(backendNotReady(wanted, missing)) });
  const readCatalog = visibleModelReader(wanted, modelConfig, backend.models, backend);
  let probe;
  try { probe = await backend.probe(probeOptions); }
  catch (error) {
    // CLI catalogs are available locally before login or proxy startup. Preserve both
    // the IDs, any resolved route summary, and the actual reason a turn cannot start.
    return { ready: false, present: true, reason: reason(error), ...authStatus(error),
      ...(error?.route ? { route: error.route } : {}),
      ...(headless ? await readStatusModels(() => readCatalog.call(backend)) : {}) };
  }
  const capabilities = { methods: probe?.methods ?? [], treeProtocol: probe?.treeProtocol ?? null,
    reportProtocol: probe?.reportProtocol ?? null, ...authStatus(probe),
    ...(probe?.route ? { route: probe.route } : {}),
    ...await readStatusModels(() => readCatalog.call(backend)) };
  if (capabilities.treeProtocol !== 1) return { ready: false, present: true, ...capabilities,
    reason: { code: 'tree-protocol-required', message: `The ${wanted} adapter has not completed its task-tree protocol. No subagent can be created on it yet.` } };
  if (capabilities.reportProtocol !== 1) return { ready: false, present: true, ...capabilities,
    reason: { code: 'report-protocol-required', message: `The ${wanted} adapter has not completed its explicit-report protocol. No subagent can be created on it yet.` } };
  return { ready: true, present: true, ...capabilities };
}

/** Refuse a backend that cannot honor the whole contract instead of degrading quietly. */
export function assertBackend(backend, target) {
  const missing = BACKEND_METHODS.filter(method => typeof backend?.[method] !== 'function');
  if (missing.length) throw backendNotReady(target, missing);
  return backend;
}

async function adapterFactory(target, adapters = {}) {
  if (typeof adapters?.[target] === 'function') return adapters[target];
  const entry = {
    'codex-desktop': ['./codex-backend.mjs', 'createCodexBackend'],
    'codex-cli': ['./codex-cli-backend.mjs', 'createCodexCliBackend'],
    'claude-cli': ['./claude-cli-backend.mjs', 'createClaudeCliBackend'],
    'agy-cli': ['./agy-cli-backend.mjs', 'createAgyCliBackend'],
  }[target];
  if (!entry) return undefined;
  const moduleUrl = new URL(entry[0], import.meta.url);
  let module;
  try { module = await import(moduleUrl.href); }
  catch (error) {
    // Only the absent adapter file falls back to not-ready; a broken adapter must
    // surface its own error instead of looking like a missing backend.
    if (error?.code === 'ERR_MODULE_NOT_FOUND' && error.url === moduleUrl.href) return undefined;
    throw error;
  }
  return module[entry[1]];
}

/**
 * Build the single backend for one recorded subagent.
 * @param {object} record Live roster record; `load()` re-reads it per call so a
 * new task id or state never hides behind a cached binding.
 * @param {object} options Target, injected adapters and their dependencies.
 */
export async function resolveBackend(record, { target, adapters = {}, load = () => record, deps = {}, adapterLoader = adapterFactory, config } = {}) {
  const requested = target ?? targetOf(record);
  if (REMOVED_TARGETS.includes(requested)) throw removedTarget(requested);
  const wanted = normalizeTarget(requested);
  if (isTargetDisabled(wanted, config ?? deps?.config)) throw targetDisabled(wanted);
  const factory = await adapterLoader(wanted, adapters);
  if (typeof factory !== 'function') throw backendNotReady(wanted);
  const backend = assertBackend(await factory(load(), { load, config, ...deps }), wanted);
  const models = visibleModelReader(wanted, () => config ?? deps.config, backend.models, backend);
  return models === backend.models ? backend : Object.create(backend, { models: { value: models } });
}
