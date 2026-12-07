import { readEndedCompactSwitch } from './compact-switch-managed.mjs';
import { memberPromptField } from './team-folders.mjs';
import { answerCliQuestions } from './cli-question-selection.mjs';
import { visibleModelReader } from './visible-models.mjs';
// Headless Google Antigravity CLI (`agy-cli`) backend implementing all 15 `BACKEND_METHODS`.
import { createHash } from 'node:crypto';
import path from 'node:path';
import { BACKEND_METHODS } from './agent-backend.mjs';
import { publicRouteSummary } from './cli-proxy.mjs';
import { checkWorkerCapacity } from './process-cage.mjs';
import { cancelCliRequest, observeCliTurnExit, pendingCliStopId } from './cli-turn-cancel.mjs';
import * as cliRunner from './agy-cli-runner.mjs';

const coverage = {
  source: 'agy-cli',
  complete: false,
  note: 'File attribution uses the shared before/after workspace comparison.',
};
export const CLI_STALLED_THRESHOLD_SECONDS = 180;
const fail = (code, message, extra) => Object.assign(new Error(message), { code, ...extra });
const usageFields = [...cliRunner.AGY_TOKEN_FIELDS, 'durationMs'];
const archivedUsageCache = new Map();
const ARCHIVED_USAGE_CACHE_SIZE = 128;

function sumUsageList(items) {
  const totals = {};
  const unknownRequests = {};
  for (const field of usageFields) {
    let known = 0;
    let total = 0;
    for (const item of items) {
      if (item[field] === undefined) continue;
      total += item[field];
      known++;
    }
    if (known) totals[field] = total;
    if (known !== items.length) unknownRequests[field === 'durationMs' ? 'durationSec' : field] = items.length - known;
  }
  return {
    usage: Object.keys(totals).length ? {
      inputTokens: totals.inputTokens ?? 0,
      outputTokens: totals.outputTokens ?? 0,
      cachedTokens: totals.cachedTokens ?? 0,
      totalTokens: totals.totalTokens ?? 0,
      durationSec: Math.round((totals.durationMs ?? 0) / 10) / 100,
    } : undefined,
    unknownRequests,
  };
}

function requestUsage(sample, baselines) {
  const id = sample?.conversationId;
  const previous = baselines.get(id);
  const fromZero = id && sample.newConversation && !baselines.has(id);
  const usage = {};
  const next = {};
  for (const field of cliRunner.AGY_TOKEN_FIELDS) {
    const current = sample?.counters?.[field];
    const base = fromZero ? 0 : previous?.[field];
    const steps = sample?.stepTotals?.[field];
    const delta = current !== undefined && base !== undefined && current >= base ? current - base : undefined;
    usage[field] = steps !== undefined && (delta === undefined || steps > delta) ? steps : delta;
    // Zero or a matching native step sum corroborates a reset. After any
    // other decrease the next request cannot use this field as a baseline.
    if (base === undefined || current >= base || current === 0 || current === steps) next[field] = current;
  }
  if (id) baselines.set(id, next);
  else for (const key of baselines.keys()) baselines.set(key, undefined);
  const durationMs = Date.parse(sample?.executionEndedAt) - Date.parse(sample?.executionStartedAt);
  if (durationMs >= 0) usage.durationMs = durationMs;
  return usage;
}

