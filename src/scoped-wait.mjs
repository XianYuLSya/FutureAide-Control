import path from 'node:path';
import { watch } from 'node:fs';
import {
  assertMemberPath, waitItem, terminalRound, terminalNotice, compactText, isPullOwner, isHeadlessCli, targetOf, ACTIVE,
  bareReportId, assertName, storedBodyText, effectiveTrustedCaller, sameReportId,
  answerProjection, ownedTree,
} from './scoped-projections.mjs';
import { createHmac, createHash } from 'node:crypto';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import {
  reportBodyReference, finalReportReady, REPORT_BODY_PAGE_CHARS, reportBodyPage,
  INLINE_REPORT_CHARACTERS, publishReport, reportCharacters,
} from './report-delivery.mjs';
import { activeManagedRequestId, submissionRef, captureNativeQuestionHistory } from './roster-store.mjs';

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

const keyBinding = (key, mapping) => ({ id: mapping.agentId, task: mapping.taskId, key, owner: mapping.ownerId });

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
    && !store.childrenOf(record.agentId).some(child => !child.closed && ACTIVE.has(child.state));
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

  let waitWatcher, waitTimer, waitVersion, waitChanges;

  const wakeWaiters = () => { for (const wake of [...waitListeners]) wake(); };
  const cliPullOwner = (owner, pullOwnerId) => typeof pullOwnerId === 'string' && owner.ownerId === pullOwnerId
    && !owner.callerAgentId && (owner.source == null || ['claude-desktop', 'codex-desktop', 'antigravity'].includes(owner.source));
  const ownsRound = (record, ownerId, taskId) =>
    Boolean(record && !record.closed && record.ownerId === ownerId && record.task?.taskId === taskId);
  const unblockedHeadlessFinal = record => isHeadlessCli(targetOf(record))
    && !store.childrenOf(record.agentId).some(child => !child.closed && ACTIVE.has(child.state));
  const cliHeadlessFinal = record => terminalRound(record) === 'completed'
    && record.observation?.running !== true && unblockedHeadlessFinal(record);
  const ownsDelivery = (owner, record, taskId) => ownsRound(record, owner.ownerId, taskId)
    && (!owner.callerAgentId || record.parentAgentId === owner.callerAgentId);
  const hasPendingFinal = (owner, record, submissions) => ownsDelivery(owner, record, record.task.taskId)
    && !store.hasFinalDeliveryReceipt(record.agentId, owner.ownerId, record.task.taskId)
    && (submissions.some(row => row.ownerId === owner.ownerId && row.final && row.delivery?.state !== 'blocked'
      && row.delivery?.pullAck?.ownerId !== owner.ownerId)
      || record.task.reports?.some(report => report.final && !report.failure && report.delivery?.state !== 'blocked'
        && report.delivery?.pullAck?.ownerId !== owner.ownerId));
  const managedAnswerBinding = (owner, extra) => {
    const caller = effectiveTrustedCaller(extra);
    if (!owner.callerAgentId || !caller?.callerTaskId || !caller.callerRequestId) return undefined;
    return { ownerId: owner.ownerId, agentId: owner.callerAgentId,
      taskId: caller.callerTaskId, requestId: caller.callerRequestId };
  };
  function prepareFinal(event, message, configFile = config?.configFile) {
    if (typeof message !== 'string') return;
    event.submissionRef = submissionRef(event.submissionId);
    if (reportCharacters(message) <= INLINE_REPORT_CHARACTERS) {
      event.message = message;
    } else {
      event.reportFile = publishReport(configFile, { ...event, message });
    }
  }
  const withoutExpiredQuestions = (record, expired) => expired.size && record.observation?.questions
    ? { ...record, observation: { ...record.observation,
      questions: record.observation.questions.filter(question => !expired.has(question.id)) } } : record;
  function acknowledgeBatch(owner, deliveries, batch, pullOwnerId, rounds, options) {
    if (cliPullOwner(owner, pullOwnerId)) {
      return acknowledgePulledDeliveries(owner, deliveries, batch, pullOwnerId, rounds, options);
    }
    if (pullOwnerId === undefined && (isPullOwner(owner) || options)) {
      return acknowledgePulledDeliveries(owner, deliveries, batch, undefined, rounds, options);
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

  async function waitChain({ names, taskKeys, after, timeoutSeconds, barrier, raw, allowExtendedTimeout }, extra, pullOwnerId) {
    const currentContract = extra?.contract === '2.6';
    const compact = currentContract && !raw;
    const implicit = currentContract && names === undefined && taskKeys === undefined;
    const unavailable = () => Object.assign(new Error('The original member or task is unavailable in this scope.'), {
      code: 'task-receipt-unavailable',
    });
    const invalidCursor = () => Object.assign(new Error('The wait cursor does not match this owner and task selection.'), {
      code: 'invalid-cursor',
    });
    const byKey = implicit || taskKeys !== undefined;
    const owner = await queryContext(extra);
    const answerBinding = currentContract && managedAnswerBinding(owner, extra);
    const rootOwner = resolveTeamRootOwnerId(owner, extra);
    let supplied = byKey ? taskKeys : names;
    if (implicit && after === undefined) {
      supplied = [...new Set(permittedRecords(owner, extra).filter(record => {
        if (record.closed || !record.task?.taskId || !canAccessMember(owner, extra, record)) return false;
        const state = terminalRound(record);
        const pending = hasPendingFinal(owner, record, store.submissionsInOrder(record.agentId, record.task.taskId));
        return pending || ((!state && ACTIVE.has(record.state) && record.state !== 'idle')
          || (state === 'failed' && ownsDelivery(owner, record, record.task.taskId) && !store.waitFailureClaimed(record)));
      }).map(record => store.taskChainKey(record.agentId, record.task.taskId)).filter(Boolean))];
    }
    let parsed;
    if (implicit && after !== undefined) {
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
    const member = id => store.get(id) ?? store.agentStub(id);
    const identity = chainIdentity(owner, rootOwner, byKey, selection);
    let bindings;
    let positions = {};
    if (after !== undefined) {
      try {
        parsed ??= decodeChainCursor(store, owner, after);
      } catch { throw invalidCursor(); }
      if (parsed?.v !== 1 || JSON.stringify(parsed.identity) !== JSON.stringify(identity)
          || !Array.isArray(parsed.bindings) || parsed.bindings.length !== selection.length
          || !parsed.positions || typeof parsed.positions !== 'object') throw invalidCursor();
      ({ bindings, positions } = parsed);
    }
    const cursor = () => encodeChainCursor(store, owner, identity, bindings, positions, currentContract);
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
    const deadline = timeoutSeconds === undefined ? Infinity : Date.now() + timeoutSeconds * 1000;
    const signal = extra?.signal;
    let timer, wake;
    let pending = new Promise(resolve => { wake = resolve; });
    const notify = () => { const resolve = wake; pending = new Promise(next => { wake = next; }); resolve(); };
    const unsubscribe = subscribeWait(notify);
    signal?.addEventListener('abort', notify, { once: true });
    try {
      bindings ??= selection.map(initialBinding);
      if (new Set(bindings.map(binding => binding.id + '/' + binding.task)).size !== bindings.length && !byKey) {
        throw Object.assign(new Error('Selection contains the same member twice.'), { code: 'invalid-arguments' });
      }
      while (true) {
        if (signal?.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');
        if (runtime.waitsClosed) throw Object.assign(new Error('The service closed while waiting.'), { code: 'transport-lost' });
        if (answerBinding && !store.managedWaitRecord(answerBinding)) throw unavailable();
        const items = [], events = [], deliveries = [], rounds = [];
        let blockers = false, settled = 0;
        const emitted = new Set();
        const candidates = [];
        for (let index = 0; index < bindings.length; index++) {
          const binding = bindings[index];
          const mapping = binding.key ? resolveKey(binding.key) : null;
          const position = positions[index] ?? {};
          const boundary = position.input ? mapping?.baseline?.wake : undefined;
          if (position.input && !boundary) throw unavailable();
          const current = member(binding.id) ?? mapping?.baseline?.mergedOnce?.stub;
          if (mapping && (mapping.agentId !== binding.id || (binding.task && mapping.taskId && mapping.taskId !== binding.task))) throw unavailable();
          if (!canAccessMember(owner, extra, current)
              && !(!current && !owner.callerAgentId && mapping?.ownerId === owner.ownerId && mapping.receipt)) {
            if (implicit) { settled++; continue; }
            throw unavailable();
          }
          if (implicit && current?.task?.taskId !== binding.task) { settled++; continue; }
          binding.task ??= mapping?.taskId ?? boundary?.taskId;
          if (boundary && binding.task !== boundary.taskId) throw unavailable();
          const supplement = currentContract && store.supplement(mapping?.requestId);
          const storedFailure = mapping?.failureReason ?? (supplement?.status === 'blocked'
            ? supplement.reason ?? 'dispatch-failed' : undefined);
          if (storedFailure) {
            if (currentContract && current?.task?.taskId === binding.task && hasRunningDescendants(store, current)) continue;
            settled++;
            blockers = true;
            if (!positions[index]?.terminal) candidates.push({ index, terminal: true,
              event: { id: binding.key + ':failed', taskKey: binding.key, name: current?.name, type: 'failed', reason: { code: storedFailure } } });
            continue;
          }
          const isCurrent = Boolean(current?.task && current.task.taskId === binding.task);
          const task = isCurrent ? current.task : binding.task ? store.historyTask(binding.id, binding.task) : null;
          if (!task) {
            if (mapping?.receipt) {
              settled++;
              const envelope = mapping.receipt;
              const stored = store.storedReportBody(mapping.ownerId, binding.key, envelope.finalSubmissionId, { readOnly: true });
              if (!positions[index]?.terminal) candidates.push({ index, terminal: true,
                ...(compact ? { finalText: stored?.body } : {}), event: {
                id: envelope.finalSubmissionId, name: current?.name, type: 'delivered', final: true, taskKey: binding.key,
                submissionId: envelope.finalSubmissionId, createdAt: envelope.deliveredAt,
                ...(!compact && typeof stored?.body === 'string' ? {
                  body: reportBodyReference({ taskKey: binding.key, submissionId: envelope.finalSubmissionId, body: stored.body }),
                } : {}),
              } });
              continue;
            }
            if (!binding.task && current) { items.push({ name: current.name, state: 'queued', task: null }); continue; }
            throw unavailable();
          }
          const record = isCurrent ? current : { ...current, task, state: task.state, observation: undefined, error: undefined };
          const pullRound = ownsDelivery(owner, current, binding.task);
          const deliveryMapping = { agentId: binding.id, taskId: binding.task };
          if (pullRound) rounds.push(deliveryMapping);
          const expired = store.expiredQuestionIds(record);
          const item = waitItem(withoutExpiredQuestions(record, expired), binding.key);
          if (boundary) item.questions = [];
          items.push(item);
          const dispatch = currentContract && task.dispatches?.find(item => item.requestId === mapping?.requestId);
          const dispatchFailure = dispatch?.state === 'failed' && dispatch.accepted !== true
            ? dispatch.failure ?? dispatch.error ?? { code: 'dispatch-failed' } : undefined;
          const state = terminalRound(record) ?? (dispatchFailure ? 'failed' : undefined);
          if (currentContract && state === 'failed' && isCurrent && hasRunningDescendants(store, record)) continue;
          const { answered } = answerProjection(task);
          const dispatchRequestId = activeManagedRequestId(task);
          const submissions = store.submissionsInOrder(binding.id, binding.task);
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
              if (question.state !== 'pending' || !question.id || answered.has(question.id) || expired.has(question.id)
                  || (question.requestId && question.requestId !== dispatchRequestId)) continue;
              if (!unanswered.has(question.id)) unanswered.set(question.id, question);
            }
          }
          const oldNative = boundary && new Set(captureNativeQuestionHistory(record).slice(0, boundary.nativeCount).map(question => question.id));
          for (const question of unanswered.values()) {
            if (position.questions?.includes(question.id)
                || (boundary && (question.order < boundary.count || oldNative.has(question.id)))) continue;
            blockers = true;
            candidates.push({ index, order: boundary ? question.order : undefined, question: question.id, event: {
              id: question.id, questionId: question.id, question_id: question.id, taskKey: binding.key, name: record.name,
              type: 'question', message: compactText(question.message, 4000), createdAt: question.createdAt,
            }, ...(question.submissionId && question.deliveryState !== 'blocked' && pullRound ? { delivery: { mapping: deliveryMapping,
              submissionId: question.submissionId, kind: 'ask', eventId: question.id } } : {}) });
          }
          if (boundary && !position.terminal && (!currentContract || raw)) {
            for (let order = Math.max(boundary.count, position.reportSubmissionIndex ?? 0); order < submissions.length; order++) {
              const report = submissions[order];
              if (report.kind !== 'report' || report.final || report.delivery?.silent) continue;
              blockers = true;
              candidates.push({ index, order, reportSubmissionIndex: order + 1, event: {
                id: report.id, taskKey: binding.key, name: record.name, type: 'report', final: false,
                message: compactText(report.message, 4000), createdAt: report.created, delivery: report.delivery?.state,
                body: reportBodyReference({ taskKey: binding.key, submissionId: report.id, body: report.message }),
              }, ...(pullRound && report.ownerId === owner.ownerId && report.delivery?.state !== 'blocked' ? { delivery: {
                mapping: deliveryMapping, submissionId: report.id, eventId: report.id, kind: 'report' } } : {}) });
            }
            const reports = (task.reports ?? []).filter(report => !report.failure && !report.id?.startsWith('submission:') && !report.sharedSubmission);
            for (let offset = Math.max(boundary.reportCount, position.nativeReportIndex ?? 0); offset < reports.length; offset++) {
              const report = reports[offset];
              if (report.final) continue;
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
          if (implicit && (state === 'failed' ? store.waitFailureClaimed(record)
              : (state || final || projectedFinal) && !hasPendingFinal(owner, record, submissions))) {
            settled++;
            continue;
          }
          const reportReady = finalReportReady(projectedFinal)
            || ['delivered', 'pull_ready'].includes(final?.delivery?.state)
            || ((final || projectedFinal) && cliHeadlessFinal(record)
              && (!currentContract || !hasRunningDescendants(store, record)) && (cliPull
                ? pullRound && (!final || final.ownerId === pullOwnerId)
                : currentContract ? pullRound : Boolean(final) && isPullOwner(owner)));
          if ((!pendingInput && !unanswered.size && (reportReady || state === 'completed' && !projectedFinal && !final))
              || state === 'failed' || state === 'cancelled') {
            settled++;
            blockers ||= state === 'failed' || state === 'cancelled';
            if (position.terminal) continue;
            const submissionId = final?.id ?? (projectedFinal && bareReportId(projectedFinal.id));
            const includeReport = submissionId && reportReady && state !== 'failed' && state !== 'cancelled';
            const type = includeReport ? 'final' : state ?? 'completed';
            const id = includeReport ? submissionId : binding.id + ':' + binding.task + ':' + type;
            const stored = includeReport && mapping && store.storedReportBody(mapping.ownerId, binding.key, submissionId, { readOnly: true });
            const reportText = stored?.body ?? final?.message ?? projectedFinal?.message;
            const reason = currentContract ? task.error ?? record.error ?? task.cancelError ?? dispatchFailure : record.error;
            const lastActivity = task.lastActivity ?? task.lastStep;
            candidates.push({ index, terminal: true, event: {
              id, type, taskKey: binding.key, name: record.name,
              ...(includeReport ? { submissionId, final: true, delivery: final?.delivery?.state ?? projectedFinal?.delivery?.state,
                ...(!compact ? { message: compactText(reportText, 4000) } : {}),
                ...(!compact && binding.key && typeof reportText === 'string' ? {
                  body: reportBodyReference({ taskKey: binding.key, submissionId, body: reportText }),
                } : {}) } : {}),
              ...(!includeReport && (reason || lastActivity) ? { reason: {
                ...(typeof reason === 'string' ? { message: reason } : reason), ...(lastActivity ? { lastActivity } : {}),
              } } : {}),
            }, ...(includeReport && compact ? { finalText: reportText } : {}),
            ...(implicit && state === 'failed' && pullRound ? { failure: { ...deliveryMapping, eventId: id } } : {}),
            ...(includeReport && pullRound && (final?.delivery ?? projectedFinal?.delivery)?.state !== 'blocked'
              && (!final || final.ownerId === owner.ownerId) ? { delivery: { mapping: deliveryMapping,
              submissionId, eventId: id, kind: 'report', final: true, taskReport: !final } } : {}) });
          }
        }
        const allSettled = settled === bindings.length;
        const answerReady = answerBinding && store.parentAnswers(answerBinding).length > 0;
        const ready = answerReady || (barrier === 'all' ? blockers || allSettled : candidates.length > 0 || allSettled);
        const timedOut = Date.now() >= deadline;
        if (ready || timedOut) {
          let size = 0;
          const returned = [], failures = [];
          candidates.sort((a, b) => a.index - b.index || (a.order ?? Infinity) - (b.order ?? Infinity));
          for (const item of candidates) {
            const duplicate = emitted.has(item.event.id);
            const budgeted = !compact || !item.terminal;
            const length = duplicate || !budgeted ? 0 : JSON.stringify(item.event).length;
            if (size + length > 20000) {
              if (compact) continue;
              break;
            }
            const position = positions[item.index] ??= {};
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
          }
          // The CLI uses the extended timeout path and only exposes cursors in raw mode.
          const nextCursor = compact && allowExtendedTimeout ? undefined : cursor();
          const prepare = (skipped = new Set(), configFile) => {
            for (const item of returned) {
              if (skipped.has(item.event.id) || typeof item.finalText !== 'string') continue;
              const binding = bindings[item.index];
              const mapping = resolveKey(binding.key);
              const current = member(binding.id) ?? mapping?.baseline?.mergedOnce?.stub
                ?? store.archivedReportMembers(rootOwner).find(record => record.agentId === binding.id);
              if (!mapping || mapping.agentId !== binding.id || mapping.taskId !== binding.task
                  || (!canAccessMember(owner, extra, current) && (current || owner.callerAgentId || mapping.ownerId !== owner.ownerId))) {
                throw unavailable();
              }
              prepareFinal(item.event, item.finalText, configFile);
            }
          };
          // Legacy waits retain their existing budget and receipt behaviour.
          const options = currentContract ? { answerBinding, implicit, failures, prepare } : undefined;
          const reportResult = acknowledgeBatch(owner, deliveries, events, pullOwnerId, rounds, options);
          if (compact && !reportResult) prepare();
          const parentAnswers = reportResult?.parentAnswers ?? [];
          const visible = reportResult?.skipped.size ? events.filter(event => !reportResult.skipped.has(event.id)) : events;
          if (currentContract && answerReady && !parentAnswers.length && !visible.length && !timedOut && !allSettled) continue;
          return { items, events: visible, ...(nextCursor ? { nextCursor } : {}), notListed: [], timedOut: timedOut && !ready,
            ...(currentContract ? { parentAnswers } : {}),
            ...(Object.values(positions).some(position => position.input) ? { settled: allSettled } : {}),
            reason: visible.length || parentAnswers.length ? 'event' : timedOut && !ready ? 'timeout' : 'empty' };
        }
        const before = pending;
        if (Number.isFinite(deadline)) timer = setTimeout(notify, Math.max(0, deadline - Date.now()));
        await before;
        clearTimeout(timer);
      }
    } finally {
      clearTimeout(timer);
      unsubscribe();
      signal?.removeEventListener('abort', notify);
    }
  }

  async function entryWait({ names, taskKeys, after, timeoutSeconds,
    barrier, allowExtendedTimeout = false,
    legacyKeys = false, followChain = false, surface, raw = false } = {}, extra, pullOwnerId) {
    barrier ??= extra?.contract === '2.6' ? 'all' : 'any';
    const maxTimeout = allowExtendedTimeout === true ? 86400 : 45;
    if (timeoutSeconds !== undefined && (!Number.isFinite(timeoutSeconds) || timeoutSeconds < 0 || timeoutSeconds > maxTimeout)) {
      throw new Error(allowExtendedTimeout === true ? `Wait between 0 and ${maxTimeout} seconds.` : 'Wait between 0 and 45 seconds.');
    }
    if (!['any', 'all'].includes(barrier)) {
      throw Object.assign(new Error('barrier must be "any" or "all".'), { code: 'invalid-barrier' });
    }
    if (names && taskKeys) throw new Error('Use names or taskKeys, not both.');
    if (followChain || (names !== undefined && surface === 'v2.5')
        || (extra?.contract === '2.6' && (!raw || (names === undefined && taskKeys === undefined)))) {
      return waitChain({ names, taskKeys, after, timeoutSeconds, barrier, raw, allowExtendedTimeout }, extra, pullOwnerId);
    }
    const owner = await (allowExtendedTimeout || extra?.contract === '2.6' ? queryContext(extra) : context(extra));
    const answerBinding = extra?.contract === '2.6' && managedAnswerBinding(owner, extra);
    const cliPull = cliPullOwner(owner, pullOwnerId);
    const legacyAntigravity = cliPull && legacyKeys && effectiveTrustedCaller(extra)?.source === 'antigravity';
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
          const taskKey = record.task?.requestId
            ? store.taskKeyForRequest(record.ownerId, record.task.requestId)
              ?? store.saveTaskKey(record.ownerId, record.agentId, record.task.requestId, record.task.taskId)
            : undefined;
          items.push(waitItem(withoutExpiredQuestions(record, store.expiredQuestionIds(record)),
            taskKey, storedBodyText(store, record, taskKey)));
        }
        if (!selectedIds.length || notListed.size || items.some(item => item.error ||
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
    const deadline = timeoutSeconds === undefined ? Infinity : Date.now() + timeoutSeconds * 1000;
    const signal = extra?.signal;
    if (signal?.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');
    let timer, wake;
    let pending = new Promise(resolve => { wake = resolve; });
    const notify = () => { const resolve = wake; pending = new Promise(next => { wake = next; }); resolve(); };
    const unsubscribe = subscribeWait(notify);
    signal?.addEventListener('abort', notify, { once: true });
    try {
      while (true) {
        if (signal?.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');
        if (runtime.waitsClosed) throw Object.assign(new Error('The service closed while waiting.'), { code: 'transport-lost' });
        if (answerBinding && !store.managedWaitRecord(answerBinding)) {
          throw Object.assign(new Error('The managed caller round changed during wait.'), { code: 'task-receipt-unavailable' });
        }
        const events = [], items = [], initialPositions = new Map(), keySettled = new Map(), pullDeliveries = [], rounds = [];
        const eventOffsets = new Map();
        for (const key of selection) {
          const cursorIndex = keyIndexes.get(key);
          let mapping = store.resolveTaskKey(owner.ownerId, key, keyOptions);
          if (!mapping) {
            const cross = store.resolveTaskKeyAnyOwner(key, keyOptions);
            const crossRec = cross ? store.get(cross.agentId) : undefined;
            if (cross && crossRec && rootOwnerIdForRecord(crossRec) === rootOwnerId) {
              mapping = cross;
            }
          }
          if (mapping && effectiveTrustedCaller(extra)?.source === "managed-cli"
              && !canAccessMember(owner, extra, store.get(mapping.agentId)
                ?? store.listAgentStubs(rootOwnerId).find(stub => stub.agentId === mapping.agentId))) mapping = null;
          if (!mapping) throw Object.assign(new Error('Task receipt is unavailable for this owner.'), { code: 'task-receipt-unavailable' });
          const effectiveKeyOwner = mapping.ownerId ?? owner.ownerId;
          if (mapping.receipt?.expired) throw Object.assign(new Error('Task receipt has expired.'), { code: 'task-receipt-expired' });
          if (mapping.failureReason) throw Object.assign(new Error('The dispatched input failed.'), { code: mapping.failureReason, requestId: mapping.requestId });
          const record = store.get(mapping.agentId);
          if (record && record.ownerId !== owner.ownerId && rootOwnerIdForRecord(record) !== rootOwnerId) {
            throw Object.assign(new Error('Task receipt is unavailable.'), { code: 'task-receipt-unavailable' });
          }
          const supplement = store.supplement(mapping.requestId);
          if (supplement?.status === 'blocked') throw Object.assign(new Error('The dispatched input failed.'), { code: supplement.reason ?? 'dispatch-failed', requestId: mapping.requestId });
          if (!mapping.taskId) {
            if (supplement?.status === 'accepted' && supplement.task) {
              store.saveTaskKey(effectiveKeyOwner, mapping.agentId, mapping.requestId, supplement.task);
              mapping = store.resolveTaskKey(effectiveKeyOwner, key, keyOptions);
            }
          }
          if (!record && !mapping?.receipt) mapping = store.resolveTaskKey(effectiveKeyOwner, key, keyOptions);
          if (!mapping) throw Object.assign(new Error('Task receipt is unavailable.'), { code: 'task-receipt-unavailable' });
          if (mapping.failureReason) throw Object.assign(new Error('The dispatched input failed.'), { code: mapping.failureReason, requestId: mapping.requestId });
          if (mapping.receipt) {
            keySettled.set(key, true);
            if (!positions[cursorIndex]?.delivered) {
              const receiptBody = store.storedReportBody(effectiveKeyOwner, key, mapping.receipt.finalSubmissionId, keyOptions);
              const receiptMsg = receiptBody && !receiptBody.error ? receiptBody.body : undefined;
              events.push({ id: key + ':delivered:' + mapping.receipt.finalSubmissionId, taskKey: key, type: 'delivered', final: true, createdAt: mapping.receipt.deliveredAt,
                submissionId: mapping.receipt.finalSubmissionId,
                ...(receiptMsg !== undefined ? { message: compactText(receiptMsg, 4000), ...(receiptMsg.length > 4000 ? { truncated: true } : {}) } : {}),
                ...(mapping.receipt.release ? { tree: mapping.receipt.release } : {}),
                body: receiptBody && !receiptBody.error
                  ? reportBodyReference({ taskKey: key, submissionId: mapping.receipt.finalSubmissionId, body: receiptBody.body })
                  : undefined });
            }
            continue;
          }
          if (!record) throw Object.assign(new Error('Task receipt is unavailable.'), { code: 'task-receipt-unavailable' });
          if (!mapping.taskId) { keySettled.set(key, false); items.push({ name: record.name, state: 'queued', task: null }); continue; }
          const task = record.task?.taskId === mapping.taskId ? record.task : store.historyTask(mapping.agentId, mapping.taskId);
          if (!task) throw Object.assign(new Error('The original task is unavailable.'), { code: 'task-receipt-unavailable' });
          const answer = (task.answers ?? []).find(item => item.answerId === mapping.requestId);
          if (answer?.undelivered) throw Object.assign(new Error('The answer was not delivered.'), { code: answer.undelivered, requestId: mapping.requestId });
          const dispatch = (task.dispatches ?? []).find(item => item.requestId === mapping.requestId);
          if (dispatch?.state === 'failed' && dispatch.accepted !== true) {
            throw Object.assign(new Error('The dispatched task failed to send.'), { code: dispatch.failure?.code ?? dispatch.error?.code ?? 'dispatch-failed', requestId: mapping.requestId, detail: dispatch.failure ?? dispatch.error });
          }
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
          const expired = store.expiredQuestionIds(taskRecord);
          items.push(waitItem(withoutExpiredQuestions(taskRecord, expired), key,
            latestReport?.id ? exactBody(bareReportId(latestReport.id)) : undefined));
          const pullRound = ownsDelivery(owner, record, mapping.taskId);
          if (pullRound) rounds.push(mapping);
          const headlessReady = cliPull
            ? pullRound && cliHeadlessFinal(record)
            : unblockedHeadlessFinal(record);
          const legacyFinal = legacyAntigravity && pullRound ? allTaskSubmissions.find(row => row.final) : undefined;
          const legacyReadyId = legacyFinal && legacyAntigravityFinalReady(store, record, legacyFinal, allTaskSubmissions)
            ? legacyFinal.id : undefined;
          for (let index = 0; index < submissions.length; index++) {
            const submission = submissions[index];
            if (submission.delivery?.silent) continue;
            if (submission.kind === 'ask' && expired.has(submissionRef(submission.id))) continue;
            const bodyText = submission.kind === 'report' ? exactBody(submission.id) : undefined;
            const message = bodyText ?? submission.message;
            const reportForSubmission = (task.reports ?? []).find(report =>
              sameReportId(report.id, submission.id) || report.sharedSubmission === submission.id);
            const waitingForRelease = submission.final === true
              && !['delivered', 'blocked', 'pull_ready'].includes(submission.delivery?.state)
              && !headlessReady && submission.id !== legacyReadyId
              && (!reportForSubmission || !finalReportReady(reportForSubmission));
            const eventId = key + ':submission:' + submission.id;
            eventOffsets.set(eventId, (position.count ?? 0) + index + 1);
            const evt = { id: eventId, taskKey: key, name: record.name,
              ...(record.role ? { role: record.role } : {}),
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
            const submissionId = typeof report.id === 'string' ? report.id : undefined;
            const bodyText = submissionId ? exactBody(submissionId) : undefined;
            const message = bodyText ?? report.message;
            const waitingForRelease = report.final === true && !headlessReady && !finalReportReady(report);
            const eventId = key + ':report:' + (report.id ?? index);
            events.push({ id: eventId, taskKey: key, name: record.name,
              ...(record.role ? { role: record.role } : {}),
              type: report.final ? 'final' : 'report', source: 'task-report',
              message: compactText(message, 4000),
              ...(typeof message === 'string' && message.length > 4000 ? { truncated: true } : {}),
              delivery: report.delivery?.state ?? 'pending',
              ...(report.delivery?.error ? { error: report.delivery.error } : {}),
              ...(report.delivery?.treeRelease ? { tree: report.delivery.treeRelease } : {}),
              ...(submissionId && bodyText !== undefined ? { body: reportBodyReference({ taskKey: key, submissionId, body: bodyText }) } : {}),
              ...(waitingForRelease ? { pendingRelease: true, advance: false } : {}),
              final: report.final === true, createdAt: report.createdAt });
            if (!waitingForRelease && submissionId && pullRound && report.delivery?.state !== 'blocked') {
              pullDeliveries.push({ eventId, mapping, submissionId, kind: 'report', final: report.final === true, taskReport: true });
            }
          }
          // Old rosters may have only the last observation; read it without a write.
          const nativeQuestions = task === record.task ? captureNativeQuestionHistory(taskRecord) : (task.nativeQuestions ?? []);
          for (let index = position.nativeCount ?? 0; index < nativeQuestions.length; index++) {
            const question = nativeQuestions[index];
            if (expired.has(question.id)) continue;
            const eventId = key + ':native:' + question.id;
            eventOffsets.set(eventId, index + 1);
            events.push({ id: eventId, taskKey: key, name: record.name,
              ...(record.role ? { role: record.role } : {}),
              type: 'question', source: 'native', message: compactText(question.message, 4000), createdAt: question.createdAt });
          }
          const state = task === record.task ? terminalRound(record) : (['completed', 'failed', 'cancelled'].includes(task?.state) ? task.state : undefined);
          const heldFailure = extra?.contract === '2.6' && state === 'failed' && task === record.task
            && hasRunningDescendants(store, record);
          if (state && !heldFailure && !positions[cursorIndex]?.terminal) events.push({ id: key + ':terminal:' + state, taskKey: key, name: record.name, type: state, source: 'task', ...((task === record.task ? record.error ?? task.cancelError : task.error ?? task.cancelError) ? { reason: task === record.task ? record.error ?? task.cancelError : task.error ?? task.cancelError } : {}), createdAt: task?.finishedAt });

          const hasFinalSubmission = allTaskSubmissions.some(s => s.kind === 'report' && s.final === true
            && (headlessReady || s.id === legacyReadyId || ['delivered', 'blocked', 'pull_ready'].includes(s.delivery?.state)
              || finalReportReady((task.reports ?? []).find(r => sameReportId(r.id, s.id) || r.sharedSubmission === s.id))));
          const hasFinalTaskReport = reports.some(r => r.final === true && (headlessReady || finalReportReady(r)));
          const withheldFinal = state === 'completed' && !hasFinalSubmission && !hasFinalTaskReport
            && (allTaskSubmissions.some(submission => submission.final) || reports.some(report => report.final));
          keySettled.set(key, !heldFailure && Boolean(state || hasFinalSubmission || hasFinalTaskReport)
            && !(allowExtendedTimeout && withheldFinal));
        }
        let candidatePositions = { ...positions };
        const batch = []; let size = 0;
        for (const event of events) {
          const length = JSON.stringify(event).length;
          if (batch.length && size + length > 20000) break;
          const index = keyIndexes.get(event.taskKey);
          const position = { ...(candidatePositions[index] ?? initialPositions.get(index) ?? { count: 0, reportCount: 0, nativeCount: 0 }) };
          if (event.advance !== false) {
            if (event.type === 'delivered') position.delivered = true;
            else if (['completed', 'failed', 'cancelled'].includes(event.type)) position.terminal = true;
            else if (event.source === 'native') position.nativeCount = eventOffsets.get(event.id);
            else if (event.source === 'task-report') position.reportCount = (position.reportCount ?? 0) + 1;
            else position.count = eventOffsets.get(event.id) ?? position.count + 1;
          }
          const nextPositions = { ...candidatePositions, [index]: position };
          if (cursor(nextPositions).length > 20000 && batch.length) break;
          if (cursor(nextPositions).length > 20000) throw Object.assign(new Error('Wait cursor exceeds its size limit; select fewer tasks.'), { code: 'wait-cursor-limit' });
          candidatePositions = nextPositions;
          batch.push(event); size += length;
        }
        const timedOut = Date.now() >= deadline;
        const hasBarrierBreaker = events.some(e => e.type === 'question' || e.type === 'failed' || e.type === 'cancelled');
        const allTasksSettled = selection.length > 0 && selection.every(k => keySettled.get(k) === true);
        const barrierSatisfied = barrier === 'all'
          ? (hasBarrierBreaker || allTasksSettled)
          : batch.length > 0;
        const answerReady = answerBinding && store.parentAnswers(answerBinding).length > 0;
        if (barrierSatisfied || timedOut || notListed.size || !selection.length || answerReady) {
          positions = candidatePositions;
          const options = answerBinding ? { answerBinding, prepare: () => {} } : undefined;
          let result;
          if (batch.length) {
            const returnedIds = new Set(batch.filter(e => e.advance !== false).map(e => e.id));
            result = acknowledgeBatch(owner, pullDeliveries.filter(d => returnedIds.has(d.eventId)), batch, pullOwnerId, rounds, options);
            if (cliPull) {
              for (const event of batch) {
                if (event.type === 'final' && returnedIds.has(event.id)) {
                  positions[keyIndexes.get(event.taskKey)].delivered = true;
                }
              }
            }
          } else result = acknowledgeBatch(owner, [], batch, pullOwnerId, rounds, options);
          const parentAnswers = result?.parentAnswers ?? [];
          if (answerReady && !parentAnswers.length && !batch.length && !timedOut && selection.length && !notListed.size) continue;
          return {
            items,
            notListed: [...notListed],
            events: batch,
            ...(answerBinding ? { parentAnswers } : {}),
            nextCursor: cursor(),
            reason: parentAnswers.length || (batch.length && (barrierSatisfied || barrier === 'any'))
              ? 'event' : notListed.size ? 'not-listed' : timedOut ? 'timeout' : 'empty',
            timedOut: timedOut && !barrierSatisfied && !parentAnswers.length,
          };
        }
        const current = pending;
        if (Number.isFinite(deadline)) timer = setTimeout(notify, Math.max(0, deadline - Date.now()));
        await current;
        clearTimeout(timer); timer = undefined;
      }
    } finally { clearTimeout(timer); signal?.removeEventListener('abort', notify); unsubscribe(); }
  }

  /** Retrieve one report body by owner, task key and submission identity. */
  async function entryReadReport({ taskKey, submissionId, offset, limit } = {}, extra) {
    const current = extra?.contract === '2.6';
    if (typeof taskKey !== 'string' || !taskKey) throw Object.assign(new Error('A task key is required.'), { code: 'invalid-task-key' });
    if ((!current || submissionId !== undefined) && (typeof submissionId !== 'string' || !submissionId)) {
      throw Object.assign(new Error('A submission ID is required.'), { code: 'invalid-submission-id' });
    }
    const owner = await queryContext(extra);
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
      if (mapping && ownsDelivery(owner, record, mapping.taskId)) {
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
