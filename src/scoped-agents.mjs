import { RosterStore } from './roster-store.mjs';
import path from 'node:path';
import { ensureSharedMonitor, monitorAlive } from './shared-monitor.mjs';
import { rm } from 'node:fs/promises';
import { captureWorkspace } from './workspace-diff.mjs';
import { bindClaude } from './claude-inbox.mjs';
import { randomUUID } from 'node:crypto';
import { callCodexOwner } from './codex-notify.mjs';
import { codexInstrumentationEnabled, getCodexInstrumentation, withCodexInstrumentation } from './codex-instrumentation.mjs';
import { createScopedContext, memberWriteSelector } from './scoped-context.mjs';
import { createScopedProjections } from './scoped-projections.mjs';
import { createScopedWait } from './scoped-wait.mjs';
import { createScopedInput } from './scoped-input.mjs';
import { createScopedDispatch } from './scoped-dispatch.mjs';
import { createScopedReports } from './scoped-reports.mjs';
import { createScopedMonitor } from './scoped-monitor.mjs';
import { createScopedTeam } from './scoped-team.mjs';
import * as processCage from './process-cage.mjs';

export { extractBoardMentions } from './board-routing.mjs';
export {
  terminalRound,
} from './scoped-projections.mjs';
export {
  claudeNoticeReceipt, claudeBindingStale, CLAUDE_RECEIPT_PARSER, transcriptCursor, transcriptSize,
  claudeNoticeRequestId, findClaudeReceipt, finalReminderDue,
} from './scoped-reports.mjs';
export {
  retryDelayMs, captureObservation, owesFastPoll,
} from './scoped-monitor.mjs';

let codexProbePromise;
function defaultCodexProbe() {
  codexProbePromise ??= import('./codex-host.mjs')
    .then(module => module.probeCodexReportRegistration)
    .catch(() => undefined);
  return codexProbePromise;
}

