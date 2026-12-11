import {
  dispatchExpired, targetOf, NATIVE_ANSWER_REFUSALS, terminalRound, onceAwaitingCleanup, uid, now, safeError,
  normalizeTarget, effectiveTrustedCaller, assertName,
  isHeadlessCli, publicResult, textMessage, requireWritableTarget, ACTIVE, compactText,
  terminalNotice, MISSING_THREAD_CODE, ownedTree, attributedChanges, treeCoverage, publicTree,
  sumTwoUsages, assertMemberPath,
} from './scoped-projections.mjs';
import { submissionRef } from './roster-store.mjs';
import { finalReportReady } from './report-delivery.mjs';
import { actualModelName } from './model-selection.mjs';
import {
  fullSha, worktreeError, createWorktree, withWorktreeLock, preflightWorktree,
  verifyRunDirectory, worktreePathKey, inheritedWorktreeAnchor,
} from './worktree-guard.mjs';
import { normalizeProxySpec } from './cli-proxy.mjs';
import { TEAM_RESTORE_CREATION, callingThread } from './calling-context.mjs';
import { authorizeManagedTool, MEMBER_NAME_IN_USE_MESSAGE, mergeRunTaskDefaults,
  resolveRunDirectory, verifyManagedCaller } from './managed-cli-policy.mjs';
import { DEFAULT_TARGET, hostLabel, isTargetDisabled, TARGET_LABELS } from './agent-backend.mjs';
import { matchPreset } from './config.mjs';
import { inputWakeCursor } from './scoped-wait.mjs';
import { CURRENT_SURFACE, LEGACY_SURFACE, ONCE_PREFIX, isWakeConversationId, priorities } from './tool-contract.mjs';
import {
  assertFolderName, createTeamDirectory, isFolderName, memberNameCandidates, releaseMemberFolder, releaseTeamDirectory,
  reserveMemberFolder, resolveProjectRoot, sameTeamRoot,
} from './team-folders.mjs';

const preflightBinding = Symbol('run workdir preflight');
const initialMessage = Symbol('run initial message');
const runAssignment = Symbol('run assignment');
// Only the service sets a member's team folder: removing the member deletes it.
const teamFolderBinding = Symbol('run team folder');

// Members stay until they are deleted. "once:" in front of a name makes the member
// one-shot: it is reclaimed when the round it is given ends.
export function splitOnceName(name) {
  const match = typeof name === 'string' ? ONCE_PREFIX.exec(name) : null;
  return match ? { name: name.slice(match[0].length), once: true } : { name, once: false };
}

