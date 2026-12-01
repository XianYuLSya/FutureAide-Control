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
    message: Object.hasOwn(descriptions, code) ? descriptions[code] : 'DSH model execution failed.' };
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
