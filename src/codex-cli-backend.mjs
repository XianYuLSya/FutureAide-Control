import { readEndedCompactSwitch } from './compact-switch-managed.mjs';
import { memberPromptField } from './team-folders.mjs';
import { answerCliQuestions } from './cli-question-selection.mjs';
// Headless Codex CLI (`codex-cli`) backend implementing all 15 `BACKEND_METHODS`.
// Mirrors `claude-cli-backend.mjs` with independent proxy binding via `src/cli-proxy.mjs`.
import { createHash } from 'node:crypto';
import path from 'node:path';
import { BACKEND_METHODS } from './agent-backend.mjs';
import { publicRouteSummary, resolveCliRoute } from './cli-proxy.mjs';
import { usesExplicitCodexHomes } from './config.mjs';
import { checkWorkerCapacity } from './process-cage.mjs';
import { cancelCliRequest, observeCliTurnExit, pendingCliStopId } from './cli-turn-cancel.mjs';
import { cliLoginGuidance, codexResumeProviderFailure } from './control-errors.mjs';
import * as cliRunner from './codex-cli-runner.mjs';
import { visibleModelReader } from './visible-models.mjs';

export { cancelCliRequest, observeCliTurnExit, pendingCliStopId };

const coverage = {
  source: 'codex-cli',
  complete: false,
  note: 'File attribution uses the shared before/after workspace comparison.',
};
export const CLI_STALLED_THRESHOLD_SECONDS = 180;
const fail = (code, message, extra) => Object.assign(new Error(message), { code, ...extra });

function projectCachedFailure(requestId, failure, native) {
  const { message: _cachedMessage, ...detail } = failure;
  if (native?.requestId !== requestId || native.state !== 'failed' || !native.error) return { failure: detail };

  const error = native.error.code === detail.code || failure.source === 'dispatch'
    ? native.error : codexResumeProviderFailure(native.error);
  if (!error || error.code !== detail.code) return { failure: detail };
  if (typeof error.message === 'string') detail.message = error.message;
  return { failure: detail, lastActivity: native.lastActivity, callbackImpossible: native.callbackImpossible === true };
}

const tokenFields = ['inputTokens', 'outputTokens', 'cachedTokens', 'totalTokens'];
const archivedUsage = new Map();

function captureUsage(request, native) {
  let changed = false;
  for (const key of ['usage', 'usageInfo']) {
    if (!native?.[key] || JSON.stringify(native[key]) === JSON.stringify(request[key])) continue;
    request[key] = { ...native[key] };
    changed = true;
  }
  return changed;
}

function reconcileTokens(info, usage, baselines, inTask) {
  const id = info?.threadId;
  if (info?.scope === 'request' && usage) {
    // A request-local reading cannot serve as the next absolute baseline.
    baselines.delete(id);
    return { member: usage, task: usage };
  }
  if (!id) {
    if (!inTask) for (const base of baselines.values()) base.foreignGap = true;
    return {};
  }
  const previous = baselines.get(id) ?? (info.newThread ? { counters: {} } : undefined);
  if (info.scope !== 'thread' || !usage) {
    // A later total can close a gap for the member, but cannot split it
    // between tasks if another task may have consumed part of that delta.
    if (previous) {
      if (!inTask) previous.foreignGap = true;
      baselines.set(id, previous);
    }
    return {};
  }
  const delta = {};
  if (previous) {
    for (const field of tokenFields) {
      delta[field] = usage[field] - (previous.counters[field] ?? 0);
      if (!Number.isFinite(delta[field]) || delta[field] < 0) {
        // An unexplained decrease is neither a fresh thread nor proof of a reset.
        baselines.delete(id);
        return {};
      }
    }
  }
  baselines.set(id, { counters: usage });
  if (!previous) return {}; // Adopted thread: establish its first known baseline.
  return { member: delta, task: previous.foreignGap ? undefined : delta };
}

