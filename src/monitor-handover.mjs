import { randomUUID } from 'node:crypto';
import { processStartTime } from './claude-caller-identity.mjs';
import { handoverTokenFingerprint, readHandoverCallerTokens, reportCallerTokenPaths } from './claude-report-server.mjs';
import { readReportStatus, reportPort, verifyReportCallerTokens } from './report-endpoint.mjs';
import { monitorHandoverBinding, monitorLeases, monitorSpawn, monitorState, processAlive, MONITOR_LEASE,
  MONITOR_READY_LEASE, MONITOR_PROCESS_LEASE } from './shared-monitor.mjs';

const failure = (code, message) => Object.assign(new Error(message), { code });

async function recordedCallerTokens(config, store) {
  const files = reportCallerTokenPaths({ store, runtimeDir: config.stateDirectory,
    antigravityCallerTokenFile: config.antigravityCallerTokenFile });
  return readHandoverCallerTokens(files.desktop, files.managed, store.identity());
}

async function processGone(pid, startedAt) {
  if (!Number.isSafeInteger(pid) || pid <= 0 || typeof startedAt !== 'string') return false;
  if (!processAlive(pid)) return true;
  const current = await processStartTime(pid);
  return typeof current === 'string' && current !== startedAt;
}

const identityGone = (identity, holder) => {
  const match = /^([^:]+):([1-9]\d*):(\d+)$/.exec(identity ?? '');
  return match && match[1] === holder ? processGone(Number(match[2]), match[3]) : false;
};

async function predecessorGone(snapshot, stage) {
  const { owner, ready, identityRow } = snapshot;
  const previous = stage.predecessor;
  if (!await processGone(previous.pid, previous.startedAt)) return false;
  if (!owner) return !ready && !identityRow
    && (!stage.processHolder || await identityGone(stage.processHolder, stage.holder));
  if (ready && ready.holder !== owner.holder) return false;
  if (identityRow) return identityGone(identityRow.holder, owner.holder);
  if (previous.holder === owner.holder) return true;
  if (owner.holder === stage.holder && stage.processHolder) return identityGone(stage.processHolder, stage.holder);
  // An unregistered claimant can be fenced after its claim expires.
  return !ready && owner.holder === stage.holder && owner.expires <= Date.now();
}

