export const CODEX_REPORT_SURFACE_ENV = 'FUTUREAIDE_CODEX_REPORT_SURFACE';
export const PARENT_CALLBACKS = ['ask_parent', 'report_parent', 'feedback'];

export const CODEX_ASK_PARENT_INSTRUCTION = '此受管 Codex 窗口无人值守。先从可用来源核实事实。需要上级决定时调用 ask_parent。不要打开原生 request_user_input 提问卡。';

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
export const FINAL_REPORT_REMINDER = '本轮结束时未提交最终结果，上级尚未收到结果。若任务已完成，现在调用 report_parent(message, final=true) 提交。若还有工作，继续执行。需要上级决定时调用 ask_parent。';
