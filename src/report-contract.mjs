export const CODEX_REPORT_SURFACE_ENV = 'FUTUREAIDE_CODEX_REPORT_SURFACE';
export const PARENT_CALLBACKS = ['ask_parent', 'report_parent', 'feedback'];

export const CODEX_ASK_PARENT_INSTRUCTION = 'No one monitors this managed Codex window. '
  + 'Check available sources for facts. Use ask_parent when you need a parent decision. '
  + 'Do not open a native request_user_input question card.';

/** Match the question the parent has already been asked to answer by name. */
export function presentedNativeQuestion(record) {
  const task = record?.task;
  if (record?.target !== 'codex-desktop' || !task || record.observation?.taskId !== task.taskId) return undefined;
  return record.observation.questions?.find(question => {
    if (question.state !== 'pending' || typeof question.id !== 'string' || !question.id.startsWith('native-')) return false;
    const notice = task.questionNotices?.[question.id];
    return notice && notice.state !== 'blocked'
      && !task.answers?.some(answer => answer.questionIds?.includes(question.id));
  });
}

/**
 * Sent once when a managed agent's turn ends without a final report: the caller
 * never sees ordinary reply text, so the agent has to be told that the turn changed
 * nothing for it.
 */
export const FINAL_REPORT_REMINDER = 'Your turn ended without a final report, so the controlling agent has not received your result. '
  + 'If the task is done, submit it now with report_parent and final: true. If work remains, continue it. '
  + 'If you need a decision, use ask_parent.';