/** Advance the handover of the roster selected by the existing effective config. */
export async function runMonitorHandover(config, store, action) {
  const binding = monitorHandoverBinding(config, store);
  const stage = store.monitorHandover();
  if (stage && stage.binding !== binding)
    throw failure('handover-binding-changed', 'This handover belongs to another configuration.');
  if (action === 'seal') {
    if (stage?.predecessor && store.intakeSealed()) return { phase: stage.phase };
    const tokens = await recordedCallerTokens(config, store);
    const port = reportPort(config) || tokens.managed.port;
    if (tokens.managed.port !== port || tokens.desktop.port !== port || tokens.desktop.pid !== tokens.managed.pid)
      throw failure('handover-loopback-unavailable', 'The existing compatible loopback listener is unavailable.');
    const health = await readReportStatus({ port, expectedRoster: store.identity(), requireManagement: true });
    if (!health.ready)
      throw failure('handover-loopback-unavailable', 'The existing compatible loopback listener is unavailable.');
    if (health.health.intakeSealing !== true)
      throw failure('handover-seal-unsupported', 'The current report listener cannot enforce sealed intake.');
    const snapshot = monitorLeases(store);
    const startedAt = await processStartTime(tokens.managed.pid);
    if (typeof startedAt !== 'string' || (snapshot.identityRow
        && snapshot.identityRow.holder !== `${snapshot.owner?.holder}:${tokens.managed.pid}:${startedAt}`))
      throw failure('handover-predecessor-unverified', 'The existing loopback process identity could not be verified.');
    if (!await verifyReportCallerTokens({ port, roster: store.identity(), pid: tokens.managed.pid, tokens }))
      throw failure('handover-caller-tokens-unverified', 'The existing listener rejected the handover credentials.');
    store.setIntakeSealed(true, { binding, predecessor: { holder: snapshot.owner?.holder ?? null,
      pid: tokens.managed.pid, startedAt, port, fingerprint: handoverTokenFingerprint(tokens) } });
    return { phase: store.monitorHandover().phase };
  }
  if (action === 'status') {
    return { phase: stage?.phase ?? (store.intakeSealed() ? 'sealed' : 'open'),
      ...(stage?.holder ? { holder: stage.holder } : {}) };
  }
  if (action === 'start') {
    if (!store.intakeSealed()) throw failure('handover-not-sealed', 'Seal intake before handing over the monitor.');
    if (!stage?.predecessor) throw failure('handover-predecessor-unverified', 'Seal intake with a verified predecessor before starting handover.');
    const configuredPort = reportPort(config);
    if (configuredPort && stage?.predecessor && configuredPort !== stage.predecessor.port)
      throw failure('handover-binding-changed', 'The configured loopback port changed during handover.');
    const snapshot = monitorLeases(store);
    if (!await predecessorGone(snapshot, stage)) {
      if (stage?.holder && stage.holder === snapshot.live.owner?.holder)
        return { phase: stage.phase, holder: stage.holder };
      throw failure('handover-predecessor-present', 'The previous monitor has not been proven to have exited.');
    }
    if (stage?.phase === 'sealed' && stage.predecessor) {
      const health = await readReportStatus({ port: stage.predecessor.port, expectedRoster: store.identity() });
      if (health.ready || health.reason?.code === 'report-service-foreign-roster')
        throw failure('handover-predecessor-present', 'The previous loopback port is still serving requests.');
    }
    const holder = `monitor-${randomUUID()}`;
    const prior = { [MONITOR_LEASE]: snapshot.owner, [MONITOR_READY_LEASE]: snapshot.ready,
      [MONITOR_PROCESS_LEASE]: snapshot.identityRow };
    store.claimMonitorHandover(binding, holder, prior, 30000);
    try { await monitorSpawn(config.configFile, holder, config); }
    catch (error) { store.releaseLease(MONITOR_LEASE, holder); throw error; }
    return { phase: 'claimed', holder };
  }
  if (action === 'open') {
    if (!store.intakeSealed()) return { phase: 'open' };
    if (stage?.phase !== 'verified')
      throw failure('handover-not-verified', 'The replacement monitor has not verified its handover.');
    const configuredPort = reportPort(config);
    if ((configuredPort && configuredPort !== stage.port) || (stage.predecessor && stage.predecessor.port !== stage.port)
        || !Number.isInteger(stage.port) || stage.port <= 0)
      throw failure('handover-binding-changed', 'The configured loopback port changed during handover.');
    const status = await readReportStatus({ port: stage.port, expectedRoster: store.identity(), requireManagement: true });
    const monitor = await monitorState(store);
    if (!status.ready || status.health.intakeSealing !== true || !monitor.alive || monitor.holder !== stage.holder)
      throw failure('handover-not-verified', 'The verified replacement monitor is unavailable.');
    const tokens = await recordedCallerTokens(config, store);
    const verifiedPid = Number(stage.processHolder.split(':').at(-2));
    if ([tokens.desktop, tokens.managed].some(token => token.pid !== verifiedPid || token.port !== stage.port)
        || stage.predecessor?.fingerprint !== handoverTokenFingerprint(tokens)
        || !await verifyReportCallerTokens({ port: stage.port, roster: store.identity(), pid: verifiedPid, tokens }))
      throw failure('handover-caller-tokens-unverified', 'The replacement loopback credentials no longer match the verified handover.');
    return store.openIntakeForMonitor(binding, stage.holder, stage.processHolder, stage.port, stage.predecessor.fingerprint);
  }
  throw failure('invalid-arguments', 'Monitor handover action must be seal, status, start, or open.');
}
