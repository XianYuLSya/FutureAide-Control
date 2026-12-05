// The single shared listener for every named subagent of this installation.
//
// Event path: file events on the DSH managed host directory and on the Claude
// session registry wake the loop. The
// managed host names one file per name (sha256(owner + newline + agent).json), so such
// an event is resolved through RosterStore.wakeIndex() and polls that one record;
// anything it cannot name asks for a whole-roster sweep, at most once per second.
// This loop's own writes do not wake it: RosterStore.dataVersion() does not move for
// this connection's own commits, so a poll that saves its own progress cannot spin.
// A commit from another process (the Codex stdio side, the MCP server) is caught by
// re-reading dataVersion in one-second slices of the quiet wait.
//
// Cadence: names that owe something time-critical — a live headless request, a
// pending report, an unconfirmed receipt or a dispatch retry — are polled
// between sweeps (service.fastPollNames()). Everything else waits for
// its own file event, with a whole-roster sweep at least every five seconds, so a
// missed event costs at most five seconds and a named event costs the round floor.
//
// Exit: a real idle dwell (IDLE_EXIT_MS without work and without an external
// commit) releases the leases and ends the process. A DSH-only installation goes
// to zero background processes.
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { lowerBackgroundProcessPriority, reportMonitorHost, takeMonitorStartup, verifyWin32MonitorHost } from './process-cage.mjs';

const startup = takeMonitorStartup();
const argv = process.argv.slice(2);
const [
  { loadConfig },
  { createScopedAgents },
  { HEADLESS_POLL_MS },
  { subscribeCodexRecovery, ensureCodexRecoveryProbe, requestCodexNative },
  { scopedManagement },
  { backgroundBatch, pollSleeping, scanSleeping },
  { createDirectoryWatchers, createWakeQueue, ensureSharedMonitor, monitorDirectories, monitorSelfHeld, monitorWaitMs,
    recordMonitorPid, renewMonitorPid, throttledSignal, waitForCommit, wakeHintName, planMonitorRound, monitorHandoverBinding, monitorLaunchBinding,
    MONITOR_LEASE, MONITOR_PROCESS_LEASE, MONITOR_READY_LEASE },
  { closeReportService, ensureReportService, isReportServiceListening, reportPort, rosterIdentity },
  { processStartTime },
] = await Promise.all([
  import('./config.mjs'),
  import('./scoped-agents.mjs'),
  import('./scoped-monitor.mjs'),
  import('./codex-ipc.mjs'),
  import('./mcp-server.mjs'),
  import('./idle-monitor.mjs'),
  import('./shared-monitor.mjs'),
  import('./report-endpoint.mjs'),
  import('./claude-caller-identity.mjs'),
]);

const MIN_ROUND_MS = 250;      // never poll faster than this
const BUSY_WAIT_MS = 1000;     // cadence while something still owes work
const POLL_SIGNAL_MS = 1000;   // a completed poll may wake the loop at most this often
const MAX_IDLE_WAIT_MS = 5000; // file events carry the rest
const SWEEP_MS = 5000;         // whole-roster sweep ceiling when no file event names a record
const COMMIT_POLL_MS = 1000;   // slice of the quiet wait that re-reads PRAGMA data_version
const SWEEP_REQUEST_MS = 1000; // at most one sweep per second from unmapped file events
const IDLE_EXIT_MS = 30000;    // real idle dwell before the process ends
// RosterStore applies its byte and entry limits at insertion.
const SLEEP_CACHE_ENTRIES = 256;
const TRACE_LIMIT_BYTES = 128 * 1024;

const values = Object.fromEntries(argv.reduce((pairs, value, index, all) => {
  if (index % 2 === 0) pairs.push([value, all[index + 1]]);
  return pairs;
}, []));
if (!values['--config'] || !/^monitor-[0-9a-f-]{36}$/.test(values['--lease'] ?? '')) throw new Error('Invalid shared monitor identity.');
const config = await loadConfig(values['--config'], values['--profile']);
if ((values['--state'] && values['--state'] !== path.resolve(config.stateDirectory))
  || (values['--root'] && values['--root'] !== path.resolve(config.dshDataRoot))) throw new Error('Monitor configuration identity changed.');
