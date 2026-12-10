import { stageTaskFailureNotice } from './control-errors.mjs';
import { submissionNoticeId, isCancelledRound, submissionRef, syncRecordParent, assignRecordSnapshot,
  activeManagedRequestId, taskKeyWaitRound } from './roster-store.mjs';
import {
  awaitingNoticeReceipt, safeError, sameReportId, fromSubmission, terminalRound, failedOrCancelledRound, onceAwaitingCleanup,
  terminalNotice, MISSING_CODEX_TREE, now, receiptProcessIdentity, rootSummary, compactText,
  EXPIRE_UNSENT_AFTER_MS, UNCONFIRMED_AFTER_MS, uid, isPullOwner, CONFIRM_ABSENCE_AFTER_MS, targetOf,
  publicResult, treeSettled, bareReportId, releaseDueFinals, attributedChanges, treeCoverage, publicTree,
  isHeadlessCli, blocksParentFinal, pullReadyPushDue, effectiveTrustedCaller, textMessage, managedReader, readsMemberNotices,
} from './scoped-projections.mjs';
import { open, realpath } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import {
  readClaudeEvents, sendClaude, discoverClaude, claudeInboxBodyHash, currentRecord,
} from './claude-inbox.mjs';
import {
  createDesktopToastNotifier, claudeCallbackReminderMs, absentClaudeReportReminder,
} from './claude-report-reminder.mjs';
import { hostLabel } from './agent-backend.mjs';
import { finalReportReady, treeReleaseText, finalReportDeadline, TREE_RELEASE_MS } from './report-delivery.mjs';
import { presentedNativeQuestion } from './report-contract.mjs';
import { readCodexOwnerTurns, readCodexOwnerItems } from './codex-notify.mjs';
import { threadFromResult, callingThread, ownerIdForSource, ownerIdFor } from './calling-context.mjs';
import { noticeDue, retryDelayMs } from './scoped-monitor.mjs';
import { legacyAntigravityFinalReady, readsWaitReceipt, retainedWaitMember } from './scoped-wait.mjs';
import { submitFeedback, feedbackRecordError } from './feedback-client.mjs';
import { isParentCallbackTool } from './tool-contract.mjs';

/** Adopt evidence from old task bodies before any attempt with the canonical ID. */
function submissionNotice(item, projection) {
  const id = submissionNoticeId(item.id);
  // The task's own report projection is the authoritative mirror while it exists;
  // the submission row is the durable copy. Prefer the projection so a repair or a
  // test that changes the task delivery state is not masked by a stale mirror.
  const sources = [projection, item.delivery].filter(Boolean);
  const terminal = sources.find(notice => notice.state === 'delivered')
    ?? sources.find(notice => notice.state === 'blocked');
  const ambiguous = sources.filter(entry => awaitingNoticeReceipt(entry)
    && !(entry.state === 'unknown' && entry.error?.message === 'claude-request-id-invalid'
      && claudeNoticeRequestId(entry.id) !== entry.id));
  const saved = terminal ?? ambiguous[0] ?? sources.find(entry => !awaitingNoticeReceipt(entry));
  const notice = { state: 'pending', ...saved, id, createdAt: projection?.createdAt ?? item.created };
  if (!terminal && ambiguous.length) {
    const aliases = new Set(ambiguous.flatMap(entry => [entry.id, ...(entry.readbackIds ?? [])])
      .filter(value => typeof value === 'string' && value));
    aliases.delete(id);
    if (aliases.size) {
      const newAlias = [...aliases].some(alias => !(saved.readbackIds ?? []).includes(alias) && alias !== saved.id);
      notice.readbackIds = [...aliases];
      if (newAlias) delete notice.cursor;
      const oldest = ambiguous.map(entry => Date.parse(entry.attemptedAt ?? entry.createdAt ?? ''))
        .filter(Number.isFinite).reduce((a, b) => Math.min(a, b), Infinity);
      if (Number.isFinite(oldest)) notice.attemptedAt = new Date(oldest).toISOString();
    }
  }
  return notice;
}

/**
 * Native receipt for a Claude notice. Our request id survives as the queue,
 * attachment or user uuid, so the delivery record — not the transcript text — is
 * the evidence: the reader truncates text at 8k, which would drop the trailing
 * marker of a long report.
 * @param {Array<{requestId: string, stage: string, seq?: number}>} deliveries
 * @param {string} requestId
 */
function claudeNoticeReceipt(deliveries, requestId, expectedBodyHash) {
  if (!Array.isArray(deliveries) || typeof requestId !== 'string') return undefined;
  return deliveries.find(item => item?.requestId === requestId && ['accepted', 'inserted'].includes(item.stage)
    && (item.bodyHash === undefined || item.bodyHash === expectedBodyHash));
}

const CLAUDE_STALE_BINDING = ['claude-session-changed', 'claude-process-replaced', 'claude-inbox-key-mismatch',
  'claude-binding-mismatch', 'claude-transcript-unresolved', 'claude-binding-invalid', 'claude-transcript-replaced'];

/** A cached Claude transport binding the session has outgrown: refresh it once. */
const claudeBindingStale = error =>
  CLAUDE_STALE_BINDING.some(code => String(error?.message ?? error ?? '').includes(code));

const CLAUDE_PAGE_BYTES = 1 << 20;

const CLAUDE_MAX_PAGE_BYTES = 16 << 20;

const CLAUDE_PAGES_PER_POLL = 8;

// The native peer user insertion can carry a new UUID. Older cursors have
// already walked past those receipts, so they are discarded once.
const CLAUDE_RECEIPT_PARSER = 3;

/**
 * Complete-line byte cursor at the current end of a transcript: where a new notice
 * starts looking for its receipt. Only a small tail window is read, so a long parent
 * chat costs the same as an empty one.
 */
async function transcriptCursor(binding) {
  const handle = await open(binding.transcriptFile, 'r');
  try {
    const { size } = await handle.stat();
    const window = Math.min(size, 64 * 1024);
    if (!window) return 0;
    const buffer = Buffer.alloc(window);
    await handle.read(buffer, 0, window, size - window);
    const lastBreak = buffer.lastIndexOf(10);
    // A tail with no line break cannot be a cursor; start over rather than misalign.
    return lastBreak === -1 ? 0 : size - window + lastBreak + 1;
  } finally { await handle.close(); }
}

/** Current byte length: the fixed cutoff for one old notice's upgrade scan. */
async function transcriptSize(binding) {
  const handle = await open(binding.transcriptFile, 'r');
  try { return (await handle.stat()).size; } finally { await handle.close(); }
}

/**
 * Follow one notice's page window for its own request id, advancing the saved cursor
 * as it goes. Pages continue on the next poll instead of rescanning history, and a
 * line longer than a page retries at the reader's 16MiB ceiling.
 * @param {object} binding Native transport binding.
 * @param {{id: string, cursor?: number}} notice Persisted notice; its cursor advances.
 */
const claudeNoticeRequestId = id => /^[a-zA-Z0-9-]{1,100}$/.test(id)
  ? id : `notice-${createHash('sha256').update(id).digest('hex')}`;

/**
 * Failures older builds recorded as unknown although sendClaude stops before it opens
 * a socket: nothing reached the session, so these notices may be sent again.
 */
const claudeNeverWritten = notice => notice.error?.code === 'ENOENT'
  || (claudeNoticeRequestId(notice.id) !== notice.id && notice.error?.message === 'claude-request-id-invalid');

async function findClaudeReceipt(binding, notice, readEvents = readClaudeEvents, expectedBodyHash) {
  const requestIds = [notice.id, ...(notice.readbackIds ?? [])].map(claudeNoticeRequestId);
  let cursor;
  if (notice.receiptParser !== CLAUDE_RECEIPT_PARSER) {
    // An older reader could advance past a Desktop receipt it did not understand.
    // Discard that cursor exactly once. The transcript end at this first sight is
    // the scan's fixed cutoff: pages found there are evidence, while records
    // appended later belong to a new send and are never made to extend this wait.
    notice.receiptParser = CLAUDE_RECEIPT_PARSER;
    notice.cursor = 0;
    const through = await transcriptSize(binding).catch(() => undefined);
    notice.receiptScan = { parser: CLAUDE_RECEIPT_PARSER,
      ...(Number.isSafeInteger(through) ? { through } : {}), complete: false };
    cursor = 0;
  } else cursor = Number.isSafeInteger(notice.cursor) ? notice.cursor : 0;
  const through = Number.isSafeInteger(notice.receiptScan?.through) ? notice.receiptScan.through : undefined;
  // Once the one-time scan has seen the transcript as it stood at first sight,
  // drop the cutoff: later polls follow new records from the saved cursor.
  const scanComplete = () => { if (notice.receiptScan) { notice.receiptScan.complete = true; delete notice.receiptScan.through; } };
  for (let page = 0; page < CLAUDE_PAGES_PER_POLL; page++) {
    const remaining = through === undefined ? CLAUDE_PAGE_BYTES : through - cursor;
    if (remaining <= 0) { scanComplete(); return undefined; }
    const maxBytes = Math.min(CLAUDE_PAGE_BYTES, remaining);
    let read;
    const lineExceeds = error => String(error?.message ?? '').includes('line-exceeds-page');
    try { read = await readEvents(binding, { offset: cursor, maxBytes }); }
    catch (error) {
      if (!lineExceeds(error)) throw error;
      // No cutoff means an ordinary page: retry at the reader's full ceiling.
      // A fixed cutoff keeps its remaining bytes and should end on a line boundary.
      const retryBytes = through === undefined ? CLAUDE_MAX_PAGE_BYTES : Math.min(CLAUDE_MAX_PAGE_BYTES, remaining);
      // The fixed window ends inside a line that cannot fit in what remains.
      // This round saw every complete line; keep its cursor for a later ordinary
      // read instead of failing over a trailing partial record.
      if (through !== undefined && remaining <= maxBytes) { scanComplete(); return undefined; }
      try { read = await readEvents(binding, { offset: cursor, maxBytes: retryBytes }); }
      catch (retryError) {
        if (!lineExceeds(retryError)) throw retryError;
        if (through !== undefined && remaining <= retryBytes) { scanComplete(); return undefined; }
        throw retryError;
      }
    }
    const matched = requestIds.map(id => claudeNoticeReceipt(read.deliveries, id, expectedBodyHash)).find(Boolean);
    const next = Number.isSafeInteger(read.offset) ? read.offset : cursor;
    notice.cursor = next;
    if (matched) return matched;
    if (through !== undefined && next >= through) { scanComplete(); return undefined; }
    if (read.hasMore !== true || next <= cursor) { scanComplete(); return undefined; }
    cursor = next;
  }
  return undefined;
}

/**
 * Whether a turn that just ended owes its agent one reminder that no final report
 * arrived. Only a task created with the marker is reminded, so a task already waiting
 * when this rule shipped is never woken by it, and a reminder already sent is never
 * repeated.
 * @param {{terminal?: string, task?: object, view?: object, target?: string, supplements?: Array<object>}} input
 * @returns {boolean} True when exactly one reminder should be dispatched now.
 */
function finalReminderDue({ terminal, task, view, target, supplements } = {}) {
  if (terminal !== undefined) return false;
  if (task?.finalReminder !== 'armed') return false;
  const final = [...(task.reports ?? []), ...(view?.reports ?? [])].some(report => report.final === true);
  if (final) return false;
  // Desktop targets deliver input through their own durable queue; this reminder is
  // only wired for DSH, which reads a supplement on its next step.
  if (target !== 'dsh') return false;
  return !(supplements ?? []).some(item => item.task === task.taskId && !['accepted', 'blocked'].includes(item.status));
}

export {
  claudeNoticeReceipt, claudeBindingStale, CLAUDE_RECEIPT_PARSER, transcriptCursor, transcriptSize,
  claudeNoticeRequestId, findClaudeReceipt, finalReminderDue,
};