export function createScopedAgents(config, {
  store = new RosterStore(path.join(config.stateDirectory, 'roster.sqlite')),
  callCodex = undefined,
  nativeRequest = undefined,
  codexInvoke = undefined,
  startSharedMonitor = ensureSharedMonitor,
  monitorFailureGraceMs = 60000,
  removeTree = rm,
  backendAdapters = {},
  backendAdapterLoader = undefined,
  codexReportReady = undefined,
  codexToolsStatus = undefined,
  codexProbeRegistration = undefined,
  captureFiles = captureWorkspace,
  onPollComplete = () => {},
  // A drill may replace the Claude transport. Production leaves this empty.
  claudeInbox = {},
  // Work queued in this process (a supplement, a cancel, a first dispatch) is a wake
  // a listener living in the same process can act on at once. A caller in another
  // process cannot be seen this way and waits for the monitor's own sweep.
  onWorkQueued = () => {},
  // A report that keeps finding its Claude session gone is handed to the Windows
  // notification area. A drill replaces this seam; nothing is ever shown in a test.
  notifyDesktop = undefined,
  checkCliProxy = undefined,
  mergeScopedWorktree = undefined,
  getWorkerCapacitySnapshot = processCage.getWorkerCapacitySnapshot,
  checkWorkerCapacity = processCage.checkWorkerCapacity,
} = {}) {
  async function capacityWatermarks() {
    let snapshot, queuedCount;
    try { snapshot = await getWorkerCapacitySnapshot(config); }
    catch { /* Telemetry must not replace a durable dispatch receipt. */ }
    try { queuedCount = store.queuedWorkerCount?.(); }
    catch { /* The roster count is also best effort. */ }
    return { freeMemoryMB: snapshot?.freeMemoryMB ?? null, runningCount: snapshot?.runningCount ?? null,
      maxRunning: snapshot?.maxRunning ?? null, queuedCount: queuedCount ?? null };
  }
  const runtime = {
    waitsClosed: false, pollGeneration: Date.now(), draining: false,
  };
  const settlementInflight = new Map();
  const claudeBind = claudeInbox.bind ?? bindClaude;
  const transportWaitOwner = randomUUID();
  // One shared Codex-owner entry for reads and sends: native RPC first, app-tools
  // only when the debug port is unavailable. Tests may inject the transport seams,
  // but never replace this routing with a callCodex override.
  const codexOwnerCall = callCodex ?? ((threadId, toolName, args, { ownerMetadata } = {}) => callCodexOwner(threadId, toolName, args,
    { ownerMetadata, ...(nativeRequest ? { nativeRequest } : {}), ...(codexInvoke ? { invoke: codexInvoke } : {}) }));
  // A snapshot write started by a dispatch is not awaited by it, so its promise is kept
  // per task: reading the baseline and shutting down both wait for it here.
  const baselineWrites = new Map();
  let service;
  const callCreate = (...args) => service.create(...args);
  const callTransportRecovered = (...args) => service.transportRecovered(...args);
  const callSendUnkeyed = (...args) => service.sendUnkeyed(...args);
  const callSend = (...args) => service.send(...args);
  const callPoll = (...args) => service.poll(...args);
  const callTrySleep = (...args) => service.trySleep(...args);
  const callCancel = (...args) => service.cancel(...args);
  const callManageTeam = (...args) => service.manageTeam(...args);
  const callMonitorScan = (...args) => service.monitorScan(...args);
  const context = createScopedContext({
    config, checkCliProxy,
    removeTree, store, beginCodexReports: (...args) => reports.beginCodexReports(...args),
    readParentSubmissions: (...args) => reports.readParentSubmissions(...args),
    readCodexReportStatus: (...args) => reports.readCodexReportStatus(...args), backendAdapters,
    backendAdapterLoader, codexOwnerCall, nativeRequest, claudeBind,
    returnChannel: (...args) => reports.returnChannel(...args),
    codexToolsDiagnostics: (...args) => reports.codexToolsDiagnostics(...args),
    readCodexToolsStatus: (...args) => reports.readCodexToolsStatus(...args),
  });
  const projections = createScopedProjections({
    agentDirectory: (...args) => context.agentDirectory(...args), captureFiles, store, runtime,
    monitorAlive,
    baselineWrites, observe: (...args) => monitor.observe(...args),
    backendFor: (...args) => context.backendFor(...args),
    queryContext: (...args) => context.queryContext(...args),
    context: (...args) => context.context(...args),
    resolveTeamRootOwnerId: (...args) => context.resolveTeamRootOwnerId(...args),
    managedPath: (...args) => context.managedPath(...args),
    readParentSubmissions: (...args) => reports.readParentSubmissions(...args),
    permittedRecords: (...args) => context.permittedRecords(...args),
    canAccessMember: (...args) => context.canAccessMember(...args), config,
    rootOwnerIdForRecord: (...args) => context.rootOwnerIdForRecord(...args),
    ensureMonitor: (...args) => monitor.ensureMonitor(...args),
    ensureWorker: (...args) => monitor.ensureWorker(...args),
    withName: (...args) => context.withName(...args),
  });
  const wait = createScopedWait({
    store, queryContext: (...args) => context.queryContext(...args),
    resolveTeamRootOwnerId: (...args) => context.resolveTeamRootOwnerId(...args),
    permittedRecords: (...args) => context.permittedRecords(...args),
    managedPath: (...args) => context.managedPath(...args),
    canAccessMember: (...args) => context.canAccessMember(...args),
    acknowledgePulledDeliveries: (...args) => reports.acknowledgePulledDeliveries(...args), runtime,
    context: (...args) => context.context(...args),
    rootOwnerIdForRecord: (...args) => context.rootOwnerIdForRecord(...args),
    permissionDenied: (...args) => team.permissionDenied(...args),
  });
  const input = createScopedInput({
    store, backendFor: (...args) => context.backendFor(...args),
    roundMovedOn: (...args) => dispatch.roundMovedOn(...args),
    dispatchRefused: (...args) => dispatch.dispatchRefused(...args),
    expireInput: (...args) => dispatch.expireInput(...args),
    saveDispatch: (...args) => dispatch.saveDispatch(...args),
    rootTurnFor: (...args) => dispatch.rootTurnFor(...args),
    activeTurnSelection: (...args) => dispatch.activeTurnSelection(...args),
    sendDispatch: (...args) => dispatch.sendDispatch(...args),
    pendingIn: (...args) => team.pendingIn(...args),
    negotiateTree: (...args) => dispatch.negotiateTree(...args),
    checkHost: (...args) => context.checkHost(...args), observe: (...args) => monitor.observe(...args),
    ensureWorker: (...args) => monitor.ensureWorker(...args),
    effortReceipt: (...args) => dispatch.effortReceipt(...args),
    hasModelRequest: (...args) => dispatch.hasModelRequest(...args),
    context: (...args) => context.context(...args),
    queryContext: (...args) => context.queryContext(...args),
    resolveTeamRootOwnerId: (...args) => context.resolveTeamRootOwnerId(...args),
    config,
    ensureTargetBackend: (...args) => context.ensureTargetBackend(...args),
    resolveRequestedPin: (...args) => dispatch.resolveRequestedPin(...args),
    nameModelPin: (...args) => dispatch.nameModelPin(...args),
    prepare: (...args) => dispatch.prepare(...args),
    normalizeRequestedMode: (...args) => dispatch.normalizeRequestedMode(...args),
    saveSupplementReceipt: (...args) => dispatch.saveSupplementReceipt(...args),
    retainMissingTreeFailure: (...args) => monitor.retainMissingTreeFailure(...args),
    drainSubmissions: (...args) => reports.drainSubmissions(...args),
    settleDelivery: (...args) => reports.settleDelivery(...args),
    notifyFailure: (...args) => reports.notifyFailure(...args),
    requireSettledSubmissions: (...args) => reports.requireSettledSubmissions(...args),
    abandonPreviousDelivery: (...args) => reports.abandonPreviousDelivery(...args),
    blockUndelivered: (...args) => reports.blockUndelivered(...args),
    urgentSend: (...args) => dispatch.urgentSend(...args),
    modeUnsupported: (...args) => dispatch.modeUnsupported(...args),
    assertExplicitSelectionForRunning: (...args) => dispatch.assertExplicitSelectionForRunning(...args),
    supplementReceipt: (...args) => dispatch.supplementReceipt(...args),
    drainSupplements: (...args) => dispatch.drainSupplements(...args),
    selectionRequest: (...args) => dispatch.selectionRequest(...args),
    invalidateRelease: (...args) => monitor.invalidateRelease(...args),
    withName: (...args) => context.withName(...args), named: (...args) => context.named(...args),
    callSendUnkeyed, callCreate, callSend, capacityWatermarks,
    teamForOwner: (...args) => context.teamForOwner(...args),
    visibleRecords: (...args) => context.visibleRecords(...args),
  });
  const dispatch = createScopedDispatch({
    backendFor: (...args) => context.backendFor(...args), store, config,
    verifyClaudeCliProxyIfConfigured: (...args) => context.verifyClaudeCliProxyIfConfigured(...args),
    invalidateRelease: (...args) => monitor.invalidateRelease(...args),
    supersededRead: (...args) => monitor.supersededRead(...args),
    announceWork: (...args) => monitor.announceWork(...args),
    checkHost: async (record, options) => {
      if (options?.taskTree && record.workdirBinding) await baselineWrites.get(record.task?.taskId);
      return context.checkHost(record, options);
    }, transportWaitOwner,
    startWorkspaceBaseline: record => {
      const baseline = projections.startWorkspaceBaseline(record);
      if (!record.workdirBinding) return baseline;
      // Publish before tree negotiation so even a slow Git read precedes the first write.
      projections.trackWorkspaceBaseline(record, baseline);
    },
    trackWorkspaceBaseline: (...args) => projections.trackWorkspaceBaseline(...args),
    observe: (...args) => monitor.observe(...args),
    recoverLegacyAnswer: (...args) => input.recoverLegacyAnswer(...args),
    pendingIn: (...args) => team.pendingIn(...args),
    resolveTeamRootOwnerId: (...args) => context.resolveTeamRootOwnerId(...args),
    routeBoardLocked: (...args) => team.routeBoardLocked(...args),
    ensureWorker: (...args) => monitor.ensureWorker(...args),
  });
  const reports = createScopedReports({
    notifyDesktop, config, claudeInbox, store, codexProbeRegistration, defaultCodexProbe, codexToolsStatus,
    codexReportReady, invalidateRelease: (...args) => monitor.invalidateRelease(...args), codexOwnerCall,
    nativeRequest, runtime, claudeBind, ensureWorker: (...args) => monitor.ensureWorker(...args),
    observe: (...args) => monitor.observe(...args),
    afterTerminal: (...args) => monitor.afterTerminal(...args),
    cleanupProof: (...args) => team.cleanupProof(...args),
    clearRecord: (...args) => team.clearRecord(...args),
    workspaceDiff: (...args) => projections.workspaceDiff(...args), settlementInflight, baselineWrites,
    wakeWaiters: (...args) => wait.wakeWaiters(...args),
    wakeParentReaders: (...args) => monitor.wakeParentReaders(...args),
    announceWork: (...args) => monitor.announceWork(...args),
  });
  const monitor = createScopedMonitor({
    checkWorkerCapacity,
    config, store, startSharedMonitor, wakeWaiters: (...args) => wait.wakeWaiters(...args), onWorkQueued,
    checkHost: (...args) => context.checkHost(...args),
    backendFor: (...args) => context.backendFor(...args),
    inputAccepted: (...args) => dispatch.inputAccepted(...args),
    expiredReceipt: (...args) => dispatch.expiredReceipt(...args),
    finishReports: (...args) => reports.finishReports(...args),
    deliverReports: (...args) => reports.deliverReports(...args),
    finishDeliveredReport: (...args) => reports.finishDeliveredReport(...args),
    clearRecord: (...args) => team.clearRecord(...args),
    routeBoardLocked: (...args) => team.routeBoardLocked(...args),
    drainSubmissions: (...args) => reports.drainSubmissions(...args),
    deliver: (...args) => reports.deliver(...args),
    expireStaleWork: (...args) => dispatch.expireStaleWork(...args),
    firstDispatchDeferred: (...args) => dispatch.firstDispatchDeferred(...args),
    retainCancelError: (...args) => dispatch.retainCancelError(...args),
    saveDispatch: (...args) => dispatch.saveDispatch(...args),
    drainSupplements: (...args) => dispatch.drainSupplements(...args),
    prepare: (...args) => dispatch.prepare(...args), beginTask: (...args) => dispatch.beginTask(...args),
    negotiateTree: (...args) => dispatch.negotiateTree(...args),
    recoverLegacyAnswer: (...args) => input.recoverLegacyAnswer(...args),
    resolveAnswer: (...args) => input.resolveAnswer(...args),
    answersMidTurn: (...args) => input.answersMidTurn(...args),
    dispatchAnswers: (...args) => input.dispatchAnswers(...args),
    deliverQuestions: (...args) => reports.deliverQuestions(...args),
    recoverDispatch: (...args) => dispatch.recoverDispatch(...args),
    waitForTree: (...args) => reports.waitForTree(...args),
    notifyFailure: (...args) => reports.notifyFailure(...args),
    deferTransportRetry: (...args) => dispatch.deferTransportRetry(...args),
    deferRetry: (...args) => dispatch.deferRetry(...args),
    forgetBackend: (...args) => context.forgetBackend(...args), runtime,
    clearRecoveredWait: (...args) => dispatch.clearRecoveredWait(...args), callTransportRecovered,
    onPollComplete, routeBoardTarget: (...args) => team.routeBoardTarget(...args), callPoll,
    callTrySleep, settlementInflight, baselineWrites,
    removeOwnedWorktree: (...args) => team.removeOwnedWorktree(...args),
    removeScopedDirectory: (...args) => context.removeScopedDirectory(...args),
    removeMemberFolder: (...args) => context.removeMemberFolder(...args),
    workspaceDiff: (...args) => projections.workspaceDiff(...args),
    agentDirectory: (...args) => context.agentDirectory(...args), monitorFailureGraceMs, callMonitorScan,
  });
  const team = createScopedTeam({
    store, config, canAccessMember: (...args) => context.canAccessMember(...args),
    owesWork: (...args) => monitor.owesWork(...args),
    queryContext: (...args) => context.queryContext(...args),
    resolveTeamRootOwnerId: (...args) => context.resolveTeamRootOwnerId(...args),
    named: (...args) => context.named(...args), managedPath: (...args) => context.managedPath(...args),
    resolveMember: (...args) => context.resolveMember(...args),
    memberChain: (...args) => context.memberChain(...args),
    recheckMember: (...args) => context.recheckMember(...args),
    observeOwn: (...args) => monitor.observeOwn(...args), mergeScopedWorktree,
    forgetBackend: (...args) => context.forgetBackend(...args),
    wakeWaiters: (...args) => wait.wakeWaiters(...args),
    keepChildSnapshot: (...args) => projections.keepChildSnapshot(...args),
    rootOwnerIdForRecord: (...args) => context.rootOwnerIdForRecord(...args),
    checkHost: (...args) => context.checkHost(...args), baselineWrites,
    removeScopedDirectory: (...args) => context.removeScopedDirectory(...args),
    removeMemberFolder: (...args) => context.removeMemberFolder(...args),
    agentDirectory: (...args) => context.agentDirectory(...args),
    deferRetry: (...args) => dispatch.deferRetry(...args),
    invalidateRelease: (...args) => monitor.invalidateRelease(...args),
    beginTask: (...args) => dispatch.beginTask(...args),
    negotiateTree: (...args) => dispatch.negotiateTree(...args),
    backendFor: (...args) => context.backendFor(...args),
    sendDispatch: (...args) => dispatch.sendDispatch(...args),
    targetCallerExtraForOwner: (...args) => context.targetCallerExtraForOwner(...args),
    announceWork: (...args) => monitor.announceWork(...args), callCreate,
    ensureWorker: (...args) => monitor.ensureWorker(...args),
    context: (...args) => context.context(...args),
    visibleRecords: (...args) => context.visibleRecords(...args),
    ensureMonitor: (...args) => monitor.ensureMonitor(...args),
    buildWakeCmd: (...args) => input.buildWakeCmd(...args),
    workspaceDiff: (...args) => projections.workspaceDiff(...args),
    resolveManagedCliRoute: (...args) => context.resolveManagedCliRoute(...args),
    cliConfigForRecord: (...args) => context.cliConfigForRecord(...args),
    prepare: (...args) => dispatch.prepare(...args),
    resolveRequestedPin: (...args) => dispatch.resolveRequestedPin(...args), callCancel, callSend, callManageTeam, callPoll,
  });
  service = {
    store,
    transportRecovered: monitor.entryTransportRecovered,
    async status(extra) {
      const [status, watermarks] = await Promise.all([context.entryStatus(extra), capacityWatermarks()]);
      return { ...status, ...watermarks };
    },
    create: input.entryCreate,
    sendUnkeyed: input.entrySendUnkeyed,
    send: input.entrySend,
    run: input.entryRun,
    newAgent: input.entryNewAgent,
    newTeam: input.entryNewTeam,
    say: input.entrySay,
    answer: (args, extra) => input.entryAnswer(args, extra?.contract === '2.6'
      ? { ...extra, [memberWriteSelector]: args } : extra),
    list: projections.entryList,
    changes: projections.entryChanges,
    inspect: projections.entryInspect,
    cancel: team.entryCancel,
    delete: team.entryDelete,
    feedbackScope: reports.entryFeedbackScope,
    submitCallerFeedback: reports.entrySubmitCallerFeedback,
    submitManagedFeedback: reports.entrySubmitManagedFeedback,
    submitToParent: reports.entrySubmitToParent,
    wait: wait.entryWait,
    readReport: (args, extra) => extra?.contract === '2.6'
      ? projections.entryInspect({ ...args, view: 'report' }, extra) : wait.entryReadReport(args, extra),
    poll: monitor.entryPoll,
    resume: monitor.entryResume,
    monitorScan: monitor.entryMonitorScan,
    drainPolls: monitor.entryDrainPolls,
    flushSettlements: reports.entryFlushSettlements,
    notifyWait: wait.entryNotifyWait,
    handleCliSubmission: reports.entryHandleCliSubmission,
    postBoard: team.entryPostBoard,
    readBoard: team.entryReadBoard,
    manageTeam: team.entryManageTeam,
    manageCliProxy: context.entryManageCliProxy,
    gc: monitor.entryGc,
    ensureIdleMonitor: monitor.entryEnsureIdleMonitor,
    fastPollNames: monitor.entryFastPollNames,
    releaseWakeAt: monitor.entryReleaseWakeAt,
    wake: monitor.entryWake,
    trySleep: monitor.entryTrySleep,
    close: monitor.entryClose,
  };
  // Keep the public entry that caused native reads attached across asynchronous work.
  // The context carries identifiers only, never task or conversation content.
  for (const [name, action] of Object.entries(service)) {
    if (typeof action !== 'function') continue;
    service[name] = function (...args) {
      if (!codexInstrumentationEnabled()) return action.apply(this, args);
      const parent = getCodexInstrumentation();
      const fields = { source: parent.source ?? name, currentStage: name,
        initiatorRole: parent.initiatorRole ?? (process.argv[1]?.endsWith('scoped-worker.mjs') ? 'monitor' : 'mcp'),
        initiatorPid: process.pid, operationId: parent.operationId ?? randomUUID(),
        ...(name === 'poll' && typeof args[0] === 'string' ? { agentId: args[0] } : {}) };
      return withCodexInstrumentation(fields, () => action.apply(this, args));
    };
  }
  return service;
}