export function createScopedInput({
  store, backendFor, roundMovedOn, dispatchRefused, expireInput, saveDispatch, rootTurnFor,
  activeTurnSelection, sendDispatch, pendingIn, negotiateTree, checkHost, observe, ensureWorker,
  effortReceipt, hasModelRequest, context, queryContext, resolveTeamRootOwnerId,
  config, ensureTargetBackend, resolveRequestedPin, nameModelPin, prepare, normalizeRequestedMode,
  saveSupplementReceipt, retainMissingTreeFailure, drainSubmissions, settleDelivery, notifyFailure,
  requireSettledSubmissions, abandonPreviousDelivery, blockUndelivered, urgentSend, modeUnsupported,
  assertExplicitSelectionForRunning, supplementReceipt, drainSupplements, selectionRequest,
  invalidateRelease, withName, named, callSendUnkeyed, callCreate, callSend, capacityWatermarks,
  teamForOwner, visibleRecords,
}) {
  function runReceipt(record, result, extra) {
    if (extra?.contract !== '2.6' || !record) return {};
    const selection = record.task?.modelSelection;
    const model = result.actualModel ?? actualModelName(selection) ?? actualModelName(record.modelPin);
    const effort = result.actualEffort ?? selection?.reasoningEffort ?? record.modelPin?.reasoningEffort;
    const spec = [targetOf(record), model && (effort ? `${model} (${effort})` : model)].filter(Boolean).join(' · ');
    return { spec };
  }

  function shortWakeCmd(owner) {
    if (owner?.source !== 'claude-desktop') return 'fac-wait';
    const native = owner.nativeSessionId?.toLowerCase();
    if (!native || !isWakeConversationId(native)) return undefined;
    const others = store.listOwners().filter(other => other.ownerId !== owner.ownerId);
    for (let length = 8; length <= native.length; length++) {
      const prefix = native.slice(0, length);
      if (others.every(other => [other.nativeSessionId, other.conversationId, other.threadId, other.ownerId?.replace(/^owner-/, '')]
        .every(value => !value?.toLowerCase().startsWith(prefix)))) return `fac-wait -c ${prefix}`;
    }
    return `fac-wait -c ${native}`;
  }

  function buildWakeCmd(owner, taskKeys, { batch = false, surface, after, extra } = {}) {
    const keys = Array.isArray(taskKeys) ? taskKeys : [taskKeys];
    if (!keys.length || keys.some(key => typeof key !== 'string' || !/^[a-f0-9][a-f0-9-]{0,127}$/i.test(key))) return undefined;
    if (extra?.contract === '2.6') return shortWakeCmd(owner);
    const conv = owner?.callerAgentId ? owner.ownerId : owner?.source === 'antigravity'
      ? owner.conversationId
      : (owner?.source === 'codex-desktop' ? owner.threadId : (owner?.ownerId ?? owner?.nativeSessionId));
    if (conv != null && !isWakeConversationId(conv)) return undefined;
    let cursor;
    if (after) {
      try { cursor = inputWakeCursor(store, owner, resolveTeamRootOwnerId(owner, extra), keys); }
      catch { return undefined; } // The optional command must not mask a durable input receipt.
    }
    if (cursor && !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(cursor)) return undefined;
    const modern = surface === CURRENT_SURFACE || Boolean(cursor);
    if (after === 'required' && !cursor) return undefined;
    const convArg = conv ? ` --conv "${conv}"` : '';
    const barrierArg = batch || keys.length > 1 ? ' --barrier all' : '';
    const afterArg = cursor ? ` --after "${cursor}"` : '';
    return `fac-wait${convArg} ${modern ? '--task-keys' : '--keys'} "${keys.join(',')}"${modern ? ' --follow-chain' : ''}${barrierArg}${afterArg}`;
  }

  function confirmedAnswer(record, answer) {
    const receipt = store.backendState(record.agentId)?.answers?.[answer.answerId];
    const ids = receipt?.consumedQuestionIds;
    const expected = answer.questionIdsSeen;
    return Array.isArray(ids) && ids.length && (!receipt.taskId || receipt.taskId === record.task.taskId)
      && Array.isArray(expected) && ids.length === expected.length && expected.every(id => ids.includes(id)) ? receipt : undefined;
  }

  function recoverLegacyAnswer(record, answer) {
    const confirmed = confirmedAnswer(record, answer);
    if (confirmed) Object.assign(answer, { questionIds: confirmed.consumedQuestionIds,
      continuation: confirmed.continuation ?? `Parent answer:\n${answer.message}\nContinue the same task.`,
      ...(confirmed.nativeAnswered ? { dispatched: true, nativeAnswered: true, accepted: true } : {}) });
    else Object.assign(answer, { dispatched: true, undelivered: "explicit-answer-required" });
    store.save(record);
  }

  async function resolveAnswer(record, answer, { questionIds } = {}) {
    if (answer.questionIds) return true;
    const backend = await backendFor(record);
    if (roundMovedOn(record)) throw dispatchRefused();
    const item = store.supplement(answer.answerId);
    if (item && dispatchExpired(item.created)) {
      expireInput(record, undefined, item);
      saveDispatch(record);
      return false;
    }
    let result;
    try {
      const canAnswer = () => {
        const latest = store.get(record.agentId);
        return !roundMovedOn(record, latest) && !latest.task.cancelRequested && (!item || !dispatchExpired(item.created));
      };
      result = confirmedAnswer(record, answer) ?? await backend.answer({ answerId: answer.answerId, message: answer.message,
        ...(Array.isArray(questionIds) && questionIds.length ? { questionIds } : {}),
        ...(targetOf(record) === 'codex-desktop' ? { canAnswer } : {}) });
    } catch (error) {
      if (targetOf(record) === 'codex-desktop' && NATIVE_ANSWER_REFUSALS.has(error.code)) {
        Object.assign(answer, { dispatched: true, undelivered: error.code });
        if (item) store.setSupplement(item.requestId, 'blocked', error.code);
        saveDispatch(record);
      }
      throw error;
    }
    if (result?.notSent === true || !result?.consumedQuestionIds?.length) {
      // A backend that found the named question gone (or found nothing pending at all)
      // is a settled no-send. A different question that appeared meanwhile is reported
      // as `question-changed` with its actual text; it was never given this answer.
      // Mark the intent so the scheduler never retries it, and let answerLocked
      // return the public receipt.
      const reported = Array.isArray(result?.pendingQuestions) ? result.pendingQuestions : undefined;
      const code = result?.notSent === true && reported?.length ? 'question-changed' : 'question-not-pending';
      Object.assign(answer, { dispatched: true, undelivered: code });
      if (item) store.setSupplement(item.requestId, 'blocked', code);
      saveDispatch(record);
      throw Object.assign(new Error(code === 'question-changed'
        ? 'The question this answer belonged to is no longer pending; a different question is pending now, so nothing was sent.'
        : 'This subagent has no unanswered question; nothing was sent.'),
      { code, notSent: true, ...(reported ? { pendingQuestions: reported } : {}) });
    }
    if (questionIds && (result.consumedQuestionIds.length !== questionIds.length
        || questionIds.some(id => !result.consumedQuestionIds.includes(id)))) {
      throw Object.assign(new Error("The backend did not confirm the selected question IDs."), { code: "question-changed" });
    }
    answer.questionIds = result.consumedQuestionIds;
    if (result.nativeAnswered === true) {
      answer.dispatched = true;
      answer.nativeAnswered = true;
      answer.delivery = 'answered';
      answer.accepted = true;
      // A native card reply lands in the turn that asked. Read that exact root turn
      // once so the receipt names it instead of leaving the caller to infer it.
      if (targetOf(record) === 'codex-desktop') {
        try {
          const root = await rootTurnFor(record);
          if (root.known && root.turnId) {
            answer.turnId = root.turnId;
            const active = activeTurnSelection(record, root);
            answer.actualEffort = active?.actualEffort ?? active?.reasoningEffort ?? null;
            answer.actualEffortSource = answer.actualEffort != null ? (active?.actualEffortSource ?? null) : null;
          }
        } catch { /* the answer already succeeded; its route stays as the card path */ }
      }
      if (record.observation?.questions) record.observation.questions = record.observation.questions.map(question =>
        answer.questionIds.includes(question.id) ? { ...question, state: 'answered' } : question);
    } else {
      answer.continuation = result.continuation ?? `上级回答：\n${answer.message}\n请继续完成原任务。`;
      if (result.nativeFallback === true) answer.nativeFallback = true;
    }
    saveDispatch(record);
    return true;
  }

  // A headless CLI turn owns its session until it exits and reads the answer on
  // the next turn. A Codex Desktop
  // helper keeps working after its question is recorded: its answer is sent at once
  // and the adapter steers it into the turn that is still running.
  const answersMidTurn = record => targetOf(record) === 'codex-desktop';

  /**
   * Send every resolved answer that has not gone out yet, joined into one input. The
   * last answer intent owns the selection frozen for that dispatch; an answer recorded
   * before the field existed keeps the old live-pin fallback.
   * @returns {Promise<object|undefined>} The dispatch, or undefined when nothing was due.
   */
  async function dispatchAnswers(record, view) {
    const task = record.task;
    if (task.cancelRequested) return undefined;
    const ready = [];
    let expired = false;
    let queuedAnswer;
    for (const answer of task.answers ?? []) {
      if (answer.dispatched || !answer.questionIds) continue;
      const item = store.supplement(answer.answerId);
      const created = item?.created ?? answer.created;
      if (created && dispatchExpired(created)) {
        // The original input is already six hours old. There is no native write for a
        // never-dispatched continuation, so nothing can be accepted; record the age as
        // a settled blocked input instead of writing it or holding the final forever.
        const placeholder = { requestId: item?.requestId ?? answer.answerId, kind: 'answer',
          answerIds: [...answer.questionIds], state: 'unknown', accepted: false,
          startedAt: created, requestedAt: created };
        task.dispatches.push(placeholder);
        expireInput(record, placeholder, item);
        placeholder.state = 'unknown';
        Object.assign(answer, { dispatched: true, undelivered: 'dispatch-expired', delivery: 'unknown' });
        expired = true;
        continue;
      }
      // A supplement used as an answer keeps its original request ID and
      // enqueue time all the way to the adapter's last send check.
      if (item) {
        if (!ready.length) { ready.push(answer); queuedAnswer = item; }
        break;
      }
      ready.push(answer);
    }
    if (expired) saveDispatch(record);
    if (!ready.length) return undefined;
    const last = ready.at(-1);
    const frozen = Object.prototype.hasOwnProperty.call(last, 'modelSelection')
      ? { model: last.modelSelection, freezeModel: true,
        selectionExplicit: last.selectionExplicit === true,
        ...(last.created ? { requestedAt: last.created } : {}) } : {};
    const priorState = record.state, priorTaskState = task.state;
    const requestId = queuedAnswer?.requestId ?? last.answerId;
    let dispatch;
    try {
      dispatch = await sendDispatch(record, ready.map(answer => answer.continuation).join('\n\n'), 'answer',
        ready.flatMap(answer => answer.questionIds), requestId, view,
        { ...frozen, nativeAnswerIds: ready.map(answer => answer.answerId) });
    } catch (error) {
      dispatch = task.dispatches.find(entry => entry.requestId === requestId);
      if (!answerDispatchFailed(dispatch)) throw error;
    }
    if (!dispatch) return undefined;
    if (answerDispatchFailed(dispatch) && !task.cancelRequested) {
      record.state = priorState;
      task.state = priorTaskState;
    }
    // The answer's own inspect row must carry the route the native write actually took.
    // A later poll cannot reconstruct which turn received the text from the name state.
    for (const answer of ready) {
      Object.assign(answer, {
        delivery: dispatch.accepted ? 'answered'
          : dispatch.delivery === 'unknown' ? 'unknown' : 'answer-pending',
        ...(dispatch.turnId ? { turnId: dispatch.turnId } : {}),
        ...(dispatch.afterTurnId ? { afterTurnId: dispatch.afterTurnId } : {}),
        accepted: dispatch.accepted === true,
      });
    }
    saveDispatch(record);
    return dispatch;
  }

  /**
   * The receipt for an answer whose question was consumed before it could be sent.
   * It is deliberately not an error: nothing was written, and the caller is told
   * which questions are pending now. A different pending question is never answered
   * with this text, which would otherwise cross from the old question to the new one.
   */
  function consumedAnswer(record, view, reason = 'question-not-pending') {
    return { name: record.name, answered: false, delivered: false, queued: false,
      state: record.state, reason, pendingQuestions: pendingIn(view).map(question => question.message),
      note: reason === 'question-changed'
        ? 'The question this answer belonged to is no longer pending; a different question is pending now, so nothing was sent.'
        : 'The question was already consumed or is no longer pending, so this answer was not sent.' };
  }

  const answerDispatchFailed = dispatch => ['failed', 'blocked'].includes(dispatch?.state) && dispatch.accepted !== true;
  const answerDispatchError = (record, answer, dispatch) => ({
    name: record.name, answered: false, state: record.state, answerId: answer.answerId,
    error: safeError(dispatch.failure ?? dispatch.error ?? { code: 'dispatch-failed', message: 'The answer could not be delivered.' }),
  });

  async function answerLocked(record, message, answerId, { questionIds, modelSelection } = {}) {
    if (!record.task || record.closed || record.task.cancelRequested) throw new Error('This subagent has no open task waiting for an answer.');
    // A finished round cannot be answered: its question is only information by then.
    if (terminalRound(record)) throw Object.assign(new Error('This subagent’s round has already ended, so the question is only information; the answer was not delivered.'),
      { code: 'round-finished', terminal: true });
    // Keep the pending state the caller could have seen before this call observes the
    // target. If that question is gone but another one is pending, the answer belongs
    // to the old question and must not consume the new one.
    const seenPending = pendingIn(record.observation);
    await negotiateTree(record);
    await checkHost(record);
    const view = await observe(record);
    const pending = pendingIn(view);
    const existing = answerId && (record.task.answers ?? []).find(answer => answer.answerId === answerId);
    if (existing && (!existing.explicit || existing.message !== message
        || (questionIds && (questionIds.length !== existing.questionIdsSeen?.length
          || !questionIds.every(id => existing.questionIdsSeen.includes(id)))))) {
      return consumedAnswer(record, view, "question-changed");
    }
    if (existing?.questionIds) {
      const dispatch = record.task.dispatches?.findLast(dispatch => dispatch.kind === 'answer'
        && (dispatch.requestId === existing.answerId || existing.questionIds.some(id => dispatch.answerIds?.includes(id))));
      if (answerDispatchFailed(dispatch)) return answerDispatchError(record, existing, dispatch);
      return { name: record.name, answered: true, state: record.state, questionIds: existing.questionIds,
        answerId: existing.answerId, ...(existing.nativeAnswered ? { delivery: "native-question" } : {}) };
    }
    const ordered = store.submissionsInOrder(record.agentId, record.task.taskId)
      .filter(item => item.kind === "ask").map(item => submissionRef(item.id));
    const selected = existing?.questionIdsSeen ?? questionIds ?? [ordered.find(id => pending.some(question => question.id === id))
      ?? (seenPending[0]?.id ?? pending[0]?.id)].filter(Boolean);
    const noSend = (reason, actual) => consumedAnswer(record, actual, reason);
    if (!pending.length && !(existing && confirmedAnswer(record, existing))) return noSend("question-not-pending", view);
    if ((!selected.length || !selected.every(id => pending.some(question => question.id === id)))
        && !(existing && confirmedAnswer(record, existing))) return noSend("question-changed", view);
    record.task.answers ??= [];
    const answer = existing ?? { answerId: answerId ?? uid("answer"), message, dispatched: false, explicit: true,
      questionIdsSeen: selected, created: now(), modelSelection: modelSelection ? { ...modelSelection } : null };
    if (!existing) record.task.answers.push(answer);
    if (!store.saveAnswerWithTaskKey(record, answer.answerId)) throw dispatchRefused();
    try {
      if (!(await resolveAnswer(record, answer, { questionIds: answer.questionIdsSeen }))) {
        return { name: record.name, answered: false, state: record.state, error: safeError(dispatchRefused('dispatch-expired')) };
      }
    } catch (error) {
      // The backend may lose the same race after the preflight: its question was
      // consumed between observe() and the native write. That is a settled no-send,
      // not a failed answer, so keep its intent from being retried and report it.
      if (error?.code === 'question-not-pending' || error?.code === 'question-changed'
          || error?.code === 'native-question-not-pending') {
        if (!answer.questionIds && !answer.dispatched) {
          Object.assign(answer, { dispatched: true, undelivered: error.code });
          saveDispatch(record);
        }
        // The preflight page still showed the question the backend just refused.
        // Prefer the bridge's own actual pending list; otherwise read once more so
        // pendingQuestions describes the actual state, not that stale page. A failed
        // read means no pending question is provable.
        let actual;
        if (Array.isArray(error.pendingQuestions)) {
          actual = { questions: error.pendingQuestions.map((message, index) => ({
            id: `pending-${index}`, message, state: 'pending' })) };
        } else {
          actual = { questions: [] };
          try { actual = await observe(record); } catch { /* keep the empty state */ }
        }
        return consumedAnswer(record, actual,
          error.code === 'question-changed' ? 'question-changed' : 'question-not-pending');
      }
      if (error?.notSent !== true && !NATIVE_ANSWER_REFUSALS.has(error.code)) {
        record.error = safeError(error); saveDispatch(record); await ensureWorker(record);
      }
      throw error;
    }
    // A final report seals its task: the helper has finished and reads nothing more.
    // An answer that comes after it still closes the question, which releases the held
    // report, but it is never written into the conversation, and the caller is told
    // exactly that instead of "resuming".
    if (!answer.nativeAnswered && [...(record.task.reports ?? []), ...(view.reports ?? [])].some(report => report.final === true)) {
      answer.dispatched = true; answer.undelivered = 'final-submitted';
      store.save(record);
      await ensureWorker(record, { wake: true });
      return { name: record.name, answered: false, state: record.state, answerId: answer.answerId,
        error: { code: 'answer-not-delivered', message: `“${record.name}” had already submitted its final report, so this answer was not delivered. The final report is released to you now; if the work should continue, assign it again with FAC_run.` } };
    }
    if (isHeadlessCli(targetOf(record)) && !answer.nativeAnswered && view.running === false
        && pending.every(question => answer.questionIds?.includes(question.id))) {
      const dispatch = await dispatchAnswers(record, view);
      if (answerDispatchFailed(dispatch)) {
        await ensureWorker(record, { wake: true });
        return answerDispatchError(record, answer, dispatch);
      }
    }
    record.state = 'running'; record.task.state = 'running'; store.save(record);
    await ensureWorker(record, { wake: true });
    return { name: record.name, answered: true, state: 'resuming', answerId: answer.answerId, questionIds: answer.questionIds,
      ...(answer.nativeAnswered ? { delivery: 'native-question', ...(answer.turnId ? { turnId: answer.turnId } : {}) } : answer.nativeFallback ? { delivery: 'continuation-queued' } : {}),
      ...effortReceipt(answer.modelSelection, answer.actualEffort ?? null, undefined, answer.actualEffortSource),
      actualModel: actualModelName(answer.modelSelection) ?? actualModelName(record.model) };
  }

  function verifyRunCaller(caller) {
    if (caller?.source !== 'managed-cli') return undefined;
    return verifyManagedCaller(store, { agentId: caller.parentAgentId, taskId: caller.callerTaskId,
      requestId: caller.callerRequestId, target: caller.target, ownerId: caller.ownerId,
      workspace: caller.workspace });
  }

  function newMemberRunSpec(assignedName, spec) {
    const presets = config.presets ?? {};
    const prefixes = Object.keys(presets);
    const matched = matchPreset(assignedName, presets);
    const preset = matched?.preset ?? {};
    const resolved = { ...spec };
    for (const field of ['target', 'model', 'effort', 'lifetime']) {
      if (resolved[field] === undefined) resolved[field] = preset[field];
    }
    if (resolved.presetPrompt === undefined && typeof preset.prompt === 'string' && preset.prompt.trim()) {
      resolved.presetPrompt = preset.prompt.trim();
    }
    if (resolved.workspaceMode === undefined && preset.worktree !== undefined) {
      resolved.workspaceMode = preset.worktree ? 'worktree' : 'inherit';
    }
    if (resolved.target === undefined && isTargetDisabled(DEFAULT_TARGET, config)) {
      const hint = prefixes.length ? ` Configured preset prefixes: ${prefixes.join(', ')}.` : '';
      throw worktreeError('target-required', `The default target ${DEFAULT_TARGET} is disabled. Provide target for a new member.${hint}`);
    }
    return resolved;
  }

  function checkRunBinding(existing, { target, baseSha, workspaceMode }) {
    const wanted = target !== undefined ? normalizeTarget(target) : undefined;
    if (wanted !== undefined && wanted !== targetOf(existing)) {
      throw Object.assign(new Error(`The name “${existing.name}” is already bound to ${hostLabel(existing)}; it cannot run on ${TARGET_LABELS[wanted]}. Omit target to continue this name, or use another name.`), { code: 'target-conflict' });
    }
    if (baseSha !== undefined && existing.worktreeBaseHead?.toLowerCase() !== baseSha.toLowerCase()) {
      throw worktreeError('worktree-base-conflict', 'An existing name cannot change its worktree base.');
    }
    if (workspaceMode !== undefined && workspaceMode !== (existing.workspaceMode ?? 'inherit')) {
      throw worktreeError('worktree-binding-changed', 'An existing name cannot change its workspace mode.');
    }
  }

  async function preflightRunWorkspace(owner, parent, { workdir, workspaceMode, baseSha }, existing) {
    if (workspaceMode !== undefined && !['inherit', 'worktree'].includes(workspaceMode)) {
      throw worktreeError('invalid-workspace-mode', 'workspaceMode must be "inherit" or "worktree".');
    }
    const authority = parent ? parent.workspace : owner.workspace ?? config.workspace;
    const directory = workdir !== undefined ? resolveRunDirectory(authority, workdir) : undefined;
    if (existing) {
      if (directory && worktreePathKey(directory.source) !== worktreePathKey(
        resolveRunDirectory(existing.callerWorkspace ?? existing.workspace, '.').source)) {
        throw worktreeError('worktree-binding-changed', 'An existing name cannot change its workdir.');
      }
      if (existing.workdirBinding) {
        const binding = existing.workdirBinding;
        const directParent = binding.parentAgentId && store.get(binding.parentAgentId);
        if ((existing.parentAgentId ?? null) !== binding.parentAgentId
            || (binding.parentAgentId && (!directParent || directParent.closed))) {
          throw worktreeError('worktree-binding-changed', 'The original direct parent changed.');
        }
        await verifyRunDirectory(binding, binding.parentAgentId ? directParent.workspace
          : store.owner(existing.ownerId)?.workspace ?? (existing.ownerId === owner.ownerId ? authority : undefined), directParent);
      }
      return;
    }
    const isolation = workspaceMode === 'worktree' && await preflightWorktree(directory?.source ?? authority, baseSha, {
      workspaceAnchor: parent?.repoRoot ?? parent?.workspaceAnchor, directory, parent,
    });
    if (!directory) return;
    return { ...directory, parentAgentId: parent?.agentId ?? null,
      ...(isolation ? { checkout: isolation.checkout, base: isolation.base, subdir: isolation.subdir } : {}) };
  }

  async function entryCreate({ name, priority, lifetime = 'persistent', target, model, effort, presetPrompt, worktree, workdir, baseSha, workspaceMode, workspace_mode, proxy, _revivedSessionId, _revivedFrom, _revivedSettings, [initialMessage]: dispatchMessage, [preflightBinding]: preparedBinding,
    [teamFolderBinding]: folderBinding } = {}, extra) {
    const restoration = extra?.[TEAM_RESTORE_CREATION];
    const boardRoute = restoration?.boardRoute;
    if (!boardRoute) store.assertIntakeOpen();
    const caller = effectiveTrustedCaller(extra);
    const verified = verifyRunCaller(caller);
    if (restoration && caller?.source === 'managed-cli') {
      throw worktreeError('permission-denied', 'A managed dispatch cannot substitute archived owner authority.');
    }
    const chosenName = assertName(name);
    if (chosenName.includes("/")) throw worktreeError("invalid-name", "Use a member name without slashes for a new member.");
    const resolvedWorkspaceMode = workspaceMode ?? workspace_mode ?? (worktree === true ? 'worktree' : worktree === false ? 'inherit' : 'inherit');
    if (!['inherit', 'worktree'].includes(resolvedWorkspaceMode)) {
      throw Object.assign(new Error('workspaceMode must be "inherit" or "worktree".'), { code: 'invalid-workspace-mode' });
    }
    if (boardRoute && resolvedWorkspaceMode !== 'inherit') {
      throw worktreeError('board-route-stale', 'A pending board route can only revive its archived workspace binding.');
    }
    if (baseSha !== undefined && (resolvedWorkspaceMode !== 'worktree' || !fullSha(baseSha))) {
      throw worktreeError('invalid-base-sha', 'baseSha requires a worktree and a full hexadecimal commit SHA.');
    }
    if (!['once', 'persistent'].includes(lifetime)) throw new Error('lifetime must be once or persistent.');
    let normalizedProxyOverride;
    if (proxy !== undefined && proxy !== null && proxy !== '') {
      normalizeProxySpec(proxy);
      normalizedProxyOverride = typeof proxy === 'string' && /^\d{1,5}$/.test(proxy.trim())
        ? Number(proxy.trim()) : proxy;
    }
    const backendTarget = normalizeTarget(target);
    let owner = restoration ? store.owner(restoration.ownerId)
      : await (workdir === undefined ? context(extra) : queryContext(extra));
    if (!owner) throw worktreeError('permission-denied', 'The archived team owner no longer exists.');
    const restoreParent = restoration?.parentAgentId ? store.get(restoration.parentAgentId) : undefined;
    if (restoration?.parentAgentId && (!restoreParent || restoreParent.closed)) {
      throw worktreeError(restoreParent ? 'parent-closed' : 'parent-missing', 'The archived member has no open parent.');
    }
    const managedParent = verified && store.get(verified.callerAgentId);
    if (verified && !managedParent) {
      throw worktreeError('parent-missing', 'The managed parent session no longer exists.');
    }
    if (managedParent && (typeof managedParent.workspace !== 'string' || !managedParent.workspace)) {
      throw worktreeError('worktree-binding-changed', 'The managed parent session has no verified direct workspace.');
    }
    const expectedParent = managedParent && { agentId: verified.callerAgentId, ownerId: verified.ownerId,
      taskId: verified.callerTaskId, requestId: verified.callerRequestId, target: verified.target,
      workspace: managedParent.workspace };
    const parent = restoreParent ?? managedParent
      ?? (restoration || caller ? undefined : store.agentForCodexThread(callingThread(extra), { includeAutoClosed: true }));

    const agentId = uid('agent');
    const workspaceParent = restoreParent ?? managedParent;
    const baseWorkspace = workspaceParent?.workspace ?? owner.workspace ?? config.workspace;
    const workdirBinding = preparedBinding ?? (workdir === undefined ? undefined
      : await preflightRunWorkspace(owner, managedParent, { workdir, workspaceMode: resolvedWorkspaceMode, baseSha }));
    if (workdirBinding && !restoration) {
      owner = await context(extra);
      const currentParent = managedParent && store.get(managedParent.agentId);
      const authority = managedParent ? currentParent?.workspace : owner.workspace ?? config.workspace;
      if (authority !== workdirBinding.authority) {
        throw worktreeError('worktree-binding-changed', 'The direct caller workspace changed before creation.');
      }
      if (!workdirBinding.checkout) await verifyRunDirectory(workdirBinding, authority, currentParent);
    }
    const selectedWorkspace = workdirBinding?.source ?? baseWorkspace;
    const workspaceAnchor = workdirBinding ? undefined : workspaceParent?.repoRoot ?? workspaceParent?.workspaceAnchor
      ?? await inheritedWorktreeAnchor(baseWorkspace, workspaceParent);
    const inheritedAnchor = !workdirBinding ? workspaceAnchor
      : resolvedWorkspaceMode === 'inherit' && await inheritedWorktreeAnchor(selectedWorkspace, workspaceParent, workdirBinding);
    const isolated = resolvedWorkspaceMode === "worktree"
      ? await createWorktree(selectedWorkspace, chosenName.replace(/[^a-zA-Z0-9\u4e00-\u9fa5._-]+/g, "-")
        + "-" + agentId.slice(6, 14), workdirBinding?.base ?? baseSha, {
        workspaceAnchor, directory: workdirBinding, parent: managedParent, signal: extra?.signal,
      }) : undefined;
    const rollbackWorktree = async () => {
      if (!isolated) return;
      const { removeVerifiedWorktree } = await import('./scoped-worktree.mjs');
      return withWorktreeLock(isolated.repoRoot, () => removeVerifiedWorktree({ ...isolated, rootWorkspace: isolated.repoRoot }));
    };

    const effectivePresetPrompt = typeof presetPrompt === 'string' && presetPrompt.trim()
      ? presetPrompt.trim()
      : (typeof _revivedSettings?.presetPrompt === 'string' && _revivedSettings.presetPrompt.trim()
        ? _revivedSettings.presetPrompt.trim() : undefined);
    const record = {
      ...(priority === undefined ? {} : { priority }),
      agentId,
      ownerId: owner.ownerId,
      sessionId: uid('session-codex'),
      name: chosenName,
      lifetime,
      target: backendTarget,
      workspace: isolated?.workspace ?? selectedWorkspace,
      ...(effectivePresetPrompt ? { presetPrompt: effectivePresetPrompt } : {}),
      ...(folderBinding ? { team: folderBinding.team, teamDir: folderBinding.teamDir, teamFolder: folderBinding.teamFolder } : {}),
      ...(isolated ? { ...isolated, workspaceMode: "worktree", rootWorkspace: isolated.repoRoot } : {}),
      ...(workdirBinding ? { workdirBinding } : {}),
      ...(!isolated && inheritedAnchor ? { workspaceAnchor: inheritedAnchor } : {}),
      ...(_revivedFrom ? { revivedFrom: _revivedFrom } : {}),
      ...(normalizedProxyOverride !== undefined ? { proxyOverride: normalizedProxyOverride } : {}),
      ...(_revivedSettings?.modelPin ? { modelPin: _revivedSettings.modelPin } : {}),
      state: 'creating',
      createdAt: now(),
      updatedAt: now(),
      history: [],
      ...(parent ? { parentAgentId: parent.agentId } : {}),
    };
    const requireOpenParent = Boolean(parent);
    try {
      await ensureTargetBackend(record);
      // Verify explicit selections before the name becomes visible.
      if (hasModelRequest({ model, effort })) {
        const preview = await resolveRequestedPin(record, { model, effort });
        if (preview) {
          record.creationSelection = preview;
          if (model !== undefined || isHeadlessCli(backendTarget)) record.modelPin = nameModelPin(record, preview);
          else record.pendingEffort = effort;
        }
      }
      if (workdirBinding && !workdirBinding.checkout) {
        await verifyRunDirectory(workdirBinding, workdirBinding.authority, managedParent);
      }
      store.insert(record, { requireOpenParent, intake: true, boardRoute, ...(expectedParent ? { expectedParent } : {}) });
    } catch (error) {
      await rollbackWorktree();
      if (verified && error.code === 'name-in-use') {
        throw worktreeError('name-in-use', MEMBER_NAME_IN_USE_MESSAGE);
      }
      throw error;
    }
    if (extra) extra[Symbol.for('futureaide.feedbackDispatchScope')] = { agentId: record.agentId, taskId: null };
    return store.locked(record.agentId, async () => {
      if (!store.get(record.agentId)) throw new Error('This subagent was removed while it was being created.');
      try {
        await prepare(record);
        if (_revivedSessionId && isHeadlessCli(backendTarget)) {
          const currentNative = store.backendState(record.agentId) ?? { seq: 0, requests: {}, answers: {}, answered: [] };
          if (backendTarget === 'codex-cli') {
            store.saveBackendState(record.agentId, { ...currentNative, threadId: _revivedSessionId, started: true });
          } else if (backendTarget === 'claude-cli') {
            store.saveBackendState(record.agentId, { ...currentNative, sessionId: _revivedSessionId, started: true });
          } else if (backendTarget === 'agy-cli') {
            store.saveBackendState(record.agentId, { ...currentNative, conversationId: _revivedSessionId, started: true });
          }
        }
        const receipt = { ...publicResult(record), created: true, modelRequestsStarted: 0,
          // A creation receipt reports the resolved pin even when the target has
          // no session-level selection API yet; list/wait still report only an
          // observed actual model.
          actualModel: actualModelName(record.model) ?? actualModelName(record.modelPin) };
        return { ...receipt, ...runReceipt(record, receipt, extra),
          ...(extra?.contract === '2.6' ? { wakeCmd: shortWakeCmd(owner) } : {}) };
      } catch (error) {
        if (dispatchMessage !== undefined) {
          const requestId = uid('request');
          const failure = { ...safeError(error), requestId };
          const finishedAt = now();
          const failed = { ...record, state: 'failed', error: failure,
            task: { taskId: uid('task'), requestId, message: dispatchMessage, state: 'failed',
              startedAt: finishedAt, finishedAt, dispatches: [], answers: [], failure } };
          const assignment = { rootOwnerId: resolveTeamRootOwnerId(owner, extra), authorAgentId: parent?.agentId };
          if (!store.replaceTask(failed, record, undefined, { existingIntake: true, assignment })) throw error;
          const taskKey = store.taskKeyForRequest(failed.ownerId, requestId, failed.agentId);
          await notifyFailure(failed, 'failed', {}).catch(() => {});
          await ensureWorker(failed, { wake: true });
          return { ...publicResult(failed), created: false, taskKey, requestId,
            wakeCmd: buildWakeCmd(owner, taskKey, { extra }) };
        }
        const failedWhileDraining = boardRoute && store.intakeSealed();
        record.state = failedWhileDraining ? 'failed' : 'reconnecting';
        record.error = safeError(error);
        store.save(record);
        if (!failedWhileDraining) await ensureWorker(record);
        return { ...publicResult(record), created: false };
      }
    });
  }

  async function entrySendUnkeyed({ name, message, model, effort, mode, priority, defaultPriority, surface, requestId: inputId,
    [runAssignment]: assignmentOptions }, extra, setReceiptOwner) {
    store.assertIntakeOpen();
    textMessage(message);
    const requestedMode = normalizeRequestedMode(mode, surface);
    const modern = surface === 'v2.5';
    const priorityFor = record => priority ?? (defaultPriority !== undefined
      ? record.manualPriority ?? defaultPriority
      : requestedMode === 'urgent' ? 'high' : record.manualPriority ?? record.priority ?? 'normal');
    let request = { model, effort };
    let wantsSelection = hasModelRequest(request);
    const supplementStates = new Set(['running', 'awaiting_input', 'awaiting_report', 'reconnecting']);
    let enteredOperation = false;
    let assignment;
    const assignmentFor = owner => ({
      rootOwnerId: resolveTeamRootOwnerId(owner, extra),
      authorAgentId: owner.callerAgentId ?? (!effectiveTrustedCaller(extra)
        ? store.agentForCodexThread(callingThread(extra))?.agentId ?? null : null),
    });
    // What this call means on this target when the caller did not name a mode.
    // A headless CLI supplement is read between turns. Codex Desktop can
    // add an ordinary supplement to the live turn when one is running (= steer).
    const effectiveMode = (record, { answer = false, start = false } = {}) => {
      if (requestedMode) return requestedMode === 'urgent' ? 'steer' : requestedMode;
      if (answer || start) return 'steer';
      return modern || isHeadlessCli(targetOf(record)) ? 'queue' : 'steer';
    };
    const queued = (record, pin, extraReceipt = {}) => ({
      name: record.name, accepted: false, queued: true, state: record.state,
      requestId: extraReceipt.requestId,
      ...(extraReceipt.taskKey ? { taskKey: extraReceipt.taskKey } : {}),
      mode: extraReceipt.mode ?? 'steer',
      delivery: extraReceipt.delivery ?? 'local-pending',
      ...(extraReceipt.afterTurnId ? { afterTurnId: extraReceipt.afterTurnId } : {}),
      ...(extraReceipt.turnId ? { turnId: extraReceipt.turnId } : {}),
      // The receipt reports the full ID resolved for this input, not a stale
      // display value from before the pin changed.
      ...effortReceipt(pin),

      actualModel: actualModelName(pin) ?? actualModelName(record.model),
      ...(record.callbackBlocked ? { callbackError: { code: 'native-callback-unavailable', message: 'The desktop does not permit background reports to this native multi-agent v2 sub-agent.' } } : {}),
    });
    const queue = async (record, pin, { savePin = false, requestId = uid('request'), mode, selectionExplicit = false, afterTurnId } = {}) => {
      pin ??= await resolveRequestedPin(record, request);
      const update = savePin && Boolean(pin);
      const next = update ? { ...record, modelPin: nameModelPin(record, pin) } : record;
      const changed = store.enqueueSupplement(next, requestId, message, pin,
        { saveRecord: update, mode: mode ?? 'steer', selectionExplicit, priority: priorityFor(record), assignment });
      if (!changed) {
        throw Object.assign(new Error('The task changed, stopped or is no longer accepting supplements.'), { code: 'supplement-unavailable' });
      }
      if (update) Object.assign(record, next);
      const taskKey = store.taskKeyForRequest(record.ownerId, requestId, record.agentId);
      await ensureWorker(store.get(record.agentId) ?? record, { wake: true });
      const current = store.get(record.agentId) ?? record;
      const queuedMode = mode ?? 'steer';
      // A steer is never registered behind a turn. Only an explicit queue may carry
      // the afterTurnId it waits behind, even if a caller passes one by mistake.
      const waitTurnId = queuedMode === 'queue' ? afterTurnId : undefined;
      // A queue that the caller can already place behind a named turn persists that
      // route now, so the first inspect after this receipt says the same thing.
      if (waitTurnId) saveSupplementReceipt(requestId, 'queued', null,
        { delivery: 'after-current', afterTurnId: waitTurnId, mode: queuedMode,
          accepted: false, queued: true, selectionExplicit: selectionExplicit === true });
      return queued(current, pin,
        { requestId, taskKey, mode: queuedMode, delivery: waitTurnId ? 'after-current' : 'local-pending',
          ...(waitTurnId ? { afterTurnId: waitTurnId } : {}) });
    };
    const enqueueWithoutWait = async (record, { mode, afterTurnId } = {}) => {
      const fresh = store.get(record.agentId) ?? record;
      return queue(fresh, undefined, { mode, afterTurnId });
    };
    // Named so the busy retry below runs exactly this body against a fresh record.
    const operation = async (record, owner) => {
      assignment = assignmentFor(owner);
      enteredOperation = true;
      setReceiptOwner?.(owner);
      requireWritableTarget(record);
      const closing = ['cleaning', 'cleanup_failed', 'creating', 'supplement_blocked'];
      const closingError = () => new Error('This subagent is closing, has blocked supplements, or is not yet ready.');
      const closingMember = member => !member || member.closed || closing.includes(member.state)
        || (assignmentOptions && onceAwaitingCleanup(member));
      if (closingMember(record)) throw closingError();
      retainMissingTreeFailure(record);
      // A terminal row may still have a callback accepted by another process.
      // Fold it into that round before deciding whether this input is a new task.
      if (!ACTIVE.has(record.state) || terminalRound(record) || record.state === 'delivery_pending') {
        await drainSubmissions(record, { currentOnly: true, readOnDemand: true });
        if (closingMember(record)) throw closingError();
      }
      const finalError = () => new Error('The agent has submitted its final report; wait for delivery or explicitly delete the agent.');
      const refresh = () => {
        const latest = store.get(record.agentId);
        if (closingMember(latest)) throw closingError();
        record = latest;
      };
      const wasDeliveryPending = record.state === 'delivery_pending';
      const stopped = Boolean(terminalRound(record));
      const finals = record.task?.reports?.filter(report => report.final && !report.failure) ?? [];
      if (!stopped && finals.some(report => !finalReportReady(report))) throw finalError();
      const previousEnded = Boolean(record.task && (wasDeliveryPending || stopped || record.state === 'idle'));
      if (wasDeliveryPending || (assignmentOptions && previousEnded)) {
        await settleDelivery(record);
        refresh();
      }
      if (assignmentOptions && previousEnded) {
        if (!terminalRound(record) && !['idle', 'delivery_pending'].includes(record.state)) throw finalError();
        const abandoned = abandonPreviousDelivery(record, closingError);
        if (abandoned) await settleDelivery(abandoned);
        refresh();
      } else if (!assignmentOptions && wasDeliveryPending) {
        await requireSettledSubmissions(record);
        if (record.state === 'delivery_pending') {
          for (const report of record.task.reports ?? []) {
            if (!terminalNotice(report.delivery)) blockUndelivered(report.delivery, 'unconfirmed',
              'A new task was assigned before this report’s delivery was confirmed. Its body is kept.');
          }
          await settleDelivery(record);
          refresh();
        }
      }
      if (!record.created) throw new Error('This subagent is still connecting; check its list status before sending a task.');

      const prior = (wasDeliveryPending || (assignmentOptions && previousEnded))
        && (record.task.reports?.findLast(report => report.final && !report.failure)
          ?? record.task.reports?.findLast(report => !report.failure));
      const previousReport = prior ? {
        delivered: prior.delivery?.state === 'delivered', summary: compactText(prior.message, 299),
      } : undefined;
      const stoppedTask = Boolean(terminalRound(record) || (assignmentOptions && previousEnded));
      if (!ACTIVE.has(record.state) || stoppedTask) await requireSettledSubmissions(record);
      if (!assignmentOptions) {
        const pendingReports = (record.task?.reports ?? []).filter(report => !terminalNotice(report.delivery));
        if ((stoppedTask && pendingReports.length) || (record.state === 'idle'
          && pendingReports.some(report => report.id?.startsWith('submission:')))) {
          await ensureWorker(record, { wake: true });
          throw new Error('Wait for this task’s submitted reports before reusing the name.');
        }
      }
      if (record.state !== 'idle' && !stoppedTask && finals.length) throw finalError();
      const target = targetOf(record);
      if (record.worktreeMerge) throw worktreeError("worktree-busy", "Finish the worktree merge before assigning another turn.");
      const activeTask = record.task && !stoppedTask && ACTIVE.has(record.state);
      // Decide on the locked record before changing lifetime, resuming a question or preempting.
      if (activeTask && assignmentOptions?.ifIdle) {
        throw Object.assign(new Error('The current task is still active. Wait for its receipt, or answer its open question with FAC_answer.'),
          { code: 'member-active' });
      }
      if (activeTask && assignmentOptions?.lifetime && record.lifetime !== assignmentOptions.lifetime) {
        record.lifetime = assignmentOptions.lifetime;
        if (!store.save(record)) throw dispatchRefused();
      }
      if (requestedMode === 'urgent' && activeTask) {
        if (isHeadlessCli(target)) {
          const pin = await resolveRequestedPin(record, request);
          return urgentSend(record, owner, extra, { message, pin, priority: priorityFor(record), requestId: inputId });
        }
        if (target !== 'codex-desktop') return modeUnsupported(record, 'urgent', []);
        const root = await rootTurnFor(record).catch(() => ({}));
        if (!root.known || root.running !== true || store.openQuestions(record).unanswered
            || record.task.dispatches?.[0]?.accepted !== true) {
          return modeUnsupported(record, 'urgent', ['queue']);
        }
      }
      // An input that arrives behind an existing queue takes its place at the tail
      // and never jumps a queued start, even when this caller could write at once.
      const queuedAhead = () => activeTask
        && (store.supplements(record.agentId) ?? []).some(item => item.task === record.task?.taskId && item.status !== 'blocked');
      // Everything that must refuse before touching the name is past. A requested
      // substring is resolved to its real ID before any busy/model decision, so an
      // unknown model still reports the catalog.
      const resolvePin = async (root, view) => {
        const pin = await resolveRequestedPin(record, request);
        if (wantsSelection && target === 'codex-desktop' && activeTask) {
          if (!root || root.known === false) {
            throw Object.assign(new Error('The running turn’s model and reasoning effort could not be confirmed, so this selection was not sent.'),
              { code: 'model-selection-unconfirmed', uncertain: true, terminal: true });
          }
          if (root.running) await assertExplicitSelectionForRunning(record, pin, root);
        }
        return pin;
      };
      if (activeTask) {
        // Before the first write there is no native root to read yet. An ordinary
        // supplement without a new selection is stored straight away; probing the
        // host here would turn a normal queue write into a failed send.
        if (target === 'codex-desktop' && !wantsSelection
            && record.task.dispatches?.[0]?.accepted !== true) {
          const mode = effectiveMode(record);
          const receipt = await queue(record, undefined, { mode, selectionExplicit: false });
          return supplementReceipt(record, receipt.requestId, { mode, delivery: 'local-pending' });
        }

        let view;
        try { view = await observe(record); }
        catch (error) {
          if (target !== 'codex-desktop') throw error;
          if (wantsSelection) throw Object.assign(new Error('The running turn selection could not be confirmed; this input was not sent.'),
            { code: 'model-selection-unconfirmed', terminal: true, notSent: true });
          // A root observation failure is not permission to drop the input. An
          // ordinary queue is stored first and reported local-pending; the worker
          // will read the root when it is readable again.
          const pin = await resolveRequestedPin(record, request);
          const mode = effectiveMode(record);
          const receipt = await queue(record, pin, {
            mode, selectionExplicit: wantsSelection });
          return supplementReceipt(record, receipt.requestId, { pin, mode, delivery: 'local-pending' });
        }
        if ((view.reports ?? []).some(report => report.final)) throw new Error('The agent has already submitted its final report.');
        const pendingQuestion = pendingIn(view).length > 0 || store.openQuestions(record).unanswered > 0;
        if (pendingQuestion && requestedMode === 'urgent') return modeUnsupported(record, 'urgent', ['queue']);
        if (isHeadlessCli(target)) {
          if (pendingQuestion) {
            const pin = await resolvePin(undefined, view);
            const receipt = await queue(record, pin, { savePin: wantsSelection,
              mode: 'queue', selectionExplicit: wantsSelection });
            return supplementReceipt(record, receipt.requestId, { pin, mode: 'queue', delivery: 'local-pending' });
          }
          if (view.running === true && requestedMode === 'steer') {
            return modeUnsupported(record, 'steer', ['queue']);
          }
          const pin = await resolvePin(undefined, view);
          const ahead = queuedAhead();
          // An explicit steer between turns starts now; an omitted or queue input
          // waits for the next resume. Neither is ever reported as a steer.
          const cliMode = requestedMode === 'steer' ? 'steer' : 'queue';
          const receipt = await queue(record, pin, { savePin: wantsSelection,
            mode: cliMode, selectionExplicit: wantsSelection });
          if (!ahead) await drainSupplements(record, { view });
          return supplementReceipt(store.get(record.agentId) ?? record, receipt.requestId,
            { pin, mode: cliMode, delivery: 'local-pending' });
        }

        // Codex: only the native root turn decides current vs next turn. A read
        // failure leaves the input local; it never guesses an idle root.
        let root;
        try { root = await rootTurnFor(record); }
        catch { root = { known: false }; }
        if (pendingQuestion) {
          const pin = await resolvePin(root, view);
          // A running turn cannot change its selection through a queue row either.
          // The pin is written only after a native start proves the new turn used it.
          const receipt = await queue(record, pin, {
            mode: 'queue', selectionExplicit: wantsSelection,
            ...(root.running && root.turnId ? { afterTurnId: root.turnId } : {}) });
          // The return value is not the only place this route must survive: inspect
          // reads the row later, after the caller's receipt is gone.
          saveSupplementReceipt(receipt.requestId, 'queued', null,
            { delivery: root.running ? 'after-current' : 'local-pending',
              ...(root.running && root.turnId ? { afterTurnId: root.turnId } : {}),
              mode: 'queue', accepted: false, queued: true, selectionExplicit: wantsSelection === true });
          return supplementReceipt(record, receipt.requestId,
            { pin, mode: 'queue', delivery: root.running ? 'after-current' : 'local-pending',
              ...(root.running && root.turnId ? { afterTurnId: root.turnId } : {}) });
        }
        const pin = await resolvePin(root, view);
        const mode = effectiveMode(record);
        const ahead = queuedAhead();
        // Only an explicit queue is registered behind the running turn. A steer is
        // written into that turn; until a native receipt proves it, the input is a
        // local pending write and must not claim a wait it is not in.
        const waitTurnId = mode === 'queue' && root.running && root.turnId ? root.turnId : undefined;
        const receipt = await queue(record, pin, {
          mode, selectionExplicit: wantsSelection,
          ...(waitTurnId ? { afterTurnId: waitTurnId } : {}) });
        // A running root can take a steer even when earlier queue rows wait; only an
        // idle root with rows ahead must leave the new input at the tail.
        if (!ahead || root.running) await drainSupplements(record, { view });
        return supplementReceipt(store.get(record.agentId) ?? record, receipt.requestId,
          { pin, mode, delivery: waitTurnId ? 'after-current' : 'local-pending',
            ...(waitTurnId ? { afterTurnId: waitTurnId } : {}) });
      }
      // No live task: a new name/round starts normally. This is the one path where
      // both modes mean the same thing.
      if (record.task?.treeUnavailable === MISSING_THREAD_CODE || record.task?.expired?.unconfirmed) {
        const view = await observe(record, { checkingRestoredProfile: true });
        // An earlier cancellation request can no longer keep a missing task open.
        // After the profile returns, verify that the old tree has actually stopped.
        const settled = view.tree?.settled === true && view.tree.running === false && ownedTree(record, view).complete;
        if (view.running || !settled) {
          throw Object.assign(new Error('The previous task is visible again but its task tree has not settled.'),
            { code: 'previous-task-unsettled', retryable: true });
        }
      }
      if (request.effort === undefined && record.pendingEffort !== undefined && request.model === undefined) {
        request = { ...request, effort: record.pendingEffort };
        wantsSelection = true;
      }
      let pin, pendingSelection;
      try { pin = await resolvePin(undefined, undefined); }
      catch (error) {
        if (!(error?.retryableRead || error?.code === 'agent-busy') || wantsSelection) throw error;
        const behavior = config.behavior ?? config;
        pendingSelection = { input: selectionRequest(request), config: { defaultEffort: behavior.defaultEffort,
          modelDefaultEfforts: { ...(behavior.modelDefaultEfforts ?? {}) } } };
      }
      const snapshot = record.task ? { ...record.task, ...(publicResult(record).error ? { error: publicResult(record).error } : {}),
        changes: attributedChanges(record, record.observation ?? {}),
        coverage: treeCoverage(record, record.observation ?? {}), tree: publicTree(record, record.observation ?? {}) } : undefined;
      // finalReminder marks this task as one that may be reminded once when a turn
      // ends without a final report. Tasks created before this rule carry no marker,
      // so a sleeping awaiting_report from an older version stays quiet.
      // The selected model is frozen with the task: a desktop first dispatch is
      // delayed through the worker queue and must not read a later pin change.
      const requestId = uid('request');
      const replayUsage = target === 'agy-cli' || target === 'codex-cli';
      const archivedUsage = replayUsage ? undefined : sumTwoUsages(record.historicalUsage, record.task?.usage);
      const effectivePriority = priorityFor(record);
      const next = { ...record, lifetime: assignmentOptions?.lifetime ?? record.lifetime,
        state: 'running', observation: undefined, error: undefined,
        priority: effectivePriority,
        nextAttemptAt: undefined, retryAttempts: 0, sleep: undefined,
        ...(replayUsage ? { historicalUsage: undefined, usage: target === 'codex-cli' ? record.usage : undefined }
          : archivedUsage ? { historicalUsage: archivedUsage, usage: archivedUsage } : {}),
        ...((isHeadlessCli(target) || request.model !== undefined) && pin ? { modelPin: nameModelPin(record, pin) } : {}),
        pendingEffort: undefined,
        // A pin saved before the lock was turned on goes with the next task.

        task: { taskId: uid('task'), requestId, message, mode: requestedMode ?? 'steer', priority: effectivePriority,
          state: 'starting', startedAt: now(), dispatches: [], answers: [],
          modelSelection: pin ? { ...pin } : null, ...(pendingSelection ? { pendingSelection } : {}), selectionExplicit: wantsSelection, finalReminder: 'armed' } };
      // A task assignment ends the previous round for good: its release attempt loses
      // its ticket here, so the host refuses it at the point where it would unsubscribe
      // and the new turn is free to subscribe the thread again.
      invalidateRelease(next);
      if (!store.replaceTask(next, record, snapshot, { assignment })) {
        const latest = store.get(record.agentId);
        if (!latest) throw new Error('This subagent instance has already been removed.');
        return operation(latest, owner);
      }
      record = next;
      if (extra) extra[Symbol.for('futureaide.feedbackDispatchScope')] = { agentId: record.agentId, taskId: record.task.taskId };
      const taskKey = store.taskKeyForRequest(record.ownerId, requestId, record.agentId);
      await ensureWorker(record, { wake: true });
      return { priority: effectivePriority, ...queued(record, pin, { requestId, taskKey, mode: effectiveMode(record, { start: true }),
        delivery: 'local-pending' }), ...(previousReport ? { previousReport } : {}) };
    };
    const nameOptions = { extended: modern, ...(requestedMode === 'urgent' ? {} : { waitMs: 0 }) };
    try { return await withName(extra, name, operation, nameOptions); } catch (error) {
      if (enteredOperation || assignmentOptions?.ifIdle || error.code !== 'agent-busy') throw error;
      const owner = await context(extra);
      assignment = assignmentFor(owner);
      setReceiptOwner?.(owner);
      const record = requireWritableTarget(named(owner, name, extra, nameOptions));
      const target = targetOf(record);
      const activeTask = record.task && !terminalRound(record) && ACTIVE.has(record.state);
      // Capability refusals do not wait for the name lock: they never write.

      if (activeTask && isHeadlessCli(target) && effectiveMode(record) === 'steer') {
        let view;
        try { view = await observe(record); } catch { view = undefined; }
        if (view?.running === true && !(view.questions ?? []).some(question => question.state === 'pending')) {
          return modeUnsupported(record, 'steer', ['queue']);
        }
      }
      let root;
      if (activeTask && target === 'codex-desktop') {
        try { root = await rootTurnFor(record); }
        catch { root = { known: false }; }
      }
      if (wantsSelection && activeTask && target === 'codex-desktop') {
        const pin = await resolveRequestedPin(record, request);
        if (!root || root.known === false) {
          throw Object.assign(new Error('The running turn’s model and reasoning effort could not be confirmed, so this selection was not sent.'),
            { code: 'model-selection-unconfirmed', uncertain: true, terminal: true });
        }
        if (root.running) {
          await assertExplicitSelectionForRunning(record, pin, root);
          // The same selection needs no pin write: queue it directly under the lock-
          // free durable path. The worker will steer or start it. Only a queue is
          // placed behind the running turn; a steer stays local until it is written.
          const busyMode = effectiveMode(record);
          return queue(record, pin, { mode: busyMode, selectionExplicit: true,
            ...(busyMode === 'queue' && root.running && root.turnId ? { afterTurnId: root.turnId } : {}) });
        }
      }
      if (wantsSelection) {
        // Resolve first: a missing ID must report the catalog, not a busy state.
        await resolveRequestedPin(record, request);
        // Between turns, take the normal
        // 10s lock so the pin is saved against the live body rather than a poll's
        // stale snapshot.
        return withName(extra, name, operation, { extended: modern });
      }
      // A poll holds this lock for one round only. A no-selection supplement keeps
      // the old no-wait durable queue; anything that starts a task should wait.
      if (record.state === 'delivery_pending' || !supplementStates.has(record.state)) {
        return withName(extra, name, operation, { extended: modern });
      }
      const busyMode = effectiveMode(record);
      return enqueueWithoutWait(record, { mode: busyMode,
        ...(busyMode === 'queue' && root?.running && root.turnId ? { afterTurnId: root.turnId } : {}) });
    }
  }

  async function entrySend(args, extra) {
    let owner;
    const result = await callSendUnkeyed(args, extra, verified => { owner = verified; });
    if (result.requestId && !result.taskKey) throw Object.assign(new Error('The original dispatch receipt is unavailable.'), { code: 'task-receipt-unavailable' });
    if (owner && result.taskKey) {
      const wakeCmd = buildWakeCmd(owner, result.taskKey, { after: 'required', extra });
      if (wakeCmd) return { ...result, wakeCmd };
    }
    return result;
  }

  /**
     * Create the name if it is new and send the task, in one call. An existing name
     * keeps its own application and lifetime, so a conflicting explicit value is
     * refused instead of quietly running the task on the wrong backend.
     */
  async function entryRun(args, extra, options) {
    const result = await run(args, extra, options);
    return { ...result, ...await capacityWatermarks() };
  }

  /**
   * Create a new member and send its first task; a taken name gets the next number.
   * An explicit target, model or effort wins over the preset the name selects.
   */
  async function entryNewAgent({ name, message, target, model, effort, worktree, baseSha } = {}, extra) {
    const result = await run({ name, message, target, model, effort, worktree, baseSha }, extra, { surface: CURRENT_SURFACE, fresh: true });
    return { ...result, ...await capacityWatermarks() };
  }

  /** Create the caller's team under <root>/.agents. Only a top-level lead may; its whole tree joins. */
  async function entryNewTeam({ root } = {}, extra) {
    store.assertIntakeOpen();
    const denied = () => Object.assign(new Error('Only the top-level lead can create a team.'), { code: 'permission-denied' });
    if (effectiveTrustedCaller(extra)?.source === 'managed-cli') throw denied();
    const owner = await context(extra);
    if (owner.callerAgentId || resolveTeamRootOwnerId(owner, extra) !== owner.ownerId) throw denied();
    const projectRoot = await resolveProjectRoot(root);
    const held = team => {
      if (!sameTeamRoot(team.root, projectRoot)) {
        throw Object.assign(new Error(`This chat already leads ${team.name} (${team.dir}).`), { code: 'team-exists', team: team.name });
      }
      return { team: team.name, existing: true, result: `${team.name} 已存在` };
    };
    const current = store.owner(owner.ownerId)?.team;
    if (current) return held(current);
    const team = await createTeamDirectory(projectRoot);
    const bound = store.bindOwnerTeam(owner.ownerId, team);
    if (bound?.dir !== team.dir) {
      await releaseTeamDirectory(team);
      if (bound) return held(bound);
      throw Object.assign(new Error('The team could not be bound to this chat.'), { code: 'operation-failed' });
    }
    return { team: team.name, result: `${team.name} 创建成功` };
  }

  /**
   * Create under the first free name: the given one, then the same stem numbered.
   * In a team the name also takes <team>/<name> as the member's folder.
   */
  async function createNamed(owner, baseName, extra, create) {
    const team = teamForOwner(owner, extra);
    if (team) assertFolderName(baseName);
    const taken = new Set([...store.list(owner.ownerId),
      ...visibleRecords(resolveTeamRootOwnerId(owner, extra)).all].map(record => record.name));
    for (const candidate of memberNameCandidates(baseName)) {
      // A numbered name can land on a device name (com → com2), which is no folder.
      if (taken.has(candidate) || (team && !isFolderName(candidate))) continue;
      const folder = team ? await reserveMemberFolder(team, candidate) : undefined;
      if (team && !folder) continue;
      try {
        return await create({ name: candidate,
          ...(folder ? { folder: { team: team.name, teamDir: team.dir, teamFolder: folder } } : {}) });
      } catch (error) {
        await releaseMemberFolder(folder);
        if (error.code !== 'name-in-use') throw error;
        taken.add(candidate);
      }
    }
    throw worktreeError('name-in-use', MEMBER_NAME_IN_USE_MESSAGE);
  }

  async function run({ tasks, name, message, lifetime, target, model, effort, mode, priority, worktree, workdir, baseSha, workspaceMode, workspace_mode, proxy, surface: parameterSurface, requestId, [preflightBinding]: preparedBinding } = {}, extra, { surface = parameterSurface, fresh = false } = {}) {
    store.assertIntakeOpen();
    const oneShot = splitOnceName(name);
    name = oneShot.name;
    const wantedLifetime = oneShot.once ? 'once' : lifetime;
    if (wantedLifetime !== undefined && !['once', 'persistent'].includes(wantedLifetime)) {
      throw worktreeError('invalid-arguments', 'lifetime must be once or persistent.');
    }
    const modern = surface === CURRENT_SURFACE || extra?.contract === '2.6';
    const caller = effectiveTrustedCaller(extra);
    const verified = verifyRunCaller(caller);
    const parent = verified && store.get(verified.callerAgentId);
    const validatePriority = explicit => {
      if (explicit !== undefined && !priorities.includes(explicit)) {
        throw worktreeError('invalid-arguments', 'priority must be "high", "normal" or "low".');
      }
    };
    validatePriority(priority);
    const forcedPriority = priority ?? (mode === 'urgent' ? 'high' : undefined);
    const defaultPriority = 'normal';
    if (surface === LEGACY_SURFACE && (workdir !== undefined || Array.isArray(tasks) && tasks.some(item => item?.workdir !== undefined))) {
      throw worktreeError('surface-upgrade-required', 'workdir requires a v2.5.2 loopback service.');
    }
    if (verified) authorizeManagedTool(store, verified, 'FAC_new_A', {
      tasks, name, message, lifetime: wantedLifetime, target, worktree, workdir, baseSha, workspaceMode, workspace_mode, proxy,
    }, extra);
    if (tasks !== undefined) {
      if (!Array.isArray(tasks) || tasks.length === 0 || tasks.length > 20 || name !== undefined || message !== undefined) {
        throw Object.assign(new Error('tasks must be a non-empty array of task items.'), { code: 'invalid-arguments' });
      }
      const owner = await queryContext(extra);
      const selectedNames = new Set();
      const hasWorkdir = workdir !== undefined || tasks.some(item => item?.workdir !== undefined);
      const shared = { lifetime, target, model, effort,
        mode, priority, worktree, workdir, baseSha, workspaceMode, workspace_mode, proxy };
      const prepared = await Promise.all(tasks.map(async item => {
        if (!item || typeof item !== 'object' || Array.isArray(item)) {
          throw Object.assign(new Error('Each entry in tasks must be an object.'), { code: 'invalid-arguments' });
        }
        const explicit = mergeRunTaskDefaults(shared, item);
        validatePriority(explicit.priority);
        normalizeRequestedMode(explicit.mode, surface);
        textMessage(explicit.message);
        const itemShot = splitOnceName(item.name);
        const assignedName = assertMemberPath(itemShot.name);
        let existing;
        try { existing = named(owner, assignedName, extra, { extended: modern }); }
        catch (error) { if (error.code !== 'agent-not-found' || assignedName.includes('/')) throw error; }
        const spec = existing ? explicit : newMemberRunSpec(assignedName, explicit);
        if (spec.workspaceMode !== undefined && !['inherit', 'worktree'].includes(spec.workspaceMode)) {
          throw worktreeError('invalid-workspace-mode', 'workspaceMode must be "inherit" or "worktree".');
        }
        if (spec.proxy != null && spec.proxy !== '') {
          normalizeProxySpec(spec.proxy);
        }
        if (spec.baseSha !== undefined && (spec.workspaceMode !== "worktree" || !fullSha(spec.baseSha))) {
          throw worktreeError("invalid-base-sha", "baseSha requires a worktree and a full hexadecimal commit SHA.");
        }
        const identity = existing?.agentId ?? assignedName;
        if (selectedNames.has(identity)) throw Object.assign(new Error('The batch selects the same member more than once.'), { code: 'invalid-arguments' });
        selectedNames.add(identity);
        if (existing) checkRunBinding(existing, spec);
        else normalizeTarget(spec.target);
        if (hasWorkdir) {
          if (existing?.worktreeMerge) throw worktreeError('worktree-busy', 'Finish the worktree merge before assigning another turn.');
          try { explicit[preflightBinding] = await preflightRunWorkspace(owner, parent, spec, existing); }
          catch (error) {
            if (extra?.contract !== '2.6' || error.code !== 'invalid-base-sha') throw error;
            return { name: assignedName, error: safeError(error) };
          }
        }
        return { ...explicit, name: itemShot.once ? `once:${assignedName}` : assignedName };
      }));
      const items = await Promise.all(prepared.map(async spec => {
        if (spec.error) return spec;
        try {
          return await run({ ...spec, surface }, extra);
        } catch (error) {
          return { name: spec.name, error: safeError(error) };
        }
      }));
      const taskKeys = items.map(entry => entry?.taskKey).filter(Boolean);
      const wakeCmd = buildWakeCmd(owner, taskKeys, { batch: true, surface, after: true, extra });
      const errors = items.filter(item => item?.error).map(({ name, error }) => ({ name, error }));
      return {
        batch: true,
        items,
        taskKeys,
        ...(wakeCmd ? { wakeCmd } : {}),
        ...(errors.length ? { errors } : {}),
      };
    }

    textMessage(message);
    const requestedMode = normalizeRequestedMode(mode, surface);
    const owner = await queryContext(extra);
    const trimmedName = assertMemberPath(name);
    let existing;
    // A fresh run only creates: a taken name gets the next number instead of continuing.
    if (!fresh) {
      try { existing = named(owner, trimmedName, extra, { extended: modern }); }
      catch (error) { if (error.code !== "agent-not-found" || trimmedName.includes("/")) throw error; }
    }
    const explicit = { target, model, effort,
      workspaceMode: workspaceMode ?? workspace_mode ?? (worktree === true ? 'worktree' : worktree === false ? 'inherit' : undefined) };
    const spec = existing ? explicit : newMemberRunSpec(trimmedName, explicit);
    const wanted = normalizeTarget(spec.target);
    const effectiveWorkspaceMode = spec.workspaceMode;
    if (baseSha !== undefined && (effectiveWorkspaceMode !== "worktree" || !fullSha(baseSha))) {
      throw worktreeError("invalid-base-sha", "baseSha requires a worktree and a full hexadecimal commit SHA.");
    }
    const sent = result => ({ state: result.state, accepted: result.accepted === true,
      ...(result.priority ? { priority: result.priority } : {}),
      ...(result.requestId ? { requestId: result.requestId } : {}),
      ...(result.taskKey ? { taskKey: result.taskKey } : {}),
      ...(result.mode ? { mode: result.mode } : {}),
      ...(Object.hasOwn(result, 'delivery') ? { delivery: result.delivery } : {}),
      ...(result.turnId ? { turnId: result.turnId } : {}),
      ...(result.afterTurnId ? { afterTurnId: result.afterTurnId } : {}),
      actualModel: result.actualModel ?? null,
      ...effortReceipt(result, result.actualEffort ?? null, result.effortAdjustment, result.actualEffortSource),
      ...(result.modelLocked ? { modelLocked: true } : {}),
      ...(result.queued !== undefined ? { queued: result.queued === true } : {}), ...(result.retrying ? { retrying: true } : {}),
      ...(result.previousReport ? { previousReport: result.previousReport } : {}),
      ...(result.callbackError ? { callbackError: result.callbackError } : {}), ...(result.error ? { error: result.error } : {}) });
    if (existing?.worktreeMerge) throw worktreeError("worktree-busy", "Finish the worktree merge before assigning another turn.");
    if (existing) {
      requireWritableTarget(existing);
      // send only says "closing, blocked or not ready"; a caller that picked this
      // name needs to know the name is on its way out rather than misbound.
      if (existing.closed || ['cleaning', 'cleanup_failed'].includes(existing.state)) {
        throw Object.assign(new Error(`The name “${existing.name}” is still being cleaned up. Wait until it leaves list, or use another name.`),
          { code: 'name-closing' });
      }
      const boundTarget = targetOf(existing);
      checkRunBinding(existing, { target, baseSha,
        workspaceMode: modern ? effectiveWorkspaceMode : undefined });
      await preflightRunWorkspace(owner, parent, { workdir, workspaceMode: effectiveWorkspaceMode, baseSha }, existing);
      const result = await callSend({ name: trimmedName, message, model, effort,
        [runAssignment]: { lifetime: wantedLifetime }, mode: requestedMode, priority: forcedPriority, defaultPriority,
        surface: modern ? CURRENT_SURFACE : surface, requestId }, extra);
      const wakeCmd = result.wakeCmd ?? buildWakeCmd(owner, result.taskKey, { surface, extra });
      return {
        name: existing.name,
        lifetime: wantedLifetime ?? existing.lifetime,
        target: boundTarget,
        ...sent(result),
        ...runReceipt(store.get(existing.agentId), result, extra),
        ...(wakeCmd ? { wakeCmd } : {}),
        reused: true,
      };
    }
    const createdLifetime = wantedLifetime ?? spec.lifetime ?? 'persistent';
    const created = await createNamed(owner, trimmedName, extra, binding => callCreate({
      ...spec,
      name: binding.name,
      [initialMessage]: message,
      lifetime: createdLifetime,
      target: wanted,
      workdir,
      [preflightBinding]: preparedBinding,
      ...(binding.folder ? { [teamFolderBinding]: binding.folder } : {}),
      baseSha,
      proxy,
      priority: forcedPriority ?? defaultPriority,
    }, extra));
    // A failed creation keeps its own receipt: sending into a name that never
    // connected would report a delivery nobody is waiting for.
    if (created.created !== true || created.error) return created;
    const finalName = created.name;
    try {
      const result = await callSend({ name: finalName, message, model: spec.model, effort: spec.effort,
        mode: requestedMode, priority: forcedPriority, defaultPriority,
        surface: modern ? CURRENT_SURFACE : surface, requestId }, extra);
      const wakeCmd = buildWakeCmd(owner, result.taskKey, { surface, extra });
      return {
        name: finalName,
        result: `${finalName} 创建成功`,
        ...(created.workspaceMode ? { workspaceMode: created.workspaceMode } : {}),
        lifetime: created.lifetime ?? createdLifetime,
        target: wanted,
        ...sent(result),
        ...runReceipt(extra?.contract === '2.6' ? store.named(owner.ownerId, finalName) : undefined, result, extra),
        ...(wakeCmd ? { wakeCmd } : {}),
        created: true,
      };
    } catch (error) {
      // The name exists now, so a thrown send would hide the name the caller must
      // use to continue; report the created name with the failure instead.
      const current = store.named(owner.ownerId, finalName);
      return {
        name: finalName,
        lifetime: created.lifetime ?? createdLifetime,
        target: wanted,
        created: true, state: current?.state ?? 'reconnecting', accepted: false,
        actualModel: actualModelName(current?.model) ?? actualModelName(current?.modelPin), error: safeError(error),
      };
    }
  }

  async function entryAnswer({ name, message, questionId, question_id: wireQuestionId, questionIds, answerId } = {}, extra) {
    textMessage(message);
    const single = questionId !== undefined ? questionId : wireQuestionId;
    const ids = single !== undefined ? [single] : questionIds;
    if ((questionId !== undefined && wireQuestionId !== undefined) || (single !== undefined && questionIds !== undefined)
        || (ids !== undefined && (!Array.isArray(ids) || !ids.length
          || ids.some(id => typeof id !== "string" || !id.trim()) || new Set(ids).size !== ids.length))
        || (answerId !== undefined && (typeof answerId !== "string" || !answerId.trim()))) {
      throw Object.assign(new Error("Choose one question ID or a nonempty array of unique question IDs."), { code: "invalid-question-selection" });
    }
    return withName(extra, name, async (record, owner) => {
      requireWritableTarget(record);
      const selection = await resolveRequestedPin(record, {});
      const result = await answerLocked(record, message, answerId, { questionIds: ids, modelSelection: selection });
      const taskKey = result.answerId && store.taskKeyForRequest(record.ownerId, result.answerId, record.agentId);
      const wakeCmd = taskKey && buildWakeCmd(owner, taskKey, { after: 'required', extra });
      return { ...result, ...runReceipt(record, result, extra),
        ...(taskKey ? { taskKey } : {}), ...(wakeCmd ? { wakeCmd } : {}) };
    }, { extended: true });
  }

  async function entrySay({ name, message, ifIdle } = {}, extra) {
    store.assertIntakeOpen();
    textMessage(message);
    const owner = await queryContext(extra);
    const oneShot = splitOnceName(name);
    const trimmedName = assertMemberPath(oneShot.name);
    const caller = effectiveTrustedCaller(extra);
    const verified = verifyRunCaller(caller);
    if (verified) authorizeManagedTool(store, verified, 'FAC_run', { name: trimmedName, message }, extra);
    let existing;
    try { existing = named(owner, trimmedName, extra, { extended: true }); }
    catch (error) {
      if (error.code !== 'agent-not-found') throw error;
      throw Object.assign(new Error(`No subagent named “${trimmedName}” exists in this chat. Create it with FAC_new_A.`),
        { code: 'agent-not-found' });
    }
    requireWritableTarget(existing);
    if (existing.closed || ['cleaning', 'cleanup_failed'].includes(existing.state)) {
      throw Object.assign(new Error(`The name “${existing.name}” is still being cleaned up. Wait until it leaves list, or use another name.`),
        { code: 'name-closing' });
    }
    if (existing.worktreeMerge) throw worktreeError('worktree-busy', 'Finish the worktree merge before assigning another turn.');
    const result = await callSend({
      name: trimmedName,
      message,
      [runAssignment]: { lifetime: oneShot.once ? 'once' : undefined, ifIdle },
      mode: 'urgent',
      priority: 'high',
      surface: CURRENT_SURFACE,
    }, extra);
    const wakeCmd = result.wakeCmd ?? buildWakeCmd(owner, result.taskKey, { surface: CURRENT_SURFACE, extra });
    return {
      name: existing.name,
      lifetime: store.get(existing.agentId)?.lifetime ?? existing.lifetime,
      target: targetOf(existing),
      state: result.state,
      ...(result.previousReport ? { previousReport: result.previousReport } : {}),
      accepted: result.accepted === true,
      ...(result.priority ? { priority: result.priority } : {}),
      ...(result.requestId ? { requestId: result.requestId } : {}),
      ...(result.taskKey ? { taskKey: result.taskKey } : {}),
      ...(result.mode ? { mode: result.mode } : {}),
      ...(Object.hasOwn(result, 'delivery') ? { delivery: result.delivery } : {}),
      ...(result.turnId ? { turnId: result.turnId } : {}),
      ...(result.afterTurnId ? { afterTurnId: result.afterTurnId } : {}),
      actualModel: result.actualModel ?? null,
      ...effortReceipt(result, result.actualEffort ?? null, result.effortAdjustment, result.actualEffortSource),
      ...(result.modelLocked ? { modelLocked: true } : {}),
      ...(result.queued !== undefined ? { queued: result.queued === true } : {}),
      ...(result.retrying ? { retrying: true } : {}),
      ...(result.callbackError ? { callbackError: result.callbackError } : {}),
      ...(result.error ? { error: result.error } : {}),
      ...(wakeCmd ? { wakeCmd } : {}),
    };
  }

  return {
    recoverLegacyAnswer, resolveAnswer, answersMidTurn, dispatchAnswers, buildWakeCmd, entryCreate,
    entrySendUnkeyed, entrySend, entryRun, entryNewAgent, entryNewTeam, entrySay, entryAnswer,
  };
}
