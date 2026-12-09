import path from 'node:path';

/** Preserve the native parser's framing rules, including trial reads of a live tail. */
export function watchTurnLines(applyLine, state, accepts, onEvent) {
  return Object.assign((candidate, line) => {
    let event;
    try { event = JSON.parse(line); } catch { /* let the native parser keep its diagnostics */ }
    if (event && !accepts(event)) return { kind: 'other' };
    const result = applyLine(candidate, line);
    if (event && candidate === state && result.kind !== 'raw') onEvent(event, result.kind);
    return result;
  }, applyLine);
}

function jsonObject(value) {
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch { return undefined; }
}

/** Read the existing callback inbox only for the dispatch bound to this worker. */
export async function openTurnFinalReceipt(turn, target, { activeManagedRequestId, isCancelledRound, onReadError }) {
  const caller = { ...turn.reportConfig?.callerEnv, ...turn.callerEnv, ...turn.reportConfig?.env };
  const { FUTUREAIDE_ROSTER_PATH: roster, FUTUREAIDE_CALLER_OWNER_ID: ownerId,
    FUTUREAIDE_PARENT_AGENT_ID: agentId, FUTUREAIDE_PARENT_TASK_ID: taskId,
    FUTUREAIDE_PARENT_REQUEST_ID: requestId, FUTUREAIDE_SESSION_ID: sessionId } = caller;
  if (caller.FUTUREAIDE_MANAGED_CLI !== '1' || !path.isAbsolute(roster ?? '')
      || ![ownerId, agentId, taskId, requestId, sessionId].every(value => typeof value === 'string' && value)
      || requestId !== turn.requestId || sessionId !== (turn.callbackSessionId ?? turn.sessionId)
      || (turn.agentId != null && turn.agentId !== agentId) || (turn.taskId != null && turn.taskId !== taskId)) return;

  const { DatabaseSync } = await import('node:sqlite');
  const finalCalls = new Set();
  let nativeConfirmed = false;
  let db;
  let query;
  let warned = false;
  let binding;
  let fenced = false;
  let allowLegacy = false;
  const snapshot = () => {
    try {
      db ??= new DatabaseSync(roster, { readOnly: true });
      // SQLite resolves callbackRequest inside the subquery to submissions when
      // present, or to the outer NULL for a roster predating that column.
      query ??= db.prepare(`SELECT a.body, (
        SELECT CASE
          WHEN COUNT(*)=0 THEN 'absent'
          WHEN MAX(callbackRequest=?)=1 THEN 'current'
          WHEN COUNT(callbackRequest)=0 THEN 'legacy'
          ELSE 'other'
        END FROM submissions AS s
        WHERE s.agent=a.id AND s.owner=a.owner AND s.task=? AND s.kind='report' AND s.final=1
      ) AS finalBinding FROM agents AS a CROSS JOIN (SELECT NULL AS callbackRequest) AS legacy
        WHERE a.id=? AND a.owner=?`);
      const row = query.get(requestId, taskId, agentId, ownerId);
      if (!row) return null;
      const record = JSON.parse(row.body);
      if (record.closed || record.target !== target || record.sessionId !== sessionId
          || record.task?.taskId !== taskId || activeManagedRequestId(record.task) !== requestId
          || isCancelledRound(record)) return null;
      return { task: record.task, finalBinding: row.finalBinding };
    } catch {
      if (!warned) onReadError?.();
      warned = true;
      return undefined;
    }
  };
  return {
    beforeLaunch() {
      binding = snapshot();
      fenced = binding === null;
      // A final without a dispatch key needs an empty snapshot taken before spawn.
      allowLegacy = binding?.finalBinding === 'absent' && !binding.task.reports?.some(report => report.final);
    },
    startTool(id, input) {
      if (typeof id === 'string' && id.trim() && jsonObject(input)?.final === true) finalCalls.add(id);
    },
    finishTool(id, content) {
      if (!finalCalls.delete(id)) return;
      const text = Array.isArray(content)
        ? content.find(part => part?.type === 'text')?.text : content;
      const receipt = jsonObject(text);
      nativeConfirmed ||= receipt?.accepted === true && receipt.kind === 'report' && receipt.taskId === taskId
        && typeof receipt.submissionId === 'string' && Boolean(receipt.submissionId);
    },
    found() {
      if (fenced) return false;
      const current = snapshot();
      if (current === undefined) return nativeConfirmed;
      if (!current || (binding && (current.task.preemptionEpoch !== binding.task.preemptionEpoch
          || current.task.compactSwitchGrantedRun !== binding.task.compactSwitchGrantedRun))) {
        fenced = true;
        return false;
      }
      binding ??= current;
      return nativeConfirmed || current.finalBinding === 'current' || (allowLegacy && current.finalBinding === 'legacy');
    },
    [Symbol.dispose]() { db?.close(); },
  };
}
