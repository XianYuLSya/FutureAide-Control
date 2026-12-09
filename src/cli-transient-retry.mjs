import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

export const DEFAULT_CLI_TRANSIENT_RETRIES = 5;
export const DEFAULT_CLI_TRANSIENT_RETRY_DELAY_MS = 10_000;
export const TRANSIENT_RESUME_PROMPT = 'The previous model request ended due to a transient upstream error. Continue from the current session state without repeating completed actions. Call FAC_report or FAC_ask when done.';

const quota = /\b(?:insufficient[_ -]quota|usage_limit_reached|5-hour limit|weekly limit|out of credits|billing_hard_limit_reached|quota[_ -]exceeded|out of extra usage|exceeded (?:your |the )?(?:current )?quota|plan usage limit)\b/i;
const auth = /\b(?:not (?:logged|signed) in|[\w-]+-auth-(?:required|unsupported)|authentication[_ ](?:failed|required|error)|invalid_api_key|UNAUTHENTICATED)\b/i;
const deterministic = /\b(?:invalid_request(?:_error)?|model_not_found|context[_ -]length[_ -]exceeded|invalid[_ -]argument|content[_ -](?:policy[_ -]violation|filter)|modelProviderNotConfigured|cannot change this thread['\u2019]s model provider|permission denied|(?:unknown|invalid|unrecognized) (?:option|argument|config(?:uration)?)|invalid[-_]proxy[-_]config|proxy-(?:required|unavailable)|claude-(?:cli-)?permission-mode-[\w-]+|(?:callback|MCP)[ _-]+handshake|claude-mcp-[\w-]+|[\w-]+-spawn-failed|spawn (?:ENOENT|EACCES|EPERM)|compact[-_]switch)\b|(?:^|[^\d])-32600\b/i;
const explicitStatus = /(?<![/\.\w-])(?:HTTP(?:\/[\d.]+)?(?: +(?:error|response))?(?: +status(?: +code)?)?|(?:http[_ -]?)?status(?:[_ -]?code)?|unexpected status|API error|response code)["']?\s*[:=]?\s*["']?([1-5]\d\d)\b(?![.:]\d)/ig;
const authStatus = /\b(?:401 unauthorized|403 forbidden)\b/i;
const upstream = /\b(?:overloaded(?:_error)?|model_overloaded|(?:internal[_ ]server|internal|server)[_ ]error|service[_ ]unavailable|bad[_ ]gateway|gateway[_ ]timeout|temporarily[_ ]unavailable|too many requests|exceeded retry limit)\b/i;
const network = /\b(?:ECONNRESET|ETIMEDOUT|ECONNREFUSED|EPIPE|EAI_AGAIN|UND_ERR_[A-Z0-9_]+|ERR_STREAM_PREMATURE_CLOSE|fetch failed|socket hang up|stream disconnected|unexpected eof|tls handshake timeout)\b/i;

export function cliCallbackTool(name) {
  return typeof name === 'string' && /(?:^|[^a-z0-9])FAC[_-](?:ask|report)$/i.test(name.trim());
}

export function classifyCliFailure(...diagnostics) {
  const text = [];
  const statuses = new Set();
  const seen = new Set();
  const visit = value => {
    if (typeof value === 'string' || typeof value === 'number') {
      const detail = String(value);
      text.push(detail);
      for (const match of detail.matchAll(explicitStatus)) statuses.add(Number(match[1]));
    } else if (value && typeof value === 'object' && !seen.has(value)) {
      seen.add(value);
      for (const field of ['status', 'statusCode', 'status_code', 'httpStatus', 'http_status', 'api_error_status', 'code']) {
        if (/^[1-5]\d\d$/.test(value[field])) statuses.add(Number(value[field]));
        visit(value[field]);
      }
      for (const field of ['message', 'type', 'error', 'cause', 'api_error', 'api_error_type', 'error_code']) visit(value[field]);
      if (value.response && typeof value.response === 'object') visit(value.response);
    }
  };
  diagnostics.forEach(visit);
  const detail = text.join('\n');
  if (quota.test(detail)) return 'quota';
  if (statuses.has(401) || statuses.has(403) || authStatus.test(detail) || auth.test(detail)) return 'auth';
  if (deterministic.test(detail) || [...statuses].some(status => status >= 400 && status < 500
    && status !== 408 && status !== 429)) return 'deterministic';
  if ([...statuses].some(status => [429, 500, 502, 503, 504].includes(status) || (status >= 520 && status <= 529))
      || upstream.test(detail) || network.test(detail)) return 'transient';
}

export function isTransientCliFailure(...diagnostics) {
  return classifyCliFailure(...diagnostics) === 'transient';
}

const genericFailure = /^(?:(?:antigravity|claude|codex)(?:[ _.-]cli)?[ _.-]+)?(?:(?:turn|execution|request|task)[ _.-]+)?(?:failed|failure|error)[.!]?$/i;

export function hasSpecificCliFailure(...diagnostics) {
  const specific = value => {
    if (typeof value === 'string') {
      const detail = value.trim();
      return Boolean(detail && !genericFailure.test(detail)
        && !/^(?:error_during_execution|success|ok|completed|done)$/i.test(detail));
    }
    if (typeof value === 'number') return true;
    if (!value || typeof value !== 'object') return false;
    return ['code', 'error_code', 'message', 'type', 'error', 'cause', 'api_error', 'api_error_type',
      'status', 'statusCode', 'status_code', 'httpStatus', 'http_status', 'api_error_status']
      .some(field => specific(value[field]))
      || (typeof value.response === 'object' && specific(value.response));
  };
  return diagnostics.some(specific);
}

export async function clearCliAttemptLogs(directory, files) {
  await writeFile(path.join(directory, files.stdout), '');
  await writeFile(path.join(directory, files.stderr), '');
}

export function carryCliAttemptHistory(state, previous) {
  for (const field of ['messages', 'messagesDropped', 'toolCalls', 'warnings', 'denials']) {
    if (previous[field] !== undefined) state[field] = structuredClone(previous[field]);
  }
  return state;
}

export function createTransientRetry(turn = {}, options = {}) {
  const maxRetries = options.transientRetries ?? turn.cliTransientRetries ?? turn.routeConfig?.cliTransientRetries ?? DEFAULT_CLI_TRANSIENT_RETRIES;
  const delayMs = options.transientRetryDelayMs ?? turn.cliTransientRetryDelayMs ?? turn.routeConfig?.cliTransientRetryDelayMs ?? DEFAULT_CLI_TRANSIENT_RETRY_DELAY_MS;
  const pause = options.sleep ?? sleep;
  if (!Number.isSafeInteger(maxRetries) || maxRetries < 0 || maxRetries > 20) {
    throw new RangeError('cliTransientRetries must be an integer between 0 and 20.');
  }
  if (!Number.isSafeInteger(delayMs) || delayMs < 0) {
    throw new RangeError('cliTransientRetryDelayMs must be a nonnegative safe integer.');
  }
  let count = options.initialRetryCount ?? 0;
  return {
    get count() { return count; },
    maxRetries,
    async wait({ state, isCancelled, shouldStop, writeState, heartbeatMs = 1000 }) {
      if (count >= maxRetries || await isCancelled()) return false;
      Object.assign(state, {
        retryCount: ++count, state: 'running', phase: 'retrying', pid: null, error: null,
        endedAt: null, exitCode: null, waitingInFlight: false, inFlightWaits: [],
        lastStep: 'Transient retry ' + count + '/' + maxRetries,
      });
      const interval = Math.max(1, Math.min(250, heartbeatMs));
      let remaining = delayMs;
      for (;;) {
        state.updatedAt = state.heartbeatAt = new Date().toISOString();
        await writeState(state);
        if (await isCancelled()) return false;
        if (shouldStop?.() || remaining <= 0) return true;
        const step = Math.min(interval, remaining);
        await pause(step);
        remaining -= step;
      }
    },
  };
}