function sumUsageList(items) {
  const totals = {};
  const unknownRequests = {};
  let known = false;
  for (const field of [...tokenFields, 'durationSec']) {
    let sum = 0;
    let missing = 0;
    for (const item of items) {
      if (!Number.isFinite(item[field])) { missing++; continue; }
      sum += item[field];
      known = true;
    }
    if (missing) unknownRequests[field] = missing;
    totals[field] = field === 'durationSec' ? Math.round(sum * 100) / 100 : Math.round(sum);
  }
  return { usage: known ? totals : undefined, unknownRequests };
}

function formatRunningActivity(native, nowMs = Date.now()) {
  const refIso = native?.lastEventAt ?? native?.updatedAt ?? native?.startedAt;
  const parsedMs = typeof refIso === 'string' && refIso ? Date.parse(refIso) : NaN;
  const hasTimestamp = Number.isFinite(parsedMs);
  const hasStep = typeof native?.lastStep === 'string' && native.lastStep.trim().length > 0;
  const step = hasStep ? native.lastStep.trim() : '运行中';
  const facts = hasTimestamp ? { activityAt: refIso, activityStep: step } : {};
  if (native?.waitingInFlight === true) {
    return { ...facts, stalled: false, waitingInFlight: true, activity: '等待下属收工' };
  }
  if (!hasTimestamp && !hasStep) return { stalled: false, waitingInFlight: false, activity: 'running' };
  if (!hasTimestamp) return { stalled: false, waitingInFlight: false, activity: step };
  const silentSec = Math.max(0, Math.floor((nowMs - parsedMs) / 1000));
  if (silentSec >= CLI_STALLED_THRESHOLD_SECONDS) {
    return { ...facts, stalled: true, waitingInFlight: false, silentSeconds: silentSec, activity: `⚠ 已静默 ${silentSec}s · ${step}` };
  }
  return { ...facts, stalled: false, waitingInFlight: false, silentSeconds: silentSec, activity: `${silentSec}s前 · ${step}` };
}

