import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  isUnavailableStoredTarget, normalizeTarget as normalizeBackendTarget, REMOVED_TARGETS, removedTarget,
  invalidTarget, hostLabel,
} from './agent-backend.mjs';
import { trustedCaller } from './calling-context.mjs';
import path from 'node:path';
import {
  treeReleaseRecord, finalReportDeadline, treeReleaseDue, reportBodyReference,
  reportBodyPage, REPORT_BODY_PAGE_CHARS,
} from './report-delivery.mjs';
import { actualModelName } from './model-selection.mjs';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { diffWorkspace } from './workspace-diff.mjs';
import { isCancelledRound, submissionRef } from './roster-store.mjs';

const execFileAsync = promisify(execFile);

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

const uid = prefix => `${prefix}-${randomUUID().replaceAll('-', '')}`;

const now = () => new Date().toISOString();

const ACTIVE = new Set(['creating', 'running', 'awaiting_input', 'awaiting_report', 'reconnecting', 'delivery_pending', 'cleaning']);

// A name in one of these states is history, not active work. Everything else —
// including an idle persistent name and a cleaning/cleanup-claimed one — stays in
// the default list. An unknown state is kept too: hiding it would be a guess.
const INACTIVE_STATES = new Set(['completed', 'failed', 'cancelled', 'cleanup_failed']);

const STALE_IDLE_MS = 5 * 60 * 1000;

const isPullOwner = owner => owner?.source === 'antigravity' || owner?.source === 'managed-cli';

const TREE_PROTOCOL = 1;

const REPORT_PROTOCOL = 1;

const UNCONFIRMED_AFTER_MS = 30 * 60 * 1000;

const EXPIRE_UNSENT_AFTER_MS = 6 * 60 * 60 * 1000;

const dispatchExpired = created => Date.now() - Date.parse(created ?? '') >= EXPIRE_UNSENT_AFTER_MS;

const CONFIRM_ABSENCE_AFTER_MS = 2 * 60 * 1000;

// Leave time to assemble the answer before the Codex MCP host's 60-second limit.
const STATUS_RETRY_DEADLINE_MS = 55_000;

const CODEX_READ_REPLY_BUDGET_MS = 16_000;

const CODEX_CLEANUP_READ_RETRIES = 2;

const terminalNotice = notice => ['delivered', 'blocked'].includes(notice?.state);

const awaitingNoticeReceipt = notice => ['sending', 'unknown'].includes(notice?.state);

/** A task report actually reached the caller through the cross-session path. */
const hasDeliveredReport = record => (record?.task?.reports ?? [])
  .some(report => !report.failure && report.delivery?.state === 'delivered');

const fromSubmission = id => typeof id === 'string' && id.startsWith('submission:');

const bareReportId = id => fromSubmission(id) ? id.slice('submission:'.length) : id;

const sameReportId = (left, right) => Boolean(left && right && bareReportId(left) === bareReportId(right));

const MISSING_THREAD_CODE = 'codex-thread-not-found';

const MISSING_CODEX_TREE = '任务树无法确认：线程不在当前 Codex 档案';

const NATIVE_ANSWER_REFUSALS = new Set(['native-answer-invalid', 'native-question-not-pending', 'native-answer-unconfirmed']);

/**
 * Has this round already ended, and how? This is the one structural answer every send
 * path shares: a finished round settles what it owes and sends nothing more. A missing
 * thread recorded by a build that had no `treeUnavailable` marker counts as failed —its
 * body, its error and the notice it already got are the only evidence left.
 * @param {object} record Live roster record.
 * @returns {'failed'|'cancelled'|'completed'|undefined} The state it ended in.
 */
function terminalRound(record) {
  if (!record) return undefined;
  const task = record.task;
  // The marker our own paths write is explicit evidence; the bare error code is only
  // trusted on a Codex row that is already failed —an active row can carry the same code
  // in a parent notice (blockCodexNotice) and must not be judged finished by it.
  if (task?.treeUnavailable === MISSING_THREAD_CODE) return 'failed';
  const missingThread = record.state === 'failed' && record.error?.code === MISSING_THREAD_CODE;
  if (missingThread) return 'failed';
  if (task?.failure) return 'failed';
  if (['failed', 'cancelled'].includes(record.state)) return record.state;
  if (task && ['failed', 'cancelled'].includes(task.state)) return task.state;
  // A completed task never produces another turn, whatever its final notice still owes:
  // delivery is a settlement and once-cleanup gate, never a permission to send.
  if (record.state === 'completed' || task?.state === 'completed' || task?.legacyAutomaticResult) return 'completed';
  return undefined;
}

const failedOrCancelledRound = record => ['failed', 'cancelled'].includes(terminalRound(record));

function onceAwaitingCleanup(record) {
  return record.lifetime === 'once' && (record.state === 'delivery_pending'
    || record.task?.autoCleanupPending || record.task?.autoCleanupHeld
    || record.task?.reports?.some(report => report.final && !report.failure && !terminalNotice(report.delivery)));
}

function hasActiveHeadlessDispatch(record) {
  return ACTIVE.has(record?.state) && isHeadlessCli(targetOf(record))
    && record.task?.dispatches?.some(dispatch => dispatch.state === 'running');
}

function stoppedHeadlessDelivery(record) {
  const view = record.observation;
  return record.state === 'delivery_pending' && isHeadlessCli(targetOf(record)) && Boolean(terminalRound(record))
    && view?.running !== true && view?.tree?.running !== true && !hasActiveHeadlessDispatch(record)
    && !view?.tree?.nodes?.some(node => !node.archived && node.status === 'running');
}

const blocksParentFinal = child => !child.closed && ACTIVE.has(child.state)
  && !(terminalRound(child) === 'completed' && stoppedHeadlessDelivery(child));

// A helper's round that can still call its own wait.
const READING_STATES = new Set(['creating', 'running', 'awaiting_input', 'awaiting_report', 'reconnecting']);

// An explicit question can end a CLI turn while its task waits to resume.
function awaitingParentInput(store, parent) {
  const task = parent?.task;
  if (!task?.taskId) return false;
  const answers = task.answers ?? [];
  if (answers.some(answer => !answer?.dispatched && !answer?.undelivered && answer?.questionIds?.length)) return true;

  const expired = store.expiredQuestionIds?.(parent) ?? new Set();
  const answered = new Set(answers.flatMap(answer => answer?.questionIds ?? []));
  const unanswered = id => !answered.has(id) && !expired.has(id);
  const questions = store.submissions(parent.agentId, task.taskId)
    .filter(item => item.kind === 'ask' && item.ownerId === parent.ownerId);
  if (questions.some(item => unanswered(submissionRef(item.id)))) return true;

  const observed = parent.observation?.questions ?? [];
  if (observed.some(question => question?.state === 'pending' && unanswered(question.id))) return true;
  return parent.state === 'awaiting_input' && !questions.length && !observed.length && !expired.size && !answered.size;
}

/**
 * The managed helper that reads this member's questions and final reports itself, if
 * there is one. A member created by a headless CLI helper answers to that helper: the
 * helper has no chat of its own and reads its children with its own wait, so their
 * notices are left for that wait instead of being pushed into the session at the top
 * of the team, and that session's wait does not claim them either. Once the helper can
 * no longer read them, because it is gone or closing or its own round has ended or has
 * already submitted its final report, there is no reader below the session and the
 * notices go up to the session that owns the member, as they always did.
 * @param {object} store Roster store.
 * @param {object} record Member whose notices are being routed.
 * @returns {object|undefined} The direct parent that reads them.
 */
function managedReader(store, record, taskId = record?.task?.taskId) {
  const parentId = record?.parentAgentId;
  if (!taskId || record.task?.taskId !== taskId || typeof parentId !== 'string' || !parentId) return undefined;
  const parent = store.get(parentId);
  const task = parent?.task;
  const dispatch = task?.dispatches?.findLast(item => !isReminder(item));
  const observation = parent?.observation;
  if (!parent || parent.closed || parent.ownerId !== record.ownerId || !isHeadlessCli(targetOf(parent)) || !task?.taskId
      || !READING_STATES.has(parent.state) || terminalRound(parent) || isCancelledRound(parent)
      || ['failed', 'cancelled', 'blocked'].includes(dispatch?.state)
      || ((dispatch?.state === 'completed' || (Number.isSafeInteger(dispatch?.endSeq)
        && observation?.running === false && !observation.stale && (!observation.taskId || observation.taskId === task.taskId)))
        && !awaitingParentInput(store, parent))
      || task.reports?.some(report => report.final)
      || store.submissions(parent.agentId, task.taskId).some(report => report.kind === 'report' && report.final)) return undefined;
  return parent;
}

function readsMemberNotices(store, owner, record, taskId, legacy = false) {
  const reader = managedReader(store, record, taskId);
  if (legacy) return (!owner.callerAgentId || record.parentAgentId === owner.callerAgentId)
    && (!reader || reader.agentId === owner.callerAgentId);
  return owner.callerAgentId
    ? reader?.agentId === owner.callerAgentId && (!owner.callerTaskId || reader.task.taskId === owner.callerTaskId)
    : !reader;
}

function pullReadyPushDue(store, record, taskId, createdAt) {
  const owner = store.owner(record.ownerId);
  return Boolean(owner && !isPullOwner(owner) && !managedReader(store, record, taskId)
    && !store.waitHeld(record.agentId, taskId, createdAt));
}

/** Local-only identity of the process that read a receipt; never a chat address. */
function receiptProcessIdentity() {
  const leaseIndex = process.argv.indexOf('--lease');
  const monitorId = leaseIndex >= 0 && typeof process.argv[leaseIndex + 1] === 'string'
    ? process.argv[leaseIndex + 1] : undefined;
  const role = process.argv[1]?.endsWith('scoped-worker.mjs') ? 'monitor' : 'mcp';
  return { pid: process.pid, role, monitorPid: process.pid, monitorRole: role,
    ...(monitorId ? { monitorId } : {}) };
}

/** A final may still settle early even when its notice's own retry is backing off. */
function hasWaitingTreeFinal(value) {
  const reports = value?.reports ?? value?.task?.reports ?? [];
  return reports.some(report => report?.final === true
    && report.delivery?.waitingForTree === true
    && !['delivered', 'blocked'].includes(report.delivery?.state));
}

const reportProtocolError = host => Object.assign(new Error(`Update the ${host} plugin bridge and reload the plugin/MCP connection to enable explicit reports; restarting ${host} is not required.`), { code: 'report-protocol-required' });