let admission;
if (process.platform === 'win32') {
  admission = await verifyWin32MonitorHost(config);
  if (!admission.ok) {
    if (startup) await reportMonitorHost(startup, 'host-restricted', { win32Error: admission.sharedError });
    process.exit(1);
  }
  if (admission.inJob && startup && process.env.FUTUREAIDE_MONITOR_BROKERED !== '1') {
    await reportMonitorHost(startup, 'host-enclosed');
    process.exit(1);
  }
}
lowerBackgroundProcessPriority({ cachedOnly: true });
const hostDirectory = config.managedStateDirectory ?? path.join(path.dirname(config.hostBridgeFile), 'managed-host');

// Hints the next round acts on: a managed-host file event names one record, anything
// unmapped asks for at most one sweep per second. See createWakeQueue.
const hints = createWakeQueue({ sweepRequestMs: SWEEP_REQUEST_MS });
// A poll that wrote durable state wakes the loop at most once a second; one inside
// that second wakes it when the second ends instead of being dropped.
const pollSignal = throttledSignal(signal, { intervalMs: POLL_SIGNAL_MS });
const service = createScopedAgents(config, {
  // The production monitor uses the same native request object as the MCP path;
  // without this explicit binding the receipt reader silently selected app-tools.
  nativeRequest: requestCodexNative,
  // This process IS the shared listener. Its own work paths — waking a sleeping name,
  // parking one, a first dispatch — ask "is a listener running?", and the honest answer
  // for that question about oneself is known without asking the OS: a process that holds
  // this holder's current holder and readiness leases and is executing this line is
  // alive by construction. Verifying it instead costs an OS creation-time query for our
  // own PID (a PowerShell start: 1.3s idle, 2.7s under load) inside the round that owes
  // the answer, which is how a wake drifted past the one file-event second the cadence
  // promises. Only that self case skips the check; every other caller still goes to
  // ensureSharedMonitor, and with the switch off nothing changes at all.
  startSharedMonitor: async (serviceConfig, serviceStore) => {
    const lease = values['--lease'], state = serviceStore ?? store;
    if (config.idleSessionCleanup !== false && monitorSelfHeld(state, lease)) return true;
    return ensureSharedMonitor(serviceConfig, state);
  },
  onPollComplete: () => {
    trace("wake= poll-complete");
    pollSignal.request();
  },
  // The loopback tool service runs in this process, so a queued supplement, a cancel
  // or a first dispatch to this target is a wake this loop can act on immediately
  // instead of serving it up to a sweep later.
  onWorkQueued: agentId => { trace("wake= queued " + agentId); if (hints.queued(agentId)) signal(); },
}), store = service.store, holder = values['--lease'];

subscribeCodexRecovery(event => { service.transportRecovered(event).catch(error => { process.stderr.write(`[futureaide-monitor] recovery: ${error?.stack ?? error}\n`); }); });

let wake, heartbeat, running = true, signalled = false, lastDelivery = 0, identity;
let reportAttempt, reportReady = false, reportRetryAt = 0, reportProblem;
let idleSince, lastVersion = store.dataVersion(), rounds = 0, lastSweepAt = 0;
let idleWaitMs = 0;
// Measurement aid only: FUTUREAIDE_MONITOR_TRACE=1 prints one line per round so a
// test or a manual run can count rounds without reading the database.
let traceBytes = 0;
const trace = process.env.FUTUREAIDE_MONITOR_TRACE === '1' ? message => {
  if (traceBytes >= TRACE_LIMIT_BYTES || process.stderr.writableNeedDrain) return;
  const line = `[futureaide-monitor] ${message.slice(0, 1000)}\n`;
  traceBytes += Buffer.byteLength(line);
  process.stderr.write(line);
} : () => {};
const failures = new Map();
// Parsed sleeping state per name, keyed by file size and timestamp: an unchanged
// file is not read again. It only ever skips a read of identical bytes.
const sleepCache = new Map();
let sleeping = [], sleepingVersion, sleepingChanges;
const sleepingStore = { listSleeping: () => sleeping, supplements: agentId => store.supplements(agentId) };

