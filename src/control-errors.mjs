/**
 * One status mapping for every terminal turn, shared by wait_agent and the saved completion
 * reports so a finished turn reads the same whether it came from native history or a report.
 * @param {object} [completionReason] Native `turn/end` reason.
 * @returns {'completed'|'cancelled'|'failed'} Durable dispatch state.
 */
export function endedState(completionReason) {
  const kind = completionReason?.kind;
  if (kind === 'cancelled' || (kind === 'aborted' && completionReason?.reason?.kind === 'user')) return 'cancelled';
  return !kind || kind === 'completed' ? 'completed' : 'failed';
}

/** Keep model failures useful without exporting provider payloads or credentials. */
export function modelTurnError(completionReason) {
  if (completionReason?.kind !== 'error') return undefined;
  const native = completionReason.error ?? {};
  const text = typeof native.message === 'string' ? native.message.slice(0, 1200) : '';
  const prefix = text.match(/^\s*(?:HTTP\s+)?([45]\d\d)\s*:\s*/i);
  const httpStatus = prefix ? Number(prefix[1])
    : Number.isInteger(native.httpStatus) && native.httpStatus >= 400 && native.httpStatus <= 599 ? native.httpStatus : undefined;
  let body;
  try { body = JSON.parse(prefix ? text.slice(prefix[0].length) : text); }
  catch { /* A plain native error still has its category. */ }
  const stableCode = value => typeof value === 'string' && value.length <= 80
    && /^[a-z][a-z0-9_.-]*(?:\/[a-z][a-z0-9_.-]*)*$/i.test(value)
    && !/^(?:sk[-_]|bearer[-_])/i.test(value) ? value : undefined;
  const code = stableCode(body?.code ?? body?.error?.code)
    ?? stableCode(native.code) ?? 'model-turn-failed';
  const descriptions = {
    no_healthy_account: 'The model gateway has no healthy account available.',
    insufficient_quota: 'The model provider reports insufficient quota.',
    rate_limit_exceeded: 'The model provider is rate limiting requests.',
    invalid_api_key: 'The model provider rejected its API credentials.',
    model_not_found: 'The model provider did not find the configured model.',
    context_length_exceeded: 'The model request exceeds the provider context limit.',
  };
  return { source: 'model', code, ...(httpStatus ? { httpStatus } : {}),
    message: Object.hasOwn(descriptions, code) ? descriptions[code] : 'The model request failed. Check the provider status and retry.' };
}

export function errorResult(error) {
  const result = typeof error.toJSON === 'function' ? error.toJSON()
    : { code: 'control-error', message: String(error.message || 'Control operation failed.').slice(0, 1500) };
  return { ...result, ...Object.fromEntries(['receipt', 'sessionId', 'requestId', 'afterSeq']
    .filter(key => error[key] !== undefined).map(key => [key, error[key]])) };
}

export function boundedOutput(value, maximum = 40000) {
  const json = JSON.stringify(value, null, 2);
  return json.length <= maximum ? json : JSON.stringify({ truncated: true, totalCharacters: json.length, preview: json.slice(0, maximum), hint: 'Request fewer messages or a narrower session query.' }, null, 2);
}

export const UPWARD_BOARD_MENTION_ACTION = 'Use `report_parent({ message, final: false })` to update your parent.';

export function cliLoginGuidance(target) {
  return target === 'agy-cli'
    ? 'Agy has no standalone login command. Sign in to Antigravity in the isolated environment for this account.'
    : 'Sign in using `futureaide auth login ' + target + '`.';
}

export function codexResumeProviderFailure(cause) {
  const code = 'codex-cli-resume-provider-unavailable';
  const providerNotConfigured = /\bmodelProviderNotConfigured\b/i;
  if (cause?.code !== code && !providerNotConfigured.test(cause?.code ?? '')
      && !providerNotConfigured.test(typeof cause === 'string' ? cause : cause?.message ?? '')) return;
  return {
    code,
    message: 'The saved Codex thread’s model provider is unavailable in the current configuration.',
    action: 'Check `codex login status` and the model provider configuration, or use `futureaide_run` with a new `name`.',
  };
}

export function normalizeCodexResumeProviderFailure(cause) {
  const failure = codexResumeProviderFailure(cause);
  if (!failure) return;
  const { repair: _repair, ...detail } = cause && typeof cause === 'object' ? cause : {};
  return { ...detail, ...failure };
}

export function taskFailureError(cause, lifetime) {
  const providerFailure = normalizeCodexResumeProviderFailure(cause);
  if (providerFailure) return providerFailure;
  const detail = cause && typeof cause === 'object' ? cause : {};
  const code = typeof cause?.code === 'string' ? cause.code : 'turn-failed';
  const message = String((typeof cause === 'string' ? cause : cause?.message) ?? 'The task failed.');
  const retry = lifetime === 'persistent' ? 'Resume the member to retry.' : 'Run the task again.';
  const legacyTimeoutAction = 'Increase the timeout. ' + retry;
  if (code === 'turn-timeout' && (lifetime === 'once' || lifetime === 'persistent')
      && (cause?.action === undefined || cause.action === legacyTimeoutAction)) {
    return { ...detail, code, message,
      action: 'Increase the timeout. Resume with `futureaide_team({ action: "resume", name, timeout: "medium" })`.' };
  }
  const cliAuth = /^(claude-cli|codex-cli|agy-cli)-auth-required$/.exec(code);
  const action = cause?.action ?? (cliAuth ? cliLoginGuidance(cliAuth[1])
    : code === 'turn-timeout'
    ? legacyTimeoutAction
    : code === 'headless-callback-missing' ? 'Call report_parent with final=true or ask_parent before exiting. ' + retry
      : code === 'cleanup-failed' || code.endsWith('-cage-unverified')
        ? 'Check the remaining processes and retry cleanup.'
        : retry);
  return { ...detail, code, message, action };
}

export function stageTaskFailureNotice(record, cause, host) {
  const task = record.task;
  const cleanup = record.state === 'cleanup_failed';
  const existing = task.reports?.find(report => report.failure && Boolean(report.cleanup) === cleanup);
  if (existing) return existing;
  const id = (cleanup ? 'cleanup-failure-' : 'failure-') + task.taskId;
  const error = taskFailureError(cleanup ? { ...cause, action: 'Check the remaining processes and retry cleanup.' } : cause, record.lifetime);
  const createdAt = new Date().toISOString();
  const report = { id, taskId: task.taskId, final: false, failure: true, ...(cleanup ? { cleanup: true } : {}), createdAt,
    message: host + '「' + record.name + '」执行失败: ' + error.code + ': ' + error.message.slice(0, 200) + ' ' + error.action,
    delivery: { id: (cleanup ? 'cleanup-' : '') + 'failure-notice-' + task.taskId, state: 'pending', createdAt } };
  (task.reports ??= []).push(report);
  return report;
}