export function createScopedReports({
  notifyDesktop, config, claudeInbox, store, codexProbeRegistration, defaultCodexProbe, codexToolsStatus, codexReportReady,
  invalidateRelease, codexOwnerCall, nativeRequest, runtime, claudeBind, ensureWorker, observe,
  afterTerminal, cleanupProof, clearRecord, workspaceDiff, settlementInflight, baselineWrites,
  wakeWaiters, wakeParentReaders = wakeWaiters, announceWork,
}) {
  const notify = notifyDesktop ?? createDesktopToastNotifier();

  // One reminder is due once this notice has found its session gone for this long.
  const callbackReminderWait = claudeCallbackReminderMs(config.claudeCallbackReminderMs);

  const claudeSend = claudeInbox.send ?? sendClaude;

  const claudeDiscover = claudeInbox.discover ?? discoverClaude;

  const claudeReadEvents = claudeInbox.readEvents ?? readClaudeEvents;

  /**
   * Codex and Claude CLI explicit callbacks arrive through the shared submission queue. The
   * adapter surfaces them as its own questions/reports; the one state machine owns
   * delivery, so no second task or notice machine exists.
   */
  function readParentSubmissions(record, { includeSilent = false } = {}) {
    if (!record?.task) return { questions: [], reports: [] };
    const pending = store.submissions(record.agentId, record.task.taskId);
    const expired = store.expiredQuestionIds(record);
    // Both lists carry the task they belong to: the Codex backend filters by taskId, so
    // a question without it would be dropped before the shared layer ever saw it.
    return {
      questions: (isCancelledRound(record) ? [] : pending.filter(item => item.kind === 'ask' && item.ownerId === record.ownerId
        && !expired.has(submissionRef(item.id)))).map(item => ({ id: submissionRef(item.id),
        taskId: record.task.taskId, state: 'pending', message: item.message, createdAt: item.created })),
      reports: pending.filter(item => item.kind === 'report' && (includeSilent || !item.delivery?.silent)).map(item => ({ id: submissionRef(item.id),
        taskId: record.task.taskId, message: item.message, final: item.final, createdAt: item.created })),
    };
  }

  /**
   * The one read-only registration probe: a trusted entry in this project's effective
   * config that points at the same DEV tree and roster, plus that entry's real MCP
   * tools/list — exactly what codex-host.probeCodexReportRegistration answers. It never
   * starts a Codex session and never sends a model turn, so sessionVerified stays false
   * until a real dispatch proves otherwise.
   *
   * A caller may inject its own probe (tests, a host that owns the check); otherwise the
   * default is codex-host's own function, imported lazily so only the Codex path ever
   * loads it. Either way it is asked about this record's workspace and this config file.
   */
  async function probeCodexRegistration(record) {
    const probe = typeof codexProbeRegistration === 'function' ? codexProbeRegistration : await defaultCodexProbe();
    if (typeof probe !== 'function') {
      return { ready: false, registered: false, sessionVerified: false,
        reason: { code: 'codex-tools-not-registered', message: 'This build has no Codex registration probe.' } };
    }
    try {
      return (await probe({ workspace: record?.workspace ?? config.workspace,
        configPath: config.configFile })) ?? undefined;
    } catch (error) { return { ready: false, registered: false, sessionVerified: false, reason: safeError(error) }; }
  }

  /** Read-only Codex tool registration, for status: it never starts a session. */
  async function readCodexToolsStatus(record) {
    const probed = await probeCodexRegistration(record);
    if (probed) return probed;
    if (typeof codexToolsStatus !== 'function') return { registered: false };
    try { return (await codexToolsStatus(record)) ?? { registered: false }; }
    catch (error) { return { registered: false, reason: safeError(error) }; }
  }

  /**
   * Read-only status for the Codex backend's own probe, which fills reportProtocol
   * from it. `registered` means this project's effective MCP registration points at the
   * DEV entry over this same roster and that entry's tools/list carries ask_parent and
   * report_parent — verified by reading, never by starting a Codex session and never by
   * an HTTP answer. The first real dispatch proves the integration in a real session.
   */
  async function readCodexReportStatus(record) {
    const value = await readCodexToolsStatus(record);
    const registered = provenRegistration(value);
    return { ...value, ready: registered, registered, evidence: value?.evidence ?? 'registration',
      sessionVerified: value?.sessionVerified === true };
  }

  /** Both tool names, proven by whichever evidence the adapter has. */
  function provenRegistration(value) {
    return value?.registered === true && Array.isArray(value.tools)
      && ['FAC_ask', 'FAC_report'].every(tool => value.tools.includes(tool));
  }

  function codexToolsDiagnostics(value) {
    const registered = provenRegistration(value);
    return { ready: registered, present: true, registered, evidence: value?.evidence ?? 'registration',
      ...(registered ? {} : { reason: value?.reason ?? { code: 'codex-tools-not-registered',
        message: 'The Codex-side ask/report registration was not verified for this project.' } }) };
  }

  async function beginCodexReports(record) {
    // Preflight is read-only registration verification only: the project's effective MCP
    // entry must be the DEV entry over this roster and list both tools. It must not
    // create or reuse a Codex session — the first dispatch is the real integration test,
    // and a zero-model create stays zero-model. The host probe is the one source of that
    // evidence; codexReportReady stays as a fallback for a host that supplies it instead.
    const probed = await probeCodexRegistration(record);
    if (probed) {
      const registered = provenRegistration(probed);
      return { ...probed, ready: registered && probed.ready !== false, registered,
        evidence: probed.evidence ?? 'registration', sessionVerified: probed.sessionVerified === true,
        ...(registered ? {} : { reason: probed.reason ?? { code: 'codex-tools-not-registered',
          message: 'The Codex-side ask/report registration was not verified for this project.' } }) };
    }
    if (typeof codexReportReady !== 'function') {
      return { ready: false, registered: false,
        reason: { code: 'codex-tools-not-registered', message: 'This build does not register the Codex-side ask/report tools yet.' } };
    }
    const value = (await codexReportReady(record, { phase: 'preflight' })) ?? {};
    const registered = provenRegistration(value);
    if (value.ready !== true || !registered) {
      return { ...value, ready: false, registered,
        reason: value.reason ?? { code: 'codex-tools-not-registered',
          message: 'The Codex-side ask/report registration is not verified for this project.' } };
    }
    return { ...value, ready: true, registered, evidence: value.evidence ?? 'registration' };
  }

  /**
   * Fold pending explicit submissions into the task: a report becomes a task
   * report, an ask becomes a pending question. Task changes and consumption commit
   * together; the durable submission remains readable by the Codex backend.
   */
  function absorbSubmissions(record, pending) {
    if (!pending.length) return;
    for (const item of pending) {
      if (item.kind === 'report') {
        record.task.reports ??= [];
        // A DSH native report already has a persistent report UUID. It is absorbed
        // under that same identity, not duplicated as a second submission report.
        const existing = record.task.reports.find(report => sameReportId(report.id, submissionRef(item.id))
          || sameReportId(report.id, item.id) || report.sharedSubmission === item.id)
          ?? record.task.reports.find(report => !fromSubmission(report.id) && (report.message === item.message
            || (typeof report.message === 'string' && report.message.startsWith(item.message)))
            && report.final === item.final && report.createdAt === item.created);
        if (existing) {
          existing.sharedSubmission = item.id;
          if (existing.final !== item.final || (existing.message !== item.message
              && !(typeof existing.message === 'string' && existing.message.startsWith(item.message)))) {
            throw Object.assign(new Error('A persisted report identity changed.'), { code: 'report-identity-changed' });
          }
        } else {
          record.task.reports.push({ id: submissionRef(item.id), taskId: record.task.taskId,
            message: item.message, final: item.final, createdAt: item.created, delivery: submissionNotice(item),
            sharedSubmission: item.id });
        }
      } else if (!isCancelledRound(record) && !record.task.treeUnavailable) {
        record.observation ??= {};
        record.observation.questions ??= [];
        if (!record.observation.questions.some(question => question.id === submissionRef(item.id))) {
          record.observation.questions.push({ id: submissionRef(item.id), state: 'pending', message: item.message, createdAt: item.created });
        }
        // A round that already ended still delivers the question as a notice, but it never
        // reopens for it: reopening is what used to send an old body out again.
        if (!terminalRound(record)) record.state = 'awaiting_input';
      }
    }
    // The round owes work again. Clear its sleep marker and any release ticket in
    // the same save that transfers the raw rows to the task.
    delete record.sleep;
    invalidateRelease(record);
    store.saveAndConsumeSubmissions(record, pending.map(item => item.id));
  }

  function writeDeliveryTransaction(write) {
    store.db.exec('BEGIN IMMEDIATE');
    try {
      const result = write();
      store.db.exec('COMMIT');
      return result;
    } catch (error) {
      if (store.db.isTransaction) store.db.exec('ROLLBACK');
      throw error;
    }
  }

  function currentDeliveryRecord(record) {
    const fresh = store.get(record.agentId);
    if (!fresh || (fresh.closed && fresh.state !== 'cleanup_failed') || !store.stillCurrentTurn(record)) return;
    // Subsequent work in this poll still uses its own task object.
    syncRecordParent(record, fresh);
    return fresh;
  }

  function saveDeliveryMirror(record, fresh, notice) {
    if (notice.error?.code === 'codex-thread-not-found') fresh.error = record.error;
    if (notice.error?.code === 'native-callback-unavailable') fresh.callbackBlocked = true;
    if (!store.save(fresh)) throw pullChanged();
  }

  function persistNativeNotice(record, notice) {
    const write = () => {
      const fresh = currentDeliveryRecord(record);
      if (!fresh) throw pullChanged();
      const task = fresh.task;
      const report = record.task?.reports?.find(entry => entry.delivery === notice);
      if (report) {
        const mirror = task.reports?.find(entry => entry.id === report.id);
        if (mirror?.failure && terminalNotice(mirror.delivery) && !terminalNotice(notice)) return false;
        if (mirror) mirror.delivery = { ...notice };
        else (task.reports ??= []).push({ ...report, delivery: { ...notice } });
      } else if (record.task?.delivery === notice) task.delivery = { ...notice };
      else {
        const id = Object.keys(record.task?.questionNotices ?? {}).find(id => record.task.questionNotices[id] === notice);
        if (id) (task.questionNotices ??= {})[id] = { ...notice };
      }
      saveDeliveryMirror(record, fresh, notice);
    };
    if (store.db.isTransaction) write();
    else writeDeliveryTransaction(write);
  }

  function mergeDeliveryProofs(task, latest, submissionId) {
    // A native adapter can return after a CLI wait committed another notice.
    for (const [ref, notice] of Object.entries(latest.questionNotices ?? {})) {
      if (ref !== submissionRef(submissionId) && terminalNotice(notice)) (task.questionNotices ??= {})[ref] = notice;
    }
    for (const saved of latest.reports ?? []) {
      if (saved.failure || !terminalNotice(saved.delivery)
          || sameReportId(saved.id, submissionId) || saved.sharedSubmission === submissionId) continue;
      const reports = task.reports ??= [];
      const existing = reports.find(report => sameReportId(report.id, saved.id)
        || (saved.sharedSubmission && report.sharedSubmission === saved.sharedSubmission));
      if (!existing) reports.push(saved);
      else {
        existing.delivery = saved.delivery;
        if (saved.treeSettledConfirmed) existing.treeSettledConfirmed = true;
      }
    }
  }

  function dueFor(record, notice, createdAt = notice?.createdAt, taskId = record.task?.taskId) {
    if (notice?.state === 'pull_ready' && pullReadyPushDue(store, record, taskId, createdAt)) return 0;
    if (notice?.state === 'pending' && !notice.waitingForTree && managedReader(store, record, taskId)) return 0;
    return noticeDue(notice, createdAt);
  }

  // The submission owns delivery after absorption too. Current task bodies and
  // archives supply legacy evidence by submission ID, never a second sender.
  async function drainSubmissions(record, { currentOnly = false, readOnDemand = false, dueOnly = false } = {}) {
    if (record.closed || (currentOnly && !record.task)) return;
    const task = record.task;
    store.reconcileFinalDeliveries(record);
    // Some old report projections carry a submission ID but no inbox row.
    // Rehydrate them once so their old receipt can be adopted by this sender.
    for (const report of task?.reports ?? []) {
      if (!fromSubmission(report.id)) {
        // A terminal failure notice is an internal prompt, not a parent report.
        if (report.failure) continue;
        // Native DSH reports carry a persistent report UUID. Persist its body and,
        // while it still owes delivery, fold it into the same submission state so
        // the wait exit and the native notification share one identity.
        store.saveReportBody({ ownerId: record.ownerId, agentId: record.agentId, taskId: task.taskId,
          submissionId: report.id, body: report.message, created: report.createdAt ?? task.startedAt ?? '' });
        if (!terminalNotice(report.delivery) && !report.delivery?.attemptedAt
            && (report.delivery?.state ?? 'pending') === 'pending') {
          store.enqueueSubmission({ id: report.id, ownerId: record.ownerId, agentId: record.agentId,
            taskId: task.taskId, kind: 'report', message: report.message, final: report.final,
            created: report.createdAt ?? task.startedAt ?? '' });
          report.sharedSubmission = report.id;
        }
        continue;
      }
      const id = report.id.slice('submission:'.length);
      if (report.delivery?.id !== submissionNoticeId(id)) {
        store.enqueueSubmission({ id, ownerId: record.ownerId, agentId: record.agentId, taskId: task.taskId,
          kind: 'report', message: report.message, final: report.final, created: report.createdAt ?? task.startedAt ?? '' });
      }
    }
    const rows = store.submissionWork(record.agentId, currentOnly ? task.taskId : undefined);
    absorbSubmissions(record, rows.filter(item => item.state === 'pending' && item.taskId === task?.taskId));
    const history = new Map();
    for (const item of rows) {
      const current = item.taskId === task?.taskId;
      if (!current && !history.has(item.taskId)) {
        history.set(item.taskId, store.historyTask(record.agentId, item.taskId));
      }
      const round = current ? task : history.get(item.taskId);
      const ref = submissionRef(item.id);
      const matchingReport = entry => entry.id === ref || entry.id === item.id || entry.sharedSubmission === item.id;
      const report = item.kind === 'report' ? round?.reports?.find(matchingReport) : undefined;
      const notice = submissionNotice(item, report?.delivery ?? round?.questionNotices?.[ref]);
      // A final waiting on its tree must still adopt an early settlement or a
      // corrected release deadline. Terminal mirrors retain the normal repair path.
      if (dueOnly && !terminalNotice(notice) && !notice.waitingForTree && dueFor(record, notice, notice.createdAt, item.taskId) > Date.now()) continue;
      let message;
      if (report?.treeRelease) Object.assign(notice, { treeRelease: report.treeRelease, treeReleaseAt: report.treeRelease.deadlineAt, treeReleased: true });
      const mirrorNotice = target => {
        if (item.kind === 'ask') {
          (target.questionNotices ??= {})[ref] = { ...notice };
        } else {
          const reports = target.reports ??= [];
          let entry = reports.find(matchingReport);
          if (!entry) {
            entry = { id: ref, taskId: item.taskId, final: item.final, createdAt: item.created };
            reports.push(entry);
          }
          entry.message = message ?? item.message;
          entry.delivery = { ...notice };
        }
      };
      const persist = () => {
        const writeRow = () => store.saveSubmissionDelivery(item.id, notice, { expected: item.deliveryVersion });
        let saved;
        if (!current) saved = writeRow();
        else {
          let savedRecord;
          const outsideTransaction = !store.db.isTransaction;
          const writeCurrent = () => {
            const fresh = currentDeliveryRecord(record);
            if (!fresh) return false;
            if (item.kind === 'ask' && notice.error?.code === 'delivery-expired') {
              task.answers = fresh.task.answers;
              if (store.pendingQuestionAnswer(fresh, ref)) return true;
            }
            if (!writeRow()) return false;
            // The row write can also settle sibling notices, so read its updated mirror.
            const latest = store.get(record.agentId);
            mirrorNotice(latest.task);
            saveDeliveryMirror(record, latest, notice);
            savedRecord = latest;
            return true;
          };
          if (outsideTransaction) store.db.exec('PRAGMA busy_timeout=30000');
          try {
            saved = outsideTransaction ? writeDeliveryTransaction(writeCurrent) : writeCurrent();
          } finally {
            if (!saved) store.touched(record.agentId);
            if (outsideTransaction) store.db.exec('PRAGMA busy_timeout=5000');
          }
          if (savedRecord) {
            mergeDeliveryProofs(task, savedRecord.task, item.id);
            mirrorNotice(task);
          }
        }
        if (!saved) {
          // A wait can commit this notice while the native send is in flight.
          // Refresh the poll's copy before its error handler saves the record.
          const latest = current && store.get(record.agentId);
          if (latest?.ownerId === item.ownerId && latest.task?.taskId === item.taskId) {
            const durable = store.submissionsInOrder(item.agentId, item.taskId)
              .find(row => row.id === item.id && row.ownerId === item.ownerId);
            if (terminalNotice(durable?.delivery)) assignRecordSnapshot(record, latest);
          }
          throw Object.assign(new Error('The submission delivery changed in another worker.'), { code: 'submission-delivery-changed' });
        }
        item.deliveryVersion = JSON.stringify(notice);
      };
      if (terminalNotice(notice)) { persist(); continue; }
      const name = `${hostLabel(record)}「${record.name}」`;
      let text;
      message = item.kind === 'report'
        ? exactReportText(record, round, report ?? { id: item.id }, item.message) : item.message;
      const missingTree = round?.treeUnavailable === 'codex-thread-not-found' && !report?.treeSettledConfirmed;
      let ready = item.kind !== 'report' || !item.final || !current || finalReportReady(report) || missingTree;
      if (item.kind === 'ask') {
        const answered = round?.answers?.some(answer => answer.questionIds?.includes(ref));
        const active = current && !answered && !round.treeUnavailable && !terminalRound(store.get(record.agentId) ?? record)
          && !isCancelledRound(store.get(record.agentId) ?? record);
        if (active && presentedNativeQuestion(record)) ready = false;
        text = active ? questionPrompt(record, item.message) : `${name}旧轮次提问：\n${item.message}`;
      } else {
        const label = current ? (item.final ? '交付' : '汇报') : (item.final ? '旧轮次最终汇报' : '旧轮次汇报');
        text = `${name}${label}：\n${message}${item.final && missingTree ? '\n\n' + MISSING_CODEX_TREE : ''}`;
        if (report?.treeRelease) text += '\n\n' + treeReleaseText(report.treeRelease);
      }
      if ((notice.waitingForTree && ready) || (readOnDemand && awaitingNoticeReceipt(notice))) {
        delete notice.waitingForTree;
        delete notice.nextAttemptAt;
      }
      await deliver(record, notice, text, { persist, allowSend: ready, submission: true, taskId: item.taskId, question: item.kind === 'ask',
        treeDeadline: item.kind === 'report' ? finalReportDeadline(report ?? { createdAt: item.created }, task) : undefined,
        // Only a real report is reminded to the user; an ask is answered, not read later.
        ...(item.kind === 'report' ? { reportSummary: message } : {}) });
    }
  }

  const CODEX_PROFILE_MISSING = '当前 Codex 档案里看不到这个对话；报告正文已保留。请切回创建它的档案，或删除这个名称后重新派单；不会继续重试。';

  const terminalCodexOwnerError = error => error?.terminal === true || error?.code === 'codex-thread-not-found';

  function blockCodexNotice(record, notice, error) {
    notice.state = 'blocked';
    notice.error = { code: 'codex-thread-not-found', message: CODEX_PROFILE_MISSING };
    record.error = { code: 'codex-thread-not-found', message: CODEX_PROFILE_MISSING, detail: safeError(error) };
  }

  function blockUndelivered(notice, reason, message) {
    notice.state = 'blocked';
    notice.blockedAt = now();
    notice.error = { code: reason === 'expired' ? 'delivery-expired' : 'delivery-unconfirmed', message, reason };
  }

  const noticeAge = notice => Date.now() - Date.parse(notice.createdAt ?? '');

  const attemptAge = notice => Date.now() - Date.parse(notice.attemptedAt ?? notice.createdAt ?? '');

  /**
   * Record that this attempt found the Claude session that owns the name definitely
   * gone — the attempt wrote nothing — and, for a real report only, hand that report to
   * the operating system's notification area once the same notice has been absent for
   * the configured wait.
   *
   * The original notice owns both facts: `callbackMissingSince` dates the absence and
   * `reminder` is the one-shot claim, written through the same persist (and the same
   * compare-and-swap for a submission) that owns the notice, before anything is shown.
   * The report itself is untouched — still pending, still retried on its own schedule,
   * still read back — so a session that comes back is owed the delivery it always was.
   * Nothing here starts a timer: the notice's existing nextAttemptAt is the only clock.
   */
  async function noteClaudeAbsence(record, owner, notice, error, { persist, reportSummary }) {
    if (error?.code !== 'callback-target-missing') {
      // Another outcome says nothing about the session being away, so any wait in
      // progress was not consecutive and restarts at the next definite absence.
      if (notice.callbackMissingSince !== undefined) { delete notice.callbackMissingSince; persist(); }
      return;
    }
    if (!Number.isFinite(Date.parse(notice.callbackMissingSince ?? ''))) {
      notice.callbackMissingSince = now();
      persist();
    }
    // A question or an automatic failure prompt is not a report: it is never turned into
    // a user reminder, and no caller reaches here for one.
    if (reportSummary === undefined) return;
    const claim = notice.reminder;
    // Only a reminder the system refused before showing it may be tried again. A claim
    // that was submitted, or one whose call was still in flight, is never repeated, and
    // from then on the report keeps its own retry spacing untouched.
    if (claim && claim.state !== 'failed') return;
    // The retry backoff grows to five minutes on a name that has been failing for long,
    // which would hold the reminder minutes past its own time. Only the reminder's own
    // schedule is pulled forward to that time; the delivery keeps its backoff.
    const dueAt = Date.parse(notice.callbackMissingSince) + callbackReminderWait;
    if (Date.now() < dueAt) {
      if (!(notice.nextAttemptAt <= dueAt)) { notice.nextAttemptAt = dueAt; persist(); }
      return;
    }
    Object.assign(notice, { reminder: { id: `reminder-${notice.id}`, claimedAt: now(), state: 'claiming',
      attempts: (claim?.attempts ?? 0) + 1, missingSince: notice.callbackMissingSince } });
    // The claim is durable before anything is shown: a restarted monitor reads it back
    // and stays quiet instead of showing the same report twice.
    persist();
    let outcome;
    try {
      await notify(absentClaudeReportReminder({ name: record.name,
        sessionId: owner?.nativeSessionId ?? owner?.binding?.sessionId, summary: reportSummary }));
      outcome = { state: 'submitted', submittedAt: now() };
    } catch (failure) {
      outcome = failure?.beforeSubmit === true
        ? { state: 'failed', error: safeError(failure) }
        : { state: 'unknown', error: safeError(failure) };
    }
    notice.reminder = { ...notice.reminder, ...outcome };
    persist();
  }

  /**
   * A Codex receipt is one exact userMessage on the original thread. Tool output,
   * model prose, summaries and a successful RPC response are not receipts: they can
   * repeat our marker without proving the chat received it. The scan therefore
   * inspects only userMessage items and never stringifies a whole page.
   */
  function userMessageText(item) {
    if (!item || typeof item !== 'object') return undefined;
    if (item.type !== 'userMessage' && item.type !== 'user_message') return undefined;
    const content = item.content ?? item.message?.content;
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) return content.map(part =>
      typeof part === 'string' ? part : part?.type === 'text' && typeof part.text === 'string' ? part.text : '').join('');
    if (typeof item.text === 'string') return item.text;
    return undefined;
  }

  function exactCodexMessage(item, marker, expectedText, notice) {
    const content = userMessageText(item);
    if (content === undefined) return undefined;
    const id = item.id ?? item.clientId ?? item.clientUserMessageId
      ?? item.message?.id ?? item.message?.clientUserMessageId;
    if (notice?.clientUserMessageId && id === notice.clientUserMessageId) return { itemId: id, exact: 'id' };
    if (expectedText === undefined) return content.includes(marker) ? { itemId: id, exact: 'marker' } : undefined;
    const envelope = `${expectedText}\n\n${marker}`;
    // The written prompt is the only full-envelope authority. A marker quoted in a
    // user message (for example a reviewer pasting the error) is not a receipt.
    return content === envelope || content === `${envelope}\n`
      ? { itemId: id, exact: 'envelope' } : undefined;
  }

  function codexReadViews(value) {
    const views = [];
    const visit = current => {
      if (typeof current === 'string') {
        if (!/^[\s]*[\[{]/.test(current)) return;
        try { visit(JSON.parse(current)); } catch { /* ordinary text */ }
        return;
      }
      if (!current || typeof current !== 'object' || views.includes(current)) return;
      views.push(current);
      if (current.structuredContent && typeof current.structuredContent === 'object') visit(current.structuredContent);
      // app-tools wraps its thread page as content[0].text JSON. Only that direct
      // wrapper is unwrapped; a tool/model item's own text is never inspected.
      if (Array.isArray(current.content)) {
        for (const part of current.content) if (typeof part?.text === 'string') visit(part.text);
      }
    };
    visit(value);
    return views;
  }

  function findUserMessageMarker(value, marker, expectedText, notice, seen = new Set()) {
    if (!value || typeof value !== 'object' || seen.has(value)) return undefined;
    seen.add(value);
    if (Array.isArray(value)) {
      for (const entry of value) {
        const found = findUserMessageMarker(entry, marker, expectedText, notice, seen);
        if (found) return found;
      }
      return undefined;
    }
    const direct = exactCodexMessage(value.item ?? value, marker, expectedText, notice);
    if (direct) return { itemId: value.item?.id ?? direct.itemId,
      clientUserMessageId: notice?.clientUserMessageId, ...(value.turnId ?? value.turn?.id ? { turnId: value.turnId ?? value.turn?.id } : {}) };
    // Only containers that can hold thread items are walked. Content, text and tool
    // payloads are deliberately not searched.
    for (const key of ['data', 'items', 'turns', 'turn', 'item', 'message', 'thread',
      'structuredContent']) {
      if (!(key in value)) continue;
      const found = findUserMessageMarker(value[key], marker, expectedText, notice, seen);
      if (found) return found;
    }
    return undefined;
  }

  function findCodexPayload(value, marker, expectedText, notice) {
    for (const view of codexReadViews(value)) {
      const found = findUserMessageMarker(view, marker, expectedText, notice);
      if (found) return found;
    }
    return undefined;
  }

  function codexThreadId(value) {
    if (!value || typeof value !== 'object') return undefined;
    const id = value.thread?.id ?? value.threadId ?? value.thread?.threadId
      ?? value.structuredContent?.thread?.id ?? value.structuredContent?.threadId;
    if (typeof id === 'string' && id) return id;
    const text = Array.isArray(value.content)
      ? value.content.find(part => typeof part?.text === 'string')?.text : undefined;
    if (typeof text === 'string' && /^[\s]*[\[{]/.test(text)) {
      try { return codexThreadId(JSON.parse(text)); } catch { /* not a JSON envelope */ }
    }
    return undefined;
  }

  async function findCodexNotice(owner, notice, marker, expectedText) {
    const markers = [marker, ...(notice.readbackIds ?? []).map(id => `<!-- futureaide-control:${id} -->`)];
    const findAny = value => {
      for (const view of codexReadViews(value)) {
        const claimed = codexThreadId(view);
        if (claimed && claimed.toLowerCase() !== owner.threadId.toLowerCase()) return { wrongThread: true };
        for (const entry of markers) {
          const found = findUserMessageMarker(view, entry, expectedText, notice);
          if (found) return found;
        }
      }
      return undefined;
    };
    let summary;
    const reportReceipt = expectedText !== undefined;
    const monitor = receiptProcessIdentity();
    const fallbackAppTools = async () => {
      if (typeof codexOwnerCall !== 'function') return undefined;
      const history = await codexOwnerCall(owner.threadId, 'read_thread', {
        threadId: owner.threadId, turnLimit: 30, includeOutputs: true, maxOutputCharsPerItem: 100000,
      });
      const found = history?.isError ? undefined : findAny(history);
      if (found?.wrongThread) return { wrongThread: true };
      return found ? { delivered: true, complete: true, receipt: { via: 'app-tools', threadId: owner.threadId,
        threadPageCount: 1, itemPageCount: 0, hitPage: 0, ...monitor, ...found } } : undefined;
    };
    // A summary or an immediate send response is not enough to prove a page receipt.
    // Verify the exact original thread first when a native/app-tools metadata read exists.
    try {
      const metadata = await codexOwnerCall(owner.threadId, 'read_thread', {
        threadId: owner.threadId, turnLimit: 1, includeOutputs: false, maxOutputCharsPerItem: 100,
      });
      const claimed = codexThreadId(metadata);
      if (claimed && claimed.toLowerCase() !== owner.threadId.toLowerCase()) return { delivered: false, complete: false, wrongThread: true };
    } catch { /* an unavailable metadata read is not proof of absence */ }
    try {
      summary = await readCodexOwnerTurns(owner.threadId, { limit: 30, itemsView: 'summary' }, { nativeRequest });
    } catch (error) {
      // A desktop without the native debug port still has its own thread read.
      // It is scanned through the same userMessage-only matcher.
      if (typeof codexOwnerCall !== 'function') throw error;
      return await fallbackAppTools() ?? { delivered: false, complete: false };
    }
    const found = reportReceipt ? undefined : findAny(summary);
    if (found?.wrongThread) return { delivered: false, complete: false, wrongThread: true };
    if (found) return { delivered: true, complete: true, receipt: { via: 'native-summary', threadId: owner.threadId, ...monitor, ...found } };
    // A native thread summary can be empty on a desktop that only exposes the
    // app-tools read. Try that same-thread read before declaring a miss.
    if (!(Array.isArray(summary?.data) && summary.data.length) && typeof codexOwnerCall === 'function') {
      try {
        const fallback = await fallbackAppTools();
        if (fallback?.wrongThread) return { delivered: false, complete: false, wrongThread: true };
        if (fallback) return fallback;
      } catch { /* the native summary miss is still not proof of absence */ }
    }
    const attempted = Date.parse(notice.attemptedAt ?? notice.createdAt ?? '');
    const turns = Array.isArray(summary.data) ? summary.data : [];
    const started = turns.map(turn => Number(turn.startedAt) * 1000).filter(Number.isFinite);
    const oldest = started.length ? Math.min(...started) : undefined;
    const candidates = turns.filter(turn => {
      const start = Number(turn.startedAt) * 1000, end = Number(turn.completedAt) * 1000;
      return turn.status === 'inProgress'
        || (Number.isFinite(start) && start >= attempted - 5000)
        || (Number.isFinite(end) && end >= attempted - 5000);
    });
    const complete = (!summary.nextCursor || (Number.isFinite(attempted) && oldest !== undefined && attempted >= oldest))
      && candidates.length <= 5;
    let allItemsRead = true;
    let itemPagesRead = 0;
    for (const turn of candidates.slice(0, 5)) {
      if (typeof turn.id !== 'string') continue;
      let cursor;
      let pages = 0;
      while (true) {
        let page;
        try {
          page = await readCodexOwnerItems(owner.threadId, turn.id, { limit: 100,
            ...(cursor ? { cursor } : {}) }, { nativeRequest });
        } catch {
          // The native item page is unavailable on this desktop; the same-thread
          // app-tools read is the only permitted fallback.
          const fallback = await fallbackAppTools();
          if (fallback?.wrongThread) return { delivered: false, complete: false, wrongThread: true };
          if (fallback) return fallback;
          allItemsRead = false;
          break;
        }
        pages += 1;
        itemPagesRead += 1;
        const hit = findAny(page);
        if (hit?.wrongThread) return { delivered: false, complete: false, wrongThread: true };
        if (hit) return { delivered: true, complete: true, receipt: { via: 'native-item-page',
          threadId: owner.threadId, turnId: turn.id, threadPageCount: summary.pageCount ?? 1,
          turnPageCount: summary.pageCount ?? 1, itemPageCount: pages, hitPage: pages, ...monitor, ...hit } };
        cursor = typeof page.nextCursor === 'string' ? page.nextCursor : undefined;
        if (!cursor) break;
        if (pages >= 5) { allItemsRead = false; break; }
      }
    }
    // Older Desktop builds expose the persistent userMessage only in a native
    // summary (items/list is empty even though the exact envelope is present).
    // Only accept that already-read summary after every native item page was
    // attempted, and only with the same exact-envelope matcher used above.
    if (reportReceipt && allItemsRead && candidates.length <= 5 && !summary.truncated) {
      const summaryHit = findAny(summary);
      if (summaryHit?.wrongThread) return { delivered: false, complete: false, wrongThread: true };
      if (summaryHit) return { delivered: true, complete: true, receipt: { via: 'native-summary',
        source: 'native-summary', threadId: owner.threadId, threadPageCount: summary.pageCount ?? 1,
        turnPageCount: summary.pageCount ?? 1, itemPageCount: itemPagesRead, hitPage: 0, ...monitor, ...summaryHit } };
    }
    return { delivered: false, complete: complete && allItemsRead };
  }

  async function verifyOwner(owner) {
    const thread = threadFromResult(await codexOwnerCall(owner.threadId, 'read_thread', {
      threadId: owner.threadId, turnLimit: 1, includeOutputs: false, maxOutputCharsPerItem: 100,
    }));
    // Native RPC thread records do not carry app-tools' kind/hostId fields. The
    // stable ownership check is the exact chat id plus its local absolute cwd.
    if (thread?.id?.toLowerCase() !== owner.threadId
        || typeof thread.cwd !== 'string' || await realpath(thread.cwd) !== owner.workspace) {
      throw new Error('The original Codex chat project could not be re-verified.');
    }
  }

  async function notifyFailure(record, terminal, view, finalDispatch, { dueOnly = false } = {}) {
    const task = record.task;
    if (!task || terminal !== 'failed' || (task.cancelRequested && record.state !== 'cleanup_failed') || !store.stillCurrentTurn(record)) return;
    const cause = record.error ?? finalDispatch?.failure ?? finalDispatch?.error ?? rootSummary(view)?.reply;
    const failure = writeDeliveryTransaction(() => {
      const current = currentDeliveryRecord(record);
      if (!current?.task || (current.task.cancelRequested && current.state !== 'cleanup_failed')) return;
      // A wait can acknowledge the notice as soon as the terminal state is saved.
      // Keep that receipt when the monitor reaches the notification path.
      const reportCount = current.task.reports?.length ?? 0;
      const notice = stageTaskFailureNotice(current, cause, hostLabel(current));
      if (current.task.reports.length === reportCount || store.save(current)) return notice;
    });
    if (!failure) return;
    const reports = task.reports ??= [];
    const index = reports.findIndex(report => report.id === failure.id);
    if (index < 0) reports.push(failure);
    else reports[index] = failure;
    wakeWaiters();
    if (!dueOnly || dueFor(record, failure.delivery) <= Date.now()) {
      await deliver(record, failure.delivery, failure.message, { escalation: true });
    }
  }

  async function deliver(record, notice, text, {
    persist = () => persistNativeNotice(record, notice), allowSend = true, submission = false, reportSummary = undefined,
    treeDeadline = undefined, taskId = undefined, escalation = false, question = false,
  } = {}) {
    if (!store.stillCurrentTurn(record) || notice.state === 'delivered' || notice.state === 'blocked') return;
    // Only the report's own createdAt (or the notice's creation time) may date it.
    // An old row with no real timestamp is expired, never stamped with "now".
    if (!Number.isFinite(Date.parse(notice.createdAt ?? ''))) {
      blockUndelivered(notice, 'expired', 'This notice has no original creation time. Its body is kept and it was not sent.');
      persist();
      return;
    }
    // A monitor restart can release many old rows at once. Never flood the chat:
    // anything older than six hours is terminal, and anything still unconfirmed
    // after thirty minutes stops waiting so later notices and new tasks can move.
    if (noticeAge(notice) >= EXPIRE_UNSENT_AFTER_MS) {
      blockUndelivered(notice, 'expired', notice.attempts
        ? `This notice could not be delivered for 6 hours (${notice.attempts} attempts). Its body is kept.`
        : 'This notice was created more than 6 hours ago and was never sent. Its body is kept.');
      persist();
      return;
    }
    // Thirty minutes counts from the send. A final that waited longer than that for
    // its task tree was never sent at all; for a notice nobody has tried to deliver,
    // the six-hour expiry above is the only age limit.
    const owner = store.owner(record.ownerId);
    const claude = owner?.source === 'claude-desktop' || Boolean(owner?.nativeSessionId);
    // These legacy failures occurred before sendClaude opened a socket.
    if (claude && notice.state === 'unknown' && claudeNeverWritten(notice)) notice.state = 'pending';
    const sent = awaitingNoticeReceipt(notice);
    // Receipt tightening is a report rule. Questions and failure notices keep their
    // established accepted-write behavior; only a report must prove its exact envelope.
    const exactCodexReceipt = reportSummary !== undefined;
    // A notice written by the old reader may already be over thirty minutes old
    // when this build first sees it. Give that notice one versioned, paginated,
    // read-only scan of the transcript as it stood at this first sight. Evidence
    // found there is delivered; reaching that fixed cutoff without evidence falls
    // back to the existing timeout rule. Already blocked notices returned above.
    const claudeRescanPending = claude && awaitingNoticeReceipt(notice)
      && (notice.receiptParser !== CLAUDE_RECEIPT_PARSER
        || (notice.receiptScan?.parser === CLAUDE_RECEIPT_PARSER && notice.receiptScan.complete !== true));
    if (sent && attemptAge(notice) >= UNCONFIRMED_AFTER_MS && claudeRescanPending) {
      notice.id ??= uid('notice');
      let settled;
      try { settled = await findClaudeNoticeReceipt(owner, notice, text); }
      catch {
        // The binding may fail before findClaudeReceipt can record a scan. At the
        // deadline an unreadable channel is no evidence, so settle it on the
        // existing timeout rule instead of leaving an eternal unknown.
        notice.receiptScan = { parser: CLAUDE_RECEIPT_PARSER, complete: true };
      }
      if (settled) {
        Object.assign(notice, { state: 'delivered', deliveredAt: now(), recovered: true,
          receipt: settled, receiptOwnerId: owner.ownerId, error: undefined });
        persist();
        return;
      }
      if (notice.receiptScan?.complete !== true) {
        notice.state = 'unknown';
        persist();
        return;
      }
    }
    if (sent && attemptAge(notice) >= UNCONFIRMED_AFTER_MS) {
      blockUndelivered(notice, 'unconfirmed', 'Delivery could not be confirmed within 30 minutes. Its body is kept.');
      persist();
      return;
    }
    // Waiting on a final's tree cannot disable the expiry rule. The bounded release
    // moment comes from the report's own persisted creation time, so a restarted
    // monitor resumes the same deadline instead of starting a new countdown.
    if (!allowSend && !awaitingNoticeReceipt(notice)) {
      const created = Date.parse(notice.createdAt ?? '');
      const deadline = Number.isFinite(treeDeadline) ? treeDeadline
        : Number.isFinite(created) ? created + TREE_RELEASE_MS : undefined;
      if (!notice.waitingForTree) {
        notice.waitingForTree = true;
        if (deadline !== undefined) {
          notice.treeReleaseAt = new Date(deadline).toISOString();
          notice.nextAttemptAt = deadline;
        } else notice.nextAttemptAt = undefined;
        persist();
      } else {
        // A row written by the six-hour build moves to the bounded deadline exactly
        // once, from its original creation time. It is due at once in the roster
        // projection, so this migration never waits six hours to happen.
        let changed = false;
        if (deadline !== undefined && notice.treeReleaseAt !== new Date(deadline).toISOString()) {
          notice.treeReleaseAt = new Date(deadline).toISOString();
          notice.nextAttemptAt = deadline;
          changed = true;
        }
        if (Number.isFinite(deadline) && Date.now() >= deadline
            && notice.nextAttemptAt !== deadline) {
          // The caller is expected to release with a fresh observation before this
          // point. Reaching here means it could not, so leave the row due for the
          // next poll rather than hiding it behind an old backoff.
          notice.nextAttemptAt = deadline;
          changed = true;
        }
        if (changed) persist();
      }
      return;
    }
    notice.id ??= uid('notice');
    if (isPullOwner(owner) && !sent) {
      if (notice.state !== 'delivered') {
        notice.state = 'pull_ready';
        notice.readyAt ??= now();
        delete notice.error;
        delete notice.blockedAt;
        delete notice.waitingForTree;
        delete notice.nextAttemptAt;
        persist();
      }
      return;
    }
    // A notice goes to its direct parent only. A member a headless helper created is
    // read by that helper's own wait, and a session that is listening for its own member
    // takes that member's next notice through its wait; neither is also pushed into the
    // session. A notice that was already written keeps its own read-back path.
    const hasReader = current => {
      if (sent) return false;
      const round = taskId ?? record.task?.taskId;
      return Boolean(round && current?.ownerId === record.ownerId && current.task?.taskId === round
        && !(question && failedOrCancelledRound(current))
        && (managedReader(store, current, round) || (submission || escalation) && store.waitHeld(record.agentId, round, notice.createdAt)));
    };
    const leaveForReader = current => {
      if (!hasReader(current)) return false;
      const before = JSON.stringify(notice);
      notice.state = 'pull_ready';
      notice.readyAt ??= now();
      delete notice.error;
      delete notice.blockedAt;
      delete notice.waitingForTree;
      delete notice.nextAttemptAt;
      delete notice.callbackMissingSince;
      if (notice.reminder?.state === 'failed') delete notice.reminder;
      if (JSON.stringify(notice) === before) return true;
      persist();
      return true;
    };
    const commitRoute = decide => {
      try {
        return writeDeliveryTransaction(() => {
          const fresh = currentDeliveryRecord(record);
          return fresh && decide(fresh);
        });
      }
      catch (error) {
        if (error?.code !== 'submission-delivery-changed') throw error;
        // A wait won the delivery fence. The transaction has rolled back.
        return undefined;
      }
    };
    if (hasReader(store.get(record.agentId)) && commitRoute(leaveForReader) !== false) return;
    // The reader stopped listening before it took the notice, so the session that owns
    // the member receives it the ordinary way.
    if (notice.state === 'pull_ready') notice.state = 'pending';
    const marker = `<!-- futureaide-control:${notice.id} -->`;
    if (awaitingNoticeReceipt(notice)) {
      // One read-back per poll. The same notice can be visited by several delivery
      // passes in one poll; a fresh generation is what allows the next poll to look
      // again, without starting a second scan budget in the same pass.
      if (notice.readbackGeneration === runtime.pollGeneration) return;
      notice.readbackGeneration = runtime.pollGeneration;
      try {
        if (claude) {
          // The native receipt is the request id itself: our envelope uuid survives
          // as the queue/attachment/user uuid. Transcript text is truncated at 8k,
          // so a long report's trailing marker is never reliable — deliveries are.
          // The scan starts at this notice's own cursor, so a long parent chat is
          // never rescanned and a page boundary simply continues on the next poll.
          const settled = await findClaudeNoticeReceipt(owner, notice, text);
          Object.assign(notice, settled
            ? { state: 'delivered', deliveredAt: now(), recovered: true, receipt: settled, receiptOwnerId: owner.ownerId, error: undefined }
            : { state: 'unknown' });
        } else if (typeof nativeRequest === 'function') {
          const found = await findCodexNotice(owner, notice, marker, exactCodexReceipt ? text : undefined);
          if (found.delivered) {
            Object.assign(notice, { state: 'delivered', deliveredAt: now(), recovered: true, receipt: found.receipt, error: undefined });
          } else if (!submission && found.complete && Date.now() - (Date.parse(notice.attemptedAt ?? notice.createdAt ?? '') || Date.now()) >= CONFIRM_ABSENCE_AFTER_MS && !notice.resendAttempted) {
            // The whole relevant turn window was read and the marker is absent.
            // Re-send exactly once; this is no longer a blind write.
            Object.assign(notice, { state: 'pending', resendAttempted: true, nextAttemptAt: undefined, error: undefined });
          } else notice.state = 'unknown';
        } else {
          // No debug port: the ordinary app-tools read remains the fallback, and it
          // must still name an exact userMessage rather than any echoed text.
          const history = await codexOwnerCall(owner.threadId, 'read_thread', {
            threadId: owner.threadId, turnLimit: 30, includeOutputs: true, maxOutputCharsPerItem: 100000,
          });
          const found = history?.isError ? undefined
            : findCodexPayload(history, marker, exactCodexReceipt ? text : undefined, notice);
          if (found) {
            Object.assign(notice, { state: 'delivered', deliveredAt: now(), recovered: true,
              receipt: { via: 'app-tools', threadId: owner.threadId, threadPageCount: 1, itemPageCount: 0, hitPage: 0,
                ...receiptProcessIdentity(), ...found }, error: undefined });
          } else notice.state = 'unknown';
        }
      } catch (error) {
        if (terminalCodexOwnerError(error)) blockCodexNotice(record, notice, error);
        else notice.state = 'unknown';
      }
      persist();
      return;
    }
    if (notice.nextAttemptAt && notice.nextAttemptAt > Date.now()) return;
    notice.attempts = (notice.attempts ?? 0) + 1;
    notice.nextAttemptAt = Date.now() + retryDelayMs(notice.attempts);
    // A newly confirmed channel rejection must not rewrite an older ambiguous
    // delivery: the read-back branch above remains its only recovery path.
    if (record.callbackBlocked) { notice.state = 'blocked'; persist(); return; }
    try { await (claude ? claudeNoticeBinding(owner) : verifyOwner(owner)); }
    catch (error) {
      if (!claude && terminalCodexOwnerError(error)) {
        blockCodexNotice(record, notice, error);
        persist();
        return;
      }
      Object.assign(notice, { state: 'pending', error: safeError(error) });
      // Only a real report to a Claude owner has anything to tell the user about; a
      // question, an automatic failure prompt and every Codex row keep their own fields.
      if (claude && reportSummary !== undefined) {
        await noteClaudeAbsence(record, owner, notice, error, { persist, reportSummary });
      }
      persist();
      return;
    }
    // The lookup above proves nothing by itself: a saved binding is only re-validated
    // when the write happens, so an absence can only be ended below, by a write the
    // session accepted. A previous attempt may also have reached the desktop, so a second
    // copy is never sent blindly.
    const reserved = commitRoute(fresh => {
      if (leaveForReader(fresh)) return false;
      Object.assign(notice, { state: 'sending', attemptedAt: now() });
      return persist() !== false;
    });
    if (!reserved) return;
    try {
      if (claude) {
        // The Claude inbox answers 'written' when the channel accepted the text,
        // which is not that the session read it: stay unknown until the read-back
        // branch finds our request id in the native deliveries. A definite channel
        // failure stays 'pending'. The cached binding is reused; only a binding the
        // session outgrew is refreshed, and the parent session is never replaced.
        const binding = await claudeNoticeBinding(owner);
        // Remember where the transcript ends before writing: the receipt can only
        // appear after this point, so later polls start here instead of rescanning.
        // The parser version is recorded with that pre-send cursor, so a notice
        // written by this build is never mistaken for one that needs a backscan.
        notice.receiptParser = CLAUDE_RECEIPT_PARSER;
        notice.cursor = await transcriptCursor(binding).catch(() => undefined);
        const send = target => claudeSend(target, `${text}\n\n${marker}`, { requestId: claudeNoticeRequestId(notice.id) });
        const resend = async () => {
          const fresh = await refreshClaudeBinding(owner);
          notice.receiptParser = CLAUDE_RECEIPT_PARSER;
          notice.cursor = await transcriptCursor(fresh).catch(() => undefined);
          return send(fresh);
        };
        let sent;
        try { sent = await send(binding); }
        catch (error) {
          // A binding is refreshed only when the write provably failed before it
          // happened; a written/uncertain channel is never retried here.
          if (!claudeBindingStale(error)) throw error;
          sent = await resend();
        }
        // The pipe never opened, so nothing was written. A session that crashed leaves
        // its old record behind, and only a fresh lookup finds where it came back.
        if (sent?.status === 'failed') sent = await resend();
        if (sent?.status === 'failed') Object.assign(notice, { state: 'pending', error: { message: 'The Claude inbox rejected this notice before acceptance.' } });
        else {
          // An accepted write is the only proof the session is there again, so the
          // absence ends here and any later one starts its own wait.
          Object.assign(notice, { state: 'unknown', error: undefined, readbackGeneration: runtime.pollGeneration });
          delete notice.callbackMissingSince;
        }
      } else {
        const result = await codexOwnerCall(owner.threadId, 'send_message_to_thread', { threadId: owner.threadId, prompt: `${text}\n\n${marker}` });
        // A native/client identity is the strongest receipt. Keep it on the notice
        // before any readback so a truncated page can still be matched safely.
        if (typeof result?.clientUserMessageId === 'string') notice.clientUserMessageId = result.clientUserMessageId;
        if (result?.notSent === true || result?.reschedule === true) {
          Object.assign(notice, { state: 'pending', error: undefined, rescheduleReason: result.reason ?? 'not-sent' });
          delete notice.clientUserMessageId;
          delete notice.nextAttemptAt;
          persist();
          return;
        }
        const unavailable = result?.isError && JSON.stringify(result).includes('direct app-server input is not allowed for multi-agent v2 sub-agents');
        if (unavailable) record.callbackBlocked = true;
        if (unavailable) Object.assign(notice, { state: 'blocked', error: { code: 'native-callback-unavailable' } });
        else if (result?.isError) Object.assign(notice, { state: 'pending', error: { message: 'The desktop rejected this notice before acceptance.' } });
        else {
          // A successful RPC is not a receipt. A report must be read back from the
          // persisted original-thread turn/item pages; an immediate send response or
          // a summary that happens to contain the marker is not that page receipt.
          let receipt;
          if (exactCodexReceipt && typeof nativeRequest === 'function' && result?.via === 'native-rpc') {
            const found = await findCodexNotice(owner, notice, marker, text);
            if (found?.wrongThread) {
              Object.assign(notice, { state: 'unknown', error: undefined, readbackGeneration: runtime.pollGeneration });
            } else if (found?.delivered) {
              receipt = found.receipt;
            } else {
              receipt = undefined;
            }
          } else {
            receipt = findCodexPayload(result, marker, exactCodexReceipt ? text : undefined, notice);
            if (!receipt) {
              try {
                const history = await codexOwnerCall(owner.threadId, 'read_thread', {
                  threadId: owner.threadId, turnLimit: 30, includeOutputs: true, maxOutputCharsPerItem: 100000,
                });
                receipt = history?.isError ? undefined
                  : findUserMessageMarker(history, marker, exactCodexReceipt ? text : undefined, notice);
              } catch { /* an unreadable thread is not proof of absence */ }
            }
          }
          if (receipt) Object.assign(notice, { state: 'delivered', deliveredAt: now(), receipt,
            receiptOwnerId: owner.ownerId, error: undefined });
          else Object.assign(notice, { state: 'unknown', error: undefined, readbackGeneration: runtime.pollGeneration });
        }
      }
    } catch (error) {
      // sendClaude throws only before its write, and a session that cannot be found was
      // never written to, so a Claude notice that lands here can be sent again. A
      // Codex owner that disappeared with the profile is a terminal notice instead.
      if (!claude && terminalCodexOwnerError(error)) blockCodexNotice(record, notice, error);
      else if (!claude && (error?.notSent === true || error?.reschedule === true)) {
        Object.assign(notice, { state: 'pending', error: undefined,
          rescheduleReason: error.reason ?? error.code ?? 'not-sent' });
        delete notice.clientUserMessageId;
        delete notice.nextAttemptAt;
      } else {
        Object.assign(notice, { state: claude ? 'pending' : 'unknown', error: safeError(error),
          ...(!claude ? { readbackGeneration: runtime.pollGeneration } : {}) });
        // A binding refreshed mid-send that finds no session is the same definite
        // absence the verify above reports, and nothing reached the session.
        if (claude && reportSummary !== undefined) {
          await noteClaudeAbsence(record, owner, notice, error, { persist, reportSummary });
        }
      }
    }
    persist();
  }

  /**
   * Transport binding for the Claude session that owns this name. A saved binding
   * is re-validated natively by sendClaude/readClaudeEvents on every use, so the
   * normal path runs no discovery and no rebind, and a cold process resumes straight
   * from the roster.
   */
  async function claudeNoticeBinding(owner) {
    const cached = owner?.binding;
    if (cached?.socketPath && cached?.recordFile && cached?.transcriptFile) return cached;
    return refreshClaudeBinding(owner);
  }

  async function probeClaudeBinding(owner) {
    if (!owner?.nativeSessionId) throw Object.assign(new Error('This owner has no native Claude session to answer.'),
      { code: 'callback-target-missing' });
    const wanted = String(owner.nativeSessionId).toLowerCase();
    const { sessions } = await claudeDiscover();
    const candidates = (sessions ?? []).filter(item => String(item.sessionId).toLowerCase() === wanted);
    if (!candidates.length) throw Object.assign(new Error('The Claude session that owns this name is not running.'),
      { code: 'callback-target-missing' });
    // A crashed process leaves its record behind and Windows reuses its pid, so the
    // same session can be listed twice. Only the record whose process really is the
    // session binds; trying just the first one listed could miss the live session on
    // every attempt.
    let failure;
    for (const session of candidates) {
      // Same native session, same parent context: only the transport binding is
      // refreshed, never the conversation it belongs to.
      let binding;
      try { binding = await claudeBind({ pid: session.pid, sessionId: session.sessionId, workspace: owner.workspace }); }
      catch (error) { failure = error; continue; }
      return binding;
    }
    throw failure;
  }

  async function refreshClaudeBinding(owner) {
    const binding = await probeClaudeBinding(owner);
    store.saveOwner({ ...(store.owner(owner.ownerId) ?? owner), hostSessionId: owner.nativeSessionId, binding });
    store.rebindOwner(owner.ownerId, binding);
    return binding;
  }

  /**
   * Read one Claude notice's native receipt, refreshing a binding the session has
   * outgrown once. Used both by the normal read-back and the bounded upgrade scan.
   */
  async function findClaudeNoticeReceipt(owner, notice, text) {
    const expectedBodyHash = claudeInboxBodyHash(`${text}\n\n<!-- futureaide-control:${notice.id} -->`);
    let binding;
    try {
      binding = await claudeNoticeBinding(owner);
      return await findClaudeReceipt(binding, notice, claudeReadEvents, expectedBodyHash);
    } catch (error) {
      if (!claudeBindingStale(error)) throw error;
      binding = await refreshClaudeBinding(owner);
      return findClaudeReceipt(binding, notice, claudeReadEvents, expectedBodyHash);
    }
  }

  /**
   * What status may claim about the way back to this caller. A Claude session keeps
   * its id across a restart but not its process or pipe, so a saved binding proves
   * nothing until it matches the live record. Probe replacements without saving them.
   */
  async function returnChannel(owner) {
    if (isPullOwner(owner)) return { returnChannel: 'chat-verified' };
    if (!owner.nativeSessionId) return { returnChannel: 'chat-verified' };
    try {
      if (owner.binding?.socketPath && owner.binding?.recordFile && owner.binding?.transcriptFile) {
        try { currentRecord(owner.binding); }
        catch (error) { if (!claudeBindingStale(error)) throw error; await probeClaudeBinding(owner); }
      } else {
        await probeClaudeBinding(owner);
      }
      return { returnChannel: 'chat-verified' };
    } catch (error) { return { returnChannel: 'unavailable', returnChannelError: safeError(error) }; }
  }

  const exactReportText = (record, task, report, fallback) => {
    const raw = typeof report?.id === 'string' ? report.id : undefined;
    const id = raw?.startsWith('submission:') ? raw.slice('submission:'.length) : raw;
    const key = task?.requestId ? store.taskKeyForRequest(record.ownerId, task.requestId) : undefined;
    if (!key || !id) return fallback ?? report?.message;
    const stored = store.storedReportBody(record.ownerId, key, id);
    return stored && !stored.error && typeof stored.body === 'string' ? stored.body : fallback ?? report?.message;
  };

  // Only persisted report_parent calls may wake the parent chat.
  async function deliverReports(record, { readOnDemand = false, dueOnly = false } = {}) {
    await drainSubmissions(record, { currentOnly: true, readOnDemand, dueOnly });
    let finalTerminal = true;
    let changed = false;
    for (const report of record.task?.reports ?? []) {
      if (dueOnly && record.state === 'cleanup_failed' && !report.failure) continue;
      if (fromSubmission(report.id) || (dueOnly && (!report.final || finalReportReady(report) || report.failure)
          && dueFor(record, report.delivery, report.createdAt ?? report.delivery?.createdAt ?? record.task.startedAt) > Date.now())) {
        if (report.final && !terminalNotice(report.delivery)) finalTerminal = false;
        continue;
      }
      if (report.sharedSubmission) {
        const exists = store.submissions(record.agentId, record.task?.taskId)
          .some(item => item.id === report.sharedSubmission);
        if (exists) {
          if (report.final && !terminalNotice(report.delivery)) finalTerminal = false;
          continue;
        }
        // A legacy report whose shared row was removed has no other sender; drop
        // the stale alias and let its native notice settle (or expire) normally.
        delete report.sharedSubmission;
      }
      // Prefer the report's own time. An old fixture/report without one may use the
      // task's start time (still a real time); a truly timeless old notice expires.
      const reportCreated = report.createdAt ?? record.task?.startedAt;
      if (reportCreated) report.delivery.createdAt = reportCreated;
      if (report.failure) {
        await deliver(record, report.delivery, report.message, { escalation: true });
        continue;
      }
      if (report.final && !finalReportReady(report)) {
        // A native report has no submission row to carry the wait. Its own notice
        // gets the same bounded release moment, so the monitor wakes at the
        // deadline instead of polling a settling tree every few hundred milliseconds.
        const notice = report.delivery;
        const deadline = finalReportDeadline(report, record.task);
        if (!notice.waitingForTree) { notice.waitingForTree = true; changed = true; }
        if (deadline !== undefined && notice.treeReleaseAt !== new Date(deadline).toISOString()) {
          notice.treeReleaseAt = new Date(deadline).toISOString();
          notice.nextAttemptAt = deadline;
          changed = true;
        }
        finalTerminal = false;
        continue;
      }
      const message = exactReportText(record, record.task, report, report.message);
      if (report.message !== message) report.message = message;
      await deliver(record, report.delivery, `${hostLabel(record)}「${record.name}」${report.final ? '交付' : '汇报'}：\n${message}${report.treeRelease ? '\n\n' + treeReleaseText(report.treeRelease) : ''}`,
        { reportSummary: message });
      // An older non-final notice must never hold back the final report that
      // follows it. The final report itself still has to reach a terminal state.
      if (report.final && !terminalNotice(report.delivery)) finalTerminal = false;
    }
    if (changed) store.save(record);
    return finalTerminal;
  }

  const questionPrompt = (record, message) =>
    `${hostLabel(record)} 子代理「${record.name}」等待回答：\n${message}\n\n请调 FAC_answer({ name: ${JSON.stringify(record.name)}, message }) 回复；无需文件、命令或内部编号。`;

  async function deliverQuestions(record, questions) {
    for (const question of questions) {
      if (fromSubmission(question.id)) continue;
      if (targetOf(record) === 'codex-desktop' && typeof question.id === 'string' && question.id.startsWith('native-')
          && !presentedNativeQuestion(record)
          && readParentSubmissions(record).questions.some(pending =>
            !record.task.answers?.some(answer => answer.questionIds?.includes(pending.id)))) continue;
      record.task.questionNotices ??= {};
      const notice = record.task.questionNotices[question.id] ??= { state: 'pending', createdAt: question.createdAt ?? now() };
      await deliver(record, notice, questionPrompt(record, question.message));
    }
  }

  /**
   * The caller can only order the next task after reading the final report, so that
   * notice's native receipt is already in the transcript. Re-read it here instead of
   * waiting for the next 30-second delivery batch. Only a notice whose write outcome
   * is still ambiguous is re-read this way; delivered and blocked ones are untouched,
   * so no report is ever written twice.
   */
  async function settleDelivery(record) {
    store.reconcileFinalDeliveries(record);
    // A shared submission row is the durable owner of a delivery attempt. Bring its
    // current attempt clock into the task mirror before deciding whether the thirty-
    // minute gate or a fresh read-back applies. A terminal projection is never
    // rewritten by an older row.
    for (const item of store.submissionWork(record.agentId, record.task?.taskId)) {
      if (!item.delivery) continue;
      const report = (record.task?.reports ?? []).find(entry => sameReportId(entry.id, item.id)
        || entry.sharedSubmission === item.id);
      if (report?.delivery && !['delivered', 'blocked'].includes(report.delivery.state)) {
        for (const field of ['state', 'attemptedAt', 'nextAttemptAt', 'error', 'readbackIds',
          'attempts', 'readbackGeneration']) {
          if (field in item.delivery) report.delivery[field] = item.delivery[field];
        }
      }
    }
    for (const report of record.task?.reports ?? []) {
      const notice = report.delivery;
      if (!fromSubmission(report.id) && awaitingNoticeReceipt(notice)) notice.nextAttemptAt = undefined;
    }
    store.save(record);
    await deliverReports(record, { readOnDemand: true });
    return finishReadyDelivery(record);
  }

  function finishReadyDelivery(record) {
    const task = record.task;
    const final = (task?.reports ?? []).find(report => report.final);
    // The same finish gate a poll uses, so a settled report closes its task once.
    if (final && finalReportReady(final) && task.result
        && task.reports.filter(report => report.final).every(report => terminalNotice(report.delivery))) return finishDeliveredReport(record);
  }

  function abandonPreviousDelivery(record, closingError) {
    return writeDeliveryTransaction(() => {
      const fresh = currentDeliveryRecord(record);
      if (!fresh) throw pullChanged();
      const { ownerId, agentId, task } = fresh;
      store.reconcileFinalDeliveries(fresh);
      const rows = store.submissionsInOrder(agentId, task.taskId).filter(row => row.ownerId === ownerId);
      const pending = rows.filter(row => row.state === 'pending' || !terminalNotice(row.delivery));
      const reports = task.reports ?? [];
      const questions = task.questionNotices ?? {};
      // Callback writers can commit after intake inspected the member. A once final
      // still belongs to its reader and cleanup, even when only the inbox has seen it.
      if (onceAwaitingCleanup(fresh) || (fresh.lifetime === 'once'
          && pending.some(row => row.kind === 'report' && row.final && !terminalNotice(row.delivery)))) throw closingError();
      if (!pending.length && reports.every(report => terminalNotice(report.delivery))
          && Object.values(questions).every(terminalNotice)) return;
      const block = notice => {
        const blocked = { ...notice };
        blockUndelivered(blocked, 'unconfirmed',
          'A new task was assigned before this report’s delivery was confirmed. Its body is kept.');
        return blocked;
      };
      for (const row of rows) {
        if (row.kind === 'report') store.saveReportBody({ ownerId, agentId, taskId: task.taskId,
          submissionId: row.id, body: row.message, created: row.created });
      }
      for (const report of reports) {
        if (report.failure) continue;
        store.saveReportBody({ ownerId, agentId, taskId: task.taskId,
          submissionId: report.sharedSubmission ?? bareReportId(report.id), body: report.message, created: report.createdAt });
      }
      const blocked = new Map();
      for (const row of pending) {
        const notice = terminalNotice(row.delivery) ? row.delivery : block(submissionNotice(row));
        if (!store.saveSubmissionDelivery(row.id, notice, { expected: row.deliveryVersion })) throw pullChanged();
        blocked.set(row.id, notice);
        if (row.kind === 'ask') (task.questionNotices ??= {})[submissionRef(row.id)] = notice;
      }
      for (const report of reports) {
        if (!terminalNotice(report.delivery)) report.delivery = blocked.get(report.sharedSubmission ?? bareReportId(report.id))
          ?? block(report.delivery);
      }
      for (const [id, notice] of Object.entries(questions)) {
        if (!terminalNotice(notice)) questions[id] = block(notice);
      }
      if (!store.save(fresh)) throw pullChanged();
      return fresh;
    });
  }

  async function requireSettledSubmissions(record) {
    const taskId = record.task?.taskId;
    store.reconcileFinalDeliveries(record);
    // The shared submission gate is the original one: an unconfirmed write keeps
    // its unknown occupation until its own thirty-minute limit or a terminal state.
    // The tree-release path is separate and must not turn that into a generic debt
    // shortcut that blocks a real in-flight report early.
    const blocking = taskId ? store.submissionWork(record.agentId, taskId) : [];
    if (!blocking.length) return;
    await ensureWorker(record, { wake: true, hasSubmission: true });
    throw Object.assign(new Error(`上一轮还有 ${blocking.length} 条请示或回报未送达。请等投递确认或进入终态后重试。`),
      { code: 'previous-delivery-pending', retryable: true, count: blocking.length });
  }

  async function finishDeliveredReport(record) {
    const task = record.task;
    const current = store.get(record.agentId);
    if (current?.task?.taskId === task.taskId && current.task.cancelRequested) {
      task.cancelRequested = true;
      task.cancelPending = current.task.cancelPending === true;
    }
    if (terminalRound(record) !== 'failed' && task.cancelRequested
        && (!task.cancelVerified || task.cancelPending || !task.cancelTreeSettled)) {
      record.state = task.state = 'running';
      store.save(record);
      return publicResult(record);
    }
    if (terminalRound(record) !== 'failed' && targetOf(record) === 'agy-cli' && record.observation?.running === true) {
      const latest = await observe(record).catch(() => undefined);
      if (latest?.running !== false) {
        record.state = task.state = 'running';
        store.save(record);
        return publicResult(record);
      }
    }
    task.state = terminalRound(record) === 'failed' ? 'failed' : task.cancelRequested ? 'cancelled' : task.result.state;
    task.finishedAt ??= now();
    const finalDelivered = task.reports.filter(report => report.final)
      .every(report => report.delivery.state === 'delivered');
    // The release is not a tree proof. Only a real observation that still shows
    // this owned tree settled may authorize automatic once cleanup, and that proof
    // is persisted here before any cleanup claim.
    let observedSettled = record.observation?.stale !== true && record.observation?.observationError === undefined
      && treeSettled(record, record.observation ?? {});
    if (!observedSettled && record.lifetime === 'once' && task.state === 'completed' && finalDelivered) {
      try {
        record.observation = await observe(record);
        observedSettled = treeSettled(record, record.observation);
      } catch (error) {
        record.observation = { ...record.observation, stale: true, observationError: error.message };
        observedSettled = false;
      }
    }
    if (observedSettled && !task.treeSettledConfirmed) task.treeSettledConfirmed = true;
    const realTreeSettled = task.treeSettledConfirmed === true && observedSettled;
    // A blocked final is a terminal delivery outcome, not a delivered report.
    // Keep the name, task body and notification for the parent; a persistent name
    // returns to idle so it can accept work, and a one-shot stays listed for delete.
    if (!finalDelivered) {
      record.state = task.state === 'completed' ? 'idle' : task.state;
      if (store.save(record)) wakeParentReaders(record);
      return afterTerminal(record);
    }
    if (record.lifetime === 'once' && task.state === 'completed' && finalDelivered) {
      const hold = store.autoCleanupHold(record.agentId);
      if (hold.pending || hold.blocked) {
        record.state = hold.pending ? 'delivery_pending'
          : store.supplementSummary(record.agentId, task.taskId).blocked ? 'supplement_blocked' : 'idle';
        if (hold.blocked) task.autoCleanupHeld = true;
        store.save(record);
        return hold.pending ? publicResult(record) : afterTerminal(record);
      }
      if (store.supplementSummary(record.agentId, task.taskId).blocked) {
        record.state = 'supplement_blocked';
        store.save(record);
        return publicResult(record);
      }
      if (realTreeSettled) {
        const proof = await cleanupProof(record);
        if (proof.error) {
          if (record.worktreePath) record.unmergedWorktree = true;
          record.state = "idle";
          delete task.autoCleanupPending;
          store.save(record);
          return publicResult(record);
        }
        if (store.claimAutoCleanup(record, proof.verified)) {
          const result = await clearRecord(record, { autoClaimed: true });
          const failed = result?.state === 'cleanup_failed' && store.get(record.agentId);
          if (failed) await notifyFailure(failed, 'failed', failed.observation);
          return result;
        }
        const latest = store.get(record.agentId);
        if (latest?.task?.taskId === task.taskId && latest.task.cancelRequested) {
          task.cancelRequested = true;
          record.state = task.state = 'running';
          store.save(record);
          return publicResult(record);
        }
        return publicResult(latest ?? record);
      }
      // A once name whose final is delivered but whose owned tree still has a running
      // child must keep its record and keep watching. The ordinary monitor sweep will
      // call settleFinishedRound again; it must not claim cleanup or close the tree yet.
      task.autoCleanupPending = true;
      record.state = 'idle';
      store.save(record);
      return afterTerminal(record);
    }
    record.state = task.state === 'completed' ? 'idle' : task.state;
    if (store.save(record)) wakeParentReaders(record);
    return afterTerminal(record);
  }

  async function finishReports(record, view, { dueOnly = false } = {}) {
    const task = record.task;
    task.reports ??= [];
    // An observation can see a newly accepted callback, but only its submission
    // row can project or send it. Absorb again before proving the final gate.
    await drainSubmissions(record, { currentOnly: true, dueOnly });
    for (const incoming of view.reports ?? []) {
      if (incoming.taskId !== task.taskId || typeof incoming.id !== 'string'
          || typeof incoming.message !== 'string' || !incoming.message.trim()
          || typeof incoming.final !== 'boolean') throw new Error('The bridge returned an invalid explicit report.');
      if (fromSubmission(incoming.id)) continue;
      const previous = task.reports.find(report => sameReportId(report.id, incoming.id));
      if (previous) {
        if (previous.final !== incoming.final || (previous.message !== incoming.message
            && !(typeof previous.message === 'string' && previous.message.startsWith(incoming.message)))) {
          throw new Error('A persisted report identity changed.');
        }
        if (previous.message !== incoming.message) previous.message = incoming.message;
        // A crash can leave the shared submission row without the task projection.
        // Adopt the native raw id only before any delivery attempt; delivered and
        // in-flight rows keep their exact existing identity.
        if (previous.id !== incoming.id && fromSubmission(previous.id)
            && !previous.delivery?.attemptedAt && previous.delivery?.state === 'pending') previous.id = incoming.id;
      } else {
        task.reports.push({ id: incoming.id, taskId: incoming.taskId, message: incoming.message,
          final: incoming.final, createdAt: incoming.createdAt, delivery: { id: 'report-' + incoming.id, state: 'pending',
            createdAt: incoming.createdAt } });
        // The native DSH report UUID becomes the shared submission identity. Its body
        // and delivery state are then the same facts the wait exit reads.
        const added = task.reports.at(-1);
        added.message = exactReportText(record, task, added, incoming.message);
      }
      const projected = task.reports.find(report => sameReportId(report.id, incoming.id));
      // Never manufacture a second pending row for an already delivered/blocked
      // report from a rollback-era roster. A fresh report or a pending projection
      // gets exactly one shared row (INSERT OR IGNORE keeps it idempotent). A report
      // with no original time keeps that absence instead of being stamped now.
      const createdForRow = projected?.createdAt ?? (previous ? undefined : incoming.createdAt ?? task.startedAt);
      if (projected && createdForRow && !['delivered', 'blocked'].includes(projected.delivery?.state)
          && (projected.delivery?.state === 'pending' || !projected.delivery?.attemptedAt)) {
        store.enqueueSubmission({ id: bareReportId(incoming.id), ownerId: record.ownerId, agentId: record.agentId,
          taskId: task.taskId, kind: 'report', message: projected.message, final: projected.final,
          created: createdForRow });
      }
    }
    const final = task.reports.find(report => report.final);
    const wasReady = finalReportReady(final);
    if (final && !final.treeSettledConfirmed) releaseDueFinals(record, view);
    if (final && ((task.cancelRequested && task.cancelTreeSettled)
        || (view?.stale !== true && !view?.observationError && !view?.tree?.observationError
          && treeSettled(record, view) && !(view.questions ?? []).some(question => question.state === 'pending')))) final.treeSettledConfirmed = true;
    if (final?.treeSettledConfirmed && final.delivery?.waitingForTree) {
      // A tree that settled before its deadline releases the same queued notice.
      delete final.delivery.waitingForTree;
      delete final.delivery.nextAttemptAt;
    }
    if (final && finalReportReady(final)) {
      const outcome = terminalRound(record) === 'failed' ? 'failed'
        : task.cancelRequested || task.state === 'cancelled' || rootSummary(view)?.state === 'cancelled' ? 'cancelled'
          : rootSummary(view)?.state === 'failed' ? 'failed' : 'completed';
      task.result = { state: outcome,
        reply: final.message, changes: attributedChanges(record, view), coverage: treeCoverage(record, view),
        tree: publicTree(record, view), ...(final.treeRelease ? { treeRelease: final.treeRelease } : {}) };
      task.state = task.result.state;
    }
    // The earlier submission wake can come before the tree is ready. Wake
    // again after committing the readiness proof, before workspace inspection.
    if (store.save(record) && !wasReady && finalReportReady(final)) wakeParentReaders(record);
    const delivered = await deliverReports(record, { dueOnly });
    if (final && finalReportReady(final)) {
      // Compared only after the tree settled and only once, because polls repeat this
      // block until delivery ends. The report never waits for git and a failed
      // comparison is coverage, not an error.
      if (!task.workspace) {
        task.workspace = await workspaceDiff(record);
        if (task.result) {
          task.result.changes = attributedChanges(record, view);
          task.result.coverage = treeCoverage(record, view);
        }
        store.save(record);
      }
      if (delivered) {
        if (final.delivery.state === 'blocked' && final.delivery.error?.code === 'codex-thread-not-found') {
          record.state = task.state = 'failed';
          record.error = final.delivery.error;
        } else return finishDeliveredReport(record);
      } else {
        record.state = record.callbackBlocked && ['failed', 'cancelled'].includes(task.result.state)
          && (!task.cancelRequested || (task.cancelVerified && task.cancelTreeSettled)) ? task.result.state : 'delivery_pending';
      }
    }
    store.save(record);
    return afterTerminal(record);
  }

  function waitForTree(record, view, summaryOnly = false) {
    record.state = record.task.state = 'running';
    record.observation = { ...view, activity: summaryOnly ? `Waiting for the top-level ${hostLabel(record)} summary` : `Waiting for the ${hostLabel(record)} task tree and notifications to settle` };
    store.save(record);
    return publicResult(record);
  }

  const hasPullFinal = record => record.task?.reports?.some(report => report.final
    && report.delivery?.state === 'delivered' && report.delivery.pullAck?.ownerId === record.ownerId);

  function schedulePullSettlement({ agentId, taskId, ownerId }) {
    if (!agentId || runtime.draining || runtime.waitsClosed) return;
    const prior = settlementInflight.get(agentId);
    const work = (prior ? prior.catch(() => {}) : Promise.resolve()).then(async () => {
      const delays = [0, 40, 120, 300, 800];
      for (const ms of delays) {
        if (runtime.waitsClosed || (ms > 0 && runtime.draining)) return;
        if (ms > 0) {
          await new Promise(resolve => {
            const t = setTimeout(resolve, ms);
            t.unref?.();
          });
        }
        if (runtime.waitsClosed || (ms > 0 && runtime.draining)) return;
        let current;
        try { current = store.get(agentId); } catch { return; }
        if (!current || current.closed || current.task?.taskId !== taskId || current.ownerId !== ownerId) return;
        try {
          await store.locked(agentId, async () => {
            if (runtime.waitsClosed) return;
            const fresh = store.get(agentId);
            if (!fresh || fresh.closed || fresh.task?.taskId !== taskId || fresh.ownerId !== ownerId
                || !(hasPullFinal(fresh) || store.hasFinalDeliveryReceipt(agentId, ownerId, taskId))) return;
            store.reconcileFinalDeliveries(fresh);
            if (fresh.state === 'idle' && !fresh.task.autoCleanupPending) return;
            if (isHeadlessCli(targetOf(fresh))) {
              try {
                await observe(fresh);
              } catch (error) {
                fresh.observation = { ...fresh.observation, stale: true, observationError: error.message };
              }
              store.save(fresh);
            }
            await finishReadyDelivery(fresh);
          }, { waitMs: 60 });
        } catch {}
        if (runtime.waitsClosed) return;
        let after;
        try { after = store.get(agentId); } catch { return; }
        if (!after || after.task?.taskId !== taskId || after.ownerId !== ownerId || after.lifetime !== 'once'
            || after.unmergedWorktree || (after.state === 'idle' && !after.task.autoCleanupPending)) return;
      }
    }).finally(() => {
      if (settlementInflight.get(agentId) === work) settlementInflight.delete(agentId);
    });
    settlementInflight.set(agentId, work);
  }

  const pullChanged = () => Object.assign(new Error('The submission delivery changed in another worker. Retry the wait.'), {
    code: 'submission-delivery-changed', retryable: true,
  });

  function readPullMapping(ownerId, mapping) {
    if (!mapping.taskKey) return;
    const fresh = store.resolveTaskKey(ownerId, mapping.taskKey, { readOnly: true });
    if (fresh?.agentId !== mapping.agentId || fresh.requestId !== mapping.requestId
        || taskKeyWaitRound(fresh, mapping.input) !== mapping.taskId) throw pullChanged();
    return fresh;
  }

  function pullRecord(ownerId, { mapping }, { cleanup = false } = {}) {
    const record = store.get(mapping.agentId);
    if (!record || (record.closed && !(cleanup && record.state === 'cleanup_failed'))
        || record.ownerId !== ownerId || record.task?.taskId !== mapping.taskId) throw pullChanged();
    readPullMapping(ownerId, mapping);
    return record;
  }

  function pullProjection(owner, record, { kind, submissionId, final, legacyAntigravityFinal, directRead }, row, at, validateOnly = false) {
    const task = record.task;
    const ref = submissionRef(submissionId);
    const report = kind === 'report' && task.reports?.find(entry => !entry.failure
      && (sameReportId(entry.id, submissionId) || entry.sharedSubmission === submissionId));
    if ((!row && !report) || (report && (report.final !== Boolean(final)
      || (report.taskId != null && report.taskId !== task.taskId)))) throw pullChanged();
    const previous = kind === 'ask' ? task.questionNotices?.[ref] : report?.delivery;
    if (row?.delivery?.state === 'blocked' || (!row && previous?.state === 'blocked')) throw pullChanged();
    const legacyFinished = legacyAntigravityFinal && legacyAntigravityFinalReady(store, record, row,
      store.submissionsInOrder(record.agentId, task.taskId));
    const headlessFinished = final && isHeadlessCli(targetOf(record)) && terminalRound(record) === 'completed'
      && record.observation?.running !== true
      && !store.childrenOf(record.agentId).some(blocksParentFinal);
    if (final && !legacyFinished && !headlessFinished && !finalReportReady(report)
        && !['delivered', 'pull_ready'].includes(row?.delivery?.state)) {
      // A page can show the body before the final is ready to be delivered.
      if (directRead || validateOnly) return;
      throw pullChanged();
    }
    const reader = final && owner.callerAgentId ? managedReader(store, record, task.taskId) : undefined;
    if (final && owner.callerAgentId && (reader?.agentId !== owner.callerAgentId
      || reader.task.taskId !== owner.callerTaskId || !owner.callerRequestId
      || activeManagedRequestId(reader.task) !== owner.callerRequestId)) throw pullChanged();
    if (validateOnly) return true;
    // Native evidence already written by the sender keeps its original identity and clock.
    const proved = row?.delivery?.state === 'delivered' ? row.delivery
      : previous?.state === 'delivered' ? previous : undefined;
    const pullAck = proved?.pullAck?.ownerId === record.ownerId ? proved.pullAck : {
      ownerId: record.ownerId, callerAgentId: owner.callerAgentId ?? null,
      ...(reader ? { callerTaskId: owner.callerTaskId, callerRequestId: owner.callerRequestId } : {}),
    };
    const notice = { ...(proved ?? {
      ...previous, ...row?.delivery,
      id: row?.delivery?.id ?? previous?.id ?? submissionNoticeId(submissionId),
      state: 'delivered', deliveredAt: at, error: undefined,
    }), ...(kind === 'report' && final ? { pullAck } : {}) };
    if (kind === 'ask') {
      task.questionNotices = { ...task.questionNotices, [ref]: notice };
      return notice;
    }
    const mirror = report ?? {
      id: ref, taskId: task.taskId, message: row.message, final: row.final, createdAt: row.created, sharedSubmission: submissionId,
    };
    if (!report) task.reports = [...(task.reports ?? []), mirror];
    mirror.delivery = notice;
    if (legacyFinished || headlessFinished) mirror.treeSettledConfirmed = true;
    if (final && !task.cancelRequested && (legacyFinished || terminalRound(record) === 'completed') && finalReportReady(mirror)) {
      task.result ??= {
        state: 'completed', reply: mirror.message, changes: attributedChanges(record, record.observation ?? {}),
        coverage: treeCoverage(record, record.observation ?? {}), tree: publicTree(record, record.observation ?? {}),
      };
      task.state = 'completed';
    }
    return notice;
  }

  function readPullItem(owner, item, options) {
    const { mapping, submissionId, kind, final, taskReport } = item;
    const { ownerId } = owner;
    const { pushSuppressed, canClaim } = options ?? {};
    const freshMapping = readPullMapping(ownerId, mapping);
    const record = store.get(mapping.agentId);
    if (record && record.ownerId !== ownerId) throw pullChanged();
    // The sender may have committed before the batch acquired its write lock.
    const row = store.submissionForDelivery(submissionId);
    if (row && (row.ownerId !== ownerId || row.agentId !== mapping.agentId
      || row.taskId !== mapping.taskId || row.kind !== kind || row.final !== Boolean(final))) throw pullChanged();
    if (!record || record.closed || record.task?.taskId !== mapping.taskId || record.cleanupRosterTicket) {
      // A competing reader can sign the report and retire the round before this
      // wait gets the lock. A retained receipt or a delivered report from that
      // exact round is enough to return the selected final without touching the successor.
      const task = record?.task?.taskId === mapping.taskId ? record.task : store.historyTask(mapping.agentId, mapping.taskId);
      const receipt = freshMapping?.receipt;
      const receiptApplies = !final || receipt?.finalSubmissionId === submissionId;
      const round = { ...mapping, ownerId, receipt: receiptApplies ? receipt : undefined,
        baseline: receiptApplies ? freshMapping?.baseline : undefined };
      if (!options) throw pullChanged();
      const report = task?.reports?.find(report => report.final && !report.failure
        && (report.taskId == null || report.taskId === mapping.taskId)
        && (final ? sameReportId(report.id, submissionId) || report.sharedSubmission === submissionId
          : report.delivery?.state === 'delivered'));
      const pullAck = round.baseline?.finalPullAck ?? (final ? row?.delivery?.pullAck : undefined) ?? report?.delivery?.pullAck;
      if (final ? kind !== 'report' || (receipt?.finalSubmissionId !== submissionId
          && !store.hasFinalDeliveryReceipt(mapping.agentId, ownerId, mapping.taskId, submissionId)
          && !(report?.delivery?.state === 'delivered' && report.delivery.pullAck?.ownerId === ownerId))
        : !receipt && !task) throw pullChanged();
      const member = retainedWaitMember(store, freshMapping ?? round, record);
      if (!readsWaitReceipt(store, owner, round, member, canClaim, { pullAck })) return { unreadable: true };
      const pushedReceipt = round.baseline?.pushedFinal === true && Date.parse(receipt?.deliveredAt ?? '') >= options.startedAt;
      if (!final || pushSuppressed && (pushedReceipt || pushSuppressed(submissionId, row?.delivery, report?.delivery, kind))) {
        return { obsolete: true };
      }
      return { acknowledged: true };
    }
    if (!row && !taskReport) throw pullChanged();
    if (canClaim && !canClaim(record)) throw pullChanged();
    if (kind === 'ask' && owner.callerAgentId && failedOrCancelledRound(record)) return;
    const legacy = !owner.callerAgentId && (options?.legacy ?? !pushSuppressed);
    if (!readsMemberNotices(store, owner, record, mapping.taskId, legacy)) return;
    const report = kind === 'report' && record.task.reports?.find(report => !report.failure
      && (sameReportId(report.id, submissionId) || report.sharedSubmission === submissionId));
    if (report && (report.final !== Boolean(final) || (report.taskId != null && report.taskId !== mapping.taskId))) throw pullChanged();
    const projected = kind === 'ask' ? record.task.questionNotices?.[submissionRef(submissionId)] : report?.delivery;
    if (row?.delivery?.silent || row?.delivery?.state === 'blocked' || (!row && projected?.state === 'blocked')
        || pushSuppressed?.(submissionId, row?.delivery, projected, kind)) return;
    const pullAck = row?.delivery?.pullAck ?? projected?.pullAck;
    if (options && final && pullAck && !readsWaitReceipt(store, owner, { ...mapping, ownerId }, record, canClaim, { pullAck })) {
      return { unreadable: true };
    }
    if (options && final && projected?.state === 'delivered' && projected.pullAck?.ownerId === ownerId
        && (!row || (row.state === 'consumed' && row.delivery?.state === 'delivered' && row.delivery.pullAck?.ownerId === ownerId))) {
      return { record, acknowledged: true };
    }
    return { record, row };
  }

  function pullSubmission(owner, item, { record, row }) {
    const { submissionId, final } = item;
    const notice = pullProjection(owner, record, item, row, now());
    if (!notice) return false;
    // Use the fenced row update without its standalone record transaction. This
    // batch already owns the write lock and commits the record and notice together.
    if (row && (row.state === 'pending' || row.delivery?.state !== 'delivered'
      || (final && row.delivery.pullAck?.ownerId !== owner.ownerId)) && !store.saveSubmissionDelivery(submissionId, notice, {
      expected: row.deliveryVersion, acknowledge: true,
    })) throw pullChanged();
    const task = record.task;
    if (final) {
      mergeDeliveryProofs(task, store.get(record.agentId).task, submissionId);
      if (task.state === 'completed' && task.result && !task.cancelRequested
          && store.submissionDebt(record.agentId, task.taskId) === 0
          && task.reports.every(entry => terminalNotice(entry.delivery))) {
        if (record.lifetime === 'persistent') {
          record.state = 'idle';
          task.finishedAt ??= notice.deliveredAt;
        } else if (record.lifetime === 'once') task.autoCleanupPending = true;
      }
    }
    if (!store.save(record)) throw pullChanged();
    return true;
  }

  function acknowledgeBatch(owner, deliveries, batch, rounds, options) {
    const { ownerId } = owner;
    const returned = new Map(batch.filter(event => event.advance !== false).map(event => [event.id, event]));
    const selected = deliveries.filter(item => returned.has(item.eventId));
    const failures = (options?.failures ?? []).filter(item => returned.has(item.eventId));
    const retainedReceipts = options?.retainedReceipts ?? [];
    const delivered = [];
    const skipped = new Set();
    const unreadableRounds = [];
    const pushSuppressed = options?.pushSuppressed;
    let parentAnswers = [];
    const settlements = new Map();
    const considerSettlement = mapping => {
      const record = store.get(mapping.agentId);
      if (!record || record.closed || record.ownerId !== ownerId || record.task?.taskId !== mapping.taskId
          || (owner.callerAgentId && record.parentAgentId !== owner.callerAgentId)
          || !(hasPullFinal(record) || store.hasFinalDeliveryReceipt(record.agentId, ownerId, mapping.taskId))) return;
      settlements.set(mapping.agentId, { ...mapping, ownerId });
    };
    try {
      if (selected.length || retainedReceipts.length || options?.answerBinding || options?.prepare || failures.length || (options && rounds.length)) {
        const committed = writeDeliveryTransaction(() => {
          if (options?.managedBinding && !store.managedWaitRecord(options.managedBinding)) throw pullChanged();
          // Archived events can already have a body without a live delivery to claim.
          for (const { mapping, submissionId } of retainedReceipts) {
            if (mapping.ownerId !== ownerId) throw pullChanged();
            const fresh = readPullMapping(ownerId, mapping);
            if (fresh?.receipt?.finalSubmissionId !== submissionId || !store.readsManagedWaitReceipt(fresh, owner)) throw pullChanged();
          }
          if (options) {
            let rescan = false;
            const recovered = [];
            for (const item of selected) {
              const entry = readPullItem(owner, item, options);
              if (!entry) { rescan = true; continue; }
              if (entry.unreadable) { unreadableRounds.push(item.mapping); continue; }
              if (item.final && (entry.acknowledged || entry.obsolete)) recovered.push(item);
              if (entry.obsolete) { skipped.add(item.eventId); continue; }
              const { record, row } = entry;
              if (options.implicit && item.final && (entry.acknowledged
                  || store.hasFinalDeliveryReceipt(record.agentId, ownerId, item.mapping.taskId)
                  || record.task.reports?.some(report => report.final && report.delivery?.pullAck?.ownerId === ownerId))) {
                skipped.add(item.eventId);
              } else if (!entry.acknowledged && !pullProjection(owner, record, item, row, now(), true)) {
                rescan = true;
              }
            }
            // Check the whole snapshot, including pending events that were not
            // eligible for acknowledgement when the wait chose its batch.
            for (const mapping of rounds) {
              const record = store.get(mapping.agentId);
              if (record?.ownerId === ownerId && record.task?.taskId === mapping.taskId) {
                if (!readsMemberNotices(store, owner, record, mapping.taskId)) {
                  if (record.closed || !pushSuppressed) unreadableRounds.push(mapping);
                  else rescan = true;
                }
                if (!record.closed) continue;
              }
              const fresh = readPullMapping(ownerId, mapping);
              if (!fresh?.receipt) continue;
              if (!readsWaitReceipt(store, owner, fresh, retainedWaitMember(store, fresh, record), options.canClaim)) {
                unreadableRounds.push(mapping);
              } else if (!recovered.some(item => item.mapping.agentId === mapping.agentId
                  && item.mapping.taskId === mapping.taskId && item.submissionId === fresh.receipt.finalSubmissionId)) {
                rescan = true;
              }
            }
            if (unreadableRounds.length || rescan) return false;
          }
          const failureRecords = failures.map(failure => ({
            failure, record: pullRecord(ownerId, { mapping: failure }, { cleanup: true }),
          }));
          for (const { record, failure } of failureRecords) {
            if (options.canClaim && !options.canClaim(record)) throw pullChanged();
            if (!readsMemberNotices(store, owner, record, failure.taskId)
                || (terminalRound(record) !== 'failed' && record.state !== 'cleanup_failed')) return false;
            if (options.implicit && store.waitFailureClaimed(record)) skipped.add(failure.eventId);
          }
          options?.prepare?.(skipped, config.configFile);
          for (const { record, failure } of failureRecords) {
            if (skipped.has(failure.eventId)) continue;
            const event = returned.get(failure.eventId);
            if (!event.taskKey && record.task.requestId) {
              event.taskKey = store.saveTaskKey(ownerId, record.agentId, record.task.requestId, failure.taskId);
            }
            const claimed = store.claimWaitFailure(record);
            if (options.implicit && !claimed) { skipped.add(failure.eventId); continue; }
            const cleanup = record.state === 'cleanup_failed';
            const notice = record.task.reports?.find(report => report.failure && Boolean(report.cleanup) === cleanup)?.delivery;
            if (notice && ['pending', 'pull_ready'].includes(notice.state)) {
              Object.assign(notice, { state: 'delivered', deliveredAt: now(), nextAttemptAt: undefined });
              if (!store.save(record)) throw pullChanged();
            }
          }
          if (options?.answerBinding) parentAnswers = store.parentAnswers(options.answerBinding, { consume: true });
          for (const item of [...selected].sort((a, b) => Number(Boolean(a.final)) - Number(Boolean(b.final)))) {
            if (skipped.has(item.eventId)) continue;
            const entry = readPullItem(owner, item, options);
            if (!entry || entry.obsolete || entry.unreadable || (!entry.acknowledged && !pullSubmission(owner, item, entry))) continue;
            delivered.push(returned.get(item.eventId));
            if (item.final) considerSettlement(item.mapping);
          }
          return true;
        });
        if (!committed) return { rescan: true, unreadableRounds };
      }
    } catch (error) {
      for (const agentId of new Set([...selected.map(item => item.mapping.agentId), ...failures.map(item => item.agentId)])) {
        store.touched(agentId);
      }
      if (options?.answerBinding) store.touched(options.answerBinding.agentId);
      // A writer can time out before obtaining the lock. Retry from the same cursor.
      if ([5, 6].includes(error.errcode & 255) || error.code === 'cleanup-claimed') throw pullChanged();
      throw error;
    }
    for (const event of delivered) {
      if ('delivery' in event) {
        event.delivery = 'delivered';
        delete event.error;
      }
    }
    for (const round of rounds) considerSettlement(round);
    for (const mapping of settlements.values()) schedulePullSettlement(mapping);
    return options ? { parentAnswers, skipped } : undefined;
  }

  function acknowledgePulledDeliveries(owner, deliveries, batch, pullOwnerId, rounds = [], options) {
    if (pullOwnerId !== undefined && owner.ownerId !== pullOwnerId) throw pullChanged();
    return acknowledgeBatch(owner, deliveries, batch, rounds, options);
  }

  /**
     * Explicit ask/report from a managed Codex Desktop child, called from that
     * child's own chat. The caller is found from its chat metadata (never a tool
     * argument) through the binding its backend recorded, and the submission joins
     * the same task so the one state machine delivers it to the parent.
     */
  function entryFeedbackScope(tool, args, extra) {
    const caller = effectiveTrustedCaller(extra);
    if (isParentCallbackTool(tool)) {
      if (caller) return '';
      const bound = store.agentForCodexThread(callingThread(extra));
      const record = bound && store.get(bound.agentId);
      return record ? [record.agentId, record.task?.taskId ?? ''].join(':') : '';
    }
    const names = Array.isArray(args?.name) ? args.name : [args?.name];
    const selected = [...new Set(names.filter(name => typeof name === 'string' && name.trim()))].sort();
    if (!selected.length) return '';
    const callerKey = caller?.source === 'antigravity' ? (caller.conversationId ?? caller.nativeSessionId) : caller?.nativeSessionId;
    const ownerId = caller?.source === 'managed-cli' ? caller.ownerId
      : caller ? ownerIdForSource(caller.source, callerKey) : ownerIdFor(callingThread(extra));
    const scopes = selected.map(name => {
      const record = store.named(ownerId, name);
      return record ? [record.agentId, record.task?.taskId ?? ''].join(':') : 'unbound';
    });
    return Array.isArray(args.name) ? JSON.stringify(scopes) : scopes[0];
  }

  async function entrySubmitCallerFeedback({ name, ...input }, extra, error, deadline) {
    const caller = effectiveTrustedCaller(extra);
    const callerKey = caller?.source === 'antigravity' ? (caller.conversationId ?? caller.nativeSessionId) : caller?.nativeSessionId;
    const ownerId = caller ? ownerIdForSource(caller.source, callerKey) : ownerIdFor(callingThread(extra));
    const record = name ? store.named(ownerId, name) : null;
    return submitFeedback(input, {
      source: caller?.source ?? 'codex-desktop',
      caller: caller?.source ?? 'codex-desktop',
      target: name ? (record ? targetOf(record) : null) : 'plugin',
      name: record?.name ?? null,
      error: feedbackRecordError(record, error),
    }, { configFile: config.configFile, deadline });
  }

  async function entrySubmitManagedFeedback(input, extra, error, deadline) {
    const bound = store.agentForCodexThread(callingThread(extra));
    const record = bound && store.get(bound.agentId);
    if (!record || record.closed || !record.task || ['idle', 'failed'].includes(record.state)
        || isCancelledRound(record) || record.task.reports?.some(report => report.final)
        || store.submissions(record.agentId, record.task.taskId).some(report => report.final)) {
      throw Object.assign(new Error('This caller has no active managed task.'), { code: 'submission-not-owned' });
    }
    const currentError = error && record.task.startedAt && Date.parse(error.at) >= Date.parse(record.task.startedAt)
      ? error : null;
    return submitFeedback(input, {
      source: 'codex-desktop',
      caller: store.owner(record.ownerId)?.source ?? null,
      target: 'codex-desktop',
      name: record.name ?? null,
      error: feedbackRecordError(record, currentError),
    }, { configFile: config.configFile, deadline });
  }

  async function entrySubmitToParent({ kind, message, final = false }, extra) {
    textMessage(message);
    if (!['ask', 'report'].includes(kind)) throw new Error('kind must be ask or report.');
    const threadId = callingThread(extra);
    const bound = store.agentForCodexThread(threadId);
    const receipt = store.submitParentMessage(bound?.agentId, { kind, message, final });
    if (receipt.silent) return receipt;
    const record = store.get(bound.agentId);
    await ensureWorker(record, { wake: true, hasSubmission: record?.task?.taskId === receipt.taskId });
    return receipt;
  }

  async function entryFlushSettlements() {
    const keepAlive = setInterval(() => {}, 5000);
    try {
      while (settlementInflight.size) await Promise.allSettled([...settlementInflight.values()]);
      while (baselineWrites.size) await Promise.allSettled([...baselineWrites.values()]);
    } finally {
      clearInterval(keepAlive);
    }
  }

  async function entryHandleCliSubmission({ agentId, silent } = {}) {
    if (silent) return;
    if (agentId && !runtime.draining && !runtime.waitsClosed) {
      try {
        await store.locked(agentId, async () => {
          const record = store.get(agentId);
          if (record && !record.closed && record.task) {
            await drainSubmissions(record, { currentOnly: true });
          }
        }, { waitMs: 40 });
      } catch {
        // Even when the agent lock is held by a running poll, the submission row is
        // already durable in SQLite and wait() reads submissionsInOrder directly.
      }
    }
    wakeWaiters();
    if (agentId) announceWork(agentId);
  }

  return {
    beginCodexReports, readParentSubmissions, readCodexReportStatus, finishReports, deliverReports,
    finishDeliveredReport, drainSubmissions, deliver, deliverQuestions, waitForTree, notifyFailure,
    acknowledgePulledDeliveries, returnChannel, codexToolsDiagnostics, readCodexToolsStatus,
    settleDelivery, requireSettledSubmissions, abandonPreviousDelivery, blockUndelivered, entryFeedbackScope,
    entrySubmitCallerFeedback, entrySubmitManagedFeedback, entrySubmitToParent, entryFlushSettlements,
    entryHandleCliSubmission,
  };
}