const treeProtocolError = host => Object.assign(new Error(`The ${host} bridge and caller must support task-tree protocol 1. Update the plugin bridge and reload the plugin/MCP connection; restarting ${host} is not required.`), { code: 'tree-protocol-required' });

const safeError = error => ({ code: error?.code ?? 'operation-failed', message: String(error?.message ?? error).slice(0, 1200),
  ...(error?.discoveryReason ? { discoveryReason: error.discoveryReason } : {}),
  ...(error?.notSent === true && /^(?:proxy-unavailable|proxy-required)$/.test(error.code ?? '') ? { notSent: true } : {}) });

const targetOf = record => record?.target ?? 'dsh';

const retiredDsh = () => Object.assign(new Error('The DSH target is retired. Its stored members and receipts are read-only.'), { code: 'target-retired' });

const readOnlyTarget = record => targetOf(record) === 'dsh' || isUnavailableStoredTarget(record?.target);

function normalizeTarget(value) {
  if (value === 'dsh') throw retiredDsh();
  return normalizeBackendTarget(value ?? 'codex-cli');
}

const HEADLESS_CLI_TARGETS = ['codex-cli', 'claude-cli', 'agy-cli'];

const isHeadlessCli = target => HEADLESS_CLI_TARGETS.includes(target);
const isReminder = dispatch => dispatch.reminder || dispatch.kind === 'reminder';

const modelProviderFor = target => ({ 'claude-cli': 'claude-cli', 'agy-cli': 'antigravity' })[target] ?? 'openai';

function sumTwoUsages(a, b) {
  const valid = [a, b].filter(item => item && typeof item === 'object');
  if (!valid.length) return undefined;
  return {
    inputTokens: Math.round(valid.reduce((s, u) => s + (Number(u.inputTokens) || 0), 0)),
    outputTokens: Math.round(valid.reduce((s, u) => s + (Number(u.outputTokens) || 0), 0)),
    cachedTokens: Math.round(valid.reduce((s, u) => s + (Number(u.cachedTokens) || 0), 0)),
    totalTokens: Math.round(valid.reduce((s, u) => s + (Number(u.totalTokens) || 0), 0)),
    durationSec: Math.round(valid.reduce((s, u) => s + (Number(u.durationSec) || 0), 0) * 100) / 100,
  };
}

function effectiveTrustedCaller(extra) {
  const caller = trustedCaller(extra);
  if (caller?.source === 'antigravity'
      && typeof caller.conversationId === 'string'
      && caller.conversationId.startsWith('managed-cli:')) {
    const rest = caller.conversationId.slice('managed-cli:'.length);
    const colonIdx = rest.indexOf(':');
    const parentAgentId = (colonIdx >= 0 ? rest.slice(0, colonIdx) : rest).trim();
    const ownerId = (colonIdx >= 0 ? rest.slice(colonIdx + 1) : '').trim() || undefined;
    if (parentAgentId) {
      return {
        source: 'managed-cli',
        parentAgentId,
        callerAgentId: parentAgentId,
        ...(ownerId ? { ownerId } : {}),
        nativeSessionId: parentAgentId,
        workspace: caller.workspace,
      };
    }
  }
  if (caller?.source === "managed-cli") {
    const binding = extra?.[Symbol.for("futureaide.trustedCaller")];
    return { ...caller, callerTaskId: binding?.callerTaskId, callerRequestId: binding?.callerRequestId };
  }
  return caller;
}

function requireWritableTarget(record) {
  if (targetOf(record) === 'dsh') throw retiredDsh();
  if (readOnlyTarget(record)) {
    throw REMOVED_TARGETS.includes(record.target) ? removedTarget(record.target) : invalidTarget(record.target);
  }
  return record;
}

function assertName(name) {
  if (typeof name !== 'string' || !name.trim() || name !== name.trim() || name.length > 80 || /[\x00-\x1f]/.test(name)) {
    throw new Error('Use a nonempty subagent name of at most 80 characters, without leading/trailing whitespace.');
  }
  return name;
}

function textMessage(message) {
  if (typeof message !== 'string' || !message.trim() || message.length > 100000) throw new Error('A message of 1–100000 characters is required.');
  return message;
}

function stableHost(identity, target) {
  if (identity?.profileId) {
    return { application: identity.application ?? null, profileId: String(identity.profileId) };
  }
  // Codex home changes wholesale when the active account changes, and the thread
  // read is the real ownership test. Compare only the application there.
  if (target === 'codex-desktop' || isHeadlessCli(target)) return { application: identity.application ?? null };
  return { application: identity.application ?? null, dataRoot: path.resolve(identity.dataRoot ?? '') };
}

// The compact view keeps the one label that stops a snapshot guess reading as a confirmed write.
const fileSummary = change => ({ path: change.path, operation: change.operation,
  ...(change.agentPath ? { agentPath: change.agentPath } : {}),
  ...(change.attribution === 'unconfirmed' ? { attribution: change.attribution } : {}) });

const compactText = (value, length) => typeof value === 'string' && value.length > length ? value.slice(0, length) + '…' : value;

function listText(value, limit) {
  if (typeof value !== 'string') return value;
  const points = [];
  for (const point of value) {
    if (points.length === limit) return points.slice(0, -1).join('') + '…';
    points.push(point);
  }
  return value;
}

function registeredAnswerIds(answer) {
  return answer.questionIds ?? (answer.explicit && !answer.dispatched && !answer.undelivered ? answer.questionIdsSeen : []) ?? [];
}

function answerProjection(task) {
  const answers = task?.answers ?? [];
  const answered = new Set(answers.flatMap(registeredAnswerIds));
  const settled = new Set((task?.dispatches ?? [])
    .filter(dispatch => dispatch.kind === 'answer' && (dispatch.accepted === true || dispatch.state === 'unknown'))
    .flatMap(dispatch => dispatch.answerIds ?? []));
  const pending = new Set(answers.filter(answer => !answer.undelivered && answer.accepted !== true && !answer.nativeAnswered)
    .flatMap(registeredAnswerIds).filter(id => !settled.has(id)));
  return { answered, ...(answered.size ? { answeredPendingDelivery: pending.size } : {}) };
}

function runningChildCounts(records) {
  const counts = new Map();
  for (const child of records) {
    if (child.parentAgentId && child.task && !child.closed && ACTIVE.has(child.state) && !terminalRound(child)) {
      counts.set(child.parentAgentId, (counts.get(child.parentAgentId) ?? 0) + 1);
    }
  }
  return counts;
}

function activeChildCount(store, agentId) {
  if (typeof store?.childrenOf !== 'function') return 0;
  return runningChildCounts(store.childrenOf(agentId)).get(agentId) ?? 0;
}

function hasRunningDescendants(store, record) {
  const id = typeof record === 'string' ? record : record?.agentId;
  if (!id || typeof store?.descendantsOf !== 'function') return activeChildCount(store, id) > 0;
  return store.descendantsOf([id]).some(child => !child.closed
    && (child.observation?.running === true
      || child.observation?.tree?.running === true
      || ['creating', 'running', 'awaiting_input', 'awaiting_report', 'reconnecting', 'cleaning'].includes(child.state)));
}

// A member with running helpers, or one blocked in an in-flight fac-wait,
// is waiting on others: its silence is expected and must never read as a stall.
const WAITING_ON_CHILDREN = '等待下属收工';
function isWaitingOnHelpers(record, view, runningChildren = 0) {
  return record?.state === 'running' && (runningChildren > 0 || view?.waitingInFlight === true);
}

function listActivity(record, { lastStep, activity }, projection, runningChildren, answeredPendingDelivery) {
  const task = record.task;
  if (!task && !runningChildren) return {};
  const step = lastStep ?? (activity !== record.state && activity !== 'Waiting for a task' ? activity : undefined);
  const round = new Set((task?.dispatches ?? []).filter(dispatch =>
    (dispatch.accepted === true || dispatch.state === 'running')
    && !isReminder(dispatch) && dispatch.delivery !== 'current-turn'
    && (dispatch.kind !== 'answer' || dispatch.delivery === 'new-turn')).map(dispatch => dispatch.requestId)).size;
  const milestone = projection?.milestone;
  return {
    ...(typeof step === 'string' && step.trim() ? { step: listText(step, 40) } : {}),
    ...(round ? { round } : {}),
    ...(task ? { pendingSupplements: projection?.pending ?? 0 } : {}),
    ...(runningChildren ? { runningChildren } : {}),
    ...(answeredPendingDelivery !== undefined ? { answeredPendingDelivery } : {}),
    ...(milestone ? { milestone: { at: milestone.at, text: listText(milestone.text, 80) } } : {}),
  };
}

function assertMemberPath(name) {
  if (typeof name !== 'string' || !name.trim() || name !== name.trim()
      || name.length > 160 || /[\x00-\x1f\x7f]/.test(name)) {
    throw Object.assign(new Error('Use a member name or path of at most 160 characters.'), { code: 'invalid-name' });
  }
  return name;
}

// Native IDs stay internal. Even a malformed snapshot cannot expose an unrelated
// session: a node must have an acyclic parent chain to this named agent's root.
function ownedTree(record, view) {
  const source = view.tree?.nodes ?? [];
  const byId = new Map(source.filter(node => typeof node?.sessionId === 'string').map(node => [node.sessionId, node]));
  const root = byId.get(record.sessionId);
  const nodes = [];
  if (root && root.parentSessionId == null) {
    for (const node of byId.values()) {
      const names = [], visited = new Set();
      let current = node;
      while (current && !visited.has(current.sessionId)) {
        visited.add(current.sessionId);
        if (current.sessionId === record.sessionId) {
          names.unshift(record.name);
          nodes.push({ node, agentPath: names, depth: names.length - 1 });
          break;
        }
        names.unshift(typeof current.name === 'string' && current.name ? current.name : 'subagent');
        current = byId.get(current.parentSessionId);
      }
    }
  }
  nodes.sort((a, b) => a.depth - b.depth);
  return { nodes, complete: nodes.length > 0 && nodes.length === source.length };
}

function treeSettled(record, view) {
  return !record.task?.cancelPending && view.tree?.settled === true && view.tree.running === false && ownedTree(record, view).complete;
}

/**
 * Record the bounded release exactly once. It deliberately does not set
 * treeSettledConfirmed: the real tree proof and the delivery release are two
 * different facts, and cleanup still reads only the real one.
 */
