import { ACTIVE_TARGETS } from './config.mjs';
import { answerOutcome, unsentExpiredAnswer, cancelledUnsentAnswer } from './cleanup-input-receipts.mjs';
import { DatabaseSync } from 'node:sqlite';
import { forgetUnsentStep } from './cleanup-roster-transaction.mjs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { sameCodexDomain } from './codex-domain.mjs';
import { lstat, realpath, readdir, rm } from 'node:fs/promises';
import { rosterTreeFromSnapshot, claimRosterTree, readRosterTicket, listRosterTickets, verifyRosterTicket, releaseRosterTicket, readRosterTree, readRosterArchives, voidRosterRecipient, recordRosterStep, rosterSteps, completeRosterTicket, takeRosterReleasedBytes } from './cleanup-roster-transaction.mjs';

// Preview must not run roster migrations, change WAL settings, or create a database.
function snapshot(filename) {
  const db = new DatabaseSync(filename, { readOnly: true });
  try {
    db.exec('BEGIN');
    const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row => row.name));
    if (!tables.has('agents') || !tables.has('owners')) throw new Error('roster schema lacks agents or owners');
    const read = table => tables.has(table) ? db.prepare(`SELECT * FROM ${table}`).all() : [];
    const result = Object.fromEntries(['agents', 'owners', 'backend_state', 'submissions', 'supplements', 'agent_history'].map(table => [table, read(table)]));
    result.tables = [...tables];
    db.exec('COMMIT');
    return result;
  } finally { db.close(); }
}
const parse = value => value == null ? undefined : JSON.parse(value);
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
// Polling metadata does not represent a new accepted business action. Keep all
// other fields, including task/answer/report identities and delivery outcomes.
function businessValue(value) {
  if (Array.isArray(value)) return value.map(businessValue);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value)
    .filter(([key]) => !['updatedAt', 'nextAttemptAt', 'retryCount'].includes(key))
    .map(([key, entry]) => {
      if (typeof entry === 'string' && ['body', 'delivery', 'selection'].includes(key)) {
        try { return [key, businessValue(JSON.parse(entry))]; } catch { /* retain original */ }
      }
      return [key, businessValue(entry)];
    }));
}

const time = value => { const n = typeof value === 'number' ? (value > 0 && value < 1e12 ? value * 1000 : value) : Date.parse(value ?? ''); return Number.isFinite(n) && n > 0 ? n : null; };
// A durable local queue is not a native acceptance, even when the enclosing
// task has already reached a terminal state.
const unsettledDispatch = (task, d, backend) => !cancelledUnsentAnswer(task,d,backend) && !unsentExpiredAnswer(d) && (['sending','unknown','retrying','queued'].includes(d.state)
  || ['local-pending','after-current','answer-pending','unknown'].includes(d.delivery)
  || (d.attempted && !d.accepted && !d.rejected));