export function createCodexCliBackend(record, deps = {}) {
  const load = deps.load ?? (() => record);
  const runner = deps.runner ?? cliRunner;
  const nowFn = deps.now ?? (() => Date.now());
  const state = () => ({ seq: 0, requests: {}, answers: {}, answered: [], ...deps.readNativeState?.() });
  let currentObservation, availableObservation;
  let operationsInFlight = 0;
  const invalidateObservation = () => { currentObservation = availableObservation = undefined; };
  const save = value => {
    invalidateObservation();
    if (!deps.writeNativeState) throw fail('codex-cli-state-unavailable', 'The shared native-state store is required.');
    if (deps.writeNativeState(value) === false) throw fail('agent-not-found', 'The managed Codex CLI name was removed.');
  };
  const callbacksReady = () => typeof deps.readParentSubmissions === 'function'
    && typeof deps.codexCliReportConfig === 'function';

  async function readProbe({ checkProxy } = {}) {
    const resolveRoute = checkProxy
      ? options => (deps.resolveRoute ?? resolveCliRoute)({ ...options, checkProxy })
      : deps.resolveRoute;
    return runner.probeCodexCli({
      ...(deps.config?.codexCliPath ? { cliPath: deps.config.codexCliPath } : {}),
      config: deps.config ?? {},
      workspace: load().workspace,
      ...(resolveRoute ? { resolveRoute } : {}),
    });
  }

  async function preflight(options) {
    const result = await readProbe(options);
    if (!result?.ok) {
      const message = result?.code === 'codex-cli-auth-required'
        ? 'The Codex CLI is not signed in. ' + cliLoginGuidance('codex-cli')
        : result?.error ?? 'Codex CLI is not ready.';
      throw fail(result?.code ?? 'codex-cli-not-ready', message, {
        authReady: result?.authReady ?? null,
        ...(result?.route ? { route: publicRouteSummary(result.route) } : {}),
      });
    }
    return result;
  }

  async function submissions(value, taskId = load().task?.taskId) {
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
    return path.join(deps.requestDirectory(), 'codex-cli', 'turns', requestId);
  }

  async function readCachedTurn(requestId, options) {
    try { return await runner.readCodexTurn(directory(requestId), { ...options, expectedRequestId: requestId }); }
    catch (error) {
      if (error?.code === 'codex-turn-not-found' || error instanceof SyntaxError) return null;
      throw error;
    }
  }

  async function readUsage(id, request) {
    const current = { info: request.usageInfo, usage: request.usage };
    if (request.usageInfo?.scope || !runner.readCodexArchivedUsage || !deps.requestDirectory
        || !(request.terminal || request.preempted)) return current;
    const dir = directory(id);
    const cached = archivedUsage.get(dir);
    if (cached && cached.taskId === request.taskId) return cached.sample;
    const sample = await runner.readCodexArchivedUsage(dir, id, request.taskId).catch(() => undefined);
    if (sample) {
      archivedUsage.set(dir, { taskId: request.taskId, sample });
      if (archivedUsage.size > 128) archivedUsage.delete(archivedUsage.keys().next().value);
    }
    return sample ?? current;
  }

  async function observeUsage(value, current) {
    const baselines = new Map();
    const memberUsages = current.codexPriorSessionsUsage ? [current.codexPriorSessionsUsage] : [];
    const taskUsages = [];
    const sequence = r => r.afterSeq ?? (r.terminal ? r.terminal.endSeq - 1 : Number.MAX_SAFE_INTEGER);
    const entries = Object.entries(value.requests)
      .filter(([, r]) => r.status === 'accepted' || r.usage)
      .sort(([, a], [, b]) => sequence(a) - sequence(b));
    for (const [id, request] of entries) {
      const { info, usage } = await readUsage(id, request);
      const inTask = request.taskId === current.task?.taskId;
      const tokens = reconcileTokens(info, usage, baselines, inTask);
      // Seconds belong to a request, even when the token counters belong to its thread.
      const durationSec = usage?.durationSec ?? request.usage?.durationSec;
      memberUsages.push({ ...tokens.member, durationSec });
      if (inTask) taskUsages.push({ ...tokens.task, durationSec });
    }
    const { usage: taskUsage, unknownRequests } = sumUsageList(taskUsages);
    const { usage: agentUsage, unknownRequests: agentUnknownRequests } = sumUsageList(memberUsages);
    return { taskUsage, agentUsage,
      usageDetails: { source: 'codex-cli', tokenUnit: 'tokens', durationUnit: 'seconds', unknownRequests, agentUnknownRequests } };
  }

  async function refresh(value, native, reusedPids, observation) {
    const id = value.active ?? pendingCliStopId(value, load().task);
    if (!id) return undefined;
    const request = value.requests[id];
    if (request.cageStopPending) return { state: 'running', requestId: id, cleanupPending: true };
    try { native ??= await runner.readCodexTurn(directory(id), { view: 'lifecycle', expectedRequestId: id }); }
    catch (error) {
      if (request?.status === 'unknown' && error?.code === 'codex-turn-not-found') {
        request.status = 'retryable';
        delete value.active;
        save(value);
        return undefined;
      }
      throw error;
    }

    const read = native;
    native = await observeCliTurnExit(native, request, reusedPids);
    const refused = native?.notSent === true || native?.error?.notSent === true;
    const next = refused ? 'rejected' : 'accepted';
    let changed = request.status !== next;
    request.status = next;
    if (!request.startedAt && native.executionStartedAt) {
      request.startedAt = native.executionStartedAt;
      changed = true;
    }

    if (typeof native.threadId === 'string' && native.threadId && native.threadId !== value.threadId) {
      value.threadId = native.threadId;
      changed = true;
    }
    if (captureUsage(request, native)) changed = true;
    const observedModel = native.model || native.requestedModel || request.model?.model || null;
    const observedEffort = native.actualEffort ?? request.model?.reasoningEffort ?? undefined;
    if (observedModel && (observedModel !== value.currentModel?.model
        || observedEffort !== value.currentModel?.reasoningEffort)) {
      value.currentModel = {
        provider: 'openai',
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
            code: 'codex-cli-failed',
            message: 'The Codex CLI turn failed.',
            ...native.error,
            ...codexResumeProviderFailure(native.error),
          })
        : undefined;
      const kind = failure ? 'error' : native.state === 'cancelled' ? 'cancelled' : 'completed';
      request.terminal = {
        ...(lastActivity ? { lastActivity } : {}),
        completionReason: failure ? { kind, error: failure } : { kind },
        endSeq: ++value.seq,
        ...(failure ? { failure } : {}),
      };
      if (!value.started) delete value.threadId;
      delete value.active;
      changed = true;
    }
    if (changed) save(value);
    // An exited worker can still own live cage PIDs. Its running facade is not
    // proof of a running request and must be checked again under the host lock.
    if (observation && native === read && native.state === 'running' && native.requestId === id
        && !native.executionPending && !native.cleanupPending && !request.terminal && request.status === 'accepted') {
      observation.requestId = id;
    }
    return native;
  }

  async function cancel() {
    return cancelCliRequest(state(), load().task, { directory, readTurn: runner.readCodexTurn, stopTurn: runner.cancelCodexTurn,
      refresh, save, missingTurn: 'codex-turn-not-found', host: 'Codex CLI', killCage: deps.killCage });
  }

  const backend = {
    target: 'codex-cli',
    labels: { host: 'Codex CLI', bridge: 'The Codex CLI runner' },
    requiredMethods: BACKEND_METHODS,

    async probe(options) {
      let info;
      if (!load().created) info = await preflight({ checkProxy: options?.checkProxy });
      return {
        identity: { application: 'codex-cli' },
        methods: BACKEND_METHODS,
        treeProtocol: 1,
        reportProtocol: callbacksReady() ? 1 : null,
        authReady: info?.authReady ?? null,
        ...(info?.route ? { route: publicRouteSummary(info.route) } : {}),
      };
    },

    async create() {
      if (!callbacksReady()) {
        throw fail('codex-cli-report-not-ready', 'The Codex CLI parent-report MCP server is unavailable.');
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

    async observe(observation) {
      const value = state();
      const active = value.active;
      const native = await refresh(value, undefined, undefined, observation);
      const running = native?.state === 'running';
      const current = load();
      const status = running ? 'running' : 'idle';
      const liveActivity = running ? formatRunningActivity(native, nowFn()) : { stalled: false, waitingInFlight: false, activity: 'idle' };
      const taskEntries = Object.entries(value.requests).filter(([, request]) => request.taskId === current.task?.taskId);
      const [lastRequestId, lastBusiness] = taskEntries.findLast(([id]) =>
        !current.task?.dispatches?.some(dispatch => dispatch.requestId === id && dispatch.reminder)) ?? [];
      const cached = !running && lastBusiness?.terminal?.failure;
      const projected = cached && projectCachedFailure(lastRequestId, cached,
        active === lastRequestId ? native : await readCachedTurn(lastRequestId, { view: 'lifecycle' }));
      const failed = projected?.failure;
      const turnFailure = failed && { requestId: lastRequestId, ...failed,
        ...(projected.callbackImpossible ? { callbackImpossible: true } : {}),
        ...(projected.lastActivity ? { lastActivity: projected.lastActivity } : {}) };
      const { taskUsage, agentUsage, usageDetails } = await observeUsage(value, current);
      const inbox = await submissions(value, current.task?.taskId);
      if (observation && observation === currentObservation && active && active === observation.requestId
          && current.task?.taskId === value.requests[active].taskId && !current.task?.cancelRequested
          && !inbox.reports.length && !inbox.questions.some(question => question.state === 'pending')) {
        availableObservation = Object.freeze(observation);
      }
      return {
        sessionId: current.sessionId,
        taskId: current.task?.taskId,
        running,
        ...(native?.cleanupPending ? { cancelPending: true } : {}),
        ...(liveActivity.activityAt ? { activityAt: liveActivity.activityAt, activityStep: liveActivity.activityStep } : {}),
        stalled: liveActivity.stalled,
        waitingInFlight: liveActivity.waitingInFlight === true,
        activity: liveActivity.activity,
        ...(turnFailure ? { turnFailure } : {}),
        ...(liveActivity.silentSeconds !== undefined ? { silentSeconds: liveActivity.silentSeconds } : {}),
        throughSeq: value.seq,
        currentModel: value.currentModel,
        modelSelectionObserved: false,
        ...(taskUsage ? { usage: taskUsage } : {}),
        ...(agentUsage ? { agentUsage } : {}),
        usageDetails,
        changes: [],
        coverage,
        ...inbox,
        tree: {
          settled: !running,
          running,
          ...(failed ? { rootSummary: { ready: true, state: 'failed',
            ...(failed.message !== undefined ? { reply: failed.message } : {}) } } : {}),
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
        throw fail('unknown-owned-node', 'Unknown Codex CLI session.');
      }
      const value = state();
      const messages = [];
      const ids = Object.keys(value.requests).filter(
        id => value.requests[id].taskId === current.task?.taskId
          && (value.requests[id].status === 'accepted' || value.requests[id].terminal?.failure),
      );
      const failureId = requestId ?? ids.at(-1);
      const cached = value.requests[failureId]?.terminal?.failure;
      let failureTurn;
      let hasMore = false;
      for (let index = ids.length - 1; index >= 0; index--) {
        const id = ids[index];
        const native = value.requests[id].terminal?.failure
          ? await readCachedTurn(id) : await runner.readCodexTurn(directory(id), { expectedRequestId: id });
        if (id === failureId) failureTurn = native;
        if (!native) continue;
        messages.unshift(...(native.messages ?? []));
        if (native.messagesDropped > 0 || messages.length >= maxMessages) {
          hasMore = native.messagesDropped > 0 || messages.length > maxMessages || index > 0;
          break;
        }
      }
      const failure = cached && projectCachedFailure(failureId, cached,
        failureTurn === undefined ? await readCachedTurn(failureId) : failureTurn).failure;
      return { messages: messages.slice(-maxMessages), hasMore, ...(failure ? { failure } : {}) };
    },

    async answer(input) {
      return answerCliQuestions(input, { value: state(), load, submissions, save });
    },

    async compactSwitchRequest(runId) {
      return readEndedCompactSwitch({ record: load(), value: state(), runId, directory: directory(runId),
        refresh: value => { invalidateObservation(); return refresh(value); },
        readTurn: dir => { invalidateObservation(); return runner.readCodexTurn(dir); }, nativeSessionKey: 'threadId' });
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
      const reportConfig = deps.codexCliReportConfig(requestId);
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
        const result = await runner.startCodexTurn({
          cli: preflightInfo.spec ?? preflightInfo.cli,
          directory: dir,
          workspace: current.workspace,
          name: current.name,
          ...memberPromptField(current),
          threadId: compactSwitchFrom ? undefined : value.threadId,
          resume: !compactSwitchFrom && Boolean(value.threadId),
          message,
          model: model?.model,
          effort: model?.reasoningEffort,
          reportConfig: { ...reportConfig, callerEnv: { ...reportConfig?.callerEnv, FUTUREAIDE_MANAGED_TARGET: 'codex-cli' } },
          requestId,
          compactSwitchFrom,
          agentId: current.agentId,
          taskId: current.task?.taskId,
          sessionId: current.sessionId,
          route: preflightInfo.route,
          config: deps.config,
          priority,
          managedResources,
          ...(typeof writeBlockReason === 'function' ? { writeBlockReason } : {}),
        }, deps.resolveRoute ? { resolveRoute: deps.resolveRoute } : undefined);
        if (result?.accepted !== true && !result?.duplicate) {
          throw fail('codex-cli-start-refused', 'The Codex CLI worker refused the turn.', { terminal: true });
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

    takeObservedTurnSnapshot() {
      const snapshot = availableObservation;
      availableObservation = undefined;
      return snapshot;
    },

    turnSnapshotValid(snapshot) {
      return Boolean(snapshot && snapshot === currentObservation && !availableObservation);
    },

    async turn({ requestId }) {
      const value = state();
      if (value.active === requestId) await refresh(value);
      const request = value.requests[requestId];
      return request?.terminal && !request.cageStopPending && request.status !== 'unknown'
        ? { state: 'ended', correlation: 'request-id', ...request.terminal }
        : { state: 'running', ...(request?.status === 'accepted' ? { correlation: 'request-id' } : {}) };
    },

    models: visibleModelReader('codex-cli', () => deps.config, async ({ configuredModels } = {}) => {
      let probeError;
      const info = await readProbe().catch(error => { probeError = error; return null; });
      if (info?.code === 'codex-cli-no-enabled-home') throw fail(info.code, info.error);
      const native = deps.readNativeState?.();
      const boundHome = info?.ok ? undefined : native?.codexHome;
      const knownHome = boundHome ?? info?.codexHome;
      const workspace = load().workspace;
      const config = deps.config ?? {};
      const explicitHomes = usesExplicitCodexHomes(config);
      const threadId = native?.threadId;
      let route = info?.route;
      if (!route && (knownHome == null || threadId)) {
        route = await cliRunner.resolveCodexProbeRoute({ config, resolveRoute: deps.resolveRoute }).catch(() => undefined);
      }
      const pooledFallback = info == null && knownHome == null;
      const poolHome = threadId || pooledFallback
        ? await cliRunner.resolveCodexPoolHome({ route, workspace, config, threadId, ownedOnly: !pooledFallback })
          .catch(error => {
            if (error.code === 'codex-cli-no-enabled-home' || (explicitHomes && knownHome == null)) {
              throw fail(error.code ?? 'codex-cli-home-unavailable', error.message);
            }
          })
        : undefined;
      let codexHome = poolHome ?? knownHome;
      if (codexHome == null) {
        if (explicitHomes && probeError) throw fail(probeError.code ?? 'codex-cli-home-unavailable', probeError.message);
        const rawHome = runner.resolveCodexHome({ route });
        codexHome = workspace ? path.resolve(workspace, rawHome) : path.resolve(rawHome);
      }
      return runner.readCodexCliModels({ codexHome, ...(configuredModels ? { configuredModels } : {}) });
    }),

    async model() {
      const value = state();
      await refresh(value);
      return value.currentModel;
    },

    async selectModel() {
      throw fail('model-selection-unsupported', 'Codex CLI applies an explicit model selection when a turn starts.');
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
      try { stopped = await runner.cancelCodexTurn(dir, { expectedRequestId }); }
      catch (error) {
        if (error.code === 'preempt-cage-still-running') return refused;
        throw error;
      }
      if (stopped?.stopped !== true || stopped.ok === false) return refused;
      let native;
      try { native = await runner.readCodexTurn(dir, { expectedRequestId }); }
      catch (error) {
        if (error.code !== 'codex-turn-not-found') throw error;
      }
      // Preserve native session evidence without settling the parent task.
      captureUsage(request, native);
      const sessionId = native?.threadId ?? value["threadId"] ?? null;
      const sessionResumable = Boolean(sessionId && (Boolean(sessionId)));
      if (sessionResumable) {
        value["threadId"] = sessionId;
        value.started = true;
      } else {
        delete value["threadId"];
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
      return { destroyed: true, nativeSessionRetained: Boolean(state().threadId) };
    },

    async cursor() {
      return { throughSeq: state().seq };
    },
  };

  const locked = action => deps.withHostLock ? deps.withHostLock(action, { key: record.agentId }) : action();
  const observe = backend.observe;
  backend.observe = async () => {
    invalidateObservation();
    // The monitor takes a snapshot after observe() returns. Two overlapping
    // observations cannot hand it an unambiguous receipt, even if the lock
    // serializes their reads.
    const observation = operationsInFlight ? undefined : {};
    currentObservation = observation;
    operationsInFlight++;
    try { return await locked(() => observe(observation)); }
    finally { operationsInFlight--; }
  };
  const turn = backend.turn;
  backend.turn = async input => {
    const { requestId, observationSnapshot } = input;
    const reusable = backend.turnSnapshotValid(observationSnapshot) && observationSnapshot.requestId === requestId;
    invalidateObservation();
    if (reusable) return { state: 'running', correlation: 'request-id' };
    return locked(() => turn(input));
  };
  for (const method of ['beginTask', 'answer', 'deliver', 'receipt', 'model', 'preemptTurn', 'cancel', 'destroy', 'compactSwitchRequest']) {
    const action = backend[method];
    const mayWrite = !['receipt', 'model', 'compactSwitchRequest'].includes(method);
    backend[method] = async (...args) => {
      if (!mayWrite) return locked(() => action(...args));
      invalidateObservation();
      operationsInFlight++;
      try { return await locked(() => action(...args)); }
      finally { operationsInFlight--; }
    };
  }
  return backend;
}