function markTreeReleased(record, report, view, reason) {
  if (!report || report.treeSettledConfirmed || report.treeReleased) return report?.treeRelease;
  const tree = ownedTree(record, view ?? {});
  // A stale or read-failed observation may supply the last node names, but the
  // release itself is marked unreadable; it never claims a current tree proof.
  const readable = Boolean(view?.tree) && view?.stale !== true && !view?.observationError && !view?.tree?.observationError;
  const release = treeReleaseRecord({
    nodes: tree.nodes,
    settled: view?.tree?.settled === true,
    running: view?.tree?.running === true,
    complete: tree.complete,
    readable,
    reason: reason ?? view?.tree?.observationError ?? view?.observationError,
    deadlineAt: finalReportDeadline(report, record.task),
  });
  report.treeReleased = true;
  report.treeRelease = release;
  if (report.delivery) Object.assign(report.delivery, { treeRelease: release,
    treeReleaseAt: release.deadlineAt });
  if (report.delivery) {
    // The release is the delivery moment; the earlier tree wait must not leave a
    // future retry stamp that makes deliver() skip this released final.
    delete report.delivery.waitingForTree;
    delete report.delivery.nextAttemptAt;
  }
  return release;
}

/** Release every final that has reached its own persisted deadline. */
function releaseDueFinals(record, view, reason) {
  let changed = false;
  for (const report of record.task?.reports ?? []) {
    if (!report.final || report.treeSettledConfirmed || report.treeReleased) continue;
    if (!treeReleaseDue(report, record.task)) continue;
    markTreeReleased(record, report, view, reason);
    changed = true;
  }
  return changed;
}

function rootSummary(view) {
  const summary = view.tree?.rootSummary;
  return summary?.ready === true && typeof summary.reply === 'string'
    && ['completed', 'failed', 'cancelled'].includes(summary.state) ? summary : undefined;
}

// What a workspace comparison can and cannot see. It is stated wherever the covered
// files are, because a short list next to a silent claim of completeness is misleading.
const WORKSPACE_LIMITATION = 'Compared before and after the task with git status, not watched live: edits made meanwhile by other processes or other assistants look identical, and paths covered by .gitignore or outside a git repository are invisible.';

const workspaceCoverage = (reason, truncated = false) => ({ source: 'git-status-diff', complete: false,
  limitation: WORKSPACE_LIMITATION, ...(reason ? { reason } : {}), ...(truncated ? { truncated: true } : {}) });

// Windows paths are case-insensitive, so a confirmed and a snapshotted spelling of the
// same file must not both survive.
const pathKey = value => {
  const resolved = path.resolve(String(value));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
};

/**
 * Snapshot entries are unconfirmed: they name a path that changed, not an agent's own
 * write. A path the target's file tools already reported is the same change, so the
 * snapshot copy is dropped rather than counted twice.
 */
function withWorkspaceChanges(changes, workspace, name) {
  const found = workspace?.changes;
  if (!Array.isArray(found) || !found.length) return changes;
  const known = new Set(changes.map(change => pathKey(change.path)));
  const extra = found.filter(change => !known.has(pathKey(change.path)))
    .map(change => ({ path: change.path, operation: change.operation, source: 'workspace-diff',
      attribution: 'unconfirmed', agentPath: [name] }));
  return [...changes, ...extra];
}

function attributedChanges(record, view, workspace = record.task?.workspace) {
  const tree = ownedTree(record, view);
  const changes = tree.nodes.length
    ? tree.nodes.flatMap(({ node, agentPath }) => (node.changes ?? []).map(change => {
        const { sessionId, parentSessionId, agentId, ...file } = change;
        return { ...file, agentPath };
      }))
    : (view.changes ?? []).map(change => ({ ...change, agentPath: [record.name] }));
  return withWorkspaceChanges(changes, workspace, record.name);
}

function displayedActivity(value) {
  if (!value || value.waitingInFlight || value.running !== true && value.status !== 'running') return value;
  let at = Date.parse(value.activityAt), step = value.activityStep;
  if (!Number.isFinite(at) && Number.isFinite(value.silentSeconds) && value.capturedAt) {
    const legacy = /^(?:⚠ 已静默 \d+s|\d+s前) · (.*)$/s.exec(value.activity ?? '');
    if (legacy) { at = Date.parse(value.capturedAt) - value.silentSeconds * 1000; step = legacy[1]; }
  }
  if (!Number.isFinite(at) || !step) return value;
  const silentSeconds = Math.max(0, Math.floor((Date.now() - at) / 1000));
  const stalled = silentSeconds >= 180;
  return { ...value, activityAt: new Date(at).toISOString(), activityStep: step, silentSeconds, stalled,
    activity: stalled ? `⚠ 已静默 ${silentSeconds}s · ${step}` : `${silentSeconds}s前 · ${step}` };
}

function publicTree(record, view, { runningChildren = 0 } = {}) {
  const { nodes, complete } = ownedTree(record, view);
  const observationError = view.tree?.observationError ?? view.observationError;
  const busyParents = new Set(nodes.filter(({ node }) => node.status === 'running' && node.parentSessionId != null)
    .map(({ node }) => node.parentSessionId));
  return { settled: complete && view.tree?.settled === true && view.tree.running === false,
    running: view.tree?.running ?? view.running ?? false,
    ...(observationError ? { observationError: safeError(observationError) } : {}),
    nodes: nodes.map(({ node, agentPath, depth }) => {
      // Store-level helpers belong to the root member; nested native helpers and
      // in-flight wait calls show the waiting state and clear stall on that node.
      const rootRunning = !record?.state || record.state === 'running';
      const rootWaits = depth === 0 && rootRunning && (runningChildren > 0 || view.waitingInFlight === true);
      const waits = node.status === 'running'
        && (rootWaits || busyParents.has(node.sessionId) || node.waitingInFlight === true);
      const display = depth === 0 && view.activityAt && !node.activityAt
        ? displayedActivity({ ...node, activityAt: view.activityAt, activityStep: view.activityStep }) : displayedActivity(node);
      return { name: agentPath.at(-1),
        parentName: depth ? agentPath.at(-2) : null, agentPath, depth, status: node.status,
        activity: waits ? WAITING_ON_CHILDREN : display.activity,
        ...(display.stalled === true && !waits ? { stalled: true } : {}),
        changes: (node.changes ?? []).slice(0, 12).map(change => fileSummary({ ...change, agentPath })),
        coverage: node.coverage ?? 'Not observed' };
    }) };
}

function treeCoverage(record, view, workspace) {
  const { nodes } = ownedTree(record, view);
  // The workspace entry says what a zero count does not: whether a snapshot was even
  // taken, and why not when it was not.
  const covered = workspace ?? record.task?.workspace?.coverage ?? workspaceCoverage('not-captured');
  const own = typeof view.coverage === 'object' && view.coverage ? view.coverage
    : { note: view.coverage ?? 'Not observed yet; zero known files is not a complete filesystem audit.' };
  return nodes.length > 1 ? { scope: `${hostLabel(record)} task tree`,
    nodes: nodes.map(({ node, agentPath }) => ({ agentPath, coverage: node.coverage ?? 'Not observed' })),
    workspace: covered }
    : { ...own, workspace: covered };
}

function publicResult(record, { fullResult = false, runningChildren = 0 } = {}) {
  const task = record.task;
  const lastDispatch = task?.dispatches?.findLast(item => !isReminder(item));
  const activeDispatch = task?.dispatches?.findLast(item => item.accepted === true && !isReminder(item));
  const plannedSelection = task ? taskSelection(task, activeDispatch) : record.creationSelection;
  const error = record.error ?? task?.cancelError ?? (lastDispatch?.state === 'failed' ? lastDispatch.failure : undefined)
    ?? (!['completed', 'cancelled'].includes(lastDispatch?.state) ? lastDispatch?.error : undefined);
  const view = displayedActivity(record.observation ?? {});
  const waitingOnHelpers = isWaitingOnHelpers(record, view, runningChildren);
  const changes = attributedChanges(record, view);
  const explicitReports = (task?.reports ?? []).filter(report => !report.failure);
  // `codex-report-not-ready` comes from a read-only registration preflight on a
  // dispatch, not from report delivery. Once this task has a delivered report, the
  // cross-session report path is demonstrably working; a leftover preflight code is
  // noise only when no real task/supplement input is still blocked by it. A blocked
  // input keeps its own error: its body was never written.
  const blockedInputPreflight = (task?.dispatches ?? []).some(dispatch =>
    dispatch && dispatch.accepted !== true
    && (dispatch.kind === 'supplement' || dispatch.kind === 'task')
    && dispatch.error?.code === 'codex-report-not-ready');
  const publicError = error?.code === 'codex-report-not-ready'
    && hasDeliveredReport(record) && !blockedInputPreflight ? undefined : error;
  return {
    name: record.name,
    ...(record.priority ? { priority: record.priority } : {}),
    ...(record.workspaceMode && record.workspaceMode !== 'inherit' ? { workspaceMode: record.workspaceMode } : {}),
    lifetime: record.lifetime, target: targetOf(record), state: record.state,
    ...dispatchEffort(record, activeDispatch, plannedSelection),
    ...(['current-turn', 'new-turn'].includes(activeDispatch?.delivery) ? { inputDelivery: activeDispatch.delivery } : {}),
    // The full ID the target actually uses, never the caller's substring. The
    // explicit pin is a separate value and is only reported by a dispatch receipt;
    // list/wait must not present an intended selection as an observed model. An
    // unpinned Codex name starts null and becomes known from the live observation
    // before record.model catches up.
    actualModel: activeDispatch && Object.hasOwn(activeDispatch, 'actualModel') ? actualModelName(activeDispatch.actualModel)
      : record.modelPin && !isHeadlessCli(targetOf(record))
        ? actualModelName(record.model) ?? actualModelName(record.observation?.currentModel)
        : actualModelName(record.observation?.currentModel) ?? actualModelName(record.model),
    task: task ? { text: compactText(task.message, 240), state: task.state, startedAt: task.startedAt,
      ...(task.finishedAt ? { finishedAt: task.finishedAt } : {}),
      ...(task.usage ? { usage: task.usage } : {}),
      ...(fullResult && task.usageDetails ? { usageDetails: task.usageDetails } : {}),
      ...(task.result ? { result: { state: task.result.state,
        ...(fullResult ? { reply: task.result.reply } : { summary: compactText(task.result.reply, 800) }),
        files: (task.result.changes ?? []).slice(0, 12).map(fileSummary), coverage: task.result.coverage } } : {}) } : null,
    ...(record.usage || task?.usage ? { usage: record.usage ?? task.usage } : {}),
    activity: waitingOnHelpers ? WAITING_ON_CHILDREN : view.activity ?? (record.state === 'idle' ? 'Waiting for a task' : record.state),
    ...(waitingOnHelpers ? { lastStep: WAITING_ON_CHILDREN } : view.lastStep ? { lastStep: view.lastStep } : {}),
    ...(record.state === 'running' && view.stalled === true && !waitingOnHelpers ? { stalled: true } : {}),
    // unconfirmed is counted over the whole list, not the 12 paths this answer can
    // afford: a compact view must not under-report how much is unattributed.
    changes: { count: changes.length, unconfirmed: changes.filter(change => change.attribution === 'unconfirmed').length,
      files: changes.slice(0, 12).map(fileSummary),
      coverage: treeCoverage(record, view),
      observedAt: view.capturedAt ?? null, stale: Boolean(view.stale) },
    questions: (view.questions ?? []).filter(question => question.state === 'pending').map(question => ({ message: question.message })),
    tree: publicTree(record, view, { runningChildren }),
    reports: { total: explicitReports.length, pending: explicitReports.filter(report => !terminalNotice(report.delivery)).length,
      ...(explicitReports.length ? { latest: { summary: compactText(explicitReports.at(-1).message, 240), final: explicitReports.at(-1).final, delivery: explicitReports.at(-1).delivery.state,
        ...(explicitReports.at(-1).delivery.error ? { error: explicitReports.at(-1).delivery.error } : {}) } } : {}) },
    delivery: explicitReports.find(report => !terminalNotice(report.delivery))?.delivery.state ?? explicitReports.at(-1)?.delivery.state ?? null, updatedAt: record.updatedAt,
    // Why work of this round was never sent, including an expired supplement that is not
    // the newest dispatch. Bounded on purpose: a count and the latest item, so a long-lived
    // name never carries a growing array. `list` surfaces this at its own top level.
    ...(task?.expired || record.expired?.latest ? { expired: {
      ...(task?.expired ?? record.expired.latest),
      ...(record.expired?.latest ? { count: record.expired.count,
        ...(task?.expired ? { latestSupplement: record.expired.latest } : {}) } : {}) } } : {}),
    ...(record.callbackBlocked ? { callbackError: { code: 'native-callback-unavailable', message: 'The desktop does not permit background reports to this native multi-agent v2 sub-agent.' } } : {}),
    ...(publicError ? { error: publicError } : {}),
  };
}