const unsettledAnswer = (task, answer, backend) => answerOutcome(task, answer, backend) === 'unknown';
function laterAnswerSettled(tree, row, data, states) {
  const record = tree.find(item => item.agentId === row.agent);
  if (!record) return false;
  const history = data.agent_history.filter(item => item.agent === row.agent).map(item => {
    try { return parse(item.body); } catch { return undefined; }
  });
  const rounds = [record.task, ...(Array.isArray(record.history) ? record.history : []), ...history]
    .filter(task => task?.taskId === row.task);
  if (!rounds.length) return false;
  // A conflicting copy of a round is never enough evidence to discard text.
  return rounds.every(task => {
    const answers = (task.answers ?? []).filter(item => item.answerId === row.requestId && item.message === row.message);
    return answers.length === 1 && ['accepted','blocked'].includes(answerOutcome(task, answers[0], states.get(row.agent)));
  });
}
function assess(tree, data, ownerDeleted, now, config, natives, states) {
  const ids = new Set(tree.map(row => row.agentId));
  let uncertainClock = false;
  const events = [];
  for (const native of natives) {
    const member=tree.find(record => record.agentId === native.agentId);
    const observed=time(native.lastActivityAt);
    const hasHistory=native.historyPresent === true || (Array.isArray(native.history) && native.history.length > 0)
      || Object.keys(states.get(native.agentId)?.requests ?? {}).length > 0
      || (member?.target === 'codex-desktop' && native.historyPresent !== false);
    if (observed !== null) events.push(observed); else if (hasHistory) uncertainClock=true;
    if (!ownerDeleted && (native.questions ?? []).some(question => question.state === 'pending')) return {safe:false,reason:'native-question-pending'};
    if ((native.reports ?? []).some(report => {
      const mirrored=(member?.task?.reports ?? []).find(item => item.id === report.id);
      const state=report.delivery?.state ?? mirrored?.delivery?.state;
      return ['sending','unknown'].includes(state) || (!ownerDeleted && !['delivered','blocked'].includes(state));
    })) return {safe:false,reason:'native-report-pending'};
  }
  const collectDates = value => {
    if (!value || typeof value !== 'object') return;
    for (const [key, child] of Object.entries(value)) {
      if (['createdAt','startedAt','finishedAt','endedAt','acceptedAt','deliveredAt','blockedAt','answeredAt'].includes(key)) {
        const n=time(child); if (n!==null) events.push(n);
      } else if (child && typeof child === 'object') collectDates(child);
    }
  };
  const submissions = data.submissions.filter(row => ids.has(row.agent));
  const supplements = data.supplements.filter(row => ids.has(row.agent));
  if (supplements.some(row => ['sending','unknown'].includes(row.status))) return { safe:false, reason:'input-outcome-unknown' };
  if (supplements.some(row => {
    let receipt; try { receipt=parse(row.receipt); } catch { return true; }
    if (row.status === 'accepted' && receipt?.delivery === 'answer-pending' && laterAnswerSettled(tree,row,data,states)) return false;
    return row.status !== 'blocked' && (receipt?.delivery === 'unknown'
      || (!ownerDeleted && ['local-pending','after-current','answer-pending'].includes(receipt?.delivery)));
  })) return {safe:false,reason:'input-outcome-unknown'};
  if (!ownerDeleted && supplements.some(row => row.status === 'queued')) return { safe:false, reason:'pending-supplement' };
  if (supplements.length) uncertainClock = true; // the legacy queue has no completion time
  for (const row of submissions) {
    const delivery = parse(row.delivery) ?? {};
    if (['sending','unknown'].includes(delivery.state)) return {safe:false,reason:'delivery-outcome-unknown'};
    if (!ownerDeleted && ((row.state === 'pending' && delivery.state !== 'blocked') || !['delivered','blocked'].includes(delivery.state))) return {safe:false,reason:'pending-submission'};
    if (['delivered','blocked'].includes(delivery.state) && time(delivery.deliveredAt ?? delivery.blockedAt) === null) uncertainClock = true;
    const resolved=time(delivery.deliveredAt ?? delivery.blockedAt); if (resolved !== null) events.push(resolved);
  }
  for (const record of tree) {
    const task = record.task;
    if (record.worktreePath || record.unmergedWorktree || record.worktreeMerge) return {safe:false,reason:"worktree-retained"};
    const archivedSupplement=record.state==='supplement_blocked' && record.lifetime==='once' && task?.state==='completed';
    if (!['idle','failed','cancelled','completed'].includes(record.state) && !archivedSupplement && !(ownerDeleted && task?.finishedAt)) return {safe:false,reason:'roster-state-not-settled'};
    if (record.closed || record.cleanupRosterTicket) return {safe:false,reason:'roster-already-closed'};
    if ((task?.cancelRequested || record.state === 'cancelled' || task?.state === 'cancelled') && !(task?.cancelVerified && task?.cancelTreeSettled)) return {safe:false,reason:'cancellation-not-verified'};
    if ((task?.dispatches ?? []).some(d => unsettledDispatch(task,d,states.get(record.agentId)))) return {safe:false,reason:'dispatch-outcome-unknown'};
    if ((task?.answers ?? []).some(answer => unsettledAnswer(task,answer,states.get(record.agentId)))) return {safe:false,reason:'answer-in-flight'};
    if (!ownerDeleted && (record.observation?.questions ?? []).some(q => q.state === 'pending')) return {safe:false,reason:'question-pending'};
    if (!ownerDeleted && Object.values(task?.questionNotices ?? {}).some(notice => !['delivered','blocked'].includes(notice?.state))) return {safe:false,reason:'question-notice-pending'};
    for (const notice of Object.values(task?.questionNotices ?? {})) {
      const resolved=time(notice?.deliveredAt ?? notice?.blockedAt);
      if (resolved === null) uncertainClock = true; else events.push(resolved);
    }
    for (const report of task?.reports ?? []) {
      const state = report.delivery?.state;
      if (['sending','unknown'].includes(state)) return {safe:false,reason:'report-outcome-unknown'};
      if (!ownerDeleted && !['delivered','blocked'].includes(state)) return {safe:false,reason:'report-pending'};
      if (['delivered','blocked'].includes(state) && time(report.delivery?.deliveredAt ?? report.delivery?.blockedAt) === null) uncertainClock = true;
      for (const value of [report.createdAt,report.delivery?.deliveredAt,report.delivery?.blockedAt,report.delivery?.finishedAt]) { const n=time(value); if (n!==null) events.push(n); }
    }
    if (task && time(task.finishedAt) === null) uncertainClock = true;
    for (const value of [task?.startedAt,task?.finishedAt,record.lastActivityAt]) { const n=time(value); if (n!==null) events.push(n); }
    collectDates(task);
    collectDates(record.observation);
  }
  for (const row of [...submissions,...supplements]) { const n=time(row.created); if (n!==null) events.push(n); }
  const pastTasks=[];
  const historyRows=[...data.agent_history.filter(entry => ids.has(entry.agent)),
    ...tree.flatMap(record => (Array.isArray(record.history) ? record.history : []).map(task => ({agent:record.agentId,body:JSON.stringify(task)})))];
  for (const row of historyRows) {
    let past;
    try { past=JSON.parse(row.body); } catch { return {safe:false,reason:'history-unreadable'}; }
    pastTasks.push({agent:row.agent,task:past});
    for (const report of past.reports ?? []) {
      const state=report.delivery?.state;
      if (['sending','unknown'].includes(state)) return {safe:false,reason:'historical-report-outcome-unknown'};
      if (!ownerDeleted && !['delivered','blocked'].includes(state)) return {safe:false,reason:'historical-report-pending'};
      if (['delivered','blocked'].includes(state) && time(report.delivery?.deliveredAt ?? report.delivery?.blockedAt) === null) uncertainClock = true;
    }
    if ((past.dispatches ?? []).some(d => unsettledDispatch(past,d,states.get(row.agent)))) return {safe:false,reason:'historical-dispatch-outcome-unknown'};
    if ((past.answers ?? []).some(answer => unsettledAnswer(past,answer,states.get(row.agent)))) return {safe:false,reason:'historical-answer-in-flight'};
    if (!ownerDeleted && Object.values(past.questionNotices ?? {}).some(notice => !['delivered','blocked'].includes(notice?.state))) return {safe:false,reason:'historical-question-pending'};
    collectDates(past);
  }
  if (!ownerDeleted) for (const ask of submissions.filter(row => row.kind === 'ask')) {
    const record=tree.find(entry => entry.agentId === ask.agent);
    const rounds=[record?.task,...pastTasks.filter(entry => entry.agent === ask.agent).map(entry => entry.task)].filter(Boolean);
    const matching=rounds.find(round => round.taskId === ask.task);
    if (!matching || !(matching.answers ?? []).some(answer => (answer.questionIds ?? []).includes(`submission:${ask.id}`) && answer.dispatched))
      return {safe:false,reason:'question-unanswered'};
  }
  const root = tree[0], task = root.task;
  if (root.lifetime === 'once') {
    if (!task) return {safe:false,reason:'once-without-task'};
    const failed = ['failed','cancelled'].includes(root.state) || ['failed','cancelled'].includes(task.state);
    const blocked = (task.reports ?? []).some(r => r.final && r.delivery?.state === 'blocked')
      || submissions.some(row => row.agent === root.agentId && row.task === task.taskId && row.final === 1 && (parse(row.delivery) ?? {}).state === 'blocked');
    const finalStates=[
      ...(task.reports??[]).filter(r=>r.final===true).map(r=>r.delivery?.state),
      ...submissions.filter(r=>r.agent===root.agentId && r.task===task.taskId && r.final===1).map(r=>parse(r.delivery)?.state),
    ];
    const finalDelivered=finalStates.length>0 && finalStates.every(s=>s==='delivered');
    if(task.state==='completed' && finalDelivered && (task.autoCleanupHeld===true || root.state==='supplement_blocked'
      || (task.reports??[]).some(r=>r.delivery?.state==='blocked')
      || (task.answers??[]).some(answer=>answerOutcome(task,answer)==='blocked')))return {safe:true,reason:'delivered-once-with-sealed-body',since:null,immediate:true};
    if (!failed && !blocked) return {safe:false,reason:'once-terminal-not-proven'};
    const finished=time(task.finishedAt);
    const blockedTimes=(task.reports ?? []).filter(r => r.final && r.delivery?.state === 'blocked').map(r => time(r.delivery.blockedAt ?? r.delivery.finishedAt));
    if (finished === null || uncertainClock || blockedTimes.some(value => value === null)) return {safe:true,reason:'terminal-time-unproven',since:null,observationMs:config.onceTerminalRetentionMs ?? 86400000};
    const since=Math.max(finished,...blockedTimes,...events);
    return {safe:true,reason:'once-terminal',since,observationMs:config.onceTerminalRetentionMs ?? 86400000};
  }
  if (root.lifetime !== 'persistent') return {safe:false,reason:'lifetime-unknown'};
  if (ownerDeleted) return {safe:true,reason:'recipient-deleted',since:null,immediate:true};
  return {safe:true,reason:'persistent-idle',since:!uncertainClock && events.length ? Math.max(...events) : null,observationMs:config.agentIdleRetentionMs ?? 43200000};
}

