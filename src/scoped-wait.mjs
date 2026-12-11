import path from 'node:path';
import { watch } from 'node:fs';
import {
  assertMemberPath, waitItem, activeChildCount, terminalRound as taskTerminalRound, failedOrCancelledRound, terminalNotice, compactText, isPullOwner, isHeadlessCli, targetOf, ACTIVE,
  bareReportId, assertName, storedBodyText, effectiveTrustedCaller, sameReportId,
  answerProjection, ownedTree, managedReader, readsMemberNotices, awaitingNoticeReceipt, blocksParentFinal,
} from './scoped-projections.mjs';
import { createHmac, createHash, randomUUID } from 'node:crypto';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import {
  reportBodyReference, finalReportReady, REPORT_BODY_PAGE_CHARS, reportBodyPage,
  INLINE_REPORT_CHARACTERS, publishReport, reportCharacters,
} from './report-delivery.mjs';
import { taskFailureError } from './control-errors.mjs';
import { isWakeConversationId } from './tool-contract.mjs';
import { activeManagedRequestId, submissionRef, captureNativeQuestionHistory, taskKeyWaitRound } from './roster-store.mjs';

const MAX_TIMER_MS = 2 ** 31 - 1;

function terminalRound(record) {
  return record?.state === 'cleanup_failed' ? 'failed' : taskTerminalRound(record);
}

function failureFields(record, cause) {
  const task = record?.task;
  const cleanup = record?.state === 'cleanup_failed';
  const failure = cause ?? (cleanup ? { ...record.error,
    code: record.error?.code ?? 'cleanup-failed', action: 'Check the remaining processes and retry cleanup.' }
    : task?.failure ?? task?.error ?? record?.error ?? task?.cancelError
      ?? task?.dispatches?.findLast(dispatch => dispatch.state === 'failed')?.failure
      ?? task?.dispatches?.findLast(dispatch => dispatch.state === 'failed')?.error);
  const error = taskFailureError(failure, record?.lifetime);
  return { error, reason: error };
}

function storedTaskFailure(mapping, supplement, record) {
  if (mapping?.failure) return mapping.failure;
  const code = mapping?.failureReason ?? (supplement?.status === 'blocked' ? supplement.reason ?? 'dispatch-failed' : undefined);
  if (!code) return;
  return record?.error?.code === code ? record.error : { code, message: 'The dispatched input failed.' };
}

function armDeadline(notify, deadline) {
  if (Number.isFinite(deadline)) return setTimeout(notify, Math.min(MAX_TIMER_MS, Math.max(0, deadline - Date.now())));
}

const chainIdentity = (owner, root, byKey, selection) =>
  [owner.ownerId, owner.callerAgentId ?? null, root, byKey, selection];
const signCursor = (store, owner, encoded) => createHmac('sha256', store.waitCursorKey() ?? owner.createdAt ?? owner.ownerId)
  .update(encoded).digest('base64url');
const CHAIN_CURSOR_LIMIT = 20000;
const CHAIN_CURSOR_BODY_LIMIT = 1024 * 1024;

function encodeChainCursor(store, owner, identity, bindings, positions, compress = false) {
  const payload = Buffer.from(JSON.stringify({ v: 1, identity, bindings, positions }));
  const encodedLimit = CHAIN_CURSOR_LIMIT - 44; // Dot and SHA-256 in base64url.
  let encoded = payload.toString('base64url');
  // Small cursors retain their original format. Compress larger signed payloads
  // without discarding the original bindings needed to resume the same rounds.
  if (encoded.length > encodedLimit && compress && payload.length <= CHAIN_CURSOR_BODY_LIMIT) {
    encoded = '_' + deflateRawSync(payload).toString('base64url');
  }
  if (encoded.length > encodedLimit) throw Object.assign(new Error('Wait cursor exceeds its size limit.'), { code: 'wait-cursor-limit' });
  return encoded + '.' + signCursor(store, owner, encoded);
}

function decodeChainCursor(store, owner, after) {
  if (typeof after !== 'string' || after.length > CHAIN_CURSOR_LIMIT) throw new Error('Invalid wait cursor length.');
  const [encoded, mac, extraPart] = after.split('.');
  if (extraPart !== undefined || signCursor(store, owner, encoded) !== mac) throw new Error('Invalid wait cursor signature.');
  const compressed = encoded.startsWith('_');
  const data = Buffer.from(compressed ? encoded.slice(1) : encoded, 'base64url');
  const payload = compressed ? inflateRawSync(data, { maxOutputLength: CHAIN_CURSOR_BODY_LIMIT }) : data;
  return JSON.parse(payload.toString('utf8'));
}

const keyBinding = (key, mapping) => ({ id: mapping.agentId, task: mapping.taskId, key,
  owner: mapping.ownerId, request: mapping.requestId });
const hasInputBoundary = (position, baseline) =>
  Boolean(position.input || baseline?.wake || baseline?.count || baseline?.reportCount || baseline?.nativeCount);
const archivedPushDuringWait = (mapping, startedAt) =>
  mapping.baseline?.pushedFinal === true && Date.parse(mapping.receipt?.deliveredAt ?? '') >= startedAt;
const waitRoundKey = (agentId, taskId) => JSON.stringify([agentId, taskId]);

export function retainedWaitMember(store, mapping, record) {
  return record ?? mapping.baseline?.reportArchive?.member ?? mapping.baseline?.mergedOnce?.stub
    ?? store.agentStub(mapping.agentId);
}

function reclaimedOnce(store, mapping, submissionId) {
  const member = mapping?.baseline?.reportArchive?.member;
  return Boolean(submissionId && mapping?.receipt?.finalSubmissionId === submissionId && !mapping.baseline?.mergedOnce
    && member?.lifetime === 'once' && member.ownerId === mapping.ownerId && member.agentId === mapping.agentId
    && !store.get(mapping.agentId));
}

export function recheckRawWaitReclamation(store, events) {
  const readOnly = { readOnly: true };
  const originals = [];
  for (const event of events ?? []) {
    if (!['final', 'delivered'].includes(event.type) || event.delivery !== 'delivered' || !event.submissionId) continue;
    const mapping = store.resolveTaskKeyAnyOwner(event.taskKey, readOnly);
    const taskId = mapping?.taskId ?? taskKeyWaitRound(mapping, true);
    if (taskId) originals.push({ event, mapping, taskId, submissionId: event.submissionId });
  }
  return () => {
    for (const { event, mapping, taskId, submissionId } of originals) {
      const current = store.resolveTaskKey(mapping.ownerId, mapping.taskKey, readOnly);
      if (current?.agentId === mapping.agentId && current.taskId === taskId && current.requestId === mapping.requestId
          && reclaimedOnce(store, current, submissionId)) event.reclaimed = true;
      else delete event.reclaimed;
    }
  };
}

export function readsWaitReceipt(store, owner, mapping, member, canClaim, {
  pullAck = mapping.baseline?.finalPullAck, allowLegacyOwnerReceipt = false,
} = {}) {
  if (mapping.ownerId !== owner.ownerId) return false;
  const callerAgentId = owner.callerAgentId ?? null;
  const knownReader = pullAck?.ownerId === owner.ownerId && Object.hasOwn(pullAck, 'callerAgentId');
  if (pullAck && (pullAck.ownerId !== owner.ownerId || (knownReader && pullAck.callerAgentId !== callerAgentId))) return false;
  if (!member) {
    if (callerAgentId) return store.readsManagedWaitReceipt(mapping, owner);
    // Pre-upgrade owner receipts can be read by their explicit key after GC.
    return knownReader || mapping.baseline?.pushedFinal === true
      || (allowLegacyOwnerReceipt && !pullAck && Boolean(mapping.receipt?.finalSubmissionId));
  }
  if (member.ownerId !== owner.ownerId || member.agentId !== mapping.agentId || (canClaim && !canClaim(member))) return false;
  const originalRound = { ...member, task: { taskId: mapping.taskId } };
  return readsMemberNotices(store, owner, originalRound, mapping.taskId)
    && (!knownReader || !callerAgentId
      || (pullAck.callerTaskId === owner.callerTaskId && Boolean(owner.callerRequestId)
        && pullAck.callerRequestId === owner.callerRequestId
        && owner.callerRequestId === activeManagedRequestId(managedReader(store, originalRound, mapping.taskId)?.task)));
}

export function inputWakeCursor(store, owner, root, taskKeys) {
  const selection = [...new Set(taskKeys)].sort();
  const mappings = selection.map(key => store.resolveTaskKeyAnyOwner(key, { readOnly: true }));
  if (mappings.some(mapping => !mapping) || !mappings.some(mapping => mapping.baseline?.wake)) return undefined;
  const bindings = mappings.map((mapping, index) => keyBinding(selection[index], mapping));
  const positions = {};
  for (const [index, mapping] of mappings.entries()) {
    if (mapping.baseline?.wake) positions[index] = { input: true };
  }
  return encodeChainCursor(store, owner, chainIdentity(owner, root, true, selection), bindings, positions);
}

// The legacy Antigravity key wait can finish a persistent headless round from
// its lone explicit final before the monitor has refreshed the task state.
// The batch writer checks this again after taking the SQLite write lock.
export function legacyAntigravityFinalReady(store, record, submission, submissions) {
  const task = record.task;
  const state = terminalRound(record);
  if (record.closed || record.lifetime !== 'persistent' || !record.created || !isHeadlessCli(targetOf(record))
      || ['creating', 'cleaning', 'cleanup_failed', 'supplement_blocked'].includes(record.state)
      || record.worktreeMerge || task?.cancelRequested || task?.preemption || (state && state !== 'completed')
      || submission?.kind !== 'report' || !submission.final || submission.delivery?.state === 'blocked'
      || submission.ownerId !== record.ownerId || submission.taskId !== task?.taskId) return false;
  return submissions.every(row => !row.final || row.id === submission.id)
    && (task.reports ?? []).every(report =>
      (!report.failure && (sameReportId(report.id, submission.id) || report.sharedSubmission === submission.id))
      || (!report.final && terminalNotice(report.delivery)))
    && store.submissionWork(record.agentId).every(row => row.id === submission.id)
    && !store.childrenOf(record.agentId).some(blocksParentFinal);
}