function formatRunningActivity(native, nowMs = Date.now()) {
  if (native?.cleanupPending) return { stalled: false, waitingInFlight: false, activity: '进程待清理' };
  if (native?.waitingInFlight === true) {
    return { stalled: false, waitingInFlight: true, activity: '等待下属收工' };
  }
  const refIso = native?.lastEventAt ?? native?.updatedAt ?? native?.startedAt;
  const parsedMs = typeof refIso === 'string' && refIso ? Date.parse(refIso) : NaN;
  const hasTimestamp = Number.isFinite(parsedMs);
  const hasStep = typeof native?.lastStep === 'string' && native.lastStep.trim().length > 0;
  if (!hasTimestamp && !hasStep) return { stalled: false, waitingInFlight: false, activity: 'running' };
  const step = hasStep ? native.lastStep.trim() : '运行中';
  if (!hasTimestamp) return { stalled: false, waitingInFlight: false, activity: step };
  const silentSec = Math.max(0, Math.floor((nowMs - parsedMs) / 1000));
  if (silentSec >= CLI_STALLED_THRESHOLD_SECONDS) {
    return { stalled: true, waitingInFlight: false, silentSeconds: silentSec, activity: `⚠ 已静默 ${silentSec}s · ${step}` };
  }
  return { stalled: false, waitingInFlight: false, silentSeconds: silentSec, activity: `${silentSec}s前 · ${step}` };
}

const agyBackend = {
  target: 'agy-cli', host: 'Antigravity CLI', provider: 'antigravity', sessionKey: 'conversationId',
  probe: cliRunner.probeAgyCli, start: cliRunner.startAgyTurn, read: cliRunner.readAgyTurn,
  cancel: cliRunner.cancelAgyTurn, models: cliRunner.readAgyCliModels,
  readArchivedUsage: cliRunner.readAgyArchivedUsage,
  cliPath: 'agyCliPath', reportConfig: 'agyCliReportConfig', missingTurn: 'agy-turn-not-found',
};

export function createAgyCliBackend(record, deps = {}) {
  const runner = deps.runner ?? cliRunner;
  return createHeadlessStreamBackend(record, { ...deps, runner: {
    probe: runner.probeAgyCli, start: runner.startAgyTurn, read: runner.readAgyTurn,
    cancel: runner.cancelAgyTurn, models: runner.readAgyCliModels,
    readArchivedUsage: runner.readAgyArchivedUsage,
  } }, agyBackend);
}