function updateSleeping() {
  const version = store.dataVersion(), changed = store.agentChanges();
  if (version === sleepingVersion && changed === sleepingChanges) return;
  sleeping = store.listSleeping();
  sleepingVersion = version;
  sleepingChanges = changed;
  if (!failures.size && !sleepCache.size) return;
  const active = new Set(sleeping.map(record => record.agentId));
  for (const id of failures.keys()) if (!active.has(id)) failures.delete(id);
  for (const key of sleepCache.keys()) if (!active.has(key.slice(key.indexOf(':') + 1))) sleepCache.delete(key);
}
const ownsLease = () => { const lease = store.lease(MONITOR_LEASE); return running && lease?.holder === holder && lease.expires > Date.now(); };
let cleanup, cleanupWaiting = false, cleanupCheckAt = 0, lastCleanupReload;
async function loadCleanupMonitor() {
  if(!cleanup) {
    const {cleanupMonitor}=await import('./cleanup-command.mjs');
    cleanup=cleanupMonitor(config,ownsLease);
  }
}
if(config.agentAutoCleanup) await loadCleanupMonitor();
const deliveries = backgroundBatch(() => pollSleeping(store, agentId => service.poll(agentId),
  (agentId, taskId) => service.wake(agentId, taskId), ownsLease), signal);
function signal() {
  idleWaitMs = 0;
  if (wake) wake(); else signalled = true;
}

function onFileEvent(directory, filename) {
  const hash = wakeHintName(filename);
  const agentId = hash ? store.wakeIndex().get(hash) : undefined;
  trace(`file=${filename ?? 'unknown'} hint=${agentId ?? (hash ? 'unknown-name' : 'sweep')}`);
  if (hints.event(agentId)) signal();
}

// fs.watch accepts a single path, so every watched directory owns one watcher.
const watchers = createDirectoryWatchers(onFileEvent);
function attach(directories) { return watchers.update(directories); }

function sleepUntilSignalled(timeoutMs) {
  if (timeoutMs <= 0) { signalled = false; return Promise.resolve(); }
  return new Promise(resolve => {
    const timer = setTimeout(() => { wake = undefined; resolve(); }, timeoutMs);
    // A real signal also sets the flag: the wait that was cut short has to be able to
    // tell "there is work" from "the slice elapsed", or it would keep waiting.
    wake = () => { clearTimeout(timer); wake = undefined; signalled = true; resolve(); };
  });
}

/**
 * Wait for work. A file event wakes the wait immediately; a commit from another
 * process (the Codex stdio side and the MCP server write this roster with no watcher
 * behind them) cannot, so the quiet wait is cut into one-second slices that re-read
 * PRAGMA data_version — an in-memory counter, no disk — and end the wait so the loop
 * sweeps. A name hinted by that commit must not wait for its own poll floor.
 */
async function waitForWork(timeoutMs, floor) {
  const outcome = await waitForCommit({ timeoutMs, floorMs: floor, sliceMs: COMMIT_POLL_MS,
    sleep: sleepUntilSignalled, signalled: () => signalled, readVersion: () => store.dataVersion(), version: lastVersion });
  signalled = false;
  trace(`wait= ${outcome.reason}`);
  if (outcome.reason === 'commit') {
    idleWaitMs = 0;
    const reload = store.lease('cleanup:reload');
    if (reload?.expires > Date.now() && reload.expires !== lastCleanupReload) {
      lastCleanupReload = reload.expires;
      cleanupCheckAt = 0;
      await loadCleanupMonitor();
    }
    lastVersion = outcome.version;
    hints.commit();
    idleSince = undefined;
  }
  return outcome.reason;
}

