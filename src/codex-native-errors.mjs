/** An explicit timeout, distinct from a missing renderer, rejection or unverified identity. */
export function isCodexTransientTimeout(error) {
  return error?.code === 'codex-native-rpc-timeout' || error?.code === 'codex-native-rpc-response-timeout'
    || (error?.code === 'codex-native-rpc-unavailable' && error.discoveryReason === 'timeout');
}

/** Tag a timeout only at a boundary that proves no native cleanup write was sent. */
export function codexCleanupPreflightError(error) {
  if (!isCodexTransientTimeout(error) || error.uncertain === true || error.terminal === true) return error;
  return Object.assign(new Error(error.message, { cause: error }), error, { cleanupNotSent: true });
}
