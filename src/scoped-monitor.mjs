import {
  targetOf, readOnlyTarget, ACTIVE, safeError, TREE_PROTOCOL, treeProtocolError, sumTwoUsages,
  terminalNotice, awaitingNoticeReceipt, EXPIRE_UNSENT_AFTER_MS, UNCONFIRMED_AFTER_MS, now, uid, treeSettled, publicResult, MISSING_THREAD_CODE, terminalRound,
  releaseDueFinals, REPORT_PROTOCOL, hasWaitingTreeFinal, isHeadlessCli, NATIVE_ANSWER_REFUSALS,
  rootSummary, attributedChanges, treeCoverage, publicTree, managedReader, hasRunningDescendants,
  hasActiveHeadlessDispatch, stoppedHeadlessDelivery, pullReadyPushDue, failedOrCancelledRound,
} from './scoped-projections.mjs';
import { createHash } from 'node:crypto';
import { withCodexInstrumentation } from './codex-instrumentation.mjs';
import { hostLabel } from './agent-backend.mjs';
import {
  RELEASE_RECHECK_MS, canReleaseThreads, releaseRetryDelay, hasPendingDelivery, releaseDue, canSleep,
} from './idle-monitor-eligibility.mjs';
import { finalReportReady, treeReleaseDue } from './report-delivery.mjs';
import { endedState, modelTurnError, taskFailureError, stageTaskFailureNotice } from './control-errors.mjs';
import { setImmediate as yieldToIO, setTimeout as delay } from 'node:timers/promises';
import { idleSignal } from './idle-monitor.mjs';
import { checkWorkerCapacity as checkHostWorkerCapacity } from './process-cage.mjs';
import { worktreePathKey } from './worktree-guard.mjs';
import { compactSwitchPrompt } from './compact-switch-managed.mjs';
import { CALLBACK_EXIT_GRACE_MS } from './worker-exit-grace.mjs';
import { activeManagedRequestId, COMPACT_SWITCH_LIMIT } from './roster-store.mjs';

const RETRY_CAP_MS = 30000;

// A delivery whose parent chat is gone keeps failing forever. Past this many attempts it
// backs off to five minutes instead of hammering a channel that cannot answer; a live
// channel never reaches it (a few attempts at most), so normal delivery is unchanged.
const ABANDONED_AFTER = 20;

const ABANDONED_RETRY_CAP_MS = 300000;

const FAST_POLL_DUE_MS = 2000;
export const HEADLESS_POLL_MS = 500;

// An answer already eligible to resume should see a released slot on the
// next ordinary monitor tick. The admission checks still own the actual slot.
export function workerCapacityRetryMs(dispatch) {
  return dispatch.kind === 'answer' && dispatch.error?.reason === 'slots' ? 1000 : 5000;
}

const hasLiveNodes = tree => tree?.nodes?.some(node => !node.archived && node.status === 'running');

/** Retry spacing for one delivery or dispatch attempt. */
function retryDelayMs(attempts) {
  const cap = attempts > ABANDONED_AFTER ? ABANDONED_RETRY_CAP_MS : RETRY_CAP_MS;
  return Math.min(cap, 1000 * 2 ** Math.min(attempts, 9));
}

/**
 * The observation to store for this round. When only the capture moment moved, the
 * previous object is kept verbatim — its stamp included — so the record still
 * serialises to the body already in the roster and save() writes nothing.
 */
function captureObservation(previous, payload, at) {
  return previous && sameObservation(previous, payload) ? previous : { ...payload, capturedAt: at };
}

// All fields with a JSON value matter, including new host fields. Archived pages
// have a separate content identity. Never walk the pages inside the hot comparison.
function sameFields(left, right, skip = []) {
  if (left === right) return true;
  if (!left || !right || typeof left !== 'object' || typeof right !== 'object'
      || Array.isArray(left) !== Array.isArray(right)) return false;
  const keys = Object.keys(left).filter(k => left[k] !== undefined && !skip.includes(k));
  return keys.length === Object.keys(right).filter(k => right[k] !== undefined && !skip.includes(k)).length
    && keys.every(key => sameFields(left[key], right[key]));
}

function sameObservation(left, right) {
  if (!sameFields(left, right, ['capturedAt', 'tree'])) return false;
  if (!sameFields(left.tree, right.tree, ['nodes'])) return false;
  const a = left.tree?.nodes, b = right.tree?.nodes;
  return a === b || (Array.isArray(a) && Array.isArray(b) && a.length === b.length
    && a.every((node, i) => sameFields(node, b[i], ['archivedHistory'])
      && (node?.archivePageHash || sameFields(node?.archivedHistory, b[i]?.archivedHistory))));
}

function noticeDue(notice, createdAt = notice?.createdAt) {
  if (!notice || ['delivered', 'blocked', 'pull_ready'].includes(notice.state)) return Infinity;
  const retry = notice.waitingForTree ? Date.parse(notice.treeReleaseAt ?? '') || 0
    : Math.max(notice.nextAttemptAt ?? 0, notice.transportNextAttemptAt ?? 0);
  const created = Date.parse(createdAt ?? ''), attempted = Date.parse(notice.attemptedAt ?? createdAt ?? '');
  return Math.min(retry, Number.isFinite(created) ? created + EXPIRE_UNSENT_AFTER_MS : Infinity,
    awaitingNoticeReceipt(notice) && Number.isFinite(attempted) ? attempted + UNCONFIRMED_AFTER_MS : Infinity);
}

function noticeRouteDue(store, record, notice, createdAt, { taskId = record.task?.taskId, question = false } = {}) {
  if (notice?.state === 'pull_ready') return pullReadyPushDue(store, record, taskId, createdAt);
  return !awaitingNoticeReceipt(notice) && notice?.state === 'pending' && !notice.waitingForTree
    && !(question && failedOrCancelledRound(record)) && Boolean(managedReader(store, record, taskId));
}

export function deliveryNoticeDue(store, record, notice, createdAt = notice?.createdAt, options) {
  return noticeRouteDue(store, record, notice, createdAt, options) ? 0 : noticeDue(notice, createdAt);
}

function recordDeliveryDue(record, dueFor = noticeDue) {
  let due = Infinity;
  for (const report of record.task?.reports ?? []) {
    if (record.state === 'cleanup_failed' && !report.failure) continue;
    due = Math.min(due, dueFor(report.delivery, report.createdAt ?? report.delivery?.createdAt));
  }
  if (!record.closed) for (const notice of Object.values(record.task?.questionNotices ?? {})) {
    due = Math.min(due, dueFor(notice, notice?.createdAt, true));
  }
  return due;
}

function dispatchDue(record) {
  let due = Infinity;
  for (const dispatch of record.task?.dispatches ?? []) {
    if (dispatch.state === 'retrying' || dispatch.compactSwitchFrom && dispatch.state === 'queued') {
      due = Math.min(due, Math.max(dispatch.nextAttemptAt ?? 0, dispatch.transportNextAttemptAt ?? 0));
    }
  }
  return due;
}

// A persisted roster-cleanup ticket belongs to its transactional cleanup service.
// Only an explicitly registered delete, a known pre-send retry, or a proven native
// destruction can resume here. Replaying an unknown destroy is never a read-back.
function canResumeCleanup(record) {
  if (!record.closed || record.cleanupRosterTicket || record.cleanupSingleOnly) return false;
  if (record.nativeDestroyed) return true;
  if (record.cleanupDestroyIntent === 'unknown' || record.cleanupDestroyIntent === 'sending') return false;
  return record.cleanupDestroyIntent === 'ready' || (record.autoCleanupClosed && record.cleanupReadRetries > 0
    && record.cleanupReadRetries === record.retryAttempts);
}

/**
 * Does this name owe something a five-second cadence would slow down? An active
 * headless request ends on disk independently of the roster. Reports, questions
 * and dispatch retries use their own backoff. A name
 * that is merely delivery_pending is not here: its own nextAttemptAt decides, so a
 * delivery that has been failing for days is not re-polled every second.
 */
function owesFastPoll(record, at = Date.now()) {
  if (!record || record.sleep || (record.closed && record.state !== 'cleanup_failed')) return false;
  if (hasActiveHeadlessDispatch(record) || record.task?.cancelRequested && !record.task.cancelTreeSettled) return true;
  return Math.min(recordDeliveryDue(record), dispatchDue(record)) <= at + FAST_POLL_DUE_MS;
}

export {
  retryDelayMs, captureObservation, owesFastPoll, noticeDue,
};

// Recovery may update an accepted request's receipt. Include every mutable
// dispatch field, leaving immutable input and archived snapshots out of the comparison.
function pollFacts(record) {
  const task = record.task ?? {};
  return JSON.stringify({
    state: record.state, taskState: task.state, error: record.error, usage: record.usage, taskUsage: task.usage,
    usageDetails: task.usageDetails,
    nextAttemptAt: record.nextAttemptAt, retryAttempts: record.retryAttempts,
    cancel: [task.cancelAccepted, task.cancelPending, task.cancelVerified, task.cancelTreeSettled, task.cancelError],
    answers: task.answers?.map(({ message, ...answer }) => answer),
    dispatches: task.dispatches?.map(({ message, compactSwitchRecovery, ...dispatch }) => dispatch),
  });
}

function hasReportWork(record, view) {
  const reports = record.task?.reports ?? [];
  return reports.some(report => noticeDue(report.delivery, report.createdAt ?? report.delivery?.createdAt) <= Date.now() || (report.final
    && (!finalReportReady(report) && (treeReleaseDue(report, record.task) || !report.delivery?.waitingForTree
      || treeSettled(record, view) && !(view.questions ?? []).some(q => q.state === 'pending'))
      || finalReportReady(report) && (!record.task.result || record.task.cancelRequested
        && record.task.cancelVerified && record.task.cancelTreeSettled && record.task.state !== 'cancelled'))))
    || view.reports?.some(incoming => !reports.some(saved => saved.id === incoming.id
      && saved.message === incoming.message && saved.final === incoming.final));
}