async function privateIdentity(config, record) {
  const valid = value => typeof value === 'string' && /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,119}$/.test(value) && value !== '.' && value !== '..';
  if (!valid(record.ownerId) || !valid(record.agentId)) throw new Error('private-identity-invalid');
  const scoped = path.resolve(config.stateDirectory,'scoped'), owner=path.join(scoped,record.ownerId), target=path.join(owner,record.agentId);
  try {
    for (const p of [scoped,owner,target]) {
      const stat=await lstat(p);
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('private-path-not-plain-directory');
    }
    const actualRoot=await realpath(scoped), actual=await realpath(target), relative=path.relative(actualRoot,actual);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('private-path-outside-root');
    const stat=await lstat(target);
    return {exists:true,dev:stat.dev,ino:stat.ino,ctimeMs:stat.ctimeMs};
  } catch (error) { if(error.code!=='ENOENT') throw error; return {exists:false}; }
}
async function privateSnapshot(config,record) {
  const identity=await privateIdentity(config,record);
  if (!identity.exists) return {identity,known:true,bytes:0,fingerprint:hash([])};
  const target=path.resolve(config.stateDirectory,'scoped',record.ownerId,record.agentId), entries=[];
  let bytes=0,known=true,latestMutationMs=0;
  async function visit(dir) {
    for (const name of (await readdir(dir)).sort()) {
      const file=path.join(dir,name), st=await lstat(file);
      latestMutationMs=Math.max(latestMutationMs,st.mtimeMs,st.ctimeMs);
      entries.push([path.relative(target,file),st.dev,st.ino,st.size,st.mtimeMs,st.ctimeMs,st.nlink,st.mode]);
      if (st.isSymbolicLink()) known=false;
      else if (st.isDirectory()) await visit(file);
      else if (st.isFile()) {if (st.nlink!==1) known=false; bytes+=st.size;}
      else known=false;
      if (!Number.isSafeInteger(bytes)) known=false;
    }
  }
  await visit(target);
  const after=await privateIdentity(config,record);
  if (!after.exists || after.dev!==identity.dev || after.ino!==identity.ino || after.ctimeMs!==identity.ctimeMs) throw new Error('private-identity-changed');
  return {identity,known,bytes:known?bytes:null,fingerprint:hash(entries),latestMutationMs};
}
async function removePrivate(config, record, expected, planned) {
  const current=await privateIdentity(config,record);
  if (!current.exists) return {releasedBytes:expected?.exists ? null : 0,...(expected?.exists ? {bytesReason:'private-removal-outcome-unconfirmed'} : {})};
  if (!expected?.exists || current.dev !== expected.dev || current.ino !== expected.ino || current.ctimeMs !== expected.ctimeMs) throw new Error('private-identity-changed');
  const measured=await privateSnapshot(config,record);
  if (!planned || measured.fingerprint!==planned.fingerprint || measured.bytes!==planned.bytes || measured.known!==planned.known) throw new Error('private-content-changed');
  const target=path.resolve(config.stateDirectory,'scoped',record.ownerId,record.agentId);
  await rm(target,{recursive:true});
  try { await lstat(target); throw new Error('private-path-still-present'); } catch (error) { if(error.code!=='ENOENT') throw error; }
  return {releasedBytes:measured.known ? measured.bytes : null,...(!measured.known ? {bytesReason:'private-size-unavailable'} : {})};
}