/**
 * A wait/list snapshot that never repeats a report body. The body is reachable
 * through the explicit futureaide_read_report page entry named here; delivery
 * status and the same submission identity remain visible.
 */
function waitItem(record, taskKey, bodyText, { runningChildren = 0 } = {}) {
  const item = publicResult(record, { runningChildren });
  if (taskKey && (['failed', 'cleanup_failed'].includes(item.state) || terminalRound(record) === 'failed')) item.taskKey = taskKey;
  if (item.task?.result) {
    delete item.task.result.reply;
    delete item.task.result.summary;
  }
  const reports = (record.task?.reports ?? []).filter(report => !report.failure);
  const latest = reports.at(-1);
  if (item.reports?.latest) delete item.reports.latest.summary;
  if (!latest) return item;
  const submissionId = typeof latest.id === 'string'
    ? (latest.id.startsWith('submission:') ? latest.id.slice('submission:'.length) : latest.id) : undefined;
  // An old receipt with no recoverable body gets no invented read entry. A stored
  // body (current or historical) gets the exact-page reference.
  const body = submissionId && taskKey && typeof bodyText === 'string'
    ? reportBodyReference({ taskKey, submissionId, body: bodyText }) : undefined;
  item.reports = {
    ...(item.reports ?? {}),
    latest: { ...(item.reports?.latest ?? {}), final: latest.final === true,
      delivery: latest.delivery?.state ?? 'pending',
      ...(latest.delivery?.error ? { error: latest.delivery.error } : {}),
      ...(latest.delivery?.treeRelease ? { tree: latest.delivery.treeRelease } : {}),
      ...(body ? { body } : {}) },
  };
  return item;
}

function storedBodyText(store, record, taskKey) {
  const latest = [...(record.task?.reports ?? [])].filter(report => !report.failure).at(-1);
  const id = typeof latest?.id === 'string'
    ? (latest.id.startsWith('submission:') ? latest.id.slice('submission:'.length) : latest.id) : undefined;
  if (!taskKey || !id) return undefined;
  const stored = store.storedReportBody(record.ownerId, taskKey, id);
  return stored && !stored.error && typeof stored.body === 'string' ? stored.body : undefined;
}

function taskSelection(task, dispatch) {
  if (!dispatch || dispatch.kind === 'task' || dispatch.requestId === task.requestId) return task.modelSelection;
}

function dispatchEffort(record, dispatch, fallbackSelection, nativeAnswer) {
  const accepted = dispatch?.accepted === true;
  const intent = dispatch?.model ?? fallbackSelection;
  const selection = (accepted ? dispatch.deliverySelection : undefined) ?? intent;
  const observation = record.observation;
  const evidence = observation?.taskId === record.task?.taskId ? observation?.modelEvidence : undefined;
  const observed = accepted && evidence?.businessAccepted === true
    && evidence.requestId && evidence.requestId === dispatch.requestId
    && (!evidence.turnId || !dispatch.turnId || evidence.turnId === dispatch.turnId)
    && evidence.actualEffort != null ? evidence : undefined;
  // Older CLI adapters echoed their selected effort as host readback. A matching
  // observation can confirm it, but the echoed selection alone cannot.
  const echoed = accepted && ['codex-cli', 'agy-cli'].includes(record.target)
    && dispatch.actualEffortSource === 'host-readback'
    && dispatch.actualEffort === (dispatch.model?.reasoningEffort ?? dispatch.model?.selectedEffort);
  const receipt = nativeAnswer?.nativeAnswered === true ? nativeAnswer : observed ?? (accepted && !echoed ? dispatch : undefined);
  const actualEffort = receipt?.actualEffort ?? null;
  const adjustment = receipt?.effortAdjustment ?? dispatch?.effortAdjustment ?? selection?.effortAdjustment;
  return {
    requestedEffort: (intent ?? selection)?.requestedEffort ?? null,
    effortSource: (intent ?? selection)?.effortSource ?? null,
    selectedEffort: selection?.selectedEffort ?? null,
    actualEffort,
    actualEffortSource: actualEffort != null ? receipt.actualEffortSource ?? (observed ? 'host-readback' : null) : null,
    ...(adjustment ? { effortAdjustment: adjustment } : {}),
  };
}

