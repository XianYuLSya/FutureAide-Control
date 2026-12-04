export const DEFAULT_TIMEOUT_TIERS = Object.freeze({ low: 30, medium: 120, max: 0 });

const minuteMs = 60_000;

function invalidTimeout(message) {
  return Object.assign(new Error(message), { code: 'invalid-timeout' });
}

export function normalizeTimeoutTiers(value) {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw invalidTimeout('timeoutTiers must be an object with low, medium or max settings.');
  }
  for (const [tier, minutes] of Object.entries(value)) {
    if (!Object.hasOwn(DEFAULT_TIMEOUT_TIERS, tier)
        || (minutes !== null && !(Number.isSafeInteger(minutes) && minutes >= 0))) {
      throw invalidTimeout('Set each timeout tier to a non-negative whole number of minutes or null.');
    }
  }
  return value;
}

function milliseconds(value, multiplier, field) {
  const result = value * multiplier;
  if (!Number.isFinite(result) || result < 0 || typeof value !== 'number') {
    throw invalidTimeout(field + ' must be a non-negative finite number.');
  }
  return result === 0 ? 0 : Math.max(1, Math.round(result));
}

export function resolveTurnTimeoutMs({ timeout, timeoutMinutes, timeoutMs, config = {} } = {}) {
  const behavior = config?.behavior ?? config ?? {};
  if (timeout === undefined) {
    const ms = timeoutMs ?? (timeoutMinutes == null ? behavior.turnTimeoutMs : undefined);
    if (ms != null) return milliseconds(ms, 1, 'timeoutMs');
    const minutes = timeoutMinutes ?? behavior.turnTimeoutMinutes;
    if (minutes != null) return milliseconds(minutes, minuteMs, 'timeoutMinutes');
    timeout = 'low';
  }
  if (typeof timeout === 'string' && Object.hasOwn(DEFAULT_TIMEOUT_TIERS, timeout)) {
    const tiers = behavior.timeoutTiers ?? {};
    const minutes = Object.hasOwn(tiers, timeout) ? tiers[timeout] : DEFAULT_TIMEOUT_TIERS[timeout];
    return milliseconds(minutes ?? 0, minuteMs, 'timeout tier');
  }
  if (!Number.isSafeInteger(timeout) || timeout <= 0) {
    throw invalidTimeout('Use low, medium, max or a positive whole number of minutes for timeout.');
  }
  return timeout * minuteMs;
}

export function hasTurnTimeout({ timeout, timeoutMinutes, timeoutMs } = {}) {
  return timeout !== undefined || timeoutMinutes != null || timeoutMs != null;
}

/** Capture the requested value and the effective duration for later CLI turns. */
export function turnTimeoutFields(record, input, config) {
  const previous = record?.turnTimeoutMs != null || record?.turnTimeoutMinutes != null ? record : record?.task;
  const explicit = hasTurnTimeout(input);
  const turnTimeoutMs = explicit ? resolveTurnTimeoutMs({ ...input, config })
    : resolveTurnTimeoutMs({ timeoutMs: previous?.turnTimeoutMs, timeoutMinutes: previous?.turnTimeoutMinutes, config });
  return {
    timeout: explicit ? input.timeout ?? (turnTimeoutMs / minuteMs || 'max')
      : previous?.timeout ?? (previous ? turnTimeoutMs / minuteMs || 'max' : 'low'),
    turnTimeoutMs,
    turnTimeoutMinutes: turnTimeoutMs / minuteMs,
  };
}
