// Readiness link to the loopback tool service a calling Claude Desktop session
// reaches. The service itself is src/claude-report-server.mjs (the shared
// name-addressed management tools); this module only answers "is OUR roster's
// service up, and what is its URL".
//
// Hosting rule: the one shared monitor hosts it (same RosterStore, same process
// lifetime), never a service per MCP connection. Identity is the roster itself —
// sha256 of the canonical database path from RosterStore.identity() — so a service
// that answers but belongs to another roster is reported as foreign and never
// reused.
import { DEFAULT_PORT, HTTP_PATH, startReportService } from './claude-report-server.mjs';
import { setTimeout as pause } from 'node:timers/promises';

/** Loopback report port: config.reportPort, then FUTUREAIDE_REPORT_PORT, then the default. */
export function reportPort(config = {}, env = process.env) {
  if (Number.isInteger(config?.reportPort) && config.reportPort >= 0 && config.reportPort <= 65535) return config.reportPort;
  const raw = env.FUTUREAIDE_REPORT_PORT;
  if (raw !== undefined && raw !== '') {
    const value = Number.parseInt(raw, 10);
    if (Number.isInteger(value) && value >= 0 && value <= 65535) return value;
  }
  return DEFAULT_PORT;
}

export function reportUrl(port) { return `http://127.0.0.1:${port}${HTTP_PATH}`; }

/** Identity of the roster this store serves. */
export function rosterIdentity(store) { return typeof store?.identity === 'function' ? store.identity() : undefined; }

let hosted, exitHookRegistered = false;

/** A report listener bound by this process, including an ephemeral configured port. */
export function isReportServiceListening(port) {
  return hosted?.service.server.listening === true && (hosted.port === port || hosted.requestedPort === port);
}

/** Effective port to advertise to child CLI processes: live bound port first, then configured port. */
export function activeReportPort(config = {}, env = process.env) {
  const configured = reportPort(config, env);
  if (hosted?.service?.server?.listening === true && (hosted.port === configured || hosted.requestedPort === configured)) {
    return hosted.port;
  }
  return configured;
}

// A failed probe keeps one finite code: callers can tell a timeout from a
// connection failure, an HTTP refusal, or an unusable health document without
// forwarding any raw exception, response body, or filesystem path.
const healthFailure = (code, message, extra = {}) => ({ ok: false, reason: { code, message, ...extra } });

export const REPORT_HEALTH_TIMEOUT_MS = 1500;

export async function retryLoopbackRead(read, isTransient, signal) {
  signal?.throwIfAborted();
  const first = await read();
  signal?.throwIfAborted();
  if (!isTransient(first)) return first;
  await pause(100, undefined, { signal });
  signal?.throwIfAborted();
  const second = await read();
  signal?.throwIfAborted();
  return second;
}

const connectionErrors = new Set([
  'ECONNREFUSED', 'ECONNRESET', 'EPIPE', 'ENETUNREACH', 'EHOSTUNREACH',
  'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'ETIMEDOUT',
]);