/** Follow each caller input from the local queue to its native receipt in inspect. */
function taskInputs(store, record) {
  const task = record.task;
  if (!task) return [];
  // Delivery labels that prove a native write versus only a local wait. `answered` is
  // the display label for an answer whose text actually reached the target; the raw
  // route (turnId/afterTurnId) stays beside it. `accepted` alone never tells current
  // from new, and `answer.dispatched` alone is not delivery proof.
  const acceptedRoute = route => ['current-turn', 'new-turn', 'answered'].includes(route);
  const waitingRoute = route => ['after-current', 'local-pending', 'answer-pending'].includes(route);
  const rows = new Map();
  const put = (requestId, row) => {
    if (!requestId) return;
    const prior = rows.get(requestId) ?? {};
    const merged = { ...prior, ...row };
    // A frozen older row never overrides a value another record already proved.
    for (const [key, value] of Object.entries(row)) if (value === undefined && prior[key] !== undefined) merged[key] = prior[key];
    rows.set(requestId, merged);
  };
  const lifecycle = delivery => delivery === 'blocked' ? 'blocked'
    : delivery === 'unknown' ? 'unknown'
      : waitingRoute(delivery) ? 'queued'
        : acceptedRoute(delivery) || delivery === 'accepted-route-unknown' ? 'accepted'
          : undefined;

  // Durable queue rows: accepted inputs are hidden from the work queue but still belong
  // to this task's inspect answer. The store derives blocked/local-pending for rows
  // written before receipts existed instead of leaving those states absent.
  let queued = [];
  try { queued = store.supplementInputs(record.agentId, task.taskId) ?? []; } catch { queued = []; }
  const blockedInputs = new Set();
  for (const item of queued) {
    if (item.delivery === 'blocked') blockedInputs.add(item.requestId);
    const status = lifecycle(item.delivery) ?? item.status;
    const accepted = item.accepted === true && item.delivery !== 'blocked';
    const receipt = item.receipt;
    put(item.requestId, {
      requestId: item.requestId,
      ...(item.selection || receipt?.requestedEffort != null || receipt?.actualEffort != null
        ? dispatchEffort(record, { ...receipt, requestId: item.requestId, turnId: item.turnId, accepted,
          model: item.selection ?? receipt }) : {}),
      ...(item.mode ? { mode: item.mode } : {}),
      ...(item.delivery ? { delivery: item.delivery } : {}),
      accepted: item.accepted === true,
      queued: item.queued === true,
      ...(item.turnId ? { turnId: item.turnId } : {}),
      // A current-turn write has only that turnId. Any afterTurnId on it is the
      // queued-wait route the input never took; every other row keeps its history.
      ...(item.delivery !== 'current-turn' && item.afterTurnId ? { afterTurnId: item.afterTurnId } : {}),
      ...(item.reason ? { reason: item.reason } : {}),
      ...(status ? { status } : {}),
      ...(item.createdAt ? { createdAt: item.createdAt } : {}),
    });
  }

  // A dispatch is the actual write intent/evidence. Its route fills fields a queue row
  // written before receipts existed could not have. A blocked queue row keeps its final
  // reason: a stale intent must never turn "not sent" back into a pending input.
  for (const dispatch of task.dispatches ?? []) {
    if (dispatch.kind === 'answer' || isReminder(dispatch)) continue;
    if (blockedInputs.has(dispatch.requestId)) continue;
    const existing = rows.get(dispatch.requestId);
    const delivery = dispatch.accepted === true && Object.hasOwn(dispatch, 'delivery') && dispatch.delivery === null
      ? null : dispatch.delivery ?? (dispatch.state === 'blocked' || (dispatch.state === 'failed' && dispatch.error) ? 'blocked'
        : ['sending', 'queued', 'retrying'].includes(dispatch.state) ? 'local-pending' : undefined);
    const status = lifecycle(delivery) ?? (dispatch.accepted ? 'accepted' : dispatch.state);
    put(dispatch.requestId, {
      requestId: dispatch.requestId,
      ...dispatchEffort(record, dispatch, taskSelection(task, dispatch)),
      actualModel: dispatch.accepted && Object.hasOwn(dispatch, 'actualModel') ? actualModelName(dispatch.actualModel) : null,
      ...(dispatch.mode ? { mode: dispatch.mode } : {}),
      ...(delivery === null ? { delivery: null } : delivery ? { delivery } : {}),
      accepted: dispatch.accepted === true,
      queued: dispatch.accepted !== true && (waitingRoute(delivery) || ['sending', 'queued', 'retrying'].includes(dispatch.state)),
      ...(dispatch.turnId ? { turnId: dispatch.turnId } : {}),
      ...(delivery !== 'current-turn' && dispatch.afterTurnId ? { afterTurnId: dispatch.afterTurnId } : {}),
      ...(dispatch.error?.code ? { reason: dispatch.error.code } : {}),
      ...(status ? { status } : {}),
      ...(existing?.createdAt ? {} : dispatch.startedAt ? { createdAt: dispatch.startedAt } : {}),
    });
  }

  // Answers keep the caller-visible request id the send/run receipt returned (the
  // answerId), so the caller can find the row it was told about. The native text write
  // is found through the dispatch's answerIds against the answer's questionIds. Only
  // that write's receipt can say the text reached a turn; a failed write is blocked,
  // and accepted-without-route is "accepted, route unknown" rather than answered.
  const answerDispatches = (task.dispatches ?? []).filter(dispatch => dispatch.kind === 'answer');
  const matchedDispatches = new Set();
  for (const answer of task.answers ?? []) {
    const questionIds = Array.isArray(answer.questionIds) ? answer.questionIds : [];
    // A requestId match is the strongest link (a supplement used as the answer keeps
    // its enqueue id). Otherwise the dispatch's answerIds carries the question ids the
    // answer consumed. A retried answer prefers its accepted write over an older failure.
    const candidates = answerDispatches.filter(entry => entry.requestId === answer.answerId)
      .concat(questionIds.length ? answerDispatches.filter(entry =>
        (entry.answerIds ?? []).some(id => questionIds.includes(id))) : []);
    const dispatch = candidates.find(entry => entry.accepted === true) ?? candidates.at(-1);
    for (const candidate of candidates) matchedDispatches.add(candidate);
    const route = dispatch?.delivery;
    const existing = rows.get(answer.answerId);
    let delivery, accepted = false, queued = false, reason;
    if (answer.nativeAnswered === true) {
      // The adapter answered the native question card itself; that is the delivery,
      // not a text turn, so no turn id is invented for it.
      delivery = 'answered'; accepted = true;
    } else if (dispatch) {
      if (dispatch.accepted === true && acceptedRoute(route)) {
        delivery = 'answered'; accepted = true;
      } else if (dispatch.accepted !== true && route === 'blocked') {
        // A proven no-write (expired, refused or cancelled) is the public end of this
        // answer even when its internal state is unknown so a final report can settle.
        delivery = 'blocked'; reason = dispatch.error?.code ?? 'send-failed';
      } else if (dispatch.accepted !== true && route === 'unknown') {
        // A cancelled or failed answer whose native write was never proven is neither
        // a proven no-write nor a local wait: keep the unknown evidence.
        delivery = 'unknown'; reason = dispatch.error?.code ?? 'answer-outcome-unknown';
      } else if (dispatch.accepted !== true && answer.undelivered) {
        // A legacy row with no dispatch proof keeps the terminal reason its sender wrote.
        delivery = 'blocked'; reason = answer.undelivered;
      } else if (dispatch.accepted !== true && dispatch.state === 'unknown') {
        // An answer write whose native outcome was never proven is never replayed;
        // keep that evidence as unknown even if an older row still names a wait route.
        delivery = 'unknown'; reason = dispatch.error?.code ?? 'answer-outcome-unknown';
      } else if (dispatch.accepted !== true
          && ['cancelled', 'failed', 'blocked'].includes(dispatch.state)) {
        // A cancelled or refused answer dispatch is an execution end, not a queued
        // input. Only this answer path turns it into a public blocked row with a reason.
        delivery = 'blocked'; reason = dispatch.error?.code ?? dispatch.state;
      } else if (dispatch.accepted !== true
          && (waitingRoute(route) || ['sending', 'queued', 'retrying'].includes(dispatch.state))) {
        delivery = 'answer-pending'; queued = true;
      } else if (dispatch.accepted === true) {
        delivery = dispatch.delivery === null ? null : 'accepted-route-unknown'; accepted = true;
      } else if (route === 'blocked' || dispatch.state === 'blocked'
          || (dispatch.state === 'failed' && dispatch.error)) {
        delivery = 'blocked'; reason = dispatch.error?.code ?? 'send-failed';
      } else {
        delivery = 'unknown'; reason = dispatch.error?.code ?? 'answer-outcome-unknown';
      }
    } else if (answer.undelivered) {
      delivery = 'blocked'; reason = answer.undelivered;
    } else if (questionIds.length && answer.dispatched !== true) {
      // Registered against a real question and waiting for its dispatch.
      delivery = 'answer-pending'; queued = true;
    } else {
      // A row that claims it was dispatched with no dispatch record, or one that never
      // matched a question, is not evidence that the answer was delivered.
      delivery = 'unknown'; reason = answer.dispatched === true ? 'answer-dispatch-unconfirmed' : 'answer-question-unconfirmed';
    }
    put(answer.answerId, {
      requestId: answer.answerId,
      ...dispatchEffort(record, dispatch, answer.modelSelection, answer),
      actualModel: dispatch?.accepted && Object.hasOwn(dispatch, 'actualModel') ? actualModelName(dispatch.actualModel) : null,
      mode: 'steer',
      delivery,
      accepted,
      queued,
      ...(dispatch?.turnId ?? answer.turnId ? { turnId: dispatch?.turnId ?? answer.turnId } : {}),
      ...(dispatch?.afterTurnId ?? answer.afterTurnId ? { afterTurnId: dispatch?.afterTurnId ?? answer.afterTurnId } : {}),
      ...(reason ? { reason } : {}),
      status: lifecycle(delivery) ?? (accepted ? 'accepted' : 'unknown'),
      ...(existing?.createdAt ? {} : dispatch?.startedAt ? { createdAt: dispatch.startedAt } : {}),
    });
  }
  // An answer dispatch with no surviving answer row is still a real input; keep it
  // visible under its own request id instead of dropping the write from inspect.
  for (const dispatch of answerDispatches) {
    if (matchedDispatches.has(dispatch)) continue;
    const route = dispatch.delivery;
    const delivery = dispatch.accepted === true && acceptedRoute(route) ? 'answered'
      : dispatch.accepted === true ? 'accepted-route-unknown'
        : route === 'blocked' ? 'blocked'
          : route === 'unknown' ? 'unknown'
            : dispatch.state === 'unknown' ? 'unknown'
            : ['cancelled', 'failed', 'blocked'].includes(dispatch.state) ? 'blocked'
              : waitingRoute(route) ? route
                : ['sending', 'queued', 'retrying'].includes(dispatch.state) ? 'answer-pending'
                  : route ?? 'unknown';
    put(dispatch.requestId, {
      requestId: dispatch.requestId,
      ...dispatchEffort(record, dispatch),
      actualModel: dispatch.accepted === true ? actualModelName(dispatch.actualModel) : null,
      ...(dispatch.mode ? { mode: dispatch.mode } : {}),
      delivery,
      accepted: dispatch.accepted === true,
      queued: dispatch.accepted !== true && (waitingRoute(delivery) || ['sending', 'queued', 'retrying'].includes(dispatch.state)),
      ...(dispatch.turnId ? { turnId: dispatch.turnId } : {}),
      ...(dispatch.afterTurnId ? { afterTurnId: dispatch.afterTurnId } : {}),
      ...(dispatch.error?.code ? { reason: dispatch.error.code }
        : delivery === 'blocked' ? { reason: dispatch.state } : {}),
      status: lifecycle(delivery) ?? 'unknown',
      ...(dispatch.startedAt ? { createdAt: dispatch.startedAt } : {}),
    });
  }
  return [...rows.values()].sort((left, right) => String(left.createdAt ?? '').localeCompare(String(right.createdAt ?? '')));
}

export {
  answerProjection,
  terminalRound, failedOrCancelledRound, onceAwaitingCleanup, managedReader, readsMemberNotices, awaitingNoticeReceipt,
  hasActiveHeadlessDispatch, stoppedHeadlessDelivery, blocksParentFinal, pullReadyPushDue,
  normalizeTarget, wait, targetOf, isHeadlessCli,
  requireWritableTarget, TREE_PROTOCOL, treeProtocolError, REPORT_PROTOCOL, reportProtocolError,
  effectiveTrustedCaller, assertMemberPath, assertName, safeError,
  sameReportId, fromSubmission, terminalNotice, MISSING_CODEX_TREE, stableHost, readOnlyTarget, ACTIVE,
  sumTwoUsages, now, modelProviderFor, uid, dispatchExpired, compactText, receiptProcessIdentity,
  rootSummary, EXPIRE_UNSENT_AFTER_MS, UNCONFIRMED_AFTER_MS, isPullOwner, CONFIRM_ABSENCE_AFTER_MS,
  NATIVE_ANSWER_REFUSALS, CODEX_CLEANUP_READ_RETRIES, publicResult, treeSettled, bareReportId,
  releaseDueFinals, attributedChanges, treeCoverage, publicTree, MISSING_THREAD_CODE,
  hasWaitingTreeFinal, waitItem, activeChildCount, hasRunningDescendants, STATUS_RETRY_DEADLINE_MS, CODEX_READ_REPLY_BUDGET_MS,
  textMessage, ownedTree, storedBodyText, pathKey, HEADLESS_CLI_TARGETS,
};

