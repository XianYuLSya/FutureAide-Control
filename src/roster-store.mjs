import { createHash, randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, unlinkSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { answerOutcome } from './cleanup-input-receipts.mjs';
import { expiredQuestionNotice, reportCharacters, REPORT_BODY_RETENTION_MS } from './report-delivery.mjs';
import { ACTIVE_TARGETS } from './config.mjs';
import * as boardRouting from './board-routing.mjs';

import { currentObservation, currentSnapshots, migrateColdHistory, originalRosterBody, writeColdBody,
  captureArchivedRound, ensureLegacyIndexes, hasArchiveHints, readTransaction } from './roster-cold-history.mjs';

export { originalRosterBody };
export const COMPACT_SWITCH_LIMIT = 5;

class BodyCache extends Map {
  bytes = 0;

  get(id) {
    const entry = super.get(id);
    if (entry) {
      super.delete(id);
      super.set(id, entry);
    }
    return entry;
  }

  set(id, entry) {
    this.delete(id);
    const cost = Math.max(Buffer.byteLength(entry.text, 'utf8'), entry.text.length * 2);
    if (cost > 1024 * 1024) return this;
    while (this.size >= 8 || this.bytes + cost > 1024 * 1024) this.delete(this.keys().next().value);
    this.bytes += cost;
    return super.set(id, { ...entry, cost });
  }

  delete(id) {
    this.bytes -= super.get(id)?.cost ?? 0;
    return super.delete(id);
  }

  clear() {
    super.clear();
    this.bytes = 0;
  }
}

const kUnset = Symbol('fa.unset');
const kRetryBaseline = Symbol('fa.retryBaseline');

const hasParentBaseline = record => Boolean(record && typeof record === 'object' && Object.hasOwn(record, 'parentBaseline')
  && (record.parentBaseline === null || typeof record.parentBaseline === 'string'));

export function syncRecordParent(target, source) {
  const parentAgentId = source.parentAgentId ?? null;
  if (parentAgentId === null) delete target.parentAgentId;
  else target.parentAgentId = parentAgentId;
  target.parentBaseline = parentAgentId;
  return target;
}

export function assignRecordSnapshot(target, source) {
  for (const key of Reflect.ownKeys(target)) {
    if (!Object.hasOwn(source, key)) delete target[key];
  }
  Object.assign(target, source);
  return syncRecordParent(target, source);
}

export function exitBindingVersion(record) {
  return record && JSON.stringify([
    record.agentId, record.ownerId, record.name, record.sessionId, record.task?.taskId, record.target,
    record.parentAgentId ?? null, record.workspace, record.repoRoot, record.rootWorkspace, record.worktreePath,
    record.worktreeRegistration, record.worktreeMerge?.key, record.worktreeMerge?.target, record.worktreeMerge?.isolation?.tree,
  ]);
}

export const exitTopologyVersion = members => JSON.stringify(members.map(exitBindingVersion).sort());
const exitMemberKey = id => 'exit-member:' + id;
const exitRepoKey = directory => 'exit-repo:' + rosterPathKey(directory);
const unverifiedExitRepo = 'exit-repo:';
const busyExit = () => handoverError('agent-busy', 'This member or its repository is reserved for an exit.');

const pause = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
const noticeMilliseconds = value => Number.isFinite(value) ? value
  : Number.isFinite(Date.parse(value ?? '')) ? Date.parse(value) : 0;
const stubMemberName = row => row.agentPath?.split('/').at(-1) ?? row.name;

// Drive the expression index from the TEXT-affinity CTE. SQLite can round a
// REAL when formatting it as TEXT, and a cast back can lose that original value.
// Only decimal/exponent IDs and infinities need the additional numeric range.
// The final comparison applies the original affinity to every candidate.
export function rosterTreeChildrenSql(cte) {
  const id = `${cte}.id`;
  const parent = "json_extract(child.body,'$.parentAgentId')";
  const negativeInfinity = "CAST('-9e999' AS REAL)";
  const positiveInfinity = "CAST('9e999' AS REAL)";
  return `SELECT child.id FROM ${cte} CROSS JOIN agents AS child INDEXED BY agents_parent_v2
    ON (${parent} IN (
      +${id},
      CASE WHEN typeof(${id})='text' AND CAST(CAST(${id} AS INTEGER) AS TEXT)=${id} THEN CAST(${id} AS INTEGER) END,
      CASE WHEN typeof(${id})='text' AND CAST(CAST(${id} AS REAL) AS TEXT)=${id} THEN CAST(${id} AS REAL) END
    ) OR (${parent} BETWEEN
      CASE WHEN ${id}='Inf' THEN ${positiveInfinity}
        WHEN ${id}='-Inf' OR ${id} GLOB '[0-9]*.[0-9]*' OR ${id} GLOB '-[0-9]*.[0-9]*' THEN ${negativeInfinity} END
      AND CASE WHEN ${id}='-Inf' THEN ${negativeInfinity} ELSE ${positiveInfinity} END
      AND typeof(${parent})='real'
    )) AND ${parent}=${id}`;
}

function workerCandidate(record, hasSupplement) {
  const task = record.task ?? {};
  const pick = (value, keys) => Object.fromEntries(keys.filter(key => value?.[key] != null)
    .map(key => [key, value[key]]));
  const notice = value => ({ ...pick(value, ['state', 'createdAt', 'nextAttemptAt', 'transportNextAttemptAt', 'treeReleaseAt']),
    ...(value?.waitingForTree ? { waitingForTree: true } : {}) });
  const reports = (task.reports ?? []).map(report => ({
    ...pick(report, ['id', 'createdAt']), final: Boolean(report.final),
    ...(report.failure ? { failure: true } : {}), ...(report.treeSettledConfirmed ? { treeSettledConfirmed: true } : {}),
    ...(report.treeReleased ? { treeReleased: true } : {}),
    delivery: notice(report.delivery),
  }));
  const pending = reports.filter(report => !['delivered', 'blocked', 'pull_ready'].includes(report.delivery.state));
  const moments = pending.map(({ delivery }) => noticeMilliseconds(delivery.waitingForTree
    ? delivery.treeReleaseAt : delivery.nextAttemptAt));
  const dispatches = (task.dispatches ?? []).map(dispatch => pick(dispatch,
    ['kind', 'state', 'accepted', 'nextAttemptAt', 'transportNextAttemptAt', 'compactSwitchFrom']));
  const questions = (record.observation?.questions ?? []).filter(question => question.state === 'pending');
  return {
    ...pick(record, ['agentId', 'ownerId', 'parentAgentId', 'sessionId', 'state', 'target', 'updatedAt', 'closed', 'callbackBlocked',
      'nextAttemptAt', 'transportNextAttemptAt', 'cleanupDestroyIntent', 'nativeDestroyed', 'autoCleanupClosed',
      'cleanupRosterTicket', 'cleanupReadRetries', 'retryAttempts', 'cleanupSingleOnly', 'lifetime']),
    ...(record.sleep ? { sleep: { ...record.sleep } } : {}),
    ...(record.releaseState ? { releaseState: pick(record.releaseState, ['taskId', 'nextCheckAt']) } : {}),
    ...(moments.length && moments.every(moment => moment > 0) ? { noticeNextAt: Math.min(...moments) } : {}),
    ...(task.autoCleanupPending ? { autoCleanupPending: true } : {}),
    hasSupplement, pendingReports: pending.length,
    ...(task.taskId == null ? {} : { task: {
      ...pick(task, ['taskId', 'state', 'startedAt', 'cancelRequested', 'cancelVerified', 'cancelTreeSettled', 'cancelPending', 'treeUnavailable']),
      ...(task.failure ? { failure: true } : {}),
      reports, dispatches, questionNotices: Object.fromEntries(questions.map(({ id }) => [id, notice(task.questionNotices?.[id])])),
    } }),
  };
}

const turnMatches = `json_extract(body,'$.task.taskId') IS ?
  AND json_extract(body,'$.task.preemptionEpoch') IS ?
  AND json_extract(body,'$.task.dispatches[#-1].requestId') IS ?
  AND json_extract(body,'$.sessionId') IS ?
  AND coalesce(json_extract(body,'$.turnRevision'),0) IS ?`;
const turnOf = record => [record.task?.taskId ?? null, record.task?.preemptionEpoch ?? null,
  record.task?.dispatches?.at(-1)?.requestId ?? null, record.sessionId ?? null, record.turnRevision ?? 0];

const monitorKeys = ['idle-monitor', 'idle-monitor:ready', 'idle-monitor:pid'];
const handoverError = (code, message) => Object.assign(new Error(message), { code });
const closedRoundStates = new Set(['idle', 'failed', 'cancelled', 'completed', 'cleaning', 'cleanup_failed', 'delivery_pending']);
const managedCliTargets = new Set(['codex-cli', 'claude-cli', 'agy-cli']);
const capacityDispatch = "$.task.dispatches[#-1]";
const capacityRequest = `coalesce(json_extract(body,'${capacityDispatch}.requestId'),json_extract(body,'$.task.requestId'))`;
const capacityPriority = `CASE coalesce(json_extract(body,'${capacityDispatch}.priority'),
  json_extract(body,'$.task.priority'),json_extract(body,'$.priority')) WHEN 'high' THEN 0 WHEN 'low' THEN 2 ELSE 1 END`;
// Legacy rows may have a sequence without an epoch. Use the original enqueue
// time for a first dispatch, which might have been prepared much later.
const capacityOrder = `coalesce(
  CASE WHEN json_extract(body,'${capacityDispatch}.queuedOrder') >= 1000000000000 THEN json_extract(body,'${capacityDispatch}.queuedOrder') END,
  CASE WHEN json_extract(body,'$.task.queuedOrder') >= 1000000000000 THEN json_extract(body,'$.task.queuedOrder') END,
  CASE WHEN coalesce(json_extract(body,'${capacityDispatch}.kind'),'task')='task'
    THEN unixepoch(json_extract(body,'$.task.startedAt'),'subsec')*1000000 END,
  unixepoch(coalesce(json_extract(body,'${capacityDispatch}.startedAt'),json_extract(body,'$.task.startedAt')),'subsec')*1000000,0)`;
const capacityWaiting = `json_extract(body,'$.target') IN ('codex-cli','claude-cli','agy-cli')
  AND coalesce(json_extract(body,'$.closed'),0)=0 AND json_type(body,'$.cleanupRosterTicket') IS NULL
  AND coalesce(json_extract(body,'$.task.cancelRequested'),0)=0
  AND json_extract(body,'$.state') IN ('running','starting','reconnecting')
  AND json_extract(body,'$.task.state') IN ('starting','running','reconnecting')
  AND (json_array_length(body,'$.task.dispatches')=0
    OR (coalesce(json_extract(body,'${capacityDispatch}.accepted'),0)=0
      AND json_extract(body,'${capacityDispatch}.state') IN ('queued','sending','retrying')
      AND (json_extract(body,'${capacityDispatch}.queuedOrder') IS NOT NULL
        OR json_extract(body,'${capacityDispatch}.error.code')='worker-capacity'
        OR (json_array_length(body,'$.task.dispatches')=1 AND json_extract(body,'${capacityDispatch}.kind')='task'))))`;
const capacityBlocked = `${capacityWaiting} AND json_extract(body,'${capacityDispatch}.error.code')='worker-capacity'`;
const capacityHeadSql = `SELECT id AS agentId,${capacityRequest} AS requestId,
  ${capacityPriority} AS priorityRank,${capacityOrder} AS queuedOrder
  FROM agents INDEXED BY agents_capacity_queue_v2 WHERE ${capacityWaiting}
  ORDER BY ${capacityPriority},${capacityOrder},id LIMIT 1`;
const capacityBlockedSql = `SELECT 1 FROM agents INDEXED BY agents_capacity_queue_v2 WHERE ${capacityBlocked} LIMIT 1`;
const rosterPathKey = filename => process.platform === 'win32' ? filename.toLowerCase() : filename;

function rosterDirectoryEntries(directory) {
  try { return readdirSync(directory, { withFileTypes: true }); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}

function queryPeerCapacity(filename, sql) {
  let db;
  try {
    if (!lstatSync(filename).isFile()) return;
    db = new DatabaseSync(filename, { readOnly: true });
    // An older roster has no queue index until its own process opens it.
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='agents_capacity_queue_v2' AND type='index'").get()) return;
    return db.prepare(sql).get();
  } catch (error) {
    const sqliteCode = error.errcode & 255;
    if (sqliteCode === 5 || sqliteCode === 6) {
      throw Object.assign(error, { code: 'worker-capacity', reason: 'busy' });
    }
    if (error.code !== 'ENOENT' && sqliteCode !== 14) throw error;
  } finally { db?.close(); }
}

const peerCapacityHead = filename => queryPeerCapacity(filename, capacityHeadSql);
const peerHasCapacityBacklog = filename => Boolean(queryPeerCapacity(filename, capacityBlockedSql));
const retainedMessages = 20;
const inactiveObservation = `(json_extract(body,'$.state') IN ('completed','failed','cancelled')
  OR (json_extract(body,'$.lifetime')='persistent' AND json_extract(body,'$.state')='idle')
  OR json_extract(body,'$.task.state') IN ('completed','failed','cancelled'))`;

function rosterHasWork(db, monitorPid, { monitorHandover = false } = {}) {
  const leases = db.prepare('SELECT key,holder FROM leases WHERE expires>?').all(Date.now());
  const monitor = leases.find(lease => lease.key === 'idle-monitor');
  const ours = monitorPid && monitor && leases.some(lease => lease.key === 'idle-monitor:pid'
    && lease.holder.startsWith(`${monitor.holder}:${monitorPid}:`));
  const ownMonitorLease = lease => ours && (
    (['idle-monitor', 'idle-monitor:ready'].includes(lease.key) && lease.holder === monitor.holder)
    || (lease.key === 'idle-monitor:pid' && lease.holder.startsWith(`${monitor.holder}:${monitorPid}:`)));
  if (leases.some(lease => !(monitorHandover && monitorKeys.includes(lease.key)) && !ownMonitorLease(lease))) return true;
  return db.prepare(`SELECT
    EXISTS (SELECT 1 FROM agents
      WHERE coalesce(json_extract(body,'$.state'),'') NOT IN ('idle','completed','failed','cancelled')
        OR json_extract(body,'$.cleanupRosterTicket') IS NOT NULL
        OR json_extract(body,'$.worktreeMerge') IS NOT NULL
        OR json_extract(body,'$.task.preemption') IS NOT NULL
        ${monitorHandover ? "OR json_extract(body,'$.task.state') IN ('starting','running','awaiting_input','awaiting_report','delivery_pending','reconnecting')" : ''}
        OR EXISTS (SELECT 1 FROM json_each(body,'$.observation.questions')
          WHERE json_extract(value,'$.state')='pending')
        OR EXISTS (SELECT 1 FROM json_each(body,'$.task.reports')
          WHERE coalesce(json_extract(value,'$.delivery.state'),'') NOT IN ('delivered','blocked')))
    OR EXISTS (SELECT 1 FROM submissions WHERE state='pending'
      OR coalesce(json_extract(delivery,'$.state'),'${monitorHandover ? 'pending' : 'delivered'}') NOT IN ('delivered','blocked'))
    OR EXISTS (SELECT 1 FROM supplements WHERE status IN ('queued','sending','unknown'))
    OR EXISTS (SELECT 1 FROM team_board_routes WHERE status='pending') AS busy`).get().busy === 1;
}

/** Reclaim a bounded batch. Legacy conversion is explicit, offline and backed up. */
export function reclaimRosterPages(filename, { monitorPid, backupFile } = {}) {
  const unchanged = reason => ({ reclaimed: 0, reason });
  try {
    if (!lstatSync(filename).isFile()) return unchanged('roster-unavailable');
  } catch (error) {
    if (error.code === 'ENOENT') return unchanged('roster-unavailable');
    throw error;
  }
  const db = new DatabaseSync(filename);
  let rollbackJournal = false;
  try {
    db.exec('PRAGMA busy_timeout=0');
    if (backupFile) db.exec('PRAGMA locking_mode=EXCLUSIVE');
    const mode = db.prepare('PRAGMA auto_vacuum').get().auto_vacuum;
    const free = db.prepare('PRAGMA freelist_count').get().freelist_count;
    if (!free && !(mode === 0 && backupFile)) return unchanged('no-free-pages');
    if (mode !== 2) {
      if (!backupFile || mode !== 0) return unchanged('offline-conversion-required');
      db.exec('BEGIN EXCLUSIVE');
      if (rosterHasWork(db)) return unchanged('roster-active');
      db.exec('COMMIT');
      if (db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get().busy) return unchanged('database-busy');
      const originalJournal = db.prepare('PRAGMA journal_mode').get().journal_mode;
      if (originalJournal === 'wal') {
        if (db.prepare('PRAGMA journal_mode=DELETE').get().journal_mode !== 'delete') return unchanged('database-busy');
        rollbackJournal = true;
      }
      closeSync(openSync(backupFile, 'wx', 0o600));
      try {
        db.prepare('VACUUM INTO ?').run(backupFile);
        const backup = new DatabaseSync(backupFile, { readOnly: true });
        try {
          if (backup.prepare('PRAGMA quick_check').get().quick_check !== 'ok') throw new Error('Roster backup failed its integrity check.');
        } finally { backup.close(); }
        const verified = openSync(backupFile, 'r+');
        try { fsyncSync(verified); } finally { closeSync(verified); }
      } catch (error) {
        unlinkSync(backupFile);
        throw error;
      }
      const before = db.prepare('PRAGMA page_count').get().page_count;
      db.exec('PRAGMA auto_vacuum=INCREMENTAL; VACUUM');
      if (db.prepare('PRAGMA auto_vacuum').get().auto_vacuum !== 2
        || db.prepare('PRAGMA quick_check').get().quick_check !== 'ok') throw new Error('Roster conversion failed verification.');
      return { reclaimed: Math.max(0, before - db.prepare('PRAGMA page_count').get().page_count), converted: true };
    }
    // A reader pinned to uncheckpointed pages must finish before we start a
    // batch. A new reader is protected by SQLite's normal WAL snapshot rules.
    if (rosterHasWork(db, monitorPid)) return unchanged('roster-active');
    if (db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get().busy) return unchanged('database-busy');
    db.exec('BEGIN IMMEDIATE');
    if (rosterHasWork(db, monitorPid)) return unchanged('roster-active');
    const pages = db.prepare('PRAGMA freelist_count').get().freelist_count;
    if (!pages) return unchanged('no-free-pages');
    db.exec(`PRAGMA incremental_vacuum(${Math.min(pages, 128)})`);
    const remaining = db.prepare('PRAGMA freelist_count').get().freelist_count;
    db.exec('COMMIT');
    return { reclaimed: pages - remaining, remaining,
      checkpointPending: Boolean(db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get().busy) };
  } catch (error) {
    if ([5, 6].includes(error.errcode & 255)) return unchanged('database-busy');
    throw error;
  } finally {
    try {
      if (db.isTransaction) db.exec('ROLLBACK');
      if (rollbackJournal) db.exec('PRAGMA journal_mode=WAL');
    } finally { db.close(); }
  }
}

export function activeManagedRequestId(task) {
  const dispatch = task?.dispatches?.at(-1);
  const pendingCompact = dispatch?.compactSwitchFrom && task.compactSwitchGrantedRun !== dispatch.requestId;
  return task?.preemption?.requestId ?? (pendingCompact ? dispatch.compactSwitchFrom : dispatch?.requestId);
}

// A lost HTTP acknowledgement and its SQLite retry share the submissions primary key.
const managedQuestionId = (agentId, taskId, requestId, message) => 'submission-ask-' + createHash('sha256')
  .update(JSON.stringify([agentId, taskId, requestId, message])).digest('hex');

/** The id a stored ask or report carries once it is a question or report of its task. */
export const submissionRef = id => `submission:${id}`;
// A queued input key can observe its original round before dispatch binds the key.
// Binding the request later must agree with the wake snapshot taken at enqueue.
export function taskKeyWaitRound(mapping, input = false) {
  if (!input) return mapping?.taskId;
  const wakeTaskId = mapping?.baseline?.wake?.taskId;
  if (mapping?.taskId == null || mapping.taskId === wakeTaskId) return wakeTaskId;
}
/** The notice a stored ask or report carries; the same id every round has used. */
export const submissionNoticeId = id => `notice-${id}`;
/**
 * One predicate for a parent message this roster still owes a delivery. `state` stays
 * the absorb progress (pending → consumed), so a consumed row whose notice never landed
 * is still debt, and a row from before the notice column has NULL there and counts as
 * not yet delivered.
 */
const submissionDebtSql = (table = 'submissions') => `(${table}.state='pending'
  OR coalesce(json_extract(${table}.delivery,'$.state'),'pending') NOT IN ('delivered','blocked'))`;
const backgroundSubmissionDebt = `${submissionDebtSql('s')}
  AND NOT (s.state='consumed' AND coalesce(json_extract(s.delivery,'$.state'),'')='pull_ready')`;
const expiredQuestionSql = table => `(coalesce(json_extract(${table}.delivery,'$.state'),'')='blocked'
  AND coalesce(json_extract(${table}.delivery,'$.error.code'),'')='delivery-expired')`;
// Before pullAck, the CLI committed the same delivered notice in both tables.
// Resume only updated the submission row after moving away from that round.
const legacyPullReceiptSql = table => `${table}.kind='report' AND ${table}.final=1 AND ${table}.state='consumed'
  AND json_extract(${table}.delivery,'$.state')='delivered'
  AND json_type(${table}.delivery,'$.pullAck') IS NULL
  AND datetime(json_extract(${table}.delivery,'$.deliveredAt')) IS NOT NULL
  AND EXISTS (SELECT 1 FROM agents AS a JOIN owners AS o ON o.id=a.owner,
    json_each(a.body,'$.task.reports') AS r
    WHERE a.id=${table}.agent AND a.owner=${table}.owner
      AND json_extract(a.body,'$.ownerId')=${table}.owner
      AND json_extract(a.body,'$.task.taskId')=${table}.task
      AND json_extract(o.body,'$.ownerId')=${table}.owner
      AND (json_extract(o.body,'$.conversationId') IS NOT NULL
        OR json_extract(o.body,'$.nativeSessionId') IS NOT NULL
        OR json_extract(o.body,'$.threadId') IS NOT NULL
        OR json_extract(o.body,'$.source')='managed-cli')
      AND json_extract(r.value,'$.final')=1
      AND coalesce(json_extract(r.value,'$.taskId'),${table}.task)=${table}.task
      AND (json_extract(r.value,'$.sharedSubmission')=${table}.id
        OR json_extract(r.value,'$.id') IN (${table}.id,'submission:'||${table}.id))
      AND json_extract(r.value,'$.delivery.state')='delivered'
      AND json_extract(r.value,'$.delivery.id')=json_extract(${table}.delivery,'$.id')
      AND json_extract(r.value,'$.delivery.deliveredAt')=json_extract(${table}.delivery,'$.deliveredAt')
      AND coalesce(json_extract(r.value,'$.delivery.recipient'),${table}.owner)
        =coalesce(json_extract(${table}.delivery,'$.recipient'),${table}.owner))`;
const realFinalSql = table => `${table}.kind='report' AND ${table}.final=1 AND ${table}.state='consumed'
  AND json_extract(${table}.delivery,'$.state')='delivered'
  AND (json_extract(${table}.delivery,'$.pullAck.ownerId')=${table}.owner
    OR EXISTS (SELECT 1 FROM owners AS recipient WHERE recipient.id=${table}.owner AND (
      (json_extract(recipient.body,'$.threadId') IS NOT NULL AND (
        lower(json_extract(${table}.delivery,'$.receipt.threadId'))=lower(json_extract(recipient.body,'$.threadId'))
        OR (json_extract(${table}.delivery,'$.receiptOwnerId')=${table}.owner
          AND json_type(${table}.delivery,'$.receipt')='object')))
      OR (json_extract(recipient.body,'$.nativeSessionId') IS NOT NULL
        AND coalesce(json_extract(${table}.delivery,'$.receiptOwnerId'),${table}.owner)=${table}.owner
        AND json_extract(${table}.delivery,'$.receipt.stage') IN ('accepted','inserted')
        AND json_extract(${table}.delivery,'$.receipt.requestId') IS NOT NULL))))`;
const sameRecipientSql = (progress, final) => `${progress}.owner=${final}.owner
  AND ${progress}.agent=${final}.agent AND ${progress}.task=${final}.task
  AND coalesce(json_extract(${progress}.delivery,'$.recipient'),${progress}.owner)
    =coalesce(json_extract(${final}.delivery,'$.recipient'),${final}.owner)`;
export const isCancelledRound = record => record?.task?.cancelRequested === true
  || record?.task?.state === 'cancelled' || record?.state === 'cancelled';

const submissionFromRow = row => ({ id: row.id, ownerId: row.owner, agentId: row.agent, taskId: row.task,
  kind: row.kind, message: row.message, final: row.final === 1, created: row.created,
  // A row from before the notice column reads as a notice that has not been sent yet: its
  // identity is the one every round uses. A caller that writes it back still fences on the
  // null text it actually read.
  delivery: row.delivery ? JSON.parse(row.delivery)
    : { id: submissionNoticeId(row.id), state: 'pending', createdAt: row.created } });

// Keep each native question in first-seen order, even if a later observation removes it.
export function captureNativeQuestionHistory(record, previous) {
  const task = record?.task;
  if (!task?.taskId) return [];
  const prior = previous?.task?.taskId === task.taskId ? previous : undefined;
  const history = [];
  const seen = new Set();
  const add = question => {
    if (!question?.id || typeof question.id !== 'string' || question.id.startsWith('submission:') || seen.has(question.id)) return;
    seen.add(question.id);
    history.push({ id: question.id, message: question.message, ...(question.createdAt ? { createdAt: question.createdAt } : {}) });
  };
  for (const question of prior?.task?.nativeQuestions ?? []) add(question);
  for (const question of task.nativeQuestions ?? []) add(question);
  for (const question of prior?.observation?.questions ?? []) if (question.state === 'pending') add(question);
  for (const question of record.observation?.questions ?? []) if (question.state === 'pending') add(question);
  if (history.length) task.nativeQuestions = history;
  return history;
}

// A queued input as its callers read it. mode, the explicit-selection flag and the receipt
// are compatibility columns: a row written before they existed reads them as undefined, so
// the old target behaviour still applies and no reader mistakes silence for a choice.
const supplementFromRow = row => ({
  ...(row.priority ? { priority: row.priority } : {}),
  ...row,
  selection: row.selection ? JSON.parse(row.selection) : undefined,
  mode: row.mode ?? undefined,
  selectionExplicit: row.selectionExplicit === null || row.selectionExplicit === undefined ? undefined
    : row.selectionExplicit === 1 || row.selectionExplicit === '1' || row.selectionExplicit === true,
  receipt: row.receipt ? JSON.parse(row.receipt) : undefined,
});

// A final report seals its task, so a helper may not submit one while a question it
// asked is still open: the parent has not answered, or the answer was accepted but has
// not been written into the helper's conversation yet. DSH enforces this in its own
// host; Codex Desktop and the Claude CLI share this entry. Each text is the tool result
// the helper reads, so it says what to do next.
const QUESTION_UNANSWERED = 'Your parent has not answered your question yet, so this final report was not accepted and the task stays open. '
  + 'Finish whatever does not depend on the answer, then end this turn without a final report; a progress report (final omitted) is still accepted. '
  + 'The answer arrives in this conversation as a new message. Submit the final report after you have read it.';
const ANSWER_UNDELIVERED = '父级答复已就绪，请立即结束当前轮以接收续轮答复后再交 final。'
  + ' End this turn now, read and apply the next "Parent answer:" message, then submit your final report.';
const SUPPLEMENT_UNDELIVERED = 'This final report was declined because your parent has queued more input. '
  + 'End this turn to receive the next queued message in this conversation. Read and apply it before submitting a final report.';
const SUPPLEMENT_AFTER_FINAL = 'This task has already submitted its final report, so this input was not queued and was not sent. '
  + 'Wait for the final report to be delivered, then start a new task.';

// The caller owns the transaction and checkpoint.
export function writeDeliveredReceipts(db, record, retentionMs = 7 * 24 * 60 * 60 * 1000, retainKey) {
  const row = db.prepare('SELECT body FROM agents WHERE id=? AND owner=?').get(record.agentId, record.ownerId);
  if (!row) throw new Error('Cannot create a receipt for a missing agent.');
  const current = JSON.parse(row.body);
  if (current.task?.taskId !== record.task?.taskId) throw new Error('Task changed before cleanup.');
  const expiresAt = new Date(Date.now() + retentionMs).toISOString();
  const rounds = new Map();
  for (const row of db.prepare('SELECT body FROM agent_history WHERE agent=? ORDER BY seq DESC').all(record.agentId)) {
    const task = JSON.parse(row.body);
    if (task.taskId && !rounds.has(task.taskId)) rounds.set(task.taskId, task);
  }
  if (current.task?.taskId) rounds.set(current.task.taskId, current.task);
  const failures = new Map();
  for (const task of rounds.values()) {
    if (task.failure?.code) failures.set(task.failure.requestId ?? task.requestId, task.failure);
    for (const answer of task.answers ?? []) if (answer.undelivered && answer.answerId) failures.set(answer.answerId, { code: answer.undelivered });
    for (const dispatch of task.dispatches ?? []) if (dispatch.state === 'failed' && dispatch.accepted !== true && dispatch.requestId)
      if (!failures.has(dispatch.requestId)) {
        failures.set(dispatch.requestId, dispatch.failure ?? dispatch.error ?? { code: 'dispatch-failed' });
      }
  }
  for (const item of db.prepare("SELECT requestId,reason FROM supplements WHERE owner=? AND agent=? AND status='blocked'").all(record.ownerId, record.agentId))
    if (!failures.has(item.requestId)) failures.set(item.requestId, { code: item.reason ?? 'dispatch-failed' });
  const submissions = new Map();
  for (const item of db.prepare("SELECT id,task,delivery FROM submissions WHERE owner=? AND agent=? AND kind='report' AND final=1 ORDER BY rowid").all(record.ownerId, record.agentId)) {
    const delivery = item.delivery ? JSON.parse(item.delivery) : null;
    if (delivery?.state === 'delivered') submissions.set(item.task, { id: item.id, delivery });
  }
  const update = db.prepare(`UPDATE task_keys SET failureReason=?, failure=?, finalSubmissionId=?, deliveredAt=?, expiresAt=?, release=?,
    baseline=? WHERE key=? AND owner=? AND agent=?`);
  let retained = false;
  for (const key of db.prepare('SELECT * FROM task_keys WHERE owner=? AND agent=? AND expiresAt IS NULL').all(record.ownerId, record.agentId)) {
    const round = rounds.get(key.task);
    const failure = failures.get(key.request) ?? (key.request === round?.requestId ? round?.failure : undefined);
    const reason = failure?.code ?? key.failureReason;
    const roundReport = (rounds.get(key.task)?.reports ?? []).filter(item => item.final && item.delivery?.state === 'delivered' && item.id).at(-1);
    const report = submissions.get(key.task) ?? roundReport;
    if (!reason && !report) continue;
    const id = !reason && report ? (report.id.startsWith('submission:') ? report.id.slice(11) : report.id) : null;
    const releaseReport = report?.treeRelease ? report : roundReport;
    const release = !reason && releaseReport?.treeRelease ? JSON.stringify(releaseReport.treeRelease) : null;
    const pushed = id && (report.delivery.receipt || (!report.delivery.pullAck && report.delivery.attemptedAt));
    const pullAck = id && report.delivery.pullAck;
    const details = {
      ...(reason ? { failureName: current.name } : {}),
      ...(pushed ? { pushedFinal: true } : {}),
      // Keep the exact reader for an in-flight wait after cleanup removes the notice.
      ...(pullAck?.ownerId === record.ownerId ? { finalPullAck: pullAck } : {}),
    };
    const baseline = Object.keys(details).length
      ? JSON.stringify({ ...(key.baseline && JSON.parse(key.baseline)), ...details }) : key.baseline;
    update.run(reason ?? null, failure ? JSON.stringify(failure) : key.failure ?? null, id, id ? report.delivery.deliveredAt ?? null : null,
      expiresAt, release, baseline, key.key, record.ownerId, record.agentId);
    // The report text lives outside the name row, so cleanup does not take it early:
    // its entry lives exactly as long as the task receipt that names it.
    if (key.task) db.prepare(`UPDATE report_bodies SET expires=? WHERE agent=? AND task=?`)
      .run(expiresAt, record.agentId, key.task);
    retained = true;
  }
  db.prepare("UPDATE task_keys SET expiresAt=? WHERE owner=? AND agent=? AND expiresAt IS NULL AND json_type(baseline,'$.reportArchive')='object'")
    .run(expiresAt, record.ownerId, record.agentId);
  db.prepare('DELETE FROM task_keys WHERE owner=? AND agent=? AND expiresAt IS NULL AND key IS NOT ?')
    .run(record.ownerId, record.agentId, retainKey ?? null);
  return retained;
}

/** One small local database serializes overlapping MCP and recovery-worker calls. */
export class RosterStore {
  #readyIndexes = new Set();

  // Only fixed, parameterized statements on the monitor's hot path use this
  // connection-local cache. Every get/run still reads the current SQLite state.
  #pollStatements = new Map();

  #pollStatement(sql) {
    let statement = this.#pollStatements.get(sql);
    if (!statement) {
      statement = this.db.prepare(sql);
      this.#pollStatements.set(sql, statement);
    }
    return statement;
  }
  constructor(filename) {
    if (filename !== ':memory:') mkdirSync(path.dirname(filename), { recursive: true });
    // Canonical absolute location. Its hash is this roster's identity — a public
    // name for the database, never a credential.
    this.location = filename === ':memory:' ? ':memory:' : path.resolve(filename);
    this.db = new DatabaseSync(filename);
    this.db.exec('PRAGMA busy_timeout=5000');
    if (this.db.prepare('PRAGMA page_count').get().page_count === 0) {
      this.db.exec('PRAGMA auto_vacuum=INCREMENTAL');
    }
    // WAL with synchronous=NORMAL: a commit no longer flushes the disk; the WAL is
    // synced at each checkpoint. The roster stays consistent after a crash, and a
    // power loss can only roll back the last commits, which the next poll redoes.
    // FULL flushed on every lease take and release, dozens of times a second.
    this.db.exec(`PRAGMA busy_timeout=5000; PRAGMA secure_delete=ON; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;
      CREATE TABLE IF NOT EXISTS owners (id TEXT PRIMARY KEY, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS agents (id TEXT PRIMARY KEY, owner TEXT NOT NULL, name TEXT NOT NULL, body TEXT NOT NULL, UNIQUE(owner,name));

      -- Child discovery only needs the identity and recency; the full child record
      -- comes from the per-record cache unless another connection changed it.
      CREATE INDEX IF NOT EXISTS agents_parent_v2 ON agents(
        json_extract(body,'$.parentAgentId'),name,json_extract(body,'$.updatedAt'));

      -- The monitor needs the record's own retry time without opening its body.
      -- A separate expression index lets an unchanged deployment add the column in
      -- place; old builds keep using agents_lifecycle and simply ignore this one.
      CREATE INDEX IF NOT EXISTS agents_lifecycle_v2 ON agents(
        json_extract(body,'$.sessionId'),json_extract(body,'$.state'),json_extract(body,'$.closed'),
        json_extract(body,'$.callbackBlocked'),json_extract(body,'$.sleep'),json_extract(body,'$.task.taskId'),
        json_extract(body,'$.task.reports'),json_extract(body,'$.task.cancelRequested'),
        json_extract(body,'$.task.cancelVerified'),json_extract(body,'$.task.cancelTreeSettled'),
        json_extract(body,'$.nextAttemptAt'),id,owner,name);
      -- Finding a Codex child by its thread filters on target; without an index that
      -- reads every body. One small value, maintained on write.
      CREATE INDEX IF NOT EXISTS agents_target ON agents(json_extract(body,'$.target'));
      CREATE INDEX IF NOT EXISTS agents_auto_cleanup_pending ON agents(id)
        WHERE json_extract(body,'$.task.autoCleanupPending')=1;
      CREATE INDEX IF NOT EXISTS agents_capacity_queue_v2 ON agents(
        ${capacityPriority},${capacityOrder},id,${capacityRequest}) WHERE ${capacityWaiting};
      DROP INDEX IF EXISTS agents_capacity_queue;
      CREATE TABLE IF NOT EXISTS leases (key TEXT PRIMARY KEY, holder TEXT NOT NULL, expires INTEGER NOT NULL);
      -- Rounds a listening session wait will claim itself. While a row is live, the
      -- monitor leaves that round's new notices for the wait instead of also pushing
      -- them into the session. Rows expire on their own if the wait process dies.
      CREATE TABLE IF NOT EXISTS wait_holds (agent TEXT NOT NULL, task TEXT NOT NULL, holder TEXT NOT NULL,
        expires INTEGER NOT NULL, since INTEGER, PRIMARY KEY (agent, task, holder)) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS wait_continuations (key TEXT PRIMARY KEY, scope TEXT NOT NULL, body TEXT NOT NULL,
        expires INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS wait_continuations_expiry ON wait_continuations(expires);
      CREATE TABLE IF NOT EXISTS supplements (requestId TEXT PRIMARY KEY, owner TEXT NOT NULL, agent TEXT NOT NULL, session TEXT NOT NULL, task TEXT NOT NULL, message TEXT NOT NULL, status TEXT NOT NULL, reason TEXT, created TEXT NOT NULL, selection TEXT, mode TEXT, selectionExplicit INTEGER, receipt TEXT);
      CREATE TABLE IF NOT EXISTS backend_state (agent TEXT PRIMARY KEY, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS submissions (id TEXT PRIMARY KEY, owner TEXT NOT NULL, agent TEXT NOT NULL,
        task TEXT NOT NULL, kind TEXT NOT NULL, message TEXT NOT NULL, final INTEGER NOT NULL,
        created TEXT NOT NULL, state TEXT NOT NULL, consumed TEXT, delivery TEXT);
      CREATE INDEX IF NOT EXISTS submissions_pending ON submissions(agent,task) WHERE state='pending';
      CREATE INDEX IF NOT EXISTS submissions_by_task ON submissions(agent,task);
      -- The exact original report text, outside the notification queue and the name
      -- body. A wait event can therefore give a stable page entry without a second
      -- copy ever entering a summary. Rows survive once-name cleanup until the task
      -- receipt's own retention ends; see writeDeliveredReceipts.
      CREATE TABLE IF NOT EXISTS report_bodies (agent TEXT NOT NULL, task TEXT NOT NULL,
        submission TEXT NOT NULL, owner TEXT NOT NULL, body TEXT NOT NULL, encoding TEXT NOT NULL DEFAULT 'plain',
        created TEXT NOT NULL, expires TEXT, PRIMARY KEY(agent, task, submission));
      CREATE TABLE IF NOT EXISTS agent_history (agent TEXT NOT NULL, seq INTEGER NOT NULL, body TEXT NOT NULL,
        PRIMARY KEY (agent, seq)) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS task_keys (key TEXT PRIMARY KEY, owner TEXT NOT NULL, agent TEXT NOT NULL,
        request TEXT NOT NULL, task TEXT, finalSubmissionId TEXT, deliveredAt TEXT, expiresAt TEXT,
        UNIQUE(owner,request));
      CREATE INDEX IF NOT EXISTS task_keys_expiry ON task_keys(expiresAt) WHERE expiresAt IS NOT NULL;
      CREATE TABLE IF NOT EXISTS team_board_messages (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        rootOwner TEXT NOT NULL,
        author TEXT NOT NULL,
        authorAgentId TEXT,
        text TEXT NOT NULL,
        mentions TEXT NOT NULL DEFAULT '[]',
        routed TEXT NOT NULL DEFAULT '[]',
        createdAt TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS team_board_by_owner ON team_board_messages(rootOwner, seq);
      CREATE TABLE IF NOT EXISTS team_board_routes (
        rootOwner TEXT NOT NULL, seq INTEGER NOT NULL, targetAgent TEXT NOT NULL,
        taskId TEXT, requestId TEXT NOT NULL, urgent INTEGER NOT NULL, status TEXT NOT NULL,
        body TEXT NOT NULL, PRIMARY KEY(rootOwner,seq,targetAgent), UNIQUE(requestId)
      );
      CREATE INDEX IF NOT EXISTS team_board_routes_target ON team_board_routes(targetAgent,status,urgent,seq);
      CREATE TABLE IF NOT EXISTS team_board_peer_pairs (
        rootOwner TEXT NOT NULL, firstAgent TEXT NOT NULL, secondAgent TEXT NOT NULL,
        lastAuthorId TEXT NOT NULL, rounds INTEGER NOT NULL,
        PRIMARY KEY(rootOwner,firstAgent,secondAgent)
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS team_board_peer_second ON team_board_peer_pairs(rootOwner,secondAgent);
      CREATE TABLE IF NOT EXISTS team_agent_stubs (
        agentId TEXT PRIMARY KEY,
        rootOwner TEXT NOT NULL,
        owner TEXT NOT NULL,
        name TEXT NOT NULL,
        agentPath TEXT NOT NULL,
        parentAgentId TEXT,
        target TEXT NOT NULL,
        workspace TEXT,
        resumeSessionId TEXT,
        model TEXT,
        lastTaskSummary TEXT,
        closedAt TEXT NOT NULL,
        expiresAt TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS team_stubs_by_root ON team_agent_stubs(rootOwner, name);
      CREATE INDEX IF NOT EXISTS team_stubs_parent ON team_agent_stubs(parentAgentId);
      CREATE INDEX IF NOT EXISTS team_stubs_expiry ON team_agent_stubs(expiresAt);`);
    // Single-connection caches. They only ever skip work whose result is already
    // known here; every entry is dropped by any write this connection makes to the
    // same row, and projections are keyed by PRAGMA data_version so a commit from
    // the Codex side (which can hold this roster open at the same time) invalidates
    // them. A fresh process starts with empty caches, so the first save of a record
    // is always a real write.
    this.bodies = new BodyCache();
    this.projections = new Map();
    this.scans = new Map();
    this.woken = new Set();
    this.settled = 0;
    // Rows this connection changed in tables no agent body or sweep reads (leases,
    // submissions). The body cache and the sweep ignore them; see agentChanges().
    this.quiet = 0;
    this.addTextColumn('supplements', 'selection');
    // The request mode, whether this call explicitly chose a model, and the receipt the
    // scheduler wrote for it. NULL on every row from an older build: the old target
    // behaviour stands and inspect shows the fields as unknown.
    this.addTextColumn('supplements', 'mode');
    this.addTextColumn('supplements', 'selectionExplicit', 'INTEGER');
    this.addTextColumn('supplements', 'receipt');
    this.addTextColumn('supplements', 'priority');
    this.addTextColumn('supplements', 'handoffRequest');
    // A roster from an older build carries neither column. Both are plain data, and NULL
    // keeps its rows valid: a row with no notice yet counts as not delivered.
    this.addTextColumn('submissions', 'consumed');
    this.addTextColumn('submissions', 'delivery');
    this.addTextColumn('task_keys', 'baseline');
    this.addTextColumn('task_keys', 'failureReason');
    this.addTextColumn('task_keys', 'failure');
    this.addTextColumn('task_keys', 'waitFailureClaimed', 'INTEGER');
    this.addTextColumn('wait_holds', 'since', 'INTEGER');
    this.addTextColumn('task_keys', 'release');
    this.addTextColumn('submissions', 'callbackRequest');
    this.addTextColumn('report_bodies', 'encoding');
    this.addTextColumn('team_agent_stubs', 'settings');
    this.addTextColumn('team_board_messages', 'urgent', 'INTEGER');
    this.addTextColumn('team_board_messages', 'authorTaskId');
    this.addTextColumn('team_board_messages', 'authorRequestId');
    // Only now can the debt index name the notice column. A roster from an older build
    // gains that column on the line above; a new one created it with the table.
    this.db.exec(`CREATE INDEX IF NOT EXISTS submissions_debt ON submissions(agent, task)
      WHERE state='pending' OR coalesce(json_extract(delivery,'$.state'),'pending') NOT IN ('delivered','blocked')`);
    this.migrateHistory();
    this.trimStoredObservationMessages();
    this.keepMembersByDefault();
    ensureLegacyIndexes(this.db);
    this.#ensureReportBodiesExpiryIndex();
    this.#ensureSupplementsByAgentIndex();
  }

  #ensureReportBodiesExpiryIndex() {
    return this.#ensureOptionalIndex('report_bodies_expiry', 'report_bodies(expires) WHERE expires IS NOT NULL');
  }

  #ensureSupplementsByAgentIndex() {
    return this.#ensureOptionalIndex('supplements_by_agent', 'supplements(agent)');
  }

  #ensureOptionalIndex(name, definition) {
    if (this.#readyIndexes.has(name)) return true;
    if (this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='index' AND name=?").get(name)) {
      this.#readyIndexes.add(name);
      return true;
    }
    if (this.db.isTransaction) return false;

    // Existing WAL readers can open while another connection holds a write lock.
    // Defer the optional index until a later call can build it without waiting.
    this.db.exec('PRAGMA busy_timeout=0');
    try {
      this.db.exec(`CREATE INDEX IF NOT EXISTS ${name} ON ${definition}`);
      this.#readyIndexes.add(name);
      return true;
    } catch (error) {
      if ([5, 6].includes((error?.errcode ?? 0) & 255)) return false;
      throw error;
    } finally {
      this.db.exec('PRAGMA busy_timeout=5000');
    }
  }

  // Members used to be one-shot unless created persistent. Members listed when the
  // default changed keep running as persistent; closing ones finish their cleanup.
  keepMembersByDefault() {
    if (this.db.prepare("SELECT 1 FROM schema_meta WHERE key='members-persistent-default'").get()) return;
    this.db.exec(`BEGIN IMMEDIATE;
      UPDATE agents SET body=json_remove(json_set(body,'$.lifetime','persistent'),
          '$.task.autoCleanupPending','$.task.autoCleanupHeld')
      WHERE NOT EXISTS (SELECT 1 FROM schema_meta WHERE key='members-persistent-default')
        AND coalesce(json_extract(body,'$.lifetime'),'') <> 'persistent'
        AND coalesce(json_extract(body,'$.closed'),0) = 0
        AND coalesce(json_extract(body,'$.state'),'') NOT IN ('cleaning','cleanup_failed');
      INSERT OR IGNORE INTO schema_meta(key,value) VALUES('members-persistent-default','1');
      COMMIT;`);
  }

  trimStoredObservationMessages() {
    if (this.db.prepare("SELECT 1 FROM schema_meta WHERE key='observation-message-retention'").get()) return;
    this.db.exec(`BEGIN IMMEDIATE;
      UPDATE agents SET body=json_set(body,'$.observation.messages',json((
        SELECT json_group_array(json(message)) FROM (
          SELECT agents.body -> ('$.observation.messages[' || key || ']') AS message
          FROM json_each(agents.body,'$.observation.messages')
          WHERE key >= json_array_length(agents.body,'$.observation.messages')-${retainedMessages} ORDER BY key
        ))))
      WHERE NOT EXISTS (SELECT 1 FROM schema_meta WHERE key='observation-message-retention')
        AND ${inactiveObservation} AND json_array_length(body,'$.observation.messages')>${retainedMessages};
      INSERT OR IGNORE INTO schema_meta(key,value) VALUES('observation-message-retention','1');
      COMMIT;`);
  }

  capacityQueueHead() {
    return this.#pollStatement(capacityHeadSql).get();
  }

  peerRosterFiles(configFile) {
    if (!configFile || this.location === ':memory:') return [];
    const configDirectory = path.dirname(path.resolve(configFile));
    const stateDirectory = path.join(configDirectory, 'state');
    const profilesDirectory = path.join(stateDirectory, 'profiles');
    const ours = rosterPathKey(this.location);
    const home = path.dirname(ours);
    const baseRoster = path.join(stateDirectory, 'roster.sqlite');
    if (ours !== rosterPathKey(baseRoster)
        && (path.dirname(home) !== rosterPathKey(profilesDirectory) || path.basename(ours) !== 'roster.sqlite')) return [];

    const profiles = rosterDirectoryEntries(path.join(configDirectory, 'profiles'));
    // A retired profile may leave its roster behind. Use its current registration
    // when available, with state discovery for installations predating it.
    const registered = profiles && new Set(profiles.filter(entry => entry.isFile())
      .map(entry => rosterPathKey(entry.name)));
    const peers = [baseRoster];
    for (const entry of rosterDirectoryEntries(profilesDirectory) ?? []) {
      if (entry.isDirectory() && (!registered || registered.has(rosterPathKey(entry.name + '.json')))) {
        peers.push(path.join(profilesDirectory, entry.name, 'roster.sqlite'));
      }
    }
    return peers.filter(filename => rosterPathKey(filename) !== ours);
  }

  hasCapacityBacklog(configFile) {
    if (this.db.prepare(capacityBlockedSql).get()) return true;
    for (const filename of this.peerRosterFiles(configFile)) {
      if (peerHasCapacityBacklog(filename)) return true;
    }
    return false;
  }

  canStartQueuedWorker(agentId, requestId, configFile) {
    if (!this.hasCapacityBacklog(configFile)) return true;
    const head = this.capacityQueueHead();
    if (head && (head.agentId !== agentId || head.requestId !== requestId)) return false;
    if (!head || !configFile || this.location === ':memory:') return true;

    const ours = rosterPathKey(this.location);
    for (const filename of this.peerRosterFiles(configFile)) {
      const key = rosterPathKey(filename);
      const peer = peerCapacityHead(filename);
      if (peer && (peer.priorityRank < head.priorityRank || (peer.priorityRank === head.priorityRank
          && (peer.queuedOrder < head.queuedOrder || (peer.queuedOrder === head.queuedOrder && key < ours))))) return false;
    }
    return true;
  }

  queuedWorkerCount() {
    return this.db.prepare(`SELECT count(*) AS count FROM agents INDEXED BY agents_capacity_queue_v2 WHERE ${capacityWaiting}`).get().count;
  }

  nextCapacityOrder() {
    // Wall-clock microseconds compare across rosters. Bind as an integer so the
    // TEXT column never stores scientific notation that CAST would truncate.
    const enqueuedAt = BigInt(Math.floor((performance.timeOrigin + performance.now()) * 1000));
    return this.db.prepare(`INSERT INTO schema_meta(key,value) VALUES ('capacity-order', ?)
      ON CONFLICT(key) DO UPDATE SET value=max(CAST(schema_meta.value AS INTEGER)+1,CAST(excluded.value AS INTEGER))
      RETURNING CAST(value AS INTEGER) AS orderNumber`)
      .get(enqueuedAt).orderNumber;
  }

  setTeamPriority(expectedIds, select, priority) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.assertIntakeOpen();
      const members = select();
      const ids = new Set(expectedIds);
      if (members.length !== ids.size || members.some(member => !ids.has(member.agentId))) {
        throw handoverError('agent-busy', 'The managed subtree changed. Try the priority update again.');
      }
      for (const member of members) {
        member.manualPriority = priority;
        member.priority = priority;
        if (member.task && !closedRoundStates.has(member.state) && !closedRoundStates.has(member.task.state)) {
          member.task.priority = priority;
          for (const dispatch of member.task.dispatches ?? []) {
            if (dispatch.accepted || !['queued', 'sending', 'retrying'].includes(dispatch.state)) continue;
            dispatch.priority = priority;
            if (dispatch.error?.code === 'worker-capacity') delete dispatch.nextAttemptAt;
          }
        }
        if (!this.save(member)) throw handoverError('agent-busy', 'The managed task changed. Try the priority update again.');
        this.db.prepare(`UPDATE supplements SET priority=? WHERE agent=? AND task=?
          AND status IN ('queued','sending','unknown')`).run(priority, member.agentId, member.task?.taskId ?? null);
      }
      this.db.exec('COMMIT');
      return members;
    } catch (error) {
      this.db.exec('ROLLBACK');
      for (const id of expectedIds) this.touched(id);
      throw error;
    }
  }

  /**
   * Add optional data to an existing roster. NULL keeps old queue rows valid.
   * A submission needs its own delivery state only when its task no longer owns it.
   */
  addTextColumn(table, column, type = 'TEXT') {
    const exists = () => this.db.prepare('SELECT 1 FROM pragma_table_info(?) WHERE name=?').get(table, column);
    // New rosters already have the column; keep that path free of a write lock.
    if (exists()) return;
    // Claude's worker and a Codex stdio server can open the same roster at once.
    // Both may see the old table; serialize the recheck and ALTER, and recheck
    // inside the lock so the loser does not hit "duplicate column name".
    this.db.exec('PRAGMA busy_timeout=30000');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (!exists()) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    } finally {
      this.db.exec('PRAGMA busy_timeout=5000');
    }
  }

  /**
   * Task history used to ride inside the agent body, where every poll rewrite also
   * rewrote it: 32MB of a 54MB roster, ~60% of each save. It moves to its own table
   * and the body keeps an empty array, so a build from before this change still
   * opens the migrated roster and simply sees no earlier tasks.
   *
   * Idempotent: the marker is written in the same transaction as the move, so an
   * interrupted run rolls back whole and a finished run never repeats. Rolling back
   * means restoring the array into each body and deleting the marker row.
   */
  migrateHistory() {
    const done = this.db.prepare("SELECT value FROM schema_meta WHERE key='agent-history-table-v1'").get();
    if (done) return;
    if (!this.db.prepare("SELECT 1 FROM agents WHERE json_array_length(body,'$.history')>0 LIMIT 1").get()) return;
    // A deployment migration can find another process holding the write lock; it
    // gets 30 seconds instead of the 5 a normal statement waits, and the old limit is
    // restored whatever happens. A migration that still cannot run throws: this store
    // must never serve a body whose history was left behind.
    this.db.exec('PRAGMA busy_timeout=30000');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const rows = this.db.prepare(`SELECT id, json_extract(body,'$.history') AS body FROM agents
        WHERE json_type(json_extract(body,'$.history'))='array'`).all();
      const insert = this.db.prepare('INSERT OR IGNORE INTO agent_history(agent,seq,body) VALUES (?,?,?)');
      const clear = this.db.prepare("UPDATE agents SET body=json_set(body,'$.history',json('[]')) WHERE id=?");
      for (const row of rows) {
        const items = JSON.parse(row.body ?? '[]');
        if (!Array.isArray(items) || !items.length) continue;
        items.forEach((item, index) => insert.run(row.id, index, JSON.stringify(item)));
        clear.run(row.id);
        this.bodies.delete(row.id);
      }
      this.db.prepare("INSERT OR REPLACE INTO schema_meta(key,value) VALUES ('agent-history-table-v1',?)")
        .run(new Date().toISOString());
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    } finally {
      this.db.exec('PRAGMA busy_timeout=5000');
    }
  }

  owner(id) { const row = this.db.prepare('SELECT body FROM owners WHERE id=?').get(id); return row ? JSON.parse(row.body) : undefined; }
  listOwners() {
    return this.db.prepare('SELECT body FROM owners').all().map(row => {
      try { return JSON.parse(row.body); } catch { return null; }
    }).filter(Boolean);
  }
  saveOwner(owner) {
    let saved = this.owner(owner.ownerId);
    if (!saved) {
      this.db.prepare('INSERT OR IGNORE INTO owners(id,body) VALUES (?,?)').run(owner.ownerId, JSON.stringify(owner));
      saved = this.owner(owner.ownerId);
    }
    // All sources bind one owner to one chat/session/conversation and one project.
    const sameCaller = (saved.threadId ?? null) === (owner.threadId ?? null)
      && (saved.nativeSessionId ?? null) === (owner.nativeSessionId ?? null)
      && (saved.conversationId ?? null) === (owner.conversationId ?? null);
    if (!sameCaller || saved.workspace !== owner.workspace) throw new Error('This chat is already bound to another project.');
    return saved;
  }
  /** Bind an owner to its team once; returns the team the owner holds afterwards. */
  bindOwnerTeam(id, team) {
    this.db.prepare("UPDATE owners SET body=json_set(body,'$.team',json(?)) WHERE id=? AND json_type(body,'$.team') IS NULL")
      .run(JSON.stringify(team), id);
    return this.owner(id)?.team;
  }
  /** A restarted session keeps its owner; only the way to reach it moves. */
  rebindOwner(id, binding) {
    this.db.prepare("UPDATE owners SET body=json_set(body,'$.pid',?,'$.binding',json(?)) WHERE id=?").run(binding.pid, JSON.stringify(binding), id);
  }
  #readTurns = new WeakMap();
  // The roster revision at which each record was read from, or written back to, the
  // database. Only a body that is exactly the row at that revision gets a stamp.
  #bodyStamps = new WeakMap();
  /**
   * Is this in-memory record still exactly the stored row? True only for a record
   * this store read (or wrote and got back verbatim) at the current revision, so a
   * caller can skip a re-read without missing any later write to the row.
   */
  isCurrentBody(record) {
    const stamp = record && typeof record === 'object' ? this.#bodyStamps.get(record) : undefined;
    return Boolean(stamp) && stamp.version === this.dataVersion() && stamp.changed === this.agentChanges();
  }

  #syncSavedParent(record, parentSnapshot, savedParent, preserveDbParent, savedUpdatedAt) {
    if (savedParent === null) delete record.parentAgentId;
    else if (preserveDbParent) record.parentAgentId = savedParent;
    record.parentBaseline = savedParent;

    if (preserveDbParent && hasParentBaseline(parentSnapshot)
        && (parentSnapshot.parentAgentId ?? null) === parentSnapshot.parentBaseline) {
      if (savedParent === null) delete parentSnapshot.parentAgentId;
      else parentSnapshot.parentAgentId = savedParent;
      parentSnapshot.parentBaseline = savedParent;
      if (savedUpdatedAt == null) delete parentSnapshot.updatedAt;
      else parentSnapshot.updatedAt = savedUpdatedAt;
    }
  }

  #parseAgentBody(body) {
    const record = JSON.parse(body);
    delete record.timeout;
    delete record.turnTimeoutMs;
    delete record.turnTimeoutMinutes;
    if (record.task) {
      delete record.task.timeout;
      delete record.task.turnTimeoutMs;
      delete record.task.turnTimeoutMinutes;
      for (const dispatch of record.task.dispatches ?? []) {
        delete dispatch.timeout;
        delete dispatch.timeoutMs;
        delete dispatch.timeoutMinutes;
      }
    }
    record.parentBaseline = record.parentAgentId ?? null;
    return record;
  }

  #readAgent(body) {
    const record = this.#parseAgentBody(body);
    this.#hideExpiredQuestions(record);
    this.#readTurns.set(record, turnOf(record));
    return record;
  }

  get(id) {
    const stamp = this.#pollStatement('SELECT data_version AS version,total_changes() AS writes FROM pragma_data_version').get();
    const version = stamp.version, changed = stamp.writes - this.quiet;
    const cached = this.bodies.get(id);
    // A poll reads the same row several times (parent, delivery, tree and public
    // result). Reuse its exact text until another connection commits, this store
    // touches the row, or a statement bypasses save() on this connection. Lease and
    // submission writes do not count: a poll takes and releases a lease every time.
    if (cached?.version === version && cached.changed === changed) {
      const hit = this.#readAgent(cached.text);
      this.#bodyStamps.set(hit, { version, changed });
      return hit;
    }
    const row = this.#pollStatement('SELECT body FROM agents WHERE id=?').get(id);
    if (!row) {
      this.bodies.delete(id);
      return undefined;
    }
    const record = this.#readAgent(row.body);
    this.#bodyStamps.set(record, { version, changed });
    // Remember the exact text so save() can spot an unchanged record without a
    // second trip through SQLite or a second serialisation.
    this.bodies.set(id, { text: row.body, version, changed });
    return record;
  }
  /** Earlier tasks of one name, oldest first. Never part of the body any more. */
  historyFor(agentId, { limit = 0, offset = 0 } = {}) {
    return readTransaction(this.db, () => {
      const rows = limit > 0
        ? this.db.prepare('SELECT agent,seq,body FROM agent_history WHERE agent=? ORDER BY seq DESC LIMIT ? OFFSET ?').all(agentId, limit, offset).reverse()
        : this.db.prepare('SELECT agent,seq,body FROM agent_history WHERE agent=? ORDER BY seq').all(agentId);
      return rows.map(row => JSON.parse(originalRosterBody(this.db, 'agent_history', row)));
    });
  }
  historyCount(agentId) {
    return this.db.prepare('SELECT count(*) AS count FROM agent_history WHERE agent=?').get(agentId).count;
  }
  /** Append-only: an earlier task is never rewritten by a later poll. */
  pruneExpiredTaskKeys() {
    this.#ensureReportBodiesExpiryIndex();
    this.#ensureSupplementsByAgentIndex();
    const at = new Date().toISOString();
    this.db.prepare('DELETE FROM task_keys WHERE expiresAt IS NOT NULL AND expiresAt<=?').run(at);
    this.db.prepare('DELETE FROM report_bodies WHERE expires IS NOT NULL AND expires<=?').run(at);
    this.db.prepare('DELETE FROM team_agent_stubs WHERE expiresAt<=?').run(at);
  }
  saveTaskKey(ownerId, agentId, requestId, taskId = null, { wakeTaskId } = {}) {
    this.#ensureReportBodiesExpiryIndex();
    // A savepoint also composes with the dispatch transaction that called us.
    this.db.exec('SAVEPOINT task_key_write');
    try {
      this.pruneExpiredTaskKeys();
      if (!this.waitCursorKey()) {
        this.db.prepare("INSERT OR IGNORE INTO schema_meta(key,value) VALUES ('wait-cursor-key',?)").run(randomUUID());
      }
      let row = this.db.prepare('SELECT * FROM task_keys WHERE owner=? AND request=?').get(ownerId, requestId);
      if (row && (row.agent !== agentId || (row.task !== null && taskId != null && row.task !== taskId)))
        throw new Error('Task key cannot be rebound to another task.');
      if (!row || (row.task === null && taskId != null)) {
        const recorded = row?.baseline ? JSON.parse(row.baseline) : undefined;
        let baseline;
        if (taskId != null || (!row && wakeTaskId != null)) {
          const body = this.db.prepare('SELECT body FROM agents WHERE id=? AND owner=?').get(agentId, ownerId);
          const record = body ? this.#parseAgentBody(body.body) : undefined;
          const questions = record ? captureNativeQuestionHistory(record) : [];
          const countSubmissions = this.db.prepare('SELECT count(*) AS n FROM submissions WHERE agent=? AND task=?');
          if (taskId != null) {
            const task = record?.task?.taskId === taskId ? record.task : undefined;
            const primary = task?.requestId === requestId;
            baseline = {
              count: primary ? 0 : countSubmissions.get(agentId, taskId).n,
              reportCount: primary ? 0 : (task?.reports ?? []).filter(report => !report.failure && !report.id?.startsWith('submission:')).length,
              nativeCount: primary ? 0 : questions.length,
            };
          }
          if (recorded?.wake) {
            baseline = { ...baseline, wake: recorded.wake };
          } else if (!row && wakeTaskId != null && record?.task?.taskId === wakeTaskId) {
            const reports = record.task.reports ?? [];
            baseline = { ...baseline, wake: {
              taskId: wakeTaskId,
              count: countSubmissions.get(agentId, wakeTaskId).n,
              nativeCount: questions.length,
              reportCount: reports.filter(report => !report.failure && !report.sharedSubmission && !report.id?.startsWith('submission:')).length,
            } };
          }
        }
        const encoded = baseline ? JSON.stringify(baseline) : null;
        if (!row) {
          this.db.prepare('INSERT INTO task_keys(key,owner,agent,request,task,baseline) VALUES (?,?,?,?,?,?)')
            .run(randomUUID(), ownerId, agentId, requestId, taskId, encoded);
          row = this.db.prepare('SELECT * FROM task_keys WHERE owner=? AND request=?').get(ownerId, requestId);
        } else {
          this.db.prepare('UPDATE task_keys SET task=?,baseline=? WHERE key=? AND task IS NULL').run(taskId, encoded, row.key);
        }
      }
      this.db.exec('RELEASE task_key_write');
      return row.key;
    } catch (error) {
      this.db.exec('ROLLBACK TO task_key_write');
      this.db.exec('RELEASE task_key_write');
      throw error;
    }
  }
  // Persist an answer intent and its task key as one fenced write.
  saveAnswerWithTaskKey(record, requestId) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const current = this.get(record.agentId);
      const answer = record.task.answers?.find(item => item.answerId === requestId);
      const prior = current?.task?.answers?.find(item => item.answerId === requestId);
      const expired = this.expiredQuestionIds(current);
      if (!this.stillCurrentTurn(record) || (!prior && (answer?.questionIdsSeen ?? []).some(id => expired.has(id)))) {
        this.db.exec('ROLLBACK');
        return false;
      }
      const saved = this.save(record, { dispatch: true });
      if (!saved) { this.db.exec('ROLLBACK'); this.touched(record.agentId); return false; }
      this.saveTaskKey(record.ownerId, record.agentId, requestId, record.task.taskId, { wakeTaskId: record.task.taskId });
      this.db.exec('COMMIT');
      return true;
    } catch (error) {
      this.db.exec('ROLLBACK');
      this.touched(record.agentId);
      throw error;
    }
  }

  #queuedParentAnswers(record) {
    if (!record?.task || record.closed || record.task.cancelRequested || record.task.preemption
        || ['completed', 'failed', 'cancelled'].some(state => state === record.state || state === record.task.state)
        || this.hasFinalNotice(record.agentId, record.task.taskId)
        || record.task.reports?.some(report => report.final)) return [];
    const dispatches = record.task.dispatches ?? [];
    return (record.task.answers ?? []).filter(answer => {
      if (!answer.answerId || !answer.questionIds?.length || typeof answer.continuation !== 'string'
          || answer.dispatched || answer.undelivered || answer.nativeAnswered) return false;
      if (dispatches.some(dispatch => dispatch.requestId === answer.answerId
          || (dispatch.kind === 'answer' && dispatch.answerIds?.some(id => answer.questionIds.includes(id))))) return false;
      const supplement = this.supplement(answer.answerId);
      const created = supplement?.created ?? answer.created;
      return !(Date.now() - Date.parse(created) >= 6 * 60 * 60 * 1000)
        && (!supplement || (supplement.status === 'queued' && supplement.agent === record.agentId
          && supplement.task === record.task.taskId && supplement.owner === record.ownerId
          && supplement.session === record.sessionId));
    });
  }

  claimNativeAnswer(record, requestId, answerIntentIds) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const current = this.get(record.agentId);
      const ready = new Set(this.#queuedParentAnswers(current).map(answer => answer.answerId));
      const dispatch = record.task?.dispatches?.find(item => item.requestId === requestId);
      const expectedTurn = this.#readTurns.get(record) ?? turnOf(record);
      const saved = this.#hasTurn(record, expectedTurn) && dispatch?.kind === 'answer' && dispatch.state === 'sending'
        && answerIntentIds.length > 0 && answerIntentIds.every(id => ready.has(id))
        && this.save(record, { dispatch: true });
      this.db.exec(saved ? 'COMMIT' : 'ROLLBACK');
      return Boolean(saved);
    } catch (error) {
      this.db.exec('ROLLBACK');
      this.touched(record.agentId);
      throw error;
    }
  }

  managedWaitRecord(binding) {
    const record = this.get(binding.agentId);
    if (record && !record.closed && record.ownerId === binding.ownerId && record.task?.taskId === binding.taskId
        && activeManagedRequestId(record.task) === binding.requestId && !isCancelledRound(record)
        && !closedRoundStates.has(record.state)) return record;
  }

  readsManagedWaitReceipt(mapping, caller) {
    const ack = mapping?.baseline?.finalPullAck;
    const { ownerId, callerAgentId, callerTaskId, callerRequestId } = caller;
    return Boolean(mapping?.receipt?.finalSubmissionId && mapping.agentId && mapping.taskId && mapping.requestId
      && mapping.ownerId === ownerId && ack?.ownerId === ownerId
      && callerAgentId && ack.callerAgentId === callerAgentId
      && callerTaskId && ack.callerTaskId === callerTaskId
      && callerRequestId && ack.callerRequestId === callerRequestId
      && !this.get(mapping.agentId) && !mapping.baseline.reportArchive?.member
      && !mapping.baseline.mergedOnce?.stub && !this.agentStub(mapping.agentId)
      && this.managedWaitRecord({ ownerId, agentId: callerAgentId, taskId: callerTaskId, requestId: callerRequestId }));
  }

  parentAnswers(binding, { consume = false } = {}) {
    const record = this.managedWaitRecord(binding);
    const answers = this.#queuedParentAnswers(record);
    if (consume && answers.length) {
      if (!this.db.isTransaction) throw new Error('Parent answer consumption requires a delivery transaction.');
      const at = new Date().toISOString();
      const dispatches = record.task.dispatches;
      const index = dispatches.findIndex(dispatch => dispatch.requestId === binding.requestId);
      for (const answer of answers) {
        const delivery = 'answered';
        Object.assign(answer, { dispatched: true, accepted: true, delivery, inlineWait: true });
        // Preserve the native active request that authenticated this wait and its final.
        // The inline answer has already finished, so it has no native turn to observe.
        dispatches.splice(index, 0, { requestId: answer.answerId, kind: 'answer', answerIds: [...answer.questionIds],
          message: answer.continuation, state: 'completed', accepted: true, delivery, inlineWait: true, startedAt: at });
        if (this.supplement(answer.answerId)) this.setSupplement(answer.answerId, 'accepted', null,
          { accepted: true, queued: false, delivery });
      }
      if (!this.save(record, { dispatch: true })) throw new Error('The parent answer round changed before delivery.');
    }
    return answers.map(answer => ({ answerId: answer.answerId, questionIds: answer.questionIds,
      message: /^Parent answer:/i.test(answer.continuation) ? answer.continuation : 'Parent answer:\n' + answer.message }));
  }
  taskKeyForRequest(ownerId, requestId, agentId) {
    return this.db.prepare('SELECT key FROM task_keys WHERE owner=? AND request=? AND (? IS NULL OR agent=?)')
      .get(ownerId, requestId, agentId ?? null, agentId ?? null)?.key;
  }
  resolveTaskKey(ownerId, key, { readOnly = false } = {}) {
    const row = this.db.prepare('SELECT * FROM task_keys WHERE owner=? AND key=?').get(ownerId, key);
    if (!row || row.key.startsWith('exit:')) return null;
    if (row.expiresAt && Date.parse(row.expiresAt) <= Date.now()) {
      if (!readOnly) this.db.prepare('DELETE FROM task_keys WHERE owner=? AND key=? AND expiresAt=?').run(ownerId, key, row.expiresAt);
      return null;
    }
    const receipt = !row.expiresAt || !row.finalSubmissionId ? null : Date.parse(row.expiresAt) <= Date.now()
      ? { expired: true, expiresAt: row.expiresAt }
      : { finalSubmissionId: row.finalSubmissionId, deliveredAt: row.deliveredAt, expiresAt: row.expiresAt,
        ...(row.release ? { release: JSON.parse(row.release) } : {}) };
    let baseline = row.baseline ? JSON.parse(row.baseline) : null;
    if (row.expiresAt && row.failureReason && !baseline?.failureName) {
      // Legacy retained failures kept their owner/name in the member tombstone.
      const tombstone = this.db.prepare(`SELECT json_extract(substr(key,18),'$[1]') AS name FROM schema_meta
        WHERE key LIKE 'member-tombstone:%' AND json_extract(substr(key,18),'$[0]')=? AND value=?`).get(row.owner, row.agent);
      if (tombstone) baseline = { ...baseline, failureName: tombstone.name };
    }
    return { taskKey: row.key, ownerId: row.owner, agentId: row.agent, requestId: row.request, taskId: row.task, baseline,
      failureReason: row.failureReason ?? null, ...(row.failure ? { failure: JSON.parse(row.failure) } : {}), receipt };
  }
  resolveTaskKeyAnyOwner(key, options) {
    if (typeof key !== 'string' || !key) return null;
    const row = this.db.prepare('SELECT * FROM task_keys WHERE key=?').get(key);
    if (!row) return null;
    return this.resolveTaskKey(row.owner, key, options);
  }

  taskChainKey(agentId, taskId) {
    return this.db.prepare(`SELECT key FROM task_keys WHERE agent=? AND task=?
      AND (expiresAt IS NULL OR expiresAt>?) ORDER BY rowid LIMIT 1`)
      .get(agentId, taskId, new Date().toISOString())?.key;
  }

  waitFailureClaimed(record) {
    return Boolean(this.db.prepare('SELECT 1 FROM task_keys WHERE owner=? AND agent=? AND task=? AND waitFailureClaimed=1 LIMIT 1')
      .get(record.ownerId, record.agentId, record.task.taskId));
  }

  claimWaitFailure(record) {
    return this.db.prepare('UPDATE task_keys SET waitFailureClaimed=1 WHERE owner=? AND agent=? AND task=? AND waitFailureClaimed IS NULL')
      .run(record.ownerId, record.agentId, record.task.taskId).changes > 0;
  }

  // Progress is already silent and debt-free. Only mark its explicit CLI read, in the wait transaction.
  claimWaitReport(ownerId, agentId, taskId, submissionId) {
    return this.db.prepare(`UPDATE submissions SET delivery=json_set(delivery,'$.waitRead',1)
      WHERE owner=? AND agent=? AND task=? AND id=? AND kind='report' AND final=0 AND state='consumed'
        AND json_extract(delivery,'$.silent')=1 AND json_extract(delivery,'$.state')='delivered'
        AND json_extract(delivery,'$.waitRead') IS NULL`).run(ownerId, agentId, taskId, submissionId).changes === 1;
  }

  waitCursorKey() {
    return this.db.prepare("SELECT value FROM schema_meta WHERE key='wait-cursor-key'").get()?.value;
  }

  saveWaitContinuation(scope, state) {
    const now = Date.now();
    const key = 'wait-' + randomUUID();
    this.db.prepare('DELETE FROM wait_continuations WHERE expires<=?').run(now);
    this.db.prepare('INSERT INTO wait_continuations(key,scope,body,expires) VALUES (?,?,?,?)')
      .run(key, scope, JSON.stringify(state), now + 86400000);
    return key;
  }

  waitContinuation(key, scope) {
    const row = this.db.prepare('SELECT body FROM wait_continuations WHERE key=? AND scope=? AND expires>?')
      .get(key, scope, Date.now());
    return row ? JSON.parse(row.body) : undefined;
  }

  intakeSealed() {
    return this.db.prepare("SELECT value FROM schema_meta WHERE key='intake-sealed'").get()?.value === '1';
  }

  assertIntakeOpen() {
    if (this.intakeSealed()) throw handoverError('intake-sealed', 'This roster is sealed for handover.');
  }

  #handoverTransaction(action) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = action();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  #clearIntakeSeal() {
    this.db.exec(`
      DELETE FROM schema_meta WHERE key IN ('intake-sealed','monitor-handover');
      DROP TRIGGER IF EXISTS intake_sealed_board;
      DROP TRIGGER IF EXISTS intake_sealed_routes;
    `);
  }

  setIntakeSealed(sealed, { binding, predecessor } = {}) {
    return this.#handoverTransaction(() => {
      if (sealed) {
        const existing = this.monitorHandover();
        if (binding && existing && existing.binding !== binding)
          throw handoverError('handover-binding-changed', 'This handover belongs to another configuration.');
        if (predecessor && predecessor.holder !== (this.lease('idle-monitor')?.holder ?? null))
          throw handoverError('handover-lease-changed', 'The monitor lease changed before intake could be sealed.');
        this.db.exec(`
          INSERT OR REPLACE INTO schema_meta(key,value) VALUES ('intake-sealed','1');
          CREATE TRIGGER IF NOT EXISTS intake_sealed_board
            BEFORE INSERT ON team_board_messages
            WHEN (SELECT value FROM schema_meta WHERE key='intake-sealed')='1'
            BEGIN SELECT RAISE(ABORT, 'cutover-sealed'); END;
          CREATE TRIGGER IF NOT EXISTS intake_sealed_routes
            BEFORE INSERT ON team_board_routes
            WHEN (SELECT value FROM schema_meta WHERE key='intake-sealed')='1'
            BEGIN SELECT RAISE(ABORT, 'cutover-sealed'); END;
        `);
        if (binding && (!existing || (existing.phase === 'sealed' && !existing.predecessor && predecessor)))
          this.#writeMonitorHandover({ binding, phase: 'sealed', ...(predecessor ? { predecessor } : {}) });
      } else {
        if (this.monitorHandover())
          throw handoverError('handover-not-verified', 'Verify the replacement monitor before opening intake.');
        this.#clearIntakeSeal();
      }
    });
  }

  monitorHandover() {
    const value = this.db.prepare("SELECT value FROM schema_meta WHERE key='monitor-handover'").get()?.value;
    return value ? JSON.parse(value) : undefined;
  }

  #writeMonitorHandover(stage) {
    this.db.prepare("INSERT OR REPLACE INTO schema_meta(key,value) VALUES ('monitor-handover',?)").run(JSON.stringify(stage));
  }

  claimMonitorHandover(binding, holder, prior, leaseMs) {
    return this.#handoverTransaction(() => {
      const stage = this.monitorHandover();
      if (!this.intakeSealed()) throw handoverError('handover-not-sealed', 'Seal intake before handing over the monitor.');
      if (stage && stage.binding !== binding)
        throw handoverError('handover-binding-changed', 'This handover belongs to another configuration.');
      const rows = this.leases(monitorKeys);
      if (monitorKeys.some(key => rows.get(key)?.holder !== prior[key]?.holder || rows.get(key)?.expires !== prior[key]?.expires))
        throw handoverError('handover-lease-changed', 'Monitor leases changed during handover.');
      if (rosterHasWork(this.db, undefined, { monitorHandover: true }))
        throw handoverError('handover-not-drained', 'The roster has outstanding work or another active lease.');
      this.db.exec("DELETE FROM leases WHERE key IN ('idle-monitor','idle-monitor:ready','idle-monitor:pid')");
      this.db.prepare("INSERT INTO leases(key,holder,expires) VALUES ('idle-monitor',?,?)").run(holder, Date.now() + leaseMs);
      this.#writeMonitorHandover({ binding, holder, phase: 'claimed',
        ...(stage?.predecessor ? { predecessor: stage.predecessor } : {}) });
      return this.monitorHandover();
    });
  }

  #ownsHandoverMonitor(stage, holder, processHolder) {
    const at = Date.now();
    const rows = this.leases(monitorKeys);
    return stage?.holder === holder && monitorKeys.every(key => {
      const row = rows.get(key);
      return row && row.holder === (key === 'idle-monitor:pid' ? processHolder : holder) && row.expires > at;
    });
  }

  verifyMonitorHandover(binding, holder, processHolder, port) {
    return this.#handoverTransaction(() => {
      const stage = this.monitorHandover();
      if (!this.intakeSealed() || stage?.binding !== binding || !this.#ownsHandoverMonitor(stage, holder, processHolder)) return false;
      this.#writeMonitorHandover({ ...stage, processHolder, port, phase: 'verified' });
      return true;
    });
  }

  openIntakeForMonitor(binding, holder, processHolder, port, fingerprint) {
    return this.#handoverTransaction(() => {
      const stage = this.monitorHandover();
      if (!this.intakeSealed() || stage?.phase !== 'verified' || stage.binding !== binding
          || stage.processHolder !== processHolder || stage.port !== port || stage.predecessor?.fingerprint !== fingerprint
          || !this.#ownsHandoverMonitor(stage, holder, processHolder))
        throw handoverError('handover-not-verified', 'The verified replacement monitor no longer owns the lease.');
      if (rosterHasWork(this.db, undefined, { monitorHandover: true }))
        throw handoverError('handover-not-drained', 'The roster has outstanding work or another active lease.');
      this.#clearIntakeSeal();
      return { phase: 'open', holder };
    });
  }

  nameHasPriorGeneration(record) {
    const key = JSON.stringify([record.ownerId, record.name]);
    return this.db.prepare('SELECT 1 FROM schema_meta WHERE key=?').get('member-tombstone:' + key) !== undefined;
  }

  mergeReceipt(taskKey) {
    const mapping = this.resolveTaskKeyAnyOwner(taskKey, { readOnly: true });
    if (!mapping?.baseline?.mergedOnce) return undefined;
    return { mapping, ...mapping.baseline.mergedOnce };
  }

  agentStub(agentId) {
    const row = this.db.prepare(`SELECT stub.* FROM team_agent_stubs AS stub WHERE stub.agentId=? AND stub.expiresAt>?`)
      .get(agentId, new Date().toISOString());
    return row && this.#agentStubFromRow(row);
  }

  taskChainPending(agentId, taskId) {
    return this.db.prepare(`SELECT 1 FROM supplements WHERE agent=? AND task=?
      AND status IN ('queued','sending','unknown') LIMIT 1`).get(agentId, taskId) !== undefined;
  }
  appendHistory(agentId, item, { currentTask = false } = {}) {
    if (!this.db.isTransaction) return this.#handoverTransaction(() => this.appendHistory(agentId, item, { currentTask }));
    const row = this.db.prepare('SELECT coalesce(max(seq),-1)+1 AS seq FROM agent_history WHERE agent=?').get(agentId);
    const snapshot = captureArchivedRound(this.db, agentId, item, currentTask);
    const body = writeColdBody(this.db, agentId, String(row.seq), JSON.stringify(snapshot));
    this.db.prepare('INSERT INTO agent_history(agent,seq,body) VALUES (?,?,?)').run(agentId, row.seq, body);
    return row.seq;
  }

  #archiveTask(previous, current, snapshot) {
    if (!snapshot) return;
    const questions = captureNativeQuestionHistory(previous, current);
    this.appendHistory(current.agentId, questions.length ? { ...snapshot, nativeQuestions: questions } : snapshot, { currentTask: true });
  }

  /** A callback can commit without the name lock. Check its inbox in the same
   * write transaction that archives the old task and publishes its successor. */
  replaceTask(record, previous, snapshot, { existingIntake = false, assignment, boardRoute } = {}) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (!existingIntake) this.assertIntakeOpen();
      if (boardRoute && !this.boardRouteAllowed(record.agentId, boardRoute.requestId)) {
        this.db.exec('ROLLBACK');
        return false;
      }
      const ready = this.db.prepare(`SELECT 1 FROM agents WHERE id=? AND owner=? AND name=?
        AND coalesce(json_extract(body,'$.closed'),0)=0
        AND json_extract(body,'$.task.taskId') IS ? AND json_extract(body,'$.state')=?
        AND json_extract(body,'$.task.preemptionEpoch') IS ?
        AND json_type(body,'$.task.preemption') IS NULL AND json_type(body,'$.worktreeMerge') IS NULL
        AND NOT EXISTS (SELECT 1 FROM submissions WHERE agent=agents.id
          AND task=json_extract(agents.body,'$.task.taskId') AND ${submissionDebtSql()})`)
        .get(record.agentId, record.ownerId, record.name, previous.task?.taskId ?? null, previous.state, previous.task?.preemptionEpoch ?? null);
      if (ready) {
        const current = this.get(record.agentId);
        if (managedCliTargets.has(record.target)) record.task.queuedOrder ??= this.nextCapacityOrder();
        this.#archiveTask(previous, current, snapshot);
        if (!this.save(record, { expectedTurn: previous, advanceTurn: true })) {
          this.db.exec('ROLLBACK');
          return false;
        }
        if (record.task?.requestId) this.saveTaskKey(record.ownerId, record.agentId, record.task.requestId, record.task.taskId);
        if (assignment) this.#resetBoardPairs(assignment.rootOwnerId, assignment.authorAgentId, record);
      }
      this.db.exec('COMMIT');
      return Boolean(ready);
    } catch (error) {
      this.db.exec('ROLLBACK');
      this.touched(record.agentId);
      throw error;
    }
  }

  /** Retire only the stopped round observed by resume, before normal task admission. */
  resetTaskForResume(record, previous, snapshot, { resetBackend = false } = {}) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.assertIntakeOpen();
      const current = this.get(previous.agentId);
      if (!current || record.agentId !== previous.agentId || current.sessionId !== previous.sessionId
          || current.state !== previous.state || current.task?.state !== previous.task?.state
          || Boolean(current.closed) !== Boolean(previous.closed)
          || current.worktreeMerge || current.cleanupRosterTicket || current.autoCleanupClosed || current.task?.preemption) {
        this.db.exec('ROLLBACK');
        return false;
      }
      this.#archiveTask(previous, current, snapshot);
      if (!this.save(record, { expectedTurn: previous, advanceTurn: true })) {
        this.db.exec('ROLLBACK');
        return false;
      }
      if (current.task?.taskId) {
        const taskId = current.task.taskId;
        this.blockQueued(current.agentId, taskId, 'resumed-in-new-round');
        for (const sub of this.submissionWork(current.agentId, taskId)) {
          this.saveSubmissionDelivery(sub.id, { state: 'delivered', deliveredAt: record.updatedAt }, { expected: sub.deliveryVersion });
        }
      }
      if (resetBackend) this.deleteBackendState(current.agentId);
      this.db.exec('COMMIT');
      return true;
    } catch (error) {
      this.db.exec('ROLLBACK');
      this.touched(record.agentId);
      throw error;
    }
  }
  leaseHeld(key, holder) { const lease = this.lease(key); return lease && lease.holder === holder && lease.expires > Date.now(); }
  /**
   * A projection query is only recomputed when the roster could have moved: another
   * connection committed (PRAGMA data_version) or this database was written by
   * something other than this store (SQLite total_changes moved past the writes we
   * know about). Any write of our own to agents, supplements or backend_state drops
   * every projection instead: a cache that cannot prove it is current must not
   * decide whether a report still has to be polled or delivered.
   */
  changed() { return this.#pollStatement('SELECT total_changes() AS changed').get().changed; }
  /**
   * total_changes() without the quiet writes settle() accounted for. Any other write
   * on this connection, including one that bypassed the store, still moves it.
   */
  agentChanges() { return this.changed() - this.quiet; }
  /**
   * Our own write that cannot change any projection (leases, submissions): the
   * caches stay valid and simply start from the new change counter.
   */
  settle(rows = 0) {
    // Only the rows this write changed are accounted for. Pushing the counter to the
    // current total would swallow a write that bypassed the store in the meantime,
    // and a projection would then look current while it is stale.
    this.settled += Math.max(0, Number(rows) || 0);
    this.quiet += Math.max(0, Number(rows) || 0);
    for (const cached of this.projections.values()) cached.settled = this.settled;
    return this.settled;
  }
  /**
   * The team board in one read. Each open name contributes only the fields the board
   * shows, extracted by SQL from its record, its owner, its first task and its Codex
   * thread binding: a whole record body never enters this process. The result is a
   * projection, so it is rebuilt only when the roster actually moved — the board's
   * 36-hour window is applied by the caller, never by this query, so old rows cannot
   * invalidate the cache on every request.
   */
  boardSnapshot() {
    return this.projection('board', () => this.db.prepare(`
      SELECT a.id AS id, a.owner AS owner, a.name AS name,
        json_extract(a.body,'$.updatedAt') AS updatedAt,
        json_extract(a.body,'$.state') AS state,
        json_extract(a.body,'$.target') AS target,
        json_extract(a.body,'$.parentAgentId') AS parent,
        json_extract(a.body,'$.releaseState.state') AS release,
        json_extract(a.body,'$.observation.activity') AS activity,
        json_extract(a.body,'$.task.message') AS task,
        json_extract(a.body,'$.task.modelSelection.model') AS taskModel,
        json_extract(a.body,'$.task.modelSelection.effort') AS taskEffort,
        json_extract(a.body,'$.modelSelection.model') AS selectionModel,
        json_extract(a.body,'$.modelSelection.effort') AS selectionEffort,
        coalesce(json_extract(a.body,'$.task.usage'), json_extract(a.body,'$.usage')) AS taskUsageJson,
        coalesce(json_extract(a.body,'$.usage'), json_extract(a.body,'$.task.usage')) AS totalUsageJson,
        (SELECT count(*) FROM json_each(json_extract(a.body,'$.observation.questions'))
          WHERE json_extract(value,'$.state')='pending') AS pendingQuestions,
        CASE WHEN json_type(json_extract(a.body,'$.observation.tree.nodes'))='array'
          THEN (SELECT count(*) FROM json_each(json_extract(a.body,'$.observation.tree.nodes'))) ELSE 0 END AS treeNodes,
        CASE WHEN json_type(json_extract(a.body,'$.task.result.changes'))='array'
          THEN (SELECT count(*) FROM json_each(json_extract(a.body,'$.task.result.changes'))) ELSE NULL END AS fileCount,
        (SELECT json_extract(j.value,'$.final') FROM json_each(json_extract(a.body,'$.task.reports')) j
          WHERE json_extract(j.value,'$.failure') IS NULL ORDER BY CAST(j.key AS INTEGER) DESC LIMIT 1) AS reportFinal,
        (SELECT json_extract(j.value,'$.message') FROM json_each(json_extract(a.body,'$.task.reports')) j
          WHERE json_extract(j.value,'$.failure') IS NULL ORDER BY CAST(j.key AS INTEGER) DESC LIMIT 1) AS reportSummary,
        (SELECT json_extract(j.value,'$.delivery.state') FROM json_each(json_extract(a.body,'$.task.reports')) j
          WHERE json_extract(j.value,'$.failure') IS NULL ORDER BY CAST(j.key AS INTEGER) DESC LIMIT 1) AS reportDelivery,
        (SELECT json_extract(h.body,'$.message') FROM agent_history h WHERE h.agent=a.id ORDER BY h.seq LIMIT 1) AS firstTaskMessage,
        json_extract(o.body,'$.source') AS ownerSource,
        json_extract(o.body,'$.workspace') AS ownerWorkspace,
        json_extract(o.body,'$.binding.workspace') AS ownerBindingWorkspace,
        json_extract(o.body,'$.nativeSessionId') AS ownerNativeSessionId,
        json_extract(o.body,'$.threadId') AS ownerThread,
        json_extract(s.body,'$.binding.sessionId') AS thread
      FROM agents a
      LEFT JOIN owners o ON o.id = a.owner
      LEFT JOIN backend_state s ON s.agent = a.id
      WHERE coalesce(json_extract(a.body,'$.closed'),0)=0`).all().map(({ taskUsageJson, totalUsageJson, ...row }) => {
        let taskUsage = null;
        let usage = null;
        if (typeof taskUsageJson === 'string' && taskUsageJson) {
          try { taskUsage = JSON.parse(taskUsageJson); } catch { taskUsage = null; }
        }
        if (typeof totalUsageJson === 'string' && totalUsageJson) {
          try { usage = JSON.parse(totalUsageJson); } catch { usage = null; }
        }
        return {
          ...row,
          ...(usage || taskUsage ? { usage: usage ?? taskUsage, taskUsage: taskUsage ?? usage } : {}),
        };
      }));
  }
  projection(key, build) {
    const version = this.dataVersion();
    const changed = this.changed();
    let cached = this.projections.get(key);
    if (!cached || cached.version !== version || cached.settled !== changed) {
      // The rebuild read the whole table, so every change counted here is seen. Other
      // keys keep their own stamp: rebuilding one key must never vouch for another.
      cached = { version, settled: changed, rows: build() };
      this.projections.set(key, cached);
      this.settled = changed;
    }
    return cached.rows;
  }
  /**
   * A roster sweep is intentionally a few seconds stale. It may not be rebuilt on
   * every small field write (an active poll changes state/error continuously), but
   * an external commit still invalidates it through PRAGMA data_version.
   */
  scanProjection(key, build, ttlMs = 5000) {
    const version = this.dataVersion();
    const changed = this.agentChanges();
    const at = Date.now();
    const cached = this.scans.get(key);
    if (!cached || cached.version !== version || cached.changed !== changed || at - cached.at > ttlMs) {
      const rows = build();
      this.scans.set(key, { version, changed, at, rows });
      return rows;
    }
    return cached.rows;
  }
  /** A saved record updates its cached sweep row without another table scan. */
  syncCandidate(record) {
    const cached = this.scans.get('candidates');
    if (!cached || !Array.isArray(cached.rows)) return;
    const previous = cached.rows.find(row => row.agentId === record.agentId);
    const row = workerCandidate(record, previous?.hasSupplement ?? false);
    const index = cached.rows.findIndex(item => item.agentId === record.agentId);
    if (index >= 0) cached.rows[index] = row; else cached.rows.push(row);
    cached.changed = this.agentChanges();
  }
  dropProjections() { this.projections.clear(); this.settled = this.changed(); }
  /** A row changed outside save(): forget whatever we cached about this name. */
  touched(agentId) {
    if (agentId) this.bodies.delete(agentId);
    this.dropProjections();
    this.scans.clear();
  }
  lease(key) { return this.#pollStatement('SELECT holder,expires FROM leases WHERE key=?').get(key); }
  /**
   * The same rows as lease(), for several keys, in one statement: one consistent view of
   * a set of leases that only make sense together. Reading them one by one would let a
   * second connection commit between two reads, and a caller that then compares holders
   * or releases rows would be acting on a set that never existed.
   */
  leases(keys) {
    const list = [...new Set(Array.isArray(keys) ? keys : [])].filter(key => typeof key === 'string');
    if (!list.length) return new Map();
    const rows = this.db.prepare(`SELECT key,holder,expires FROM leases WHERE key IN (${list.map(() => '?').join(',')})`)
      .all(...list);
    return new Map(rows.map(row => [row.key, { holder: row.holder, expires: row.expires }]));
  }
  wake(id, taskId) {
    const changed = this.db.prepare("UPDATE agents SET body=json_remove(body,'$.sleep') WHERE id=? AND json_extract(body,'$.sleep.taskId')=? AND json_extract(body,'$.sessionId')=json_extract(body,'$.sleep.sessionId')").run(id, taskId).changes === 1;
    if (changed) { this.woken.add(id); this.touched(id); }
    return changed;
  }
  markWake(id, taskId) {
    const changed = this.db.prepare("UPDATE agents SET body=json_set(body,'$.sleep.wakePending',json('true')) WHERE id=? AND json_extract(body,'$.sleep.taskId')=?").run(id, taskId).changes === 1;
    if (changed) this.touched(id);
    return changed;
  }
  sleep(record, signal) {
    const taskId = record.task.taskId;
    const changed = this.db.prepare(`UPDATE agents SET body=json_set(body,'$.sleep',json(?)) WHERE id=? AND owner=?
      AND json_extract(body,'$.task.taskId')=? AND json_extract(body,'$.state')=?
      AND (coalesce(json_extract(body,'$.task.cancelRequested'),0)=0 OR (json_extract(body,'$.task.cancelVerified')=1 AND json_extract(body,'$.task.cancelTreeSettled')=1))
      AND EXISTS (SELECT 1 FROM leases a JOIN leases b ON a.holder=b.holder WHERE a.key='idle-monitor' AND b.key='idle-monitor:ready' AND a.expires>? AND b.expires>?)
      AND NOT EXISTS (SELECT 1 FROM supplements WHERE agent=agents.id AND task=? AND status IN ('queued','sending','unknown'))
      AND NOT EXISTS (SELECT 1 FROM submissions WHERE agent=agents.id AND task=? AND state='pending')`)
      .run(JSON.stringify({ taskId, sessionId: record.sessionId, signal }), record.agentId, record.ownerId, taskId,
        record.state, Date.now(), Date.now(), taskId, taskId).changes === 1;
    if (changed) { this.woken.delete(record.agentId); this.touched(record.agentId); }
    return changed;
  }
  restoreSleep(record) {
    const changed = this.db.prepare(`UPDATE agents SET body=json_set(body,'$.sleep',json(?))
      WHERE id=? AND owner=? AND json_extract(body,'$.sessionId')=?
      AND coalesce(json_extract(body,'$.closed'),0)=0`)
      .run(JSON.stringify(record.sleep), record.agentId, record.ownerId, record.sleep.sessionId).changes === 1;
    if (changed) { this.woken.delete(record.agentId); this.touched(record.agentId); }
    return changed;
  }
  named(owner, name) { const row = this.db.prepare('SELECT body FROM agents WHERE owner=? AND name=?').get(owner, name); return row ? this.#readAgent(row.body) : undefined; }
  /**
   * Queue one supplement together with the model selection it was accepted with.
   * `selection` is frozen on the row; `usePinnedModel` copies the live pin from the
   * agent row in the same INSERT SELECT, so a supplement accepted without a new
   * model always freezes exactly what the name had at that moment. `saveRecord`
   * commits this record (for example a new explicit pin) in the same transaction:
   * a caller holding the name lock gets an all-or-nothing queue write, and the
   * worker is only woken after both the supplement and the pin are durable.
   * `mode` is the request mode the caller asked for (steer/queue; omitted keeps the
   * target's old behaviour), `selectionExplicit` says whether this call chose a model,
   * and `receipt` is the first delivery receipt the scheduler already knows.
   * A final report closes its round for new input, in both directions: the final may
   * still be only in submissions (not absorbed onto the task yet), so that table is
   * checked in the same write as the queue insert. The insert is one statement, so two
   * connections ordering a supplement and a final cannot interleave.
   */
  enqueueSupplement(record, requestId, message, selection = undefined,
    { usePinnedModel = false, saveRecord = false, mode, selectionExplicit, receipt, priority, assignment } = {}) {
    // Reject illegal modes before a record or a row is written.
    if (mode !== undefined && mode !== null && !['steer', 'queue'].includes(mode)) {
      throw Object.assign(new Error('mode must be steer or queue when it is given.'), { code: 'invalid-mode' });
    }
    if (receipt !== undefined && receipt !== null && (typeof receipt !== 'object' || Array.isArray(receipt))) {
      throw Object.assign(new Error('A receipt must be a plain object.'), { code: 'invalid-receipt' });
    }
    const body = selection === undefined ? null : JSON.stringify(selection);
    // A selection given to this call is the explicit choice it always was; the scheduler
    // may state the intent directly when it knows the caller omitted it.
    const explicit = typeof selectionExplicit === 'boolean' ? selectionExplicit : selection !== undefined;
    const insert = () => this.db.prepare(`INSERT INTO supplements(requestId,owner,agent,session,task,message,status,created,selection,mode,selectionExplicit,receipt,priority)
      SELECT ?,id.owner,id.id,json_extract(id.body,'$.sessionId'),json_extract(id.body,'$.task.taskId'),?,'queued',?,
        CASE WHEN ?=1 THEN json_extract(id.body,'$.modelPin') ELSE ? END,?,?,?,?
      FROM agents AS id WHERE id.id=? AND id.owner=? AND id.name=? AND json_extract(id.body,'$.sessionId')=?
      AND json_extract(id.body,'$.task.taskId')=? AND coalesce(json_extract(id.body,'$.closed'),0)=0
      AND coalesce(json_extract(id.body,'$.task.cancelRequested'),0)=0
      AND json_extract(id.body,'$.state') IN ('running','awaiting_input','awaiting_report','reconnecting')
      AND NOT EXISTS (SELECT 1 FROM json_each(id.body,'$.task.reports') WHERE json_extract(value,'$.final')=1)
      AND NOT EXISTS (SELECT 1 FROM submissions WHERE agent=id.id
        AND task=json_extract(id.body,'$.task.taskId') AND final=1)`)
      .run(requestId, message, new Date().toISOString(), usePinnedModel ? 1 : 0, body,
        mode ?? null, explicit ? 1 : 0, receipt === undefined || receipt === null ? null : JSON.stringify(receipt), priority ?? null,
        record.agentId, record.ownerId, record.name, record.sessionId, record.task?.taskId).changes === 1;
    // Why a refused insert was refused, when the round is sealed by a final that may not
    // have been absorbed onto the agent body yet. Every other refusal stays a plain false.
    const sealed = () => this.db.prepare(`SELECT 1 AS found FROM agents AS id
      WHERE id.id=? AND id.owner=? AND json_extract(id.body,'$.task.taskId') IS ?
      AND (EXISTS (SELECT 1 FROM json_each(id.body,'$.task.reports') WHERE json_extract(value,'$.final')=1)
        OR EXISTS (SELECT 1 FROM submissions WHERE agent=id.id
          AND task=json_extract(id.body,'$.task.taskId') AND final=1))`)
      .get(record.agentId, record.ownerId, record.task?.taskId ?? null) !== undefined;
    const refuse = () => Object.assign(new Error(SUPPLEMENT_AFTER_FINAL), { code: 'final-already-submitted' });
    this.#ensureSupplementsByAgentIndex();
    this.db.exec('BEGIN IMMEDIATE');
    let changed = false;
    let refused = false;
    try {
      this.assertIntakeOpen();
      if (!this.#hasTurn(record, this.#readTurns.get(record) ?? turnOf(record))) {
        this.db.exec('ROLLBACK');
        return false;
      }
      changed = (!saveRecord || this.save(record)) && insert();
      if (changed) {
        if (assignment) this.#resetBoardPairs(assignment.rootOwnerId, assignment.authorAgentId, record);
        this.saveTaskKey(record.ownerId, record.agentId, requestId, mode === 'queue' ? null : record.task?.taskId,
          { wakeTaskId: record.task?.taskId });
        this.db.exec('COMMIT');
      }
      else {
        refused = sealed();
        this.db.exec('ROLLBACK');
      }
    } catch (error) {
      this.db.exec('ROLLBACK');
      this.bodies.delete(record.agentId);
      this.dropProjections();
      throw error;
    }
    if (!changed) {
      this.bodies.delete(record.agentId);
      this.dropProjections();
      if (refused) throw refuse();
      return false;
    }
    this.dropProjections();
    return true;
  }
  supplements(agentId) {
    return this.#pollStatement("SELECT * FROM supplements WHERE agent=? AND status IN ('queued','sending','unknown','blocked') ORDER BY rowid")
      .all(agentId).map(supplementFromRow);
  }
  // Read inside the caller's transaction that decides whether to close the CLI round.
  hasUndeliveredCliSupplement(record, requestId) {
    return Boolean(this.db.prepare(`SELECT 1 FROM supplements
      WHERE owner=? AND agent=? AND session=? AND task=? AND requestId<>?
      AND status IN ('queued','sending','unknown') LIMIT 1`)
      .get(record.ownerId, record.agentId, record.sessionId, record.task.taskId, requestId));
  }
  readCliHandoff(record) {
    if (!record?.task || !managedCliTargets.has(record.target)) return;
    const rows = this.db.prepare(`SELECT * FROM supplements
      WHERE owner=? AND agent=? AND session=? AND task=? AND handoffRequest IS NOT NULL ORDER BY rowid`)
      .all(record.ownerId, record.agentId, record.sessionId, record.task.taskId);
    const handoffs = new Set(rows.map(row => row.handoffRequest));
    const dispatches = record.task.dispatches ?? [];
    const original = dispatches.findLastIndex(item => handoffs.has(item.requestId));
    if (original < 0 || dispatches.slice(original + 1).some(item => !item.reminder && item.accepted === true)) return;
    const { requestId } = dispatches[original];
    return { requestId, supplements: rows.filter(row => row.handoffRequest === requestId).map(supplementFromRow) };
  }
  // Keep the original task failure, its notice, and the linked input failures together.
  // The caller checks native liveness and supplies the existing monitor failure writer.
  failExhaustedCliHandoff(record, { requestId, failure, saveFailure }) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const current = this.get(record.agentId);
      const handoff = this.readCliHandoff(current);
      const expired = item => item.status === 'blocked' && item.reason === 'dispatch-expired'
        && item.receipt?.verifiedNotSent === true;
      const requests = handoff?.supplements.filter(expired).map(item => item.requestId);
      const questions = current?.task && this.openQuestions(current);
      if (!this.stillCurrentTurn(record) || handoff?.requestId !== requestId || !requests?.length
          || isCancelledRound(current) || current.task.preemption || current.closed || closedRoundStates.has(current.state)
          || current.task.reports?.some(report => report.final)
          || this.submissions(current.agentId, current.task.taskId).some(report => report.final)
          || questions.unanswered || questions.undelivered
          || handoff.supplements.some(item => item.status === 'accepted' || (item.reason === 'dispatch-expired' && !expired(item)))
          || this.hasUndeliveredCliSupplement(current, requestId)
          || !saveFailure(current)) {
        this.db.exec('ROLLBACK');
        this.touched(record.agentId);
        return false;
      }
      const keepUntil = new Date(Date.now() + REPORT_BODY_RETENTION_MS).toISOString();
      const retain = this.db.prepare(`UPDATE task_keys SET failureReason=?,failure=?,expiresAt=?,
        baseline=json_set(coalesce(baseline,'{}'),'$.failureName',?)
        WHERE owner=? AND agent=? AND request=? AND (task IS NULL OR task=?) AND expiresAt IS NULL`);
      for (const id of [requestId, ...requests]) {
        retain.run(failure.code, JSON.stringify({ ...failure, requestId: id }), keepUntil, current.name,
          current.ownerId, current.agentId, id, current.task.taskId);
      }
      this.db.exec('COMMIT');
      return true;
    } catch (error) {
      this.db.exec('ROLLBACK');
      this.touched(record.agentId);
      throw error;
    }
  }
  supplement(requestId) {
    if (typeof requestId !== 'string') return undefined;
    const row = this.db.prepare(`SELECT requestId, owner, agent, session, task, message, status, reason, created, selection, mode, selectionExplicit, receipt, priority
      FROM supplements WHERE requestId=?`).get(requestId);
    return row ? supplementFromRow(row) : undefined;
  }
  /**
   * Record the next step of one input. `receipt` is merged into the receipt already on
   * the row (RFC 7386, in one statement) so a later step adds turnId/afterTurnId without
   * dropping what an earlier step knew. Omitted receipt leaves the stored one untouched.
   * @returns {boolean} True when the input exists and was updated.
   */
  setSupplement(requestId, status, reason = null, receipt = undefined) {
    if (typeof requestId !== 'string' || !requestId) return false;
    this.#ensureSupplementsByAgentIndex();
    let result;
    if (receipt === undefined || receipt === null) {
      result = this.db.prepare("UPDATE supplements SET status=?,reason=? WHERE requestId=? AND status<>'accepted'").run(status, reason, requestId);
    } else {
      if (typeof receipt !== 'object' || Array.isArray(receipt)) {
        throw Object.assign(new Error('A receipt must be a plain object.'), { code: 'invalid-receipt' });
      }
      result = this.db.prepare(`UPDATE supplements SET status=?,reason=?,receipt=json_patch(coalesce(receipt,'{}'),?)
        WHERE requestId=? AND status<>'accepted'`).run(status, reason, JSON.stringify(receipt), requestId);
    }
    this.dropProjections();
    return result.changes === 1;
  }
  /**
   * Every input this name queued for one round, accepted ones included: the work queue
   * above hides them, while inspect must show what was written, how it was routed and
   * why it ended. `taskId` omitted returns every round of the name. The presentation
   * fields are derived from the stored receipt and status; a turn is never inferred from
   * `accepted` alone — without a receipt an accepted row reports its route as unknown.
   */
  supplementInputs(agentId, taskId) {
    if (typeof agentId !== 'string' || !agentId) return [];
    const scoped = taskId !== undefined && taskId !== null && taskId !== '';
    const rows = this.db.prepare(`SELECT * FROM supplements WHERE agent=? ${scoped ? 'AND task=?' : ''} ORDER BY rowid`)
      .all(...(scoped ? [agentId, taskId] : [agentId]));
    return rows.map(row => {
      const item = supplementFromRow(row);
      const receipt = item.receipt;
      const accepted = typeof receipt?.accepted === 'boolean' ? receipt.accepted : item.status === 'accepted';
      const queued = item.status === 'blocked' ? false
        : typeof receipt?.queued === 'boolean' ? receipt.queued
        : item.status === 'queued' || item.status === 'sending';
      const delivery = item.status === 'blocked' ? 'blocked'
        : typeof receipt?.delivery === 'string' && receipt.delivery ? receipt.delivery
        : item.status === 'accepted' ? 'accepted-route-unknown'
        : item.status === 'unknown' ? 'unknown'
        : item.status === 'queued' || item.status === 'sending' ? 'local-pending' : 'unknown';
      return {
        requestId: item.requestId, owner: item.owner, agent: item.agent, session: item.session,
        task: item.task, message: item.message, selection: item.selection,
        mode: item.mode, selectionExplicit: item.selectionExplicit, receipt,
        delivery, accepted, queued,
        ...(receipt?.turnId ? { turnId: receipt.turnId } : {}),
        ...(receipt?.afterTurnId ? { afterTurnId: receipt.afterTurnId } : {}),
        ...(item.reason ? { reason: item.reason } : {}),
        status: item.status, createdAt: item.created,
      };
    });
  }
  blockQueued(agentId, taskId, reason) { this.db.prepare("UPDATE supplements SET status='blocked',reason=? WHERE agent=? AND task=? AND status='queued'").run(reason, agentId, taskId); this.dropProjections(); }
  supplementSummary(agentId, taskId) {
    const rows = this.db.prepare('SELECT status,count(*) AS count FROM supplements WHERE agent=? AND task=? GROUP BY status').all(agentId, taskId);
    const counts = { queued: 0, unknown: 0, blocked: 0, accepted: 0 };
    for (const row of rows) counts[row.status === 'sending' ? 'unknown' : row.status] = (counts[row.status === 'sending' ? 'unknown' : row.status] ?? 0) + row.count;
    const latest = this.db.prepare('SELECT status,reason FROM supplements WHERE agent=? AND task=? ORDER BY rowid DESC LIMIT 1').get(agentId, taskId);
    return { ...counts, ...(latest ? { latest: { status: latest.status, ...(latest.reason ? { reason: latest.reason } : {}) } } : {}) };
  }

  listActivity(records) {
    const tasks = records.filter(record => record.task?.taskId).map(record => ({
      agent: record.agentId, owner: record.ownerId, task: record.task.taskId,
    }));
    if (!tasks.length) return new Map();
    const rows = this.db.prepare(`WITH selected AS (
      SELECT json_extract(value,'$.agent') AS agent, json_extract(value,'$.owner') AS owner,
        json_extract(value,'$.task') AS task FROM json_each(?)
    )
    SELECT s.agent,
      (SELECT count(*) FROM supplements i WHERE i.agent=s.agent AND i.owner=s.owner
        AND i.task=s.task AND i.status IN ('queued','sending','unknown')) AS pending,
      (SELECT json_object('at',r.created,'text',r.message) FROM submissions r
        WHERE r.agent=s.agent AND r.owner=s.owner AND r.task=s.task AND r.kind='report'
          AND r.final=0 AND length(trim(r.message, char(9)||char(10)||char(13)||' '))>0
        ORDER BY r.rowid DESC LIMIT 1) AS milestone,
      (SELECT json_group_array(json_object('id',q.id,'message',q.message,'createdAt',q.created))
        FROM submissions q WHERE q.agent=s.agent AND q.owner=s.owner AND q.task=s.task
          AND q.kind='ask' AND NOT ${expiredQuestionSql('q')}) AS questions
    FROM selected s`).all(JSON.stringify(tasks));
    return new Map(rows.map(row => [row.agent, {
      pending: row.pending, milestone: JSON.parse(row.milestone), questions: JSON.parse(row.questions),
    }]));
  }
  // The executing target's own state (native binding, transcript cursor,
  // incremental projection, native write attempts) lives in its own row beside
  // the roster. It must not ride in the agent record: the shared state machine
  // keeps saving records it loaded earlier, and such a save would overwrite an
  // adapter's fresh write. This is state, not a second task or notice machine:
  // dispatch intent, delivery and cleanup stay in the shared tables above.
  backendState(agentId) {
    const row = this.#pollStatement('SELECT body FROM backend_state WHERE agent=?').get(agentId);
    return row ? JSON.parse(row.body) : undefined;
  }
  /** Upsert one target-state document. False means the name is already gone. */
  saveBackendState(agentId, value, { keepRelease = false } = {}) {
    // A Codex document that was read before another connection wrote must not carry an
    // older copy of the field that connection replaced. The release attempt is the one
    // such field, so it is merged inside the statement, from the row as it is now, and
    // the caller's copy of it is dropped before the write. Every other target keeps the
    // plain upsert below: this option exists for the one backend that has that field.
    if (keepRelease) {
      const incoming = JSON.stringify(value);
      const body = "CASE WHEN json_type(body,'$.release')='object' "
        + "THEN json_set(json_remove(?1,'$.release'),'$.release',json_extract(body,'$.release')) "
        + "ELSE json_remove(?1,'$.release') END";
      const changed = this.db.prepare(`UPDATE backend_state SET body=${body} WHERE agent=?2 AND body IS NOT ${body}
        AND EXISTS (SELECT 1 FROM agents WHERE id=?2 AND json_type(body,'$.cleanupRosterTicket') IS NULL)`)
        .run(incoming, agentId).changes === 1;
      if (changed) { this.dropProjections(); return true; }
      const inserted = this.db.prepare(`INSERT INTO backend_state(agent,body)
        SELECT id,json_remove(?1,'$.release') FROM agents WHERE id=?2 AND json_type(body,'$.cleanupRosterTicket') IS NULL
        ON CONFLICT(agent) DO NOTHING`).run(incoming, agentId).changes === 1;
      if (inserted) { this.dropProjections(); return true; }
      return this.db.prepare("SELECT 1 AS found FROM agents WHERE id=? AND json_type(body,'$.cleanupRosterTicket') IS NULL").get(agentId) !== undefined;
    }
    // An identical document is not rewritten. A Codex poll saves its state on every
    // refresh, and rewriting an unchanged 100+ KB row (zero-filling the old pages under
    // secure_delete) was most of the monitor's disk writes.
    const changed = this.db.prepare(`INSERT INTO backend_state(agent,body) SELECT id,? FROM agents WHERE id=? AND json_type(body,'$.cleanupRosterTicket') IS NULL
      ON CONFLICT(agent) DO UPDATE SET body=excluded.body WHERE backend_state.body IS NOT excluded.body`)
      .run(JSON.stringify(value), agentId).changes === 1;
    if (changed) { this.dropProjections(); return true; }
    // Nothing written: either the document was identical, or the name is gone.
    return this.db.prepare("SELECT 1 AS found FROM agents WHERE id=? AND json_type(body,'$.cleanupRosterTicket') IS NULL").get(agentId) !== undefined;
  }

  /**
   * Write only the target's release attempt, atomically against the name as it is now.
   * The fence is the shared layer's own ticket on the agent row: a newer re-check
   * replaces it, so an older attempt cannot write even though its own document still
   * names it. A caller that only knows the round — a dispatch that restored its own
   * subscription — fences on the task alone.
   * @param {string} agentId Managed name.
   * @param {object} release Release document to store.
   * @param {{taskId?: string, ticket?: string}} fence Round, and the attempt when known.
   * @returns {boolean} True when it was written.
   */
  saveBackendRelease(agentId, release, { taskId, ticket } = {}) {
    if (typeof taskId !== 'string' || !taskId) return false;
    const attempt = typeof ticket === 'string' && ticket;
    const statement = `UPDATE backend_state SET body=json_set(body,'$.release',json(?1))
      WHERE agent=?2 AND json_extract((SELECT body FROM agents WHERE id=?2),'$.task.taskId')=?3
      AND json_type((SELECT body FROM agents WHERE id=?2),'$.cleanupRosterTicket') IS NULL`
      + (attempt ? " AND json_extract((SELECT body FROM agents WHERE id=?2),'$.releaseState.ticket')=?4" : '');
    const parameters = attempt ? [JSON.stringify(release), agentId, taskId, attempt]
      : [JSON.stringify(release), agentId, taskId];
    const changed = this.db.prepare(statement).run(...parameters).changes === 1;
    if (changed) this.dropProjections();
    return changed;
  }
  deleteBackendState(agentId) { this.db.prepare('DELETE FROM backend_state WHERE agent=?').run(agentId); this.dropProjections(); }
  /**
   * The same reverse lookup for a Codex Desktop child: its own chat id is the
   * binding its backend records, and only a live codex-desktop name qualifies.
   */
  agentForCodexThread(threadId, { includeAutoClosed = false } = {}) {
    if (typeof threadId !== 'string' || !threadId) return undefined;
    const wanted = threadId.toLowerCase();
    const row = this.db.prepare(`SELECT a.id AS agentId, a.owner AS ownerId, a.name AS name,
      json_extract(a.body,'$.target') AS target, json_extract(a.body,'$.state') AS state,
      json_extract(a.body,'$.sessionId') AS logicalSessionId, b.body AS body
      FROM backend_state AS b JOIN agents AS a ON a.id=b.agent
      WHERE json_extract(a.body,'$.target')='codex-desktop'
        AND (coalesce(json_extract(a.body,'$.closed'),0)=0
          ${includeAutoClosed ? "OR coalesce(json_extract(a.body,'$.autoCleanupClosed'),0)=1" : ''})`).all()
      .find(candidate => {
        const binding = JSON.parse(candidate.body)?.binding ?? {};
        return [binding.threadId, binding.sessionId, binding.nativeSessionId]
          .filter(value => typeof value === 'string')
          .some(value => value.toLowerCase() === wanted);
      });
    if (!row) return undefined;
    return { agentId: row.agentId, ownerId: row.ownerId, name: row.name, target: row.target,
      state: row.state, logicalSessionId: row.logicalSessionId, binding: JSON.parse(row.body).binding ?? null };
  }
  /**
   * Direct children of a managed record, whatever owner they belong to: a name
   * created from inside another managed session is its child even though that
   * session has its own owner id.
   */
  childrenOf(agentId) {
    if (typeof agentId !== 'string' || !agentId) return [];
    return this.db.prepare(`SELECT id FROM agents INDEXED BY agents_parent_v2
      WHERE json_extract(body,'$.parentAgentId')=? ORDER BY name`).all(agentId)
      .map(row => this.get(row.id)).filter(Boolean);
  }
  /** Whole descendant closure beneath these records, breadth first. */
  descendantsOf(agentIds) {
    const seen = new Set(agentIds);
    const found = [];
    let frontier = [...agentIds];
    while (frontier.length) {
      const next = [];
      for (const id of frontier) {
        for (const child of this.childrenOf(id)) {
          if (seen.has(child.agentId)) continue;
          seen.add(child.agentId); found.push(child); next.push(child.agentId);
        }
      }
      frontier = next;
    }
    return found;
  }
  /** All managed records, optionally scoped to one owner. */
  list(owner) {
    const rows = owner === undefined
      ? this.db.prepare('SELECT body FROM agents ORDER BY name').all()
      : this.db.prepare('SELECT body FROM agents WHERE owner=? ORDER BY name').all(owner);
    return rows.map(row => this.#readAgent(row.body));
  }
  /**
   * Name and lifecycle only for one owner, read from the covering lifecycle index:
   * a list filter must not load a record body (or its observation tree) to decide
   * whether that name belongs in the answer. `closed` is kept because a
   * `cleanup_failed` name is closed but still must be found by a state query.
   */
  listMemberIdentities({ openOnly = false } = {}) {
    return this.db.prepare(`SELECT id AS agentId,owner AS ownerId,name,json_extract(body,'$.parentAgentId') AS parentAgentId,
      json_extract(body,'$.sessionId') AS sessionId,
      json_extract(body,'$.closed') AS closed,json_extract(body,'$.state') AS state,json_extract(body,'$.target') AS target,
      json_extract(body,'$.workspace') AS workspace,json_extract(body,'$.rootWorkspace') AS rootWorkspace,
      json_extract(body,'$.updatedAt') AS updatedAt,json_extract(body,'$.createdAt') AS createdAt,
      json_extract(body,'$.lifetime') AS lifetime,json_extract(body,'$.cleanupRosterTicket') AS cleanupRosterTicket,
      json_extract(body,'$.revivedFrom') AS revivedFrom,json_extract(body,'$.error.code') AS errorCode,
      json_extract(body,'$.callerWorkspace') AS callerWorkspace,json_extract(body,'$.cleanupSingleOnly') AS cleanupSingleOnly,
      json_extract(body,'$.task.taskId') AS taskId,json_extract(body,'$.task.state') AS taskState,
      json_extract(body,'$.task.treeUnavailable') AS treeUnavailable,
      json_type(body,'$.task.legacyAutomaticResult')='object' AS legacyAutomaticResult FROM agents
      ${openOnly ? "INDEXED BY agents_lifecycle_v2 WHERE coalesce(json_extract(body,'$.closed'),0)=0" : ''} ORDER BY name`).all()
      .map(({ taskId, taskState, treeUnavailable, legacyAutomaticResult, closed, errorCode, cleanupSingleOnly, ...row }) => ({
        ...row, closed: Boolean(closed), ...(cleanupSingleOnly ? { cleanupSingleOnly: true } : {}),
        ...(errorCode == null ? {} : { error: { code: errorCode } }),
        task: taskId == null ? undefined : { taskId, state: taskState, treeUnavailable, legacyAutomaticResult: Boolean(legacyAutomaticResult) },
      }));
  }

  listWorktreeReferences() {
    return this.db.prepare(`SELECT id AS agentId,json_extract(body,'$.worktreePath') AS worktreePath,
      json_extract(body,'$.workspace') AS workspace,json_extract(body,'$.callerWorkspace') AS callerWorkspace,
      json_extract(body,'$.worktreeMerge.path') AS mergePath,json_extract(body,'$.worktreeMerge.isolation.tree') AS isolationTree
      FROM agents`).all().map(({ mergePath, isolationTree, ...row }) => ({
        ...row, ...(mergePath || isolationTree ? { worktreeMerge: { path: mergePath,
          ...(isolationTree ? { isolation: { tree: isolationTree } } : {}) } } : {}),
      }));
  }

  listGcWorktreeCandidates() {
    return this.db.prepare(`SELECT id AS agentId, json_extract(body,'$.lifetime') AS lifetime,
      coalesce(json_extract(body,'$.task.finishedAt'),json_extract(body,'$.updatedAt'),json_extract(body,'$.createdAt')) AS stamp
      FROM agents WHERE json_extract(body,'$.state') IN ('idle','completed')
        AND coalesce(json_extract(body,'$.worktreePath'),'')<>'' ORDER BY name`).all();
  }

  hasMonitorSelfHealWork() {
    return Boolean(this.db.prepare(`SELECT 1 FROM agents WHERE coalesce(json_extract(body,'$.closed'),0)=0
      AND (json_extract(body,'$.sleep') OR json_type(body,'$.sleep')='object' OR json_extract(body,'$.target')='codex-desktop'
        OR EXISTS (SELECT 1 FROM backend_state WHERE agent=agents.id AND body NOT IN ('null','false','0','""'))) LIMIT 1`).get());
  }

  listNames(owner) {
    return this.db.prepare(`SELECT id, name, json_extract(body,'$.state') AS state,
      coalesce(json_extract(body,'$.closed'),0) AS closed
      FROM agents INDEXED BY agents_lifecycle_v2
      WHERE owner=? ORDER BY name`).all(owner).map(row => ({ id: row.id, name: row.name,
        state: row.state ?? undefined, closed: row.closed === 1 }));
  }
  transportCandidates({ probe = false } = {}) {
    return this.db.prepare(`SELECT id FROM agents WHERE json_type(body,'$.cleanupRosterTicket') IS NULL
      AND coalesce(json_extract(body,'$.closed'),0)=0 AND json_extract(body,'$.target')='codex-desktop' AND (
      json_type(body,'$.transportNextAttemptAt') IS NOT NULL OR
      (json_extract(body,'$.state') IN ('reconnecting','delivery_pending') AND coalesce(json_extract(body,'$.transportLegacyCleared'),0)=0 AND json_extract(body,'$.error.code') IN
        ('codex-native-rpc-unavailable','codex-native-rpc-timeout','codex-native-rpc-response-timeout','codex-native-rpc-closed')) OR
      EXISTS (SELECT 1 FROM json_each(body,'$.task.dispatches') d WHERE coalesce(json_extract(d.value,'$.accepted'),0)=0 AND (
        json_type(d.value,'$.transportNextAttemptAt') IS NOT NULL OR
        (json_extract(d.value,'$.state')='retrying' AND coalesce(json_extract(d.value,'$.transportLegacyCleared'),0)=0 AND json_extract(d.value,'$.error.code') IN
          ('codex-native-rpc-unavailable','codex-native-rpc-timeout','codex-native-rpc-response-timeout','codex-native-rpc-closed')) OR
        (?1=0 AND json_extract(d.value,'$.state') IN ('unknown','sending','queued')))) OR
      (?1=0 AND EXISTS (SELECT 1 FROM supplements q WHERE q.agent=agents.id
        AND q.task=json_extract(body,'$.task.taskId') AND q.status IN ('queued','sending','unknown'))))`).all(probe ? 1 : 0).map(row => row.id);
  }
  count(owner) {
    return this.db.prepare(owner === undefined ? 'SELECT count(*) AS count FROM agents' : 'SELECT count(*) AS count FROM agents WHERE owner=?')
      .get(...(owner === undefined ? [] : [owner])).count;
  }
  // These projections keep periodic checks and shared-monitor scans independent
  // of task/report/history body size. Full records are loaded only for an agent
  // whose worker or delivery poll is actually about to run.
  // The covering expression index stores these fields at write time. Selecting
  // json_extract alone still reparses every large body unless the scan uses it;
  // SQLite maintains it even when another/older connection updates the roster.
  hasSleeping() { return this.listSleeping().length > 0; }
  listSleeping() {
    // Derived from the same cached sweep: one index scan serves sleeping checks,
    // idle-monitor scans and the monitor's own candidate list.
    return this.listWorkerCandidates().filter(row => row.sleep && ACTIVE_TARGETS.includes(row.target)).map(row => ({
      agentId: row.agentId, ownerId: row.ownerId, sessionId: row.sessionId, state: row.state,
      task: row.task, sleep: row.sleep, hasSupplement: row.hasSupplement,
    }));
  }
  /**
   * Hash -> agentId for every name. The managed host writes one state file per name,
   * named sha256(owner + newline + agent), so a file event names exactly one record to
   * poll instead of the whole roster. Only id and owner are selected, never the body:
   * a closed name is kept in the map because a hint for it costs one rejected poll,
   * while filtering it would read every body on every rebuild.
   */
  wakeIndex() {
    return this.projection('wake-index', () => {
      const index = new Map();
      for (const row of this.db.prepare('SELECT id, owner FROM agents').all()) {
        index.set(createHash('sha256').update(`${row.owner}\n${row.id}`).digest('hex'), row.id);
      }
      return index;
    });
  }
  listPendingDeliveries() {
    return this.db.prepare(`SELECT id AS agentId, json_extract(body,'$.sleep.taskId') AS taskId,
      json_extract(body,'$.sleep.sessionId') AS sessionId
      FROM agents INDEXED BY agents_lifecycle_v2
      WHERE json_extract(body,'$.sleep') IS NOT NULL AND json_type(body,'$.sleep')='object'
        AND json_extract(body,'$.target') IN (${ACTIVE_TARGETS.map(() => '?').join(',')})
        AND coalesce(json_extract(body,'$.callbackBlocked'),0)=0
        AND (EXISTS (SELECT 1 FROM json_each(json_extract(agents.body,'$.task.reports')) AS report
              WHERE coalesce(json_extract(report.value,'$.delivery.state'),'') NOT IN ('delivered','blocked'))
          OR EXISTS (SELECT 1 FROM json_each(agents.body,'$.observation.questions') AS question
              WHERE json_extract(question.value,'$.state')='pending'
              AND NOT EXISTS (SELECT 1 FROM json_each(agents.body,'$.task.questionNotices') AS notice
                WHERE notice.key=CAST(json_extract(question.value,'$.id') AS TEXT)
                AND json_extract(notice.value,'$.state') IN ('delivered','blocked'))))
      ORDER BY name`).all(...ACTIVE_TARGETS).map(row => ({ agentId: row.agentId, taskId: row.taskId, sessionId: row.sessionId }));
  }
  listWorkerCandidates() {
    return this.scanProjection('candidates', () => {
      // The lifecycle index supplies the eligibility fields and the report array.
      // Read target and cleanup details from the body only for surviving rows.
      return this.db.prepare(`WITH queued AS MATERIALIZED (
        SELECT agent, task FROM supplements WHERE status IN ('queued','sending','unknown')
      ) SELECT id AS agentId, owner AS ownerId, json_extract(body,'$.sessionId') AS sessionId,
        json_extract(body,'$.parentAgentId') AS parentAgentId,
        json_extract(body,'$.target') AS target,
        json_extract(body,'$.state') AS state, json_extract(body,'$.closed') AS closed, json_extract(body,'$.callbackBlocked') AS callbackBlocked,
        json_extract(body,'$.sleep') AS sleep, json_extract(body,'$.task.taskId') AS taskId,
        json_extract(body,'$.task.state') AS taskState, json_extract(body,'$.task.startedAt') AS startedAt,
        json_extract(body,'$.task.failure') AS taskFailure, json_extract(body,'$.task.treeUnavailable') AS treeUnavailable,
        json_extract(body,'$.updatedAt') AS updatedAt, json_extract(body,'$.transportNextAttemptAt') AS transportNextAttemptAt,
        json_extract(body,'$.releaseState') AS releaseState, json_extract(body,'$.lifetime') AS lifetime,
        json_extract(body,'$.cleanupDestroyIntent') AS cleanupDestroyIntent, json_extract(body,'$.nativeDestroyed') AS nativeDestroyed,
        json_type(body,'$.cleanupRosterTicket') IS NOT NULL AS cleanupRosterTicket,
        json_extract(body,'$.autoCleanupClosed') AS autoCleanupClosed, json_extract(body,'$.cleanupReadRetries') AS cleanupReadRetries,
        json_extract(body,'$.retryAttempts') AS retryAttempts, json_extract(body,'$.cleanupSingleOnly') AS cleanupSingleOnly,
        json_extract(body,'$.task.cancelPending') AS cancelPending,
        (SELECT json_group_array(json_object('id',r.value->>'id','final',r.value->>'final','failure',r.value->>'failure',
          'treeSettledConfirmed',r.value->>'treeSettledConfirmed','treeReleased',r.value->>'treeReleased',
          'createdAt',r.value->>'createdAt','delivery',json_object('state',r.value->>'$.delivery.state',
            'nextAttemptAt',r.value->>'$.delivery.nextAttemptAt','transportNextAttemptAt',r.value->>'$.delivery.transportNextAttemptAt',
            'waitingForTree',r.value->>'$.delivery.waitingForTree','treeReleaseAt',r.value->>'$.delivery.treeReleaseAt')))
          FROM json_each(json_extract(body,'$.task.reports')) r) AS reports,
        (SELECT json_group_array(json_object('kind',d.value->>'kind','state',d.value->>'state','accepted',d.value->>'accepted',
          'nextAttemptAt',d.value->>'nextAttemptAt','transportNextAttemptAt',d.value->>'transportNextAttemptAt','compactSwitchFrom',d.value->>'compactSwitchFrom'))
          FROM json_each(body,'$.task.dispatches') d) AS dispatches,
        (SELECT json_group_object(q.value->>'id',json_object('state',n.value->>'state','createdAt',n.value->>'createdAt',
          'nextAttemptAt',n.value->>'nextAttemptAt','transportNextAttemptAt',n.value->>'transportNextAttemptAt',
          'waitingForTree',n.value->>'waitingForTree','treeReleaseAt',n.value->>'treeReleaseAt'))
          FROM json_each(body,'$.observation.questions') q LEFT JOIN json_each(body,'$.task.questionNotices') n ON n.key=q.value->>'id'
          WHERE q.value->>'state'='pending' AND q.value->>'id' IS NOT NULL) AS notices, json_extract(body,'$.nextAttemptAt') AS nextAttemptAt,
        json_extract(body,'$.task.cancelRequested') AS cancelRequested,
        json_extract(body,'$.task.cancelVerified') AS cancelVerified,
        json_extract(body,'$.task.cancelTreeSettled') AS cancelTreeSettled,
        json_extract(body,'$.task.autoCleanupPending') AS autoCleanupPending,
        (id,json_extract(body,'$.task.taskId')) IN (SELECT agent,task FROM queued) AS hasSupplement
        FROM agents INDEXED BY agents_lifecycle_v2
        WHERE id NOT IN (SELECT id FROM agents WHERE json_extract(body,'$.target')='claude-desktop')
          AND (coalesce(json_extract(body,'$.state'),'') NOT IN ('idle','completed','failed','cancelled')
            OR json_extract(body,'$.sleep') IS NOT NULL
            OR json_extract(body,'$.task.taskId') IS NULL
            OR json_extract(body,'$.nextAttemptAt') IS NOT NULL
            OR (json_extract(body,'$.task.cancelRequested')=1 AND NOT (
              coalesce(json_extract(body,'$.task.cancelVerified'),0)=1
              AND coalesce(json_extract(body,'$.task.cancelTreeSettled'),0)=1))
            OR id IN (SELECT id FROM agents WHERE json_extract(body,'$.task.autoCleanupPending')=1)
            OR hasSupplement
            OR (id,owner) IN (SELECT s.agent,s.owner FROM submissions AS s WHERE ${backgroundSubmissionDebt})
            OR EXISTS (SELECT 1 FROM json_each(json_extract(body,'$.task.reports')) AS report
              WHERE coalesce(json_extract(report.value,'$.delivery.state'),'') NOT IN ('delivered','blocked')))
        ORDER BY name`).all().map(row => {
        const questionNotices = JSON.parse(row.notices);
        return workerCandidate({
          ...row, sleep: JSON.parse(row.sleep), releaseState: JSON.parse(row.releaseState),
          closed: Boolean(row.closed), callbackBlocked: Boolean(row.callbackBlocked),
          nativeDestroyed: Boolean(row.nativeDestroyed), autoCleanupClosed: Boolean(row.autoCleanupClosed),
          cleanupSingleOnly: Boolean(row.cleanupSingleOnly),
          cleanupRosterTicket: Boolean(row.cleanupRosterTicket),
          task: { ...row, state: row.taskState, failure: row.taskFailure, cancelRequested: Boolean(row.cancelRequested),
            cancelVerified: Boolean(row.cancelVerified), cancelTreeSettled: Boolean(row.cancelTreeSettled),
            cancelPending: Boolean(row.cancelPending), reports: JSON.parse(row.reports),
            dispatches: JSON.parse(row.dispatches), questionNotices },
          observation: { questions: Object.keys(questionNotices).map(id => ({ id, state: 'pending' })) },
        }, Boolean(row.hasSupplement));
      });
    });
  }
  /**
   * Insert one record. With `requireOpenParent` a child is only written while the parent
   * it names still exists and is open — one statement, so a create that read the parent
   * before an automatic cleanup closed the tree cannot slip a new child in afterwards.
   */
  insert(record, { requireOpenParent = false, intake = false, expectedParent, boardRoute } = {}) {
    const parentId = record.parentAgentId;
    const transaction = !this.db.isTransaction;
    if (transaction) this.db.exec('BEGIN IMMEDIATE');
    try {
      if (parentId) this.assertExitMembersAvailable([parentId, record.agentId]);
      if (boardRoute !== undefined) this.#assertPendingBoardRestore(record, boardRoute);
      else if (intake) this.assertIntakeOpen();
      if (expectedParent !== undefined) this.#assertManagedParent(record, expectedParent);
      const body = writeColdBody(this.db, record.agentId, '', JSON.stringify({ ...record, parentBaseline: parentId ?? null }),
        { hints: record.observation?.tree?.nodes });
      if (expectedParent === undefined && requireOpenParent && typeof parentId === 'string' && parentId) {
        const inserted = this.db.prepare(`INSERT INTO agents(id,owner,name,body)
          SELECT ?1,?2,?3,?4 FROM agents AS parent
          WHERE parent.id=?5 AND coalesce(json_extract(parent.body,'$.closed'),0)=0`)
          .run(record.agentId, record.ownerId, record.name, body, parentId).changes === 1;
        if (!inserted) {
          const parent = this.db.prepare('SELECT 1 AS found FROM agents WHERE id=?').get(parentId);
          throw parent
            ? Object.assign(new Error('The parent session is closed, so this subagent was not created.'), { code: 'parent-closed' })
            : Object.assign(new Error('The parent session no longer exists, so this subagent was not created.'), { code: 'parent-missing' });
        }
      } else this.db.prepare('INSERT INTO agents(id,owner,name,body) VALUES (?,?,?,?)')
        .run(record.agentId, record.ownerId, record.name, body);
      if (transaction) this.db.exec('COMMIT');
    } catch (error) {
      if (transaction) this.db.exec('ROLLBACK');
      if (String(error.message).includes('UNIQUE')) throw Object.assign(new Error('A subagent with this name already exists in this chat.'), { code: 'name-in-use' });
      throw error;
    }
    this.#readTurns.set(record, turnOf(record));
    record.parentBaseline = parentId ?? null;
    this.touched(record.agentId);
  }

  #assertPendingBoardRestore(record, route) {
    const pending = this.db.prepare(`SELECT stub.name, stub.agentPath, stub.parentAgentId FROM team_board_routes AS route
      JOIN team_agent_stubs AS stub ON stub.agentId=route.targetAgent AND stub.rootOwner=route.rootOwner
      WHERE route.status='pending' AND route.rootOwner=? AND route.seq=? AND route.requestId=? AND route.targetAgent=?
        AND stub.owner=? AND stub.target=? AND stub.expiresAt>?`)
      .get(route.rootOwner, route.seq, route.requestId, record.revivedFrom ?? null,
        record.ownerId, record.target, new Date().toISOString());
    const parent = pending?.parentAgentId && this.get(pending.parentAgentId);
    if (!pending || stubMemberName(pending) !== record.name || record.workspaceMode !== undefined
        || (record.parentAgentId ?? null) !== (parent?.agentId ?? null)
        || !this.boardRouteAllowed(record.revivedFrom, route.requestId)) {
      throw handoverError('board-route-stale', 'The pending board route no longer authorizes this archived member.');
    }
  }

  #assertManagedParent(record, expected) {
    const denied = message => Object.assign(new Error(message), { code: 'permission-denied' });
    if (!expected?.agentId || record.parentAgentId !== expected.agentId) throw denied('A managed child needs its verified direct parent.');
    const parent = this.get(expected.agentId);
    if (!parent)
      throw Object.assign(new Error('The parent session no longer exists, so this subagent was not created.'), { code: 'parent-missing' });
    if (parent.closed)
      throw Object.assign(new Error('The parent session is closed, so this subagent was not created.'), { code: 'parent-closed' });
    if (!expected.workspace || parent.workspace !== expected.workspace)
      throw Object.assign(new Error('The direct parent workspace binding changed during creation.'), { code: 'worktree-binding-changed' });
    const task = parent.task;
    if (parent.agentId !== expected.agentId || !expected.ownerId || parent.ownerId !== expected.ownerId || !managedCliTargets.has(expected.target)
        || parent.target !== expected.target || !expected.taskId || task?.taskId !== expected.taskId
        || !expected.requestId || activeManagedRequestId(task) !== expected.requestId
        || isCancelledRound(parent) || closedRoundStates.has(parent.state) || closedRoundStates.has(task.state)
        || task.result || task.reports?.some(report => report.final)
        || this.db.prepare("SELECT 1 FROM submissions WHERE agent=? AND task=? AND kind='report' AND final=1 LIMIT 1")
          .get(parent.agentId, task.taskId)) {
      throw denied('This caller has no active managed dispatch.');
    }
  }
  /**
   * WAL-aware commit counter for this connection. It changes when another
   * connection commits, and does not change for this connection's own writes, so
   * a listener can tell an external change from the echo of its own poll.
   */
  dataVersion() {
    const row = this.#pollStatement('PRAGMA data_version').get();
    return row?.data_version ?? row?.DATA_VERSION;
  }
  /**
   * Stable identity of this roster: sha256 of the canonical absolute database
   * path (case-normalized on Windows). It answers "which database is this service
   * serving" without carrying a credential, so a listener for another roster can
   * never be mistaken for ours.
   */
  identity() {
    const location = this.location === ':memory:'
      ? ':memory:'
      : (process.platform === 'win32' ? this.location.toLowerCase() : this.location);
    return createHash('sha256').update(location).digest('hex');
  }
  /** Does this exact name still own its row? A skip must not hide a removal. */
  stillPresent(record) {
    return this.db.prepare('SELECT 1 AS found FROM agents WHERE id=? AND owner=? AND name=?')
      .get(record.agentId, record.ownerId, record.name) !== undefined;
  }
  save(record, options = {}) {
    const { dispatch = false, expectedTurn = record, advanceTurn = false, retryInline = true } = options;
    if ((['completed', 'failed', 'cancelled'].includes(record.state)
        || ['completed', 'failed', 'cancelled'].includes(record.task?.state)
        || record.lifetime === 'persistent' && record.state === 'idle')
      && record.observation?.messages?.length > retainedMessages) {
      record.observation = { ...record.observation, messages: record.observation.messages.slice(-retainedMessages) };
    }
    const expected = this.#readTurns.get(expectedTurn) ?? turnOf(expectedTurn);
    const [taskId, , , sessionId, revision] = expected;
    const changedTurn = advanceTurn || (record.task?.taskId ?? null) !== taskId || (record.sessionId ?? null) !== sessionId;
    const recordParent = record.parentAgentId ?? null;
    const parentSnapshot = expectedTurn && typeof expectedTurn === 'object' && expectedTurn !== record
      && expectedTurn.agentId === record.agentId ? expectedTurn : null;
    let resolvedBaseline = kUnset;
    if (Object.hasOwn(options, kRetryBaseline)) {
      resolvedBaseline = options[kRetryBaseline];
    } else if (hasParentBaseline(record)) {
      resolvedBaseline = record.parentBaseline;
    } else if (hasParentBaseline(parentSnapshot)) {
      resolvedBaseline = parentSnapshot.parentBaseline;
    }
    const unmodifiedParent = resolvedBaseline !== kUnset && recordParent === resolvedBaseline;
    const preserveDbParent = !changedTurn && unmodifiedParent;
    if (changedTurn) record.turnRevision = revision + 1;
    else if (revision) record.turnRevision = revision;
    else delete record.turnRevision;
    if (record.task?.taskId) {
      const prior = this.get(record.agentId);
      captureNativeQuestionHistory(record, prior?.ownerId === record.ownerId ? prior : undefined);
      if (prior?.ownerId === record.ownerId && prior.task?.taskId === record.task.taskId) {
        // Polls may hold an earlier body while a different connection delivers
        // a parent answer directly to this member's wait.
        for (const answer of prior.task.answers ?? []) {
          if (!answer.inlineWait) continue;
          const answers = record.task.answers ??= [];
          const index = answers.findIndex(item => item.answerId === answer.answerId);
          if (index < 0) answers.push(answer);
          else answers[index] = answer;
          const dispatches = record.task.dispatches ??= [];
          const dispatch = prior.task.dispatches.find(item => item.requestId === answer.answerId);
          if (dispatch && !dispatches.some(item => item.requestId === dispatch.requestId)) {
            dispatches.splice(Math.max(0, dispatches.length - 1), 0, dispatch);
          }
        }
        for (const saved of prior.task.reports ?? []) {
          if (!saved.delivery?.supersededByFinal && saved.delivery?.pullAck?.ownerId !== record.ownerId) continue;
          const report = record.task.reports?.find(item => item.id === saved.id);
          if (report) report.delivery = saved.delivery;
          else (record.task.reports ??= []).push(saved);
        }
        for (const [id, notice] of Object.entries(prior.task.questionNotices ?? {})) {
          if (expiredQuestionNotice(notice) || notice.supersededByFinal) (record.task.questionNotices ??= {})[id] = notice;
        }
      }
      this.#hideExpiredQuestions(record);
    }
    // Nothing durable changed: this record still serialises to exactly the body we
    // read or wrote last, so this save would rewrite megabytes for nothing. The
    // statement below parses the body once per json() argument and rebuilds the
    // expression index, which is the single largest cost of a quiet round.
    // Read the commit counter before the UPDATE so a later external commit cannot
    // be stamped onto the body returned by this write.
    const version = this.dataVersion();
    const cached = this.bodies.get(record.agentId);
    const candidate = JSON.stringify(record);
    const removeNullParent = record.parentAgentId === null && Object.hasOwn(record, 'parentAgentId');
    const sameBody = cached?.version === version && cached.changed === this.agentChanges()
      ? cached.text === candidate
      : Boolean(this.db.prepare('SELECT 1 FROM agents WHERE id=? AND body=?').get(record.agentId, candidate));
    if (!dispatch && sameBody && !removeNullParent && !hasArchiveHints(record.observation?.tree?.nodes) && this.#hasTurn(record, expected)) {
      this.#syncSavedParent(record, parentSnapshot, recordParent, preserveDbParent, record.updatedAt);
      return true;
    }
    record.updatedAt = new Date().toISOString();
    if (this.woken.has(record.agentId)) delete record.sleep;
    // A plain second serialisation: a body can carry a nested updatedAt of its own, and
    // matching the recency stamp as text is not worth the risk of writing the wrong
    // one. Real writes are rare; quiet rounds never reach this line.
    const body = JSON.stringify(record);
    // A watcher or sender can wake without the operation lock. Never restore a
    // sleep marker from an older in-memory poll after that atomic wake.
    const sleeping = "CASE WHEN json_type(body,'$.sleep') IS NULL THEN json_remove(?1,'$.sleep') WHEN json_extract(body,'$.sleep.wakePending')=1 AND json_extract(body,'$.sleep.taskId')=json_extract(?1,'$.sleep.taskId') THEN json_set(?1,'$.sleep.wakePending',json('true')) ELSE ?1 END";
    // Children can finish while their parent holds an older in-memory view.
    // Preserve the atomic handoff for this task when that parent next saves.
    const snapshots = `CASE WHEN json_extract(body,'$.task.taskId')=json_extract(?1,'$.task.taskId') AND json_type(body,'$.task.childSnapshots')='array' THEN json_set(${sleeping},'$.task.childSnapshots',json_extract(body,'$.task.childSnapshots')) ELSE ${sleeping} END`;
    const input = record.task?.dispatches?.at(-1)?.compactSwitchFrom || record.task?.compactSwitchGrantedRun
      ? `CASE WHEN json_extract(body,'$.task.taskId')=json_extract(?1,'$.task.taskId')
      AND json_type(body,'$.task.compactSwitchGrantedRun')='text'
      THEN json_set(${snapshots},'$.task.compactSwitchGrantedRun',json_extract(body,'$.task.compactSwitchGrantedRun'))
      ELSE ${snapshots} END` : snapshots;
    // Everything this connection keeps from the row as it is now: a wake that arrived
    // without the lock, the child snapshot handoff, the cancel evidence and the supplement
    // wake. This is the inner merge; the outer CASE adds one guarantee on top of it.
    const merged = `CASE
      WHEN json_extract(body,'$.state')='cleaning' AND coalesce(json_extract(${input},'$.state'),'') NOT IN ('cleaning','cleanup_failed')
      THEN json_set(${input},'$.state','cleaning','$.closed',json('true'))
      WHEN json_extract(body,'$.task.taskId')=json_extract(${input},'$.task.taskId') AND json_extract(body,'$.task.cancelRequested')=1
      THEN json_set(${input},'$.task.cancelRequested',json('true'),'$.task.cancelAccepted',json(CASE WHEN json_extract(body,'$.task.cancelAccepted')=1 THEN 'true' ELSE 'false' END),'$.task.cancelPending',json(CASE WHEN json_extract(body,'$.task.cancelPending')=1 THEN 'true' ELSE 'false' END),'$.state',CASE WHEN json_extract(${input},'$.task.cancelRequested')=1 THEN json_extract(${input},'$.state') WHEN coalesce(json_extract(${input},'$.task.treeUnavailable'),'')='codex-thread-not-found' THEN 'failed' ELSE 'running' END)
      WHEN json_extract(${input},'$.state')='idle' AND json_extract(body,'$.task.taskId')=json_extract(${input},'$.task.taskId')
        AND EXISTS (SELECT 1 FROM supplements WHERE agent=agents.id AND status IN ('queued','sending','unknown'))
      THEN json_set(${input},'$.state','running')
      ELSE ${input} END`;
    // A row an automatic claim closed stays closed, and keeps the mark that says why,
    // whichever branch above matched and whether or not the caller's copy still knew:
    // the closure is restored from the row, never from the copy.
    // Dispatch preparation and receipts can outlive the name's lease. Check the
    // task and its terminal state in the same write that merges the record.
    const fence = dispatch ? `
      AND json_extract(body,'$.task.taskId')=?10
      AND coalesce(json_extract(body,'$.closed'),0)=0
      AND coalesce(json_extract(body,'$.state'),'') NOT IN ('failed','cancelled','completed')
      AND coalesce(json_extract(body,'$.task.state'),'') NOT IN ('failed','cancelled','completed')
      AND coalesce(json_extract(body,'$.task.treeUnavailable'),'')<>'codex-thread-not-found'
      AND json_type(body,'$.task.legacyAutomaticResult') IS NULL
      AND NOT EXISTS (SELECT 1 FROM json_each(body,'$.task.dispatches') AS old
        WHERE json_extract(old.value,'$.accepted')=1 AND NOT EXISTS
          (SELECT 1 FROM json_each(?1,'$.task.dispatches') AS incoming
           WHERE json_extract(incoming.value,'$.requestId')=json_extract(old.value,'$.requestId')
             AND json_extract(incoming.value,'$.accepted')=1
             AND (json_extract(old.value,'$.turnId') IS NULL OR json_extract(incoming.value,'$.turnId')=json_extract(old.value,'$.turnId'))
             AND (json_extract(old.value,'$.delivery') IS NULL OR json_extract(incoming.value,'$.delivery')=json_extract(old.value,'$.delivery'))))` : '';
    const inlineFence = `NOT EXISTS (SELECT 1 FROM json_each(body,'$.task.answers') AS saved
      WHERE json_extract(saved.value,'$.inlineWait')=1 AND json_extract(body,'$.task.taskId')=json_extract(?1,'$.task.taskId')
        AND NOT EXISTS (SELECT 1 FROM json_each(?1,'$.task.answers') AS incoming
          WHERE json_extract(incoming.value,'$.answerId')=json_extract(saved.value,'$.answerId')
            AND json_extract(incoming.value,'$.inlineWait')=1))`;
    const withClosure = `CASE
      WHEN coalesce(json_extract(body,'$.autoCleanupClosed'),0)=1
      THEN json_set(${merged},'$.closed',json('true'),'$.autoCleanupClosed',json('true'))
      ELSE ${merged} END`;
    // Keep a concurrent reparent when this same-turn caller left its parent unchanged.
    const bodyWithParent = preserveDbParent ? `CASE
      WHEN json_type(agents.body,'$.parentAgentId')='text'
      THEN json_set(${withClosure},'$.parentAgentId',json_extract(agents.body,'$.parentAgentId'),
        '$.parentBaseline',json_extract(agents.body,'$.parentAgentId'))
      ELSE json_set(json_remove(${withClosure},'$.parentAgentId'),'$.parentBaseline',json('null')) END` : `CASE
      WHEN json_type(${withClosure},'$.parentAgentId')='text'
      THEN json_set(${withClosure},'$.parentBaseline',json_extract(${withClosure},'$.parentAgentId'))
      ELSE json_set(json_remove(${withClosure},'$.parentAgentId'),'$.parentBaseline',json('null')) END`;
    const parentFence = preserveDbParent ? '' : `AND (
      json_extract(body,'$.parentAgentId') IS json_extract(?1,'$.parentAgentId') OR NOT EXISTS (
        SELECT 1 FROM leases WHERE expires>?15 AND key IN (
          'exit-member:' || agents.id,
          'exit-member:' || json_extract(agents.body,'$.parentAgentId'),
          'exit-member:' || json_extract(?1,'$.parentAgentId'))))`;
    const legacy = "NOT EXISTS (SELECT 1 FROM schema_meta WHERE key='cold-history-v1' AND value<>'legacy')";
    const update = (modeFence = '1') => this.db.prepare(`UPDATE agents SET body=${bodyWithParent}
      WHERE id=?2 AND owner=?3 AND name=?4 AND json_type(body,'$.cleanupRosterTicket') IS NULL
        AND ${turnMatches} AND ${modeFence}
        AND (json_type(body,'$.cleanupDestroyIntent') IS NULL OR (
          json_extract(body,'$.cleanupDestroyIntent') IS ?12
          AND (json_extract(?1,'$.closed')=1 AND json_extract(?1,'$.state') IN ('cleaning','cleanup_failed')
            AND json_extract(?1,'$.cleanupDestroyIntent') IS json_extract(body,'$.cleanupDestroyIntent')
            OR ?14=1 AND json_extract(body,'$.cleanupDestroyIntent') NOT IN ('unknown','sending'))))
        AND (coalesce(json_extract(body,'$.nativeDestroyed'),0)=0 OR json_extract(?1,'$.nativeDestroyed')=1 OR (?14=1 AND ?13=1))
        AND (coalesce(json_extract(body,'$.cleanupSingleOnly'),0)=0 OR json_extract(?1,'$.cleanupSingleOnly')=1 OR ?14=1)
        AND (json_type(body,'$.worktreeMerge') IS NULL OR json_extract(body,'$.worktreeMerge.key')=?11)
        AND ${inlineFence} ${fence} ${parentFence} RETURNING body, json_extract(body,'$.parentAgentId') AS parentAgentId`)
      .get(body, record.agentId, record.ownerId, record.name, ...expected,
        record.task?.taskId ?? null, expectedTurn.worktreeMerge?.key ?? null,
        expectedTurn.cleanupDestroyIntent ?? null, Number(expectedTurn.nativeDestroyed === true), Number(changedTurn),
        ...(!preserveDbParent ? [Date.now()] : []));
    const hasPages = hasArchiveHints(record.observation?.tree?.nodes)
      || record.observation?.tree?.nodes?.some(n => n && (n.archived || n.archivedHistory === null));
    const write = () => {
      const previousBody = hasPages ? this.db.prepare('SELECT body FROM agents WHERE id=?').get(record.agentId)?.body : undefined;
      const result = update();
      if (!result) return result;
      const hot = writeColdBody(this.db, record.agentId, '', result.body, {
        previousBody, hints: record.observation?.tree?.nodes, keepSnapshots: !changedTurn,
      });
      if (hot !== result.body) {
        this.db.prepare('UPDATE agents SET body=? WHERE id=?').run(hot, record.agentId);
        result.body = hot;
      }
      return result;
    };
    // Old-format writers can still use one atomic UPDATE. Its mode predicate is
    // checked by SQLite under the same lock as the turn fence.
    const canWriteLegacy = !this.db.isTransaction && !hasPages && this.db.prepare('SELECT ' + legacy + ' AS yes').get().yes;
    let result = canWriteLegacy ? update(legacy) : undefined;
    if (!canWriteLegacy || !result && !this.db.prepare('SELECT ' + legacy + ' AS yes').get().yes) {
      result = this.db.isTransaction ? write() : this.#handoverTransaction(write);
    }
    if (dispatch && !result) return false;
    if (!result && this.#hasTurn(record, expected)) {
      const latest = this.get(record.agentId);
      if (latest?.cleanupDestroyIntent || latest?.nativeDestroyed && !record.nativeDestroyed) return false;
      if (latest.task?.taskId === record.task?.taskId && latest.task?.answers?.some(answer => answer.inlineWait
          && !record.task?.answers?.some(item => item.answerId === answer.answerId && item.inlineWait))) {
        return retryInline && this.save(record, { expectedTurn, advanceTurn, retryInline: false, [kRetryBaseline]: resolvedBaseline });
      }
    }
    if (!result && !preserveDbParent) {
      const priorParent = this.get(record.agentId)?.parentAgentId ?? null;
      if (recordParent !== priorParent) this.assertExitMembersAvailable([record.agentId, priorParent, recordParent]);
    }
    if (!result && this.stillPresent(record)
        && (!this.#hasTurn(record, expected) || this.get(record.agentId)?.worktreeMerge)) return false;
    if (!result && this.db.prepare("SELECT 1 FROM agents WHERE id=? AND json_type(body,'$.cleanupRosterTicket') IS NOT NULL").get(record.agentId))
      throw Object.assign(new Error('This subagent is closed by a roster cleanup ticket.'), { code: 'cleanup-claimed' });
    if (!result) throw new Error('This subagent instance has already been removed.');
    this.woken.delete(record.agentId);
    // The SQL may deliberately preserve an atomic wake or child snapshot that the
    // in-memory record did not have; RETURNING gives us that actual body so the next
    // read is a cache hit, not another trip through SQLite.
    const written = { text: result.body, version, changed: this.agentChanges() };
    this.bodies.set(record.agentId, written);
    // The SQL merge can keep row fields this copy lacks (child snapshots, a wake):
    // the copy is only current when it is byte-for-byte the body that was written.
    if (result.body === body) this.#bodyStamps.set(record, { version: written.version, changed: written.changed });
    else this.#bodyStamps.delete(record);
    this.#readTurns.set(record, turnOf(record));
    this.#syncSavedParent(record, parentSnapshot, result.parentAgentId, preserveDbParent, record.updatedAt);
    this.syncCandidate(record);
    this.dropProjections();
    return true;
  }
  requestCancel(record) {
    const changed = this.db.prepare(`UPDATE agents SET body=json_remove(json_set(body,'$.task.cancelRequested',json('true'),'$.task.cancelPending',json('true'),'$.task.cancelTreeSettled',json('false'),'$.state','running'),'$.nextAttemptAt')
      WHERE id=? AND owner=? AND name=? AND json_extract(body,'$.sessionId')=? AND json_extract(body,'$.task.taskId')=?
      AND coalesce(json_extract(body,'$.closed'),0)=0 AND coalesce(json_extract(body,'$.state'),'') NOT IN ('cleaning','cleanup_failed')
      AND json_type(body,'$.worktreeMerge') IS NULL
      AND json_type(body,'$.task.preemption') IS NULL
      AND json_extract(body,'$.task.preemptionEpoch') IS ?
      AND json_extract(body,'$.task.dispatches[#-1].requestId') IS ?
      AND coalesce(json_extract(body,'$.state'),'')<>'failed'
      AND coalesce(json_extract(body,'$.task.state'),'')<>'failed'
      AND json_extract(body,'$.task.failure') IS NULL`)
      .run(record.agentId, record.ownerId, record.name, record.sessionId, record.task?.taskId,
        record.task?.preemptionEpoch ?? null, record.task?.dispatches?.at(-1)?.requestId ?? null).changes === 1;
    if (changed) this.touched(record.agentId);
    return changed;
  }
  // The destructive write is bracketed by two durable CAS operations. Other
  // processes may change the task, parent or cleanup owner between either pair.
  compareAndSetCleanupIntent(record, from, to, {
    nativeDestroyed = false, nativeSessionRetained, allowOpen = false, singleOnly = allowOpen,
  } = {}) {
    const starting = from == null && to === 'ready';
    const confirmed = from === 'sending' && to === 'sending' && nativeDestroyed === true;
    if (!starting && !confirmed && !(from === 'ready' && to === 'sending')
        && !(from === 'sending' && ['ready', 'unknown'].includes(to))) return false;
    if (nativeDestroyed && !confirmed) return false;
    const fields = { cleanupDestroyIntent: to, closed: true, state: 'cleaning',
      ...(starting && singleOnly ? { cleanupSingleOnly: true } : {}),
      ...(confirmed ? { nativeDestroyed: true } : {}),
      ...(confirmed && nativeSessionRetained !== undefined ? { nativeSessionRetained } : {}) };
    const expected = this.#readTurns.get(record) ?? turnOf(record);
    const changed = this.db.prepare(`UPDATE agents SET body=json_patch(body,?1)
      WHERE id=?2 AND owner=?3 AND name=?4 AND ${turnMatches}
        AND json_type(body,'$.cleanupRosterTicket') IS NULL AND json_extract(body,'$.parentAgentId') IS ?10
        AND json_extract(body,'$.cleanupDestroyIntent') IS ?11 AND coalesce(json_extract(body,'$.nativeDestroyed'),0)=0
        AND (json_extract(body,'$.closed')=1 AND (
          ?11 IS NOT NULL OR
          (json_extract(body,'$.autoCleanupClosed')=1 AND json_extract(body,'$.cleanupReadRetries')>0
            AND json_extract(body,'$.cleanupReadRetries')=json_extract(body,'$.retryAttempts')) OR
          EXISTS (SELECT 1 FROM agents parent WHERE parent.id=?10 AND json_extract(parent.body,'$.closed')=1
            AND json_type(parent.body,'$.cleanupRosterTicket') IS NULL
            AND coalesce(json_extract(parent.body,'$.cleanupSingleOnly'),0)=0
            AND json_extract(parent.body,'$.cleanupDestroyIntent') IN ('ready','sending')))
          OR ?11 IS NULL AND ((?12=1 AND coalesce(json_extract(body,'$.closed'),0)=0)
            OR (json_extract(body,'$.worktreeMerge.worktreeRemoved')=1 AND json_extract(body,'$.worktreeMerge.closeRequired')=1
              AND json_extract(body,'$.worktreeMerge.key') IS ?13)))`)
      .run(JSON.stringify(fields), record.agentId, record.ownerId, record.name, ...expected, record.parentAgentId ?? null,
        from ?? null, Number(allowOpen === true && starting), record.worktreeMerge?.key ?? null).changes === 1;
    if (changed) { this.touched(record.agentId); Object.assign(record, fields); }
    return changed;
  }

  requestCleanup(record, verified = [], { discardWorktree = false } = {}) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const members = this.#matchedCleanupMembers(record, verified);
      if (!members) {
        this.db.exec('ROLLBACK');
        return false;
      }
      this.assertExitMembersAvailable(members.map(member => member.agentId));
      const changed = this.db.prepare(`UPDATE agents SET body=json_remove(json_set(body,'$.state','cleaning','$.closed',json('true'),
        '$.cleanupDestroyIntent',coalesce(json_extract(body,'$.cleanupDestroyIntent'),'ready')),'$.sleep','$.error','$.nextAttemptAt')
      WHERE id=? AND owner=? AND json_extract(body,'$.sessionId')=? AND json_type(body,'$.cleanupRosterTicket') IS NULL
        AND coalesce(json_extract(body,'$.cleanupSingleOnly'),0)=0
        AND (coalesce(json_extract(body,'$.state'),'')<>'cleaning' OR json_extract(body,'$.nativeDestroyed')=1
          OR json_extract(body,'$.cleanupDestroyIntent') IS NOT NULL OR (json_extract(body,'$.autoCleanupClosed')=1
            AND json_extract(body,'$.cleanupReadRetries')>0 AND json_extract(body,'$.cleanupReadRetries')=json_extract(body,'$.retryAttempts')))`)
        .run(record.agentId, record.ownerId, record.sessionId).changes === 1;
      if (changed) {
        for (const child of members.slice(1)) {
          this.db.prepare(`UPDATE agents SET body=json_set(body,'$.closed',json('true')) WHERE id=?`).run(child.agentId);
        }
        if (discardWorktree) this.db.prepare(`UPDATE agents SET body=json_set(body,'$.discardWorktree',json('true')) WHERE id=?`).run(record.agentId);
      }
      this.db.exec('COMMIT');
      if (changed) this.touched(record.agentId);
      return changed;
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  /**
   * What this whole tree — the name and every descendant, read from the roster itself —
   * still owes before an automatic cleanup may delete it. `pending` is the one debt
   * predicate every inbox reader uses; `blocked` counts notices whose text can never be
   * sent again and is therefore the only copy left.
   * @param {string} agentId Root of the tree.
   * @returns {{pending: number, blocked: number}} Counts across the tree.
   */
  autoCleanupHold(agentId) {
    if (typeof agentId !== 'string' || !agentId) return { pending: 0, blocked: 0 };
    this.#ensureSupplementsByAgentIndex();
    const row = this.db.prepare(`WITH RECURSIVE tree(id) AS (
        SELECT id FROM agents WHERE id=?1
        UNION
        ${rosterTreeChildrenSql('tree')}
      )
      SELECT coalesce(sum(CASE WHEN ${submissionDebtSql('s')} THEN 1 ELSE 0 END),0) AS pending,
        coalesce(sum(CASE WHEN json_extract(s.delivery,'$.state')='blocked'
          AND NOT (((s.kind='report' AND s.final=0) OR s.kind='ask') AND s.state='consumed' AND EXISTS (
            SELECT 1 FROM submissions AS f WHERE f.id=json_extract(s.delivery,'$.supersededByFinal')
              AND (s.kind='ask' OR s.rowid<f.rowid) AND ${sameRecipientSql('s', 'f')} AND ${realFinalSql('f')}
          )) THEN 1 ELSE 0 END),0) AS blocked
      FROM tree CROSS JOIN submissions AS s ON s.agent=tree.id`).get(agentId);
    // A supplement of any round in this tree is the caller's own text: queued ones are still
    // owed, a blocked one (expired, cancelled, final-submitted) is the only copy left.
    const supplements = this.db.prepare(`WITH RECURSIVE tree(id) AS (
        SELECT id FROM agents WHERE id=?1
        UNION
        ${rosterTreeChildrenSql('tree')}
      )
      SELECT coalesce(sum(CASE WHEN sup.status IN ('queued','sending','unknown') THEN 1 ELSE 0 END),0) AS pending,
        coalesce(sum(CASE WHEN sup.status='blocked' THEN 1 ELSE 0 END),0) AS blocked
      FROM tree CROSS JOIN supplements AS sup ON sup.agent=tree.id`).get(agentId);
    const expired = this.db.prepare(`WITH RECURSIVE tree(id) AS (
        SELECT id FROM agents WHERE id=?1
        UNION
        ${rosterTreeChildrenSql('tree')}
      )
      SELECT count(*) AS blocked FROM tree CROSS JOIN agents ON agents.id=tree.id
      WHERE json_extract(agents.body,'$.expired.retainBody')=1`).get(agentId);
    // An answer entered directly can have no supplement row. A final can seal
    // it before its native write, including on a child or an older round.
    const rounds = this.db.prepare(`WITH RECURSIVE tree(id) AS (
        SELECT id FROM agents WHERE id=?1
        UNION
        ${rosterTreeChildrenSql('tree')}
      ), rounds(agent, task) AS (
        SELECT a.id,json_extract(a.body,'$.task') FROM tree CROSS JOIN agents AS a ON a.id=tree.id
        UNION ALL SELECT h.agent,h.body FROM tree CROSS JOIN agent_history AS h ON h.agent=tree.id
      ) SELECT rounds.task, backend_state.body AS backend FROM rounds
        LEFT JOIN backend_state ON backend_state.agent=rounds.agent
        WHERE json_array_length(rounds.task,'$.answers')>0`).all(agentId);
    let pending = row.pending + supplements.pending;
    let blocked = row.blocked + supplements.blocked + expired.blocked;
    for (const round of rounds) {
      const task = JSON.parse(round.task);
      const backend = round.backend ? JSON.parse(round.backend) : undefined;
      for (const answer of task.answers) {
        const outcome = answerOutcome(task, answer, backend);
        if (outcome === 'blocked') blocked++;
        else if (outcome !== 'accepted') pending++;
      }
    }
    return { pending, blocked };
  }
  claimAutoCleanup(record, verified = []) {
    // One transaction for the check and the claim: a child that accepts a message while
    // this runs either lands before the hold (and blocks the delete) or after the tree is
    // closed (and is refused). The root keeps its own cancel and supplement gates.
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const hold = this.autoCleanupHold(record.agentId);
      const members = hold.pending === 0 && hold.blocked === 0 && this.#matchedCleanupMembers(record, verified);
      if (!members || this.#exitMembersBusy(members.map(member => member.agentId))) {
        this.db.exec('ROLLBACK');
        return false;
      }
      const changed = this.db.prepare(`UPDATE agents SET body=json_set(body,'$.closed',json('true'),'$.state','cleaning','$.autoCleanupClosed',json('true'),
        '$.cleanupDestroyIntent',coalesce(json_extract(body,'$.cleanupDestroyIntent'),'ready'))
        WHERE id=? AND owner=? AND json_extract(body,'$.task.taskId')=? AND coalesce(json_extract(body,'$.task.cancelRequested'),0)=0
        AND coalesce(json_extract(body,'$.closed'),0)=0
        AND NOT EXISTS (SELECT 1 FROM supplements WHERE agent=agents.id AND task=json_extract(agents.body,'$.task.taskId') AND status IN ('queued','sending','unknown','blocked'))`)
        .run(record.agentId, record.ownerId, record.task?.taskId).changes === 1;
      if (changed) {
        // Close the rest of the tree so no child can accept a new message while the
        // cleanup walks it. Each child keeps its own state: it is still cleaned up by its
        // own turn, never in parallel as a second cleanup.
        this.db.prepare(`WITH RECURSIVE tree(id) AS (
            SELECT id FROM agents WHERE id=?1
            UNION
            ${rosterTreeChildrenSql('tree')}
          )
          UPDATE agents SET body=json_set(body,'$.closed',json('true'),'$.autoCleanupClosed',json('true'))
          WHERE id IN (SELECT id FROM tree WHERE id<>?1)`).run(record.agentId);
      }
      this.db.exec('COMMIT');
      if (changed) this.touched(record.agentId);
      return changed;
    } catch (error) {
      this.db.exec('ROLLBACK');
      this.touched(record.agentId);
      throw error;
    }
  }
  cleanupTreeMatches(record, verified = []) {
    return Boolean(this.#matchedCleanupMembers(record, verified));
  }

  #matchedCleanupMembers(record, verified) {
    const current = this.get(record.agentId);
    if (!current || current.ownerId !== record.ownerId || current.task?.taskId !== record.task?.taskId
        || current.task?.preemption || current.cleanupRosterTicket) return null;
    const members = [current, ...this.descendantsOf([record.agentId])];
    const proof = new Map(verified.map(member => [member.agentId, JSON.stringify(member)]));
    if (verified.length && (members.length !== proof.size || members.some(member => proof.get(member.agentId) !== JSON.stringify(member)))) return null;
    const eligible = members.every(member => {
      if (member.task?.preemption || member.cleanupRosterTicket) return false;
      return !(member.worktreePath || member.unmergedWorktree || member.worktreeMerge) || proof.has(member.agentId);
    });
    return eligible ? members : null;
  }
  confirmCancel(record, result = {}) {
    const changed = this.db.prepare(`UPDATE agents SET body=json_set(body,'$.task.cancelAccepted',json('true'),'$.task.cancelPending',json(?1))
      WHERE id=?2 AND owner=?3 AND name=?4 AND ${turnMatches} AND json_extract(body,'$.task.cancelRequested')=1
        AND coalesce(json_extract(body,'$.state'),'')<>'failed'
        AND coalesce(json_extract(body,'$.task.state'),'')<>'failed'
        AND json_extract(body,'$.task.failure') IS NULL`)
      .run(result.cancelPending === true ? 'true' : 'false', record.agentId, record.ownerId, record.name, ...turnOf(record)).changes === 1;
    if (changed) this.touched(record.agentId);
    return changed;
  }
  // Update only the error, and never overwrite a different error that a later
  // attempt already recorded, so a delayed spawn failure cannot mask new state.
  setError(id, error, expected) {
    const body = JSON.stringify(error);
    const changed = this.db.prepare(`UPDATE agents SET body=json_set(body,'$.error',json(?)) WHERE id=?
      AND (json_type(body,'$.error') IS NULL OR json_extract(body,'$.error.code')=json_extract(?,'$.code'))
      AND (?=0 OR (${turnMatches}))`)
      .run(body, id, body, Number(Boolean(expected)), ...turnOf(expected ?? {})).changes === 1;
    if (changed) this.touched(id);
  }
  claimLease(key, holder, leaseMs) {
    const result = this.db.prepare(`INSERT INTO leases(key,holder,expires)
      SELECT ?,?,? WHERE ?<>'idle-monitor'
        OR NOT EXISTS (SELECT 1 FROM schema_meta WHERE key='intake-sealed' AND value='1')
      ON CONFLICT(key) DO UPDATE SET holder=excluded.holder,expires=excluded.expires WHERE leases.expires<? OR leases.holder=?`)
      .run(key, holder, Date.now() + leaseMs, key, Date.now(), holder);
    this.settle(result.changes);
    return Number(result.changes) > 0;
  }
  /** Replace an auxiliary lease only while the expected owner still holds its lease. */
  claimLeaseWhileHeld(key, holder, leaseMs, ownerKey, ownerHolder) {
    const now = Date.now();
    const result = this.db.prepare(`INSERT INTO leases(key,holder,expires)
      SELECT ?,?,? FROM leases WHERE key=? AND holder=? AND expires>?
      ON CONFLICT(key) DO UPDATE SET holder=excluded.holder,expires=excluded.expires`)
      .run(key, holder, now + leaseMs, ownerKey, ownerHolder, now);
    this.settle(result.changes);
    return Number(result.changes) > 0;
  }
  renewLease(key, holder, leaseMs) {
    const result = this.db.prepare('UPDATE leases SET expires=? WHERE key=? AND holder=?').run(Date.now() + leaseMs, key, holder);
    this.settle(result.changes);
    return Number(result.changes) > 0;
  }
  releaseLease(key, holder) {
    this.settle(this.db.prepare('DELETE FROM leases WHERE key=? AND holder=?').run(key, holder).changes);
  }
  /**
   * Raw submissions an explicit Codex ask_parent/report_parent left behind. They
   * are consumed by the same scoped state machine during a poll — this table is a
   * durable inbox, not a second task or notice machine, and ordinary final text
   * from a native turn is never recorded here.
   */
  enqueueSubmission({ id, ownerId, agentId, taskId, kind, message, final = false, created = new Date().toISOString(), silent = false, callbackRequest = null }) {
    if (!['ask', 'report'].includes(kind)) throw new Error('A submission must be an ask or a report.');
    // The notice is created with the row: an accepted message owes a delivery from the
    // moment it exists, so no reader has to invent its identity for it later.
    const notice = JSON.stringify({ id: submissionNoticeId(id), state: silent ? 'delivered' : 'pending',
      createdAt: created, ...(silent ? { silent: true } : {}) });
    const queued = this.db.prepare(`INSERT OR IGNORE INTO submissions(id,owner,agent,task,kind,message,final,created,state,consumed,delivery,callbackRequest)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(id, ownerId, agentId, taskId, kind, message, final ? 1 : 0, created,
        silent ? 'consumed' : 'pending', silent ? created : null, notice, callbackRequest).changes === 1;
    // A report body is durable before any exit can name it. An ask has its own
    // question notice and never needs a report page.
    if (kind === 'report') this.saveReportBody({ ownerId, agentId, taskId, submissionId: id, body: message, created });
    if (queued && !silent) this.scans.delete('candidates');
    this.settle(queued ? 1 : 0);
    return queued;
  }
  /**
   * Store the exact report text under the same submission identity every exit uses.
   * The first copy is authoritative: a retry of the same identity cannot rewrite it.
   */
  saveReportBody({ ownerId, agentId, taskId, submissionId, body, created = new Date().toISOString() }) {
    if (![ownerId, agentId, taskId, submissionId].every(value => typeof value === 'string' && value)) return false;
    if (typeof body !== 'string') return false;
    this.#ensureReportBodiesExpiryIndex();
    const at = Number.isFinite(Date.parse(created)) ? new Date(created).toISOString() : new Date().toISOString();
    // The task receipt is the retention anchor. A historical report with an old
    // creation time is still readable for seven days from the moment it enters the
    // body store, rather than expiring before it can be read.
    const expires = new Date(Math.max(Date.parse(at), Date.now()) + REPORT_BODY_RETENTION_MS).toISOString();
    // node:sqlite binds TEXT through a C string and truncates at the first NUL.
    // JSON encodes U+0000 as six characters and brings back the exact string.
    const encoding = body.includes('\u0000') ? 'json' : 'plain';
    const stored = encoding === 'json' ? JSON.stringify(body) : body;
    const inserted = this.db.prepare(`INSERT OR IGNORE INTO report_bodies(agent,task,submission,owner,body,encoding,created,expires)
      VALUES (?,?,?,?,?,?,?,?)`).run(agentId, taskId, submissionId, ownerId, stored, encoding, at, expires).changes === 1;
    this.settle(inserted ? 1 : 0);
    return inserted;
  }
  /**
   * Read one stored body through an owner's task receipt. The owner is part of
   * every lookup, so another chat cannot address this body even with its ids.
   */
  storedReportBody(ownerId, taskKey, submissionId, { readOnly = false } = {}) {
    if (typeof ownerId !== 'string' || typeof taskKey !== 'string' || typeof submissionId !== 'string') return { error: 'report-body-unavailable' };
    const mapping = this.resolveTaskKey(ownerId, taskKey, { readOnly });
    if (!mapping) return { error: 'task-receipt-unavailable' };
    if (mapping.receipt?.expired) return { error: 'task-receipt-expired' };
    const read = () => this.db.prepare(`SELECT body,encoding,created,expires FROM report_bodies
      WHERE owner=? AND agent=? AND task=? AND submission=?`).get(ownerId, mapping.agentId, mapping.taskId, submissionId);
    let row = read();
    if (!row) {
      // Older DSH rows never had a body table. Prefer the exact report already
      // persisted in the current task or its archived history: the submission column
      // can be truncated at U+0000. Only then fall back to the submission row.
      const bare = id => typeof id === 'string' && id.startsWith('submission:') ? id.slice('submission:'.length) : id;
      const current = this.db.prepare('SELECT body FROM agents WHERE id=? AND owner=?').get(mapping.agentId, ownerId);
      let task;
      if (current?.body) {
        try {
          const parsed = this.#parseAgentBody(current.body);
          if (parsed?.task?.taskId === mapping.taskId) task = parsed.task;
        } catch { /* a damaged roster is not a body source */ }
      }
      task ??= this.historyTask(mapping.agentId, mapping.taskId);
      const report = task?.reports?.find(report => !report.failure && (!report.taskId || report.taskId === mapping.taskId)
        && (bare(report.id) === submissionId || report.sharedSubmission === submissionId));
      if (report && typeof report.message === 'string') {
        const created = report.createdAt ?? task.startedAt;
        if (readOnly) return { body: report.message, created };
        this.saveReportBody({ ownerId, agentId: mapping.agentId, taskId: mapping.taskId,
          submissionId, body: report.message, created });
        row = read();
      }
    }
    if (!row && !readOnly) {
      // An old row may predate the body table. Recover its text from the submission
      // row while it still exists, then keep it under the same identity.
      const old = this.db.prepare(`SELECT message,created FROM submissions WHERE id=? AND owner=? AND agent=? AND task=?`)
        .get(submissionId, ownerId, mapping.agentId, mapping.taskId);
      if (old) {
        this.saveReportBody({ ownerId, agentId: mapping.agentId, taskId: mapping.taskId,
          submissionId, body: old.message, created: old.created });
        row = read();
      }
    }
    if (!row) return { error: 'report-body-unavailable' };
    if (row.expires && Date.parse(row.expires) <= Date.now()) return { error: 'report-body-expired' };
    let body = row.body;
    if (row.encoding === 'json') {
      try { body = JSON.parse(row.body); } catch { return { error: 'report-body-unavailable' }; }
      if (typeof body !== 'string') return { error: 'report-body-unavailable' };
    }
    return { body, created: row.created, expires: row.expires };
  }

  #reportEntries(ownerId, agentId, task) {
    const reports = new Map();
    for (const report of task.reports ?? []) {
      const id = report.sharedSubmission ?? report.id?.replace(/^submission:/, '');
      if (!id || report.failure || (report.taskId && report.taskId !== task.taskId)) continue;
      reports.set(id, { id, final: report.final === true, message: report.message, created: report.createdAt });
    }
    for (const row of this.submissionsInOrder(agentId, task.taskId)) {
      if (row.ownerId !== ownerId || row.kind !== 'report') continue;
      // Keep insertion order even when callbacks share the same timestamp.
      const prior = reports.get(row.id);
      reports.delete(row.id);
      reports.set(row.id, { id: row.id, final: row.final, message: prior?.message ?? row.message, created: row.created });
    }
    return this.#orderReports(ownerId, agentId, task.taskId, [...reports.values()]);
  }

  #orderReports(ownerId, agentId, taskId, reports) {
    if (reports.length < 2) return reports;
    // Native reports and callbacks share this table, so equal timestamps can use
    // their actual insertion order even after the task and inbox are cleaned up.
    const bodies = new Map(this.db.prepare(`SELECT submission,created,rowid AS sequence FROM report_bodies
      WHERE owner=? AND agent=? AND task=?`).all(ownerId, agentId, taskId).map(row => [row.submission, row]));
    const timestamp = report => Date.parse(report.created ?? bodies.get(report.id)?.created) || 0;
    const sequence = report => bodies.get(report.id)?.sequence ?? 0;
    return reports.sort((left, right) => timestamp(left) - timestamp(right) || sequence(left) - sequence(right));
  }

  reportCatalog(ownerId, taskKey) {
    const mapping = this.resolveTaskKey(ownerId, taskKey, { readOnly: true });
    if (!mapping?.taskId) return [];
    const record = this.get(mapping.agentId);
    const task = record?.ownerId === ownerId && record.task?.taskId === mapping.taskId ? record.task
      : this.historyTask(mapping.agentId, mapping.taskId);
    const archived = mapping.baseline?.reportArchive?.reports;
    let reports = task ? this.#reportEntries(ownerId, mapping.agentId, task)
      : this.#orderReports(ownerId, mapping.agentId, mapping.taskId, archived ?? []);
    if (!task && !archived) {
      reports = this.db.prepare('SELECT submission AS id FROM report_bodies WHERE owner=? AND agent=? AND task=? ORDER BY created, rowid')
        .all(ownerId, mapping.agentId, mapping.taskId)
        .map(report => ({ ...report, final: report.id === mapping.receipt?.finalSubmissionId }));
    }
    return reports.flatMap(report => {
      const body = this.storedReportBody(ownerId, taskKey, report.id, { readOnly: true }).body ?? report.message;
      return typeof body === 'string' ? [{ submission_ref: submissionRef(report.id), final: report.final,
        characters: reportCharacters(body) }] : [];
    });
  }

  archivedReportMembers(rootOwnerId) {
    const now = new Date().toISOString();
    const members = new Map();
    const rows = this.db.prepare("SELECT key,agent,baseline FROM task_keys WHERE expiresAt>? AND json_extract(baseline,'$.reportArchive.member.rootOwnerId')=? ORDER BY rowid DESC")
      .all(now, rootOwnerId);
    for (const row of rows) {
      if (members.has(row.agent) || this.get(row.agent)) continue;
      const { member } = JSON.parse(row.baseline).reportArchive;
      members.set(row.agent, { ...member, taskKey: row.key });
    }
    for (const stub of this.listAgentStubs(rootOwnerId, { readOnly: true })) {
      if (members.has(stub.agentId) || this.get(stub.agentId)) continue;
      const key = this.db.prepare('SELECT key FROM task_keys WHERE owner=? AND agent=? AND expiresAt>? AND finalSubmissionId IS NOT NULL ORDER BY deliveredAt DESC, rowid DESC LIMIT 1')
        .get(stub.ownerId, stub.agentId, now)?.key;
      if (key) members.set(stub.agentId, { ...stub, taskKey: key });
    }
    // Old once cleanups may have left only the owner's tombstone and delivered body.
    // Without a saved parent link this can only be a host owner's lookup.
    const tombstones = this.db.prepare("SELECT key, value AS agent FROM schema_meta WHERE key LIKE 'member-tombstone:%' AND json_extract(substr(key,18),'$[0]')=?")
      .all(rootOwnerId);
    for (const row of tombstones) {
      if (members.has(row.agent) || this.get(row.agent) || this.agentStub(row.agent)) continue;
      const receipt = this.db.prepare('SELECT key, deliveredAt FROM task_keys WHERE owner=? AND agent=? AND expiresAt>? AND finalSubmissionId IS NOT NULL ORDER BY deliveredAt DESC, rowid DESC LIMIT 1')
        .get(rootOwnerId, row.agent, now);
      if (!receipt) continue;
      const [, name] = JSON.parse(row.key.slice('member-tombstone:'.length));
      members.set(row.agent, { agentId: row.agent, rootOwnerId, ownerId: rootOwnerId,
        name, agentPath: name, lifetime: 'once', closedAt: receipt.deliveredAt, taskKey: receipt.key });
    }
    return [...members.values()].sort((a, b) => (b.closedAt ?? '').localeCompare(a.closedAt ?? '')
      || b.agentId.localeCompare(a.agentId));
  }

  #archiveReportRounds(record) {
    const stub = this.agentStub(record.agentId);
    if (!stub || record.lifetime !== 'once') return;
    const member = { ...stub, lifetime: 'once', error: record.task?.error ?? record.error };
    const rounds = new Map(this.historyFor(record.agentId).map(task => [task.taskId, task]));
    if (record.task?.taskId) rounds.set(record.task.taskId, record.task);
    for (const task of rounds.values()) {
      const reports = this.#reportEntries(record.ownerId, record.agentId, task);
      if (!reports.length && task !== record.task) continue;
      for (const report of reports) {
        this.saveReportBody({ ownerId: record.ownerId, agentId: record.agentId, taskId: task.taskId,
          submissionId: report.id, body: report.message, created: report.created });
      }
      const archive = JSON.stringify({ reports: reports.map(({ id, final, created }) => ({ id, final, created })),
        ...(task === record.task ? { member } : {}) });
      this.db.prepare("UPDATE task_keys SET baseline=json_set(coalesce(baseline,'{}'),'$.reportArchive',json(?)) WHERE owner=? AND agent=? AND task=?")
        .run(archive, record.ownerId, record.agentId, task.taskId);
    }
  }
  pendingSubmissions(agentId, taskId) {
    if (taskId !== undefined) return this.submissions(agentId, taskId, true);
    return this.db.prepare(`SELECT id, owner, agent, task, kind, message, final, created, delivery
      FROM submissions WHERE agent=? AND state='pending' AND coalesce(json_extract(delivery,'$.nextAttemptAt'),0)<=?
      ORDER BY created, rowid`).all(agentId, Date.now()).map(submissionFromRow);
  }
  /** Is a final for this round already stored and not yet finished delivering? */
  hasFinalNotice(agentId, taskId) {
    if (typeof agentId !== 'string' || !agentId || typeof taskId !== 'string' || !taskId) return false;
    const row = this.db.prepare(`SELECT 1 AS found FROM submissions
      WHERE agent=?1 AND task=?2 AND final=1 AND ${submissionDebtSql('submissions')} LIMIT 1`).get(agentId, taskId);
    return Boolean(row);
  }
  /**
   * Hold exactly these rounds for one listening wait until `holdMs` from now. Rounds the
   * holder no longer lists are let go, and holds left by waits that died are swept.
   * @param {string} holder Identity of one wait call.
   * @param {Array<{agentId: string, taskId: string, since?: number}>} rounds Rounds the wait will claim itself.
   */
  holdWaitRounds(holder, rounds, holdMs) {
    if (typeof holder !== 'string' || !holder) return;
    let changed = 0;
    const write = () => {
      const at = Date.now();
      const key = (agent, task) => JSON.stringify([agent, task]);
      const registered = new Map();
      const upsert = this.db.prepare(`INSERT INTO wait_holds(agent,task,holder,expires,since) VALUES (?,?,?,?,?)
        ON CONFLICT(agent,task,holder) DO UPDATE SET expires=excluded.expires, since=coalesce(wait_holds.since,excluded.since)
        RETURNING since`);
      for (const { agentId, taskId, since } of rounds ?? []) {
        if (typeof agentId === 'string' && agentId && typeof taskId === 'string' && taskId) {
          const { since: original } = upsert.get(agentId, taskId, holder, at + holdMs, since ?? at);
          registered.set(key(agentId, taskId), { agentId, taskId, since: original });
          changed++;
        }
      }
      const remove = this.db.prepare('DELETE FROM wait_holds WHERE agent=? AND task=? AND holder=?');
      for (const row of this.db.prepare('SELECT agent,task FROM wait_holds WHERE holder=?').all(holder)) {
        if (!registered.has(key(row.agent, row.task))) changed += remove.run(row.agent, row.task, holder).changes;
      }
      changed += this.db.prepare('DELETE FROM wait_holds WHERE expires<=?').run(at).changes;
      return [...registered.values()];
    };
    const registered = this.db.isTransaction ? write() : this.#handoverTransaction(write);
    this.settle(changed);
    return registered;
  }
  releaseWaitHolds(holder) {
    if (typeof holder !== 'string' || !holder) return;
    this.settle(this.db.prepare('DELETE FROM wait_holds WHERE holder=?').run(holder).changes);
  }
  /** Is a listening wait going to claim this round's next notice itself? */
  waitHeld(agentId, taskId, createdAt) {
    if (typeof agentId !== 'string' || !agentId || typeof taskId !== 'string' || !taskId) return false;
    const at = Date.now();
    const created = createdAt === undefined ? at : Date.parse(createdAt);
    return Number.isFinite(created) && Boolean(this.db.prepare(
      'SELECT 1 FROM wait_holds WHERE agent=? AND task=? AND expires>? AND since<=? LIMIT 1')
      .get(agentId, taskId, at, created));
  }
  pendingSubmissionAgents(routeDue) {
    // Earliest notice a name still owes, for whatever round wrote it. A notice of an older
    // round that is waiting for its tree is due at once: that round is over, so an ordinary
    // send may take it now instead of the tree's own six-hour expiry.
    const rows = this.#pollStatement(`SELECT s.agent AS agentId,
        min(CASE WHEN s.state='pending' THEN 0
            WHEN s.task<>json_extract(a.body,'$.task.taskId')
              AND json_extract(s.delivery,'$.waitingForTree')=1 THEN 0
            ELSE max(coalesce(json_extract(s.delivery,'$.nextAttemptAt'),0),
              coalesce(json_extract(s.delivery,'$.transportNextAttemptAt'),0)) END) AS dueAt
      FROM submissions AS s JOIN agents AS a ON a.id=s.agent AND a.owner=s.owner
      WHERE ${backgroundSubmissionDebt}
        AND coalesce(json_extract(a.body,'$.closed'),0)=0
      GROUP BY s.agent`).all();
    if (!routeDue) return rows;
    const due = new Map(rows.map(({ agentId, dueAt }) => [agentId, dueAt]));
    // Consumed asks may exist only in submissions, with no pending observation to schedule them.
    const reroutable = this.#pollStatement(`SELECT s.agent AS agentId, s.task AS taskId, s.created, s.kind, s.delivery
      FROM submissions AS s JOIN agents AS a ON a.id=s.agent AND a.owner=s.owner
      JOIN owners AS o ON o.id=s.owner
      WHERE ${submissionDebtSql('s')} AND s.state='consumed' AND (
        (json_extract(s.delivery,'$.state')='pull_ready'
          AND coalesce(json_extract(o.body,'$.source'),'') NOT IN ('antigravity','managed-cli'))
        OR (json_extract(s.delivery,'$.state')='pending' AND s.task=json_extract(a.body,'$.task.taskId')
          AND json_extract(a.body,'$.parentAgentId') IS NOT NULL))
        AND coalesce(json_extract(a.body,'$.closed'),0)=0`).all();
    for (const { agentId, taskId, created, kind, delivery } of reroutable) {
      if (due.get(agentId) !== 0 && routeDue(agentId, taskId, created, kind, JSON.parse(delivery))) due.set(agentId, 0);
    }
    // A receipt may outlive the process that was going to reconcile its task mirror.
    const staleFinals = this.#pollStatement(`SELECT DISTINCT a.id AS agentId FROM agents AS a
      JOIN submissions AS f ON f.agent=a.id AND f.owner=a.owner AND f.task=json_extract(a.body,'$.task.taskId')
      WHERE json_extract(a.body,'$.state')='delivery_pending' AND coalesce(json_extract(a.body,'$.closed'),0)=0
        AND f.kind='report' AND f.final=1 AND json_extract(f.delivery,'$.state') IN ('delivered','blocked')
        AND EXISTS (SELECT 1 FROM json_each(a.body,'$.task.reports') AS r WHERE json_extract(r.value,'$.final')=1
          AND (json_extract(r.value,'$.sharedSubmission')=f.id OR json_extract(r.value,'$.id') IN (f.id,'submission:'||f.id))
          AND coalesce(json_extract(r.value,'$.delivery.state'),'') NOT IN ('delivered','blocked'))`).all();
    for (const { agentId } of staleFinals) due.set(agentId, 0);
    return [...due].map(([agentId, dueAt]) => ({ agentId, dueAt }));
  }
  /**
   * Every parent message this roster still owes a delivery, in the order it was written.
   * `deliveryVersion` is the raw notice text as stored — null for a row from before the
   * notice column — and is what a caller hands back to take the next step for it.
   */
  submissionWork(agentId, taskId) {
    if (typeof agentId !== 'string' || !agentId) return [];
    const scoped = taskId !== undefined;
    return this.db.prepare(`SELECT id, owner, agent, task, kind, message, final, created, state, delivery
      FROM submissions WHERE agent=? ${scoped ? 'AND task=?' : ''} AND ${submissionDebtSql()}
      ORDER BY created, rowid`).all(...(scoped ? [agentId, taskId] : [agentId]))
      .map(row => ({ ...submissionFromRow(row), state: row.state, deliveryVersion: row.delivery ?? null }));
  }
  /** How many parent messages this name still owes a delivery, optionally for one round. */
  submissionDebt(agentId, taskId) {
    if (typeof agentId !== 'string' || !agentId) return 0;
    const scoped = taskId !== undefined;
    return this.db.prepare(`SELECT count(*) AS count FROM submissions WHERE agent=? ${scoped ? 'AND task=?' : ''}
      AND ${submissionDebtSql()}`).get(...(scoped ? [agentId, taskId] : [agentId])).count;
  }
  /** The archived round a notice still belongs to, when this roster kept it. */
  historyTask(agentId, taskId) {
    if (typeof agentId !== 'string' || !agentId || typeof taskId !== 'string' || !taskId) return undefined;
    // Archiving and the next round's save used to be two transactions, so one task can
    // have more than one snapshot: the newest one is the one that was live longest.
    return readTransaction(this.db, () => {
      const row = this.db.prepare(`SELECT agent,seq,body FROM agent_history WHERE agent=? AND json_extract(body,'$.taskId')=?
        ORDER BY seq DESC LIMIT 1`).get(agentId, taskId);
      return row && JSON.parse(originalRosterBody(this.db, 'agent_history', row));
    });
  }

  hasFinalDeliveryReceipt(agentId, ownerId, taskId, submissionId) {
    return Boolean(this.db.prepare(`SELECT 1 FROM submissions AS f WHERE f.agent=? AND f.owner=?
      AND f.task=? AND (? IS NULL OR f.id=?) AND ((${realFinalSql('f')}) OR (${legacyPullReceiptSql('f')})) LIMIT 1`)
      .get(agentId, ownerId, taskId, submissionId ?? null, submissionId ?? null));
  }

  #syncTerminalSubmissionNotices(record, rows) {
    let changed = false;
    const reports = new Map((record.task.reports ?? []).map(report =>
      [report.sharedSubmission ?? report.id?.replace(/^submission:/, ''), report]));
    for (const { id, kind, delivery } of rows) {
      if (!['delivered', 'blocked'].includes(delivery?.state)) continue;
      if (kind === 'ask') {
        const ref = submissionRef(id);
        const previous = record.task.questionNotices?.[ref];
        if ((!previous && !delivery.supersededByFinal) || ['delivered', 'blocked'].includes(previous?.state)) continue;
        (record.task.questionNotices ??= {})[ref] = delivery;
        changed = true;
      } else {
        const report = reports.get(id);
        if (!report || report.failure || ['delivered', 'blocked'].includes(report.delivery?.state)) continue;
        report.delivery = delivery;
        changed = true;
      }
    }
    return changed;
  }

  // Called inside the same write transaction as the receipt, or recovering a
  // previously delivered final. Unknown writes retain their own read-back path.
  #supersedeProgress(agentId, ownerId, taskId) {
    const finalFor = `SELECT f.id FROM submissions AS f WHERE ${sameRecipientSql('p', 'f')}
      AND (p.kind='ask' OR p.rowid<f.rowid) AND ${realFinalSql('f')}`;
    const rows = this.db.prepare(`UPDATE submissions AS p
      SET state='consumed', consumed=coalesce(consumed, ?),
        delivery=json_set(coalesce(delivery,json_object('id','notice-'||p.id,'createdAt',p.created)),
          '$.state','blocked','$.supersededByFinal',(${finalFor} ORDER BY f.rowid LIMIT 1))
      WHERE p.agent=? AND p.owner=? AND p.task=? AND ((p.kind='report' AND p.final=0) OR p.kind='ask')
        AND coalesce(json_extract(p.delivery,'$.state'),'pending') IN ('pending','pull_ready')
        AND EXISTS (${finalFor})
      RETURNING id,kind,delivery`).all(new Date().toISOString(), agentId, ownerId, taskId);
    if (!rows.length) return false;
    const record = this.get(agentId);
    if (record?.ownerId === ownerId && record.task?.taskId === taskId) {
      const terminal = rows.map(row => ({ ...row, delivery: JSON.parse(row.delivery) }));
      if (this.#syncTerminalSubmissionNotices(record, terminal) && !this.save(record)) {
        throw new Error('Task changed while reconciling final delivery.');
      }
    }
    this.settle(rows.length);
    return true;
  }

  reconcileFinalDeliveries(record) {
    const { agentId, ownerId, task } = record;
    if (!task?.taskId) return false;
    const rows = () => this.submissionsInOrder(agentId, task.taskId).filter(row => row.ownerId === ownerId);
    const receipt = this.hasFinalDeliveryReceipt(agentId, ownerId, task.taskId);
    if (!receipt && !this.#syncTerminalSubmissionNotices(record, rows())) return false;
    const reconcile = () => {
      if (!this.stillCurrentTurn(record)) return false;
      let superseded = false;
      if (receipt) {
        // Keep the verified receipt usable after this task leaves the current slot.
        const promoted = this.db.prepare(`UPDATE submissions AS f
          SET delivery=json_set(delivery,'$.pullAck',json_object('ownerId',owner))
          WHERE f.agent=? AND f.owner=? AND f.task=?
            AND NOT coalesce((${realFinalSql('f')}),0) AND ${legacyPullReceiptSql('f')}`)
          .run(agentId, ownerId, task.taskId).changes;
        this.settle(promoted);
        superseded = this.#supersedeProgress(agentId, ownerId, task.taskId);
      }
      const terminal = rows();
      const fresh = this.get(agentId);
      this.#syncTerminalSubmissionNotices(record, terminal);
      if (!this.#syncTerminalSubmissionNotices(fresh, terminal)) return superseded;
      if (!this.save(fresh)) throw new Error('Task changed while reconciling final delivery.');
      return true;
    };
    return this.db.isTransaction ? reconcile() : this.#handoverTransaction(reconcile);
  }

  expiredQuestionIds(record) {
    if (!record?.task?.taskId) return new Set();
    const rows = this.db.prepare(`SELECT q.id FROM submissions AS q
      WHERE q.agent=? AND q.owner=? AND q.task=? AND q.kind='ask'
        AND (${expiredQuestionSql('q')} OR json_extract(q.delivery,'$.supersededByFinal') IS NOT NULL)`)
      .all(record.agentId, record.ownerId, record.task.taskId);
    return new Set([...rows.map(row => submissionRef(row.id)), ...Object.entries(record.task.questionNotices ?? {})
      .filter(([, notice]) => expiredQuestionNotice(notice) || notice.supersededByFinal).map(([id]) => id)]);
  }

  #hideExpiredQuestions(record) {
    if (!record.observation?.questions?.length) return;
    const expired = this.expiredQuestionIds(record);
    if (expired.size) record.observation.questions = record.observation.questions.filter(question => !expired.has(question.id));
  }

  pendingQuestionAnswer(record, id) {
    return record?.task?.answers?.some(answer => !answer.questionIds && !answer.dispatched
      && !answer.undelivered && answer.questionIdsSeen?.includes(id)) === true;
  }
  /**
   * Record the next step of one message's notice. `expected` is the raw notice text the
   * caller read (null for a row from before the column): the update lands only while the
   * row still holds exactly that, so two connections cannot both claim this notice. A
   * terminal notice is consumed by the same statement and never walked back to a
   * non-terminal one; a legacy row that is already terminal is consumed with its
   * identity normalized and its final state kept. With `record`, the caller's mirror of
   * the name is saved in the same transaction.
   * @returns {boolean} True when the notice was written or an equivalent silent receipt was confirmed.
   */
  saveSubmissionDelivery(id, notice, { expected, record, acknowledge = false } = {}) {
    if (typeof id !== 'string' || !id || !notice || typeof notice !== 'object') return false;
    const shaped = { ...notice, id: typeof notice.id === 'string' && notice.id ? notice.id : submissionNoticeId(id) };
    const terminal = ['delivered', 'blocked'].includes(shaped.state);
    const parameters = [JSON.stringify(shaped)];
    let assignments = 'delivery=?';
    if (terminal) {
      assignments = "delivery=?, state='consumed', consumed=coalesce(consumed, ?)";
      parameters.push(new Date().toISOString());
    }
    parameters.push(id);
    let where = "id=? AND coalesce(json_extract(delivery,'$.silent'),0)<>1";
    if (terminal) {
      // A legacy row — absorb progress still pending — may be finalized here, which is
      // what normalizes its identity, and two proofs may correct blocked to delivered. A
      // row that already recorded a terminal outcome is never rewritten.
      where += acknowledge && expected !== undefined
        ? " AND coalesce(json_extract(delivery,'$.state'),'')<>'blocked'"
        : " AND (state='pending' OR coalesce(json_extract(delivery,'$.state'),'') NOT IN ('delivered','blocked'))";
    } else where += " AND coalesce(json_extract(delivery,'$.state'),'') NOT IN ('delivered','blocked')";
    if (expected === null) where += ' AND delivery IS NULL';
    else if (expected !== undefined) { where += ' AND delivery=?'; parameters.push(expected); }
    const write = () => {
      if (expiredQuestionNotice(shaped)) {
        const question = this.db.prepare("SELECT agent,owner,task FROM submissions WHERE id=? AND kind='ask'").get(id);
        const current = question && this.get(question.agent);
        if (current?.ownerId === question?.owner && current?.task?.taskId === question?.task
            && this.pendingQuestionAnswer(current, submissionRef(id))) return false;
      }
      const row = this.db.prepare(`UPDATE submissions SET ${assignments} WHERE ${where}
        RETURNING agent,owner,task,kind,final`).get(...parameters);
      if (!row) {
        if (shaped.state !== 'delivered' || expected === null) return false;
        // A legacy receipt can confirm a silent report without writing a notice
        // or saving the caller's task mirror.
        const silent = this.db.prepare(`SELECT agent,owner,task,delivery FROM submissions
          WHERE id=? AND kind='report' AND final=0 AND state='consumed'
            AND json_extract(delivery,'$.silent')=1 AND json_extract(delivery,'$.state')='delivered'`).get(id);
        if (!silent || (expected !== undefined && expected !== silent.delivery)
            || (record && (silent.agent !== record.agentId || silent.owner !== record.ownerId
              || silent.task !== record.task?.taskId))) return false;
        const stored = JSON.parse(silent.delivery);
        return Object.entries(shaped).every(([field, value]) => value === undefined || stored[field] === value);
      }
      this.settle(1);
      if (!terminal && shaped.state !== 'pull_ready') this.scans.delete('candidates');
      if (row.kind === 'report' && row.final === 1 && shaped.state === 'delivered') {
        this.#supersedeProgress(row.agent, row.owner, row.task);
      }
      if (row.kind === 'ask' && expiredQuestionNotice(shaped)) {
        const current = this.get(row.agent);
        if (current?.ownerId === row.owner && current.task?.taskId === row.task) {
          const ref = submissionRef(id);
          (current.task.questionNotices ??= {})[ref] = shaped;
          if (current.observation?.questions) {
            current.observation.questions = current.observation.questions.filter(question => question.id !== ref);
          }
          if (!this.save(current)) throw new Error('Task changed while expiring a question.');
        }
      }
      return !record || this.save(record);
    };
    if (!record) return !terminal || this.db.isTransaction ? write() : this.#handoverTransaction(write);
    this.db.exec('PRAGMA busy_timeout=30000');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const written = this.stillCurrentTurn(record) && write();
      if (!written) {
        this.db.exec('ROLLBACK');
        return false;
      }
      this.db.exec('COMMIT');
      return written;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    } finally { this.db.exec('PRAGMA busy_timeout=5000'); }
  }
  /** Does the row still hold the exact task this record mirrors? */
  stillSameTask(record) {
    return this.db.prepare(`SELECT 1 AS current FROM agents WHERE id=? AND owner=? AND name=?
      AND json_extract(body,'$.task.taskId') IS ?`)
      .get(record.agentId, record.ownerId, record.name, record.task?.taskId ?? null) !== undefined;
  }
  #hasTurn(record, turn) {
    return this.#pollStatement(`SELECT 1 FROM agents WHERE id=? AND owner=? AND name=? AND ${turnMatches}`)
      .get(record.agentId, record.ownerId, record.name, ...turn) !== undefined;
  }
  stillCurrentTurn(record) {
    return this.#hasTurn(record, turnOf(record));
  }
  #compactSwitchOpen(record) {
    const task = record?.task;
    return task && managedCliTargets.has(record.target) && !record.closed && !record.worktreeMerge
      && !isCancelledRound(record) && !closedRoundStates.has(record.state) && !closedRoundStates.has(task.state)
      && !task.preemption && !task.result && !task.legacyAutomaticResult && !task.boardOnly
      && !task.reports?.some(report => report.final)
      && !this.db.prepare("SELECT 1 FROM submissions WHERE agent=? AND task=? AND kind='report' AND final=1 LIMIT 1")
        .get(record.agentId, task.taskId);
  }
  queueCompactSwitch(record, sourceRun, dispatch, endSeq) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const current = this.get(record.agentId);
      const prior = current?.task?.dispatches ?? [];
      if (!this.stillCurrentTurn(record) || !this.#compactSwitchOpen(current)
          || current.sessionId !== record.sessionId || current.workspace !== record.workspace
          || dispatch.compactSwitchFrom !== sourceRun || prior.at(-1)?.requestId !== sourceRun
          || activeManagedRequestId(current.task) !== sourceRun
          || prior.filter(entry => entry.compactSwitchFrom).length >= COMPACT_SWITCH_LIMIT
          || prior.some(entry => entry.compactSwitchTicket === dispatch.compactSwitchTicket)) {
        this.db.exec('ROLLBACK');
        return false;
      }
      // Keep the ended dispatch evidence from this poll and publish the new intent in
      // the same transaction as its ticket. SQLite owns both the replay and budget fence.
      const source = record.task.dispatches.at(-1);
      record.task.dispatches.splice(-1, 1, { ...source, accepted: true, state: 'completed', endSeq,
        error: undefined, nextAttemptAt: undefined, retryAttempts: undefined }, dispatch);
      const { state } = record;
      const taskState = record.task.state;
      record.state = record.task.state = 'running';
      const saved = this.save(record, { dispatch: true, expectedTurn: current });
      if (!saved) {
        record.task.dispatches.splice(-2, 2, source);
        record.state = state;
        record.task.state = taskState;
      }
      this.db.exec(saved ? 'COMMIT' : 'ROLLBACK');
      return saved;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  grantCompactSwitch({ target, agentId, taskId, runId, sessionId }, sourceRun, workspace) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const current = this.get(agentId);
      const task = current?.task;
      const dispatch = task?.dispatches?.at(-1);
      const granted = this.#compactSwitchOpen(current) && current.target === target
        && current.sessionId === sessionId && current.workspace === workspace && task.taskId === taskId
        && dispatch?.requestId === runId && dispatch.compactSwitchFrom === sourceRun
        && task.compactSwitchGrantedRun !== runId && activeManagedRequestId(task) === sourceRun;
      if (granted) this.db.prepare("UPDATE agents SET body=json_set(body,'$.task.compactSwitchGrantedRun',?) WHERE id=?")
        .run(runId, agentId);
      this.db.exec('COMMIT');
      if (granted) this.touched(agentId);
      return Boolean(granted);
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  beginPreemption(record, route, { stop, oldRequestId, authorize } = {}) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (route.direct) this.assertIntakeOpen();
      const current = this.get(record.agentId);
      const task = current?.task;
      if (authorize && !authorize(current)) {
        this.db.exec('ROLLBACK');
        return undefined;
      }
      if (!task || !this.stillCurrentTurn(record) || task.taskId !== route.taskId
          || current.closed || current.worktreeMerge || task.cancelRequested || task.result
          || ['idle', 'completed', 'failed', 'cancelled', 'delivery_pending', 'cleaning'].includes(current.state)
          || task.reports?.some(report => report.final) || this.hasFinalNotice(record.agentId, task.taskId)
          || task.dispatches?.at(-1)?.requestId !== oldRequestId) {
        this.db.exec('ROLLBACK');
        return undefined;
      }
      if (task.preemption) {
        this.db.exec('ROLLBACK');
        return task.preemption.requestId === route.requestId ? current : undefined;
      }
      const priorEpoch = task.preemptionEpoch;
      task.preemptionEpoch = route.requestId;
      task.preemption = { requestId: route.requestId, oldRequestId, stop, priorEpoch,
        ...(route.direct ? { intent: route } : {}) };
      this.db.prepare('UPDATE agents SET body=? WHERE id=?').run(JSON.stringify(current), current.agentId);
      if (route.direct) {
        this.saveTaskKey(current.ownerId, current.agentId, route.requestId, task.taskId, { wakeTaskId: task.taskId });
        this.#resetBoardPairs(route.rootOwner, route.authorAgentId, current);
      }
      this.db.exec('COMMIT');
      this.touched(current.agentId);
      this.#readTurns.set(current, turnOf(current));
      return current;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  abortPreemption(record, failureReason) {
    const migration = record.task?.preemption;
    if (!migration) return false;
    this.db.exec('SAVEPOINT abort_preemption');
    try {
      const changed = this.db.prepare(`UPDATE agents SET body=CASE WHEN ?1 IS NULL
      THEN json_remove(body,'$.task.preemption','$.task.preemptionEpoch')
      ELSE json_set(json_remove(body,'$.task.preemption'),'$.task.preemptionEpoch',?1) END
      WHERE id=?2 AND json_extract(body,'$.task.taskId')=?3
        AND json_extract(body,'$.task.preemption.requestId')=?4`)
        .run(migration.priorEpoch ?? null, record.agentId, record.task.taskId, migration.requestId).changes === 1;
      if (changed && failureReason) {
        this.db.prepare('UPDATE task_keys SET failureReason=? WHERE agent=? AND task=? AND request=?')
          .run(failureReason, record.agentId, record.task.taskId, migration.requestId);
      }
      this.db.exec('RELEASE abort_preemption');
      if (changed) this.touched(record.agentId);
      return changed;
    } catch (error) {
      this.db.exec('ROLLBACK TO abort_preemption');
      this.db.exec('RELEASE abort_preemption');
      throw error;
    }
  }
  /** Bind a callback to the current task before the shared monitor delivers it. */
  submitParentMessage(agentId, { kind, message, final = false }, cliDispatch) {
    if (typeof message !== 'string' || !message.trim() || message.length > 100000) {
      throw Object.assign(new Error('A nonblank message of at most 100000 characters is required.'), { code: 'invalid-message' });
    }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const record = agentId && this.get(agentId);
      const task = record?.task;
      if (!task || record.closed || (cliDispatch && ((cliDispatch.target
          ? record.target !== cliDispatch.target
          : !['claude-cli', 'codex-cli', 'agy-cli'].includes(record.target))
          || task.taskId !== cliDispatch.taskId
          || activeManagedRequestId(task) !== cliDispatch.requestId))) {
        throw Object.assign(new Error('This caller has no active managed task for this dispatch.'), { code: 'submission-not-owned' });
      }
      // Callback correctness applies independently of the session cleanup switch.
      if (isCancelledRound(record)) {
        throw Object.assign(new Error('The task was cancelled. Questions and reports are closed for this round.'), { code: 'task-cancelled' });
      }
      if (cliDispatch && ['idle', 'failed'].includes(record.state)) {
        throw Object.assign(new Error('This caller has no active managed task for this dispatch.'), { code: 'submission-not-owned' });
      }
      const questionId = kind === 'ask' && cliDispatch
        ? managedQuestionId(agentId, task.taskId, cliDispatch.requestId, message) : undefined;
      if (questionId && this.db.prepare('SELECT 1 FROM submissions WHERE id=?').get(questionId)) {
        this.db.exec('COMMIT');
        return { accepted: true, name: record.name, taskId: task.taskId, submissionId: questionId, kind };
      }
      if (task.reports?.some(report => report.final) || this.submissions(agentId, task.taskId).some(report => report.final)) {
        throw Object.assign(new Error('This task already submitted its final report.'), { code: 'final-already-submitted' });
      }
      if (kind === 'report' && final) {
        const open = this.openQuestions(record);
        if (open.undelivered) throw Object.assign(new Error(ANSWER_UNDELIVERED), { code: 'answer-undelivered' });
        if (open.unanswered) throw Object.assign(new Error(QUESTION_UNANSWERED), { code: 'question-unanswered' });
        // A queued input closes this round: the helper must end this turn so the input
        // can reach it, then submit the final. The check and the final insert share
        // this transaction, so a supplement queued from another connection is either
        // before this check (and declined) or after the final (and refused there).
        if (cliDispatch) {
          // A CLI turn proves the current request arrived through its bound callback
          // even if its receipt is still being recorded.
          const held = this.db.prepare(`UPDATE supplements SET handoffRequest=?
            WHERE owner=? AND agent=? AND session=? AND task=? AND requestId<>?
            AND status IN ('queued','sending','unknown')`)
            .run(cliDispatch.requestId, record.ownerId, agentId, record.sessionId, task.taskId, cliDispatch.requestId);
          if (held.changes) {
            this.db.exec('COMMIT');
            throw Object.assign(new Error(SUPPLEMENT_UNDELIVERED), { code: 'supplement-undelivered' });
          }
        } else if (record.target === 'codex-desktop') {
          // An input the native side already accepted is on its way into the
          // conversation (a new turn may be reading it while the monitor still writes
          // its receipt), so it does not hold the final. Acceptance is read from the
          // three places it can be recorded before the receipt: the receipt itself, the
          // dispatch for the same request id in this task, and the target's own state
          // for that request. The last two are bound to this task/request exactly, and
          // every other undecided input still holds the final; blocked, expired and
          // other-round rows are settled elsewhere and must not wait here for ever.
          if (this.db.prepare(`SELECT 1 FROM supplements AS s
            JOIN agents AS a ON a.id=s.agent AND a.owner=s.owner
            LEFT JOIN backend_state AS b ON b.agent=s.agent
            WHERE s.agent=? AND s.task=? AND s.status IN ('queued','sending','unknown')
              AND coalesce(json_extract(s.receipt,'$.accepted'),0)<>1
              AND NOT EXISTS (SELECT 1 FROM json_each(coalesce(json_extract(a.body,'$.task.dispatches'),'[]')) AS d
                WHERE json_extract(d.value,'$.requestId')=s.requestId AND json_extract(d.value,'$.accepted')=1)
              AND NOT EXISTS (SELECT 1 FROM json_each(coalesce(json_extract(b.body,'$.requests'),'{}')) AS r
                WHERE r.key=s.requestId AND json_extract(r.value,'$.status')='accepted'
                  AND json_extract(r.value,'$.taskId')=s.task)
            LIMIT 1`).get(agentId, task.taskId)) {
            throw Object.assign(new Error(SUPPLEMENT_UNDELIVERED), { code: 'supplement-undelivered' });
          }
        }
      }
      const id = questionId ?? ('submission-' + randomUUID().replaceAll('-', ''));
      const silent = kind === 'report' && !final;
      this.enqueueSubmission({ id, ownerId: record.ownerId, agentId, taskId: task.taskId, kind, message, final, silent,
        callbackRequest: final ? cliDispatch?.requestId : undefined });
      if (!silent && record.sleep) this.wake(agentId, task.taskId);
      this.db.exec('COMMIT');
      return { accepted: true, name: record.name, taskId: task.taskId, submissionId: id, kind,
        ...(silent ? { silent: true } : {}) };
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      throw error;
    }
  }
  /**
   * Questions of the current task whose answer has not reached the helper that asked:
   * `unanswered` have no answer yet, `undelivered` have one that is still on its way
   * into the helper's conversation.
   */
  openQuestions(record) {
    const task = record?.task;
    if (!task) return { unanswered: 0, undelivered: 0 };
    const asked = this.submissions(record.agentId, task.taskId).filter(item => item.kind === 'ask' && item.ownerId === record.ownerId)
      .map(item => submissionRef(item.id));
    const expired = this.expiredQuestionIds(record);
    const answered = new Set((task.answers ?? []).flatMap(answer => answer.questionIds
      ?? (!answer.dispatched && !answer.undelivered ? answer.questionIdsSeen ?? [] : [])));
    // An accepted dispatch delivered its answer. One whose write outcome is unknown is
    // never sent again, so it is not on its way either: its error stays on the name, and
    // waiting for it would hold the task open for ever.
    const settled = new Set((task.dispatches ?? [])
      .filter(dispatch => dispatch.kind === 'answer' && (dispatch.accepted === true || dispatch.state === 'unknown'))
      .flatMap(dispatch => dispatch.answerIds ?? []));
    return { unanswered: asked.filter(id => !expired.has(id) && !answered.has(id)).length,
      undelivered: asked.filter(id => answered.has(id) && !settled.has(id)).length };
  }
  submissions(agentId, taskId, pendingOnly = false) {
    return this.db.prepare(`SELECT id, owner, agent, task, kind, message, final, created, delivery FROM submissions
      WHERE agent=? AND task=? ${pendingOnly ? "AND state='pending'" : ''} ORDER BY created`)
      .all(agentId, taskId).map(submissionFromRow);
  }
  // Stable insertion order for resumable wait cursors, even when timestamps tie or skew.
  submissionsInOrder(agentId, taskId, offset = 0) {
    return this.db.prepare(`SELECT id, owner, agent, task, kind, message, final, created, state, delivery FROM submissions
      WHERE agent=? AND task=? ORDER BY rowid LIMIT -1 OFFSET ?`).all(agentId, taskId, offset)
      .map(row => ({ ...submissionFromRow(row), state: row.state, deliveryVersion: row.delivery ?? null }));
  }
  submissionForDelivery(id) {
    const row = this.db.prepare('SELECT * FROM submissions WHERE id=?').get(id);
    return row && { ...submissionFromRow(row), state: row.state, deliveryVersion: row.delivery ?? null };
  }
  saveAndConsumeSubmissions(record, ids) {
    // A deployment migration can find another process holding the write lock; it
    // gets 30 seconds instead of the 5 a normal statement waits, and the old limit is
    // restored whatever happens. A migration that still cannot run throws: this store
    // must never serve a body whose history was left behind.
    this.db.exec('PRAGMA busy_timeout=30000');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (this.save(record)) for (const id of ids) this.consumeSubmission(id);
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  saveChildSnapshot(parentId, taskId, snapshot) {
    return this.#handoverTransaction(() => {
      const row = this.db.prepare("SELECT body FROM agents WHERE id=? AND json_extract(body,'$.task.taskId')=?").get(parentId, taskId);
      if (!row) return false;
      const parent = JSON.parse(row.body);
      const prior = this.childSnapshots(parent, { history: true });
      const replacement = [...prior.filter(item => item?.agentId !== snapshot.agentId), snapshot];
      if (JSON.stringify(prior) === JSON.stringify(replacement)) return true;
      parent.task.childSnapshots = replacement;
      const body = writeColdBody(this.db, parentId, '', JSON.stringify(parent));
      if (row.body !== body) this.db.prepare('UPDATE agents SET body=? WHERE id=?').run(body, parentId);
      this.touched(parentId);
      return true;
    });
  }
  /** Consume once: false means another poll already took it. */
  consumeSubmission(id) {
    const consumed = this.db.prepare(`UPDATE submissions SET state='consumed', consumed=? WHERE id=? AND state='pending'`)
      .run(new Date().toISOString(), id).changes === 1;
    this.settle(consumed ? 1 : 0);
    return consumed;
  }

  closeMergedOnce(record, { taskKey, stub, receipt, authorize }) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const current = this.get(record.agentId);
      const mapping = this.resolveTaskKey(record.ownerId, taskKey, { readOnly: true });
      if (!current || current.lifetime !== 'once' || !current.worktreeMerge?.worktreeRemoved
          || current.worktreeMerge.key !== record.worktreeMerge?.key || !this.stillCurrentTurn(record)
          || mapping?.agentId !== current.agentId || mapping.taskId !== current.task?.taskId
          || stub?.agentId !== current.agentId || stub.ownerId !== current.ownerId
          || this.childrenOf(current.agentId).length || (authorize && !authorize(current))) {
        throw Object.assign(new Error('The member changed before merged-once closure.'), { code: 'worktree-binding-changed' });
      }
      if (!this.saveAgentStub(stub)) throw new Error('Could not archive the merged member.');
      this.#archiveReportRounds(current);
      writeDeliveredReceipts(this.db, current, undefined, taskKey);
      this.#saveMergeReceipt(current, taskKey, receipt, stub);
      this.#deleteAgentRows(current);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      this.touched(record.agentId);
      throw error;
    }
    this.touched(record.agentId);
    let checkpointPending = false;
    try { checkpointPending = Boolean(this.db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get()?.busy); }
    catch { checkpointPending = true; }
    return { recordClosed: true, stubSaved: true, ...(checkpointPending ? { checkpointPending } : {}) };
  }

  restoreMergedMember(record, { taskKey, receipt, stub }) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const current = this.get(record.agentId);
      if (!current?.worktreeMerge?.worktreeRemoved || current.worktreeMerge.key !== record.worktreeMerge?.key
          || !this.stillCurrentTurn(record)) {
        throw Object.assign(new Error('The member changed before worktree restoration.'), { code: 'worktree-binding-changed' });
      }
      const update = { ...current, workspace: current.callerWorkspace ?? current.rootWorkspace, workspaceMode: 'inherit' };
      delete update.worktreePath;
      delete update.worktreeRegistration;
      delete update.worktreeBaseHead;
      delete update.unmergedWorktree;
      delete update.worktreeMerge;
      if (!this.save(update, { expectedTurn: current })) throw new Error('The roster workspace could not be restored.');
      if (taskKey) this.#saveMergeReceipt(current, taskKey, receipt, stub);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      this.touched(record.agentId);
      throw error;
    }
  }

  #saveMergeReceipt(record, taskKey, receipt, stub) {
    const expires = new Date(Date.now() + REPORT_BODY_RETENTION_MS).toISOString();
    const result = this.db.prepare(`UPDATE task_keys SET expiresAt=coalesce(expiresAt, ?),
      baseline=json_set(coalesce(baseline,'{}'),'$.mergedOnce',json(?)) WHERE key=? AND agent=? AND task=?`)
      .run(expires, JSON.stringify({ receipt, stub }), taskKey, record.agentId, record.task?.taskId ?? null);
    if (result.changes !== 1) throw new Error('The original merge receipt no longer matches.');
  }

  #deleteAgentRows(record, exitHolder) {
    this.assertExitMembersAvailable([record.agentId], exitHolder);
    const identity = JSON.stringify([record.ownerId, record.name]);
    this.db.prepare('INSERT OR REPLACE INTO schema_meta(key,value) VALUES (?,?)')
      .run('member-tombstone:' + identity, record.agentId);
    this.db.prepare('DELETE FROM task_keys WHERE owner=? AND agent=? AND expiresAt IS NULL')
      .run(record.ownerId, record.agentId);
    this.db.prepare('DELETE FROM supplements WHERE agent=? AND owner=?').run(record.agentId, record.ownerId);
    this.db.prepare('DELETE FROM backend_state WHERE agent=?').run(record.agentId);
    this.db.prepare('DELETE FROM submissions WHERE agent=?').run(record.agentId);
    this.db.prepare('DELETE FROM agent_history WHERE agent=?').run(record.agentId);
    const removed = this.db.prepare('DELETE FROM agents WHERE id=? AND owner=?').run(record.agentId, record.ownerId).changes;
    if (!removed) throw Object.assign(new Error('The roster record no longer matches this operation.'), { code: 'agent-not-found' });
    this.db.prepare('DELETE FROM leases WHERE key=? OR key=?').run(record.agentId, `worker:${record.agentId}`);
  }
  /** The exit id belongs to the original authenticated caller, even if the member is later adopted. */
  readExitReceipt(ownerId, requestId, callerAgentId = null) {
    const receipt = this.#readExitReceipt(ownerId, requestId, callerAgentId);
    if (!receipt?.batch) return receipt;
    const { entries, result, ...batch } = receipt;
    if (result) return { ...batch, result };
    const caller = { ownerId, callerAgentId };
    return { ...batch, result: { items: entries.map((entry, index) => this.readBatchExitItem(caller, receipt, index)
      ?? { action: 'kick', name: entry.inputName, ok: false, error: { code: 'write-outcome-unknown',
        message: 'The original batch item has no completed exit receipt.' } }) } };
  }

  #readExitReceipt(ownerId, requestId, callerAgentId) {
    if (typeof requestId !== 'string' || !requestId) return null;
    const row = this.db.prepare(`SELECT baseline FROM task_keys WHERE owner=? AND request=? AND expiresAt>?
      AND json_extract(baseline,'$.exit.callerAgentId') IS ?`)
      .get(ownerId, `exit:${requestId}`, new Date().toISOString(), callerAgentId);
    return row ? JSON.parse(row.baseline).exit : null;
  }

  readBatchExitItem(caller, batch, index) {
    const entry = batch.entries[index];
    if (entry.error) return { action: 'kick', name: entry.inputName, ok: false, error: entry.error };
    const read = requestId => this.#readExitReceipt(caller.ownerId, requestId, caller.callerAgentId ?? null);
    const item = read(entry.requestId);
    if (item?.status === 'completed') return item.result;
    if (['not-started', 'cleanup_failed'].includes(item?.status) && item.error) {
      return { action: 'kick', name: item.name, ok: false, error: item.error };
    }
    for (const earlier of batch.entries.slice(0, index)) {
      if (!earlier.requestId || earlier.requestId === entry.requestId) continue;
      const exit = read(earlier.requestId);
      const removed = exit?.members.find(member => member.agentId === entry.agentId && member.ownerId === entry.ownerId
        && member.sessionId === entry.sessionId && member.taskId === entry.taskId
        && member.process === 'stopped' && ['none', 'absent', 'removed'].includes(member.worktree) && member.roster === 'removed'
        && (member.wal === 'complete' || (member.wal === undefined && exit.status === 'completed')));
      if (removed) return { action: 'kick', ok: true, name: removed.name, agentId: removed.agentId,
        keepChildren: false, promotedChildren: [], removedNames: [removed.name] };
    }
  }

  listExitReceipts(ownerId, name, callerAgentId = null) {
    if (typeof name !== 'string' || !name) return [];
    return this.db.prepare(`SELECT baseline FROM task_keys WHERE owner=? AND key LIKE 'exit:%' AND expiresAt>?
      AND json_extract(baseline,'$.exit.callerAgentId') IS ? AND json_extract(baseline,'$.exit.name')=? ORDER BY rowid DESC`)
      .all(ownerId, new Date().toISOString(), callerAgentId, name).map(row => JSON.parse(row.baseline).exit);
  }

  beginExitReceipt(caller, requestId, record, members, options) {
    const receipt = { requestId, name: record.name, agentId: record.agentId, callerAgentId: caller.callerAgentId ?? null,
      status: 'not-started', options, members: members.map(member => ({
        agentId: member.agentId, ownerId: member.ownerId, name: member.name, sessionId: member.sessionId,
        taskId: member.task?.taskId ?? null, process: 'unknown', worktree: 'unknown', roster: 'unknown',
      })) };
    return this.#insertExitReceipt(caller.ownerId, record.agentId, receipt);
  }

  beginBatchExitReceipt(caller, requestId, entries) {
    const receipt = { requestId, batch: true, callerAgentId: caller.callerAgentId ?? null, status: 'unknown', entries };
    return this.#insertExitReceipt(caller.ownerId, caller.callerAgentId ?? entries.find(entry => entry.agentId)?.agentId
      ?? caller.ownerId, receipt);
  }

  #insertExitReceipt(ownerId, agentId, receipt) {
    const key = `exit:${receipt.requestId}`;
    const expiry = new Date(Date.now() + REPORT_BODY_RETENTION_MS).toISOString();
    const { changes } = this.db.prepare(`INSERT INTO task_keys(key,owner,agent,request,expiresAt,baseline)
      VALUES(?,?,?,?,?,?) ON CONFLICT DO NOTHING`)
      .run(key, ownerId, agentId, key, expiry, JSON.stringify({ exit: receipt }));
    return changes === 1 ? receipt : null;
  }

  saveExitReceipt(ownerId, receipt) {
    const { changes } = this.db.prepare("UPDATE task_keys SET baseline=? WHERE owner=? AND request=? AND expiresAt>?")
      .run(JSON.stringify({ exit: receipt }), ownerId, `exit:${receipt.requestId}`, new Date().toISOString());
    if (changes !== 1) throw Object.assign(new Error('The original exit receipt is unavailable.'), { code: 'write-outcome-unknown' });
  }

  remove(record, { deliveredReceipt = false, recheck, exit, validate, deleteStub = false } = {}) {
    const disposition = exit?.receipt.members.find(member => member.agentId === record.agentId);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const current = this.get(record.agentId);
      if (recheck && !recheck(current)) {
        this.db.exec('ROLLBACK');
        return false;
      }
      if (exitBindingVersion(current) !== exitBindingVersion(record)) {
        throw handoverError('worktree-binding-changed', 'The original roster binding changed before removal.');
      }
      validate?.(current);
      if (deliveredReceipt) {
        this.#archiveReportRounds(current);
        writeDeliveredReceipts(this.db, record);
      }
      if (deleteStub) this.deleteAgentStub(record.agentId);
      this.#deleteAgentRows(record, exit?.reservation?.holder);
      if (exit) {
        const { receipt } = exit;
        disposition.roster = 'removed';
        disposition.wal = 'pending';
        if (receipt.members.every(member => member.roster === 'removed')) {
          receipt.status = 'cleanup_pending';
          receipt.result ??= exit.finalResult();
        }
        this.saveExitReceipt(exit.ownerId, receipt);
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      this.touched(record.agentId);
      throw error;
    }
    // Secure-delete overwrites freed database cells; checkpoint removes old WAL copies.
    let checkpointPending;
    try { checkpointPending = Boolean(this.db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get()?.busy); }
    catch { checkpointPending = true; }
    this.touched(record.agentId);
    if (checkpointPending) {
      // The name comes back only as a marker telling the caller to delete again. Its
      // history is deliberately not restored: the delete has already erased it, and a
      // tombstone must not resurrect the task text this call was asked to remove.
      const marker = { agentId: record.agentId, ownerId: record.ownerId, name: record.name, lifetime: record.lifetime,
        ...(record.target ? { target: record.target } : {}),
        workspace: record.workspace, sessionId: record.sessionId, state: 'cleanup_failed', nativeDestroyed: true, history: [],
        parentBaseline: record.parentAgentId ?? null,
        ...(record.parentAgentId ? { parentAgentId: record.parentAgentId } : {}),
        ...(record.worktreeMerge ? { worktreeMerge: record.worktreeMerge, worktreePath: record.worktreePath,
          rootWorkspace: record.rootWorkspace, repoRoot: record.repoRoot, callerWorkspace: record.callerWorkspace,
          ...(record.task ? { task: { taskId: record.task.taskId, state: record.task.state } } : {}) } : {}),
        updatedAt: new Date().toISOString(), error: 'Database cleanup is waiting for another reader. Delete this name again to finish.' };
      const error = { code: 'cleanup-failed', message: 'The session was removed; local database cleanup is still pending.' };
      this.db.exec('BEGIN IMMEDIATE');
      try {
        this.db.prepare('INSERT INTO agents(id,owner,name,body) VALUES (?,?,?,?) ON CONFLICT DO NOTHING')
          .run(marker.agentId, marker.ownerId, marker.name, JSON.stringify(marker));
        if (exit) {
          exit.receipt.status = 'cleanup_failed';
          exit.receipt.error = error;
          disposition.roster = 'cleanup_failed';
          disposition.wal = 'blocked';
          this.saveExitReceipt(exit.ownerId, exit.receipt);
        }
        this.db.exec('COMMIT');
      } catch (writeError) {
        this.db.exec('ROLLBACK');
        throw writeError;
      } finally {
        this.touched(record.agentId);
      }
      throw Object.assign(new Error(error.message), { code: error.code });
    }
    if (exit) {
      disposition.wal = 'complete';
      if (exit.receipt.status === 'cleanup_pending') exit.receipt.status = 'completed';
      this.saveExitReceipt(exit.ownerId, exit.receipt);
    }
  }

  #exitMembersBusy(ids, holder = null) {
    return this.db.prepare(`SELECT 1 FROM leases WHERE expires>? AND holder IS NOT ?
      AND key IN (SELECT 'exit-member:' || value FROM json_each(?)) LIMIT 1`)
      .get(Date.now(), holder, JSON.stringify(ids));
  }

  assertExitMembersAvailable(ids, holder) {
    if (this.#exitMembersBusy(ids, holder)) throw busyExit();
  }

  reserveExitPlan(members, commonDirs, { verify, lockHolder = null, verified = true } = {}) {
    const memberIds = members.map(member => member.agentId);
    const repoKeys = verified ? commonDirs.map(exitRepoKey) : [unverifiedExitRepo, ...commonDirs.map(exitRepoKey)];
    const keys = [...new Set([...memberIds.map(exitMemberKey), ...repoKeys])];
    const holder = `${process.pid}:${randomUUID()}`;
    const leaseMs = 60000;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (members.some(member => exitBindingVersion(this.get(member.agentId)) !== exitBindingVersion(member))
          || verify?.() === false) {
        throw handoverError('worktree-binding-changed', 'The exit topology changed before admission.');
      }
      const now = Date.now();
      if (this.db.prepare(`SELECT 1 FROM leases WHERE expires>? AND (
          key IN (SELECT value FROM json_each(?)) OR key=? OR (?=0 AND key GLOB 'exit-repo:*')
          OR (holder IS NOT ? AND key IN (SELECT value FROM json_each(?)))) LIMIT 1`)
        .get(now, JSON.stringify(keys), unverifiedExitRepo, Number(verified), lockHolder, JSON.stringify(memberIds))) {
        throw busyExit();
      }
      const retain = this.db.prepare('INSERT OR REPLACE INTO leases(key,holder,expires) VALUES (?,?,?)');
      for (const key of keys) retain.run(key, holder, now + leaseMs);
      // Maintenance also checks the ordinary member lock. Keep its existing fence
      // for every affected member and leave the caller's original root lock in place.
      for (const id of memberIds) {
        if (!lockHolder || !this.leaseHeld(id, lockHolder)) retain.run(id, holder, now + leaseMs);
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    const beat = this.db.prepare('UPDATE leases SET expires=? WHERE holder=? AND expires>?');
    const heartbeat = setInterval(() => {
      const now = Date.now();
      beat.run(now + leaseMs, holder, now);
    }, Math.floor(leaseMs / 3));
    heartbeat.unref();
    const countHeld = this.db.prepare(`SELECT count(*) AS n FROM leases WHERE holder=? AND expires>?
      AND key IN (SELECT value FROM json_each(?))`);
    const encodedKeys = JSON.stringify(keys);
    return {
      holder,
      assertHeld: () => {
        if (countHeld.get(holder, Date.now(), encodedKeys).n !== keys.length) {
          throw busyExit();
        }
      },
      release: () => {
        clearInterval(heartbeat);
        this.db.prepare('DELETE FROM leases WHERE holder=?').run(holder);
      },
    };
  }

  async locked(key, action, { waitMs = 10000, leaseMs = 60000, exitHolder = null } = {}) {
    if (exitHolder && this.leaseHeld(key, exitHolder)) return await action(exitHolder);
    const holder = `${process.pid}:${randomUUID()}`;
    const deadline = Date.now() + waitMs;
    while (true) {
      const now = Date.now();
      const result = this.#pollStatement(`INSERT INTO leases(key,holder,expires) SELECT ?,?,?
        WHERE NOT EXISTS (SELECT 1 FROM leases WHERE key=? AND expires>? AND holder IS NOT ?)
        ON CONFLICT(key) DO UPDATE SET holder=excluded.holder,expires=excluded.expires WHERE leases.expires<?`)
        .run(key, holder, now + leaseMs, exitMemberKey(key), now, exitHolder, now);
      this.settle(result.changes);
      if (result.changes) break;
      if (Date.now() >= deadline) throw Object.assign(new Error('This subagent is processing another operation. Try again shortly.'), { code: 'agent-busy' });
      await pause(40);
    }
    const heartbeat = setInterval(() => {
      const beat = this.db.prepare('UPDATE leases SET expires=? WHERE key=? AND holder=?').run(Date.now() + leaseMs, key, holder);
      this.settle(beat.changes);
    }, Math.floor(leaseMs / 3));
    heartbeat.unref();
    try { return await action(holder); }
    finally {
      clearInterval(heartbeat);
      this.settle(this.#pollStatement('DELETE FROM leases WHERE key=? AND holder=?').run(key, holder).changes);
    }
  }
  postBoardMessage(input) {
    return this.postManagedBoardMessage(typeof input === 'function' ? input : () => input);
  }

  postManagedBoardMessage(resolve) {
    this.db.exec('BEGIN IMMEDIATE');
    let message;
    try {
      this.assertIntakeOpen();
      message = this.#insertBoardMessage(resolve(this));
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    this.dropProjections();
    return message;
  }

  #insertBoardMessage({
    rootOwnerId,
    author = boardRouting.ownerDisplayName,
    authorAgentId = null,
    authorTaskId = null,
    authorRequestId = null,
    urgent = false,
    text,
    mentions = [],
    routed = [],
    createdAt = new Date().toISOString(),
  } = {}) {
    if (typeof rootOwnerId !== 'string' || !rootOwnerId) throw new Error('rootOwnerId is required.');
    if (typeof text !== 'string' || !text.trim()) throw new Error('A non-empty board message is required.');
    const normalizedMentions = Array.isArray(mentions) ? [...new Set(mentions.map(String))] : [];
    const routes = Array.isArray(routed) ? routed : [];
    for (const route of routes) {
      const targetId = route.targetAgentId ?? route.agentId;
      if (targetId && ['deferred', 'queued', 'pending', 'pending-route'].includes(route.action ?? route.status)
          && !this.#canRouteBoardMember(rootOwnerId, authorAgentId, targetId, urgent === true)) {
        throw handoverError('permission-denied', 'The mention is outside your subtree or active sibling group.');
      }
    }
    this.#resetBoardPairs(rootOwnerId, authorAgentId);
    const normalizedRouted = this.#applyPeerBoardWake(rootOwnerId, authorAgentId, routes);
    const info = this.db.prepare(`INSERT INTO team_board_messages(rootOwner,author,authorAgentId,text,mentions,routed,createdAt,urgent,authorTaskId,authorRequestId)
        VALUES (?,?,?,?,?,?,?,?,?,?)`).run(rootOwnerId, String(author || boardRouting.ownerDisplayName), authorAgentId, text,
        JSON.stringify(normalizedMentions), JSON.stringify(normalizedRouted), createdAt, Number(urgent === true), authorTaskId, authorRequestId);
    const seq = Number(info.lastInsertRowid);
    for (const route of normalizedRouted) {
      const agentId = route.targetAgentId ?? route.agentId;
      if (!agentId || !['deferred', 'queued', 'pending', 'pending-route'].includes(route.action ?? route.status)) continue;
      const current = this.get(agentId);
      const taskId = route.taskId ?? current?.task?.taskId ?? null;
      this.db.prepare(`INSERT OR IGNORE INTO team_board_routes(rootOwner,seq,targetAgent,taskId,requestId,urgent,status,body)
          VALUES (?,?,?,?,?,?,'pending',?)`).run(rootOwnerId, seq, agentId, taskId,
            'board-' + randomUUID().replaceAll('-', ''), Number(urgent === true), JSON.stringify(route));
      if (current?.sleep) this.wake(agentId, current.task?.taskId);
    }
    return {
      seq,
      rootOwnerId,
      author: String(author || boardRouting.ownerDisplayName),
      authorAgentId: authorAgentId ?? null,
      ...(authorTaskId ? { authorTaskId } : {}),
      ...(authorRequestId ? { authorRequestId } : {}),
      ...(urgent ? { urgent: true } : {}),
      text,
      mentions: normalizedMentions,
      routed: normalizedRouted,
      createdAt,
    };
  }

  #boardAncestors(record) {
    const ancestors = new Set();
    for (let id = record?.parentAgentId; id && !ancestors.has(id);) {
      ancestors.add(id);
      id = this.get(id)?.parentAgentId ?? this.db.prepare(
        'SELECT parentAgentId FROM team_agent_stubs WHERE agentId=?').get(id)?.parentAgentId;
    }
    return ancestors;
  }

  #resetBoardPairs(rootOwnerId, authorId, assigned) {
    if (!rootOwnerId) return;
    if (assigned) {
      if (authorId && !this.#boardAncestors(assigned).has(authorId)) return;
      this.db.prepare(`DELETE FROM team_board_peer_pairs WHERE rootOwner=?
        AND (firstAgent=? OR secondAgent=?)`).run(rootOwnerId, assigned.agentId, assigned.agentId);
    } else if (!authorId) {
      this.db.prepare('DELETE FROM team_board_peer_pairs WHERE rootOwner=?').run(rootOwnerId);
    } else {
      this.db.prepare(`WITH RECURSIVE descendants(id) AS (
        SELECT ? UNION
        SELECT agent.id FROM descendants CROSS JOIN agents AS agent INDEXED BY agents_parent_v2
          ON json_extract(agent.body,'$.parentAgentId')=+descendants.id
        UNION SELECT stub.agentId FROM descendants JOIN team_agent_stubs AS stub ON stub.parentAgentId=descendants.id
      ) DELETE FROM team_board_peer_pairs WHERE rootOwner=? AND (
        firstAgent IN (SELECT id FROM descendants WHERE id<>?) OR secondAgent IN (SELECT id FROM descendants WHERE id<>?)
      )`).run(authorId, rootOwnerId, authorId, authorId);
    }
  }

  #applyPeerBoardWake(rootOwnerId, authorId, routes) {
    if (!authorId || !routes.length) return routes;
    const authorAncestors = this.#boardAncestors(this.get(authorId));
    const seen = new Set();
    return routes.flatMap(route => {
      const targetId = route.targetAgentId ?? route.agentId;
      if (!targetId || !['deferred', 'queued', 'pending', 'pending-route'].includes(route.action ?? route.status)) return [route];
      if (targetId === authorId || seen.has(targetId)) return [];
      seen.add(targetId);
      const target = this.get(targetId) ?? this.db.prepare(
        'SELECT parentAgentId FROM team_agent_stubs WHERE agentId=? AND rootOwner=?').get(targetId, rootOwnerId);
      if (!target || authorAncestors.has(targetId) || this.#boardAncestors(target).has(authorId)) return [route];
      const [first, second] = [authorId, targetId].sort();
      const previous = this.db.prepare(`SELECT lastAuthorId,rounds FROM team_board_peer_pairs
        WHERE rootOwner=? AND firstAgent=? AND secondAgent=?`).get(rootOwnerId, first, second) ?? null;
      const { wake, state } = boardRouting.nextPeerBoardWake(previous, { authorId, targetId, isPeer: true });
      if (state) this.db.prepare(`INSERT INTO team_board_peer_pairs VALUES (?,?,?,?,?)
        ON CONFLICT(rootOwner,firstAgent,secondAgent) DO UPDATE SET lastAuthorId=excluded.lastAuthorId,rounds=excluded.rounds`)
        .run(rootOwnerId, first, second, state.lastAuthorId, state.rounds);
      return [wake ? route : { ...route, action: 'silent' }];
    });
  }

  #rootOwnerIfOpen(record) {
    let current = record;
    const seen = new Set([record.agentId]);
    while (current.parentAgentId) {
      if (seen.has(current.parentAgentId)) return null;
      const parent = this.get(current.parentAgentId);
      if (!parent || parent.closed) return null;
      current = parent;
      seen.add(current.agentId);
    }
    return current.ownerId ?? null;
  }

  #canRouteBoardMember(rootOwnerId, authorId, targetId, urgent = false) {
    const live = this.get(targetId);
    const member = live && !live.closed ? live : this.agentStub(targetId);
    if (!member || targetId === authorId
        || (member.rootOwnerId && member.rootOwnerId !== rootOwnerId)) return false;
    if (!authorId && member.rootOwnerId) return true;
    let current = member;
    let descendant = false;
    const seen = new Set([targetId]);
    while (current.parentAgentId) {
      if (seen.has(current.parentAgentId)) return false;
      const parent = this.get(current.parentAgentId);
      if (!parent || (authorId && parent.closed)) return !authorId && current.ownerId === rootOwnerId;
      current = parent;
      seen.add(current.agentId);
      descendant ||= current.agentId === authorId;
    }
    if ((!authorId || descendant) && current.ownerId === rootOwnerId) return true;
    if (!urgent && authorId && live && !live.closed && current.ownerId === rootOwnerId) {
      const authorRecord = this.get(authorId);
      if (authorRecord && !authorRecord.closed
          && (live.parentAgentId ?? null) === (authorRecord.parentAgentId ?? null)
          && this.#rootOwnerIfOpen(authorRecord) === rootOwnerId) {
        return true;
      }
    }
    return false;
  }

  listBoardMessages(rootOwnerId, { limit = 50, afterSeq = 0 } = {}) {
    if (typeof rootOwnerId !== 'string' || !rootOwnerId) return { messages: [], latestSeq: 0 };
    const boundedLimit = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 500) : 50;
    const cursor = Number.isInteger(afterSeq) && afterSeq > 0 ? afterSeq : 0;
    const rows = cursor > 0
      ? this.db.prepare(`SELECT seq,rootOwner,author,authorAgentId,text,mentions,routed,createdAt,urgent,authorTaskId,authorRequestId
          FROM team_board_messages WHERE rootOwner=? AND seq>? ORDER BY seq ASC LIMIT ?`)
        .all(rootOwnerId, cursor, boundedLimit)
      : this.db.prepare(`SELECT seq,rootOwner,author,authorAgentId,text,mentions,routed,createdAt,urgent,authorTaskId,authorRequestId
          FROM team_board_messages WHERE rootOwner=? ORDER BY seq DESC LIMIT ?`)
        .all(rootOwnerId, boundedLimit).reverse();
    const latestRow = this.db.prepare('SELECT coalesce(max(seq),0) AS latestSeq FROM team_board_messages WHERE rootOwner=?')
      .get(rootOwnerId);
    const messages = rows.map(row => ({
      seq: row.seq,
      rootOwnerId: row.rootOwner,
      author: row.author,
      authorAgentId: row.authorAgentId ?? null,
      ...(row.authorTaskId ? { authorTaskId: row.authorTaskId } : {}),
      ...(row.authorRequestId ? { authorRequestId: row.authorRequestId } : {}),
      ...(row.urgent ? { urgent: true } : {}),
      text: row.text,
      mentions: row.mentions ? JSON.parse(row.mentions) : [],
      routed: row.routed ? JSON.parse(row.routed) : [],
      createdAt: row.createdAt,
    }));
    return { messages, latestSeq: latestRow?.latestSeq ?? 0 };
  }

  boardRouteAgents({ withUrgency = false } = {}) {
    const rows = this.#pollStatement(`SELECT targetAgent,max(urgent) AS urgent FROM team_board_routes
      WHERE status='pending' GROUP BY targetAgent`).all();
    return withUrgency ? rows : rows.map(row => row.targetAgent);
  }

  boardRoutes(agentId) {
    return this.#pollStatement(`SELECT r.*,m.text,m.author,m.authorAgentId,m.authorTaskId,m.authorRequestId
      FROM team_board_routes AS r JOIN team_board_messages AS m ON m.seq=r.seq
      WHERE r.targetAgent=? AND r.status='pending' ORDER BY r.urgent DESC,r.seq`).all(agentId)
      .map(row => ({ ...JSON.parse(row.body), ...row, urgent: Boolean(row.urgent) }));
  }

  #pendingBoardRoute(targetId, requestId) {
    return this.db.prepare(`SELECT r.seq,r.rootOwner,r.targetAgent,r.requestId,r.urgent,m.authorAgentId
      FROM team_board_routes AS r JOIN team_board_messages AS m ON m.seq=r.seq
      WHERE r.targetAgent=? AND r.requestId=? AND r.status='pending'`).get(targetId, requestId);
  }

  boardRouteAllowed(targetId, requestId) {
    this.db.exec('SAVEPOINT check_board_route');
    try {
      const route = this.#pendingBoardRoute(targetId, requestId);
      return Boolean(route && this.#canRouteBoardMember(route.rootOwner, route.authorAgentId, targetId, Boolean(route.urgent)));
    } finally {
      this.db.exec('RELEASE check_board_route');
    }
  }

  saveBoardDispatch(targetId, requestId, save) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const allowed = this.boardRouteAllowed(targetId, requestId);
      if (allowed) save();
      this.db.exec('COMMIT');
      return allowed;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  retargetBoardRoutes(previous, replacement, { resumedSession = false } = {}) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      let moved = false;
      const revived = this.get(replacement);
      for (const route of this.boardRoutes(previous)) {
        if (revived?.revivedFrom !== previous
            || !this.#canRouteBoardMember(route.rootOwner, route.authorAgentId, previous, Boolean(route.urgent))
            || !this.#canRouteBoardMember(route.rootOwner, route.authorAgentId, replacement, Boolean(route.urgent))) {
          this.#settleBoardRoute(route, this.#staleBoardRoute());
          continue;
        }
        const message = this.db.prepare("SELECT routed FROM team_board_messages WHERE seq=?").get(route.seq);
        const items = JSON.parse(message.routed).map(item => (item.targetAgentId ?? item.agentId) === previous
          ? { ...item, targetAgentId: replacement, taskId: null, revived: true, resumedSession } : item);
        const body = { ...JSON.parse(route.body), targetAgentId: replacement, revived: true, resumedSession };
        this.db.prepare("UPDATE team_board_routes SET targetAgent=?,taskId=NULL,body=? WHERE requestId=?")
          .run(replacement, JSON.stringify(body), route.requestId);
        this.db.prepare("UPDATE team_board_messages SET routed=? WHERE seq=?").run(JSON.stringify(items), route.seq);
        moved = true;
      }
      this.db.exec("COMMIT");
      return moved;
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }

  #staleBoardRoute() {
    return { action: 'failed', error: { code: 'board-route-stale' } };
  }

  #settleBoardRoute(route, result) {
    this.db.prepare("UPDATE team_board_routes SET status='settled' WHERE requestId=?").run(route.requestId);
    const row = this.db.prepare('SELECT routed FROM team_board_messages WHERE seq=?').get(route.seq);
    const routed = JSON.parse(row.routed).map(item =>
      (item.targetAgentId ?? item.agentId) === route.targetAgent ? { ...item, ...result } : item);
    this.db.prepare('UPDATE team_board_messages SET routed=? WHERE seq=?').run(JSON.stringify(routed), route.seq);
  }

  finishBoardRoute(route, result, { taskId } = {}) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const pending = this.#pendingBoardRoute(route.targetAgent, route.requestId);
      if (pending?.seq === route.seq && pending.rootOwner === route.rootOwner) {
        if (!this.#canRouteBoardMember(pending.rootOwner, pending.authorAgentId, pending.targetAgent, Boolean(pending.urgent))) {
          result = this.#staleBoardRoute();
        } else if (taskId) {
          const current = this.get(pending.targetAgent);
          result = current?.task?.taskId === taskId
            ? { ...result, taskKey: this.saveTaskKey(current.ownerId, current.agentId, pending.requestId, taskId) }
            : this.#staleBoardRoute();
        }
        this.#settleBoardRoute(pending, result);
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  saveAgentStub({
    agentId,
    rootOwnerId,
    ownerId,
    name,
    agentPath,
    parentAgentId = null,
    target,
    workspace = null,
    resumeSessionId = null,
    model = null,
    modelPin,
    lastTaskSummary = null,
    closedAt = new Date().toISOString(),
    retentionMs = 2 * 60 * 60 * 1000,
  } = {}) {
    if (!agentId || !rootOwnerId || !ownerId || !name || !target) return false;
    const expiresAt = new Date(Date.now() + retentionMs).toISOString();
    // A frozen writer deletes by short name. Store nested names by path so an
    // old writer updating another branch cannot erase this member.
    const storedName = agentPath || name;
    const insert = this.db.prepare(`INSERT OR REPLACE INTO team_agent_stubs(
      agentId,rootOwner,owner,name,agentPath,parentAgentId,target,workspace,resumeSessionId,model,settings,lastTaskSummary,closedAt,expiresAt
    ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
    this.db.exec('SAVEPOINT save_agent_stub');
    let changes;
    try {
      this.pruneExpiredTaskKeys();
      changes = insert.run(
        agentId,
        rootOwnerId,
        ownerId,
        storedName,
        agentPath || name,
        parentAgentId ?? null,
        target,
        workspace ?? null,
        resumeSessionId ?? null,
        model ?? null,
        JSON.stringify({ modelPin }),
        lastTaskSummary ?? null,
        closedAt,
        expiresAt,
      ).changes;
      this.db.exec('RELEASE save_agent_stub');
    } catch (error) {
      this.db.exec('ROLLBACK TO save_agent_stub');
      this.db.exec('RELEASE save_agent_stub');
      throw error;
    }
    this.settle(changes);
    return changes > 0;
  }

  getAgentStub(rootOwnerId, nameOrPath, { readOnly = false, strict = false, access } = {}) {
    if (!rootOwnerId || typeof nameOrPath !== 'string' || !nameOrPath.trim()) return undefined;
    if (!readOnly) this.pruneExpiredTaskKeys();
    const wanted = nameOrPath.trim();
    const rows = this.listAgentStubs(rootOwnerId, { readOnly: true });
    const matches = rows.filter(row => (!access || access(row))
      && (wanted.includes('/') ? row.agentPath === wanted : row.name === wanted));
    const paths = [...new Set(matches.map(row => row.agentPath))];
    if (strict && paths.length > 1) {
      throw Object.assign(new Error(`Use the full member path: ${paths.join(', ')}.`), { code: 'node-ambiguous', paths });
    }
    return matches[0];
  }

  #agentStubFromRow(row) {
    const { timeout, turnTimeoutMs, turnTimeoutMinutes, ...settings } = row.settings ? JSON.parse(row.settings) : {};
    return {
      agentId: row.agentId,
      rootOwnerId: row.rootOwner,
      ownerId: row.owner,
      name: stubMemberName(row),
      agentPath: row.agentPath,
      parentAgentId: row.parentAgentId ?? null,
      target: row.target,
      workspace: row.workspace ?? null,
      resumeSessionId: row.resumeSessionId ?? null,
      model: row.model ?? null,
      ...settings,
      lastTaskSummary: row.lastTaskSummary ?? null,
      closedAt: row.closedAt,
      expiresAt: row.expiresAt,
    };
  }

  listAgentStubs(rootOwnerId, { readOnly = false } = {}) {
    if (!readOnly) this.pruneExpiredTaskKeys();
    const at = new Date().toISOString();
    const rows = rootOwnerId
      ? this.db.prepare(`SELECT stub.* FROM team_agent_stubs AS stub WHERE stub.rootOwner=? AND stub.expiresAt>? ORDER BY stub.closedAt DESC,stub.rowid DESC`).all(rootOwnerId, at)
      : this.db.prepare(`SELECT stub.* FROM team_agent_stubs AS stub WHERE stub.expiresAt>? ORDER BY stub.closedAt DESC,stub.rowid DESC`).all(at);
    return rows.map(row => this.#agentStubFromRow(row));
  }

  deleteAgentStub(agentId) {
    if (!agentId) return false;
    const res = this.db.prepare('DELETE FROM team_agent_stubs WHERE agentId=?').run(agentId);
    this.settle(res.changes);
    return res.changes > 0;
  }

  deleteOwnerStubs(rootOwnerId) {
    if (!rootOwnerId) return 0;
    const res = this.db.prepare('DELETE FROM team_agent_stubs WHERE rootOwner=? OR owner=?').run(rootOwnerId, rootOwnerId);
    this.settle(res.changes);
    return res.changes;
  }

  findAgentStubGlobal(nameOrId, preferredRootOwnerId) {
    if (typeof nameOrId !== 'string' || !nameOrId.trim()) return undefined;
    this.pruneExpiredTaskKeys();
    const wanted = nameOrId.trim();
    if (preferredRootOwnerId) {
      const preferred = this.getAgentStub(preferredRootOwnerId, wanted);
      if (preferred) return preferred;
    }
    return this.listAgentStubs(undefined, { readOnly: true })
      .find(stub => stub.agentId === wanted || stub.agentPath === wanted || stub.name === wanted);
  }

  reparentAgent(agentId, newParentAgentId = null) {
    if (typeof agentId !== 'string' || !agentId) return null;
    const targetParent = typeof newParentAgentId === 'string' && newParentAgentId.trim()
      ? newParentAgentId.trim()
      : null;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const record = this.get(agentId);
      if (!record) {
        this.db.exec('ROLLBACK');
        return null;
      }
      this.assertExitMembersAvailable([agentId, record.parentAgentId, targetParent,
        ...this.descendantsOf([agentId]).map(member => member.agentId)]);
      if (record.worktreeMerge || record.task?.preemption) {
        throw Object.assign(new Error("Finish the current agent operation before moving it."), { code: "agent-busy" });
      }
      if (targetParent) {
        if (targetParent === agentId) {
          throw Object.assign(new Error('Cannot reparent a subagent under itself.'), { code: 'reparent-cycle' });
        }
        const parentRecord = this.get(targetParent);
        if (!parentRecord || parentRecord.closed) {
          throw Object.assign(new Error(`Target parent “${targetParent}” does not exist or is closed.`), { code: 'parent-missing' });
        }
        const visited = new Set([agentId]);
        let cursor = parentRecord;
        while (cursor) {
          if (visited.has(cursor.agentId)) {
            throw Object.assign(new Error('Cannot reparent a subagent under one of its own descendants.'), { code: 'reparent-cycle' });
          }
          visited.add(cursor.agentId);
          cursor = cursor.parentAgentId ? this.get(cursor.parentAgentId) : undefined;
        }
        record.parentAgentId = targetParent;
      } else {
        delete record.parentAgentId;
      }
      record.parentBaseline = record.parentAgentId ?? null;
      record.updatedAt = new Date().toISOString();
      this.db.prepare('UPDATE agents SET body=? WHERE id=?').run(JSON.stringify(record), agentId);
      this.db.exec('COMMIT');
      this.touched(agentId);
      return record;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  #projectAdoptMatches({ members, parent, eligible }) {
    const expected = new Map(members.map(member => [member.agentId, member]));
    const matches = (live, old) => live && old && live.ownerId === old.ownerId && live.name === old.name
      && live.parentAgentId === old.parentAgentId && live.sessionId === old.sessionId && live.target === old.target
      && live.task?.taskId === old.task?.taskId;
    const root = this.get(members[0].agentId);
    if (!matches(root, members[0]) || !eligible(root)) return false;
    const live = [root, ...this.descendantsOf([root.agentId])];
    const locked = this.db.prepare('SELECT 1 FROM leases WHERE key=? AND expires>?');
    const at = Date.now();
    if (live.length !== expected.size || live.some(member => !matches(member, expected.get(member.agentId))
        || member.closed || member.cleanupRosterTicket || member.worktreeMerge || member.task?.preemption
        || ['running', 'creating', 'cleaning', 'cleanup_failed'].includes(member.state) || locked.get(member.agentId, at))) {
      return false;
    }
    if (!parent) return true;
    const target = this.get(parent.agentId);
    return matches(target, parent) && !target.closed && !target.cleanupRosterTicket && !expected.has(target.agentId)
      && eligible(root, target);
  }

  completeAdoptRelocation(agentId, ownerId, fromOwnerId) {
    const result = this.db.prepare(`UPDATE agents SET body=json_remove(body,'$.adoptedFromOwner')
      WHERE id=? AND owner=? AND json_extract(body,'$.adoptedFromOwner')=?`).run(agentId, ownerId, fromOwnerId);
    if (result.changes) this.touched(agentId);
  }

  transferAgentsToOwner(agentIds, newOwnerId, { nestedAgentIds = [], projectTree, exitHolder, promotion } = {}) {
    const ids = [...new Set((Array.isArray(agentIds) ? agentIds : []).filter(id => typeof id === 'string' && id))];
    if (!ids.length || typeof newOwnerId !== 'string' || !newOwnerId) return { moved: [] };
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (projectTree && !this.#projectAdoptMatches(projectTree)) {
        this.db.exec('ROLLBACK');
        return { moved: [] };
      }
      const touchedIds = [...ids, ...nestedAgentIds, projectTree?.parent?.agentId,
        ...this.descendantsOf(ids).map(member => member.agentId)];
      if (this.#exitMembersBusy(touchedIds, exitHolder)) {
        if (!projectTree) throw busyExit();
        this.db.exec('ROLLBACK');
        return { moved: [] };
      }
      if (promotion?.verify() === false) {
        throw handoverError('worktree-binding-changed', 'The original member changed before promotion.');
      }
      const promoted = new Set(promotion?.children);
      const movingSet = new Set(ids);
      const usedNames = new Set(
        this.db.prepare('SELECT id, name FROM agents WHERE owner=?').all(newOwnerId)
          .filter(row => !movingSet.has(row.id))
          .map(row => row.name),
      );
      const moved = [];
      const nowIso = new Date().toISOString();
      for (const id of ids) {
        const row = this.db.prepare('SELECT owner, name, body FROM agents WHERE id=?').get(id);
        if (!row) continue;
        const record = this.#parseAgentBody(row.body);
        if (record.worktreeMerge || record.task?.preemption) {
          throw Object.assign(new Error("Finish the current agent operation before moving it."), { code: "agent-busy" });
        }
        const oldOwnerId = row.owner;
        const oldName = row.name;
        let nextName = oldName;
        if (usedNames.has(nextName)) {
          const base = oldName.replace(/\d+$/u, '') || oldName;
          let seq = 1;
          while (usedNames.has(`${base}${seq}`)) seq += 1;
          nextName = `${base}${seq}`;
        }
        usedNames.add(nextName);
        if (projectTree && oldOwnerId !== newOwnerId) {
          record.adoptedFromOwner ??= oldOwnerId;
          if (id === projectTree.members[0].agentId && projectTree.parent) {
            record.parentAgentId = projectTree.parent.agentId;
            record.parentBaseline = projectTree.parent.agentId;
          }
        }
        if (promoted.has(id)) {
          if (promotion.parentId) record.parentAgentId = promotion.parentId;
          else delete record.parentAgentId;
          record.parentBaseline = promotion.parentId;
        }
        record.ownerId = newOwnerId;
        record.name = nextName;
        record.updatedAt = nowIso;
        this.db.prepare('UPDATE agents SET owner=?, name=?, body=? WHERE id=?')
          .run(newOwnerId, nextName, JSON.stringify(record), id);
        this.db.prepare('UPDATE supplements SET owner=? WHERE agent=?').run(newOwnerId, id);
        this.db.prepare('UPDATE submissions SET owner=? WHERE agent=?').run(newOwnerId, id);
        this.db.prepare('UPDATE report_bodies SET owner=? WHERE agent=?').run(newOwnerId, id);
        this.db.prepare("UPDATE OR IGNORE task_keys SET owner=? WHERE agent=? AND key NOT LIKE 'exit:%'").run(newOwnerId, id);
        this.db.prepare("DELETE FROM task_keys WHERE agent=? AND owner<>? AND key NOT LIKE 'exit:%'").run(id, newOwnerId);
        moved.push({ agentId: id, oldOwnerId, newOwnerId, oldName, name: nextName });
      }
      this.db.exec('COMMIT');
      for (const item of moved) this.touched(item.agentId);
      return { moved };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  transferOwnerTeamAssets(oldOwnerIds, newRootOwnerId, canTransfer) {
    const owners = [...new Set((Array.isArray(oldOwnerIds) ? oldOwnerIds : []).filter(id => typeof id === 'string' && id && id !== newRootOwnerId))];
    if (!owners.length || typeof newRootOwnerId !== 'string' || !newRootOwnerId) return { boardMoved: 0, stubsMoved: 0, transferredOwners: [] };
    this.db.exec('BEGIN IMMEDIATE');
    let boardMoved = 0;
    let stubsMoved = 0;
    const transferredOwners = [];
    try {
      const updateStubs = this.db.prepare(`UPDATE team_agent_stubs SET rootOwner=?, owner=?, name=agentPath
        WHERE rootOwner=? OR owner=?`);
      for (const oldOwner of owners) {
        if (canTransfer && !canTransfer(oldOwner)) continue;
        this.db.prepare('UPDATE team_board_routes SET rootOwner=? WHERE rootOwner=?').run(newRootOwnerId, oldOwner);
        boardMoved += this.db.prepare('UPDATE team_board_messages SET rootOwner=? WHERE rootOwner=?')
          .run(newRootOwnerId, oldOwner).changes;
        stubsMoved += updateStubs.run(newRootOwnerId, newRootOwnerId, oldOwner, oldOwner).changes;
        this.db.prepare("UPDATE OR IGNORE task_keys SET owner=? WHERE owner=? AND key NOT LIKE 'exit:%'").run(newRootOwnerId, oldOwner);
        this.db.prepare('UPDATE report_bodies SET owner=? WHERE owner=?').run(newRootOwnerId, oldOwner);
        transferredOwners.push(oldOwner);
      }
      this.db.exec('COMMIT');
      this.dropProjections();
      return { boardMoved, stubsMoved, transferredOwners };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  /**
   * Safe background sweep of expired receipts/stubs and settled debt-free zombie agents
   * whose retention window has elapsed.
   */
  gcStaleAgents({
    onceRetentionMs = 86400000,
    idleRetentionMs = 43200000,
    nowMs = Date.now(),
  } = {}) {
    this.pruneExpiredTaskKeys();
    const removed = [];
    const eligible = `json_extract(body,'$.state') IN ('idle','completed','failed','cancelled')
      AND json_extract(body,'$.target') IN (${ACTIVE_TARGETS.map(() => '?').join(',')})
      AND coalesce(json_extract(body,'$.cleanupRosterTicket'),'')=''
      AND coalesce(json_extract(body,'$.worktreePath'),'')=''
      AND coalesce(json_extract(body,'$.unmergedWorktree'),0)=0
      AND json_type(body,'$.worktreeMerge') IS NOT 'object'
      AND NOT EXISTS (SELECT 1 FROM agents AS child WHERE json_extract(child.body,'$.parentAgentId')=agents.id)`;
    const oldEnough = (stamp, lifetime) => nowMs - Date.parse(stamp ?? '') >= (lifetime === 'once' ? onceRetentionMs : idleRetentionMs);
    const candidates = this.db.prepare(`SELECT id,coalesce(json_extract(body,'$.task.finishedAt'),
      json_extract(body,'$.updatedAt'),json_extract(body,'$.createdAt')) AS stamp,json_extract(body,'$.lifetime') AS lifetime
      FROM agents WHERE ${eligible} ORDER BY name`).all(...ACTIVE_TARGETS);
    for (const candidate of candidates) {
      if (!oldEnough(candidate.stamp, candidate.lifetime)) continue;
      const record = this.get(candidate.id);
      if (!record) continue;
      const recheck = current => {
        if (!current || current.ownerId !== record.ownerId || current.name !== record.name || current.task?.taskId !== record.task?.taskId
            || current.turnRevision !== record.turnRevision || current.worktreeMerge || current.unmergedWorktree
            || !oldEnough(current.task?.finishedAt ?? current.updatedAt ?? current.createdAt, current.lifetime)
            || !this.db.prepare(`SELECT 1 FROM agents WHERE id=? AND ${eligible}`).get(candidate.id, ...ACTIVE_TARGETS)
            || this.db.prepare('SELECT 1 FROM leases WHERE key IN (?,?) AND expires>?').get(candidate.id, 'worker:' + candidate.id, nowMs)
            || this.db.prepare('SELECT 1 FROM wait_holds WHERE agent=? AND expires>? LIMIT 1').get(candidate.id, nowMs)
            || current.observation?.questions?.some(q => q.state === 'pending')
            || current.task?.reports?.some(r => !['delivered', 'blocked'].includes(r.delivery?.state))) return false;
        const hold = this.autoCleanupHold(candidate.id);
        return hold.pending === 0 && hold.blocked === 0;
      };
      try {
        if (this.remove(record, { deliveredReceipt: true, recheck }) === false) continue;
        removed.push({ agentId: record.agentId, ownerId: record.ownerId, name: record.name, target: record.target ?? 'dsh',
          ...(record.teamFolder ? { teamFolder: record.teamFolder, teamDir: record.teamDir } : {}) });
      } catch { /* busy reader retries on next sweep */ }
    }
    return removed;
  }

  // Maintenance is explicit. Opening a compatible client never changes the on-disk format.
  setColdHistoryMode(enabled, options) {
    return migrateColdHistory(this.db, enabled, options);
  }

  // Only the archive consumer asks for message bodies. Polling uses the node topology.
  childSnapshots(record, { history = false } = {}) {
    return currentSnapshots(this.db, record, history);
  }

  observationWithHistory(record) {
    return currentObservation(this.db, record);
  }

  close() { this.db.close(); }
}