export function hasRunningDescendants(store, record) {
  const currentObservation = member => {
    const view = member.observation;
    if (view && !view.stale && (!view.taskId || view.taskId === member.task?.taskId)
        && (!view.sessionId || view.sessionId === member.sessionId)) return view;
  };
  const nativeDescendantsRunning = (member, view) => ownedTree(member, view ?? {}).nodes.some(({ node, depth }) =>
    depth > 0 && node.status === 'running' && !node.archived && (!node.backendKey || node.backendKey === member.agentId));
  // Each managed child supplies its current state and its own native nodes.
  // Copies of those nodes in an ancestor's combined view may outlive that turn.
  return store.descendantsOf([record.agentId]).some(child => {
    if (child.closed) return false;
    const view = currentObservation(child);
    return (ACTIVE.has(child.state) && !terminalRound(child)) || view?.running === true || nativeDescendantsRunning(child, view);
  }) || nativeDescendantsRunning(record, currentObservation(record));
}

export function createScopedWait({
  store, queryContext, resolveTeamRootOwnerId, permittedRecords, managedPath, canAccessMember,
  acknowledgePulledDeliveries, runtime, context, rootOwnerIdForRecord, permissionDenied, config,
}) {
  const waitListeners = new Set();
  const emptyMcpWaits = new Map();

  let waitWatcher, waitTimer, waitVersion, waitChanges;

  const wakeWaiters = () => { for (const wake of [...waitListeners]) wake(); };
  const cliPullOwner = (owner, pullOwnerId) => typeof pullOwnerId === 'string' && owner.ownerId === pullOwnerId
    && !owner.callerAgentId && (owner.source == null || ['claude-desktop', 'codex-desktop', 'antigravity'].includes(owner.source));
  const ownsRound = (record, ownerId, taskId) =>
    Boolean(record && !record.closed && record.ownerId === ownerId && record.task?.taskId === taskId);
  const unblockedHeadlessFinal = record => isHeadlessCli(targetOf(record))
    && !store.childrenOf(record.agentId).some(blocksParentFinal);
  const cliHeadlessFinal = record => terminalRound(record) === 'completed'
    && record.observation?.running !== true && unblockedHeadlessFinal(record);
  const readsMember = (owner, record, taskId) => record.ownerId !== owner.ownerId
    || readsMemberNotices(store, owner, record, taskId);
  const ownsDelivery = (owner, record, taskId, legacy = false) => ownsRound(record, owner.ownerId, taskId)
    && readsMemberNotices(store, owner, record, taskId, legacy && !owner.callerAgentId);
  const ownsFailure = (owner, record, taskId) => Boolean(taskId && record?.task?.taskId === taskId
    && record.ownerId === owner.ownerId && readsMember(owner, record, taskId));
  const ownsTerminalFailure = (owner, record, taskId) => ownsFailure(owner, record, taskId)
    && (!record.closed || record.state === 'cleanup_failed') && terminalRound(record) === 'failed';
  const archivedMember = mapping => mapping?.baseline?.reportArchive?.member
    ?? mapping?.baseline?.mergedOnce?.stub ?? (mapping && store.agentStub(mapping.agentId));
  const waitOwner = (owner, extra) => {
    if (!owner.callerAgentId) return owner;
    const caller = effectiveTrustedCaller(extra);
    return { ...owner, callerTaskId: caller?.callerTaskId, callerRequestId: caller?.callerRequestId };
  };
  const HOLD_MS = 20_000;
  const HOLD_RENEW_MS = 5_000;
  /**
   * A session's own wait claims the notices of the rounds it reads. While it listens it
   * holds those rounds, so the monitor leaves their new notices for this wait instead of
   * also pushing them into the session. Holds renew while the wait runs and lapse on
   * their own if the waiting process dies. Holding is best-effort: without a hold the
   * notice is pushed exactly as before.
   */
  function waitHolds(owner, claims) {
    if (!claims || owner.callerAgentId || isPullOwner(owner)) return { set() {}, release() {} };
    const holder = randomUUID();
    const registered = new Map();
    let held, selection, renewal;
    return {
      set(rounds) {
        const keys = rounds.map(round => JSON.stringify([round.agentId, round.taskId]));
        const key = JSON.stringify([...keys].sort());
        if (key === selection || (!held && !rounds.length)) return;
        const next = rounds.map((round, index) => ({
          ...round, since: registered.get(keys[index]),
        }));
        try {
          held = store.holdWaitRounds(holder, next, HOLD_MS);
        } catch { return; }
        selection = key;
        for (const round of held) registered.set(JSON.stringify([round.agentId, round.taskId]), round.since);
        renewal ??= setInterval(() => {
          try { store.holdWaitRounds(holder, held, HOLD_MS); } catch { /* the next renewal retries */ }
        }, HOLD_RENEW_MS);
        renewal.unref?.();
      },
      release() {
        clearInterval(renewal);
        if (held !== undefined) try { store.releaseWaitHolds(holder); } catch { /* the hold lapses on its own */ }
      },
    };
  }
  const hasPendingFinal = (owner, record, submissions, selecting = false) => (selecting
    ? ownsRound(record, owner.ownerId, record.task.taskId) : ownsDelivery(owner, record, record.task.taskId))
    && !store.hasFinalDeliveryReceipt(record.agentId, owner.ownerId, record.task.taskId)
    && (submissions.some(row => row.ownerId === owner.ownerId && row.final && row.delivery?.state !== 'blocked'
      && row.delivery?.pullAck?.ownerId !== owner.ownerId)
      || record.task.reports?.some(report => report.final && !report.failure && report.delivery?.state !== 'blocked'
        && report.delivery?.pullAck?.ownerId !== owner.ownerId));
  const managedWaitBinding = (owner, extra) => {
    const caller = effectiveTrustedCaller(extra);
    if (!owner.callerAgentId || !caller?.callerTaskId || !caller.callerRequestId) return undefined;
    return { ownerId: owner.ownerId, agentId: owner.callerAgentId,
      taskId: caller.callerTaskId, requestId: caller.callerRequestId };
  };
  function prepareFinal(event, message, binding, configFile = config?.configFile) {
    if (typeof message !== 'string') return;
    event.submissionRef = submissionRef(event.submissionId);
    delete event.truncated;
    if (reportCharacters(message) <= INLINE_REPORT_CHARACTERS) {
      event.message = message;
    } else {
      delete event.message;
      event.reportFile = publishReport(configFile, { ownerId: binding.owner, agentId: binding.id, taskId: binding.task,
        submissionId: event.submissionId, message });
    }
  }
  const unavailable = () => Object.assign(new Error('The original member or task is unavailable in this scope.'), {
    code: 'task-receipt-unavailable',
  });
  function prepareBoundFinal(event, message, binding, owner, {
    canSee, canClaim, rootOwner, input, allowLegacyOwnerReceipt,
  }, configFile) {
    const mapping = store.resolveTaskKey(binding.owner, binding.key, { readOnly: true });
    if (!mapping || mapping.agentId !== binding.id || mapping.requestId !== binding.request
        || taskKeyWaitRound(mapping, input) !== binding.task) throw unavailable();
    const member = retainedWaitMember(store, mapping, store.get(binding.id));
    if (mapping.receipt?.finalSubmissionId === event.submissionId) {
      if (!readsWaitReceipt(store, owner, mapping, member, canClaim, { allowLegacyOwnerReceipt })) throw unavailable();
    } else {
      const visible = member ?? store.archivedReportMembers(rootOwner).find(record => record.agentId === binding.id);
      if (event.type === 'delivered'
          || (!canSee(visible) && (visible || owner.callerAgentId || mapping.ownerId !== owner.ownerId))) throw unavailable();
    }
    prepareFinal(event, message, binding, configFile);
  }
  const withoutHiddenQuestions = (record, hidden) => hidden.size && record.observation?.questions
    ? { ...record, observation: { ...record.observation,
      questions: record.observation.questions.filter(question => !hidden.has(question.id)) } } : record;
  function pushVisibility(startedAt, suppressDeliveredQuestions = false) {
    const inFlight = new Set();
    return (id, row, mirror, kind) => {
      const notices = [row, mirror];
      if (notices.some(awaitingNoticeReceipt)) {
        inFlight.add(id);
        return true;
      }
      return notices.some(notice => {
        const attemptedAt = Date.parse(notice?.attemptedAt ?? '');
        if (notice?.state !== 'pull_ready' && !notice?.pullAck && attemptedAt > startedAt) return true;
        if (notice?.state !== 'delivered') return false;
        if (kind === 'ask' && suppressDeliveredQuestions) return true;
        const pushed = Boolean(notice.receipt) || (!notice.pullAck && Number.isFinite(attemptedAt));
        return pushed && (inFlight.has(id) || Date.parse(notice.deliveredAt ?? '') > startedAt);
      });
    };
  }
  function hiddenQuestionIds(owner, record, submissions, pushSuppressed, expired = store.expiredQuestionIds(record)) {
    const hidden = new Set(expired);
    const hideEnded = owner.callerAgentId && failedOrCancelledRound(record);
    if (hideEnded) {
      for (const question of record.observation?.questions ?? []) hidden.add(question.id);
    }
    const mirrors = new Map(Object.entries(record.task?.questionNotices ?? {}).filter(([ref]) => ref.startsWith('submission:')));
    for (const row of submissions) {
      if (row.kind !== 'ask') continue;
      const ref = submissionRef(row.id);
      if (hideEnded || pushSuppressed?.(row.id, row.delivery, mirrors.get(ref), 'ask')) hidden.add(ref);
      mirrors.delete(ref);
    }
    for (const [ref, notice] of mirrors) if (hideEnded || pushSuppressed?.(bareReportId(ref), undefined, notice, 'ask')) hidden.add(ref);
    return hidden;
  }

  function acknowledgeBatch(owner, deliveries, batch, pullOwnerId, rounds, options) {
    if (cliPullOwner(owner, pullOwnerId)) {
      return acknowledgePulledDeliveries(owner, deliveries, batch, pullOwnerId, rounds, options);
    }
    if (pullOwnerId === undefined && (isPullOwner(owner) || options?.prepare || options?.failures?.length)) {
      return acknowledgePulledDeliveries(owner, deliveries, batch, undefined, rounds, options);
    }
    if (pullOwnerId === undefined && options?.retainedReceipts?.length) {
      return acknowledgePulledDeliveries(owner, [], batch, undefined, [], options);
    }
  }

  function subscribeWait(wake) {
    waitListeners.add(wake);
    if (waitListeners.size === 1) {
      waitVersion = store.dataVersion();
      waitChanges = store.changed();
      if (store.location !== ':memory:') {
        try {
          const base = path.basename(store.location);
          waitWatcher = watch(path.dirname(store.location), { persistent: false }, (_, filename) => {
            if (!filename || String(filename).startsWith(base)) wakeWaiters();
          });
          waitWatcher.on('error', () => {});
        } catch {}
      }
      waitTimer = setInterval(() => {
        try {
          const version = store.dataVersion(), changes = store.changed();
          if (version !== waitVersion || changes !== waitChanges) {
            waitVersion = version; waitChanges = changes; wakeWaiters();
          }
        } catch { wakeWaiters(); }
      }, 250);
      waitTimer.unref?.();
    }
    return () => { waitListeners.delete(wake); if (!waitListeners.size) { waitWatcher?.close(); waitWatcher = undefined; clearInterval(waitTimer); waitTimer = undefined; } };
  }

  async function waitChain({ names, taskKeys, after, timeoutSeconds, barrier, raw, allowExtendedTimeout, currentContract, includeReports }, extra, pullOwnerId) {
    const startedAt = Date.now();
    const compact = currentContract && !raw;
    let implicit = currentContract && names === undefined && taskKeys === undefined;
    const invalidCursor = () => Object.assign(new Error('The wait cursor does not match this owner and task selection.'), {
      code: 'invalid-cursor',
    });
    let byKey = implicit || taskKeys !== undefined;
    const owner = waitOwner(await queryContext(extra), extra);
    const canSee = record => (!owner.callerAgentId && record?.ownerId === owner.ownerId) || canAccessMember(owner, extra, record);
    const managedBinding = managedWaitBinding(owner, extra);
    const answerBinding = currentContract && managedBinding;
    const canClaim = owner.callerAgentId ? canSee : undefined;
    const rootOwner = resolveTeamRootOwnerId(owner, extra);
    const continuationScope = JSON.stringify([owner.ownerId, rootOwner, owner.callerAgentId,
      owner.callerTaskId, answerBinding?.requestId]);
    let parsed;
    if (after?.startsWith('wait-')) {
      if (!implicit || !allowExtendedTimeout) throw invalidCursor();
      const resumed = store.waitContinuation(after, continuationScope);
      if (!resumed || resumed.barrier !== barrier) throw invalidCursor();
      ({ implicit, parsed } = resumed);
      byKey = parsed.identity[3];
    }
    const pushSuppressed = currentContract ? pushVisibility(startedAt, implicit && !raw && timeoutSeconds !== 0) : undefined;
    const mcpWait = currentContract && extra?.mcpWait && timeoutSeconds > 0 && isWakeConversationId(owner.ownerId);
    const caller = mcpWait && JSON.stringify([owner.ownerId, owner.callerAgentId]);
    const lastEmpty = mcpWait && emptyMcpWaits.get(caller);
    const implicitKeys = () => permittedRecords(owner, extra).flatMap(record => {
      const task = record.task;
      if ((record.closed && record.state !== 'cleanup_failed') || !task?.taskId || !canSee(record)) return [];
      const state = terminalRound(record);
      if (!state && ACTIVE.has(record.state)) return store.taskChainKey(record.agentId, task.taskId) ?? [];
      if (state === 'failed' && ownsFailure(owner, record, task.taskId) && !store.waitFailureClaimed(record)) {
        return store.taskChainKey(record.agentId, task.taskId) ?? [];
      }
      const submissions = store.submissionsInOrder(record.agentId, task.taskId);
      const pendingFinal = hasPendingFinal(owner, record, submissions, true);
      const { answered } = answerProjection(task);
      const pendingAsk = !state && !task.cancelRequested && !task.preemption
        && submissions.some(row => row.kind === 'ask' && row.ownerId === record.ownerId && !terminalNotice(row.delivery)
          && !answered.has(submissionRef(row.id))) && ownsDelivery(owner, record, task.taskId);
      return pendingFinal || pendingAsk ? store.taskChainKey(record.agentId, task.taskId) ?? [] : [];
    });
    let supplied = parsed?.identity[4] ?? (implicit ? [] : byKey ? taskKeys : names);
    if (implicit && after !== undefined && !parsed) {
      try {
        parsed = decodeChainCursor(store, owner, after);
        supplied = parsed.identity[4];
      } catch { throw invalidCursor(); }
    }
    if (!Array.isArray(supplied) || (!implicit && (!supplied.length || supplied.length > 100))
        || supplied.some(value => typeof value !== 'string' || !value.trim())
        || new Set(supplied).size !== supplied.length) {
      throw Object.assign(new Error('Choose up to 100 unique member names or task keys.'), { code: 'invalid-arguments' });
    }
    const selection = [...supplied].sort();
    if (!byKey) selection.forEach(assertMemberPath);
    const cliPull = cliPullOwner(owner, pullOwnerId);
    const resolveKey = key => store.resolveTaskKeyAnyOwner(key, { readOnly: true });
    const identity = chainIdentity(owner, rootOwner, byKey, selection);
    let bindings;
    let positions = {};
    const unreadableRounds = new Set();
    if (after !== undefined) {
      try {
        parsed ??= decodeChainCursor(store, owner, after);
      } catch { throw invalidCursor(); }
      if (parsed?.v !== 1 || JSON.stringify(parsed.identity) !== JSON.stringify(identity)
          || !Array.isArray(parsed.bindings) || parsed.bindings.length !== selection.length
          || !parsed.positions || typeof parsed.positions !== 'object') throw invalidCursor();
      ({ bindings, positions } = parsed);
    }
    const cursor = value => encodeChainCursor(store, owner, identity, bindings, value, currentContract);
    // The same rule acknowledgeBatch uses to decide that this wait claims what it returns.
    const holds = waitHolds(owner, currentContract && (cliPull || pullOwnerId === undefined));
    const initialBinding = value => {
      if (byKey) {
        const mapping = resolveKey(value);
        if (!mapping) throw unavailable();
        return keyBinding(value, mapping);
      }
      const roster = permittedRecords(owner, extra);
      let candidates = roster.filter(record => managedPath(record) === value);
      if (!value.includes('/')) candidates = roster.filter(record => record.name === value);
      if (candidates.length > 1) {
        const paths = candidates.map(managedPath);
        throw Object.assign(new Error(`Use the full member path: ${paths.join(', ')}.`), { code: 'node-ambiguous', paths });
      }
      const record = candidates[0];
      if (!record?.task?.taskId) throw unavailable();
      return { id: record.agentId, task: record.task.taskId,
        key: store.taskChainKey(record.agentId, record.task.taskId), owner: record.ownerId };
    };
    // Worker activity limits settle the task. Only the caller sets a wait deadline.
    const deadline = timeoutSeconds === undefined ? Infinity : startedAt + timeoutSeconds * 1000;
    const signal = extra?.signal;
    let timer, wake;
    let pending = new Promise(resolve => { wake = resolve; });
    const notify = () => { const resolve = wake; pending = new Promise(next => { wake = next; }); resolve(); };
    const unsubscribe = subscribeWait(notify);
    signal?.addEventListener('abort', notify, { once: true });
    try {
      bindings ??= selection.map(initialBinding);
      const selectedKeys = new Set(selection);
      if (new Set(bindings.map(binding => binding.id + '/' + binding.task)).size !== bindings.length && !byKey) {
        throw Object.assign(new Error('Selection contains the same member twice.'), { code: 'invalid-arguments' });
      }
      while (true) {
        if (signal?.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');
        if (runtime.waitsClosed) throw Object.assign(new Error('The service closed while waiting.'), { code: 'transport-lost' });
        if (managedBinding && !store.managedWaitRecord(managedBinding)) throw unavailable();
        if (implicit) {
          for (const key of implicitKeys().sort()) {
            if (selectedKeys.has(key)) continue;
            const mapping = resolveKey(key);
            if (!mapping) continue;
            bindings.push(keyBinding(key, mapping));
            selection.push(key);
            selectedKeys.add(key);
          }
          // Identity uses a canonical selection. Bindings retain their order for positions.
          selection.sort();
        }
        const items = [], events = [], deliveries = [], rounds = [], heldRounds = [], inFlight = [];
        let blockers = false, settled = 0;
        const emitted = new Set();
        const candidates = [];
        for (let index = 0; index < bindings.length; index++) {
          const binding = bindings[index];
          const mapping = binding.key ? resolveKey(binding.key) : null;
          const position = positions[index] ?? {};
          const input = position.input === true;
          const mappedTask = taskKeyWaitRound(mapping, input);
          const boundary = input ? mapping?.baseline?.wake : undefined;
          if (input && !mappedTask) throw unavailable();
          const live = store.get(binding.id);
          const current = live ?? archivedMember(mapping) ?? (mapping ? undefined : store.agentStub(binding.id));
          if (binding.key && (!mapping || mapping.ownerId !== binding.owner || mapping.agentId !== binding.id
              || (binding.request && mapping.requestId !== binding.request) || (binding.task && mappedTask !== binding.task))) {
            if (implicit) { settled++; continue; }
            throw unavailable();
          }
          if (unreadableRounds.has(waitRoundKey(binding.id, mappedTask ?? binding.task))) { settled++; continue; }
          const receiptFailure = storedTaskFailure(mapping, undefined, current);
          const ownsRetainedReceipt = !current && mapping?.ownerId === owner.ownerId
            && (owner.callerAgentId ? byKey && !implicit && store.readsManagedWaitReceipt(mapping, owner)
              : mapping.receipt || receiptFailure);
          if (!canSee(current) && !ownsRetainedReceipt) {
            if (implicit) { settled++; continue; }
            throw unavailable();
          }
          if (implicit && current?.task?.taskId !== binding.task && (live || !receiptFailure)) { settled++; continue; }
          binding.task ??= mappedTask;
          binding.request ??= mapping?.requestId;
          const supplement = currentContract && store.supplement(mapping?.requestId);
          const storedFailure = receiptFailure ?? storedTaskFailure(mapping, supplement, current);
          const isCurrent = Boolean(current?.task && current.task.taskId === binding.task);
          const reader = !currentContract || !isCurrent || readsMember(owner, current, binding.task);
          const failureRound = ownsFailure(owner, current, binding.task);
          const deliveryMapping = { agentId: binding.id, taskId: binding.task, taskKey: binding.key,
            requestId: binding.request, input };
          const claimedFailure = id => ownsTerminalFailure(owner, live, binding.task)
            ? { failure: { ...deliveryMapping, eventId: id } } : {};
          if (!reader && !(failureRound && (storedFailure || terminalRound(current) === 'failed'))) {
            if (current.closed || terminalRound(current) || storedFailure) settled++;
            continue;
          }
          if (storedFailure && !(implicit && isCurrent && terminalRound(current) === 'failed')) {
            settled++;
            blockers = true;
            if (!positions[index]?.terminal) {
              const id = binding.key + ':failed';
              candidates.push({ index, terminal: true, ...claimedFailure(id), event: { id, taskKey: binding.key,
                name: mapping?.baseline?.failureName ?? current?.name, type: 'failed', ...failureFields(current, storedFailure) } });
            }
            continue;
          }
          const task = isCurrent ? current.task : binding.task ? store.historyTask(binding.id, binding.task) : null;
          if (!task) {
            if (mapping?.receipt) {
              settled++;
              if (positions[index]?.terminal || (currentContract && archivedPushDuringWait(mapping, startedAt))
                  || !readsWaitReceipt(store, owner, mapping, current, canClaim,
                    { allowLegacyOwnerReceipt: byKey && !implicit })) continue;
              const envelope = mapping.receipt;
              const stored = store.storedReportBody(mapping.ownerId, binding.key, envelope.finalSubmissionId, { readOnly: true });
              candidates.push({ index, terminal: true,
                retainedReceipt: !current && owner.callerAgentId ? mapping : undefined,
                ...(currentContract ? { finalText: stored?.body } : {}), event: {
                id: envelope.finalSubmissionId, name: current?.name, type: 'delivered', final: true, taskKey: binding.key,
                submissionId: envelope.finalSubmissionId, createdAt: envelope.deliveredAt,
                ...(currentContract ? { delivery: 'delivered', ...(reclaimedOnce(store, mapping, envelope.finalSubmissionId) ? { reclaimed: true } : {}),
                  ...(envelope.release ? { tree: envelope.release } : {}) } : {}),
                ...(!compact && typeof stored?.body === 'string' ? {
                  message: compactText(stored.body, 4000),
                  ...(stored.body.length > 4000 ? { truncated: true } : {}),
                  body: reportBodyReference({ taskKey: binding.key, submissionId: envelope.finalSubmissionId, body: stored.body }),
                } : {}),
              } });
              continue;
            }
            if (!binding.task && current) {
              if (mcpWait) inFlight.push({ record: current, queued: true, supplementId: mapping?.requestId });
              items.push({ name: current.name, state: 'queued', task: null });
              continue;
            }
            throw unavailable();
          }
          const record = isCurrent ? current : { ...current, task, state: task.state, observation: undefined, error: undefined };
          const pullRound = ownsDelivery(owner, current, binding.task, !currentContract);
          if (pullRound) {
            rounds.push(deliveryMapping);
            if (!hasInputBoundary(position, mapping?.baseline)) heldRounds.push(deliveryMapping);
          }
          const submissions = store.submissionsInOrder(binding.id, binding.task);
          const expired = store.expiredQuestionIds(record);
          const hidden = pushSuppressed || owner.callerAgentId
            ? hiddenQuestionIds(owner, record, submissions, pushSuppressed, expired) : expired;
          if (reader) {
            const snapshotHidden = position.questions?.length ? new Set([...hidden, ...position.questions]) : hidden;
            const item = waitItem(withoutHiddenQuestions(record, snapshotHidden), binding.key, undefined,
              { runningChildren: isCurrent ? activeChildCount(store, binding.id) : 0 });
            if (boundary) item.questions = [];
            items.push(item);
          }
          const dispatch = currentContract && task.dispatches?.find(item => item.requestId === mapping?.requestId);
          const dispatchFailure = dispatch?.state === 'failed' && dispatch.accepted !== true
            ? dispatch.failure ?? dispatch.error ?? { code: 'dispatch-failed' } : undefined;
          const state = terminalRound(record) ?? (dispatchFailure ? 'failed' : undefined);
          if (currentContract && state === 'failed' && isCurrent && !failureRound && current.ownerId === owner.ownerId) {
            settled++;
            continue;
          }
          if (mcpWait && !state) inFlight.push({ record,
            supplementId: supplement?.requestId ?? (dispatch?.kind === 'supplement' ? dispatch.requestId : undefined) });
          const { answered } = answerProjection(task);
          const dispatchRequestId = activeManagedRequestId(task);
          const unanswered = new Map();
          if (isCurrent && !state && !task.cancelRequested && !task.preemption) {
            for (const [order, submission] of submissions.entries()) {
              if (submission.kind !== 'ask' || submission.ownerId !== record.ownerId) continue;
              const questionId = submissionRef(submission.id);
              if (!expired.has(questionId) && !answered.has(questionId)) unanswered.set(questionId, {
                id: questionId, message: submission.message, createdAt: submission.created,
                submissionId: submission.id, deliveryState: submission.delivery?.state, order,
              });
            }
            for (const question of record.observation?.questions ?? []) {
              if (question.state !== 'pending' || !question.id || answered.has(question.id) || hidden.has(question.id)
                  || (question.requestId && question.requestId !== dispatchRequestId)) continue;
              if (!unanswered.has(question.id)) unanswered.set(question.id, question);
            }
          }
          const oldNative = boundary && new Set(captureNativeQuestionHistory(record).slice(0, boundary.nativeCount).map(question => question.id));
          for (const question of unanswered.values()) {
            if (hidden.has(question.id) || position.questions?.includes(question.id)
                || (boundary && (question.order < boundary.count || oldNative.has(question.id)))) continue;
            blockers = true;
            candidates.push({ index, order: boundary ? question.order : undefined, question: question.id, event: {
              id: question.id, questionId: question.id, question_id: question.id, taskKey: binding.key, name: record.name,
              type: 'question', message: compactText(question.message, 4000), createdAt: question.createdAt,
            }, ...(question.submissionId && question.deliveryState !== 'blocked' && pullRound ? { delivery: { mapping: deliveryMapping,
              submissionId: question.submissionId, kind: 'ask', eventId: question.id } } : {}) });
          }
          if (reader && !position.terminal && boundary && (!currentContract || raw)) {
            for (let order = Math.max(boundary?.count ?? 0, position.reportSubmissionIndex ?? 0); order < submissions.length; order++) {
              const report = submissions[order];
              if (report.kind !== 'report' || report.final || report.delivery?.silent) continue;
              const mirror = task.reports?.find(entry => sameReportId(entry.id, report.id) || entry.sharedSubmission === report.id);
              if (pushSuppressed?.(report.id, report.delivery, mirror?.delivery)) continue;
              blockers = true;
              candidates.push({ index, order, reportSubmissionIndex: order + 1, event: {
                id: report.id, taskKey: binding.key, name: record.name, type: 'report', final: false,
                message: compactText(report.message, 4000), createdAt: report.created, delivery: report.delivery?.state,
                body: reportBodyReference({ taskKey: binding.key, submissionId: report.id, body: report.message }),
              }, ...(pullRound && report.ownerId === owner.ownerId && report.delivery?.state !== 'blocked' ? { delivery: {
                mapping: deliveryMapping, submissionId: report.id, eventId: report.id, kind: 'report' } } : {}) });
            }
            const reports = (task.reports ?? []).filter(report => !report.failure && !report.id?.startsWith('submission:') && !report.sharedSubmission);
            for (let offset = Math.max(boundary?.reportCount ?? 0, position.nativeReportIndex ?? 0); offset < reports.length; offset++) {
              const report = reports[offset];
              if (report.final) continue;
              if (pushSuppressed?.(report.id, undefined, report.delivery)) continue;
              const id = report.id ?? binding.id + ':' + binding.task + ':report:' + offset;
              blockers = true;
              candidates.push({ index, nativeReportIndex: offset + 1, event: {
                id, taskKey: binding.key, name: record.name, type: 'report', final: false,
                message: compactText(report.message, 4000), createdAt: report.createdAt, delivery: report.delivery?.state,
              }, ...(report.id && pullRound && report.delivery?.state !== 'blocked' ? { delivery: { mapping: deliveryMapping, submissionId: report.id, eventId: id, kind: 'report', taskReport: true } } : {}) });
            }
          }
          const pendingInput = isCurrent && (task.preemption || store.taskChainPending(binding.id, binding.task)
            || (task.answers ?? []).some(answer => !answer.dispatched && !answer.undelivered));
          const final = [...submissions].reverse().find(row => row.kind === 'report' && row.final === true
            && (!currentContract || row.ownerId === record.ownerId));
          const projectedFinal = [...(task.reports ?? [])].reverse().find(report => report.final && !report.failure);
          const pullAck = final?.delivery?.pullAck ?? projectedFinal?.delivery?.pullAck;
          if (pullAck && mapping?.ownerId === owner.ownerId
              && !readsWaitReceipt(store, owner, { ...mapping, taskId: binding.task }, current, canClaim, { pullAck })) {
            settled++;
            continue;
          }
          if (implicit && (state === 'failed' ? store.waitFailureClaimed(record)
              : (state || final || projectedFinal) && !hasPendingFinal(owner, record, submissions))) {
            settled++;
            continue;
          }
          // Explicit FAC_report progress is stored silently, outside normal notice delivery.
          if (includeReports && pullRound && !position.terminal && !state && !final && !projectedFinal
              && !task.cancelRequested && !task.preemption) {
            for (let order = boundary?.count ?? mapping?.baseline?.count ?? 0; order < submissions.length; order++) {
              const row = submissions[order];
              if (row.kind !== 'report' || row.final || row.ownerId !== owner.ownerId || !row.delivery?.silent
                  || row.delivery.waitRead || row.delivery.state !== 'delivered' || row.state !== 'consumed') continue;
              blockers = true;
              candidates.push({ index, order, progress: true, event: {
                id: row.id, taskKey: binding.key, name: record.name, type: 'report', final: false,
                message: compactText(row.message, 500),
              } });
            }
          }
          const finalId = final?.id ?? bareReportId(projectedFinal?.id);
          const reportReady = !pushSuppressed?.(finalId, final?.delivery, projectedFinal?.delivery) && (finalReportReady(projectedFinal)
            || ['delivered', 'pull_ready'].includes(final?.delivery?.state)
            || ((final || projectedFinal) && cliHeadlessFinal(record)
              && (!currentContract || !hasRunningDescendants(store, record)) && (cliPull
                ? pullRound && (!final || final.ownerId === pullOwnerId)
                : currentContract ? pullRound : Boolean(final) && isPullOwner(owner))));
          if ((!pendingInput && !unanswered.size && (reportReady || state === 'completed' && !projectedFinal && !final))
              || state === 'failed' || state === 'cancelled') {
            settled++;
            blockers ||= state === 'failed' || state === 'cancelled';
            if (position.terminal) continue;
            const submissionId = finalId;
            const includeReport = submissionId && reportReady && state !== 'failed' && state !== 'cancelled';
            const type = includeReport ? 'final' : state ?? 'completed';
            const id = includeReport ? submissionId : binding.id + ':' + binding.task + ':' + type;
            const stored = includeReport && mapping && store.storedReportBody(mapping.ownerId, binding.key, submissionId, { readOnly: true });
            const reportText = stored?.body ?? final?.message ?? projectedFinal?.message;
            const reason = task.error ?? record.error ?? task.cancelError;
            const lastActivity = task.lastActivity ?? task.lastStep;
            candidates.push({ index, terminal: true, event: {
              id, type, taskKey: binding.key, name: record.name,
              ...(includeReport ? { submissionId, final: true, delivery: final?.delivery?.state ?? projectedFinal?.delivery?.state,
                ...(!compact ? { message: compactText(reportText, 4000) } : {}),
                ...(!compact && binding.key && typeof reportText === 'string' ? {
                  body: reportBodyReference({ taskKey: binding.key, submissionId, body: reportText }),
                } : {}) } : {}),
              ...(type === 'failed' ? failureFields(record, dispatchFailure) : !includeReport && (reason || lastActivity) ? { reason: {
                ...(typeof reason === 'string' ? { message: reason } : reason), ...(lastActivity ? { lastActivity } : {}),
              } } : {}),
            }, ...(includeReport && currentContract ? { finalText: reportText } : {}),
            ...(state === 'failed' ? claimedFailure(id) : {}),
            ...(includeReport && pullRound && (final?.delivery ?? projectedFinal?.delivery)?.state !== 'blocked'
              && (!final || final.ownerId === owner.ownerId) ? { delivery: { mapping: deliveryMapping,
              submissionId, eventId: id, kind: 'report', final: true, taskReport: !final } } : {}) });
          }
        }
        const allSettled = settled === bindings.length;
        const answerReady = answerBinding && store.parentAnswers(answerBinding).length > 0;
        const ready = answerReady || (barrier === 'all' ? blockers || allSettled : candidates.length > 0 || allSettled);
        const activeBinding = mcpWait && inFlight.length && JSON.stringify([
          owner.callerTaskId, answerBinding?.requestId,
          inFlight.map(({ record, supplementId, queued }) =>
            JSON.stringify([record.agentId, queued ? null : record.task?.taskId, supplementId])).sort(),
        ]);
        if (activeBinding && activeBinding === lastEmpty && !ready && !candidates.length) {
          const continuation = store.saveWaitContinuation(continuationScope, {
            implicit, barrier, parsed: { v: 1, identity, bindings, positions },
          });
          throw Object.assign(new Error('Run wakeCmd in the background to continue waiting.'), {
            code: 'wait-use-cli',
            wakeCmd: `fac-wait -c ${owner.ownerId} --barrier ${barrier} --after ${continuation}`,
          });
        }
        const timedOut = Date.now() >= deadline;
        if (ready || timedOut) {
          let size = 0;
          const returned = [], failures = [], retainedReceipts = [];
          const nextPositions = { ...positions };
          candidates.sort((a, b) => a.index - b.index || (a.order ?? Infinity) - (b.order ?? Infinity));
          for (const item of candidates) {
            const duplicate = emitted.has(item.event.id);
            const budgeted = !compact || !item.terminal;
            const length = duplicate || !budgeted ? 0 : JSON.stringify(item.event).length;
            if (size + length > 20000 && (compact || events.length)) {
              if (compact) continue;
              break;
            }
            const position = nextPositions[item.index] = { ...nextPositions[item.index] };
            if (item.question) position.questions = [...(position.questions ?? []), item.question];
            if (item.reportSubmissionIndex) position.reportSubmissionIndex = item.reportSubmissionIndex;
            if (item.nativeReportIndex) position.nativeReportIndex = item.nativeReportIndex;
            if (item.terminal) position.terminal = true;
            if (duplicate) continue;
            emitted.add(item.event.id);
            size += length;
            events.push(item.event);
            returned.push(item);
            if (item.delivery) deliveries.push(item.delivery);
            if (item.failure) failures.push(item.failure);
            if (item.retainedReceipt) retainedReceipts.push({ mapping: item.retainedReceipt, submissionId: item.event.submissionId });
          }
          // The CLI uses the extended timeout path and only exposes cursors in raw mode.
          const nextCursor = compact && allowExtendedTimeout ? undefined : cursor(nextPositions);
          const prepare = (skipped = new Set(), configFile) => {
            for (const item of returned) {
              if (skipped.has(item.event.id)) continue;
              const binding = bindings[item.index];
              if (item.progress) {
                const current = store.get(binding.id);
                if (!ownsDelivery(owner, current, binding.task) || !canSee(current) || terminalRound(current)
                    || !store.claimWaitReport(owner.ownerId, binding.id, binding.task, item.event.id)) {
                  skipped.add(item.event.id);
                }
                continue;
              }
              if (typeof item.finalText !== 'string') continue;
              if (!binding.key) {
                const current = store.get(binding.id);
                if (!canSee(current) || binding.owner !== owner.ownerId || !ownsDelivery(owner, current, binding.task)
                    || !current.task.requestId) throw unavailable();
                item.event.taskKey = store.saveTaskKey(owner.ownerId, binding.id, current.task.requestId, binding.task);
                prepareFinal(item.event, item.finalText, binding, configFile);
                continue;
              }
              prepareBoundFinal(item.event, item.finalText, binding, owner, {
                canSee, canClaim, rootOwner, input: positions[item.index]?.input === true,
                allowLegacyOwnerReceipt: item.event.type === 'delivered' && byKey && !implicit,
              }, configFile);
            }
          };
          const options = { startedAt, managedBinding, canClaim, retainedReceipts, legacy: !currentContract, failures,
            ...(currentContract ? { pushSuppressed, answerBinding, implicit, prepare } : {}) };
          const reportResult = acknowledgeBatch(owner, deliveries, events, pullOwnerId, rounds, options);
          if (reportResult?.rescan) {
            for (const mapping of reportResult.unreadableRounds ?? []) {
              unreadableRounds.add(waitRoundKey(mapping.agentId, mapping.taskId));
            }
            continue;
          }
          if (currentContract && !reportResult) prepare();
          const parentAnswers = reportResult?.parentAnswers ?? [];
          const visible = reportResult?.skipped.size ? events.filter(event => !reportResult.skipped.has(event.id)) : events;
          // A competing waiter may have claimed the same progress after this scan.
          if (includeReports && reportResult?.skipped.size && !visible.length && !parentAnswers.length && !allSettled) continue;
          if (currentContract && answerReady && !parentAnswers.length && !visible.length && !timedOut && !allSettled) continue;
          if (mcpWait) {
            if (activeBinding && timedOut && !ready && !visible.length && !parentAnswers.length) emptyMcpWaits.set(caller, activeBinding);
            else emptyMcpWaits.delete(caller);
          }
          return { items, events: visible,
            ...(nextCursor ? { nextCursor } : {}), notListed: [], timedOut: timedOut && !ready,
            ...(currentContract ? { parentAnswers } : {}),
            ...(Object.values(nextPositions).some(position => position.input) ? { settled: allSettled } : {}),
            reason: visible.length || parentAnswers.length ? 'event' : timedOut && !ready ? 'timeout' : 'empty' };
        }
        const before = pending;
        holds.set(heldRounds);
        timer = armDeadline(notify, deadline);
        await before;
        clearTimeout(timer);
      }
    } finally {
      clearTimeout(timer);
      holds.release();
      unsubscribe();
      signal?.removeEventListener('abort', notify);
    }
  }

  async function entryWait({ names, taskKeys, after, timeoutSeconds,
    barrier, allowExtendedTimeout = false,
    legacyKeys = false, followChain = false, surface, raw = false, includeReports = false } = {}, extra, pullOwnerId) {
    const startedAt = Date.now();
    const currentContract = !legacyKeys && extra?.contract === '2.6';
    barrier ??= currentContract ? 'all' : 'any';
    const maxTimeout = allowExtendedTimeout === true ? Number.MAX_SAFE_INTEGER / 1000 : 45;
    if (timeoutSeconds !== undefined && (!Number.isFinite(timeoutSeconds) || timeoutSeconds < 0 || timeoutSeconds > maxTimeout)) {
      throw new Error(allowExtendedTimeout === true ? `Wait between 0 and ${maxTimeout} seconds.` : 'Wait between 0 and 45 seconds.');
    }
    if (!['any', 'all'].includes(barrier)) {
      throw Object.assign(new Error('barrier must be "any" or "all".'), { code: 'invalid-barrier' });
    }
    if (names && taskKeys) throw Object.assign(new Error('Use names or taskKeys, not both.'), { code: 'invalid-arguments' });
    if (followChain || (names !== undefined && surface === 'v2.5')
        || (currentContract && (!raw || taskKeys === undefined))) {
      return waitChain({ names, taskKeys, after, timeoutSeconds, barrier, raw, allowExtendedTimeout, currentContract,
        includeReports: includeReports && allowExtendedTimeout && currentContract && !raw && !followChain }, extra, pullOwnerId);
    }
    const owner = waitOwner(await (allowExtendedTimeout || currentContract ? queryContext(extra) : context(extra)), extra);
    const pushSuppressed = currentContract ? pushVisibility(startedAt) : undefined;
    const managedBinding = managedWaitBinding(owner, extra);
    const answerBinding = currentContract && managedBinding;
    const canSee = record => (!owner.callerAgentId && record?.ownerId === owner.ownerId) || canAccessMember(owner, extra, record);
    const canClaim = owner.callerAgentId ? canSee : undefined;
    const cliPull = cliPullOwner(owner, pullOwnerId);
    const legacyAntigravity = cliPull && legacyKeys && effectiveTrustedCaller(extra)?.source === 'antigravity';
    const prepareLiveBody = currentContract || (legacyKeys && allowExtendedTimeout && raw);
    const keyOptions = { readOnly: allowExtendedTimeout };
    const rootOwnerId = resolveTeamRootOwnerId(owner, extra);
    if (names) names.forEach(assertName);
    if (taskKeys && (!Array.isArray(taskKeys) || taskKeys.some(key => typeof key !== 'string'))) throw new Error('taskKeys must be an array of task keys.');
    const available = taskKeys || (allowExtendedTimeout && !owner.callerAgentId && !store.owner(owner.ownerId))
      ? [] : permittedRecords(owner, extra);
    const matchesWaitName = (record, wanted) => record.name === wanted || managedPath(record) === wanted;
    const selected = available.filter(record => !names || names.some(wanted => matchesWaitName(record, wanted)));
    const notListed = new Set((names ?? []).filter(name => !available.some(record => matchesWaitName(record, name))));
    // Legacy name snapshots retain their old bounded state-query behaviour.
    if (timeoutSeconds !== undefined && taskKeys === undefined && after === undefined && barrier === 'any' && !allowExtendedTimeout) {
      const selectedIds = selected.map(record => record.agentId);
      const deadline = Date.now() + timeoutSeconds * 1000;
      let items;
      do {
        items = [];
        for (const id of selectedIds) {
          const record = store.get(id);
          if (!record) { notListed.add(selected.find(item => item.agentId === id).name); continue; }
          if (currentContract && record.task?.taskId && !readsMember(owner, record, record.task.taskId)
              && !(terminalRound(record) === 'failed' && ownsFailure(owner, record, record.task.taskId))) continue;
          const taskKey = record.task?.requestId
            ? store.taskKeyForRequest(record.ownerId, record.task.requestId)
              ?? store.saveTaskKey(record.ownerId, record.agentId, record.task.requestId, record.task.taskId)
            : undefined;
          const hidden = pushSuppressed && record.task?.taskId
            ? hiddenQuestionIds(owner, record, store.submissionsInOrder(record.agentId, record.task.taskId), pushSuppressed)
            : store.expiredQuestionIds(record);
          items.push(waitItem(withoutHiddenQuestions(record, hidden), taskKey, storedBodyText(store, record, taskKey),
            { runningChildren: activeChildCount(store, record.agentId) }));
        }
        if (!items.length || notListed.size || items.some(item => item.error ||
            ['awaiting_input', 'awaiting_report', 'cancelled', 'idle', 'delivery_pending', 'cleanup_failed', 'failed'].includes(item.state))) break;
        if (Date.now() >= deadline) break;
        if (extra?.signal?.aborted) throw extra.signal.reason ?? new DOMException('Aborted', 'AbortError');
        await new Promise((resolve, reject) => {
          const signal = extra?.signal;
          const timer = setTimeout(done, Math.min(250, deadline - Date.now()));
          function done() { signal?.removeEventListener('abort', aborted); resolve(); }
          function aborted() { clearTimeout(timer); signal.removeEventListener('abort', aborted); reject(signal.reason ?? new DOMException('Aborted', 'AbortError')); }
          signal?.addEventListener('abort', aborted, { once: true });
        });
      } while (true);
      return { items, notListed: [...notListed],
        ...(notListed.size ? { note: 'These names are not in this chat’s current list. Absence alone does not prove task completion; use the delivered result.' } : {}),
        timedOut: Date.now() >= deadline && items.some(item => item.state === 'running') };
    }
    const keys = taskKeys ?? selected.filter(record => record.task?.requestId).map(record =>
      store.taskKeyForRequest(record.ownerId, record.task.requestId)
      ?? store.saveTaskKey(record.ownerId, record.agentId, record.task.requestId, record.task.taskId));
    const selection = [...new Set(keys)].sort();
    const bindings = new Map();
    const unreadableRounds = new Set();
    const selectionHash = createHash('sha256').update(JSON.stringify([owner.ownerId, selection])).digest('base64url');
    const keyIndexes = new Map(selection.map((key, index) => [key, String(index)]));
    let positions = {};
    if (after !== undefined) {
      try {
        const parsed = JSON.parse(Buffer.from(after, 'base64url').toString('utf8'));
        if (parsed.selection !== selectionHash || !parsed.positions || typeof parsed.positions !== 'object'
            || Array.isArray(parsed.positions)) throw new Error();
        positions = parsed.positions;
      } catch {
        throw Object.assign(new Error('The wait cursor does not match this owner and task selection.'), { code: 'invalid-cursor' });
      }
    }
    const cursor = value => Buffer.from(JSON.stringify({ selection: selectionHash, positions: value ?? positions })).toString('base64url');
    const deadline = timeoutSeconds === undefined ? Infinity : startedAt + timeoutSeconds * 1000;
    const signal = extra?.signal;
    if (signal?.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');
    let timer, wake;
    let pending = new Promise(resolve => { wake = resolve; });
    const notify = () => { const resolve = wake; pending = new Promise(next => { wake = next; }); resolve(); };
    const unsubscribe = subscribeWait(notify);
    signal?.addEventListener('abort', notify, { once: true });
    const holds = waitHolds(owner, currentContract && cliPull);
    try {
      while (true) {
        if (signal?.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');
        if (runtime.waitsClosed) throw Object.assign(new Error('The service closed while waiting.'), { code: 'transport-lost' });
        if (managedBinding && !store.managedWaitRecord(managedBinding)) {
          throw Object.assign(new Error('The managed caller round changed during wait.'), { code: 'task-receipt-unavailable' });
        }
        const events = [], items = [], initialPositions = new Map(), keySettled = new Map(), pullDeliveries = [], failures = [], rounds = [], heldRounds = [];
        const retainedReceipts = [];
        const eventOffsets = new Map();
        const finalText = new Map();
        for (const key of selection) {
          const cursorIndex = keyIndexes.get(key);
          const binding = bindings.get(key);
          let mapping = store.resolveTaskKey(binding?.ownerId ?? owner.ownerId, key, keyOptions);
          if (!mapping && !binding) {
            const cross = store.resolveTaskKeyAnyOwner(key, keyOptions);
            const crossRec = cross && store.get(cross.agentId);
            if (cross && crossRec && rootOwnerIdForRecord(crossRec) === rootOwnerId) {
              mapping = cross;
            }
          }
          if (mapping && effectiveTrustedCaller(extra)?.source === 'managed-cli') {
            const member = store.get(mapping.agentId) ?? archivedMember(mapping);
            if (!canAccessMember(owner, extra, member)
                && !(!member && taskKeys && store.readsManagedWaitReceipt(mapping, owner))) mapping = null;
          }
          if (!mapping) throw Object.assign(new Error('Task receipt is unavailable for this owner.'), { code: 'task-receipt-unavailable' });
          const effectiveKeyOwner = mapping.ownerId ?? owner.ownerId;
          if (mapping.receipt?.expired) throw Object.assign(new Error('Task receipt has expired.'), { code: 'task-receipt-expired' });
          const record = store.get(mapping.agentId);
          if (record && record.ownerId !== owner.ownerId && rootOwnerIdForRecord(record) !== rootOwnerId) {
            throw Object.assign(new Error('Task receipt is unavailable.'), { code: 'task-receipt-unavailable' });
          }
          const supplement = store.supplement(mapping.requestId);
          if (!mapping.taskId) {
            if (supplement?.status === 'accepted' && supplement.task) {
              store.saveTaskKey(effectiveKeyOwner, mapping.agentId, mapping.requestId, supplement.task);
              mapping = store.resolveTaskKey(effectiveKeyOwner, key, keyOptions);
            }
          }
          if (!record && !mapping?.receipt) mapping = store.resolveTaskKey(effectiveKeyOwner, key, keyOptions);
          if (!mapping || (binding && (mapping.agentId !== binding.agentId || mapping.requestId !== binding.requestId
              || (binding.taskId && mapping.taskId !== binding.taskId)))) {
            throw Object.assign(new Error('Task receipt is unavailable.'), { code: 'task-receipt-unavailable' });
          }
          bindings.set(key, mapping);
          const markFailure = eventId => {
            if (ownsTerminalFailure(owner, record, mapping.taskId)) failures.push({ ...mapping, eventId });
          };
          if (unreadableRounds.has(waitRoundKey(mapping.agentId, mapping.taskId))) {
            keySettled.set(key, true);
            continue;
          }
          const storedFailure = storedTaskFailure(mapping, supplement, record);
          if (storedFailure) {
            keySettled.set(key, true);
            if (!positions[cursorIndex]?.terminal && (!currentContract || !record || record.ownerId !== owner.ownerId
                || record.task?.taskId !== mapping.taskId || ownsFailure(owner, record, mapping.taskId))) {
              const member = record ?? archivedMember(mapping);
              const id = key + ':terminal:failed';
              events.push({ id, taskKey: key, name: mapping.baseline?.failureName ?? member?.name,
                type: 'failed', ...failureFields(member, storedFailure) });
              markFailure(id);
            }
            continue;
          }
          if (currentContract && mapping.taskId && record?.task?.taskId === mapping.taskId
              && !readsMember(owner, record, mapping.taskId)) {
            const state = terminalRound(record);
            if (state === 'failed' && ownsFailure(owner, record, mapping.taskId) && !positions[cursorIndex]?.terminal) {
              events.push({ id: key + ':terminal:failed', taskKey: key, name: record.name, type: state,
                source: 'task', ...failureFields(record), createdAt: record.task.finishedAt });
            }
            keySettled.set(key, Boolean(record.closed || state));
            continue;
          }
          if (mapping.receipt && !(record?.state === 'cleanup_failed' && record.task?.taskId === mapping.taskId)) {
            keySettled.set(key, true);
            const member = retainedWaitMember(store, mapping, record);
            if (!positions[cursorIndex]?.delivered && !(currentContract && archivedPushDuringWait(mapping, startedAt))
                && readsWaitReceipt(store, owner, mapping, member, canClaim, { allowLegacyOwnerReceipt: Boolean(taskKeys) })) {
              const { finalSubmissionId: submissionId } = mapping.receipt;
              const eventId = key + ':delivered:' + submissionId;
              const receiptBody = store.storedReportBody(effectiveKeyOwner, key, submissionId, keyOptions);
              const receiptMsg = receiptBody && !receiptBody.error ? receiptBody.body : undefined;
              events.push({ id: eventId, taskKey: key, type: 'delivered', final: true, createdAt: mapping.receipt.deliveredAt,
                submissionId,
                ...(currentContract ? { name: member?.name, delivery: 'delivered',
                  ...(reclaimedOnce(store, mapping, submissionId) ? { reclaimed: true } : {}) } : {}),
                ...(receiptMsg !== undefined ? { message: compactText(receiptMsg, 4000), ...(receiptMsg.length > 4000 ? { truncated: true } : {}) } : {}),
                ...(mapping.receipt.release ? { tree: mapping.receipt.release } : {}),
                body: receiptBody && !receiptBody.error
                  ? reportBodyReference({ taskKey: key, submissionId, body: receiptBody.body })
                  : undefined });
              if ((currentContract || (legacyKeys && allowExtendedTimeout)) && receiptMsg !== undefined) {
                finalText.set(eventId, { submissionId, message: receiptMsg });
              }
              if (!member && owner.callerAgentId) retainedReceipts.push({ eventId, mapping, submissionId });
            }
            continue;
          }
          if (!record) throw Object.assign(new Error('Task receipt is unavailable.'), { code: 'task-receipt-unavailable' });
          if (!mapping.taskId) {
            keySettled.set(key, false);
            items.push({ name: record.name, state: 'queued', task: null });
            continue;
          }
          const task = record.task?.taskId === mapping.taskId ? record.task : store.historyTask(mapping.agentId, mapping.taskId);
          if (!task) throw Object.assign(new Error('The original task is unavailable.'), { code: 'task-receipt-unavailable' });
          const answer = (task.answers ?? []).find(item => item.answerId === mapping.requestId);
          if (answer?.undelivered) throw Object.assign(new Error('The answer was not delivered.'), { code: answer.undelivered, requestId: mapping.requestId });
          const dispatch = (task.dispatches ?? []).find(item => item.requestId === mapping.requestId);
          const taskRecord = task === record.task ? record : { ...record, task, state: task.state, observation: undefined, error: undefined };
          const baseline = mapping.baseline ?? { count: 0, reportCount: 0, nativeCount: 0 };
          const position = positions[cursorIndex] ?? { count: baseline.count ?? 0, reportCount: baseline.reportCount ?? 0, nativeCount: baseline.nativeCount ?? 0 };
          initialPositions.set(cursorIndex, position);
          const allTaskSubmissions = store.submissionsInOrder(mapping.agentId, mapping.taskId, 0);
          const submissions = allTaskSubmissions.slice(position.count ?? 0);
          const exactBody = id => {
            const stored = store.storedReportBody(effectiveKeyOwner, key, id, keyOptions);
            return stored && !stored.error ? stored.body : undefined;
          };
          const latestReport = (task.reports ?? []).filter(report => !report.failure).at(-1);
          const pullAck = allTaskSubmissions.findLast(row => row.kind === 'report' && row.final)?.delivery?.pullAck
            ?? task.reports?.findLast(report => report.final && !report.failure)?.delivery?.pullAck;
          if (pullAck && mapping.ownerId === owner.ownerId
              && !readsWaitReceipt(store, owner, mapping, record, canClaim, { pullAck })) {
            keySettled.set(key, true);
            continue;
          }
          const expired = store.expiredQuestionIds(taskRecord);
          const hidden = pushSuppressed || owner.callerAgentId
            ? hiddenQuestionIds(owner, taskRecord, allTaskSubmissions, pushSuppressed, expired) : expired;
          items.push(waitItem(withoutHiddenQuestions(taskRecord, hidden), key,
            latestReport?.id ? exactBody(bareReportId(latestReport.id)) : undefined,
            { runningChildren: taskRecord === record ? activeChildCount(store, record.agentId) : 0 }));
          const pullRound = ownsDelivery(owner, record, mapping.taskId, !currentContract);
          if (pullRound) {
            rounds.push(mapping);
            if (!hasInputBoundary(position, baseline)) heldRounds.push(mapping);
          }
          const headlessReady = pullRound && cliHeadlessFinal(taskRecord);
          const legacyFinal = legacyAntigravity && pullRound ? allTaskSubmissions.find(row => row.final) : undefined;
          const legacyReadyId = legacyFinal && legacyAntigravityFinalReady(store, record, legacyFinal, allTaskSubmissions)
            ? legacyFinal.id : undefined;
          for (let index = 0; index < submissions.length; index++) {
            const submission = submissions[index];
            if (submission.delivery?.silent) continue;
            if (submission.kind === 'ask' && hidden.has(submissionRef(submission.id))) continue;
            const reportForSubmission = (task.reports ?? []).find(report =>
              sameReportId(report.id, submission.id) || report.sharedSubmission === submission.id);
            if (submission.kind === 'report' && pushSuppressed?.(submission.id, submission.delivery, reportForSubmission?.delivery)) continue;
            const bodyText = submission.kind === 'report' ? exactBody(submission.id) : undefined;
            const message = bodyText ?? submission.message;
            const waitingForRelease = submission.final === true
              && !['delivered', 'blocked', 'pull_ready'].includes(submission.delivery?.state)
              && !headlessReady && submission.id !== legacyReadyId
              && (!reportForSubmission || !finalReportReady(reportForSubmission));
            const eventId = key + ':submission:' + submission.id;
            eventOffsets.set(eventId, (position.count ?? 0) + index + 1);
            const evt = { id: eventId, taskKey: key, name: record.name,
              type: submission.kind === 'ask' ? 'question' : submission.final ? 'final' : 'report',
              message: compactText(message, 4000),
              ...(typeof message === 'string' && message.length > 4000 ? { truncated: true } : {}),
              ...(submission.kind === 'ask'
                ? {}
                : { delivery: submission.delivery?.state ?? 'pending',
                  ...(submission.delivery?.error ? { error: submission.delivery.error } : {}),
                  ...((submission.delivery?.treeRelease ?? reportForSubmission?.delivery?.treeRelease)
                    ? { tree: submission.delivery?.treeRelease ?? reportForSubmission.delivery.treeRelease } : {}),
                  ...(bodyText !== undefined ? { body: reportBodyReference({ taskKey: key, submissionId: submission.id, body: bodyText }) } : {}),
                  ...(waitingForRelease ? { pendingRelease: true, advance: false } : {}) }),
              final: submission.final === true, createdAt: submission.created };
            events.push(evt);
            if (prepareLiveBody && submission.final && !waitingForRelease && typeof message === 'string') {
              finalText.set(eventId, { submissionId: submission.id, message });
            }
            if (!waitingForRelease && pullRound && submission.ownerId === owner.ownerId && submission.delivery?.state !== 'blocked') {
              pullDeliveries.push({ eventId, mapping, submissionId: submission.id, kind: submission.kind,
                final: submission.final === true, legacyAntigravityFinal: submission.id === legacyReadyId });
            }
          }
          const reports = (task.reports ?? []).filter(report => !report.failure
            && !report.id?.startsWith('submission:')
            && (!report.sharedSubmission));
          for (let index = position.reportCount ?? 0; index < reports.length; index++) {
            const report = reports[index];
            if (pushSuppressed?.(report.id, undefined, report.delivery)) continue;
            const submissionId = typeof report.id === 'string' ? report.id : undefined;
            const bodyText = submissionId ? exactBody(submissionId) : undefined;
            const message = bodyText ?? report.message;
            const waitingForRelease = report.final === true && !headlessReady && !finalReportReady(report);
            const eventId = key + ':report:' + (report.id ?? index);
            events.push({ id: eventId, taskKey: key, name: record.name,
              type: report.final ? 'final' : 'report', source: 'task-report',
              message: compactText(message, 4000),
              ...(typeof message === 'string' && message.length > 4000 ? { truncated: true } : {}),
              delivery: report.delivery?.state ?? 'pending',
              ...(report.delivery?.error ? { error: report.delivery.error } : {}),
              ...(report.delivery?.treeRelease ? { tree: report.delivery.treeRelease } : {}),
              ...(submissionId && bodyText !== undefined ? { body: reportBodyReference({ taskKey: key, submissionId, body: bodyText }) } : {}),
              ...(waitingForRelease ? { pendingRelease: true, advance: false } : {}),
              final: report.final === true, createdAt: report.createdAt });
            if (prepareLiveBody && report.final && !waitingForRelease && submissionId && typeof message === 'string') {
              finalText.set(eventId, { submissionId, message });
            }
            if (!waitingForRelease && submissionId && pullRound && report.delivery?.state !== 'blocked') {
              pullDeliveries.push({ eventId, mapping, submissionId, kind: 'report', final: report.final === true, taskReport: true });
            }
          }
          // Old rosters may have only the last observation; read it without a write.
          const hideEnded = owner.callerAgentId && failedOrCancelledRound(taskRecord);
          const nativeQuestions = hideEnded ? []
            : task === record.task ? captureNativeQuestionHistory(taskRecord) : (task.nativeQuestions ?? []);
          for (let index = position.nativeCount ?? 0; index < nativeQuestions.length; index++) {
            const question = nativeQuestions[index];
            if (hidden.has(question.id)) continue;
            const eventId = key + ':native:' + question.id;
            eventOffsets.set(eventId, index + 1);
            events.push({ id: eventId, taskKey: key, name: record.name,
              type: 'question', source: 'native', message: compactText(question.message, 4000), createdAt: question.createdAt });
          }
          const dispatchFailure = dispatch?.state === 'failed' && dispatch.accepted !== true
            ? dispatch.failure ?? dispatch.error ?? { code: 'dispatch-failed', message: 'The dispatched task failed to start.' } : undefined;
          const state = terminalRound(taskRecord) ?? (dispatchFailure ? 'failed' : undefined);
          const hiddenFailure = currentContract && state === 'failed' && task === record.task
            && record.ownerId === owner.ownerId && !ownsFailure(owner, record, task.taskId);
          const reason = task.error ?? (task === record.task ? record.error : undefined) ?? task.cancelError;
          if (state && !hiddenFailure && !positions[cursorIndex]?.terminal) {
            const id = key + ':terminal:' + state;
            events.push({ id, taskKey: key, name: record.name, type: state, source: 'task',
              ...(state === 'failed' ? failureFields(taskRecord, dispatchFailure) : reason ? { reason } : {}), createdAt: task.finishedAt });
            if (state === 'failed') markFailure(id);
          }

          const hasFinalSubmission = allTaskSubmissions.some(s => s.kind === 'report' && s.final === true
            && (headlessReady || s.id === legacyReadyId || ['delivered', 'blocked', 'pull_ready'].includes(s.delivery?.state)
              || finalReportReady((task.reports ?? []).find(r => sameReportId(r.id, s.id) || r.sharedSubmission === s.id))));
          const hasFinalTaskReport = reports.some(r => r.final === true && (headlessReady || finalReportReady(r)));
          const withheldFinal = state === 'completed' && !hasFinalSubmission && !hasFinalTaskReport
            && (allTaskSubmissions.some(submission => submission.final) || reports.some(report => report.final));
          const settled = Boolean(state || hasFinalSubmission || hasFinalTaskReport) && !(allowExtendedTimeout && withheldFinal);
          keySettled.set(key, settled);
        }
        const advance = (positions, event) => {
          const index = keyIndexes.get(event.taskKey);
          const position = { ...(positions[index] ?? initialPositions.get(index) ?? { count: 0, reportCount: 0, nativeCount: 0 }) };
          if (event.advance !== false) {
            if (event.type === 'delivered') position.delivered = true;
            else if (['completed', 'failed', 'cancelled'].includes(event.type)) position.terminal = true;
            else if (event.source === 'native') position.nativeCount = eventOffsets.get(event.id);
            else if (event.source === 'task-report') position.reportCount = (position.reportCount ?? 0) + 1;
            else position.count = eventOffsets.get(event.id) ?? position.count + 1;
          }
          return { ...positions, [index]: position };
        };
        let candidatePositions = positions;
        const batch = []; let size = 0;
        for (const event of events) {
          const length = JSON.stringify(event).length;
          if (batch.length && size + length > 20000) break;
          const nextPositions = advance(candidatePositions, event);
          if (cursor(nextPositions).length > 20000 && batch.length) break;
          if (cursor(nextPositions).length > 20000) throw Object.assign(new Error('Wait cursor exceeds its size limit; select fewer tasks.'), { code: 'wait-cursor-limit' });
          candidatePositions = nextPositions;
          batch.push(event); size += length;
        }
        const timedOut = Date.now() >= deadline;
        const allTasksSettled = selection.length > 0 && selection.every(k => keySettled.get(k) === true);
        const meetsBarrier = (page, breakers = page) => barrier === 'all'
          ? breakers.some(e => e.type === 'question' || e.type === 'failed' || e.type === 'cancelled') || allTasksSettled
          : page.some(event => !allowExtendedTimeout || event.advance !== false) || (allowExtendedTimeout && allTasksSettled);
        const answerReady = answerBinding && store.parentAnswers(answerBinding).length > 0;
        if (meetsBarrier(batch, events) || timedOut || notListed.size || !selection.length || answerReady) {
          const returnedIds = new Set(batch.filter(e => e.advance !== false).map(e => e.id));
          const claimedFailures = failures.filter(item => returnedIds.has(item.eventId));
          const finals = batch.filter(event => finalText.has(event.id));
          const prepare = (skipped, configFile) => {
            for (const event of finals) {
              if (skipped.has(event.id)) continue;
              const { submissionId, message } = finalText.get(event.id);
              event.submissionId ??= submissionId;
              prepareBoundFinal(event, message, keyBinding(event.taskKey, bindings.get(event.taskKey)), owner, {
                canSee, canClaim, rootOwner: rootOwnerId, allowLegacyOwnerReceipt: Boolean(taskKeys),
              }, configFile);
            }
          };
          const options = { startedAt, managedBinding, canClaim, legacy: !currentContract, pushSuppressed, answerBinding,
            retainedReceipts: retainedReceipts.filter(item => returnedIds.has(item.eventId)),
            failures: claimedFailures, ...(finals.length ? { prepare } : {}) };
          const result = acknowledgeBatch(owner, pullDeliveries.filter(d => returnedIds.has(d.eventId)),
            batch, pullOwnerId, rounds, options);
          if (result?.rescan) {
            for (const mapping of result.unreadableRounds ?? []) {
              unreadableRounds.add(waitRoundKey(mapping.agentId, mapping.taskId));
            }
            continue;
          }
          const visible = result?.skipped.size ? batch.filter(event => !result.skipped.has(event.id)) : batch;
          const barrierSatisfied = meetsBarrier(visible, result?.skipped.size ? visible : events);
          const advanced = visible.some(event => event.advance !== false);
          positions = candidatePositions;
          for (const event of visible) {
            if (event.type === 'final' && returnedIds.has(event.id) && (cliPull || event.delivery === 'delivered')) {
              positions[keyIndexes.get(event.taskKey)].delivered = true;
            }
          }
          const parentAnswers = result?.parentAnswers ?? [];
          if (result?.skipped.size && !barrierSatisfied && !parentAnswers.length && !timedOut && !notListed.size) continue;
          if (answerReady && !parentAnswers.length && !visible.length && !timedOut && selection.length && !notListed.size) continue;
          return {
            items,
            notListed: [...notListed],
            events: visible,
            ...(answerBinding ? { parentAnswers } : {}),
            nextCursor: cursor(),
            reason: parentAnswers.length || (advanced && (barrierSatisfied || barrier === 'any'))
              ? 'event' : notListed.size ? 'not-listed' : timedOut ? 'timeout' : 'empty',
            timedOut: timedOut && !barrierSatisfied && !parentAnswers.length,
          };
        }
        const current = pending;
        holds.set(heldRounds);
        timer = armDeadline(notify, deadline);
        await current;
        clearTimeout(timer); timer = undefined;
      }
    } finally { clearTimeout(timer); holds.release(); signal?.removeEventListener('abort', notify); unsubscribe(); }
  }

  /** Retrieve one report body by owner, task key and submission identity. */
  async function entryReadReport({ taskKey, submissionId, offset, limit } = {}, extra) {
    const current = extra?.contract === '2.6';
    if (typeof taskKey !== 'string' || !taskKey) throw Object.assign(new Error('A task key is required.'), { code: 'invalid-task-key' });
    if ((!current || submissionId !== undefined) && (typeof submissionId !== 'string' || !submissionId)) {
      throw Object.assign(new Error('A submission ID is required.'), { code: 'invalid-submission-id' });
    }
    const owner = waitOwner(await queryContext(extra), extra);
    const defaultReport = current && submissionId === undefined && offset === undefined && limit === undefined;
    let currentMapping, member;
    if (current) {
      currentMapping = store.resolveTaskKeyAnyOwner(taskKey, { readOnly: true });
      if (!currentMapping) throw Object.assign(new Error('The task receipt is unavailable.'), { code: 'task-receipt-unavailable' });
      member = store.get(currentMapping.agentId) ?? store.agentStub(currentMapping.agentId)
        ?? currentMapping.baseline?.mergedOnce?.stub
        ?? store.archivedReportMembers(resolveTeamRootOwnerId(owner, extra)).find(record => record.agentId === currentMapping.agentId);
      if (!canAccessMember(owner, extra, member)) throw permissionDenied();
      if (submissionId === undefined) submissionId = store.reportCatalog(currentMapping.ownerId, taskKey).at(-1)?.submission_ref;
      if (!submissionId) throw Object.assign(new Error('This task has no readable report.'), { code: 'report-body-unavailable' });
      submissionId = bareReportId(submissionId);
    }
    if (!current && effectiveTrustedCaller(extra)?.source === "managed-cli") {
      const mapping = store.resolveTaskKeyAnyOwner(taskKey);
      const member = mapping && (store.get(mapping.agentId) ?? store.agentStub(mapping.agentId)
        ?? mapping.baseline?.mergedOnce?.stub);
      if (!canAccessMember(owner, extra, member)) throw permissionDenied();
    }
    let effectiveOwnerId = currentMapping?.ownerId ?? owner.ownerId;
    let stored = store.storedReportBody(effectiveOwnerId, taskKey, submissionId);
    if (stored.error === 'task-receipt-unavailable') {
      const cross = store.resolveTaskKeyAnyOwner(taskKey);
      const crossRec = cross && (store.get(cross.agentId) ?? store.agentStub(cross.agentId)
        ?? cross.baseline?.mergedOnce?.stub);
      if (cross && canAccessMember(owner, extra, crossRec)) {
        effectiveOwnerId = cross.ownerId;
        stored = store.storedReportBody(effectiveOwnerId, taskKey, submissionId);
      }
    }
    if (stored.error) throw Object.assign(new Error(stored.error === 'task-receipt-expired' || stored.error === 'report-body-expired'
      ? 'The task receipt or its report body has expired.' : stored.error === 'task-receipt-unavailable'
        ? 'Task receipt is unavailable for this owner.' : 'The report body is unavailable for this owner and task.'), { code: stored.error });
    const page = reportBodyPage(stored.body, { offset, limit });
    if (defaultReport) {
      const characters = reportCharacters(stored.body);
      const submission_ref = submissionRef(submissionId);
      if (characters <= INLINE_REPORT_CHARACTERS) {
        return { taskKey, submissionId, submission_ref, text: stored.body, characters, created: stored.created, expires: stored.expires };
      }
      return { taskKey, submissionId, submission_ref, characters, created: stored.created, expires: stored.expires,
        body: reportBodyReference({ taskKey, submissionId, body: stored.body }) };
    }
    if (page.pageCharacters > 0 && isPullOwner(owner) && effectiveOwnerId === owner.ownerId) {
      const mapping = store.resolveTaskKey(effectiveOwnerId, taskKey);
      const record = mapping && !mapping.receipt && store.get(mapping.agentId);
      if (mapping && ownsDelivery(owner, record, mapping.taskId, true)) {
        const id = bareReportId(submissionId);
        const row = store.submissionsInOrder(mapping.agentId, mapping.taskId)
          .find(item => item.id === id && item.kind === 'report' && item.ownerId === effectiveOwnerId);
        const report = record.task.reports?.find(item => !item.failure
          && (sameReportId(item.id, id) || item.sharedSubmission === id));
        const notice = row ?? report;
        if (notice && !notice.delivery?.silent && notice.delivery?.state !== 'blocked') {
          acknowledgePulledDeliveries(owner, [{
            mapping, submissionId: id, kind: 'report', final: notice.final === true,
            taskReport: !row, directRead: true, eventId: id,
          }], [{ id }]);
        }
      }
    }
    return { taskKey, submissionId, ...page, created: stored.created, expires: stored.expires };
  }

  function entryNotifyWait() {
    wakeWaiters();
  }

  return {
    wakeWaiters, entryWait, entryReadReport, entryNotifyWait,
  };
}