export function createScopedProjections({
  agentDirectory, captureFiles, store, runtime, baselineWrites, observe, backendFor, queryContext,
  context, resolveTeamRootOwnerId, managedPath, readParentSubmissions, permittedRecords, canAccessMember,
  config, rootOwnerIdForRecord, ensureMonitor, ensureWorker, withName, monitorAlive,
}) {
  const workspaceBaselineFile = record => path.join(agentDirectory(record), 'workspace-baseline.json');

  // The snapshot is started before the dispatch is written and saved after it without
  // being awaited, so git runs next to the dispatch instead of in front of it. It is
  // kept beside the agent's own state: the record body is saved on every poll and is
  // far too large to carry a file list.
  function startWorkspaceBaseline(record) {
    const taskId = record.task?.taskId;
    if (!taskId) return undefined;
    const pending = Promise.resolve()
      .then(() => captureFiles(record.workspace))
      .catch(() => ({ available: false, reason: 'capture-failed' }));
    return { taskId, pending };
  }

  async function saveWorkspaceBaseline(record, baseline) {
    if (!baseline) return;
    try {
      const capture = await baseline.pending;
      if (runtime.waitsClosed) return;
      const live = store.get(record.agentId);
      if (!live || live.closed) return;
      const file = workspaceBaselineFile(record);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, JSON.stringify({ taskId: baseline.taskId, workspace: record.workspace,
        capturedAt: now(), capture }), 'utf8');
    } catch { /* best effort: a missing snapshot only costs coverage, never the task */ }
  }

  /**
   * Hand the snapshot write to the roster instead of the dispatching caller: git keeps
   * running while the target already has its task, and every reader waits on the map.
   * saveWorkspaceBaseline swallows its own errors, so these promises never reject.
   */
  function trackWorkspaceBaseline(record, baseline) {
    if (!baseline) return;
    const taskId = baseline.taskId;
    const write = saveWorkspaceBaseline(record, baseline)
      .finally(() => { if (baselineWrites.get(taskId) === write) baselineWrites.delete(taskId); });
    baselineWrites.set(taskId, write);
  }

  async function readWorkspaceBaseline(record) {
    try {
      const saved = JSON.parse(await readFile(workspaceBaselineFile(record), 'utf8'));
      return saved?.taskId === record.task?.taskId ? saved : undefined;
    } catch { return undefined; }
  }

  /**
   * The task's workspace changes, computed once its tree has settled. Anything that
   * keeps the comparison from being trustworthy is reported as coverage rather than
   * thrown, because the report itself must still be delivered.
   */
  async function workspaceDiff(record) {
    // The write outlives the dispatch that started it, so the file may still be missing.
    const pending = baselineWrites.get(record.task?.taskId);
    if (pending) await pending;
    const baseline = await readWorkspaceBaseline(record);
    if (!baseline) return { changes: [], coverage: workspaceCoverage('no-baseline') };
    if (baseline.capture?.available !== true) {
      return { changes: [], coverage: workspaceCoverage(baseline.capture?.reason ?? 'capture-failed') };
    }
    let after;
    try { after = await captureFiles(record.workspace); }
    catch { return { changes: [], coverage: workspaceCoverage('capture-failed') }; }
    if (after?.available !== true) return { changes: [], coverage: workspaceCoverage(after?.reason ?? 'capture-failed') };
    const changes = diffWorkspace(baseline.capture, after);
    // A clipped comparison is a coverage fact, so it rides with the other limits
    // instead of disappearing with the dropped paths.
    return { changes, coverage: workspaceCoverage(undefined, changes.truncated === true), ...(changes.truncated ? { truncated: true } : {}) };
  }

  /**
   * Keep a one-shot child's terminal tree, files and history inside the parent's
   * current task snapshot, in the fields the task already has. No second state machine.
   */
  async function keepChildSnapshot(child) {
    const parent = store.get(child.parentAgentId);
    if (!parent?.task) return;
    const composed = child.nativeDestroyed ? child.observation ?? {} : await observe(child);
    const view = store.observationWithHistory?.({ ...child, observation: composed }) ?? composed;
    const nodes = [];
    for (const { node } of ownedTree(child, view).nodes) {
      const saved = { ...node };
      if (!saved.archivedHistory && !child.nativeDestroyed) {
        const backend = view.managed?.get(node.backendKey)?.backend ?? await backendFor(child);
        const page = await backend.history({ targetSessionId: node.nativeSessionId ?? node.sessionId,
          running: false, maxMessages: 100 });
        saved.archivedHistory = { messages: page.messages ?? [], hasMore: page.hasMore === true,
          ...(page.note ? { note: page.note } : {}) };
      }
      nodes.push(saved);
    }
    store.saveChildSnapshot(parent.agentId, parent.task.taskId,
      { agentId: child.agentId, taskId: child.task?.taskId, nodes });
  }

  async function entryList(extra, { scope = 'team', name: filterName, state: filterState, detail = false, surface } = {}) {
    if (!['team', 'agent', 'all'].includes(scope)) {
      throw Object.assign(new Error('scope must be "team", "agent", or "all".'), { code: 'invalid-scope' });
    }
    const modern = surface === 'v2.5';
    const owner = modern ? await queryContext(extra) : await context(extra);
    const rootOwnerId = resolveTeamRootOwnerId(owner, extra);
    if (scope === 'all' && effectiveTrustedCaller(extra)?.source === 'managed-cli') scope = 'team';
    const wantedName = filterName === undefined ? undefined : (modern ? assertMemberPath(filterName) : assertName(filterName));
    if (filterState !== undefined && (typeof filterState !== 'string' || !filterState
        || filterState !== filterState.trim() || filterState.length > 64)) {
      throw new Error('Use a nonempty lifecycle state of at most 64 characters, without leading/trailing whitespace.');
    }
    const wantedState = filterState;

    const isStaleIdle = (record, nowMs = Date.now()) => {
      if (!record || record.state !== 'idle') return false;
      if ((record.observation?.questions ?? []).some(q => q.state === 'pending')) return false;
      if ((record.task?.reports ?? []).some(r => !terminalNotice(r.delivery) && r.delivery?.state !== 'delivered')) return false;
      if (store.submissionDebt(record.agentId) > 0) return false;
      if (store.childrenOf(record.agentId).some(c => !c.closed && !INACTIVE_STATES.has(c.state))) return false;
      const refTime = Date.parse(record.task?.finishedAt ?? record.updatedAt ?? record.createdAt ?? '');
      return Number.isFinite(refTime) && nowMs - refTime > STALE_IDLE_MS;
    };

    const decorateRecord = (record, runningMonitor, activity, runningChildren = 0, ancestry) => {
      const base = publicResult(record, { runningChildren });
      if (!modern) delete base.priority;
      if (isWaitingOnHelpers(record, record.observation, runningChildren)) base.stalled = false;
      const pathStr = ancestry?.path ?? managedPath(record);
      const segments = pathStr.split('/');
      const parentRec = ancestry ? ancestry.parent : record.parentAgentId ? store.get(record.parentAgentId) : undefined;
      const { answered, answeredPendingDelivery } = answerProjection(record.task);
      const unabsorbed = modern ? { questions: isCancelledRound(record) ? [] : (activity?.questions ?? [])
        .map(question => ({ ...question, id: submissionRef(question.id), state: 'pending' })) }
        : readParentSubmissions(record);
      const mergedQuestions = (record.observation?.questions ?? [])
        .filter(question => question.state === 'pending' && !answered.has(question.id))
        .map(({ id, message, state, createdAt }) => modern
          ? { id, ...(id ? { question_id: id } : {}), message, state, createdAt } : { message });
      for (const q of unabsorbed.questions) {
        if (!answered.has(q.id) && !mergedQuestions.some(existing => modern && existing.id && q.id
          ? existing.id === q.id : existing.message === q.message)) {
          mergedQuestions.push(modern ? { ...q, question_id: q.id } : { message: q.message });
        }
      }
      return {
        ...base,
        agentPath: pathStr,
        parentName: parentRec?.name ?? (segments.length > 1 ? segments.at(-2) : null),
        parentAgentId: record.parentAgentId ?? null,
        depth: segments.length - 1,
        questions: mergedQuestions,
        monitor: record.sleep ? (record.sleep.wakePending ? 'waking' : 'sleeping')
          : (runningMonitor ? 'running' : 'stopped'),
        ...(modern ? { activity: listActivity(record, base, activity, runningChildren, answeredPendingDelivery),
          ...(base.task && !detail ? { task: { ...base.task, text: listText(record.task.message, 80) } } : {}) }
          : { supplements: store.supplementSummary(record.agentId, record.task?.taskId ?? '') }),
      };
    };

    if (scope === 'agent') {
      if (wantedName === undefined) {
        throw Object.assign(new Error('scope="agent" requires name.'), { code: 'name-required' });
      }
      const teamAll = permittedRecords(owner, extra);
      const byPath = teamAll.filter(r => managedPath(r) === wantedName);
      let chosenRecord = byPath[0];
      if (!chosenRecord) {
        const byShort = teamAll.filter(r => r.name === wantedName);
        if (byShort.length === 1) chosenRecord = byShort[0];
        else if (byShort.length > 1) {
          const activeMatches = byShort.filter(r => !r.closed && !INACTIVE_STATES.has(r.state));
          if (activeMatches.length === 1) chosenRecord = activeMatches[0];
          else {
            const paths = (activeMatches.length > 1 ? activeMatches : byShort).map(r => managedPath(r));
            throw Object.assign(new Error(`“${wantedName}” matches multiple members: ${paths.join(', ')}. Specify the full path.`), { code: 'node-ambiguous', paths });
          }
        }
      }
      if (!chosenRecord) {
        const candidate = store.getAgentStub(rootOwnerId, wantedName, { readOnly: modern, strict: modern,
          ...(modern ? { access: stub => canAccessMember(owner, extra, stub) } : {}) });
        const stub = canAccessMember(owner, extra, candidate) ? candidate : undefined;
        if (stub) {
          const stubDetail = {
            name: stub.name,
            agentPath: stub.agentPath,
            parentName: stub.agentPath.includes('/') ? stub.agentPath.split('/').at(-2) : null,
            parentAgentId: stub.parentAgentId,
            depth: stub.agentPath.split('/').length - 1,
            target: stub.target,
            lifetime: 'once',
            state: 'archived_stub',
            resumable: Boolean(stub.resumeSessionId),
            actualModel: stub.model,
            task: stub.lastTaskSummary ? { text: modern && !detail ? listText(stub.lastTaskSummary, 80) : stub.lastTaskSummary,
              state: 'completed', finishedAt: stub.closedAt } : null,
            questions: [],
            changes: { count: 0, unconfirmed: 0, files: [] },
            reports: { total: 0, pending: 0, latest: null, items: [] },
            children: [],
          };
          return { scope: 'agent', ownerId: rootOwnerId, agent: stubDetail, ...(modern ? {} : { items: [stubDetail] }), total: 1 };
        }
        throw Object.assign(new Error(`No subagent named “${wantedName}” exists in this team.`), { code: 'agent-not-found' });
      }

      const children = store.childrenOf(chosenRecord.agentId);
      const chosenRunningChildren = runningChildCounts(children).get(chosenRecord.agentId) ?? 0;
      const unabsorbed = readParentSubmissions(chosenRecord);
      const { answered } = answerProjection(chosenRecord.task);
      const openQuestions = [
        ...(chosenRecord.observation?.questions ?? []).filter(q => q.state === 'pending' && !answered.has(q.id)).map(q => ({
          id: q.id, message: q.message, state: 'pending', ...(q.createdAt ? { createdAt: q.createdAt } : {}),
        })),
      ];
      for (const q of unabsorbed.questions) {
        if (!answered.has(q.id) && !openQuestions.some(existing => existing.id === q.id)) openQuestions.push(q);
      }
      const explicitReports = [...(chosenRecord.task?.reports ?? []).filter(r => !r.failure)];
      for (const r of unabsorbed.reports) {
        if (!explicitReports.some(existing => sameReportId(existing.id, r.id))) {
          explicitReports.push({ id: r.id, message: r.message, final: r.final, createdAt: r.createdAt, delivery: { state: 'pull_ready' } });
        }
      }
      const latestRep = explicitReports.at(-1);
      const allChangedFiles = attributedChanges(chosenRecord, chosenRecord.observation ?? {});
      const directChildren = children.map(c => ({
        name: c.name,
        agentPath: managedPath(c),
        target: targetOf(c),
        state: c.state,
      }));
      const running = !modern && !chosenRecord.sleep
        && await monitorAlive(store, Date.now(), { idleSessionCleanup: config.idleSessionCleanup !== false });
      const activity = modern ? store.listActivity([chosenRecord]).get(chosenRecord.agentId) : undefined;
      const decorated = decorateRecord(chosenRecord, running, activity, chosenRunningChildren);
      const taskText = modern && !detail ? listText(chosenRecord.task?.message, 80) : chosenRecord.task?.message;
      const agentDetail = {
        ...decorated,
        task: chosenRecord.task ? {
          text: taskText,
          ...(!modern || detail ? { message: taskText } : {}),
          state: chosenRecord.task.state,
          startedAt: chosenRecord.task.startedAt,
          ...(chosenRecord.task.finishedAt ? { finishedAt: chosenRecord.task.finishedAt } : {}),
          ...(chosenRecord.task.usage ? { usage: chosenRecord.task.usage } : {}),
        } : null,
        questions: openQuestions,
        changes: {
          count: allChangedFiles.length,
          unconfirmed: allChangedFiles.filter(f => f.attribution === 'unconfirmed').length,
          files: allChangedFiles.map(fileSummary),
          coverage: decorated.changes.coverage,
        },
        reports: {
          total: explicitReports.length,
          pending: explicitReports.filter(r => !terminalNotice(r.delivery)).length,
          latest: latestRep ? {
            id: latestRep.id,
            message: latestRep.message,
            summary: compactText(latestRep.message, 240),
            final: latestRep.final === true,
            delivery: latestRep.delivery?.state ?? 'pending',
            ...(latestRep.createdAt ? { createdAt: latestRep.createdAt } : {}),
          } : null,
          items: explicitReports.map(r => ({
            id: r.id,
            message: r.message,
            final: r.final === true,
            delivery: r.delivery?.state ?? 'pending',
            ...(r.createdAt ? { createdAt: r.createdAt } : {}),
          })),
        },
        children: directChildren,
      };
      return { scope: 'agent', ownerId: rootOwnerId, agent: agentDetail, ...(modern ? {} : { items: [agentDetail] }), total: 1 };
    }

    if (scope === 'all') {
      const nowMs = Date.now();
      const identities = store.listMemberIdentities();
      const byId = new Map(identities.map(record => [record.agentId, record]));
      const counts = runningChildCounts(identities);
      const ancestryOf = record => {
        const names = [], seen = new Set();
        let current = record, root = record;
        while (current && !seen.has(current.agentId)) {
          seen.add(current.agentId);
          names.unshift(current.name);
          root = current;
          current = byId.get(current.parentAgentId);
        }
        return { path: names.join('/'), parent: byId.get(record.parentAgentId), ownerId: (current ?? root).ownerId };
      };
      const selected = identities.filter(r => {
        if (wantedState !== undefined && !(wantedState === 'active' ? !INACTIVE_STATES.has(r.state) : r.state === wantedState)) return false;
        if (wantedName !== undefined) return r.name === wantedName || ancestryOf(r).path === wantedName;
        return wantedState !== undefined || (!r.closed && !INACTIVE_STATES.has(r.state));
      });
      const activity = modern ? store.listActivity(selected) : undefined;
      let running, total = 0;
      const byRoot = new Map();
      const allItems = modern ? undefined : [];
      for (const id of selected) {
        const record = store.get(id.agentId);
        if (!record || wantedName === undefined && wantedState === undefined && isStaleIdle(record, nowMs)) continue;
        if (!modern && !record.sleep) running ??= await monitorAlive(store, nowMs, { idleSessionCleanup: config.idleSessionCleanup !== false });
        const ancestry = ancestryOf(record);
        const item = decorateRecord(record, running, activity?.get(record.agentId), counts.get(record.agentId), ancestry);
        allItems?.push(item);
        let bucket = byRoot.get(ancestry.ownerId);
        if (!bucket) {
          bucket = { members: [], workspace: record.workspace };
          byRoot.set(ancestry.ownerId, bucket);
        }
        bucket.members.push(item);
        total++;
      }
      const teams = [];
      for (const [teamOwnerId, { members, workspace }] of byRoot) {
        const teamOwner = store.owner(teamOwnerId);
        const hasHierarchy = members.some(m => Boolean(m.parentAgentId) || m.depth > 0 || (m.tree?.nodes?.length ?? 0) > 1);
        const pendingQuestions = members.reduce((sum, m) => sum + (m.questions?.length ?? 0), 0);
        teams.push({
          ownerId: teamOwnerId,
          source: teamOwner?.source ?? 'unknown',
          workspace: teamOwner?.workspace ?? workspace ?? null,
          hasHierarchy,
          memberCount: members.length,
          pendingQuestions,
          members,
        });
      }
      return { scope: 'all', teams, ...(!modern ? { groups: teams, items: allItems } : {}), total };
    }

    // Default: scope === 'team' — whole team tree under this root owner.
    const teamAll = permittedRecords(owner, extra);
    const counts = runningChildCounts(teamAll);
    const nowMs = Date.now();
    let selected = teamAll;
    if (wantedName !== undefined) {
      selected = selected.filter(r => r.name === wantedName || managedPath(r) === wantedName);
    }
    if (wantedState !== undefined) {
      selected = selected.filter(r => wantedState === 'active'
        ? !INACTIVE_STATES.has(r.state) : r.state === wantedState);
    } else if (wantedName === undefined) {
      selected = selected.filter(record => (!INACTIVE_STATES.has(record.state) && !isStaleIdle(record, nowMs))
        || (modern && record.state === 'failed' && record.lifetime === 'once' && !record.closed
          && record.ownerId === owner.ownerId && record.task?.taskId
          && readsMemberNotices(store, owner, record, record.task.taskId) && !store.waitFailureClaimed(record)));
    }
    const selectedIds = selected.map(r => r.agentId);
    let ensured;
    const ensure = () => ensured ??= ensureMonitor();
    if (!modern) for (const record of selected) await ensureWorker(record, { ensure });
    const current = modern ? selected : selectedIds.map(id => store.get(id)).filter(Boolean);
    const activity = modern ? store.listActivity(current) : undefined;
    const running = !modern && current.some(record => !record.sleep)
      && await monitorAlive(store, Date.now(), { idleSessionCleanup: config.idleSessionCleanup !== false });
    const items = current.map(record => decorateRecord(record, running, activity?.get(record.agentId), counts.get(record.agentId)));
    const hasHierarchy = teamAll.some(r => Boolean(r.parentAgentId) || (r.observation?.tree?.nodes?.length ?? 0) > 1);
    return { scope: 'team', ownerId: rootOwnerId, hasHierarchy, items, total: items.length };
  }

  const historyAt = (record, index) => index > 0
    ? store.historyFor(record.agentId, { limit: 1, offset: index - 1 })[0] : undefined;

  async function entryChanges(args, extra) {
    const { name, task = 0 } = args;
    const current = extra?.contract === '2.6';
    return withName(extra, name, async (record, owner, selected) => {
      const mappedTask = selected?.mapping?.taskId;
      const earlierRound = mappedTask && mappedTask !== record.task?.taskId;
      if (earlierRound || task !== 0) {
        const historical = earlierRound ? store.historyFor(record.agentId).find(item => item.taskId === mappedTask)
          : historyAt(record, task);
        if (!historical) throw new Error('That earlier task is not available. Use 0 for the current or latest task.');
        return { name: current ? record.name : name, task, message: historical.message, changes: historical.changes ?? historical.result?.changes ?? [],
          coverage: historical.coverage, tree: historical.tree ?? historical.result?.tree };
      }
      if (!readOnlyTarget(record)) {
        try { await observe(record); store.save(record); } catch (error) { record.error = safeError(error); }
      }
      // A running task has no stored comparison yet, so it is computed for this
      // answer only: an unfinished task must not look like a query that changed it.
      const live = record.task && !record.task.workspace && !readOnlyTarget(record) ? await workspaceDiff(record) : undefined;
      const changes = attributedChanges(record, record.observation ?? {});
      // The composed view already carries every managed descendant's attributed
      // changes under its own agentPath, so no second walk happens here.
      return { name: current ? record.name : name, task: 0, changes: withWorkspaceChanges(changes, live, record.name),
        tree: publicTree(record, record.observation ?? {}, { runningChildren: activeChildCount(store, record.agentId) }),
        coverage: treeCoverage(record, record.observation ?? {}, live?.coverage),
        stale: Boolean(record.error || record.observation?.stale), ...(record.error ? { error: record.error } : {}) };
    }, current ? { selectors: args } : undefined);
  }

  function inspectReports(record, mapping) {
    const taskId = mapping?.taskId ?? record.task?.taskId;
    if (!taskId) return { taskKey: undefined, items: [] };
    const taskKey = mapping?.taskKey ?? store.taskChainKey(record.agentId, taskId);
    const task = taskId === record.task?.taskId ? record.task : store.historyTask(record.agentId, taskId);
    const reports = new Map();
    for (const report of task?.reports ?? []) {
      if (report.failure) continue;
      const id = report.sharedSubmission ?? bareReportId(report.id);
      if (!id) continue;
      reports.set(id, { id, message: report.message, final: report.final, created: report.createdAt ?? task.startedAt });
    }
    for (const row of store.submissionsInOrder(record.agentId, taskId)) {
      if (row.kind === 'report' && row.ownerId === record.ownerId) {
        const prior = reports.get(row.id);
        reports.set(row.id, { ...row, message: prior?.message ?? row.message });
      }
    }
    const knownReports = taskKey && store.reportCatalog?.(record.ownerId, taskKey);
    const items = knownReports || [...reports.values()]
      .filter(report => typeof report.message === 'string')
      .map(report => ({ submission_ref: submissionRef(report.id), final: report.final === true,
        characters: [...report.message].length }));
    return { taskKey, task, items, reports };
  }

  function inspectReadable(record, selected, args) {
    const { mapping, archived } = selected;
    const reportView = args.view === 'report' || (archived && (args.view === undefined || args.defaultView === true));
    const retained = archived && record.taskKey;
    const archiveReceipt = retained ? store.resolveTaskKey(record.ownerId, retained, { readOnly: true }) : undefined;
    let receipt = mapping ?? archiveReceipt;
    if (args.view === 'report' && args.task !== undefined) {
      const taskId = args.task === 0 ? record.task?.taskId ?? archiveReceipt?.taskId
        : historyAt(record, args.task)?.taskId;
      if (args.task !== 0 && !taskId) {
        throw Object.assign(new Error('That earlier task is not available. Use 0 for the current or latest task.'),
          { code: 'report-body-unavailable' });
      }
      if (mapping && mapping.taskId !== taskId) {
        throw Object.assign(new Error('The selectors must identify the same member and round.'),
          { code: 'member-selector-conflict' });
      }
      if (args.task > 0 && !mapping) receipt = { taskId };
    }
    const { taskKey, task, items, reports: liveReports } = inspectReports(record, receipt);
    const oldRound = receipt && receipt.taskId !== record.task?.taskId;
    let inspected = { ...record, task };
    if (archived || oldRound) {
      const archivedError = receipt?.baseline?.reportArchive?.member?.error ?? (!mapping ? record.error : undefined);
      const error = task?.error ?? task?.failure ?? (archived ? archivedError : undefined)
        ?? (!task && receipt?.failureReason ? { code: receipt.failureReason } : undefined);
      inspected = {
        name: record.name, agentId: record.agentId, ownerId: record.ownerId,
        target: record.target, lifetime: record.lifetime ?? 'once', task,
        state: task?.state ?? (error ? 'failed' : receipt?.receipt || archived ? 'completed' : 'unknown'),
        ...(error ? { error } : {}),
      };
    }
    const runningChildren = archived || oldRound ? 0 : activeChildCount(store, record.agentId);
    const summary = publicResult(inspected, { runningChildren });
    const reports = { ...summary.reports, total: items.length, items };
    if (!reportView) {
      return { ...summary, ...(archived ? { archived: true } : { inputs: taskInputs(store, inspected) }),
        ...(taskKey ? { taskKey } : {}), reports };
    }
    const reference = args.submission_ref ?? args.submissionId;
    const report = reference === undefined ? items.at(-1) : items.find(item => sameReportId(item.submission_ref, reference));
    if (!report) {
      if (reference === undefined && summary.error) return { ...summary, ...(archived ? { archived: true } : {}), reports };
      throw Object.assign(new Error('The report body is unavailable for this member and task.'), { code: 'report-body-unavailable' });
    }
    const id = bareReportId(report.submission_ref);
    const stored = taskKey && store.storedReportBody(record.ownerId, taskKey, id, { readOnly: true });
    const body = stored?.body ?? (stored?.error !== 'report-body-expired' ? liveReports.get(id)?.message : undefined);
    if (typeof body !== 'string') {
      throw Object.assign(new Error('The report body is unavailable for this member and task.'),
        { code: stored?.error ?? 'report-body-unavailable' });
    }
    const { final } = report;
    if (reference !== undefined || args.offset !== undefined || args.limit !== undefined) {
      return { taskKey, submissionId: id, ...reportBodyPage(body, { offset: args.offset ?? 0,
        limit: args.limit ?? REPORT_BODY_PAGE_CHARS }), created: stored?.created ?? liveReports.get(id)?.created,
        expires: stored?.expires };
    }
    const characters = [...body].length;
    return { name: record.name, state: summary.state, ...(archived ? { archived: true } : {}),
      ...(summary.error ? { error: summary.error } : {}), taskKey, submissionId: id,
      submission_ref: report.submission_ref, final, characters,
      ...(characters <= 25_000 ? { text: body } : { submissionRef: report.submission_ref,
        body: reportBodyReference({ taskKey, submissionId: id, body }) }) };
  }

  async function entryInspect(args, extra) {
    const { name, maxMessages = 20, view: inspectView } = args;
    if (!Number.isInteger(maxMessages) || maxMessages < 1 || maxMessages > 100) throw new Error('Inspect between 1 and 100 messages per tree node.');
    const current = extra?.contract === '2.6';
    if (current && inspectView !== 'messages') {
      const summary = (inspectView ?? 'summary') === 'summary';
      const exitRequestId = summary ? extra._meta?.['futureaide/inspectExitRequestId'] : undefined;
      if (exitRequestId !== undefined) {
        const owner = await queryContext(extra);
        const receipt = store.readExitReceipt(owner.ownerId, exitRequestId, owner.callerAgentId ?? null);
        return { exitReceipt: receipt ?? null };
      }
      const exitName = summary && !args.taskKey && (!name || !args.target || name === args.target)
        ? name ?? args.target : undefined;
      const listExitReceipts = (owner, address) =>
        store.listExitReceipts?.(owner.ownerId, address, owner.callerAgentId ?? null) ?? [];
      try {
        return await withName(extra, name, (record, owner, selected) => {
          const inspected = inspectReadable(record, selected, args);
          const exitReceipts = exitName && !selected.mapping ? listExitReceipts(owner, record.name) : [];
          return exitReceipts.length ? { ...inspected, exitReceipts } : inspected;
        }, { selectors: args, archive: true, readOnly: true });
      } catch (error) {
        if (error.code !== 'agent-not-found' || !exitName) throw error;
        const exitReceipts = listExitReceipts(await queryContext(extra), exitName);
        if (!exitReceipts.length) throw error;
        return { exitReceipts };
      }
    }
    return withName(extra, name, async (record, owner, selected) => {
      if (selected?.mapping && selected.mapping.taskId !== record.task?.taskId) {
        throw Object.assign(new Error('Use the summary or report view for an earlier task.'), { code: 'round-finished' });
      }
      if (inspectView === 'summary' || readOnlyTarget(record)) {
        const runningChildren = activeChildCount(store, record.agentId);
        return { ...publicResult(record, { runningChildren }), inputs: taskInputs(store, record) };
      }
      const composed = await observe(record);
      store.save(record);
      const view = store.observationWithHistory?.({ ...record, observation: composed }) ?? composed;
      const runningChildren = activeChildCount(store, record.agentId);
      // Newly created and historical idle leaf records need no execution
      // handshake just to read their own history.
      const inspectionView = ownedTree(record, view).nodes.length ? view : { ...view,
        tree: { ...view.tree, settled: false, nodes: [{ sessionId: record.sessionId, parentSessionId: null,
          status: view.status, activity: view.activity, ...(view.waitingInFlight ? { waitingInFlight: true } : {}),
          changes: view.changes, coverage: view.coverage }] } };
      const tree = publicTree(record, inspectionView, { runningChildren });
      const nodes = ownedTree(record, inspectionView).nodes;
      let rootHistory, rootError;
      // Every node — this record's own sessions and managed descendants on any
      // application — reads its history through the backend that owns it. The public
      // shape stays the existing tree.nodes[].messages/agentPath/depth; internal ids
      // and bindings never leave this loop.
      const backend = await backendFor(record);
      for (let index = 0; index < nodes.length; index++) {
        const { node } = nodes[index];
        if (node.archived) {
          const page = node.archivedHistory ?? { messages: [], hasMore: false };
          Object.assign(tree.nodes[index], { ...page, messages: page.messages.slice(-maxMessages),
            hasMore: page.hasMore || page.messages.length > maxMessages });
          continue;
        }
        const owner = node.backendKey && node.backendKey !== record.agentId ? view.managed?.get(node.backendKey) : undefined;
        const nodeBackend = backend;
        const targetSessionId = node.nativeSessionId ?? node.sessionId;
        if (node.synthetic && !owner?.view) { tree.nodes[index].status = tree.nodes[index].status ?? node.status; continue; }
        try {
          const dispatch = node.sessionId === record.sessionId ? record.task?.dispatches?.at(-1) : undefined;
          // Upgrade old failed records from this inspection's own page, and only
          // when it contains this task's original request. The backend reads its
          // own native history: no target format is parsed in this shared layer.
          const upgrade = dispatch?.state === 'failed' && !dispatch.failure;
          const request = { targetSessionId, running: node.status === 'running',
            maxMessages, ...(upgrade ? { requestId: dispatch.requestId, afterSeq: dispatch.afterSeq ?? -1 } : {}) };
          const page = owner ? await store.locked(owner.record.agentId, async () => {
            const child = store.get(owner.record.agentId);
            if (!child) throw Object.assign(new Error('This child finished; inspect the refreshed tree.'), { code: 'agent-removed' });
            return (await backendFor(child)).history(request);
          }, { waitMs: 0 }) : await nodeBackend.history(request);
          if (!Array.isArray(page?.messages)) throw Object.assign(new Error(`${nodeBackend.labels?.bridge ?? `The ${targetOf(record)} backend`} returned invalid session history.`), { code: 'invalid-response' });
          if (upgrade && page.failure) { dispatch.failure = page.failure; store.save(record); }
          const selected = { messages: page.messages, hasMore: page.hasMore === true,
            ...(page.note ? { note: page.note } : {}) };
          Object.assign(tree.nodes[index], selected);
          if (node.sessionId === record.sessionId) rootHistory = selected;
        } catch (error) {
          tree.nodes[index].error = safeError(error);
          if (node.sessionId === record.sessionId) rootError = safeError(error);
        }
      }
      const summary = publicResult(record, { runningChildren });
      const rootPage = current && rootHistory ? { hasMore: rootHistory.hasMore } : rootHistory;
      const { latest, ...reportTotals } = summary.reports;
      return { ...summary, ...(rootPage ?? {}), ...(rootError ? { error: rootError } : {}),
        inputs: taskInputs(store, record),
        reports: { ...reportTotals, ...(!current && latest ? { latest } : {}),
          items: (record.task?.reports ?? []).map(report => ({ message: report.message, final: report.final, delivery: report.delivery.state })) },
        tree,
        inspectionIncomplete: tree.nodes.some(node => node.error !== undefined),
        historyCount: store.historyCount(record.agentId),
        history: store.historyFor(record.agentId, { limit: 20 }).reverse().map((task, index) => ({ task: index + 1, message: compactText(task.message, 240),
          state: task.state, startedAt: task.startedAt, finishedAt: task.finishedAt })) };
    }, { extended: inspectView !== undefined, readOnly: inspectView === 'summary', ...(current ? { selectors: args } : {}) });
  }

  return {
    startWorkspaceBaseline, trackWorkspaceBaseline, keepChildSnapshot, workspaceDiff, entryList,
    entryChanges, entryInspect,
  };
}