export function createScopedMonitor({
  checkWorkerCapacity = checkHostWorkerCapacity,
  config, store, startSharedMonitor, wakeWaiters, onWorkQueued, checkHost, backendFor, inputAccepted,
  expiredReceipt, finishReports, deliverReports, finishDeliveredReport, clearRecord, routeBoardLocked,
  drainSubmissions, deliver, expireStaleWork, firstDispatchDeferred, retainCancelError, saveDispatch,
  drainSupplements, prepare, beginTask, negotiateTree, recoverLegacyAnswer, resolveAnswer,
  answersMidTurn, dispatchAnswers, deliverQuestions, recoverDispatch, waitForTree,
  notifyFailure, deferTransportRetry, deferRetry, forgetBackend, runtime, clearRecoveredWait,
  callTransportRecovered, onPollComplete, routeBoardTarget, callPoll, callTrySleep, settlementInflight,
  baselineWrites, workspaceDiff, removeOwnedWorktree, removeScopedDirectory, agentDirectory, monitorFailureGraceMs,
  callMonitorScan, removeMemberFolder = async () => false,
}) {
  const inflight = new Map(), monitorInflight = new Map();

  let recoveredFaultSequence = 0;

  function supersededRead(error) {
    return error?.transportStale === true ||
      (error?.transportFaultSequence > 0 && error.transportFaultSequence <= recoveredFaultSequence);
  }

  // A release attempt is deliberately NOT in `inflight`: it belongs to a round that is
  // already over, and putting it there would make the next round's poll wait for an
  // unload instead of running.
  const releaseInflight = new Map(), releaseSignals = new Map();

  const nextPollAt = new Map(), candidateStamps = new Map();
  let previousInbox = new Map();
  let sweepCandidates;
  const archiveDigests = new Map();

  // Names that owe something a five-second cadence would slow down.
  const fastPoll = new Set();

  // Names whose own poll has just found new work: one immediate re-poll, so a final is
  // not held back by the floor, and only once, so this cannot become a burst.
  const urgentPoll = new Set();

  // The earliest release re-check the last sweep found; the listener sleeps to it
  // instead of polling a finished name while it waits.
  let releaseWakeAt;

  let monitorUnavailableSince, monitorError;

  function inReleasePath(record) {
    return config.idleSessionCleanup !== false
      && targetOf(record) === 'codex-desktop'
      && typeof record.releaseState?.taskId === 'string'
      && record.releaseState.taskId === record.task?.taskId;
  }

  /**
   * A finished round that still carries a retry stamp. A projection can only hint this:
   * the same field holds any target's own retry, so the caller reads that one name whole
   * before this feature touches it.
   */
  function mayHoldReleaseSchedule(record) {
    // Under the switch this field is not evidence of anything this feature wrote, and
    // asking again is the caller's job only when the feature is on.
    if (config.idleSessionCleanup === false || !record || record.closed || targetOf(record) !== 'codex-desktop'
        || !record.task?.taskId || record.nextAttemptAt === undefined
        || !['idle', 'failed', 'cancelled'].includes(record.state)) return false;
    return record.releaseState?.taskId === record.task.taskId && record.releaseState.nextCheckAt === record.nextAttemptAt;
  }

  /**
   * The release re-check this name itself still owes, and nothing else. Only a full
   * record can prove it: the schedule the release wrote names the same task and the same
   * moment as the record's own retry field. Anything else is left to the old state
   * machine.
   * @param {object} record Full record.
   * @returns {number|undefined} Due time of the release re-check.
   */
  function releaseRecheckAt(record) {
    if (!record?.releaseState || record.closed) return undefined;
    if (!['idle', 'failed', 'cancelled'].includes(record.state)) return undefined;
    if (!inReleasePath(record)) return undefined;
    const release = record.releaseState;
    if (release.nextCheckAt === undefined || release.nextCheckAt !== record.nextAttemptAt) return undefined;
    return release.nextCheckAt;
  }

  function businessRetryAt(record) {
    const releaseStamp = inReleasePath(record) && record.releaseState.nextCheckAt === record.nextAttemptAt;
    return Math.max(releaseStamp ? 0 : record.nextAttemptAt ?? 0, record.transportNextAttemptAt ?? 0);
  }

  const dueFor = (record, notice, createdAt, question) => deliveryNoticeDue(store, record, notice, createdAt, { question });
  const deliveryDue = record => recordDeliveryDue(record, (notice, createdAt, question) => dueFor(record, notice, createdAt, question));

  function workAt(record, namedEvent = false) {
    const hostAt = businessRetryAt(record);
    if (record.state === 'cleaning') return canResumeCleanup(record) ? hostAt : Infinity;
    const notice = deliveryDue(record);
    if (record.state === 'cleanup_failed' || record.closed) return notice;
    const release = releaseRecheckAt(record);
    const first = record.task?.dispatches?.[0];
    const firstRetry = first?.kind === 'task' && !first.accepted && first.state === 'retrying'
      && record.task.dispatches.length === 1 ? dispatchDue(record) : 0;
    let business = Infinity;
    if (pendingCancellation(record)) business = record.nextAttemptAt ?? 0;
    else if (ACTIVE.has(record.state) && record.state !== 'delivery_pending' || hasActiveHeadlessDispatch(record)) {
      business = Math.max(hostAt, firstRetry);
    } else if (record.autoCleanupPending || record.task?.autoCleanupPending
        || (record.hasSupplement ?? store.supplements?.(record.agentId).some(item => item.task === record.task?.taskId && item.status !== 'blocked'))) business = hostAt;
    else if (record.task?.reports?.some(r => r.final && r.delivery?.state === 'delivered')) business = release ?? hostAt;
    if (namedEvent && hasWaitingTreeFinal(record)) business = hostAt;
    return Math.min(notice, release ?? Infinity, business, Math.max(hostAt, dispatchDue(record)));
  }

  function immediateWork(record) {
    const keys = new Set();
    if (!record) return keys;
    for (const report of record.task?.reports ?? []) {
      if (dueFor(record, report.delivery, report.createdAt ?? report.delivery?.createdAt) <= Date.now()) keys.add('r:' + report.id);
    }
    for (const [id, notice] of Object.entries(record.task?.questionNotices ?? {})) {
      if (dueFor(record, notice, notice?.createdAt, true) <= Date.now()) keys.add('q:' + id);
    }
    if (owesFastPoll(record) && workAt(record) <= Date.now()) keys.add('fast');
    return keys;
  }

  function pendingInbox() {
    return new Map((store.pendingSubmissionAgents?.((agentId, taskId, createdAt, kind, notice) => {
      const record = store.get(agentId);
      return record && noticeRouteDue(store, record, notice, createdAt, { taskId, question: kind === 'ask' });
    }) ?? []).map(({ agentId, dueAt }) => [agentId, dueAt]));
  }

  function pendingCancellation(record) {
    const task = record.task;
    return task?.cancelRequested === true && terminalRound(record) !== 'failed'
      && (!task.cancelVerified || !task.cancelTreeSettled || task.cancelPending);
  }

  async function deferCapacityWait(record) {
    const { task } = record;
    if (!task || task.cancelRequested || !isHeadlessCli(targetOf(record)) || hasPendingDelivery(record)) return false;
    const dispatch = task.dispatches?.at(-1);
    if (dispatch && (dispatch.accepted || dispatch.error?.code !== 'worker-capacity'
        || store.backendState?.(record.agentId)?.active)) return false;
    try {
      if (store.canStartQueuedWorker?.(record.agentId, dispatch?.requestId ?? task.requestId, config.configFile) === false) return true;
    } catch (error) {
      if (error.code === 'worker-capacity') return true;
      throw error;
    }
    // An initial attempt persists its own capacity refusal in dispatchOnce.
    if (!dispatch) return false;
    if (dispatch.nextAttemptAt > Date.now()) return true;
    try { await checkWorkerCapacity(config, { priority: dispatch.priority ?? task.priority ?? record.priority ?? 'normal' }); }
    catch (error) {
      if (error.code !== 'worker-capacity') throw error;
      dispatch.error = { ...safeError(error), reason: error.reason, ...error.detail };
      dispatch.nextAttemptAt = Date.now() + workerCapacityRetryMs(dispatch);
      store.save(record);
      return true;
    }
    await recoverDispatch(record, dispatch);
    store.save(record);
    return true;
  }

  async function compactSwitchRequest(record, backend) {
    const { task } = record;
    const source = task?.dispatches?.at(-1);
    if (!source?.requestId || !backend.compactSwitchRequest || task.cancelRequested || task.boardOnly
        || task.reports?.some(report => report.final)
        || task.dispatches.filter(dispatch => dispatch.compactSwitchFrom).length >= COMPACT_SWITCH_LIMIT) return;
    const request = await backend.compactSwitchRequest(source.requestId);
    if (request && !task.dispatches.some(dispatch => dispatch.compactSwitchTicket === request.ticket)) return request;
  }

  function queueCompactSwitch(record, view, request) {
    const { task } = record;
    const source = task.dispatches.at(-1);
    const { message, recovery } = compactSwitchPrompt(record, request.recovery,
      task.dispatches.findLast(dispatch => dispatch.compactSwitchRecovery)?.compactSwitchRecovery);
    const { requestId, model, selectionExplicit, priority } = source;
    return store.queueCompactSwitch(record, requestId, {
      requestId: uid('request'), message, kind: 'compact-switch', answerIds: [], state: 'queued',
      afterSeq: view.throughSeq, startedAt: now(), queuedOrder: store.nextCapacityOrder(),
      priority: priority ?? task.priority ?? record.priority ?? 'normal', mode: 'queue',
      ...(model ? { model, modelReady: true, selectionExplicit } : {}),
      restartFresh: true, compactSwitchFrom: requestId, compactSwitchTicket: request.ticket,
      compactSwitchRecovery: recovery,
    }, request.endSeq);
  }

  function workCandidates() {
    if (typeof store.listWorkerCandidates !== 'function') return [];
    const version = store.dataVersion?.(), changed = store.agentChanges?.();
    if (version !== undefined && changed !== undefined && sweepCandidates?.version === version
        && sweepCandidates.changed === changed) return sweepCandidates.rows;
    const rows = store.listWorkerCandidates().filter(record => needsPoll(record));
    sweepCandidates = { version, changed, rows };
    return rows;
  }

  function needsPoll(record, hasSubmission = false) {
    if (readOnlyTarget(record)) return false;
    if (record?.state === 'cleaning') return canResumeCleanup(record);
    if (record?.state === 'cleanup_failed') return !record.callbackBlocked && Number.isFinite(deliveryDue(record));
    if (!record || record.closed) return false;
    if (hasSubmission) return true;
    if (record.sleep) return !record.callbackBlocked && deliveryDue(record) <= Date.now();
    if (record.autoCleanupPending === true || record.task?.autoCleanupPending === true) return true;
    if (pendingCancellation(record)) return true;
    if (record.state === 'delivery_pending') {
      if (Number.isFinite(deliveryDue(record)) || hasActiveHeadlessDispatch(record)) return true;
      // A delivered final still has to close its round (and possibly a one-shot tree).
      if (record.task?.reports?.some(r => r.final && r.delivery?.state === 'delivered')) return true;
      if (!hasWaitingTreeFinal(record) && !record.hasSupplement) return false;
    }
    if (ACTIVE.has(record.state)) return true;
    // The scan projection already carries both of these, so a roster sweep no longer
    // runs one supplement query per name. A record loaded whole has neither field
    // and takes the queries below.
    if (record.hasSupplement === true) return true;
    if (record.pendingReports !== undefined) {
      if (!record.callbackBlocked && (record.pendingReports > 0 || Number.isFinite(deliveryDue(record)))) return true;
      // A finished round may still hold a release re-check; the caller reads it whole.
      return mayHoldReleaseSchedule(record);
    }
    if (store.supplements(record.agentId).some(item => item.task === record.task?.taskId && item.status !== 'blocked')) return true;
    return (!record.callbackBlocked
      && Number.isFinite(deliveryDue(record)))
      || releaseRecheckAt(record) !== undefined;
  }

  async function ensureMonitor() {
    try { return await startSharedMonitor(config, store); }
    catch (error) {
      monitorError = safeError(error);
      return false;
    }
  }

  // One monitor serves every name: this only makes sure it exists and, for a
  // sleeping name, clears the marker so the same durable task is polled again.
  /** Tell a listener in this process that a name now owes work. */
  function announceWork(agentId) { wakeWaiters(); try { if (agentId) onWorkQueued(agentId); } catch { /* a hint is never worth failing a call for */ } }

  function wakeParentReaders(record) {
    wakeWaiters();
    if (!isHeadlessCli(targetOf(record))) return;
    for (const child of store.childrenOf(record.agentId)) {
      if (child.closed) continue;
      if (deliveryDue(child) <= Date.now() || store.submissionWork(child.agentId, child.task?.taskId).some(row =>
        row.delivery?.state === 'pull_ready' && pullReadyPushDue(store, child, row.taskId, row.created))) {
        if (child.sleep) store.wake(child.agentId, child.sleep.taskId);
        announceWork(child.agentId);
      }
    }
  }

  async function persistRoundFailure(record, view, cause, requestId, {
    missingCallback = false, exhaustedHandoff = false,
  } = {}) {
    const task = record.task;
    if (!task || task.cancelRequested) return false;
    const { code, message } = safeError(cause);
    const modelSource = cause?.source === 'model';
    const httpStatus = cause?.httpStatus;
    const diagnostic = taskFailureError({ code, message,
      ...(modelSource ? { source: 'model' } : {}),
      ...(modelSource && Number.isInteger(httpStatus) && httpStatus >= 400 && httpStatus <= 599 ? { httpStatus } : {}),
    }, record.lifetime);
    const request = task.dispatches?.find(item => item.requestId === requestId);
    const lastActivity = cause?.lastActivity ?? view?.lastStep
      ?? (view?.activity && !['idle', 'running'].includes(view.activity) ? view.activity : undefined);
    const failure = { ...diagnostic, requestId,
      ...(lastActivity ? { lastActivity } : {}) };
    if (code === 'turn-timeout') {
      let diff;
      try { diff = await workspaceDiff?.(record); } catch { /* coverage below records the unavailable sample */ }
      const coverage = diff?.coverage ?? { complete: false, reason: 'capture-unavailable' };
      failure.coverage = coverage;
      if (Array.isArray(diff?.changes) && !diff.truncated && !coverage.truncated && !coverage.reason
          && (coverage.complete === true || coverage.source === 'git-status-diff')) {
        failure.changedFiles = new Set(diff.changes.map(change => worktreePathKey(change.path))).size;
      }
    }
    const headless = isHeadlessCli(targetOf(record));
    const callbackImpossible = targetOf(record) === 'codex-cli' && cause?.callbackImpossible === true
      && view?.running === false && view.turnFailure?.requestId === requestId;
    if (headless && !callbackImpossible) await delay(CALLBACK_EXIT_GRACE_MS);
    const saveFailure = (previous = store.get(record.agentId)) => {
      if (!store.stillCurrentTurn(record) || previous?.closed || previous?.task?.cancelRequested) return false;
      if (headless) {
        const callbacks = store.submissionsInOrder(record.agentId, task.taskId);
        // Share the callback writer lock so a late final or unanswered question
        // wins over a synthetic exit failure. Progress cannot finish the task.
        if (previous.task.reports?.some(report => report.final && !report.failure)
            || callbacks.some(row => row.kind === 'report' && row.final)) return false;
        // These decisions belong to the current request. An ask already committed
        // through the callback writer still belongs to the parent.
        if ((missingCallback || callbackImpossible) && (terminalRound(previous)
            || activeManagedRequestId(previous.task) !== requestId
            || store.openQuestions(previous).unanswered > 0)) return false;
        if (callbackImpossible && previous.task.dispatches.find(dispatch => dispatch.requestId === requestId)?.expired) return false;
        // A supplement committed after the last drain still owns the handoff.
        if (missingCallback && (store.hasUndeliveredCliSupplement(previous, requestId)
            || store.readCliHandoff(previous))) return false;
      }
      if ((modelSource || callbackImpossible) && request?.state === 'failed') request.failure = failure;
      task.failure = failure;
      task.finishedAt ??= now();
      record.error = failure;
      record.state = task.state = 'failed';
      stageTaskFailureNotice(record, failure, hostLabel(record));
      return store.save(record);
    };
    let saved;
    if (exhaustedHandoff) saved = store.failExhaustedCliHandoff(record, { requestId, failure, saveFailure });
    else if (headless) {
      store.db.exec('BEGIN IMMEDIATE');
      try {
        saved = saveFailure();
        store.db.exec('COMMIT');
      } catch (error) {
        store.db.exec('ROLLBACK');
        throw error;
      }
    } else saved = saveFailure();
    if (saved) wakeParentReaders(record);
    else if (headless && !exhaustedHandoff) announceWork(record.agentId);
    return saved;
  }

  async function ensureWorker(record, { wake = false, hasSubmission = false, ensure = ensureMonitor } = {}) {
    if (!record || readOnlyTarget(record)) return false;
    if (wake && record.sleep) {
      if (!await ensure()) {
        // Nothing can watch this installation right now. Keep the sleeping
        // baseline so a later call resumes the same task instead of losing it.
        store.setError(record.agentId, monitorError ?? { code: 'monitor-unavailable', message: 'The shared monitor could not start.' }, record);
        return false;
      }
      store.wake(record.agentId, record.sleep.taskId);
      record = store.get(record.agentId) ?? record;
    }
    if (record.sleep) return true;
    if (!needsPoll(record, hasSubmission)) return false;
    const ready = await ensure();
    if (!ready) store.setError(record.agentId, monitorError ?? { code: 'monitor-unavailable', message: 'The shared monitor could not start.' }, record);
    // Only an explicit wake — new work arriving from outside — is news for the loop. A
    // poll also calls this, and announcing from there would make every poll re-hint its
    // own name and turn the loop into a self-feeding burst.
    else if (wake) announceWork(record.agentId);
    return ready;
  }

  /** The record's own backend observation, exactly as its host reported it. */
  async function observeOwn(record) {
    const observed = await withCodexInstrumentation({ agentId: record.agentId }, async () => {
      const backend = await checkHost(record);
      return backend.observe();
    });
    if (observed.sessionId !== record.sessionId || (record.task && observed.taskId !== record.task.taskId)) {
      throw new Error('The host returned a different subagent task.');
    }
    if (record.task?.treeProtocol === TREE_PROTOCOL && !observed.tree) throw treeProtocolError(hostLabel(record));
    return observed;
  }

  /**
   * One view for the whole managed tree: the record's own native tree plus every
   * managed descendant's native tree, each child's native root hanging under the
   * parent's own node. Everything downstream (settled, public shape, changes,
   * coverage, finish gate, history snapshots, inspect) reads this view and nothing
   * else, so no interface grows its own tree logic.
   *
   * The root's questions and reports stay the root's own: a child's questions and
   * reports are delivered through that child's own state machine, never folded into
   * the root's report.
   */
  async function observe(record, { checkingRestoredProfile = false } = {}) {
    const own = await observeOwn(record);
    // CLI clocks are display data. Keep the exact event and step when the
    // adapter supplies them. Older CLI adapters provide the elapsed second.
    const stepText = typeof own.activity === 'string' && /^(?:⚠ 已静默 \d+s|\d+s前) · (.*)$/s.exec(own.activity);
    let activityAt = own.activityAt;
    const activityStep = own.activityStep ?? (stepText && stepText[1]);
    if (own.running && !activityAt && stepText && Number.isFinite(own.silentSeconds)) {
      const previous = record.observation;
      const previousAt = Date.parse(previous?.activityAt ?? '');
      const clock = Date.now();
      // An integer second describes an interval; reuse its known origin until
      // the host reports an elapsed time inconsistent with that interval.
      activityAt = Number.isFinite(previousAt) && previous.activityStep === activityStep
        && Math.abs(Math.floor((clock - previousAt) / 1000) - own.silentSeconds) <= 1
        ? previous.activityAt : new Date(clock - own.silentSeconds * 1000).toISOString();
    }
    const activityFacts = activityAt && activityStep ? { activityAt, activityStep } : undefined;
    if (targetOf(record) === 'agy-cli' || own.usageDetails?.source === 'codex-cli') {
      // The backend replays the native requests for both totals. An omitted value
      // clears the old mirror, and usageDetails still describes unverified fields.
      record.usage = own.agentUsage;
      if (record.task) {
        record.task.usage = own.usage;
        record.task.usageDetails = own.usageDetails;
      }
    } else {
      if (own.usage && record.task) record.task.usage = { ...own.usage };
      if (own.usage || record.historicalUsage || own.agentUsage) {
        record.usage = record.task?.usage
          ? sumTwoUsages(record.historicalUsage, record.task.usage)
          : (record.historicalUsage ?? (own.agentUsage ? { ...own.agentUsage } : undefined));
      }
    }
    const evidence = own.modelEvidence;
    if (evidence?.businessAccepted === true && evidence.requestId && evidence.actualEffort != null) {
      const dispatch = record.task?.dispatches?.find(item => item.requestId === evidence.requestId && item.accepted === true);
      if (dispatch && (!evidence.turnId || !dispatch.turnId || evidence.turnId === dispatch.turnId)) {
        dispatch.actualEffort = evidence.actualEffort;
        dispatch.actualEffortSource = evidence.actualEffortSource ?? 'host-readback';
        if (evidence.effortAdjustment) dispatch.effortAdjustment = evidence.effortAdjustment;
        if (evidence.model) dispatch.actualModel = evidence.model;
      }
    }
    const keyOf = (agentId, native) => agentId === record.agentId ? native : `${agentId}:${native}`;
    const nodes = (own.tree?.nodes ?? []).map(node => ({ ...node,
      name: node.sessionId === record.sessionId ? record.name : node.name,
      ...(activityFacts && node.sessionId === record.sessionId ? activityFacts : {}),
      backendKey: record.agentId, nativeSessionId: node.sessionId }));
    const managed = new Map([[record.agentId, { record, backend: await backendFor(record), rootKey: record.sessionId }]]);
    const cancelPending = !checkingRestoredProfile && (record.task?.cancelPending === true
      || (record.task?.cancelRequested && isHeadlessCli(targetOf(record)) && !record.task.cancelAccepted));
    let running = own.running === true || own.tree?.running === true || Boolean(cancelPending || hasLiveNodes(own.tree));
    const descendants = store.descendantsOf([record.agentId]);
    const parents = new Set(descendants.map(child => child.parentAgentId));
    let settled = !running && !own.stale && !own.tree?.stale && (own.tree == null
      ? !descendants.length && !managedReader(store, record) : own.tree.settled === true);
    for (const child of descendants) {
      const parentEntry = managed.get(child.parentAgentId);
      if (!parentEntry) continue;
      const parentKey = parentEntry.rootKey;
      const entry = { record: child, backend: undefined, view: undefined, rootKey: keyOf(child.agentId, child.sessionId) };
      managed.set(child.agentId, entry);
      // A child owns its adapter under its own operation lock. Reading its durable
      // observation never races its request/receipt writes or blocks this parent.
      const saved = child.observation;
      entry.view = saved?.sessionId === child.sessionId && saved?.taskId === child.task?.taskId
        ? saved : undefined;
      const childNodes = (entry.view?.tree?.nodes ?? []).filter(node => !node.archived
        && (!node.backendKey || node.backendKey === child.agentId));
      if (childNodes.length) {
        entry.rootKey = keyOf(child.agentId, child.sessionId);
        for (const node of childNodes) nodes.push({ ...node,
          sessionId: keyOf(child.agentId, node.sessionId),
          parentSessionId: node.parentSessionId ? keyOf(child.agentId, node.parentSessionId) : parentKey,
          name: node.sessionId === child.sessionId ? child.name : node.name,
          backendKey: child.agentId, nativeSessionId: node.sessionId });
      } else {
        // A managed child with no native tree of its own still belongs in the tree, so
        // an unfinished child can never let the parent settle early.
        nodes.push({ sessionId: entry.rootKey, parentSessionId: parentKey, name: child.name,
          status: child.closed ? 'closed' : child.state, activity: child.state, changes: [], coverage: 'Not observed',
          backendKey: child.agentId, nativeSessionId: child.sessionId, synthetic: true });
      }
      const tree = entry.view?.tree;
      const observedStopped = entry.view?.running === false && !entry.view.stale && !entry.view.observationError
        && (tree == null ? !own.running && !parents.has(child.agentId) && !managedReader(store, child)
          : tree.settled === true && tree.running === false && !tree.stale && !tree.observationError && !hasLiveNodes(tree));
      const childEnded = ['completed', 'failed', 'cancelled'].includes(child.task?.state);
      const stoppedDelivery = childEnded && stoppedHeadlessDelivery(child);
      const pullReadyBypass = stoppedDelivery || (!hasActiveHeadlessDispatch(child)
        && !own.running && !own.stale && !own.tree?.stale && observedStopped && childEnded);
      const noticeSettled = notice => terminalNotice(notice) || (pullReadyBypass && notice?.state === 'pull_ready');
      const pendingReports = (child.task?.reports ?? []).some(report => !noticeSettled(report.delivery));
      const pendingQuestions = (entry.view?.questions ?? []).some(question => question.state === 'pending');
      const hasSubmissionDebt = pullReadyBypass
        ? store.submissionWork(child.agentId).some(item => !(item.state === 'consumed' && item.delivery?.state === 'pull_ready'))
        : store.submissionDebt(child.agentId) > 0;
      const childActive = ACTIVE.has(child.state) && !(pullReadyBypass && child.state === 'delivery_pending');
      const busy = hasSubmissionDebt || childActive || (Boolean(child.task)
        && (!(observedStopped || stoppedDelivery) || pendingReports || pendingQuestions
          || child.state === 'cleanup_failed' || !childEnded));
      const childSettled = !busy && (!child.task || (entry.view?.capturedAt && entry.view.tree?.settled === true)
        || pullReadyBypass);
      settled = settled && childSettled;
      running = running || entry.view?.running === true || entry.view?.tree?.running === true || busy;
    }
    // Removed one-shot children remain part of this task's evidence. Live records
    // take precedence while cleanup is in progress or being retried.
    for (const entry of managed.values()) {
      // Any write since this copy was read, including a child snapshot saved before
      // this observation began, makes the stored row the only trustworthy source.
      const latest = store.isCurrentBody?.(entry.record) ? entry.record : store.get(entry.record.agentId);
      const source = latest?.task?.taskId === entry.record.task?.taskId ? latest : entry.record;
      const snapshots = store.childSnapshots ? store.childSnapshots(source, { history: false }) : source.task?.childSnapshots;
      if (!snapshots?.length) continue;
      // In the compatibility format the page is inline. Hash it once per roster
      // revision, retaining only hashes. Migrated rows already carry the digest.
      const ver = store.dataVersion?.(), rev = store.agentChanges?.();
      const prior = archiveDigests.get(source.agentId);
      const reusable = ver !== undefined && rev !== undefined && prior?.ver === ver && prior.rev === rev;
      const digests = reusable ? prior.digests : new Map();
      for (const [s, snapshot] of snapshots.entries()) {
        if (managed.has(snapshot.agentId)) continue;
        const snapshotKey = native => `${snapshot.agentId}:${native}`;
        for (const [i, node] of (snapshot.nodes ?? []).entries()) {
          const hint = Object.getOwnPropertySymbols(node).map(symbol => node[symbol]).find(value => value?.hash || value?.page != null);
          const page = hint?.page ?? node.archivedHistory;
          const slot = s + '/' + i;
          let digest = hint?.hash ?? digests.get(slot);
          if (!digest && page != null) {
            digest = createHash('sha256').update(JSON.stringify(page)).digest('hex');
            digests.set(slot, digest);
          }
          nodes.push({ ...node, sessionId: snapshotKey(node.sessionId),
            parentSessionId: node.parentSessionId ? snapshotKey(node.parentSessionId) : entry.rootKey,
            ...(digest ? { archivePageHash: digest } : {}), archived: true });
        }
      }
      if (!reusable && digests.size) {
        archiveDigests.delete(source.agentId);
        if (archiveDigests.size >= 8) archiveDigests.delete(archiveDigests.keys().next().value);
        archiveDigests.set(source.agentId, { ver, rev, digests });
      }
    }
    const composed = { ...own, tree: { ...(own.tree ?? {}), nodes, settled: settled && !running, running } };
    composed.managed = managed;
    // Everything persisted stays plain data: backends and the managed map are live
    // objects and must never reach the roster.
    const { managed: _managed, ...storable } = composed;
    // Keep the stored observation when nothing but the capture moment moved. A poll that
    // observed the same tree used to rewrite the whole body and invalidate every cached
    // projection, which is most of what a quiet round cost. capturedAt therefore means
    // "when this observation last changed"; the live view returned below still carries
    // this round's stamp for the answer the caller gets.
    if (activityFacts) {
      Object.assign(storable, activityFacts);
      delete storable.silentSeconds;
      if (!own.waitingInFlight) storable.activity = activityStep;
      storable.tree = { ...storable.tree, nodes: nodes.map(node => node.activityAt && !node.waitingInFlight
        ? { ...node, activity: node.activityStep } : node) };
    }
    const previous = record.observation;
    // Legacy rows recorded both the capture clock and a rounded elapsed second.
    // When that interval contains the same event, leave the original row intact
    // until a real host or tree fact changes.
    let comparison = previous;
    if (activityFacts && previous?.activityAt === undefined && Number.isFinite(previous?.silentSeconds)
        && Math.abs(Date.parse(previous.capturedAt) - previous.silentSeconds * 1000 - Date.parse(activityAt)) < 1000
        && previous.activity?.endsWith(' · ' + activityStep)) {
      comparison = { ...previous, ...activityFacts, activity: activityStep, tree: { ...previous.tree,
        nodes: previous.tree?.nodes?.map(n => n.sessionId === record.sessionId
          ? { ...n, ...activityFacts, activity: activityStep } : n) } };
      delete comparison.silentSeconds;
    }
    record.observation = comparison && sameObservation(comparison, storable) ? previous : { ...storable, capturedAt: now() };
    record.error = record.task?.failure;
    return composed;
  }

  /**
   * The ticket a release attempt is made with, written under the name lock and nothing
   * else: the remote call runs outside it, so assigning the next task never waits on an
   * unload. A dispatch invalidates the ticket, and the host re-reads the same fence at the
   * point where it would send the unsubscribe.
   */
  function prepareRelease(record) {
    const taskId = record.task?.taskId;
    if (!taskId) return undefined;
    const attempts = (record.releaseState?.taskId === taskId ? record.releaseState.attempts ?? 0 : 0) + 1;
    const ticket = uid('release');
    // The attempt keeps its own bounded re-check time while it is out. A worker that dies
    // during the call therefore leaves a round the sweep can pick up again, and a poll
    // before that moment cannot re-send for the same round. Only a verdict replaces it.
    const nextCheckAt = Date.now() + RELEASE_RECHECK_MS;
    record.releaseState = { taskId, ticket, state: 'sending', attempts, at: now(), nextCheckAt };
    record.nextAttemptAt = nextCheckAt;
    fastPoll.delete(record.agentId); urgentPoll.delete(record.agentId); nextPollAt.delete(record.agentId);
    store.save(record);
    return ticket;
  }

  /**
   * The synchronous answer the host asks for at its own critical point: may this request
   * still land? It reads the roster directly, so a dispatch or a parent message that
   * arrived during the call wins without any coordination.
   * @returns {boolean} False means the host must not send the unsubscribe.
   */
  function canReleaseNow(agentId, taskId, ticket) {
    const record = store.get(agentId);
    if (!record || record.closed) return false;
    if (record.task?.taskId !== taskId) return false;
    if (record.releaseState?.ticket !== ticket || record.releaseState.taskId !== taskId) return false;
    // Absorbed is not the same as gone. Another poll can fold a late ask into this round's
    // questions and empty the inbox, which would leave the old ticket looking valid, so the
    // whole gate is re-read here: terminal state, nothing owed, nothing queued.
    if (!['idle', 'failed', 'cancelled'].includes(record.state)) return false;
    if (owesWork(record)) return false;
    if (store.submissionDebt(agentId, taskId)) return false;
    const view = record.observation;
    const settled = view && view.stale !== true ? treeSettled(record, view) : undefined;
    return canReleaseThreads(record, store.supplements(agentId), settled);
  }

  /**
   * One release attempt, outside every name lock and outside the poll's in-flight entry:
   * the round that asked for it is already over, and a slow unload must never hold up the
   * next dispatch for this name.
   */
  function startRelease({ agentId, taskId, ticket }) {
    // A newer ticket must not be dropped because an older attempt for the same name is
    // still in the air: it waits its turn and then runs on its own ticket, while the older
    // one is refused by the fence when it reaches its critical point.
    const previous = releaseInflight.get(agentId);
    const work = (previous ? previous.catch(() => {}) : Promise.resolve())
      .then(() => runRelease(agentId, taskId, ticket));
    const tracked = work.catch(() => {}).finally(() => {
      if (releaseInflight.get(agentId) === tracked) releaseInflight.delete(agentId);
    });
    releaseInflight.set(agentId, tracked);
    return tracked;
  }

  async function runRelease(agentId, taskId, ticket) {
    const record = store.get(agentId);
    if (!record) return;
    const controller = new AbortController();
    releaseSignals.set(agentId, controller);
    try {
      let backend;
      try { backend = await backendFor(record); }
      catch (error) { await finishRelease(agentId, taskId, ticket, { state: 'deferred', reason: safeError(error) }); return; }
      // A build without the release path keeps today's behaviour; the ticket simply ends.
      if (typeof backend.releaseIdleThreads !== 'function') {
        await finishRelease(agentId, taskId, ticket, { state: 'deferred', reason: 'release-unsupported' });
        return;
      }
      let outcome;
      try {
        // The ticket travels with the request: the adapter stores its own release document
        // under the same fence, so a round that moves on cannot keep an old attempt alive.
        outcome = await backend.releaseIdleThreads({ taskId, ticket,
          canRelease: () => canReleaseNow(agentId, taskId, ticket), signal: controller.signal });
      } catch (error) { outcome = { state: 'deferred', reason: safeError(error) }; }
      await finishRelease(agentId, taskId, ticket, outcome ?? {});
    } finally {
      if (releaseSignals.get(agentId) === controller) releaseSignals.delete(agentId);
    }
  }

  /**
   * Write the verdict back only onto the same round and the same ticket. A dispatch that
   * arrived while the request was out has already invalidated both, and its round stands.
   */
  async function finishRelease(agentId, taskId, ticket, outcome) {
    let scheduled = false;
    try {
      await store.locked(agentId, () => {
        const record = store.get(agentId);
        if (!record || record.task?.taskId !== taskId) return;
        if (record.releaseState?.ticket !== ticket) return;
        // Only the target's own complete answer is a release: a guard, an unfinished idle
        // grace and a transport failure are all "not confirmed" and are never recorded as
        // done.
        const state = ['complete', 'waiting', 'deferred'].includes(outcome?.state) ? outcome.state : 'deferred';
        const attempts = record.releaseState.attempts ?? 1;
        const delay = state === 'complete' ? undefined : releaseRetryDelay(attempts, outcome?.reason);
        record.releaseState = { taskId, ticket, state, attempts, at: now(),
          ...(delay === undefined ? {} : { nextCheckAt: Date.now() + delay }),
          ...(outcome?.reason === undefined ? {} : { reason: outcome.reason }) };
        record.nextAttemptAt = record.releaseState.nextCheckAt;
        scheduled = record.nextAttemptAt !== undefined;
        store.save(record);
      }, { waitMs: 5000 });
    } catch { /* A lock that stayed busy loses only this verdict; the next touch re-asks. */ }
    // Only a schedule that was actually written needs the listener. A verdict written onto
    // a ticket that no longer exists asks for nothing and must not start one.
    if (scheduled) { try { await ensureMonitor(); } catch { /* the next sweep retries */ } }
  }

  /**
   * Drop the schedule this release wrote for its own task, and nothing else. A retry
   * stamp belonging to another target or to a name under the switch is never touched.
   */
  function stopRecheck(record) {
    if (!inReleasePath(record) || releaseRecheckAt(record) === undefined) return;
    record.nextAttemptAt = undefined;
    store.save(record);
  }

  /**
   * A new round invalidates any release attempt at once: the ticket stops matching, the
   * host's own check refuses, and a signal in the air is cancelled.
   */
  function invalidateRelease(record) {
    const scheduled = record.releaseState?.nextCheckAt !== undefined
      && record.releaseState.nextCheckAt === record.nextAttemptAt;
    if (record.releaseState === undefined && !scheduled) return false;
    delete record.releaseState;
    if (scheduled) record.nextAttemptAt = undefined;
    const controller = releaseSignals.get(record.agentId);
    if (controller) { controller.abort(); releaseSignals.delete(record.agentId); }
    return true;
  }

  /** Is this round still owed a write, a notice or an answer? */
  function owesWork(record) {
    if (hasPendingDelivery(record)) return true;
    const task = record.task;
    if (task?.taskId && store.submissionDebt(record.agentId, task.taskId)) return true;
    if ((task?.answers ?? []).some(answer => !answer.dispatched && !answer.undelivered)) return true;
    if (store.supplements(record.agentId).some(item => item.task === task?.taskId && item.status !== 'blocked')) return true;
    return (record.observation?.questions ?? []).some(question => question.state === 'pending');
  }

  /**
   * End a round: decide whether a release is due and, if it is, leave only a ticket
   * behind. The remote call is started by the caller after the name lock is released, so
   * the verdict can never hold up the next dispatch for this name.
   */
  async function afterTerminal(record) {
    const result = publicResult(record);
    try {
      if (config.idleSessionCleanup === false || targetOf(record) !== 'codex-desktop'
          || !['persistent', 'once'].includes(record.lifetime)) return result;
      const taskId = record.task?.taskId;
      if (record.task?.treeUnavailable || (taskId && store.submissionDebt(record.agentId, taskId))) return result;
      if (!releaseDue(record.releaseState, taskId)) return result;
      const view = record.observation;
      const settled = view && view.stale !== true ? treeSettled(record, view) : undefined;
      // A round that stopped owing the release again —a supplement arrived, a notice is on
      // its way once more —must not keep the sweep waking for it.
      if (!canReleaseThreads(record, store.supplements(record.agentId), settled)) { stopRecheck(record); return result; }
      const ticket = prepareRelease(record);
      if (ticket) result.releaseAttempt = { agentId: record.agentId, taskId, ticket };
    } catch (error) {
      record.releaseState = { taskId: record.task?.taskId, state: 'deferred', attempts: 0, at: now(), reason: safeError(error) };
      store.save(record);
    }
    return result;
  }

  function retainMissingTreeFailure(record) {
    // A failed Codex row whose error is the missing-thread one is the legacy shape: it has
    // no marker yet. Writing the marker here, before the inbox is drained, lets this same
    // round's final carry the explanation instead of looking like a live round.
    if (record.task?.treeUnavailable === undefined && record.state === 'failed'
        && record.error?.code === MISSING_THREAD_CODE && targetOf(record) === 'codex-desktop') {
      record.task.treeUnavailable = MISSING_THREAD_CODE;
      record.task.finishedAt ??= now();
      record.observation = { ...record.observation, stale: true };
      store.save(record);
    }
    if (record.task?.treeUnavailable !== MISSING_THREAD_CODE) return false;
    if (record.state !== 'failed' || record.task.state !== 'failed') {
      record.state = record.task.state = 'failed';
      delete record.nextAttemptAt;
      store.save(record);
    }
    return true;
  }

  /**
   * A finished round sends nothing more. Everything it already owes is written out (its
   * own notices, the messages an older round left behind), every queued supplement of
   * that round is closed with its body kept, and nothing is armed to wake it again.
   */
  async function settleFinishedRound(record, options) {
    const ended = terminalRound(record);
    if (!ended) return publicResult(record);
    let changed = false;
    if (ended !== 'completed' && record.state !== ended) { record.state = ended; changed = true; }
    if (ended !== 'completed' && record.task && record.task.state !== ended) { record.task.state = ended; changed = true; }
    // A missing thread from an older build gains the marker now, so later polls take the
    // cheap path instead of going looking for a thread that is gone.
    if (ended === 'failed' && record.task && record.task.treeUnavailable === undefined
        && record.error?.code === MISSING_THREAD_CODE) {
      record.task.treeUnavailable = MISSING_THREAD_CODE;
      record.task.finishedAt ??= now();
      record.observation = { ...record.observation, stale: true };
      changed = true;
    }
    // Only the schedule this feature wrote is cleared; any other retry stamp on this name
    // belongs to something else and is left exactly as it is.
    stopRecheck(record);
    if (changed) store.save(record);
    wakeParentReaders(record);
    // The final a finished round still owes is settled by the same code a live round uses,
    // from one read-only observation: nothing is dispatched here and nothing waits for a
    // send. A tree that cannot be read keeps its notice for the usual delivery path.
    const task = record.task;
    const final = task?.reports?.find(report => report.final);
    for (const item of store.supplements(record.agentId)) {
      if (item.status === 'blocked') continue;
      // An input whose accepted evidence already exists is kept, not closed: the receipt is
      // the proof, whatever the round did afterwards.
      const prior = task?.dispatches?.find(entry => entry.requestId === item.requestId);
      if (inputAccepted(record, item)
          || (prior && await expiredReceipt(record, prior) === 'accepted')) {
        store.setSupplement(item.requestId, 'accepted');
        if (prior) store.save(record);
        continue;
      }
      const reason = record.task && item.task !== record.task.taskId ? 'task-changed'
        : ended === 'cancelled' ? 'task-cancelled' : final ? 'final-submitted' : 'task-failed';
      store.setSupplement(item.requestId, 'blocked', reason);
    }
    if (task?.legacyAutomaticResult && !final) return publicResult(record);
    if (final && !finalReportReady(final) && !task.treeUnavailable) {
      let view;
      try {
        view = await observe(record);
      } catch (error) {
        record.observation = { ...record.observation, stale: true, observationError: error.message };
        if (targetOf(record) === 'codex-desktop' && error.code === MISSING_THREAD_CODE) {
          record.error = safeError(error);
          task.treeUnavailable = MISSING_THREAD_CODE;
          record.state = task.state = 'failed';
        }
        if (releaseDueFinals(record, record.observation, error.message)) {
          store.save(record);
          // The last readable tree may still be shown, but it is explicitly stale
          // and unreadable; the release record carries that fact.
          return finishReports(record, record.observation, options);
        }
        store.save(record);
      }
      if (view) return finishReports(record, view, options);
    }
    if (hasPendingDelivery(record)) await deliverReports(record, options);
    if (finalReportReady(final) && task.result && task.reports.filter(report => report.final).every(report => terminalNotice(report.delivery))) {
      return finishDeliveredReport(record);
    }
    return task?.treeUnavailable ? publicResult(record) : afterTerminal(record);
  }

  async function pollLocked(record, options, scheduled) {
    runtime.pollGeneration += 1;
    let route, startingRoute;
    for (const pending of store.boardRoutes(record.agentId)) {
      if (await routeBoardLocked(record, pending, { checkOnly: true })) {
        route ??= pending;
        if (record.task?.boardOnly === true && record.task.requestId === pending.requestId) startingRoute = pending;
      }
    }
    if (readOnlyTarget(record)) return publicResult(record);
    if (record.state === 'cleaning') {
      const nextAttempt = Math.max(record.nextAttemptAt ?? 0, record.transportNextAttemptAt ?? 0);
      if (!canResumeCleanup(record) || nextAttempt > Date.now()) return publicResult(record);
      const result = await clearRecord(record, { autoRetry: record.autoCleanupClosed === true });
      if (result?.error?.code === 'worktree-retained') {
        const current = store.get(record.agentId);
        if (current?.state === 'cleaning' && current.updatedAt === record.updatedAt
            && canResumeCleanup(current) && store.stillCurrentTurn(record)) {
          // Retain the pointer and the original deletion receipt. Reinspect on a slow deadline.
          current.nextAttemptAt = Date.now() + ABANDONED_RETRY_CAP_MS;
          store.save(current);
        }
      }
      const failed = result?.state === 'cleanup_failed' && store.get(record.agentId);
      if (failed) await notifyFailure(failed, 'failed', failed.observation, undefined, options);
      return result;
    }
    if (record.state === 'cleanup_failed') {
      if ((!scheduled || scheduled.workDue) && deliveryDue(record) <= Date.now()) await deliverReports(record, options);
      return publicResult(record);
    }
    if (record.closed || record.worktreeMerge) return publicResult(record);
    const direct = record.task?.preemption?.intent;
    if (direct && !record.task.cancelRequested) {
      if (!scheduled || scheduled.workDue) await routeBoardLocked(record, direct);
      return publicResult(store.get(record.agentId) ?? record);
    }
    if (route && (route.urgent || record.state === 'idle' || (record.state === 'completed' && record.lifetime === 'persistent'))) {
      try {
        if (await routeBoardLocked(record, route)) return publicResult(record);
      } catch (error) {
        if (record.task?.preemption || !store.stillCurrentTurn(record)) return publicResult(store.get(record.agentId) ?? record);
        throw error;
      }
    }
    if (scheduled && !scheduled.workDue) return publicResult(record);
    if (['idle', 'completed', 'failed', 'cancelled'].includes(record.state)
        && record.error?.code !== MISSING_THREAD_CODE && !record.task?.treeUnavailable
        && !(record.task?.result && record.task.reportProtocol !== REPORT_PROTOCOL)
        && (inReleasePath(record) || !record.task?.reports?.some(report => report.final && !finalReportReady(report)))
        && !hasPendingDelivery(record) && !needsPoll(record, store.submissionDebt(record.agentId) > 0)
        && !store.supplements(record.agentId).some(item => ['queued', 'sending', 'unknown'].includes(item.status))) {
      return afterTerminal(record);
    }
    const missingTree = retainMissingTreeFailure(record);
    // What the helper already wrote is taken in before anything decides that a finished
    // round may skip work: an accepted late ask or report is this round's work, and a
    // release re-check must never walk past it.
    try { await drainSubmissions(record, options); }
    catch (error) { record.error = safeError(error); store.save(record); return publicResult(record); }
    const inboxVersion = store.dataVersion?.(), inboxChanges = store.changed?.(), inboxRevision = store.agentChanges?.();
    if (missingTree) {
      // The round is closed, so its queued input is closed with it and nothing is armed to
      // wake it again; its own notices still go out. This is what keeps a legacy missing
      // thread from turning into a polling hot loop.
      return await settleFinishedRound(record, options);
    }
    // A round the target has not confirmed releasing yet owes nothing else —that is what
    // the release gate proved when it wrote the schedule —so this poll asks the release
    // again and reads nothing else: a conversation read is what would resume the very
    // thread being released.
    const recheckAt = releaseRecheckAt(record);
    if (recheckAt !== undefined) {
      if (owesWork(record)) stopRecheck(record);
      else if (recheckAt > Date.now()) return publicResult(record);
      // One attempt at a time: the ticket already in the air is the only release this
      // round gets until it answers.
      else if (releaseInflight.has(record.agentId)) return publicResult(record);
      else return afterTerminal(record);
    }
    // A round that entered the release path and owes nothing is not read again: the
    // observe below would subscribe the thread the release just let go of. Every other
    // name keeps exactly the round it had before this feature existed.
    if (inReleasePath(record) && ['idle', 'failed', 'cancelled'].includes(record.state)
        && !owesWork(record)) return publicResult(record);
    const task = record.task;
    const priorObservation = record.observation, priorFacts = pollFacts(record);
    const saveChanges = () => {
      if (record.observation !== priorObservation || priorFacts !== pollFacts(record)) store.save(record);
    };
    const finishObservation = async view => {
      if (hasReportWork(record, view)) return finishReports(record, view, options);
      saveChanges();
      return afterTerminal(record);
    };
    try {
      // Historical automatic results remain quarantined as before. Their marker
      // makes the old round terminal for sending even if it is still listed here.
      if (task?.result && task.reportProtocol !== REPORT_PROTOCOL) {
        if (['sending', 'unknown'].includes(task.delivery?.state)) await deliver(record, task.delivery, '');
        task.legacyAutomaticResult = task.result;
        delete task.result; task.delivery = undefined;
        record.state = 'awaiting_report';
        store.save(record);
        return publicResult(record);
      }
      const headless = isHeadlessCli(targetOf(record));
      const stopping = pendingCancellation(record);
      if (terminalRound(record) && !stopping) return await settleFinishedRound(record, options);
      if (!task?.cancelRequested && await expireStaleWork(record)) return await settleFinishedRound(record, options);
      // The final's own persisted creation+120s is a delivery moment, independent of
      // a business retry stamp. Check it before that stamp can defer the whole name.
      const dueFinal = (task?.reports ?? []).find(report => report.final && !finalReportReady(report)
        && treeReleaseDue(report, task));
      if (dueFinal) {
        releaseDueFinals(record, record.observation ?? {}, record.error?.message);
        store.save(record);
        if (!stopping) return await finishReports(record, record.observation ?? {}, options);
      }
      const hostDeferred = businessRetryAt(record) > Date.now() || firstDispatchDeferred(record);
      if (!stopping && hostDeferred && !hasWaitingTreeFinal(task)) {
        if (deliveryDue(record) <= Date.now()) {
          await deliverReports(record, options);
          await deliverQuestions(record, (record.observation?.questions ?? []).filter(q => q.state === 'pending'
            && dueFor(record, task?.questionNotices?.[q.id] ?? {}, undefined, true) <= Date.now()));
        }
        return publicResult(record);
      }
      if (record.state === 'idle') {
        if (!hasPendingDelivery(record)) return publicResult(record);
        await deliverReports(record, options);
        return afterTerminal(record);
      }
      if (task?.cancelRequested && (!(headless ? task.cancelAccepted : task.cancelVerified) || task.cancelPending)) {
        const previousPending = task.cancelPending;
        const result = await (await checkHost(record)).cancel();
        // A CLI waiting for its cage or PID to exit needs another sweep on the next poll.
        if (headless && result.cancelPending === true) task.cancelPending = true;
        else retainCancelError(record, result);
        if (result.cancelRequested === true) {
          task.cancelPending = result.cancelPending === true || result.stopped === false;
          if (!task.cancelAccepted || previousPending !== task.cancelPending) store.confirmCancel(record, { cancelPending: task.cancelPending });
          task.cancelAccepted = true;
          task.cancelVerified = !headless;
          if (task.cancelPending) task.cancelTreeSettled = false;
          saveChanges();
        }
      }
      // Reclassify an old registration failure, or an unknown answer competing with Q,
      // before Q can take the next turn. Only current proof of no write restores priority.
      const hasSupplements = task && store.supplements(record.agentId).length > 0;
      if (task && targetOf(record) === 'codex-desktop' && !task.cancelRequested
          && !(task.reports ?? []).some(report => report.final)) {
        let restored = false;
        for (const dispatch of task.dispatches ?? []) {
          if (dispatch.kind !== 'answer' || dispatch.expired || dispatch.accepted) continue;
          const registrationFailed = dispatch.state === 'failed' && dispatch.error?.code === 'codex-report-not-ready';
          if (!registrationFailed && !(hasSupplements && dispatch.state === 'unknown')) continue;
          const receipt = await (await backendFor(record)).receipt({ requestId: dispatch.requestId, reconcile: false });
          if (receipt?.verifiedNotSent !== true) continue;
          Object.assign(dispatch, { state: 'queued', delivery: 'local-pending' });
          if (registrationFailed) delete dispatch.nextAttemptAt;
          restored = true;
        }
        if (restored) saveDispatch(record);
      }
      if (task?.preemption) return publicResult(record);
      if (route?.urgent && await routeBoardLocked(record, route)) return publicResult(record);
      if (await deferCapacityWait(record)) return publicResult(record);
      if (hasSupplements) {
        const prior = task.dispatches?.at(-1);
        const pendingCompact = prior?.compactSwitchFrom
          && !['completed', 'cancelled', 'failed', 'blocked'].includes(prior.state);
        if (!pendingCompact && (!isHeadlessCli(targetOf(record))
            || !await compactSwitchRequest(record, await backendFor(record)))) await drainSupplements(record);
      }
      if (task?.reports?.length) {
        if (deliveryDue(record) <= Date.now()) await deliverReports(record, options);
        const final = task.reports.find(report => report.final && finalReportReady(report));
        if (final && task.result && task.reports.filter(report => report.final).every(report => terminalNotice(report.delivery))
            && (!task.cancelRequested || (task.cancelVerified && task.cancelTreeSettled))) {
          if (isHeadlessCli(targetOf(record))) {
            await observe(record).catch(() => {});
            store.save(record);
          }
          return finishDeliveredReport(record);
        }
      }
      if (!record.created) { await prepare(record); return publicResult(record); }
      if (!task) return publicResult(record);
      if (!task.dispatches.length && !task.cancelRequested && !task.legacyAutomaticResult) {
        await beginTask(record);
        if (startingRoute) await routeBoardLocked(record, startingRoute);
        record.nextAttemptAt = undefined; record.retryAttempts = 0;
        if (task.dispatches[0]?.state === 'retrying' && Math.max(task.dispatches[0].nextAttemptAt ?? 0, task.dispatches[0].transportNextAttemptAt ?? 0) > Date.now()) return publicResult(record);
      }
      else await negotiateTree(record);
      for (const answer of task.answers ?? []) {
        if (answer.questionIds || answer.dispatched || task.cancelRequested) continue;
        if (!answer.explicit) recoverLegacyAnswer(record, answer);
        else {
          try { await resolveAnswer(record, answer, { questionIds: answer.questionIdsSeen }); }
          catch (error) { if (!NATIVE_ANSWER_REFUSALS.has(error.code) && !['question-changed', 'question-not-pending'].includes(error.code)) throw error; }
        }
      }
      const view = await observe(record);
      if (!store.stillCurrentTurn(record)) return publicResult(store.get(record.agentId) ?? record);
      const turnBackend = await backendFor(record);
      const switchRequest = !view.reports?.some(report => report.final) && await compactSwitchRequest(record, turnBackend);
      if (switchRequest && queueCompactSwitch(record, view, switchRequest)) {
        announceWork(record.agentId);
        return publicResult(record);
      }
      if (!store.stillCurrentTurn(record)) return publicResult(store.get(record.agentId) ?? record);
      let turnSnapshot = turnBackend.takeObservedTurnSnapshot?.();
      if (task.cancelRequested && view.cancelPending) task.cancelPending = true;
      if (task.cancelRequested && !task.cancelPending && (headless ? task.cancelAccepted : task.cancelVerified)
          && view.running === false && !view.stale && !view.observationError && !view.tree?.observationError
          && view.tree?.settled === true && !view.tree.stale && view.tree.running !== true
          && (treeSettled(record, view) || (!headless && !hasRunningDescendants(store, record)))) {
        task.cancelVerified = true;
        task.cancelPending = false;
        task.cancelTreeSettled = true;
        task.cancelError = undefined;
        saveChanges();
      } else if (task.cancelRequested) {
        task.cancelTreeSettled = false;
      }
      // A final can reach its delivery deadline while the worker is stopping.
      // Keep its delivery independent of the task's cancelled state.
      if (pendingCancellation(record)) {
        if (headless) task.cancelVerified = false;
        record.state = task.state = 'running';
        saveChanges();
        return publicResult(record);
      }
      // Persist and deliver explicit reports before inspecting older dispatches:
      // an ordinary history/read failure must not suppress an accepted report.
      // A callback, an answer or a cancellation can write after observation. Do not
      // use the earlier native view when any of those paths may have been entered.
      if (task.cancelRequested || task.reports?.length || view.reports?.length
          || (view.questions ?? []).some(question => question.state === 'pending')) turnSnapshot = undefined;
      const currentDispatch = task.dispatches.filter(dispatch => !dispatch.reminder).at(-1);
      const expiredReadback = currentDispatch?.expired && view.turnFailure?.requestId === currentDispatch.requestId
        && (view.turnFailure.callbackImpossible === true || view.turnFailure.code === currentDispatch.expired);
      const observedFailure = !expiredReadback && view.turnFailure?.requestId === currentDispatch?.requestId
        && (!view.running || view.turnFailure?.code?.endsWith('-cage-unverified')) ? view.turnFailure : undefined;
      if (observedFailure && !task.cancelRequested && (isHeadlessCli(targetOf(record)) || treeSettled(record, view))
          && !(isHeadlessCli(targetOf(record)) && task.reports?.some(report => report.final))) {
        currentDispatch.state = 'failed';
        currentDispatch.failure = observedFailure;
        if (await persistRoundFailure(record, view, observedFailure, currentDispatch.requestId)) {
          const result = await finishReports(record, view, options);
          if ((task.reports ?? []).some(report => report.final && finalReportReady(report))) return result;
          await notifyFailure(record, 'failed', view, currentDispatch, options);
          return await settleFinishedRound(record, options);
        }
        return publicResult(store.get(record.agentId) ?? record);
      }
      const externalWrite = inboxVersion !== store.dataVersion?.();
      if (externalWrite || inboxChanges !== store.changed?.()) {
        await drainSubmissions(record, { ...options, currentOnly: true });
        if (turnSnapshot) {
          // A native backend lease also changes total_changes(). Revoke its running
          // snapshot only for input to this round, including an atomic cancellation.
          const fresh = externalWrite || inboxRevision !== store.agentChanges?.() ? store.get(record.agentId) : record;
          const hasInput = row => row?.task?.cancelRequested || row?.task?.reports?.length
            || row?.observation?.questions?.some(q => q.state === 'pending');
          if (hasInput(record) || hasInput(fresh)) turnSnapshot = undefined;
        }
      }
      const reported = hasReportWork(record, view) ? await finishReports(record, view, options) : undefined;
      if ((task.reports ?? []).some(report => report.final && finalReportReady(report))) {
        if (reported === undefined) saveChanges();
        return reported ?? publicResult(record);
      }
      if (isHeadlessCli(targetOf(record)) && task.reports?.some(report => report.final) && !view.running) {
        if (reported === undefined) saveChanges();
        return reported ?? publicResult(record);
      }
      // The helper that asked is still working: its answer must not wait for that turn
      // to end, or for a later question, before it is written into the conversation.
      let answerDispatchedThisPoll;
      if (answersMidTurn(record) && !(task.reports ?? []).some(report => report.final)) {
        if ((task.answers ?? []).some(answer => !answer.dispatched && answer.questionIds)) turnSnapshot = undefined;
        answerDispatchedThisPoll = await dispatchAnswers(record, view);
      }
      const unanswered = (view.questions ?? []).filter(question => question.state === 'pending');
      await deliverQuestions(record, unanswered.filter(q => dueFor(record, task.questionNotices?.[q.id] ?? {}, undefined, true) <= Date.now()));
      for (const dispatch of task.dispatches) {
        // An answer registered by this poll is recovered by the next poll: its own
        // proven rejection must not be retried before inspect, cancel or expiry can
        // see the queued state. Only this dispatch is skipped for this loop.
        if (dispatch === answerDispatchedThisPoll || (expiredReadback && dispatch === currentDispatch)) continue;
        if (['completed', 'cancelled', 'failed', 'blocked'].includes(dispatch.state)) continue;
        await recoverDispatch(record, dispatch);
        if (['completed', 'cancelled', 'failed', 'blocked'].includes(dispatch.state)) continue;
        if (dispatch.state === 'retrying' && Math.max(dispatch.nextAttemptAt ?? 0, dispatch.transportNextAttemptAt ?? 0) > Date.now()) continue;
        // Every unconfirmed receipt still gets reconciled. A read-only miss leaves
        // the snapshot usable; a state change or attempted native write invalidates it.
        if (turnSnapshot && turnBackend.turnSnapshotValid && !turnBackend.turnSnapshotValid(turnSnapshot)) turnSnapshot = undefined;
        if (!turnSnapshot && turnBackend.captureTurnSnapshot) turnSnapshot = await turnBackend.captureTurnSnapshot();
        const result = await withCodexInstrumentation({ currentStage: 'dispatch-turn', agentId: record.agentId,
          dispatchId: dispatch.requestId }, async () => turnBackend.turn({ requestId: dispatch.requestId,
          ...(turnSnapshot ? { observationSnapshot: turnSnapshot } : {}),
          ...(Number.isSafeInteger(dispatch.afterSeq) ? { afterSeq: dispatch.afterSeq } : {}), timeoutSeconds: 0, maxMessages: 100 }));
        dispatch.afterSeq ??= result.afterSeq;
        if (result.state === 'ended' && (dispatch.accepted || result.correlation === 'request-id')) {
          Object.assign(dispatch, { state: endedState(result.completionReason), accepted: true, error: undefined, nextAttemptAt: undefined, retryAttempts: undefined,
            endSeq: result.endSeq, failure: result.failure ?? modelTurnError(result.completionReason) });
        }
      }
      const failedDispatch = task.dispatches.filter(dispatch => !dispatch.reminder).at(-1);
      if (!expiredReadback && !task.cancelRequested && !view.running && (isHeadlessCli(targetOf(record)) || treeSettled(record, view))
          && (failedDispatch?.state === 'failed' || (failedDispatch?.kind === 'answer'
            && failedDispatch.state === 'blocked' && failedDispatch.accepted !== true) || (rootSummary(view)?.state === 'failed'
            && (!failedDispatch?.compactSwitchFrom || view.turnFailure?.requestId === failedDispatch.requestId)))) {
        const cause = failedDispatch?.failure ?? failedDispatch?.error
          ?? { code: 'turn-failed', message: rootSummary(view)?.reply ?? 'The turn failed.' };
        if (await persistRoundFailure(record, view, cause, failedDispatch?.requestId ?? task.requestId)) {
          await notifyFailure(record, 'failed', view, failedDispatch, options);
          return await settleFinishedRound(record, options);
        }
        return publicResult(store.get(record.agentId) ?? record);
      }
      // A reminder is best-effort: its own dispatch never decides how the task ended,
      // and an undecided outcome for it is not work the task is still waiting on. A
      // reminder that did arrive starts a turn, which view.running already reports.
      if (!store.stillCurrentTurn(record)) return publicResult(store.get(record.agentId) ?? record);
      const outstanding = task.dispatches.some(dispatch => !['completed', 'cancelled', 'failed', 'blocked'].includes(dispatch.state)
        && !(dispatch.reminder && ['unknown', 'failed'].includes(dispatch.state)));
      if (task.cancelRequested && task.cancelTreeSettled && !view.running) {
        for (const dispatch of task.dispatches) if (!['completed', 'cancelled', 'failed'].includes(dispatch.state)) dispatch.state = 'cancelled';
      } else if (outstanding || view.running || task.cancelRequested) {
        record.state = unanswered.length ? 'awaiting_input' : 'running';
        task.state = record.state;
        return await finishObservation(view);
      }
      if (await dispatchAnswers(record, view)) return publicResult(record);
      if (route && await routeBoardLocked(record, route)) return publicResult(record);
      if (task.boardOnly && !unanswered.length && !task.cancelRequested && !task.reports?.some(report => report.final)) {
        record.state = "idle";
        task.state = "completed";
        task.finishedAt ??= now();
        store.save(record);
        return publicResult(record);
      }
      if (unanswered.length && !task.cancelRequested) {
        record.state = task.state = 'awaiting_input'; return await finishObservation(view);
      }
      const finalReport = task.reports?.find(report => report.final);
      const finalDispatch = task.dispatches.filter(dispatch => !dispatch.reminder).at(-1);
      const cliExitWithoutFinal = headless && !task.cancelRequested && !view.running && !finalReport
        && ['completed', 'cancelled'].includes(finalDispatch?.state);
      if (cliExitWithoutFinal) {
        // The early drain can see a live CLI or miss a concurrent enqueue. The
        // normal queue now gets another chance to resume the exited request.
        await drainSupplements(record);
        const latest = store.get(record.agentId);
        if (!latest || activeManagedRequestId(latest.task) !== finalDispatch.requestId) {
          announceWork(record.agentId);
          return publicResult(latest ?? record);
        }
      }
      if (headless && !task.cancelRequested && !finalReport) {
        const handoff = store.readCliHandoff(store.get(record.agentId));
        if (handoff) {
          const original = task.dispatches.find(dispatch => dispatch.requestId === handoff.requestId);
          if (['completed', 'cancelled'].includes(original?.state) && view.running === false && !view.stale && !view.observationError
              && !view.tree?.running && !view.tree?.stale && !view.tree?.observationError
              && handoff.supplements.some(item => item.status === 'blocked' && item.reason === 'dispatch-expired'
                && item.receipt?.verifiedNotSent === true)) {
            const cause = { code: 'dispatch-expired', message: 'The queued supplement expired after six hours without being sent.' };
            if (await persistRoundFailure(record, view, cause, original.requestId, { exhaustedHandoff: true })) {
              await notifyFailure(record, 'failed', view, original, options);
              return await settleFinishedRound(record);
            }
            return publicResult(store.get(record.agentId) ?? record);
          }
          // The final was attempted. Leave unresolved handoffs to receipt recovery.
          store.save(record);
          return publicResult(record);
        }
      }
      if (cliExitWithoutFinal) {
        const cause = finalDispatch.state === 'cancelled'
          ? { ...finalDispatch.failure, code: finalDispatch.failure?.code ?? 'headless-turn-interrupted',
            message: finalDispatch.failure?.message ?? 'The CLI exited after an unexpected interruption.' }
          : { code: 'headless-callback-missing', message: 'The CLI exited without a final report or an unanswered question.' };
        if (await persistRoundFailure(record, view, cause, finalDispatch.requestId, { missingCallback: true })) {
          await notifyFailure(record, 'failed', view, finalDispatch, options);
          return await settleFinishedRound(record, options);
        }
        return publicResult(store.get(record.agentId) ?? record);
      }
      if (!(task.cancelRequested && task.cancelTreeSettled) && !treeSettled(record, view) && !finalReportReady(finalReport)) {
        record.state = task.state = 'running';
        const waiting = { ...record.observation, activity: `Waiting for the ${hostLabel(record)} task tree and notifications to settle` };
        record.observation = captureObservation(priorObservation, waiting, now());
        return await finishObservation(view);
      }
      // How the task ended is decided by its own dispatches; the reminder rides along.
      const terminal = task.cancelRequested || rootSummary(view)?.state === 'cancelled' ? 'cancelled'
        : rootSummary(view)?.state === 'failed' || finalDispatch?.state === 'failed' ? 'failed'
          : finalDispatch?.state === 'cancelled' ? 'cancelled'
            : finalReportReady(finalReport) ? (task.result?.state ?? 'completed') : undefined;
      record.state = task.state = terminal ?? 'awaiting_report';
      if (terminal && !finalReport) {
        task.finishedAt ??= now();
        store.save(record);
        wakeWaiters();
        return await settleFinishedRound(record, options);
      }
      const settledReport = await finishObservation(view);
      if (terminal) wakeWaiters();
      return settledReport;
    } catch (error) {
      if (!store.stillCurrentTurn(record) || supersededRead(error)) { announceWork(record.agentId); return publicResult(store.get(record.agentId) ?? record); }
      if (record.task?.failure && record.task.state === 'failed') return publicResult(record);
      // A write that refused at its own last moment and proved it was never sent: this copy
      // is stale by definition, so none of it is saved. The newer round keeps what it has.
      if (error?.notSent === true && error?.terminal === true
          && ['round-finished', 'task-cancelled', 'final-submitted', 'task-changed'].includes(error.code)) {
        return publicResult(store.get(record.agentId) ?? record);
      }
      // A missing thread after a profile switch is a terminal state, not a
      // transient transport failure: keep the exact error and stop polling it.
      const missingThread = targetOf(record) === 'codex-desktop' && error.code === 'codex-thread-not-found';
      const headlessStartupFailure = isHeadlessCli(targetOf(record)) && record.task
        && !record.task.dispatches?.some(dispatch => dispatch.accepted || dispatch.state === 'running')
        && !error.retryable && !error.retryableRead && !error.uncertain && error.code !== 'worker-capacity';
      const activeHeadless = isHeadlessCli(targetOf(record)) && store.backendState?.(record.agentId)?.active;
      const stopPending = pendingCancellation(record);
      const terminal = missingThread || (!stopPending && !activeHeadless && (error.terminal === true || headlessStartupFailure));
      record.state = terminal ? 'failed' : record.task?.result ? 'delivery_pending' : 'reconnecting';
      if (terminal && record.task && !record.task.cancelRequested) {
        const request = record.task.dispatches?.filter(dispatch => !dispatch.reminder).at(-1);
        if (!await persistRoundFailure(record, record.observation, error, request?.requestId ?? record.task.requestId)) {
          return publicResult(store.get(record.agentId) ?? record);
        }
      } else record.error = safeError(error);
      if (terminal && record.task) {
        record.task.state = 'failed';
        if (missingThread) {
          record.task.treeUnavailable = 'codex-thread-not-found';
          record.task.finishedAt ??= now();
        }
      }
      record.observation = { ...record.observation, stale: true };
      if (terminal) record.nextAttemptAt = undefined;
      else {
        if (targetOf(record) === 'codex-desktop' && /^codex-native-rpc-(unavailable|timeout|response-timeout|closed)$/.test(error.code ?? '')) {
          deferTransportRetry(record, error);
        } else deferRetry(record);
      }
      // A final whose bounded release is already due is not held hostage by an
      // unreadable tree. Release it from the last persisted observation, say that
      // the read failed, and let the ordinary delivery path carry the report.
      const released = record.task ? releaseDueFinals(record, record.observation ?? {}, error) : false;
      if (released && !stopPending) {
        const final = record.task.reports.find(report => report.final);
        if (final && finalReportReady(final)) {
          const outcome = record.task.cancelRequested || record.task.state === 'cancelled' ? 'cancelled'
            : record.error?.terminal === true ? 'failed' : 'completed';
          record.task.result ??= { state: outcome, reply: final.message,
            changes: attributedChanges(record, record.observation), coverage: treeCoverage(record, record.observation),
            tree: publicTree(record, record.observation), ...(final.treeRelease ? { treeRelease: final.treeRelease } : {}) };
          record.task.state = record.task.result.state;
          record.state = 'delivery_pending';
        }
      }
      forgetBackend(record);
      store.save(record);
      if (terminal && record.task && !store.get(record.agentId)?.task?.cancelRequested) {
        try { await notifyFailure(record, 'failed', record.observation ?? {}, undefined, options); }
        catch { /* the pending failure report is retried by the next scan */ }
      }
      if (missingThread) await drainSubmissions(record, { ...options, currentOnly: true });
      if (released) {
        try { await deliverReports(record, options); } catch { /* the next poll retries the same notice */ }
        const final = record.task?.reports?.find(report => report.final);
        if (!stopPending && final && finalReportReady(final)
            && record.task.reports.filter(report => report.final).every(report => terminalNotice(report.delivery))) {
          return finishDeliveredReport(record);
        }
      }
      return terminal ? afterTerminal(record) : publicResult(record);
    }
  }

  async function entryTransportRecovered(event = {}, pendingIds) {
    if (event.faultSequence < recoveredFaultSequence) return;
    recoveredFaultSequence = Math.max(recoveredFaultSequence, event.faultSequence ?? 0);
    const ids = pendingIds ?? store.transportCandidates();
    const outcomes = await Promise.allSettled(ids.map(id => store.locked(id, async () => {
        const record = store.get(id);
        if (!record || record.closed || record.cleanupRosterTicket) return;
        let changed = clearRecoveredWait(record, ['reconnecting', 'delivery_pending'], event.faultSequence);
        for (const dispatch of record.task?.dispatches ?? []) {
          if (dispatch.accepted || !['retrying', 'unknown', 'sending', 'queued'].includes(dispatch.state)) continue;
          if (clearRecoveredWait(dispatch, ['retrying'], event.faultSequence)) changed = true;
        }
        if (changed) store.save(record);
        announceWork(id);
      }, { waitMs: 0 })));
    const busy = ids.filter((_, index) => outcomes[index].status === 'rejected' && outcomes[index].reason?.code === 'agent-busy');
    if (busy.length) {
      const retry = setTimeout(() => { callTransportRecovered(event, busy).catch(error => process.stderr.write(`[futureaide-monitor] recovery retry: ${error?.stack ?? error}\n`)); }, 500);
      retry.unref?.();
    }
    const unexpected = outcomes.find(result => result.status === 'rejected' &&
      !['agent-busy', 'cleanup-claimed'].includes(result.reason?.code));
    if (unexpected) throw unexpected.reason;
  }

  function entryPoll(agentId, scheduled) {
    if (inflight.has(agentId)) return inflight.get(agentId);
    if (runtime.draining) return Promise.resolve({ draining: true });
    const candidate = scheduled ? undefined : store.get(agentId);
    if (candidate && readOnlyTarget(candidate)) return Promise.resolve(publicResult(candidate));
    let foundWork = false, attempt;
    const work = store.locked(agentId, async () => {
      const record = store.get(agentId);
      if (scheduled && record) {
        scheduled.workDue = needsPoll(record, scheduled.hasSubmission)
          && Math.min(scheduled.inboxAt, workAt(record, scheduled.named)) <= Date.now();
        if (!scheduled.board && !scheduled.workDue) return publicResult(record);
        if (scheduled.workDue && record.sleep && store.wake(agentId, record.sleep.taskId)) delete record.sleep;
      }
      const beforeWork = immediateWork(record), version = store.dataVersion?.(), revision = store.agentChanges?.();
      let result = record ? await pollLocked(record, { dueOnly: Boolean(scheduled) }, scheduled) : { removed: true };
      const current = version !== store.dataVersion?.() ? store.get(agentId) : record;
      if (scheduled && version !== undefined && revision !== undefined && current === record && revision === store.agentChanges?.()) {
        Object.assign(scheduled, { latest: record, version, revision });
      }
      foundWork = [...immediateWork(current)].some(key => !beforeWork.has(key));
      if (current && pendingCancellation(current) && !pendingCancellation(record ?? {})) {
        foundWork = true;
        result = publicResult(current);
      }
      if (result?.releaseAttempt) {
        const { releaseAttempt, ...rest } = result;
        attempt = releaseAttempt;
        return rest;
      }
      return result;
    }, { waitMs: 0 })
      .then(result => {
        // The release runs outside the name lock and outside this poll's in-flight
        // entry, so a caller assigning the next task never waits on an unload.
        if (attempt) startRelease(attempt);
        return result;
      })
      .finally(() => {
        inflight.delete(agentId);
        // A quiet poll must not wake the loop; a poll that wrote durable state may
        // have found work, exactly as the original wake contract intended.
        if (foundWork && !monitorInflight.has(agentId)) {
          urgentPoll.add(agentId);
          fastPoll.add(agentId);
          onPollComplete();
        }
      });
    inflight.set(agentId, work);
    return work;
  }

  async function entryResume() {
    const records = typeof store.listWorkerCandidates === 'function' ? store.listWorkerCandidates() : store.list();
    const inbox = pendingInbox();
    const pending = records.filter(record => !readOnlyTarget(record)
      && (record.sleep?.wakePending === true || needsPoll(record, inbox.has(record.agentId))));
    if (!pending.length) return;
    if (await ensureMonitor()) return;
    // One listener serves every name: record the failure on each waiting name
    // instead of starting a process per agent.
    for (const record of pending) {
      store.setError(record.agentId, monitorError ?? { code: 'monitor-unavailable', message: 'The shared monitor could not start.' }, record);
    }
  }

  // One shared round: poll every name that still owes work through the same
    // state machine. The shared monitor calls this each round, and the degraded
    // in-process sweep below reuses it when no monitor can be started.
  async function entryMonitorScan({ only = null, fresh = null, sweep = true, force = false, commitOnly = false, deferred = [], probeTransport } = {}) {
    if (runtime.draining) return inflight.size > 0 || monitorInflight.size > 0;
    if (sweep) releaseWakeAt = undefined;
    const inbox = pendingInbox();
    const scanAt = Date.now();
    const boardAgents = new Map(store.boardRouteAgents({ withUrgency: true }).map(row => [row.targetAgent, row.urgent === 1]));
    if (sweep) for (const agentId of boardAgents.keys()) if (!store.get(agentId)) await routeBoardTarget(agentId);
    const wanted = new Set(only ?? []);
    const newInbox = new Set();
    for (const [agentId, dueAt] of inbox) {
      if (dueAt <= scanAt) {
        wanted.add(agentId);
        if (previousInbox.get(agentId) !== dueAt) newInbox.add(agentId);
      } else releaseWakeAt = Math.min(releaseWakeAt ?? Infinity, dueAt);
    }
    previousInbox = inbox;
    // Deferred routes are checked on sweeps and named wakes. Their target's own
    // work determines the cadence between sweeps.
    for (const [agentId, urgent] of boardAgents) if (sweep || urgent) wanted.add(agentId);
    // Only a real hint — a file event or work queued in this process — may skip a
    // name's own poll floor. A name that merely owes fast work is polled again
    // as soon as the floor allows, not on every round: otherwise every completion
    // signals another round and the loop spins at ten rounds a second.
    const hints = new Set(fresh ?? []);
    // A round that was pointed at particular names does not pay for the roster
    // sweep; the last sweep is at most SWEEP_MS old, and every name it would have
    // found is polled by the sweep that follows.
    if (!sweep && !wanted.size) return inflight.size > 0 || monitorInflight.size > 0;
    // Sweeps already include queued workers in their candidates. A targeted
    // pass should also give the head of the queue a chance to run.
    if (!sweep) {
      const capacityHead = store.capacityQueueHead?.();
      if (capacityHead) wanted.add(capacityHead.agentId);
    }
    const candidates = sweep ? workCandidates() : [];
    if (probeTransport && sweep) {
      const desktop = new Set(candidates.filter(record => !record.closed && targetOf(record) === 'codex-desktop'
        && (ACTIVE.has(record.state) || pendingCancellation(record) || record.pendingReports > 0
          || record.hasSupplement || inbox.has(record.agentId))).map(record => record.agentId));
      if (desktop.size && store.transportCandidates({ probe: true }).some(id => desktop.has(id))) probeTransport();
    }
    for (const [id, due] of nextPollAt) if (due <= scanAt) nextPollAt.delete(id);
    const queue = new Map(candidates.map(candidate => [candidate.agentId, candidate]));
    for (const agentId of wanted) if (!queue.has(agentId)) queue.set(agentId, undefined);
    if (sweep) {
      for (const id of candidateStamps.keys()) if (!queue.has(id)) candidateStamps.delete(id);
      for (const id of fastPoll) if (!queue.has(id)) fastPoll.delete(id);
    }
    let busy = inflight.size > 0 || monitorInflight.size > 0;
    for (const [agentId, candidate] of queue) {
      const row = candidate ?? store.get(agentId);
      const inboxAt = inbox.get(agentId) ?? Infinity;
      const hasSubmission = inboxAt <= scanAt;
      const board = boardAgents.has(agentId);
      const normal = row && needsPoll(row, hasSubmission);
      if (!row || !board && !normal) { fastPoll.delete(agentId); continue; }
      const stamp = candidate && [candidate.updatedAt, candidate.state, candidate.task?.taskId, candidate.task?.cancelRequested,
        candidate.task?.cancelPending, candidate.hasSupplement, candidate.noticeNextAt, candidate.pendingReports].join('|');
      const changed = candidate && candidateStamps.get(agentId) !== stamp;
      if (candidate) candidateStamps.set(agentId, stamp);
      const hinted = hints.has(agentId) || (force && changed) || newInbox.has(agentId);
      const urgent = urgentPoll.has(agentId);
      const unchangedCommit = commitOnly && !hinted && !urgent && !wanted.has(agentId);
      if (monitorInflight.has(agentId)) { if (hints.has(agentId)) deferred.push(agentId); continue; }
      const due = normal ? Math.min(inboxAt, workAt(row, hints.has(agentId))) : Infinity;
      if (due > scanAt) {
        fastPoll.delete(agentId);
        if (Number.isFinite(due)) releaseWakeAt = Math.min(releaseWakeAt ?? Infinity, due);
        if (!board) continue;
      }
      if (unchangedCommit) continue;
      if (due <= scanAt && owesFastPoll(row, scanAt)) fastPoll.add(agentId); else fastPoll.delete(agentId);
      if (due <= scanAt || boardAgents.get(agentId)) busy = true;
      if (!hinted && !urgent && nextPollAt.get(agentId) > scanAt) continue;
      await yieldToIO();
      if (runtime.draining) break;
      const record = row;
      const scheduled = { inboxAt, hasSubmission, board, named: hints.has(agentId), workDue: due <= scanAt };
      if (monitorInflight.has(agentId)) { if (hints.has(agentId)) deferred.push(agentId); continue; }
      urgentPoll.delete(agentId);
      const beforeWork = immediateWork(record);
      let becameFast = false, stillWorking = true, maySleep = false;
      let headlessRunning = hasActiveHeadlessDispatch(record);
      const startedAt = Date.now();
      const work = callPoll(record.agentId, scheduled)
        // The record this poll was scheduled from is already stale: the poll is what
        // found the report. Deciding again on what the poll just wrote is what keeps a
        // final from waiting out the five-second sweep — a brand new report or question
        // has no nextAttemptAt yet, so the name becomes fast here and is polled again on
        // the next round (250ms floor) until delivery starts or the tree settles.
        .then(() => {
          const latest = scheduled.latest && scheduled.version === store.dataVersion?.() && scheduled.revision === store.agentChanges?.()
            ? scheduled.latest : store.get(record.agentId);
          stillWorking = needsPoll(latest);
          maySleep = scheduled.workDue && stillWorking && canSleep(latest, [], treeSettled);
          headlessRunning = hasActiveHeadlessDispatch(latest);
          if (!stillWorking) { fastPoll.delete(record.agentId); return; }
          // Only something the poll itself just found is worth waking the loop for;
          // a poll that changed nothing must not start another round.
          const due = workAt(latest);
          if (due <= Date.now() && owesFastPoll(latest)) fastPoll.add(record.agentId); else fastPoll.delete(record.agentId);
          if (Number.isFinite(due) && due > Date.now()) releaseWakeAt = Math.min(releaseWakeAt ?? Infinity, due);
          if ([...immediateWork(latest)].some(key => !beforeWork.has(key))) { becameFast = true; urgentPoll.add(record.agentId); }
        })
        .then(() => maySleep && callTrySleep(record.agentId))
        .catch(() => { /* The next round retries from durable state. */ })
        .finally(() => {
          monitorInflight.delete(record.agentId);
          if (stillWorking && scheduled.workDue) {
            nextPollAt.set(record.agentId, headlessRunning ? startedAt + HEADLESS_POLL_MS : Date.now() + 1000);
          }
          else if (!stillWorking) {
            nextPollAt.delete(record.agentId);
            urgentPoll.delete(record.agentId);
            store.bodies?.delete(record.agentId);
          }
          // A poll that found nothing new is not news: waking the loop for it is what
          // turns "one round per second" into a self-feeding burst.
          if (becameFast) onPollComplete();
        });
      monitorInflight.set(record.agentId, work);
    }
    return busy;
  }

  async function entryDrainPolls() {
    runtime.draining = true;
    await Promise.allSettled([...monitorInflight.values(), ...inflight.values()]);
    // A release that is still in the air is not a poll, but shutting down with it
    // running would close the roster under it: wait it out here instead.
    await Promise.allSettled([...releaseInflight.values(), ...settlementInflight.values()]);
    // A baseline write survives the poll that started it; a shutdown that only waited
    // for polls could close the database with half a snapshot still being written.
    while (baselineWrites.size) await Promise.allSettled([...baselineWrites.values()]);
  }

  async function entryGc({ onceRetentionMs = config.onceTerminalRetentionMs, idleRetentionMs = config.agentIdleRetentionMs, nowMs = Date.now() } = {}) {
    if (config.agentAutoCleanup === false) return { enabled: false, removed: [] };
    const removedTrees = [];
    const retained = record => {
      const since = record.stamp ?? record.task?.finishedAt ?? record.updatedAt ?? record.createdAt;
      const threshold = record.lifetime === 'once' ? onceRetentionMs ?? 86400000 : idleRetentionMs ?? 43200000;
      return !(nowMs - Date.parse(since ?? '') >= threshold);
    };
    for (const candidate of store.listGcWorktreeCandidates()) {
      if (retained(candidate)) continue;
      try {
        await store.locked(candidate.agentId, async () => {
          const fresh = store.get(candidate.agentId);
          if (!fresh || readOnlyTarget(fresh) || !fresh.worktreePath || !['idle', 'completed'].includes(fresh.state)
              || retained(fresh) || fresh.cleanupRosterTicket || fresh.worktreeMerge || fresh.unmergedWorktree) return;
          const baseline = JSON.stringify(fresh);
          const unchanged = () => {
            if (JSON.stringify(store.get(fresh.agentId)) !== baseline || store.childrenOf(fresh.agentId).length
                || store.waitHeld(fresh.agentId, fresh.task?.taskId) || owesWork(fresh)) return false;
            const hold = store.autoCleanupHold(fresh.agentId);
            return !hold.pending && !hold.blocked;
          };
          if (!unchanged()) return;
          await removeOwnedWorktree(fresh, { recheck: unchanged });
          if (!unchanged() || store.remove(fresh, { deliveredReceipt: true, recheck: unchanged }) === false) return;
          removedTrees.push({ agentId: fresh.agentId, ownerId: fresh.ownerId, name: fresh.name, target: targetOf(fresh),
            ...(fresh.teamFolder ? { teamFolder: fresh.teamFolder, teamDir: fresh.teamDir } : {}) });
        }, { waitMs: 0 });
      } catch { /* retain the record and retry after the next scan */ }
    }
    const removed = [...removedTrees, ...store.gcStaleAgents({ onceRetentionMs, idleRetentionMs, nowMs })];
    for (const entry of removed) {
      await removeScopedDirectory(agentDirectory(entry)).catch(() => {});
      await removeMemberFolder(entry);
    }
    return { enabled: true, removed };
  }

  async function entryEnsureIdleMonitor() {
    const records = typeof store.listWorkerCandidates === 'function' ? store.listWorkerCandidates() : store.list();
    const inbox = pendingInbox();
    const pending = records.some(record => !readOnlyTarget(record)
      && (record.sleep || needsPoll(record, inbox.has(record.agentId))));
    if (!pending) { monitorUnavailableSince = undefined; return false; }
    let ready = false;
    try { ready = await startSharedMonitor(config, store); } catch { ready = false; }
    if (ready) { monitorUnavailableSince = undefined; return true; }
    monitorUnavailableSince ??= Date.now();
    if (Date.now() - monitorUnavailableSince >= monitorFailureGraceMs) {
      // Degraded mode: sweep in this process instead of spawning one per name.
      monitorUnavailableSince = Date.now();
      try { await callMonitorScan(); } catch { /* The next call retries. */ }
      return true;
    }
    return false;
  }

  /** Names that owe time-critical work; the listener polls these between sweeps. */
    function entryFastPollNames() { return [...fastPoll]; }

  /** Due time of the next release re-check the last sweep found, if any. */
    function entryReleaseWakeAt() { return releaseWakeAt; }

  async function entryWake(agentId, taskId) {
    const record = store.get(agentId);
    if (!record || readOnlyTarget(record) || record.sleep?.taskId !== taskId || record.sleep.sessionId !== record.sessionId) return false;
    await ensureWorker(record, { wake: true });
    return true;
  }

  async function entryTrySleep(agentId) {
    return store.locked(agentId, async () => {
      const record = store.get(agentId);
      if (!record || readOnlyTarget(record) || !canSleep(record, store.supplements(agentId), treeSettled)) return false;
      if (!await startSharedMonitor(config, store)) return false;
      // A callback can arrive while the listener is being checked. The sleep write
      // and the inbox check must share one SQLite statement.
      return store.sleep(record, idleSignal({ ...record.observation, taskId: record.task.taskId }));
    });
  }

  function entryClose() {
    runtime.waitsClosed = true;
    wakeWaiters();
    for (const controller of releaseSignals.values()) controller.abort();
    releaseSignals.clear();
    store.close();
  }

  return {
    invalidateRelease, supersededRead, announceWork, wakeParentReaders, owesWork, observeOwn, observe, ensureWorker,
    afterTerminal, retainMissingTreeFailure, ensureMonitor, entryTransportRecovered, entryPoll,
    entryResume, entryMonitorScan, entryDrainPolls, entryGc, entryEnsureIdleMonitor, entryFastPollNames,
    entryReleaseWakeAt, entryWake, entryTrySleep, entryClose,
  };
}
