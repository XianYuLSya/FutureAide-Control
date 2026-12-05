import {
  targetOf, modelProviderFor, terminalRound, uid, now, dispatchExpired, isHeadlessCli, safeError,
  compactText, TREE_PROTOCOL, REPORT_PROTOCOL, treeProtocolError, reportProtocolError,
  effectiveTrustedCaller,
} from './scoped-projections.mjs';
import { actualModelName, agyFamily, resolveDispatchSelection, storedModelPin } from './model-selection.mjs';
import { retryDelayMs, workerCapacityRetryMs } from './scoped-monitor.mjs';
import { hostLabel } from './agent-backend.mjs';
import { endedState, modelTurnError } from './control-errors.mjs';

const selectionText = value => typeof value === 'string' ? value.trim().toLowerCase() : '';

export function createScopedDispatch({
  backendFor, store, config, verifyClaudeCliProxyIfConfigured, invalidateRelease, supersededRead,
  announceWork, checkHost, transportWaitOwner, startWorkspaceBaseline, trackWorkspaceBaseline, observe,
  recoverLegacyAnswer, pendingIn, resolveTeamRootOwnerId, routeBoardLocked, ensureWorker,
}) {
  function hasModelRequest(input = {}) {
    return input.model !== undefined || input.effort !== undefined;
  }

  function selectionRequest(input = {}) {
    return {
      ...(input.model === undefined ? {} : { model: input.model }),
      ...(input.effort === undefined ? {} : { effort: input.effort }),
    };
  }

  // A Codex turn cannot change model or effort while it is running: turn/steer
  // only adds input to the live turn. This checks the shared state as well as the
  // last observation, so an async queue cannot slip a rejected selection through.
  function codexTurnRunning(record) {
    if (targetOf(record) !== 'codex-desktop' || !record.task) return false;
    if (['completed', 'cancelled', 'failed'].includes(record.task.state)) return false;
    return record.state === 'running' || record.task.state === 'running'
      || record.observation?.tree?.running === true;
  }

  function modelChangeRefused() {
    return Object.assign(new Error('Codex Desktop cannot change model or effort while a turn is running. Wait for the current turn to end, then send the new selection.'),
      { code: 'codex-model-change-while-running', terminal: true });
  }

  function normalizeRequestedMode(mode, surface) {
    if (mode === undefined || mode === null) return undefined;
    if (mode === 'urgent' || mode === 'steer' && surface === 'v2.5') return 'urgent';
    if (mode === 'steer' || mode === 'queue') return mode;
    throw Object.assign(new Error('mode must be "urgent", "steer" or "queue" when it is given.'),
      { code: 'mode-invalid', terminal: true });
  }

  /**
   * The live turn's own start selection is the only evidence that a running Codex
   * root can accept an explicit selection. A provider is compared only when both
   * sides name one: the native thread summary can omit it while the catalog id is
   * already the resolved model.
   */
  function sameTurnSelection(left, right, fields = { model: true, effort: true }) {
    if (!left || !right) return false;
    const model = selectionText(left.model);
    if (fields.model && (!model || model !== selectionText(right.model))) return false;
    if (fields.effort && (!selectionText(right.reasoningEffort) || selectionText(left.reasoningEffort) !== selectionText(right.reasoningEffort))) return false;
    return !fields.model || !selectionText(left.provider) || !selectionText(right.provider)
      || selectionText(left.provider) === selectionText(right.provider);
  }

  function deliveryAccepted(delivery) {
    return ['current-turn', 'new-turn', 'answered', 'accepted-route-unknown'].includes(delivery);
  }

  function deliveryQueued(delivery) {
    return ['after-current', 'local-pending', 'answer-pending'].includes(delivery);
  }

  /**
   * What the target says about its root turn. Only a Codex adapter can answer this
   * for the root alone; every other target uses its observed session state. A
   * missing adapter method falls back to the saved observation, never to the whole
   * tree's running flag for a scheduling decision when a fresh read is available.
   */
  async function rootTurnFor(record) {
    const backend = await backendFor(record);
    if (typeof backend.rootTurn === 'function') {
      const root = await backend.rootTurn();
      if (!root || typeof root !== 'object') return { known: false };
      // A native root read that could not confirm its state is not an idle root: the
      // scheduler must keep the input local rather than inventing an after-current.
      if (root.confirmed === false) return { known: false, reason: root.reason };
      return { known: true, running: root.running === true,
        turnId: typeof root.turnId === 'string' ? root.turnId : undefined,
        selection: root.selection && typeof root.selection === 'object' ? root.selection : undefined };
    }
    if (targetOf(record) === 'codex-desktop') {
      return { known: true, running: codexTurnRunning(record), turnId: undefined, selection: undefined };
    }
    return { known: true, running: undefined, turnId: undefined, selection: undefined };
  }

  /** The selection the active root turn was started with, from native or saved evidence. */
  function activeTurnSelection(record, root) {
    // A saved task dispatch is evidence only for the exact turn the root reports. A
    // later turn B in the same task must not borrow the first dispatch's selection.
    const turnId = root?.turnId;
    if (!turnId) return root?.selection;
    const started = (record.task?.dispatches ?? []).find(dispatch => dispatch.accepted === true
      && dispatch.delivery === 'new-turn' && dispatch.model && dispatch.turnId === turnId);
    const evidence = started?.model ? { ...started.model,
      ...(started.actualEffort !== undefined ? { reasoningEffort: started.actualEffort, actualEffortSource: started.actualEffortSource } : {}) } : undefined;
    return root?.selection ? { ...evidence, ...root.selection,
      reasoningEffort: root.selection.reasoningEffort ?? evidence?.reasoningEffort,
      actualEffortSource: root.selection.reasoningEffort != null ? 'host-readback' : evidence?.actualEffortSource } : evidence;
  }

  /**
   * An explicit selection may join a running root only when the target's own
   * comparison proves the same catalog selection. `matchRootSelection` resolves the
   * catalog preset to its wire slug, so preset-a and wire-a are never compared
   * directly. Different is a model change; unknown or idle is refused as unconfirmed.
   */
  async function rootSelectionMatch(record, selection, root) {
    const backend = await backendFor(record);
    if (typeof backend.matchRootSelection === 'function') {
      const match = await backend.matchRootSelection({ selection, explicitFields: selection?.explicitFields ?? { model: true, effort: true },
        ...(root?.turnId ? { turnId: root.turnId } : {}) });
      return match?.status;
    }
    const active = activeTurnSelection(record, root);
    if (!active || (selection?.explicitFields?.effort && !active.reasoningEffort)) return 'unknown';
    return sameTurnSelection(selection, active, selection?.explicitFields) ? 'same' : 'different';
  }

  async function assertExplicitSelectionForRunning(record, pin, root) {
    const status = await rootSelectionMatch(record, pin, root);
    if (status === 'same') return;
    if (status === 'idle') {
      throw Object.assign(new Error('The root turn already ended; this selection was not written into it.'),
        { code: 'round-finished', terminal: true, notSent: true });
    }
    if (status === 'different') throw modelChangeRefused();
    throw Object.assign(new Error('The running turn’s model and reasoning effort could not be confirmed, so this selection was not sent.'),
      { code: 'model-selection-unconfirmed', uncertain: true, terminal: true });
  }

  function modeUnsupported(record, requested, supportedModes) {
    const target = targetOf(record);
    return {
      name: record.name, accepted: false, queued: false, state: record.state,
      mode: requested ?? supportedModes[0],
      error: { code: 'mode-unsupported', target, supportedModes },
      code: 'mode-unsupported', target, supportedModes,
    };
  }

  function effortReceipt(selection, actualEffort = null, adjustment, source) {
    if (!selection) return { actualEffort, actualEffortSource: actualEffort == null ? null : source ?? null };
    return { requestedEffort: selection.requestedEffort ?? null,
      effortSource: selection.effortSource ?? null, selectedEffort: selection.selectedEffort ?? null,
      actualEffort, actualEffortSource: actualEffort == null ? null : source ?? null, ...((adjustment ?? selection.effortAdjustment) ? { effortAdjustment: adjustment ?? selection.effortAdjustment } : {}) };
  }

  function dispatchReceipt(dispatch) {
    if (!dispatch) return {};
    return {
      ...(dispatch.delivery === null && dispatch.accepted ? { delivery: null } : dispatch.delivery ? { delivery: dispatch.delivery } : {}),
      ...(dispatch.accepted === true ? { accepted: true, queued: false } : {}),
      ...(dispatch.turnId ? { turnId: dispatch.turnId } : {}),
      ...(dispatch.delivery !== 'current-turn' && dispatch.afterTurnId ? { afterTurnId: dispatch.afterTurnId } : {}),
      ...(dispatch.deliveryIntent?.method ? { method: dispatch.deliveryIntent.method } : {}),
      ...(dispatch.deliveryIntent?.expectedTurnId ? { expectedTurnId: dispatch.deliveryIntent.expectedTurnId } : {}),
      ...(dispatch.mode ? { mode: dispatch.mode } : {}),
      selectionExplicit: dispatch.selectionExplicit === true,
      ...effortReceipt(dispatch.accepted ? dispatch.deliverySelection ?? dispatch.model : dispatch.model, dispatch.actualEffort, dispatch.effortAdjustment, dispatch.actualEffortSource),
    };
  }

  /**
   * Persist the native/scheduling receipt on the supplement row. The fourth
   * argument is the new storage contract; an older store simply ignores it.
   */
  function saveSupplementReceipt(requestId, status, reason = null, receipt = undefined) {
    if (!requestId) return;
    try { store.setSupplement(requestId, status, reason, receipt); }
    catch (error) {
      if (arguments.length < 4 || error?.code !== 'ERR_INVALID_ARG_TYPE') throw error;
      store.setSupplement(requestId, status, reason);
    }
  }

  /** The caller-visible receipt for one supplement, from its row and its dispatch. */
  function supplementReceipt(record, requestId, fallback = {}) {
    const current = store.get(record.agentId) ?? record;
    // An accepted row is no longer in the pending queue, but its stored receipt is
    // the evidence this caller must get back. supplement() reads the row by id.
    const item = store.supplement(requestId);
    const dispatch = (current.task?.dispatches ?? []).find(entry => entry.requestId === requestId);
    const stored = item?.receipt ?? {};
    // A terminal row already recorded by the scheduler outranks any optimistic
    // fallback the entry carried into this call: blocked stays blocked and accepted
    // keeps the route the native receipt proved.
    const terminalDelivery = item?.status === 'blocked' ? 'blocked'
      : item?.status === 'accepted' ? (stored.delivery ?? dispatch?.delivery ?? 'accepted-route-unknown')
        : item?.status === 'unknown' ? 'unknown' : undefined;
    const delivery = dispatch?.accepted === true && Object.hasOwn(dispatch, 'delivery') && dispatch.delivery === null
      ? null : terminalDelivery ?? stored.delivery ?? dispatch?.delivery ?? fallback.delivery ?? 'local-pending';
    const accepted = item?.status === 'blocked' ? false
      : item?.status === 'accepted' || dispatch?.accepted === true || deliveryAccepted(delivery);
    const queued = !accepted && item?.status !== 'blocked' && (deliveryQueued(delivery)
      || ['queued', 'sending'].includes(item?.status ?? 'queued'));
    const turnId = stored.turnId ?? dispatch?.turnId ?? fallback.turnId;
    // A current-turn write has only that turnId. Every other delivery keeps any
    // known queued-turn history, including a queue row that has since opened B.
    const afterTurnId = delivery === 'current-turn' ? undefined
      : stored.afterTurnId ?? dispatch?.afterTurnId ?? fallback.afterTurnId;
    // The reason on a supplement row describes this input's own delivery, so it is
    // never suppressed as report-preflight noise: a blocked input must stay visible
    // even on a task whose report path already worked.
    const reason = item?.reason ?? dispatch?.error?.code ?? fallback.reason;
    return {
      name: current.name, state: current.state, accepted, queued,
      requestId, taskKey: store.taskKeyForRequest(record.ownerId, requestId),
      ...(item?.priority || dispatch?.priority ? { priority: item?.priority ?? dispatch.priority } : {}),
      mode: item?.mode ?? stored.mode ?? fallback.mode ?? 'steer',
      delivery,
      ...(turnId ? { turnId } : {}),
      ...(afterTurnId ? { afterTurnId } : {}),
      ...(reason ? { error: { code: reason, message: reason === 'dispatch-expired'
        ? 'This input passed its six hours before it could be sent.'
        : 'This input could not be delivered; its body is kept.' } } : {}),
      ...effortReceipt((dispatch?.accepted ? dispatch.deliverySelection ?? dispatch.model : undefined) ?? item?.selection ?? fallback.pin, dispatch?.actualEffort ?? stored.actualEffort ?? null, dispatch?.effortAdjustment ?? stored.effortAdjustment, dispatch?.actualEffortSource ?? stored.actualEffortSource),
      actualModel: dispatch && Object.hasOwn(dispatch, 'actualModel') ? actualModelName(dispatch.actualModel)
        : actualModelName(item?.selection) ?? actualModelName(fallback.pin)
          ?? actualModelName(current.model) ?? actualModelName(current.modelPin),
      ...(current.callbackBlocked ? { callbackError: { code: 'native-callback-unavailable',
        message: 'The desktop does not permit background reports to this native multi-agent v2 sub-agent.' } } : {}),
      ...(fallback.previousReport ? { previousReport: fallback.previousReport } : {}),
    };
  }

  function nameModelPin(record, selection) {
    return { provider: selection.provider, model: selection.model,
      ...(isHeadlessCli(targetOf(record)) && selection.reasoningEffort != null ? { reasoningEffort: selection.reasoningEffort } : {}),
      ...(targetOf(record) === 'codex-desktop' ? { requestedEffort: selection.explicitInput?.effort ?? null } : {}) };
  }

  function lastCodexPinSelection(task) {
    return task?.dispatches?.findLast(dispatch => dispatch.accepted === true && dispatch.selectionExplicit === true)?.model
      ?? (task?.modelSelection?.explicitFields?.model ? task.modelSelection : undefined);
  }

  function pinnedCodexEffort(record) {
    const pin = record.modelPin;
    if (!pin || targetOf(record) !== 'codex-desktop') return undefined;
    if (Object.hasOwn(pin, 'requestedEffort')) return pin.requestedEffort ?? undefined;
    // Before the pin carried effort, only explicit inputs prove what the caller chose.
    const previous = lastCodexPinSelection(record.task)
      ?? store.historyFor(record.agentId).map(lastCodexPinSelection).findLast(Boolean)
      ?? record.creationSelection;
    if (previous?.model === pin.model && previous.provider === pin.provider) return previous.explicitInput?.effort;
  }

  function rememberAcceptedCodexPin(record, dispatch) {
    if (targetOf(record) !== 'codex-desktop' || dispatch.selectionExplicit !== true || !dispatch.model
        || lastCodexPinSelection(record.task) !== dispatch.model) return;
    const fields = dispatch.model.explicitFields;
    if (fields?.model || (fields?.effort && record.modelPin)) record.modelPin = nameModelPin(record, dispatch.model);
  }

  async function resolveRequestedPin(record, input = {}, frozenConfig) {
    const backend = await backendFor(record);
    let catalog;
    try {
      catalog = await backend.models(input.model !== undefined ? { requestedModel: input.model } : undefined);
    } catch (error) {
      if (input.model !== undefined && ['codex-cli', 'claude-cli', 'agy-cli'].includes(backend.target)) {
        catalog = { groups: [], visibleModelTarget: backend.target };
      } else {
        throw error;
      }
    }
    const headless = isHeadlessCli(targetOf(record));
    let pinned = headless ? storedModelPin(record) : record.modelPin;
    const inheritEffort = headless && !hasModelRequest(input);
    const savedModel = record.model;
    if (inheritEffort && !pinned?.reasoningEffort && selectionText(savedModel?.reasoningEffort)
        && (!pinned || (pinned.model === savedModel.model && pinned.provider === savedModel.provider))) {
      pinned = { ...pinned, ...savedModel };
    }
    const current = input.model !== undefined || pinned ? undefined : await backend.model();
    const request = selectionRequest(input);

    const explicitModel = typeof request.model === 'string' ? request.model.trim() : '';
    const explicitAgyFamily = agyFamily(explicitModel);
    const agyTarget = targetOf(record) === 'agy-cli';
    if (agyTarget && !catalog?.visibleModelTarget
        && (request.model === undefined || (explicitAgyFamily && !explicitAgyFamily.tier))
        && typeof (request.model ?? pinned?.model) === 'string' && typeof request.effort === 'string') {
      const rawQuery = (request.model ?? pinned.model).trim().toLowerCase().replace(/-(low|medium|high|xhigh|max)$/i, '');
      const rawEff = request.effort.trim().toLowerCase();
      if (rawQuery && rawEff) {
        const tierSuffix = '-' + rawEff;
        const modelsList = (catalog?.groups ?? []).flatMap(group => group.models ?? []);
        const tiered = modelsList.find(entry => {
          const idLower = String(entry?.id ?? '').toLowerCase();
          if (explicitAgyFamily) return idLower === explicitAgyFamily.family + tierSuffix;
          return idLower.endsWith(tierSuffix) && idLower.includes(rawQuery);
        });
        if (tiered?.id) request.model = tiered.id;
      }
    }
    if (!hasModelRequest(request)) request.effort = pinnedCodexEffort(record);
    let selection;
    try {
      selection = resolveDispatchSelection(catalog, request, {
        pinned, current, config: frozenConfig ?? config.behavior ?? config,
        cliTarget: agyTarget ? 'agy-cli' : undefined,
      });
    } catch (error) {
      if (error?.code === 'model-catalog-unavailable' && input.model === undefined && pinned?.model) {
        const eff = request.effort ?? pinned.reasoningEffort ?? record.creationSelection?.selectedEffort ?? null;
        return {
          provider: pinned.provider ?? modelProviderFor(targetOf(record)),
          model: pinned.model,
          ...(eff ? { reasoningEffort: eff } : {}),
          requestedEffort: eff,
          effortSource: eff ? 'persisted' : null,
          selectedEffort: eff,
          explicitFields: { model: false, effort: input.effort !== undefined },
          explicitInput: selectionRequest(input),
          effortConfig: frozenConfig ?? { defaultEffort: (config.behavior ?? config).defaultEffort, modelDefaultEfforts: { ...((config.behavior ?? config).modelDefaultEfforts ?? {}) } },
        };
      }
      throw error;
    }
    const savedEffort = inheritEffort && selectionText(pinned?.reasoningEffort);
    const selectedEffort = selectionText(selection?.reasoningEffort);
    if (savedEffort && selectedEffort !== savedEffort) {
      const family = agyTarget && agyFamily(pinned.model);
      const alias = family && agyFamily(family.family + '-' + savedEffort)?.tier;
      if (alias !== selectedEffort) {
        throw Object.assign(new Error('The saved reasoning effort is no longer supported for this model. Send an explicit effort to continue.'),
          { code: 'effort-not-supported', availableEfforts: selection?.effortAdjustment?.supportedEfforts ?? [] });
      }
    }
    return selection && { ...selection, explicitFields: {
      model: input.model !== undefined,
      effort: input.effort !== undefined,
    }, explicitInput: selectionRequest(input), effortConfig: frozenConfig ?? { defaultEffort: (config.behavior ?? config).defaultEffort, modelDefaultEfforts: { ...((config.behavior ?? config).modelDefaultEfforts ?? {}) } } };
  }

  const roundMovedOn = (record, latest = store.get(record.agentId)) =>
    !latest || latest.closed || latest.task?.taskId !== record.task?.taskId
    || latest.task?.preemptionEpoch !== record.task?.preemptionEpoch || Boolean(terminalRound(latest));

  function dispatchRefused(code = 'round-finished') {
    return Object.assign(new Error(code === 'dispatch-expired'
      ? 'This input passed its six hours before it could be sent.'
      : code === 'board-route-stale'
        ? 'This mention no longer targets a member you manage. Post again with a descendant name or path.'
        : 'This round already ended. Nothing was sent for it.'), { code, terminal: true, notSent: true });
  }

  function saveDispatch(record) {
    if (!store.save(record, { dispatch: true })) throw dispatchRefused();
  }

  function rememberExecutionStart(dispatch, receipt, confirmed) {
    if (Number.isFinite(Date.parse(receipt.startedAt))) dispatch.admittedAt ??= receipt.startedAt;
    else if (confirmed && !receipt.executionPending) dispatch.admittedAt ??= now();
  }

  function claimNativeAnswers(record, answerIds, save) {
    store.db.exec('BEGIN IMMEDIATE');
    try {
      const current = store.get(record.agentId);
      if (roundMovedOn(record, current) || current.task?.cancelRequested) throw dispatchRefused();
      const consumed = current?.task?.answers?.some(answer => answerIds.includes(answer.answerId) && answer.dispatched);
      if (consumed) {
        store.db.exec('ROLLBACK');
        record.task.answers = current.task.answers;
        record.task.dispatches = current.task.dispatches;
        return false;
      }
      for (const answer of record.task.answers ?? []) {
        if (answerIds.includes(answer.answerId)) answer.dispatched = true;
      }
      save();
      store.db.exec('COMMIT');
      return true;
    } catch (error) {
      store.db.exec('ROLLBACK');
      throw error;
    }
  }

  async function followHostModel(record, dispatch, observed) {
    if (dispatch.modelReady) return;
    // Every save below happens after an await, so each one is fenced on the round this
    // dispatch belongs to: a stale copy must never overwrite a round that has moved on.
    const backend = await backendFor(record);
    const target = targetOf(record);
    if (!dispatch.model && dispatch.pendingSelection) {
      dispatch.model = await resolveRequestedPin(record, dispatch.pendingSelection.input, dispatch.pendingSelection.config);
      delete dispatch.pendingSelection;
      saveDispatch(record);
    }
    const explicit = dispatch.selectionExplicit === true && dispatch.model !== undefined;

    if (explicit) {
      // Codex applies the model on its own turn/start. Calling its selectModel would
      // either fake a selection or touch the user's defaults, so it is never used.
      dispatch.modelReady = true;
      saveDispatch(record);
      return;
    }
    // An input accepted without a new selection carries the selection frozen when the
    // caller wrote it. That value is for a future turn/start and is never compared with
    // a running turn. Only a record without any frozen value reads the live value for
    // display; a steer never sends either value.
    if (dispatch.model) {
      dispatch.modelReady = true;
      saveDispatch(record);
      return;
    }
    const current = observed && observed.modelSelectionObserved !== false && observed.currentModel
      ? observed.currentModel
      : await backend.model();
    if (current) {
      dispatch.model = { ...current };
      record.model = { ...current };
    }
    dispatch.modelReady = true;
    saveDispatch(record);
  }

  async function sendDispatch(record, message, kind = 'task', answerIds = [], requestId = uid('request'), observed, extra = {}) {
    const task = record.task;
    // The one structural gate every send path shares. A caller assigning new work writes a
    // new task first, so a finished round can never produce another turn by itself.
    if (terminalRound(record)) throw dispatchRefused();
    if (targetOf(record) === 'claude-cli') {
      const route = await verifyClaudeCliProxyIfConfigured(record);
      if (route) record._resolvedProxyRoute = route;
    }
    const baseline = Number.isSafeInteger(observed?.throughSeq)
      ? observed : await (await backendFor(record)).cursor();
    // Waiting for the cursor is asynchronous: the round is read again before the intent is
    // written, so a round that ended, closed or moved on in the meantime gets no dispatch.
    const fresh = store.get(record.agentId);
    if (!fresh || fresh.task?.taskId !== task.taskId || fresh.closed
        || fresh.task?.cancelRequested || fresh.task?.preemptionEpoch !== task.preemptionEpoch || terminalRound(fresh)) {
      throw dispatchRefused();
    }
    // `extra` is written with the dispatch, before the first save, so a reminder is
    // recognisable as one even if the process dies on the way to the native send.
    // The selection is frozen here: later pin changes must not rewrite an input that
    // is already queued or being recovered. `freezeModel` on a queued supplement
    // records that it had no pin when it was accepted, so a later pin cannot leak in.
    const { model: frozenModel, freezeModel, mode, selectionExplicit, nativeAnswerIds, rememberSettings, ...dispatchExtra } = extra;
    let selected = frozenModel !== undefined ? frozenModel
      : freezeModel === true ? undefined : record.modelPin;
    if (dispatchExtra.reminder === true) selected = await resolveRequestedPin(record, {});
    const dispatch = { requestId, message, kind, answerIds, state: 'sending', afterSeq: baseline.throughSeq, startedAt: now(),
      priority: record.task?.priority ?? record.priority ?? 'normal',
      ...(isHeadlessCli(targetOf(record)) ? { queuedOrder: kind === 'task'
        ? record.task?.queuedOrder ?? store.nextCapacityOrder() : store.nextCapacityOrder() } : {}),
      mode: mode === 'queue' ? 'queue' : mode === 'steer' ? 'steer' : record.task?.mode ?? 'steer',
      ...(selected ? { model: { ...selected } } : {}),
      ...(selectionExplicit === true && selected ? { explicitModel: true, selectionExplicit: true }
        : selectionExplicit === false ? { selectionExplicit: false } : {}),
      ...dispatchExtra };
    // A new round ends any release attempt at once: the ticket stops matching, the host's
    // own critical-point check refuses, and the subscription is restored by this write.
    const saveIntent = () => {
      invalidateRelease(record);
      if (rememberSettings && selected) record.modelPin = nameModelPin(record, selected);
      task.dispatches.push(dispatch);
      if (task.preemption?.requestId === requestId) delete task.preemption;
      record.state = 'running'; task.state = 'running';
      saveDispatch(record);
    };
    if (nativeAnswerIds) {
      if (!claimNativeAnswers(record, nativeAnswerIds, saveIntent)) return undefined;
    } else if (kind === 'board') {
      if (!store.saveBoardDispatch(record.agentId, requestId, saveIntent)) throw dispatchRefused('board-route-stale');
    } else saveIntent();
    await dispatchOnce(record, dispatch, observed);
    return dispatch;
  }

  /**
   * The same answer an adapter asks for at its own last moment, computed the same way:
   * synchronous, read-only, and from the original clock —a retry never refreshes it.
   * Adapters with their own asynchronous preparation call this right before they write.
   * @returns {'dispatch-expired'|'round-finished'|undefined} Why the write must not happen.
   */
  function writeBlockReason(agentId, { taskId, requestId, kind } = {}) {
    const record = store.get(agentId);
    if (!record || record.closed || !record.task || record.task.taskId !== taskId) return 'round-finished';
    if (record.task.cancelRequested || terminalRound(record)) return 'round-finished';
    // Accepted evidence beats age: an intent that already arrived is never blocked because
    // it is old, and a matched answer's receipt is proof of the same thing.
    const intent = requestId === undefined ? undefined
      : (record.task.dispatches ?? []).find(entry => entry.requestId === requestId);
    if (intent?.preemptedBy || (record.task.preemption && record.task.preemption.requestId !== requestId)) return 'round-finished';
    if (kind === 'compact-switch' && record.task.dispatches.at(-1)?.requestId !== requestId) return 'round-finished';
    if (intent?.accepted === true) return undefined;
    if ((kind === 'board' || (kind === 'task' && record.task.boardOnly && record.task.requestId === requestId))
        && !store.boardRouteAllowed(agentId, requestId)) return 'board-route-stale';
    if (kind === 'task') return dispatchExpired(record.task.startedAt) ? 'dispatch-expired' : undefined;
    // A final that arrived through the inbox while the adapter was preparing (a helper can
    // submit one without the name lock) ends the round for everything else: a supplement,
    // an answer or a reminder is never written after it. That final settles normally.
    if ((record.task.reports ?? []).some(report => report.final)
        || store.hasFinalNotice(agentId, record.task.taskId)) return 'round-finished';
    const item = store.supplement(requestId);
    // A direct supplement of an active round has no queue row; its own persisted intent then
    // carries the original clock, so a retry never refreshes that either.
    return dispatchExpired(item?.created ?? intent?.requestedAt ?? intent?.startedAt) ? 'dispatch-expired' : undefined;
  }

  /**
   * Seal one input that will never be sent. Only that input is closed: a supplement keeps
   * its body and the running task is untouched; the task itself becomes failed only when
   * it is the task that expired.
   */
  function sealBlockedInput(record, dispatch, reason, message) {
    const item = store.supplement(dispatch.requestId);
    if (reason === 'dispatch-expired') {
      expireInput(record, dispatch, item);
      return;
    }
    dispatch.state = 'blocked';
    dispatch.accepted = false;
    dispatch.error = { code: reason, message: message
      ?? (reason === 'round-finished' ? 'This round already ended; the input was not sent.' : 'This input was not sent.') };
    if (item) store.setSupplement(item.requestId, 'blocked', reason,
      { delivery: 'blocked', accepted: false, queued: false });
  }

  async function dispatchOnce(record, dispatch, observed,
    { pendingFirstTurn = false, recoveryNotSent = false, startOnly = false } = {}) {
    const current = store.get(record.agentId);
    if (roundMovedOn(record, current)) throw dispatchRefused();
    if (current.task.cancelRequested) return;
    if (Math.max(dispatch.nextAttemptAt ?? 0, dispatch.transportNextAttemptAt ?? 0) > Date.now()) return;
    let delivering = false;
    try {
      await followHostModel(record, dispatch, observed);
      // The model this request runs on is frozen with the dispatch, so a backend never
      // has to guess it from a catalog default that may have moved since the preflight.
      // Codex receives the model object only when the caller explicitly selected one;
      // every other turn keeps native inheritance and sends no model or effort.
      const backend = await backendFor(record);
      delivering = true;
      // Preparing the write is asynchronous, so the round is read again right before it
      // leaves: a dispatch prepared while the round was open must never land after it
      // ended, was closed or was cancelled.
      const beforeSend = store.get(record.agentId);
      if (!beforeSend || beforeSend.task?.taskId !== record.task?.taskId || beforeSend.closed
          || beforeSend.task?.cancelRequested || terminalRound(beforeSend)) {
        // Never write this copy back: it still carries the round it was prepared for, and a
        // save would overwrite whatever the newer round has already committed. The current
        // round closes itself on its own poll.
        throw dispatchRefused();
      }
      const explicit = dispatch.explicitModel === true && dispatch.model !== undefined;
      const target = targetOf(record);
      const headless = isHeadlessCli(target);
      const modern = typeof backend.rootTurn === 'function';
      // A queued input may only start a turn. Re-read the root right before the write:
      // an active root keeps it in the durable queue with the turn it waits behind.
      let root;
      if (target === 'codex-desktop') {
        try { root = await rootTurnFor(record); }
        catch (error) { root = { known: false, error }; }
        if (dispatch.mode === 'queue' && root?.known !== false && root.running) {
          Object.assign(dispatch, { state: 'queued', accepted: false, delivery: 'after-current',
            afterTurnId: root.turnId });
          if (dispatch.kind === 'supplement') saveSupplementReceipt(dispatch.requestId, 'queued', null, dispatchReceipt(dispatch));
          saveDispatch(record);
          return;
        }
        if (root?.known === false && !(pendingFirstTurn && root.reason === 'empty-rollout')) {
          // No write happened. Keep the same request in the local queue; a later poll
          // re-reads the root and starts it under this same request id.
          Object.assign(dispatch, { state: 'queued', accepted: false, delivery: 'local-pending' });
          if (dispatch.kind === 'supplement') saveSupplementReceipt(dispatch.requestId, 'queued', null, dispatchReceipt(dispatch));
          saveDispatch(record);
          return;
        }
      }
      // Persist the intended native method and its target before the RPC: a process
      // that dies after the write can only recover the route from this record.
      const method = target === 'codex-desktop'
        ? (root?.running ? 'steer' : 'start')
        : (observed?.running === true && dispatch.mode !== 'queue' ? 'steer' : 'start');
      dispatch.deliveryIntent = { method, mode: dispatch.mode,
        ...(method === 'steer' && root?.turnId ? { expectedTurnId: root.turnId } : {}),

        ...(method === 'start' && root?.turnId ? { afterTurnId: root.turnId } : {}) };
      saveDispatch(record);
      // The adapter has its own asynchronous preparation (host lock, state reads, preflight,
      // writes), so it is given the same gate to consult immediately before it writes.
      const reasonFor = () => writeBlockReason(record.agentId,
        { taskId: dispatch.taskId ?? record.task?.taskId, requestId: dispatch.requestId, kind: dispatch.kind });
      const blocked = reasonFor();
      if (blocked) throw dispatchRefused(blocked);
      // A normal steer may join a running root, but it must not open B while an earlier
      // queue row is waiting: the scheduler owns FIFO. If the root went idle after this
      // dispatch was prepared, the adapter hands it back without writing.
      const waitingRows = store.supplements(record.agentId);
      const position = waitingRows.findIndex(row => row.requestId === dispatch.requestId);
      const earlierQueue = position > 0 && waitingRows.slice(0, position).some(row =>
        row.task === record.task?.taskId && row.mode === 'queue' && row.status !== 'blocked');
      const allowStart = !(target === 'codex-desktop' && dispatch.kind === 'supplement'
        && dispatch.mode !== 'queue' && earlierQueue);
      if (headless && store.canStartQueuedWorker?.(record.agentId, dispatch.requestId, config.configFile) === false) {
        Object.assign(dispatch, { state: 'queued', accepted: false, delivery: 'local-pending' });
        if (dispatch.kind === 'supplement') saveSupplementReceipt(dispatch.requestId, 'queued', null, dispatchReceipt(dispatch));
        saveDispatch(record);
        return;
      }
      if (headless) {
        // Mark the attempt so waiters know to look for execution evidence.
        dispatch.admissionAttemptAt = now();
        saveDispatch(record);
      }
      const sent = await backend.deliver({ requestId: dispatch.requestId,
        message: dispatch.message, kind: dispatch.kind,
        priority: dispatch.priority ?? record.task?.priority ?? record.priority ?? 'normal',
        ...(dispatch.restartFresh === true ? { restartFresh: true } : {}),
        ...(dispatch.compactSwitchFrom ? { compactSwitchFrom: dispatch.compactSwitchFrom } : {}),
        writeBlockReason: reasonFor,
        allowStart,
        ...(startOnly ? { startOnly: true } : {}),
        mode: dispatch.mode === 'queue' ? 'queue' : 'steer',
        ...(dispatch.selectionExplicit === undefined ? {}
          : { selectionExplicit: dispatch.selectionExplicit === true }),
        ...(dispatch.model?.explicitFields ? { explicitFields: dispatch.model.explicitFields } : {}),

        ...(modern || isHeadlessCli(target)
          ? (dispatch.model ? { model: dispatch.model } : {})
          : (explicit ? { model: dispatch.model, explicitModel: true } : { explicitModel: false })) });
      // A native receipt names the actual route. When it does not, a Codex write is
      const nativeUnknown = target === 'codex-desktop' && dispatch.kind === 'answer'
        && sent.accepted !== true && ['unknown', 'sending'].includes(sent.status);
      const delivery = nativeUnknown ? 'unknown'
        : typeof sent.delivery === 'string' ? sent.delivery
        : (sent.reschedule === true || sent.waiting === true || sent.status === 'waiting') ? 'local-pending'
          : target === 'codex-desktop' ? (sent.accepted === true ? 'accepted-route-unknown' : sent.status ?? 'unknown')
            : sent.accepted !== true ? (['retryable', 'retrying'].includes(sent.status) ? 'local-pending' : sent.status ?? 'unknown')
              : dispatch.kind === 'answer' ? 'answered'
                : method === 'steer' ? 'current-turn' : 'new-turn';
      const accepted = sent.accepted === true || deliveryAccepted(delivery);
      if (headless) rememberExecutionStart(dispatch, sent, accepted);
      const state = accepted ? 'running'
        : ['after-current', 'local-pending', 'answer-pending'].includes(delivery) ? 'queued'
          : delivery === 'blocked' ? 'blocked' : ['unknown', 'accepted-route-unknown'].includes(delivery) ? 'unknown'
            : ['rejected', 'failed'].includes(sent.status) ? 'failed' : sent.status ?? 'failed';
      Object.assign(dispatch, { delivery, state, accepted,
        ...(sent.turnId ? { turnId: sent.turnId } : {}),
        ...(accepted ? { actualEffort: sent.actualEffort ?? null } : {}),
        ...(accepted && Object.hasOwn(sent, 'actualModel') ? { actualModel: sent.actualModel }
          : accepted && dispatch.deliveryModel?.model ? { actualModel: dispatch.deliveryModel.model } : {}),
        ...(accepted && sent.effortAdjustment ? { effortAdjustment: sent.effortAdjustment } : {}),
        ...(accepted && sent.actualEffort != null ? { actualEffortSource: sent.actualEffortSource ?? (isHeadlessCli(target) ? 'host-readback' : 'native-turn-start') } : {}),
        ...(sent.afterTurnId ?? (delivery === 'after-current' ? sent.turnId ?? root?.turnId : undefined)
          ? { afterTurnId: sent.afterTurnId ?? sent.turnId ?? root?.turnId } : {}),
        ...(sent.afterSeq !== undefined ? { afterSeq: sent.afterSeq } : {}),
        ...(accepted ? { error: undefined, nextAttemptAt: undefined } : {}),
        ...(state === 'failed' && sent.error ? { error: safeError(sent.error) } : {}) });
      // A steer into the current turn has only that turnId; an afterTurnId here is
      // the queued-wait route it never took. A queue row that opened B keeps its
      // known A as history.
      if (delivery === 'current-turn') delete dispatch.afterTurnId;

      if (accepted && explicit && target === 'codex-desktop') {
        // The native turn now runs with the pinned model; record the real display value
        // and only now make it the name's intended selection. A refused or still
        // waiting input never changes the pin.
        record.model = { ...dispatch.model };
        rememberAcceptedCodexPin(record, dispatch);
      }
      if (dispatch.kind === 'supplement') {
        saveSupplementReceipt(dispatch.requestId, accepted ? 'accepted'
          : delivery === 'blocked' ? 'blocked' : delivery === 'unknown' ? 'unknown' : 'queued',
        accepted ? null : dispatch.error?.code ?? sent.reason ?? null, dispatchReceipt(dispatch));
      }
      if (!accepted && (['retryable', 'retrying'].includes(dispatch.state)
          || (sent.status === 'retryable' && dispatch.state !== 'queued'))) {

        dispatch.state = 'retrying'; deferRetry(dispatch);
      }
    } catch (error) {
      // This attempt began before a confirmed recovery; it cannot overwrite newer state.
      if (supersededRead(error)) { announceWork(record.agentId); return; }
      if (error.code === 'worker-capacity') {
        Object.assign(dispatch, { state: 'retrying', accepted: false, delivery: 'local-pending',
          error: { ...safeError(error), reason: error.reason, ...error.detail } });
        deferRetry(dispatch);
        dispatch.nextAttemptAt = Math.min(dispatch.nextAttemptAt, Date.now() + workerCapacityRetryMs(dispatch));
        if (dispatch.kind === 'supplement') {
          saveSupplementReceipt(dispatch.requestId, 'queued', 'worker-capacity', dispatchReceipt(dispatch));
        }
        saveDispatch(record);
        return;
      }
      // The adapter refused at its own last moment and proved nothing was written. A round
      // that moved on, closed or ended must not have this copy saved back over it; a round
      // that is merely too old seals this one input and keeps everything else.
      if (error?.notSent === true && error?.terminal === true) {
        const code = error.code;
        const reason = code === 'dispatch-expired' ? 'dispatch-expired'
          : ['round-finished', 'task-cancelled', 'final-submitted', 'task-changed'].includes(code) ? 'round-finished'
            : code ?? 'send-blocked';
        const latest = store.get(record.agentId);
        if (!roundMovedOn(record, latest) && !latest.task?.cancelRequested) {
          sealBlockedInput(record, dispatch, reason, error.message);
          saveDispatch(record);
        }
        throw error;
      }
      // A model request that cannot be resolved is a caller-visible refusal, never a
      // transient transport failure: retrying it would loop forever and hide the typo.
      const modelError = ['model-required', 'model-required-for-effort', 'model-not-found',
        'effort-not-supported', 'model-default-invalid', 'codex-model-change-while-running'].includes(error.code);
      const registrationUnavailable = error.code === 'codex-report-not-ready'
        && targetOf(record) === 'codex-desktop' && dispatch.kind === 'answer'
        && recoveryNotSent === true;

      const retryable = !modelError && (error.notSent === true || error.retryableRead === true || registrationUnavailable
        || (!delivering || error.code === 'agent-busy'));
      const state = error.terminal === true || modelError ? 'failed'
        : !delivering ? 'retrying'
          : error.uncertain ? 'unknown' : retryable ? 'retrying' : 'failed';
      Object.assign(dispatch, { state, ...(state === 'unknown' ? { delivery: 'unknown' } : {}),
        afterSeq: error.afterSeq ?? dispatch.afterSeq, error: safeError(error) });
      if (registrationUnavailable && state === 'retrying') dispatch.delivery = 'local-pending';
      if (dispatch.state === 'retrying') {
        if (targetOf(record) === 'codex-desktop' && /^codex-native-rpc-(unavailable|timeout|response-timeout|closed)$/.test(error.code ?? '')) {
          deferTransportRetry(dispatch, error);
        }
        else deferRetry(dispatch);
      }
    }
    saveDispatch(record);
    const latest = store.get(record.agentId);
    if (latest?.task?.taskId === record.task.taskId && latest.task.cancelRequested) {
      record.task.cancelRequested = true;
      record.task.cancelVerified = false;
      store.save(record);
      const result = await (await checkHost(record)).cancel();
      retainCancelError(record, result);
      if (result.cancelRequested === true) {
        store.confirmCancel(record, result);
        record.task.cancelVerified = true;
        record.task.cancelPending = result.cancelPending === true;
        store.save(record);
      }
    }
  }

  function deferTransportRetry(value, error) {
    value.transportRetryAttempts = (value.transportRetryAttempts ?? 0) + 1;
    value.transportNextAttemptAt = Date.now() + Math.min(2000, 500 * 2 ** Math.min(value.transportRetryAttempts - 1, 2));
    value.transportWaitFault = error.transportFaultSequence ? { owner: transportWaitOwner, sequence: error.transportFaultSequence } : undefined;
  }

  function clearRecoveredWait(value, legacyStates, sequence) {
    // Sequences only compare inside the service that recorded them. A restarted
    // monitor can release prior-process waits on its own first confirmed read.
    if (value.transportWaitFault?.owner === transportWaitOwner && value.transportWaitFault.sequence > sequence) return false;
    if (value.transportNextAttemptAt !== undefined) {
      delete value.transportNextAttemptAt;
      delete value.transportRetryAttempts;
      delete value.transportWaitFault;
      if (value.nextAttemptAt !== undefined) value.transportLegacyCleared = true;
      return true;
    }
    if (value.transportLegacyCleared || !legacyStates.includes(value.state) || value.nextAttemptAt === undefined ||
        !/^codex-native-rpc-(unavailable|timeout|response-timeout|closed)$/.test(value.error?.code ?? '')) return false;
    delete value.nextAttemptAt;
    delete value.retryAttempts;
    return true;
  }

  function deferRetry(value) {
    value.retryAttempts = (value.retryAttempts ?? 0) + 1;
    value.nextAttemptAt = Date.now() + retryDelayMs(value.retryAttempts);
  }

  function firstDispatchDeferred(record) {
    const dispatches = record.task?.dispatches ?? [];
    const first = dispatches[0];
    // A supplementary input's backoff must never stop observation or delivery
    // for work already admitted by the native session.
    return !record.task?.cancelRequested && dispatches.length === 1 && first.kind === 'task'
      && !first.accepted && first.state === 'retrying' && Math.max(first.nextAttemptAt ?? 0, first.transportNextAttemptAt ?? 0) > Date.now();
  }

  // A native refusal is often a normal return value, not an exception. Keep its
  // bounded explanation with the cancellation intent so observe() cannot erase it.
  function retainCancelError(record, result) {
    const task = record.task;
    if (result.treeSettled === true) { task.cancelError = undefined; return; }
    const rounds = (result.cancelRounds ?? []).slice(-3);
    const refused = rounds.some(round => round.action === 'stop-tasks-unsupported'
      || (round.action === 'interrupt-root' && round.interrupted === false)
      || (round.detail ?? []).some(row => row.clicked === false));
    if (result.cancelRequested !== false && !refused) return;
    const details = rounds.map(round => ({ action: round.action,
      ...(round.reason ? { reason: compactText(String(round.reason), 200) } : {}),
      ...(round.status ? { status: round.status } : {}),
      ...(typeof round.clicked === 'number' ? { clicked: round.clicked } : {}),
      ...(typeof round.remaining === 'number' ? { remaining: round.remaining } : {}),
      ...(round.detail?.length ? { rows: round.detail.slice(0, 4).map(row => ({
        row: compactText(String(row.rowText ?? ''), 200), clicked: row.clicked === true, state: row.state,
        ...(row.error ? { error: { code: row.error.code ?? 'native-stop-refused',
          message: compactText(String(row.error.message ?? ''), 240) } } : {}),
      })) } : {}),
    }));
    task.cancelError = { code: result.cancelRequested === false ? 'native-cancel-unconfirmed' : 'native-cancel-partial',
      message: result.cancelRequested === false
        ? 'The native host has not accepted a stop. Cancellation remains pending and will retry.'
        : 'The native host refused part of the stop. Cancellation remains pending and will retry.',
      detail: { ...(result.reason ? { reason: compactText(String(result.reason), 200) } : {}), rounds: details } };
    deferRetry(record);
    store.save(record);
  }

  async function prepare(record) {
    const backend = await checkHost(record, { creation: true });
    store.save(record);
    const created = await backend.create();
    if (created.sessionId !== record.sessionId || created.modelRequestsStarted !== 0) throw new Error(`${backend.labels?.host ?? targetOf(record)} did not confirm the requested empty subagent.`);
    // The first native turn applies the member selection.
    if (!record.modelPin) record.model = created.model;
    record.created = true; record.state = 'idle'; record.error = undefined; store.save(record);
  }

  async function negotiateTree(record, force = false) {
    if (!force && record.task.treeProtocol === TREE_PROTOCOL && record.task.reportProtocol === REPORT_PROTOCOL) return;
    const backend = await checkHost(record, { taskTree: true });
    const after = record.task.dispatches[0]?.afterSeq;
    const started = await backend.beginTask({
      ...(Number.isSafeInteger(after) && after >= -1 ? { taskStartSeq: after } : {}) });
    if (started.treeProtocol !== TREE_PROTOCOL) throw treeProtocolError(hostLabel(record));
    if (started.reportProtocol !== REPORT_PROTOCOL) throw reportProtocolError(hostLabel(record));
    record.task.treeProtocol = TREE_PROTOCOL;
    record.task.reportProtocol = REPORT_PROTOCOL;
    if (record.task.cancelRequested) store.save(record);
    else saveDispatch(record);
    return started;
  }

  async function beginTask(record) {
    const baseline = startWorkspaceBaseline(record);
    try {
      const observed = await negotiateTree(record, true);
      // A task freezes its selection at creation. The desktop first dispatch is
      // delayed through the worker queue, so reading the live pin here would let a
      // later change rewrite an input the caller had already accepted.
      const frozen = Object.prototype.hasOwnProperty.call(record.task, 'modelSelection')
        ? { model: record.task.modelSelection, freezeModel: true,
          selectionExplicit: record.task.selectionExplicit === true,
          ...(record.task.pendingSelection ? { pendingSelection: record.task.pendingSelection } : {}) } : {};
      await sendDispatch(record, record.task.message, 'task', [], record.task.requestId, observed, frozen);
    } finally { trackWorkspaceBaseline(record, baseline); }
  }

  async function recoverDispatch(record, dispatch, { allowResend = true } = {}) {
    if (dispatch.expired) return;
    const headless = isHeadlessCli(targetOf(record));
    const headlessSupplement = headless && dispatch.kind === 'supplement';
    if (dispatch.accepted) {
      if (headless && dispatch.admissionAttemptAt && !dispatch.admittedAt) {
        const receipt = await (await backendFor(record)).receipt({ requestId: dispatch.requestId });
        if (receipt) rememberExecutionStart(dispatch, receipt, receipt.status === 'accepted');
      }
      return;
    }
    // Only a Codex answer may be recovered from a failed row left by an older
    // SQLite build; every other dispatch keeps the original recoverable states.
    const answer = dispatch.kind === 'answer' && targetOf(record) === 'codex-desktop';
    const recoverable = answer ? ['sending', 'retrying', 'unknown', 'queued', 'failed']
      : ['sending', 'retrying', 'unknown', 'queued'];
    if (!recoverable.includes(dispatch.state)) return;
    if (Math.max(dispatch.nextAttemptAt ?? 0, dispatch.transportNextAttemptAt ?? 0) > Date.now()) return;
    // The backend owns its own receipt format; undefined means this saved intent
    // never reached a native write.
    const receipt = await (await backendFor(record)).receipt({ requestId: dispatch.requestId });
    if (!receipt) {
      if (!['sending', 'retrying', 'queued'].includes(dispatch.state)) return;
      // The receipt is written before entering the native send. No receipt means
      // this intent never reached that send; keep the exact request ID. A direct
      // answer or a first task dispatch has no supplement row, so this loop is the
      // only place that can retry it after a transient root read.

      if (!allowResend) return 'not-sent';
      await dispatchOnce(record, dispatch);
      return;
    }
    dispatch.afterSeq = receipt.afterSeq ?? dispatch.afterSeq;
    if (headless) rememberExecutionStart(dispatch, receipt, receipt.status === 'accepted');
    if (headlessSupplement && ['unknown', 'sending'].includes(receipt.status)) {
      Object.assign(dispatch, { state: 'unknown', delivery: 'unknown' });
      return;
    }
    if (answer && (['unknown', 'sending'].includes(receipt.status)
        || (['waiting', 'retryable'].includes(receipt.status) && receipt.verifiedNotSent !== true))) {
      // The answer write may have landed; read-only recovery must never replay it.
      Object.assign(dispatch, { state: 'unknown', accepted: false, delivery: 'unknown',
        nextAttemptAt: undefined,
        ...(dispatch.error ? {} : { error: { code: 'answer-outcome-unknown',
          message: 'The native answer write was not proven; it will not be sent again.' } }) });
      return 'unknown';
    }
    // A start that lost a race to another turn returns waiting/after-current with
    // notSent. Wait until that root is idle, then write under the same request id;
    // never steer into a turn this answer does not own and never duplicate it.
    if (answer && receipt.status === 'waiting') {
      let root;
      try { root = await rootTurnFor(record); } catch { root = { known: false }; }
      if (root.known === false || root.running) {
        Object.assign(dispatch, { state: 'queued', accepted: false, delivery: 'after-current',
          ...(receipt.afterTurnId ? { afterTurnId: receipt.afterTurnId } : {}) });
        return 'waiting';
      }
      delete dispatch.afterTurnId;
      if (!allowResend) return 'not-sent';
      await dispatchOnce(record, dispatch, undefined, { recoveryNotSent: true, startOnly: true });
      return;
    }
    // A proven pre-write answer retry has its own recovery path below.
    const answerRetryable = answer && receipt.status === 'retryable';
    if (!answerRetryable && (receipt.delivery === 'after-current' || receipt.delivery === 'local-pending')) {
      Object.assign(dispatch, { state: 'queued', accepted: false, delivery: receipt.delivery,
        ...(receipt.afterTurnId ? { afterTurnId: receipt.afterTurnId } : {}) });
      return;
    }
    if (receipt.status === 'accepted') Object.assign(dispatch, { accepted: true, state: 'running', error: undefined, failure: undefined, nextAttemptAt: undefined, retryAttempts: undefined,
      delivery: Object.hasOwn(receipt, 'delivery') ? receipt.delivery : 'accepted-route-unknown',
      ...(receipt.turnId ? { turnId: receipt.turnId } : {}),
      ...(Object.hasOwn(receipt, 'actualEffort') ? { actualEffort: receipt.actualEffort } : {}),
      ...(receipt.actualEffort != null && receipt.actualEffortSource ? { actualEffortSource: receipt.actualEffortSource } : {}),
      ...(receipt.effortAdjustment ? { effortAdjustment: receipt.effortAdjustment } : {}),
      ...(Object.hasOwn(receipt, 'actualModel') ? { actualModel: receipt.actualModel } : {}),
      ...(receipt.afterTurnId ? { afterTurnId: receipt.afterTurnId } : {}) });
    if (receipt.status === 'accepted' && receipt.delivery === 'current-turn') delete dispatch.afterTurnId;
    if (receipt.status === 'accepted') rememberAcceptedCodexPin(record, dispatch);

    if (receipt.status === 'rejected') {
      dispatch.state = 'failed'; dispatch.accepted = false; dispatch.delivery = 'blocked';
      if (answer) dispatch.error ??= { code: 'codex-delivery-refused',
        message: 'The native side rejected this answer; it was not written.' };
      else dispatch.error = receipt.error ?? { code: receipt.code ?? 'send-rejected', message: receipt.message ?? 'The input was not accepted.' };
    }
    if (receipt.status === 'failed') {
      dispatch.state = 'failed'; dispatch.accepted = false; dispatch.delivery = 'blocked';
      dispatch.error = receipt.error ?? { code: receipt.code ?? 'send-rejected', message: receipt.message ?? 'The input was not accepted.' };
    }
    if (receipt.status === 'retryable') {

      // Headless adapters return retryable only when the same request can be
      // retried before the native write, including a missing attempt directory.
      if (!answer && !headlessSupplement && dispatch.state === 'unknown' && receipt.notSent !== true) return;
      if (!allowResend) return 'not-sent';
      // The acknowledged thread may have an empty rollout until its first turn starts.
      // The adapter retries that exact start only after a receipt proves it was not sent.
      const pendingFirstTurn = receipt.verifiedNotSent === true && receipt.pendingFirstTurn === true;
      // Only a steer the native side proved it rejected turns this recovery into
      // "wait for a new turn". An ordinary read-only retry keeps the original steer
      // behaviour: the answer may still need to join its own live turn A.
      const rejectedSteer = answer && receipt.reschedule?.notSent === true
        && receipt.reschedule.reason === 'steer-turn-ended';
      if (rejectedSteer) {
        let root;
        try { root = await rootTurnFor(record); } catch { root = { known: false }; }
        const expected = receipt.intent?.expectedTurnId;
        if (root.known === false || (root.running && expected !== root.turnId)) {
          Object.assign(dispatch, { state: 'queued', accepted: false, delivery: 'after-current',
            ...(root.turnId ? { afterTurnId: root.turnId } : {}) });
          return 'waiting';
        }
        delete dispatch.afterTurnId;
      }
      await dispatchOnce(record, dispatch, undefined,
        { pendingFirstTurn, recoveryNotSent: answer, startOnly: rejectedSteer });
    }
  }

  async function expiredReceipt(record, dispatch) {
    if (!dispatch) return 'not-sent';
    if (dispatch.accepted === true) return 'accepted';
    try {
      const backend = await backendFor(record);
      const receipt = await backend.receipt({ requestId: dispatch.requestId });
      dispatch.afterSeq = receipt?.afterSeq ?? dispatch.afterSeq;
      if (receipt && isHeadlessCli(targetOf(record))) rememberExecutionStart(dispatch, receipt, receipt.status === 'accepted');
      if (receipt?.status === 'accepted') {
        Object.assign(dispatch, { accepted: true, state: 'running', error: undefined,
          delivery: Object.hasOwn(receipt, 'delivery') ? receipt.delivery : 'accepted-route-unknown',
          ...(receipt.turnId ? { turnId: receipt.turnId } : {}),
          ...(Object.hasOwn(receipt, 'actualEffort') ? { actualEffort: receipt.actualEffort } : {}),
          ...(receipt.actualEffort != null && receipt.actualEffortSource ? { actualEffortSource: receipt.actualEffortSource } : {}),
          ...(receipt.effortAdjustment ? { effortAdjustment: receipt.effortAdjustment } : {}),
          ...(Object.hasOwn(receipt, 'actualModel') ? { actualModel: receipt.actualModel } : {}),
          ...(receipt.afterTurnId ? { afterTurnId: receipt.afterTurnId } : {}),
          nextAttemptAt: undefined, retryAttempts: undefined });
        if (receipt.delivery === 'current-turn') delete dispatch.afterTurnId;
        rememberAcceptedCodexPin(record, dispatch);

        return 'accepted';
      }
      // Only a Codex answer waiting receipt that carries its own no-write evidence is
      // proof of no write. A bare waiting status from another backend or an older
      // adapter may mean a different thing and is never promoted to proof here.
      if (dispatch.kind === 'answer' && targetOf(record) === 'codex-desktop'
          && ['waiting', 'retryable'].includes(receipt?.status)) {
        return receipt.verifiedNotSent === true ? 'not-sent' : 'unknown';
      }
      if (dispatch.kind === 'supplement' && isHeadlessCli(targetOf(record))) {
        // The CLI adapters persist a receipt before startup. Their retryable status
        // also covers a saved intent whose native attempt never appeared.
        if (!dispatch.admittedAt && !receipt?.executionPending
            && (receipt?.verifiedNotSent === true || receipt?.notSent === true || receipt?.status === 'retryable'
              || (!receipt && ['sending', 'retrying', 'queued'].includes(dispatch.state)))) return 'not-sent';
      } else if (['rejected', 'retryable', 'failed'].includes(receipt?.status)
          || (!receipt && ['sending', 'retrying', 'failed'].includes(dispatch.state))) return 'not-sent';
      const turn = await backend.turn({ requestId: dispatch.requestId,
        ...(Number.isSafeInteger(dispatch.afterSeq) ? { afterSeq: dispatch.afterSeq } : {}),
        timeoutSeconds: 0, maxMessages: 100 });
      if (turn?.correlation === 'request-id' && ['running', 'ended'].includes(turn.state)) {
        Object.assign(dispatch, { accepted: true, state: turn.state === 'running' ? 'running' : endedState(turn.completionReason),
          error: undefined, nextAttemptAt: undefined, retryAttempts: undefined,
          ...(turn.state === 'ended' ? { endSeq: turn.endSeq, failure: turn.failure ?? modelTurnError(turn.completionReason) } : {}) });
        return 'accepted';
      }
    } catch { /* The original write could not be confirmed. */ }
    return 'unknown';
  }

  /**
   * Deliver every supplement that is due, in rowid order, under the schedule the
   * native root allows: an answer always takes the next turn; a steer joins the
   * running root; a queue starts one turn of its own only after the root is idle.
   * One call starts at most one new turn. Waiting is durable and never resent when
   * the write outcome is unknown.
   */
  async function drainSupplements(record, { view: suppliedView } = {}) {
    const task = record.task;
    if (!task) return;
    if (task.cancelRequested) store.blockQueued(record.agentId, task.taskId, 'task-cancelled');
    else if ((task.reports ?? []).some(report => report.final)) store.blockQueued(record.agentId, task.taskId, 'final-submitted');
    const sealed = task.cancelRequested || (task.reports ?? []).some(report => report.final);
    // An answer that is ready — or whose continuation is still an unaccepted local
    // intent — owns the next turn. Any queue behind it waits even when this same
    // poll already sees an idle root; the dispatch loop retries the answer first.
    // A direct answer's dispatch shares its answerId; an internal dispatch is linked
    // through the question ids it consumed, never through the answerId itself.
    const answerDispatchPending = dispatch => dispatch.kind === 'answer'
      && dispatch.accepted !== true
      && !['blocked', 'failed', 'cancelled', 'unknown'].includes(dispatch.state);
    const readyAnswers = (task.answers ?? []).some(answer => !answer.dispatched
      || (task.dispatches ?? []).some(dispatch => answerDispatchPending(dispatch)
        && (dispatch.requestId === answer.answerId
          || (answer.questionIds ?? []).some(id => (dispatch.answerIds ?? []).includes(id)))));
    if (!sealed && (!(task.dispatches?.[0]?.accepted) || readyAnswers)) return;
    const target = targetOf(record);
    const headless = isHeadlessCli(target);
    let view = suppliedView;
    const loadView = async () => view ??= await observe(record);
    let root;
    if (!sealed && target === 'codex-desktop') {
      try { root = await rootTurnFor(record); }
      catch { root = { known: false }; }
    }

    /** Start or steer this one input under its own request id and persist its receipt. */
    const startItem = async (item, mode) => {
      const current = store.get(record.agentId);
      if (!current || current.task?.taskId !== task.taskId) return undefined;
      // Re-read the target's own state before using legacy headless steer.
      if (headless && mode === 'steer') {
        const latest = await observe(record);
        if (latest.running === true) {
          saveSupplementReceipt(item.requestId, 'blocked', 'mode-unsupported',
            { delivery: 'blocked', mode, accepted: false, queued: false });
          return undefined;
        }
        view = latest;
      }
      store.setSupplement(item.requestId, 'sending');
      // Mutate the record this poll is saving, not a second copy: a later save of the
      // poll's own record would otherwise erase the dispatch this start just wrote.
      const targetRecord = record.task?.taskId === task.taskId ? record : current;
      store.saveTaskKey(record.ownerId, record.agentId, item.requestId, task.taskId);
      const dispatch = await sendDispatch(targetRecord, item.message, 'supplement', [], item.requestId, view,
        { model: item.selection, freezeModel: true, mode, ...(item.priority ? { priority: item.priority } : {}),
          ...(item.selectionExplicit === undefined ? {}
            : { selectionExplicit: item.selectionExplicit === true }) });
      if (dispatch.expired) return dispatch;
      const receipt = dispatchReceipt(dispatch);
      if (dispatch.accepted) saveSupplementReceipt(item.requestId, 'accepted', null, receipt);
      else if (dispatch.delivery === 'after-current' || dispatch.delivery === 'local-pending'
        || dispatch.state === 'queued' || dispatch.state === 'retrying') saveSupplementReceipt(item.requestId, 'queued', null, receipt);
      else saveSupplementReceipt(item.requestId, dispatch.state === 'failed' ? 'blocked' : 'unknown',
        dispatch.error?.code ?? (dispatch.state === 'failed' ? 'send-failed' : 'acceptance-unknown'), receipt);
      return dispatch;
    };

    /** Later queue rows wait behind the turn that just opened, not the earlier one. */
    const retargetWaiting = (startedId, turnId) => {
      if (typeof turnId !== 'string' || !turnId) return;
      for (const other of store.supplements(record.agentId)) {
        if (other.requestId === startedId || other.mode !== 'queue' || other.status !== 'queued') continue;
        const prior = (task.dispatches ?? []).find(entry => entry.requestId === other.requestId);
        if (prior?.accepted === true) continue;
        saveSupplementReceipt(other.requestId, 'queued', null,
          { delivery: 'after-current', afterTurnId: turnId, mode: 'queue', accepted: false, queued: true });
      }
    };
    for (const item of store.supplements(record.agentId)) {
      // A blocked row keeps its original reason even when the task has since changed.
      if (item.status === 'blocked') continue;
      if (item.task !== task.taskId) { store.setSupplement(item.requestId, 'blocked', 'task-changed'); continue; }
      // The age check runs again immediately before the send, from the moment the caller
      // wrote the supplement: waiting behind anything does not extend its six hours.
      const current = store.get(record.agentId);
      if (!current || current.ownerId !== item.owner || current.sessionId !== item.session || current.task?.taskId !== item.task) {
        store.setSupplement(item.requestId, 'blocked', current?.task?.taskId !== item.task ? 'task-changed' : current?.task?.cancelRequested ? 'task-cancelled' : 'task-closed'); return;
      }
      const prior = (task.dispatches ?? []).find(dispatch => dispatch.requestId === item.requestId);
      if (dispatchExpired(item.created) && prior?.accepted !== true) {
        await expireQueuedInput(record, item, prior);
        saveDispatch(record);
        continue;
      }
      if (prior) {
        // A queue request that was never written waits under its original id. When the
        // root is idle it starts; while the root runs it stays after the same turn.
        const checkCliReceipt = headless && (item.status !== 'queued' || ['sending', 'unknown'].includes(prior.state));
        if (prior.accepted !== true && !checkCliReceipt
            && (prior.state === 'queued' || prior.delivery === 'after-current' || prior.delivery === 'local-pending')) {
          if (sealed) {
            prior.state = 'blocked';
            saveSupplementReceipt(item.requestId, 'blocked', record.task.cancelRequested ? 'task-cancelled' : 'final-submitted');
            saveDispatch(record);
            continue;
          }
          if (target === 'codex-desktop') {
            if (!root || root.known === false) {
              saveSupplementReceipt(item.requestId, 'queued', null, { ...dispatchReceipt(prior), delivery: 'local-pending' });
              return;
            }
            if (root.running) {
              if (prior.mode === 'queue') {
                Object.assign(prior, { state: 'queued', delivery: 'after-current', afterTurnId: root.turnId });
                saveSupplementReceipt(item.requestId, 'queued', null, dispatchReceipt(prior));
                saveDispatch(record);
                continue;
              }
              // A steer that was only queued locally still belongs in the running turn.
            }
          }
          await dispatchOnce(record, prior, view);
          if (prior.expired) continue;
          if (prior.accepted) {
            saveSupplementReceipt(item.requestId, 'accepted', null, dispatchReceipt(prior));
            continue;
          }
          saveSupplementReceipt(item.requestId, prior.state === 'failed' ? 'blocked'
            : prior.state === 'unknown' ? 'unknown' : 'queued',
          prior.error?.code ?? null, dispatchReceipt(prior));
          if (prior.state !== 'queued' && prior.state !== 'retrying') return;
          continue;
        }
        const recovered = await recoverDispatch(record, prior, { allowResend: false });
        if (prior.expired) continue;
        if (recovered === 'not-sent') {
          const latestView = sealed ? undefined : await loadView();
          if (sealed || (latestView.reports ?? []).some(report => report.final)) {
            store.setSupplement(item.requestId, 'blocked', record.task.cancelRequested ? 'task-cancelled' : 'final-submitted');
            prior.state = 'blocked';
            store.save(record);
            continue;
          }
          await dispatchOnce(record, prior, latestView);
          if (prior.expired) continue;
        }
        if (!prior.accepted && prior.state !== 'failed' && Number.isSafeInteger(prior.afterSeq)) {
          const observed = await (await backendFor(record)).turn({ requestId: prior.requestId,
            afterSeq: prior.afterSeq, timeoutSeconds: 0, maxMessages: 100 });
          if (observed.state === 'ended' && observed.correlation === 'request-id') Object.assign(prior,
            { accepted: true, state: endedState(observed.completionReason), endSeq: observed.endSeq, error: undefined, nextAttemptAt: undefined, retryAttempts: undefined,
              failure: observed.failure ?? modelTurnError(observed.completionReason) });
        }
        store.save(record);
        if (prior.accepted) { saveSupplementReceipt(item.requestId, 'accepted', null, dispatchReceipt(prior)); continue; }
        saveSupplementReceipt(item.requestId, prior.state === 'failed' ? 'blocked' : 'unknown',
          prior.error?.code ?? (prior.state === 'failed' ? 'send-failed' : 'acceptance-unknown'), dispatchReceipt(prior));
        return;
      }
      const priorAnswer = (record.task.answers ?? []).find(answer => answer.answerId === item.requestId);
      if (priorAnswer && sealed) {
        saveSupplementReceipt(item.requestId, priorAnswer.questionIds ? 'accepted' : 'unknown',
          priorAnswer.questionIds ? null : 'answer-confirmation-unknown',
          { delivery: priorAnswer.questionIds ? 'answer-pending' : 'unknown' });
        if (!priorAnswer.questionIds) return;
        continue;
      }
      if (current.closed || current.task.cancelRequested || ['cleaning','cleanup_failed','cancelled','failed','idle','delivery_pending'].includes(current.state)) {
        store.setSupplement(item.requestId, 'blocked', current.task.cancelRequested ? 'task-cancelled' : 'task-closed'); continue;
      }
      if (priorAnswer) {
        recoverLegacyAnswer(record, priorAnswer);
        if (!priorAnswer.questionIds) {
          store.setSupplement(item.requestId, 'blocked', 'explicit-answer-required');
          continue;
        }
        saveSupplementReceipt(item.requestId, 'accepted', null,
          { delivery: priorAnswer.nativeAnswered ? 'answered' : 'answer-pending', mode: 'steer' });
        if (!priorAnswer.dispatched) return;
        continue;
      }
      const scheduled = await loadView();
      if ((scheduled.reports ?? []).some(report => report.final)) {
        store.blockQueued(record.agentId, record.task.taskId, 'final-submitted');
        store.setSupplement(item.requestId, 'blocked', 'final-submitted'); return;
      }
      const mode = item.mode === 'queue' ? 'queue' : 'steer';
      const pendingQuestion = pendingIn(scheduled).length > 0 || store.openQuestions(record).unanswered > 0;
      if (pendingQuestion) {
        if (headless && item.status !== 'queued') return;
        if (root?.running) saveSupplementReceipt(item.requestId, 'queued', null,
          { delivery: 'after-current', afterTurnId: root.turnId, mode: 'queue' });
        else saveSupplementReceipt(item.requestId, 'queued', null, { delivery: 'local-pending', mode: 'queue' });
        continue;
      }
      if (headless) {
        // A headless CLI turn owns its session until the process exits. Every ordinary
        // supplement waits between turns; an explicit steer was refused at the entry.
        // Let the monitor settle an actual CLI failure before scheduling another input.
        if (scheduled.turnFailure
            && scheduled.turnFailure.requestId === task.dispatches.findLast(dispatch => !dispatch.reminder)?.requestId) return;
        if (scheduled.running === true) {
          if (item.status === 'queued') saveSupplementReceipt(item.requestId, 'queued', null,
            { delivery: 'after-current', mode: 'queue' });
          return;
        }
        if (item.status !== 'queued') {
          const receipt = await (await backendFor(record)).receipt({ requestId: item.requestId });
          if (receipt?.status === 'accepted') {
            saveSupplementReceipt(item.requestId, 'accepted', null, { delivery: 'accepted-route-unknown', accepted: true });
            continue;
          }
          if (['rejected', 'failed'].includes(receipt?.status)) {
            saveSupplementReceipt(item.requestId, 'blocked', receipt.error?.code ?? 'send-failed');
            continue;
          }
          // The sending row is written before the dispatch intent. If neither
          // intent nor native receipt exists, the write could never have started.
          if (receipt?.status !== 'retryable' && (receipt || item.status === 'unknown')) return;
        }
        const started = await startItem(item, mode);
        if (started?.delivery === 'new-turn') retargetWaiting(item.requestId, started.turnId);
        return;
      }

      // Codex: only the root turn decides. An unreadable root leaves everything local.
      if (!root || root.known === false) {
        saveSupplementReceipt(item.requestId, 'queued', null, { delivery: 'local-pending', mode });
        return;
      }
      if (root.running) {
        // The write-time check uses the native catalog/wire comparison. A different
        // selection is blocked with its own reason; an unprovable one stays local and
        // is checked again on a later poll. Neither writes or changes the name pin.
        if (item.selectionExplicit === true && item.selection) {
          let status;
          try { status = await rootSelectionMatch(record, item.selection, root); }
          catch { status = 'unknown'; }
          if (status === 'different') {
            saveSupplementReceipt(item.requestId, 'blocked', 'codex-model-change-while-running',
              { delivery: 'blocked', mode, accepted: false, queued: false });
            continue;
          }
          if (status !== 'same') {
            saveSupplementReceipt(item.requestId, 'queued', null,
              { delivery: 'local-pending', mode, accepted: false, queued: true });
            return;
          }
        }
        if (mode === 'queue') {
          saveSupplementReceipt(item.requestId, 'queued', null,
            { delivery: 'after-current', afterTurnId: root.turnId, mode: 'queue' });
          continue;
        }
        await startItem(item, 'steer');
        continue;
      }
      const started = await startItem(item, mode);
      if (started?.delivery === 'new-turn') retargetWaiting(item.requestId, started.turnId);
      return;
    }
  }

  /** Does this queued supplement already have accepted evidence on the round? */
  function inputAccepted(record, item) {
    const dispatch = (record.task?.dispatches ?? []).find(entry => entry.requestId === item.requestId);
    if (dispatch?.accepted === true) return true;
    const answer = (record.task?.answers ?? []).find(entry => entry.answerId === item.requestId);
    return Boolean(answer?.questionIds?.length);
  }

  function expireInput(record, dispatch, item, outcome = 'not-sent') {
    const unconfirmed = outcome === 'unknown';
    const createdAt = item?.created ?? (dispatch?.kind === 'task' ? record.task.startedAt
      : dispatch?.requestedAt ?? dispatch?.startedAt);
    const reason = 'dispatch-expired';
    if (dispatch) Object.assign(dispatch, { state: dispatch.kind === 'answer' ? 'unknown' : 'blocked',
      accepted: false, expired: reason,
      // The answer's public row says blocked only when the native receipt proved
      // nothing was written; an unproven write keeps the unknown label. Its state
      // stays unknown either way, which is what lets a final report settle.
      ...(dispatch.kind === 'answer' ? { delivery: unconfirmed ? 'unknown' : 'blocked' } : {}),
      nextAttemptAt: undefined, error: { code: reason, message: unconfirmed
        ? 'This input expired after six hours with no confirmed receipt. Its body is kept.'
        : 'This input expired after six hours without being sent. Its body is kept.' } });
    if (dispatch?.kind === 'answer') {
      for (const answer of record.task.answers ?? []) {
        // A direct answer's dispatch shares its answerId; an internal dispatch is
        // linked through the question ids it consumed. The old answerId/answerIds
        // comparison could never match and let an expired answer be sent again.
        const linked = answer.answerId === dispatch.requestId
          || (dispatch.answerIds ?? []).some(id => (answer.questionIds ?? []).includes(id));
        if (linked) Object.assign(answer, { dispatched: true, undelivered: reason, delivery: 'unknown' });
      }
    }
    if (item) {
      store.setSupplement(item.requestId, 'blocked', reason,
        !unconfirmed && isHeadlessCli(targetOf(record)) ? { verifiedNotSent: true } : undefined);
      const answer = record.task.answers?.find(entry => entry.answerId === item.requestId);
      if (answer) Object.assign(answer, { dispatched: true, undelivered: reason });
    }
    if (item || dispatch?.kind !== 'task') {
      record.expired = { count: (record.expired?.count ?? 0) + 1,
        retainBody: record.expired?.retainBody || !item,
        latest: { reason, kind: 'supplement', requestId: item?.requestId ?? dispatch?.requestId, createdAt,
          ...(unconfirmed ? { unconfirmed } : {}) } };
    } else {
      record.state = record.task.state = 'failed';
      record.task.finishedAt ??= now();
      record.task.expired = { reason, kind: 'task', at: now(), startedAt: createdAt,
        ...(unconfirmed ? { unconfirmed } : {}) };
      record.expired = { ...record.expired, retainBody: true };
    }
  }

  async function expireQueuedInput(record, item, prior) {
    const outcome = item.receipt?.accepted === true ? 'accepted'
      : !prior && item.status === 'unknown' ? 'unknown' : await expiredReceipt(record, prior);
    if (roundMovedOn(record)) throw dispatchRefused();
    if (outcome === 'accepted') store.setSupplement(item.requestId, 'accepted');
    else expireInput(record, prior, item, outcome);
  }

  /**
   * Nothing this round queued is sent after its own six hours. The window is the notice
   * window and the clock is the original one: a task with no accepted dispatch is aged
   * from its start (a retry never refreshes it), a queued supplement from the moment the
   * caller wrote it. Expired work keeps its body and says so; an expired supplement never
   * ends a task that is still running.
   * @returns {Promise<boolean>} True when the task itself expired.
   */
  async function expireStaleWork(record) {
    const task = record.task;
    if (!task) return false;
    let changed = false;
    const dispatched = task.dispatches ?? [];
    const primary = dispatched.find(dispatch => dispatch.kind === 'task')
      ?? dispatched.find(dispatch => dispatch.kind === undefined && !dispatch.reminder);
    if (dispatchExpired(task.startedAt) && primary?.accepted !== true) {
      const outcome = await expiredReceipt(record, primary);
      if (roundMovedOn(record)) throw dispatchRefused();
      if (outcome !== 'accepted') {
        if (primary) primary.kind ??= 'task';
        expireInput(record, primary ?? { kind: 'task' }, undefined, outcome);
      }
      changed = true;
    }
    for (const item of store.supplements(record.agentId)) {
      if (item.status === 'blocked' || item.task !== task.taskId || !dispatchExpired(item.created)) continue;
      const prior = dispatched.find(dispatch => dispatch.requestId === item.requestId);
      await expireQueuedInput(record, item, prior);
      changed = true;
    }
    for (const dispatch of dispatched) {
      const answer = dispatch.kind === 'answer';
      if ((!answer && dispatch.kind !== 'supplement') || dispatch.accepted === true || dispatch.expired) continue;
      if (store.supplement(dispatch.requestId)) continue;
      // A direct answer has no supplement row: its own dispatch is aged from the
      // caller's original requestedAt, never from the later poll that registered it.
      const answerRow = answer ? (task.answers ?? []).find(entry => entry.answerId === dispatch.requestId
        || (dispatch.answerIds ?? []).some(id => (entry.questionIds ?? []).includes(id))) : undefined;
      const requestedAt = answer
        ? (dispatch.requestedAt ?? answerRow?.created ?? dispatch.startedAt)
        : dispatch.startedAt;
      if (!dispatchExpired(requestedAt)) continue;
      const outcome = await expiredReceipt(record, dispatch);
      if (roundMovedOn(record)) throw dispatchRefused();
      if (outcome === 'accepted') { changed = true; continue; }
      if (answer && outcome === 'unknown') {
        // A write that may have landed is kept as unknown and never replayed.
        if (dispatch.state !== 'unknown' || dispatch.delivery !== 'unknown') {
          Object.assign(dispatch, { state: 'unknown', accepted: false, delivery: 'unknown',
            nextAttemptAt: undefined,
            ...(dispatch.error ? {} : { error: { code: 'answer-outcome-unknown',
              message: 'The native answer write was not proven; it will not be sent again.' } }) });
          changed = true;
        }
        continue;
      }
      expireInput(record, dispatch, undefined, outcome);
      changed = true;
    }
    if (changed) saveDispatch(record);
    return Boolean(task.expired);
  }

  async function urgentSend(record, owner, extra, { message, pin, priority, requestId = uid('request') }) {
    const task = record.task;
    const caller = effectiveTrustedCaller(extra);
    const existingKey = store.taskKeyForRequest(record.ownerId, requestId);
    const existing = existingKey && store.resolveTaskKey(record.ownerId, existingKey, { readOnly: true });
    if (existing && (existing.agentId !== record.agentId || existing.taskId !== task.taskId)) throw dispatchRefused();
    const route = {
      direct: true, urgent: true, rootOwner: resolveTeamRootOwnerId(owner, extra), taskId: task.taskId, requestId,
      text: message, priority, authorAgentId: owner.callerAgentId ?? null, ...(pin ? { model: pin } : {}),
      ...(caller?.source === 'managed-cli' ? {
        authorAgentId: owner.callerAgentId, authorTaskId: caller.callerTaskId, authorRequestId: caller.callerRequestId,
      } : {}),
    };
    if (!existing || task.preemption?.requestId === requestId) await routeBoardLocked(record, route);
    const current = store.get(record.agentId);
    const key = store.taskKeyForRequest(record.ownerId, requestId);
    const mapping = key && store.resolveTaskKey(record.ownerId, key, { readOnly: true });
    const dispatch = current?.task?.dispatches?.find(item => item.requestId === requestId);
    if (!key) {
      const backend = await backendFor(record);
      if (!backend.preemptTurn) return modeUnsupported(record, 'urgent', ['queue']);
      throw dispatchRefused();
    }
    if (current?.task?.preemption?.requestId === requestId) await ensureWorker(current, { wake: true });
    return {
      ...dispatchReceipt(dispatch ?? {}), name: record.name, requestId, taskKey: key, mode: 'urgent', priority,
      state: current?.state ?? record.state, accepted: dispatch?.accepted === true,
      ...(mapping?.failureReason ? { error: { code: mapping.failureReason } } : {}),
      ...(current?.task?.preemption?.requestId === requestId ? { retrying: true, error: { code: 'preemption-unconfirmed' } } : {}),
    };
  }

  return {
    roundMovedOn, dispatchRefused, expireInput, saveDispatch, rootTurnFor, activeTurnSelection,
    sendDispatch, deferRetry, inputAccepted, expiredReceipt, expireStaleWork, firstDispatchDeferred,
    retainCancelError, drainSupplements, prepare, beginTask, negotiateTree, recoverDispatch,
    deferTransportRetry, effortReceipt, clearRecoveredWait, hasModelRequest, resolveRequestedPin,
    nameModelPin, normalizeRequestedMode, saveSupplementReceipt, urgentSend, modeUnsupported,
    assertExplicitSelectionForRunning, supplementReceipt, selectionRequest,
  };
}