try {
  const handover = store.monitorHandover();
  const handoverBinding = handover?.holder === holder ? monitorHandoverBinding(config, store) : undefined;
  if (handoverBinding && handoverBinding !== handover.binding) throw new Error('Monitor handover configuration changed.');
  if (handoverBinding && handover.predecessor) {
    const configuredPort = reportPort(config);
    if (configuredPort && configuredPort !== handover.predecessor.port) throw new Error('Monitor handover port changed.');
    config.reportPort = handover.predecessor.port;
  }
  if (startup) {
    const roster = monitorLaunchBinding(config, store);
    if (roster !== startup.roster) throw new Error('Monitor launch roster binding changed.');
    const deadline = performance.now() + 10000;
    const initialOwner = store.lease(MONITOR_LEASE);
    if (initialOwner?.expires > Date.now() && initialOwner.holder !== holder) throw new Error('Another monitor won the holder lease.');
    if (store.intakeSealed() && initialOwner?.holder !== holder) throw new Error('Monitor holder lease was not granted.');
    await reportMonitorHost(startup, 'host-ready', { roster });
    for (;;) {
      const owner = store.lease(MONITOR_LEASE);
      if (owner?.expires > Date.now()) {
        if (owner.holder === holder) break;
        throw new Error('Another monitor won the holder lease.');
      }
      if (store.intakeSealed() || performance.now() >= deadline) throw new Error('Monitor holder lease was not granted.');
      await delay(25);
    }
  }
  if (handoverBinding || config.idleSessionCleanup !== false) {
    const startedAt = admission?.startTime ?? await processStartTime(process.pid);
    if (startedAt !== null) {
      if (!recordMonitorPid(store, holder, process.pid, startedAt)) throw new Error('Monitor holder lease was lost.');
      identity = startedAt;
    }
    if (handoverBinding && identity === undefined) throw new Error('Could not verify monitor process identity.');
  }
  // The loopback management tool service is hosted here (config.reportPort, then
  // FUTUREAIDE_REPORT_PORT, then the default) so a calling Claude Desktop session
  // always finds it; DSH work alone does not need it. A service answering for another
  // roster is reported and never reused.
  // The team board is mounted on this same loopback listener, and only when the
  // installation switched it on: with teamBoard off the module is never imported, no
  // projection is read and no route exists. Nothing here polls, scans processes or opens
  // a conversation; both routes answer whatever a request asks for at that moment.
  let board;
  if (config.teamBoard === true) {
    try {
      const { boardRoutes } = await import('./team-board.mjs');
      board = boardRoutes(store);
    } catch (error) {
      trace(`board not mounted: ${error?.code ?? error?.message ?? 'unknown'}`);
      process.stderr.write(`[futureaide-monitor] team board not mounted: ${error?.code ?? error?.message ?? 'unknown'}\n`);
    }
  }
  const port = reportPort(config);
  const reportOptions = { store, port, management: scopedManagement({ service }), ...(board ? { board } : {}),
    onCliSubmission: async payload => {
      if (payload?.agentId) idleWaitMs = 0;
      await service.handleCliSubmission?.(payload);
      if (payload?.agentId && hints.queued(payload.agentId)) signal();
    },
    runtimeDir: config.stateDirectory,
    ...(config.antigravityCallerTokenFile ? { antigravityCallerTokenFile: config.antigravityCallerTokenFile } : {}),
    canStart: () => ownsLease() && store.leaseHeld(MONITOR_READY_LEASE, holder), log: message => trace(`report: ${message}`) };
  function reportNotReady(code) {
    if (reportProblem === code) return;
    reportProblem = code;
    trace(`tool service not ready: ${code} roster=${rosterIdentity(store).slice(0, 12)}`);
    process.stderr.write(`[futureaide-monitor] tool service not ready: ${code}\n`);
  }
  // A killed predecessor leaves a readiness lease behind; it cannot belong to any
  // running listener once this process owns the holder lease.
  const staleReady = store.lease(MONITOR_READY_LEASE);
  if (staleReady && staleReady.holder !== holder && store.lease(MONITOR_LEASE)?.holder !== staleReady.holder) {
    store.releaseLease(MONITOR_READY_LEASE, staleReady.holder);
  }
  if (!store.claimLease(MONITOR_READY_LEASE, holder, 60000)) throw new Error('Monitor readiness lease is occupied.');
  heartbeat = setInterval(() => {
    if (!store.renewLease(MONITOR_LEASE, holder, 60000) || !store.renewLease(MONITOR_READY_LEASE, holder, 60000)
      || (identity !== undefined && !renewMonitorPid(store, holder, process.pid, identity))) {
      running = false;
      signal();
    }
  }, 15000);
  heartbeat.unref();
  // A round only reads the leases. The heartbeat above is what keeps them alive, so
  // two write transactions per idle second are gone; a lease that was stolen or has
  // expired still stops the loop on the next read.
  while (running && store.leaseHeld(MONITOR_LEASE, holder)) {
    if (!store.leaseHeld(MONITOR_READY_LEASE, holder)) break;
    // An older monitor can still own the port while its requests finish. Keep
    // retrying in the background until this worker has a healthy listener of its own.
    if (!reportAttempt && Date.now() >= reportRetryAt && (!reportReady || !isReportServiceListening(port))) {
      reportRetryAt = Date.now() + SWEEP_MS;
      reportAttempt = ensureReportService({ ...reportOptions,
        reuseCallerTokens: Boolean(handoverBinding && store.intakeSealed()) }).then(status => {
        if (handoverBinding && status.ready && status.hosting === 'this-process') {
          store.verifyMonitorHandover(handoverBinding, holder, `${holder}:${process.pid}:${identity}`, status.port);
        }
        reportReady = status.ready && status.hosting === 'this-process';
        if (reportReady) reportProblem = undefined;
        else reportNotReady(status.reason?.code ?? 'report-service-another-process');
      }).catch(error => reportNotReady(error?.code ?? 'report-service-unavailable')).finally(() => {
        reportAttempt = undefined;
      });
    }
    const roundStarted = Date.now();
    if (cleanup && roundStarted >= cleanupCheckAt) {
      cleanupWaiting = cleanup.tick() === true;
      cleanupCheckAt = roundStarted + SWEEP_MS;
    }
    const { taken, only, sweepDue } = planMonitorRound(hints, service, lastSweepAt, { sweepMs: SWEEP_MS });
    const sweep = sweepDue || (service.releaseWakeAt() ?? Infinity) <= roundStarted;
    if (sweep) attach(monitorDirectories(config));
    updateSleeping();
    // Sleeping agents keep their existing DSH host-state path unchanged.
    if (sleeping.length) await scanSleeping(sleepingStore, hostDirectory, (agentId, taskId) => {
      const current = store.lease(MONITOR_LEASE);
      if (current?.holder !== holder || current.expires <= Date.now()) { running = false; return false; }
      return service.wake(agentId, taskId);
    }, failures, sleepCache);
    while (sleepCache.size > SLEEP_CACHE_ENTRIES) sleepCache.delete(sleepCache.keys().next().value);
    // Every name that still owes work is polled by this one process. A named file
    // event polls that record; the rest of the roster is swept at least every
    // SWEEP_MS so a missed event costs at most that much delay.
    let busy = false;
    const deferred = [];
    // `only` is what to poll without a sweep; `fresh` is only the real hints, which are
    // the only ones allowed to skip a name's own poll floor.
    const commitOnly = taken.force && roundStarted - lastSweepAt < SWEEP_MS && (service.releaseWakeAt() ?? Infinity) > roundStarted;
    try { busy = await service.monitorScan({ only, fresh: taken.names, sweep, force: taken.force, commitOnly, deferred,
      probeTransport: ensureCodexRecoveryProbe }); }
    catch (error) {
      busy = true;
      trace(`scan= ${error?.code ?? error?.message ?? 'error'}`);
    }
    if (sweep && !commitOnly) lastSweepAt = Date.now();
    // A finished round waiting on its release confirmation is not work: the listener
    // sleeps to that exact moment, and a pending re-check keeps the process from ending
    // as idle before it can happen.
    const releaseAt = service.releaseWakeAt();
    // A hint for a name whose own poll was still running is handed back, so the round
    // after that poll ends acts on it instead of waiting for the next sweep.
    if (hints.defer(deferred)) { trace(`wake= deferred ${deferred.join(",")}`); signal(); }
    const version = store.dataVersion();
    const external = version !== lastVersion;
    if (external) {
      const reload = store.lease('cleanup:reload');
      if (reload?.expires > Date.now() && reload.expires !== lastCleanupReload) {
        lastCleanupReload = reload.expires;
        cleanupCheckAt = 0;
        await loadCleanupMonitor();
      }
    }
    lastVersion = version;
    // A commit nobody told us about is news: the next round sweeps for it instead of
    // waiting out the five-second ceiling.
    if (external) hints.commit();
    if (running && sleeping.length && Date.now() - lastDelivery >= 30000) {
      lastDelivery = Date.now();
      deliveries.start();
    }
    // A pending release re-check is work this listener is waiting for, so it never
    // counts as idle dwell and cannot lose the moment by exiting first.
    if (busy || external || releaseAt !== undefined) idleSince = undefined;
    else idleSince ??= Date.now();
    rounds += 1;
    trace(`round=${rounds} busy=${busy} external=${external} sweep=${sweep ? 1 : 0} idleMs=${idleSince === undefined ? 0 : Date.now() - idleSince} watched=${watchers.size}`);
    const quiet = !busy && !external && !sleeping.length && releaseAt === undefined && !cleanupWaiting;
    if (quiet && Date.now() - idleSince >= IDLE_EXIT_MS && store.monitorHandover()?.holder !== holder) {
      store.releaseLease(MONITOR_READY_LEASE, holder);
      const stillQuiet = !store.hasSleeping() && store.dataVersion() === lastVersion;
      if (stillQuiet) break;
      if (!store.claimLease(MONITOR_READY_LEASE, holder, 60000)) break;
      idleSince = Date.now();
    }
    // A self-write can only arrive as a hint; it never shortens the round floor.
    const floor = Math.max(0, MIN_ROUND_MS - (Date.now() - roundStarted));
    const immediate = signalled || external;
    signalled = false;
    if (immediate || busy) idleWaitMs = 0;
    const busyMs = service.fastPollNames().length ? HEADLESS_POLL_MS : BUSY_WAIT_MS;
    const backingOff = !busy && releaseAt === undefined;
    const idleMs = backingOff ? (idleWaitMs || BUSY_WAIT_MS) : MAX_IDLE_WAIT_MS;
    const waitMs = monitorWaitMs({ busy, busyMs, idleMs,
      // A pending release re-check may shorten this wait, never lengthen it: the round
      // that follows is the roster sweep and the DSH sleeping scan, so it is capped by
      // whichever comes first, the next sweep or the re-check itself.
      sweepInMs: lastSweepAt + SWEEP_MS - Date.now(),
      releaseInMs: releaseAt === undefined ? undefined : releaseAt - Date.now(), floorMs: floor });
    if (immediate) await sleepUntilSignalled(floor);
    else if (await waitForWork(waitMs, floor) === 'timeout' && backingOff) {
      idleWaitMs = Math.min(idleMs * 2, MAX_IDLE_WAIT_MS);
    }
  }
} finally {
  running=false;
  await cleanup?.drain();
  await deliveries.drain();
  await service.drainPolls();
  pollSignal.close();
  clearInterval(heartbeat);
  watchers.close();
  await reportAttempt;
  await closeReportService();
  store.releaseLease(MONITOR_READY_LEASE, holder);
  if (identity !== undefined) store.releaseLease(MONITOR_PROCESS_LEASE, `${holder}:${process.pid}:${identity}`);
  store.releaseLease(MONITOR_LEASE, holder);
  service.close();
}