/** Read-only roster discovery. Destructive operations are disabled until a durable tree claim exists. */
export function createRosterCleanup(config, { desktop } = {}) {
  const filename = config.rosterFile ?? path.join(config.stateDirectory, 'roster.sqlite');
  const root = path.resolve(config.stateDirectory);
  const now = () => typeof config.cleanupNow === 'function' ? config.cleanupNow() : Date.now();
  async function inventory({agentId}={}) {
    let data;
    try { data = snapshot(filename); }
    catch (error) { return { items: [], complete: false, reason: `roster-read-failed: ${error.message}` }; }
    try {
      const records = data.agents.map(row => ({ ...parse(row.body), agentId: row.id, ownerId: row.owner, name: row.name }));
      const owners = new Map(data.owners.map(row => [row.id, parse(row.body)]));
      const states = new Map(data.backend_state.map(row => [row.agent, parse(row.body)]));
      const ids = new Set(records.map(record => record.agentId));
      const roots = records.filter(record => !record.parentAgentId || !ids.has(record.parentAgentId));
      const items = [];
      for (const record of roots) {
        if(agentId && record.agentId!==agentId)continue;
        const tree = [record];
        for (let i = 0; i < tree.length; i++) {
          for (const child of records.filter(candidate => candidate.parentAgentId === tree[i].agentId)) {
            if (!tree.includes(child)) tree.push(child);
          }
        }
        const treeIds = tree.map(entry => entry.agentId).sort();
        const related = table => data[table].filter(row => treeIds.includes(row.agent));
        const rosterVersion = hash(businessValue({ tree, backend: treeIds.map(id => states.get(id)), submissions: related('submissions'), supplements: related('supplements'), history: related('agent_history') }));
        const target = record.target ?? 'dsh';
        const natives = [];
        for (const member of tree) {
          let native;
          try {
            if (!ACTIVE_TARGETS.includes(member.target)) native = {running:null, reason:'target-retired'};
            else if (desktop?.inspect) native = await desktop.inspect(member, states.get(member.agentId));
            else native = { running:null, reason:'backend-inspection-unavailable' };
          } catch (error) { native = { running:null, reason:`backend-inspection-failed: ${error.message}` }; }
          natives.push({ agentId:member.agentId, ...native });
        }
        const running = natives.some(n => n.running === true) ? true : natives.every(n => n.running === false && n.activityVersion && Array.isArray(n.treeIds)) ? false : null;
        const owner = owners.get(record.ownerId);
        let ownerStatus = { state: 'unknown', reason: 'owner-status-unavailable' };
        if (desktop?.ownerStatus && owner && tree.every(member => ACTIVE_TARGETS.includes(member.target))) {
          try { ownerStatus = await desktop.ownerStatus(owner); } catch { /* unknown is conservative */ }
        }
        const ownerDeleted = ownerStatus?.state === 'deleted' && owner?.source === 'codex-desktop'
          && typeof owner.threadId === 'string' && ownerStatus.threadId === owner.threadId
          && sameCodexDomain(owner.codexDomain,ownerStatus.domain)
          && ownerStatus.source === 'confirmed-native-delete-and-current-lists' && typeof ownerStatus.receiptId === 'string' && !!ownerStatus.receiptId
          && tree.every(member => member.ownerId === record.ownerId);
        const observedAt=now();
        const rule = assess(tree,data,ownerDeleted,observedAt,config,natives,states);
        const schemaReady=['agents','owners','backend_state','submissions','supplements','agent_history','leases'].every(table => data.tables.includes(table));
        const firstEligible = running === false && rule.safe === true && schemaReady;
        const eligible = firstEligible && (rule.immediate || (rule.since !== null && observedAt >= rule.since + rule.observationMs));
        items.push({ id: record.agentId, kind: 'managed-agent', root, agentId: record.agentId,
          name: record.name, ownerId: record.ownerId, target, lifetime: record.lifetime,
          bytes: null, activityVersion: hash({ rosterVersion, natives: natives.map(n => [n.agentId,n.activityVersion,n.treeIds,n.history ? hash(n.history) : null]) }),
          treeIds:[...new Set([...treeIds,...natives.flatMap(n => Array.isArray(n.treeIds) ? n.treeIds : [])])].sort(), running,
          lastActivityAt: rule.since === null || rule.since === undefined ? null : new Date(rule.since).toISOString(), eligible, firstEligible,
          ...(firstEligible && !rule.immediate && rule.since === null ? { observationMs:rule.observationMs } : {}),
          reason: !schemaReady ? 'roster-schema-incomplete' : running === false ? rule.reason : (natives.find(n => n.running !== false)?.reason ?? 'activity-unverified'),
          rosterFingerprint: rosterTreeFromSnapshot(data, record.agentId).fingerprint,
          natives, ownerStatus, ownerDeleted, record, records:tree, backendStates:Object.fromEntries(tree.map(member => [member.agentId,states.get(member.agentId)])) });
      }
      // A parent cycle cannot be represented as a rooted tree; report an incomplete scan.
      const represented = new Set(items.flatMap(item => item.records.map(record => record.agentId)));
      const complete = agentId ? roots.some(r=>r.agentId===agentId) : represented.size === records.length;
      return { items, complete, ...(complete ? {} : { reason: 'roster-tree-cycle-or-unreachable-record' }) };
    } catch (error) { return { items: [], complete: false, reason: `roster-schema-or-data-invalid: ${error.message}` }; }
  }
  async function inspect(item) {
    const current = await inventory({agentId:item.id});
    if (!current.complete) return { ...item, running:null, eligible:false, firstEligible:false, reason:current.reason };
    return current.items.find(entry => entry.id === item.id) ?? { ...item, running:null, eligible:false, firstEligible:false, reason:'roster-item-not-found' };
  }
  async function resume(id, context = {}) {
    const withBytes=result=>{try{return {...result,...takeRosterReleasedBytes(filename,id)};}catch(error){return {...result,bytes:null,bytesUnknown:true,bytesReason:`release-accounting-unavailable:${error.message}`};}};
    if (!['first','rules'].includes(context.mode) || typeof context.revalidate !== 'function') return {removed:false,reason:'cleanup-authorization-missing',ticketId:id,bytes:0};
    const existing=readRosterTicket(filename,id);
    if (existing?.status === 'completed') return withBytes({removed:true,ticketId:id});
    if (!existing || existing.status !== 'claimed') return {removed:false,reason:'ticket-not-claimed',ticketId:id,bytes:0};
    try {
      let steps=rosterSteps(filename,id);
      const plans=steps.filter(step => step.step === 'plan').map(step => ({agentId:step.agent,...step.payload}))
        .sort((a,b)=>b.index-a.index);
      if (plans.length !== JSON.parse(existing.tree_ids).length || plans.some(plan => plan.mode !== context.mode)) throw new Error('ticket-plan-incomplete-or-mode-changed');
      if (plans.some(plan => !ACTIVE_TARGETS.includes(plan.record.target))) {
        return {removed:false,reason:'target-retired',ticketId:id,bytes:0};
      }
      for (const plan of plans) {
        if (!await context.revalidate() || !verifyRosterTicket(filename,id).valid) throw new Error('cleanup-authorization-or-tree-changed');
        steps=rosterSteps(filename,id);
        const done = step => steps.some(row => row.agent === plan.agentId && row.step === step);
        if (!done('native-complete')) {
          // A lost Desktop delete reply is reconciled by native evidence before
          // retiring its roster record. Never repeat the native delete.
          if (done('native-started') && plan.record.target==='codex-desktop') {
            const acknowledged=await desktop.confirmDeleted?.(plan.record,plan.backendState,plan.native);
            if(acknowledged?.removed) {recordRosterStep(filename,id,plan.agentId,'native-complete',{...acknowledged,releasedBytes:null});return resume(id,context);}
            throw new Error('native-outcome-unconfirmed');
          }
          if (!await context.revalidate()) throw new Error('cleanup-authorization-changed');
          if (!done('native-started')) recordRosterStep(filename,id,plan.agentId,'native-started',{target:plan.record.target});
          const result=await desktop.remove(plan.record,plan.backendState,plan.native,context);
          if(result?.notSent===true) {
            forgetUnsentStep(filename,id,plan.agentId);
            try {
              releaseRosterTicket(filename,id);
              return withBytes({removed:false,retryFromInventory:true,reason:result.reason??'native-operation-not-sent'});
            }catch(error){if(error.message!=='ticket-already-started')throw error;}
          }
          if (result?.removed !== true) throw new Error(result?.reason ?? 'native-removal-unconfirmed');
          const releasedBytes=result.alreadyRemoved ? null : Number.isSafeInteger(result.bytes) && result.bytes>=0
            ? result.bytes : result.nativeSessionRetained===true ? 0 : null;
          recordRosterStep(filename,id,plan.agentId,'native-complete',{...result,releasedBytes});
        }
        if (!await context.revalidate() || !verifyRosterTicket(filename,id).valid) throw new Error('cleanup-authorization-or-tree-changed');
        if (!done('private-complete')) {
          const previous=steps.find(row => row.agent===plan.agentId && row.step==='private-started')?.payload;
          // A ticket written by the previous version has no snapshot. Measure only
          // the still-identical directory; an already missing directory stays unknown.
          let measured=plan.privateSnapshot ?? previous?.snapshot;
          if (!measured) {
            measured=await privateSnapshot(config,plan.record);
            const claimTime=Date.parse(existing.created);
            if (measured.identity.exists && (!Number.isFinite(claimTime) || measured.latestMutationMs>claimTime)) throw new Error('private-legacy-content-changed');
          }
          if (previous?.fingerprint && measured.fingerprint!==previous.fingerprint) throw new Error('private-content-changed');
          if (!done('private-started')) recordRosterStep(filename,id,plan.agentId,'private-started',{fingerprint:measured.fingerprint,snapshot:measured});
          const released=await removePrivate(config,plan.record,plan.privateIdentity,measured);
          recordRosterStep(filename,id,plan.agentId,'private-complete',{removed:true,...released});
        }
      }
      if (!await context.revalidate() || !verifyRosterTicket(filename,id).valid) throw new Error('cleanup-authorization-or-tree-changed');
      completeRosterTicket(filename,id);
      return withBytes({removed:true,ticketId:id,nativeSessionRetained:plans.every(plan => plan.record.target !== 'codex-desktop')});
    } catch (error) { return withBytes({removed:false,reason:error.message,ticketId:id,steps:rosterSteps(filename,id)}); }
  }
  async function remove(item, context = {}) {
    if (!['first','rules'].includes(context.mode) || typeof context.revalidate !== 'function') return {removed:false,reason:'cleanup-authorization-missing'};
    if (!await context.revalidate()) return {removed:false,reason:'cleanup-authorization-changed'};
    const current = await inspect(item);
    if (current.running !== false || current.activityVersion !== item.activityVersion || JSON.stringify(current.treeIds) !== JSON.stringify(item.treeIds)) return {removed:false,reason:'changed-or-uncertain'};
    const observed = Number(context.observedSince);
    const aged = current.observationMs > 0 && Number.isFinite(observed) && observed > 0 && now() >= observed + current.observationMs;
    if (context.mode === 'first' ? !current.firstEligible : !(current.eligible || (current.firstEligible && aged))) return {removed:false,reason:'not-eligible'};
    if (context.mode !== 'first' && config.codexAutoCleanup === false && current.records.some(record => record.target === 'codex-desktop')) return {removed:false,reason:'codex-auto-cleanup-disabled'};
    if (!await context.revalidate()) return {removed:false,reason:'cleanup-authorization-changed'};
    let claimed;
    try { claimed = claimRosterTree(filename,{rootId:current.agentId,fingerprint:current.rosterFingerprint,...(context.operationToken ? {ticketId:context.operationToken} : {})}); }
    catch (error) { return {removed:false,reason:error.message}; }
    const id = claimed.id;
    try {
      if (!await context.revalidate()) { releaseRosterTicket(filename,id); return {removed:false,reason:'cleanup-authorization-changed',ticketId:id}; }
      const byId = new Map(current.natives.map(native => [native.agentId,native]));
      for (const [index,record] of current.records.entries()) {
        if (!await context.revalidate() || !verifyRosterTicket(filename,id).valid) throw new Error('cleanup-authorization-or-tree-changed');
        const privateState=await privateSnapshot(config,record);
        recordRosterStep(filename,id,record.agentId,'plan',{index,mode:context.mode,record,backendState:current.backendStates[record.agentId],native:byId.get(record.agentId),
          privateIdentity:privateState.identity,privateSnapshot:privateState});
      }
      if (current.ownerDeleted) {
        const status=current.ownerStatus;
        const ownerProof=status.domain && status.source && status.threadId && status.receiptId
          ? {state:'deleted',domain:typeof status.domain==='string'?status.domain:JSON.stringify(status.domain),source:status.source,
            threadId:status.threadId,receiptId:status.receiptId,removedAt:status.removedAt} : undefined;
        voidRosterRecipient(filename,id,current.ownerId,{ownerProof});
      }
      return await resume(id,context);
    } catch (error) {
      try { releaseRosterTicket(filename,id); } catch { /* retain ticket for inspection */ }
      return {removed:false,reason:error.message,ticketId:id,steps:rosterSteps(filename,id)};
    }
  }
  async function archives(query = {}) { return readRosterArchives(filename, query); }
  // These are transaction primitives, not permission to delete at a native host.
  const claim = (item, options = {}) => claimRosterTree(filename, { ...options, rootId: item.agentId, fingerprint: item.rosterFingerprint });
  const ticket = id => readRosterTicket(filename, id);
  const tickets = status => listRosterTickets(filename, status);
  const verifyTicket = id => verifyRosterTicket(filename, id);
  const releasedBytes = id => takeRosterReleasedBytes(filename,id);
  const release = id => releaseRosterTicket(filename, id);
  async function restore(id) {
    const receipt=readRosterTicket(filename,id);
    if(receipt?.status!=='claimed')return {restored:false,reason:'ticket-not-claimed'};
    const steps=rosterSteps(filename,id);
    if(steps.some(s=>['native-complete','private-complete'].includes(s.step)))return {restored:false,reason:'ticket-has-committed-lifecycle-changes'};
    const tree=readRosterTree(filename,receipt.root_id);
    if (tree.records.agents.some(row=>!ACTIVE_TARGETS.includes(JSON.parse(row.body).target))) return {restored:false,reason:'target-retired'};
    if (steps.some(step=>step.step==='native-started')) return {restored:false,reason:'native-outcome-unconfirmed'};
    releaseRosterTicket(filename,id,undefined,{restored:true});
    return {restored:true,ticket:id};
  }
  return { inventory, inspect, remove, resume, restore, archives, claim, ticket, tickets, verifyTicket, releasedBytes, release };
}