function createHeadlessStreamBackend(record, deps, profile) {
  const { target, host, provider, sessionKey } = profile;
  const load = deps.load ?? (() => record);
  const runner = { ...profile, ...deps.runner };
  const nowFn = deps.now ?? (() => Date.now());
  const state = () => ({ seq: 0, requests: {}, answers: {}, answered: [], ...deps.readNativeState?.() });
  const save = value => {
    if (!deps.writeNativeState) throw fail(target + '-state-unavailable', 'The shared native-state store is required.');
    if (deps.writeNativeState(value) === false) throw fail('agent-not-found', 'The managed ' + host + ' name was removed.');
  };
  const callbacksReady = () => typeof deps.readParentSubmissions === 'function'
    && (typeof deps[profile.reportConfig] === 'function' || deps.callerEnv !== undefined);

  async function preflight() {
    const result = await runner.probe({
      ...(deps.config?.[profile.cliPath] ? { cliPath: deps.config[profile.cliPath] } : {}),
      config: deps.config ?? {},
      workspace: load().workspace,
      stateDirectory: deps.stateDirectory ?? deps.config?.stateDirectory,
      ...(deps.resolveRoute ? { resolveRoute: deps.resolveRoute } : {}),
    });
    if (!result?.ok) {
      throw fail(result?.code ?? target + '-not-ready', result?.error ?? host + ' is not ready.', {
        authReady: typeof result?.authReady === 'boolean' ? result.authReady : null,
        ...(result?.route ? { route: publicRouteSummary(result.route) } : {}),
      });
    }
    return result;
  }

  async function submissions(value) {
    const taskId = load().task?.taskId;
    const { questions = [], reports = [] } = await deps.readParentSubmissions();
    return {
      questions: questions
        .filter(q => q.taskId === taskId)
        .map(q => (value.answered.includes(q.id) ? { ...q, state: 'answered' } : q)),
      reports: reports.filter(r => r.taskId === taskId),
    };
  }

  function directory(requestId) {
    if (!/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,119}$/.test(requestId)) {
      throw fail('invalid-dispatch', 'Invalid request id.', { terminal: true });
    }
    return path.join(deps.requestDirectory(), target, 'turns', requestId);
  }

  async function archivedUsage(id, request) {
    if (!runner.readArchivedUsage || !deps.requestDirectory || !request.terminal) return undefined;
    const dir = directory(id);
    const cached = archivedUsageCache.get(dir);
    if (cached?.taskId === request.taskId) return cached.sample;
    const sample = await runner.readArchivedUsage(dir, id, request.taskId).catch(() => undefined);
    if (sample) {
      archivedUsageCache.set(dir, { taskId: request.taskId, sample });
      if (archivedUsageCache.size > ARCHIVED_USAGE_CACHE_SIZE) archivedUsageCache.delete(archivedUsageCache.keys().next().value);
    }
    return sample;
  }

  async function refresh(value, native, reusedPids) {
    const id = value.active ?? pendingCliStopId(value, load().task);
    if (!id) return undefined;
    const request = value.requests[id];
    if (request.cageStopPending) return { state: 'running', requestId: id, cleanupPending: true };
    try { native ??= await runner.read(directory(id)); }
    catch (error) {
      if (request?.status === 'unknown' && error?.code === profile.missingTurn) {
        request.status = 'retryable';
        delete value.active;
        save(value);
        return undefined;
      }
      throw error;
    }

    native = await observeCliTurnExit(native, request, reusedPids);
    const refused = native?.notSent === true || native?.error?.notSent === true;
    const next = refused ? 'rejected' : 'accepted';
    let changed = request.status !== next;
    request.status = next;
    if (!request.startedAt && native.executionStartedAt) {
      request.startedAt = native.executionStartedAt;
      changed = true;
    }

    if (typeof native.conversationId === 'string' && native.conversationId
        && (native.conversationId !== value[sessionKey] || (native.sessionCwd && native.sessionCwd !== value.sessionCwd))) {
      value[sessionKey] = native.conversationId;
      if (native.sessionCwd) value.sessionCwd = native.sessionCwd;
      changed = true;
    }
    if (native.usageSample && JSON.stringify(native.usageSample) !== JSON.stringify(request.usageSample)) {
      request.usageSample = native.usageSample;
      changed = true;
    }
    const observedModel = native.model || native.requestedModel || request.model?.model || null;
    const observedEffort = native.actualEffort ?? request.model?.reasoningEffort ?? undefined;
    if (observedModel && (observedModel !== value.currentModel?.model
        || observedEffort !== value.currentModel?.reasoningEffort)) {
      value.currentModel = {
        provider,
        model: observedModel,
        ...(observedEffort ? { reasoningEffort: observedEffort } : {}),
      };
      changed = true;
    }
    if ((native.sessionStarted || native.state === 'ended') && !value.started) {
      value.started = true;
      changed = true;
    }
    if (native.state !== 'running') {
      const lastActivity = native.lastActivity;
      const failure = native.state === 'failed'
        ? (refused
          ? {
            source: 'dispatch',
            code: native.error?.code ?? 'dispatch-refused',
            message: native.error?.message ?? 'The dispatch was refused before anything ran.',
          }
          : {
            source: 'model',
            code: target + '-failed',
            message: 'The ' + host + ' turn failed.',
            ...native.error,
          })
        : undefined;
      const kind = failure ? 'error' : native.state === 'cancelled' ? 'cancelled' : 'completed';
      request.terminal = {
        ...(lastActivity ? { lastActivity } : {}),
        completionReason: failure ? { kind, error: failure } : { kind },
        endSeq: ++value.seq,
        ...(failure ? { failure } : {}),
      };
      if (!value.started) delete value[sessionKey];
      delete value.active;
      changed = true;
    }
    if (changed) save(value);
    return native;
  }

  async function cancel() {
    return cancelCliRequest(state(), load().task, { directory, readTurn: runner.read, stopTurn: runner.cancel,
      refresh, save, missingTurn: profile.missingTurn, host, killCage: deps.killCage });
  }

  const backend = {
    target,
    labels: { host, bridge: 'The ' + host + ' runner' },
    requiredMethods: BACKEND_METHODS,

    async probe() {
      let info;
      if (!load().created) info = await preflight();
      return {
        identity: { application: target },
        methods: BACKEND_METHODS,
        treeProtocol: 1,
        reportProtocol: callbacksReady() ? 1 : null,
        authReady: typeof info?.authReady === 'boolean' ? info.authReady : null,
        ...(info?.route ? { route: publicRouteSummary(info.route) } : {}),
      };
    },

    async create() {
      if (!callbacksReady()) {
        throw fail(target + '-report-not-ready', 'The ' + host + ' parent-report bridge is unavailable.');
      }
      await preflight();
      save(state());
      return { sessionId: load().sessionId, modelRequestsStarted: 0 };
    },

    async beginTask() {
      const value = state();
      await refresh(value);
      const taskId = load().task?.taskId;
      if (taskId !== value.taskId) {
        value.taskId = taskId;
        value.answered = [];
        value.answers = {};
        save(value);
      }
      return {
        treeProtocol: 1,
        reportProtocol: 1,
        throughSeq: value.seq,
        ...(value.currentModel ? { currentModel: value.currentModel } : {}),
      };
    },

    async observe() {
      const value = state();
      const native = await refresh(value);
      const running = native?.state === 'running';
      const current = load();
      const status = running ? 'running' : 'idle';
      const liveActivity = running ? formatRunningActivity(native, nowFn()) : { stalled: false, waitingInFlight: false, activity: 'idle' };
      const taskEntries = Object.entries(value.requests).filter(([, request]) => request.taskId === current.task?.taskId);
      const taskRequests = taskEntries.map(([, request]) => request);
      const last = taskRequests.at(-1);
      const [lastRequestId, lastBusiness] = taskEntries.findLast(([id]) =>
        !current.task?.dispatches?.some(dispatch => dispatch.requestId === id && dispatch.reminder)) ?? [];
      const failed = !running ? lastBusiness?.terminal?.failure
        : native.cleanupPending && native.requestId === lastRequestId ? native.error : undefined;
      const turnFailure = failed && { requestId: lastRequestId, ...failed,
        ...(lastBusiness?.terminal?.lastActivity ? { lastActivity: lastBusiness.terminal.lastActivity } : {}) };
      const entries = Object.entries(value.requests)
        .filter(([, request]) => request.status === 'accepted' || request.usageSample || request.usage)
        .sort(([, a], [, b]) => (a.terminal?.endSeq ?? Number.MAX_SAFE_INTEGER) - (b.terminal?.endSeq ?? Number.MAX_SAFE_INTEGER));
      const baselines = new Map();
      const agentUsages = [];
      const taskUsages = [];
      const durationSources = new Set();
      for (const [id, request] of entries) {
        const sample = request.usageSample ?? await archivedUsage(id, request);
        const usage = requestUsage(sample, baselines);
        agentUsages.push(usage);
        if (request.taskId === current.task?.taskId) {
          taskUsages.push(usage);
          if (sample?.durationSource) durationSources.add(sample.durationSource);
        }
      }
      const { usage: taskUsage, unknownRequests } = sumUsageList(taskUsages);
      const { usage: agentUsage } = sumUsageList(agentUsages);
      return {
        sessionId: current.sessionId,
        taskId: current.task?.taskId,
        running,
        ...(native?.cleanupPending ? { cancelPending: true } : {}),
        stalled: liveActivity.stalled,
        waitingInFlight: liveActivity.waitingInFlight === true,
        activity: liveActivity.activity,
        ...(turnFailure ? { turnFailure } : {}),
        ...(last?.lastStep ? { lastStep: last.lastStep } : {}),
        ...(liveActivity.silentSeconds !== undefined ? { silentSeconds: liveActivity.silentSeconds } : {}),
        throughSeq: value.seq,
        currentModel: value.currentModel,
        modelSelectionObserved: false,
        ...(taskUsage ? { usage: taskUsage } : {}),
        ...(taskUsages.length ? { usageDetails: {
          source: 'agy-cli', tokenUnit: 'tokens', durationUnit: 'seconds',
          durationSources: [...durationSources], unknownRequests,
        } } : {}),
        ...(agentUsage ? { agentUsage } : {}),
        changes: [],
        coverage,
        ...(await submissions(value)),
        tree: {
          settled: !running,
          running,
          ...(failed ? { rootSummary: { ready: true, state: 'failed', reply: failed.message } } : {}),
          nodes: [{
            sessionId: current.sessionId,
            parentSessionId: null,
            name: current.name,
            status,
            activity: liveActivity.activity,
            ...(liveActivity.waitingInFlight ? { waitingInFlight: true } : {}),
            ...(liveActivity.stalled ? { stalled: true } : {}),
            changes: [],
            coverage,
          }],
        },
      };
    },

    async history({ targetSessionId, maxMessages = 20, requestId } = {}) {
      const current = load();
      if (targetSessionId && targetSessionId !== current.sessionId) {
        throw fail('unknown-owned-node', 'Unknown ' + host + ' session.');
      }
      const value = state();
      const messages = [];
      const ids = Object.keys(value.requests).filter(
        id => value.requests[id].taskId === current.task?.taskId
          && (value.requests[id].status === 'accepted' || value.requests[id].terminal?.failure),
      );
      let hasMore = false;
      for (let index = ids.length - 1; index >= 0; index--) {
        const native = await runner.read(directory(ids[index]));
        messages.unshift(...(native.messages ?? []));
        if (native.messagesDropped > 0 || messages.length >= maxMessages) {
          hasMore = native.messagesDropped > 0 || messages.length > maxMessages || index > 0;
          break;
        }
      }
      const failure = value.requests[requestId ?? ids.at(-1)]?.terminal?.failure;
      return { messages: messages.slice(-maxMessages), hasMore, ...(failure ? { failure } : {}) };
    },

    async answer(input) {
      return answerCliQuestions(input, { value: state(), load, submissions, save });
    },

    async compactSwitchRequest(runId) {
      return readEndedCompactSwitch({ record: load(), value: state(), runId, directory: directory(runId),
        refresh, readTurn: runner.read, nativeSessionKey: 'conversationId' });
    },

    async deliver({ requestId, message, model, explicitModel, priority,
      writeBlockReason, compactSwitchFrom } = {}) {
      if (!message?.trim() || !requestId || (explicitModel === true && !model?.model) || (model && !model.model)) {
        throw fail('invalid-dispatch', 'A request id, message and consistent model selection are required.', { terminal: true });
      }
      const dir = directory(requestId);
      const value = state();
      const native = await refresh(value);
      const hash = createHash('sha256').update(message).digest('hex');
      const prior = value.requests[requestId];
      if (prior && (prior.messageHash !== hash || prior.model?.model !== model?.model
          || prior.model?.reasoningEffort !== model?.reasoningEffort)) {
        throw fail('request-id-conflict', 'The request id already belongs to a different input.');
      }
      if (prior && prior.status !== 'retryable') {
        return { accepted: prior.status === 'accepted', status: prior.status, afterSeq: prior.afterSeq,
          ...(prior.startedAt ? { startedAt: prior.startedAt }
            : native?.requestId === requestId && native.executionPending ? { executionPending: true } : {}) };
      }
      if (value.active) return { accepted: false, status: 'retryable' };

      const managedResources = deps.callerEnv?.FUTUREAIDE_MANAGED_CLI === '1';
      if (managedResources) await checkWorkerCapacity(deps.config);
      const preflightInfo = await preflight();
      const blocked = typeof writeBlockReason === 'function' ? writeBlockReason() : undefined;
      if (blocked) {
        throw fail(blocked, `Nothing was dispatched: ${blocked === 'round-finished'
          ? 'this task round already finished'
          : blocked === 'dispatch-expired'
            ? 'this dispatch is older than its task permits'
            : `the dispatch was refused (${blocked})`}.`, { terminal: true, notSent: true });
      }

      const current = load();
      const reportConfig = typeof deps[profile.reportConfig] === 'function'
        ? deps[profile.reportConfig](requestId)
        : (deps.callerEnv ? { callerEnv: deps.callerEnv } : undefined);
      const request = {
        messageHash: hash,
        taskId: current.task?.taskId,
        afterSeq: value.seq,
        model,
        status: 'unknown',
      };
      value.requests[requestId] = request;
      value.active = requestId;
      save(value);

      try {
        const result = await runner.start({
          cli: preflightInfo.spec ?? preflightInfo.cli,
          directory: dir,
          workspace: current.workspace,
          name: current.name,
          ...memberPromptField(current),
          conversationId: compactSwitchFrom ? undefined : value[sessionKey],
          resume: !compactSwitchFrom && Boolean(value[sessionKey]),
          message,
          model: model?.model,
          effort: model?.reasoningEffort,
          reportConfig,
          callerEnv: reportConfig?.callerEnv ?? deps.callerEnv,
          requestId,
          compactSwitchFrom,
          agentId: current.agentId,
          taskId: current.task?.taskId,
          sessionId: current.sessionId,
          config: deps.config,
          priority,
          managedResources,
          ...(typeof writeBlockReason === 'function' ? { writeBlockReason } : {}),
        }, deps.resolveRoute ? { resolveRoute: deps.resolveRoute } : undefined);
        if (result?.accepted !== true && !result?.duplicate) {
          throw fail(target + '-start-refused', 'The ' + host + ' worker refused the turn.', { terminal: true });
        }
      } catch (error) {
        request.status = error.terminal ? 'rejected'
          : (error.retryable || error.retryableRead) ? 'retryable' : 'unknown';
        if (request.status !== 'unknown') delete value.active;
        save(value);
        if (request.status === 'retryable') error.retryableRead = true;
        if (request.status === 'unknown') error.uncertain = true;
        throw error;
      }

      request.status = 'accepted';
      save(value);
      return {
        accepted: true,
        status: 'accepted',
        afterSeq: request.afterSeq,
        executionPending: true,
        ...(model?.model ? { actualModel: model.model } : {}),
        ...(model?.reasoningEffort ? { actualEffort: model.reasoningEffort, actualEffortSource: 'host-readback' } : {}),
      };
    },

    async receipt({ requestId }) {
      const value = state();
      const saved = value.requests[requestId];
      const native = value.active === requestId && (saved?.status === 'unknown' || !saved?.startedAt)
        ? await refresh(value) : undefined;
      const request = value.requests[requestId];
      return request && {
        status: request.status,
        afterSeq: request.afterSeq,
        ...(request.startedAt ? { startedAt: request.startedAt }
          : native?.executionPending ? { executionPending: true } : {}),
        ...(request.status === 'rejected' ? { notSent: true, error: request.terminal?.failure } : {}),
        ...(request.status === 'failed' ? { error: request.terminal?.failure } : {}),
        ...(request.status === 'accepted' ? {
          ...(request.model?.model ? { actualModel: request.model.model } : {}),
          ...(request.model?.reasoningEffort ? { actualEffort: request.model.reasoningEffort, actualEffortSource: 'host-readback' } : {}),
          result: { accepted: true, requestId },
        } : {}),
      };
    },

    async turn({ requestId }) {
      const value = state();
      if (value.active === requestId) await refresh(value);
      const request = value.requests[requestId];
      return request?.terminal && !request.cageStopPending && request.status !== 'unknown'
        ? { state: 'ended', correlation: 'request-id', ...request.terminal }
        : { state: 'running', ...(request?.status === 'accepted' ? { correlation: 'request-id' } : {}) };
    },

    models: visibleModelReader(target, () => deps.config, async ({ requestedModel, configuredModels } = {}) => {
      const current = load();
      const value = state();
      const dynamicExtras = configuredModels ?? [
        requestedModel,
        current?.modelPin?.model,
        current?.creationSelection?.model,
        value?.currentModel?.model,
      ].filter(item => typeof item === 'string' && item.trim());
      const info = await preflight().catch(() => null);
      const liveModels = await runner.models({
        cli: info?.spec ?? info?.cli,
        config: deps.config, resolveRoute: deps.resolveRoute,
        liveDiscovery: Boolean(info?.ok),
      });
      if (!dynamicExtras.length) return liveModels;
      return runner.models({
        discoveredModels: liveModels.groups[0].models,
        extraModels: dynamicExtras,
      });
    }),

    async model() {
      const value = state();
      await refresh(value);
      return value.currentModel;
    },

    async selectModel() {
      throw fail('model-selection-unsupported', host + ' applies an explicit model selection when a turn starts.');
    },

    async preemptTurn(_record, { expectedRequestId } = {}) {
      const value = state();
      const request = value.requests[expectedRequestId];
      const refused = { ok: false, stopped: false, sessionId: null, sessionResumable: false, sessionCwd: null };
      if (!expectedRequestId || !request || request.taskId !== load().task?.taskId) return refused;
      if (value.active !== expectedRequestId && (value.active || Object.keys(value.requests).at(-1) !== expectedRequestId
          || !(request.preempted || request.terminal))) return refused;

      if (request.preempted) return request.preempted;
      const dir = directory(expectedRequestId);
      let stopped;
      try { stopped = await runner.cancel(dir, { expectedRequestId }); }
      catch (error) {
        if (error.code === 'preempt-cage-still-running') return refused;
        throw error;
      }
      if (stopped?.stopped !== true || stopped.ok === false) return refused;
      let native;
      try { native = await runner.read(dir); }
      catch (error) {
        if (error.code !== 'agy-turn-not-found' && error.code !== profile.missingTurn) throw error;
      }
      // Preserve native session evidence without settling the parent task.
      const sessionId = native?.conversationId ?? value[sessionKey] ?? null;
      const sessionResumable = Boolean(sessionId && (Boolean(sessionId)));
      if (sessionResumable) {
        value[sessionKey] = sessionId;
        value.started = true;
      } else {
        delete value[sessionKey];
        delete value.started;
      }
      value.sessionCwd = sessionResumable ? (native?.sessionCwd ?? value.sessionCwd ?? load().workspace) : undefined;
      request.preempted = { ok: true, stopped: true, sessionId, sessionResumable, sessionCwd: value.sessionCwd ?? null };
      delete value.active;
      save(value);
      return request.preempted;
    },
    cancel,

    async destroy() {
      const result = await cancel();
      if (!result.cancelRequested) return { destroyed: false, message: result.reason };
      return { destroyed: true, nativeSessionRetained: Boolean(state()[sessionKey]) };
    },

    async cursor() {
      return { throughSeq: state().seq };
    },
  };

  if (deps.withHostLock) {
    for (const method of ['beginTask', 'observe', 'answer', 'deliver', 'receipt', 'turn', 'model', 'preemptTurn', 'cancel', 'destroy', 'compactSwitchRequest']) {
      const action = backend[method];
      backend[method] = (...args) => deps.withHostLock(() => action(...args), { key: load().agentId });
    }
  }
  return backend;
}
