export const CODEX_REPORT_SURFACE_ENV = 'FUTUREAIDE_CODEX_REPORT_SURFACE';
export const PARENT_CALLBACKS = ['FAC_ask', 'FAC_report'];

export const CODEX_ASK_PARENT_INSTRUCTION = '受管窗口无人值守。先查事实，遇阻调 FAC_ask，禁弹原生提问卡。';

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
export const FINAL_REPORT_REMINDER = '未交最终结果，上级未收到。完工调 FAC_report({ message, final: true })；未完继续；遇阻调 FAC_ask。';