async function health(port, { fetchImpl = globalThis.fetch, timeoutMs = REPORT_HEALTH_TIMEOUT_MS, headers, signal } = {}) {
  signal?.throwIfAborted();
  if (typeof fetchImpl !== 'function') {
    return healthFailure('report-service-invalid-health', 'This runtime has no HTTP client for the health check.');
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const timeout = () => healthFailure('report-service-health-timeout', `The health check did not answer within ${timeoutMs} ms.`);
  try {
    const response = await fetchImpl(`http://127.0.0.1:${port}/healthz`, {
      signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
      headers: { accept: 'application/json', ...headers }, redirect: 'manual',
    });
    signal?.throwIfAborted();
    if (controller.signal.aborted) return timeout();
    if (!response?.ok) {
      const status = Number.isInteger(response?.status) ? response.status : undefined;
      void response?.body?.cancel().catch(() => {});
      return healthFailure('report-service-http-error',
        status === undefined ? 'The health check did not return a successful HTTP response.' : `The health check answered HTTP ${status}.`,
        status === undefined ? {} : { status });
    }
    const value = await response.json();
    signal?.throwIfAborted();
    if (controller.signal.aborted) return timeout();
    return value?.ok === true
      ? { ok: true, info: value }
      : healthFailure('report-service-invalid-health', 'The health check did not report ok: true.');
  } catch (error) {
    signal?.throwIfAborted();
    if (controller.signal.aborted) return timeout();
    if (connectionErrors.has(error?.cause?.code ?? error?.code)) {
      return healthFailure('report-service-connect-failed', 'The health check lost its connection to the loopback tool service.');
    }
    return healthFailure('report-service-invalid-health', 'The health check did not return a JSON document.');
  } finally { clearTimeout(timer); }
}

/** A handover probes the actual listener with both original credentials. */
export async function verifyReportCallerTokens({ port, roster, pid, tokens }) {
  const probes = await Promise.all([['antigravity', tokens.desktop.token], ['managed-cli', tokens.managed.token]]
    .map(async ([caller, token]) => {
      const result = await health(port, { headers: { 'x-futureaide-caller': caller, authorization: `Bearer ${token}` } });
      return result.ok && result.info.intakeSealing === true && result.info.roster === roster
        && result.info.authenticatedCaller === caller && result.info.pid === pid;
    }));
  return probes.every(Boolean);
}

/**
 * Read-only readiness. Never starts anything, so a status probe or an adapter's
 * probe() can call it safely. With `expectedRoster`, a service that answers for a
 * different roster (or names none) is not ready.
 */
export async function readReportStatus({ port = reportPort(), expectedRoster, fetchImpl, timeoutMs,
  requireManagement = false, signal } = {}) {
  const probe = await health(port, { fetchImpl, timeoutMs, signal });
  if (!probe.ok) return { port, url: reportUrl(port), ready: false, hosting: 'none', reason: probe.reason };
  const info = probe.info;
  const hosting = hosted?.port === port && isReportServiceListening(port) ? 'this-process' : 'another-process';
  if (expectedRoster !== undefined && info.roster !== expectedRoster) {
    return { port, url: reportUrl(port), ready: false, hosting, health: info,
      reason: { code: 'report-service-foreign-roster', message: `Port ${port} answers for a different roster; it was not reused.` } };
  }
  if (requireManagement && info.management !== true) {
    return { port, url: reportUrl(port), ready: false, hosting,
      reason: { code: 'report-service-callback-only', message: 'The roster listener does not host management tools.' } };
  }
  return { port, url: reportUrl(port), ready: true, hosting, health: info };
}

/**
 * Ensure OUR roster's tool service is ready: reuse it when the health document
 * names the same roster, otherwise start it in this process. A foreign service is
 * reported and left alone.
 * @returns {{port:number,url:string,ready:boolean,started?:boolean,reason?:object}}
 */
export async function ensureReportService({ store, port = reportPort(), timeoutMs = 1500, fetchImpl, management, board,
  onCliSubmission, runtimeDir, antigravityCallerTokenFile, managedCliTokenFile, teamConfigPath, reuseCallerTokens = false,
  canStart = () => true, log = () => {} } = {}) {
  const deadline = Date.now() + timeoutMs;
  const expectedRoster = rosterIdentity(store);
  const probe = port => readReportStatus({ port, expectedRoster, fetchImpl,
    timeoutMs: Math.min(REPORT_HEALTH_TIMEOUT_MS, Math.max(0, deadline - Date.now())) });
  const checkedPort = isReportServiceListening(port) ? hosted.port : port;
  if (isReportServiceListening(port) && typeof onCliSubmission === 'function') {
    hosted.onCliSubmission = onCliSubmission;
  }
  const current = await probe(checkedPort);
  if (current.ready) return { ...current, started: false };
  if (current.reason?.code === 'report-service-foreign-roster') {
    log(`port ${port} is served by another roster; not reused`);
    return { ...current, started: false };
  }
  if (Date.now() < deadline && !isReportServiceListening(port)) {
    if (!canStart()) return { ...current, started: false };
    try {
      // management mounts the shared management tools on the same MCP server; the
      // report surface owns that hook and adds no service or database of its own.
      const holder = { onCliSubmission };
      const service = await startReportService({ store, port, log, teamConfigPath, reuseCallerTokens,
        onCliSubmission: payload => holder.onCliSubmission?.(payload),
        ...(runtimeDir ? { runtimeDir } : {}),
        ...(antigravityCallerTokenFile ? { antigravityCallerTokenFile } : {}),
        ...(managedCliTokenFile ? { managedCliTokenFile } : {}),
        ...(management ? { management } : {}), ...(board ? { board } : {}) });
      hosted = { requestedPort: port, port: service.port ?? port, service,
        get onCliSubmission() { return holder.onCliSubmission; },
        set onCliSubmission(fn) { holder.onCliSubmission = fn; } };
      // The listener loop owns this process's lifetime; the server must not keep
      // the process alive after that loop ends.
      try { service.server?.unref?.(); } catch { /* A host that cannot unref still works. */ }
      if (!exitHookRegistered) {
        process.once('exit', () => { void hosted?.service?.close?.(); });
        exitHookRegistered = true;
      }
    } catch (error) {
      log(`report service start failed: ${error?.code ?? ''} ${error?.message ?? error}`);
    }
  }
  const waitingPort = isReportServiceListening(port) ? hosted.port : port;
  let lastReason = current.reason;
  let remaining = deadline - Date.now();
  while (remaining > 0) {
    const status = await probe(waitingPort);
    if (status.ready) return { ...status, started: status.hosting === 'this-process' };
    if (status.reason?.code === 'report-service-foreign-roster') {
      log(`port ${waitingPort} is served by another roster; not reused`);
      return { ...status, started: false };
    }
    lastReason = status.reason;
    remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await pause(Math.min(50, remaining));
    remaining = deadline - Date.now();
  }
  const cause = lastReason?.code ?? 'report-service-unavailable';
  return { port, url: reportUrl(port), ready: false, started: false,
    reason: { code: 'report-service-unavailable', message: 'The loopback tool service did not answer its health check in time.', cause } };
}

/** Stop the service this process started, if any. */
export async function closeReportService() {
  const service = hosted?.service;
  hosted = undefined;
  await service?.close?.();
}
