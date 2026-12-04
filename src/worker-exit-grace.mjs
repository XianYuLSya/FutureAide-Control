import { open } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';

const EXIT_GRACE_MS = 5000;
export const CALLBACK_EXIT_GRACE_MS = 350;
const READ_CHUNK = 1024 * 1024;
const STAT_BACKOFF_MS = 120;
const MAX_STAT_BACKOFF_MS = 480;

export function createWorkerExitGrace() {
  let deadline = Infinity;
  let completed;
  return {
    accept(state) {
      if (completed) return;
      deadline = performance.now() + EXIT_GRACE_MS;
      // Keep the accepted result if later shutdown output reports an error.
      completed = structuredClone(state);
    },
    get completed() { return completed; },
    get remainingMs() { return deadline - performance.now(); },
  };
}

export function createWorkerStdoutReader(filename, {
  state, exitGrace, applyLine, isSuccessfulResult, onLine,
}, options) {
  let offset = 0;
  let pending = Buffer.alloc(0);
  let handle;
  let statBackoff = 0;
  let nextStatAt = 0;
  let resultNeedsTerminator = false;
  const fold = line => {
    const blank = line === '' || line === '\r';
    if (resultNeedsTerminator) {
      resultNeedsTerminator = false;
      if (blank) return 0;
    }
    if (!line.trim()) {
      if (blank) {
        applyLine.onBlankLine?.(state, line);
        options?.onBlankLine?.();
      } else {
        applyLine.onWhitespaceLine?.(state, line);
      }
      return 0;
    }
    const { kind } = applyLine(state, line);
    if (isSuccessfulResult(kind, state)) exitGrace.accept(state);
    onLine?.(line, kind);
    return 1;
  };
  const close = async () => {
    if (handle) {
      await handle.close().catch(() => undefined);
      handle = undefined;
    }
  };
  const drain = async ({ final = false, force = false } = {}) => {
    if (!final && !force && performance.now() < nextStatAt) return 0;
    handle ??= await open(filename, 'r');
    let applied = 0;
    const previousOffset = offset;
    while (final || exitGrace.remainingMs > 0) {
      const info = await handle.stat();
      if (info.size <= offset) {
        if (!final && offset === previousOffset) {
          statBackoff = Math.min(statBackoff ? statBackoff * 2 : STAT_BACKOFF_MS, MAX_STAT_BACKOFF_MS);
          nextStatAt = performance.now() + statBackoff;
        }
        break;
      }
      const chunk = Buffer.alloc(Math.min(info.size - offset, READ_CHUNK));
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, offset);
      if (!bytesRead) break;
      offset += bytesRead;
      statBackoff = 0;
      nextStatAt = 0;
      pending = Buffer.concat([pending, chunk.subarray(0, bytesRead)]);
      for (;;) {
        const lineBreak = pending.indexOf(0x0a);
        if (lineBreak < 0) break;
        const line = pending.subarray(0, lineBreak).toString('utf8');
        pending = pending.subarray(lineBreak + 1);
        applied += fold(line);
      }
    }
    if (pending.length && (final || (offset !== previousOffset && !exitGrace.completed))) {
      const line = pending.toString('utf8');
      // A live tail can be an incomplete frame. Probe new bytes on a copy so only
      // a successful result is consumed before a newline or EOF arrives.
      let consume = final;
      if (!consume && line.trimEnd().endsWith('}') && applyLine.canReadLiveLine?.(state, line) !== false) {
        const trial = structuredClone(state);
        const { kind } = applyLine(trial, line);
        consume = isSuccessfulResult(kind, trial);
      }
      if (consume) {
        pending = Buffer.alloc(0);
        applied += fold(line);
        resultNeedsTerminator = !final;
      }
    }
    if (final) await close();
    return applied;
  };
  drain.close = close;
  return drain;
}

export async function confirmTurnCage(killCage, options) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const proof = await Promise.resolve().then(() => killCage(options)).catch(() => undefined);
    if (proof?.ok === true) return true;
    if (attempt < 2) await delay(100);
  }
  return false;
}

export async function finishWorkerExitGrace({ child, publish, killCage, cageOptions, closeAll }) {
  try {
    return await publish();
  } finally {
    try {
      const stopped = await confirmTurnCage(() => killCage({
        ...cageOptions(),
        pids: child.exitCode == null && child.signalCode == null ? [child.pid] : [],
      }));
      if (!stopped) throw new Error('Completed turn process cage cleanup could not be confirmed.');
    } finally {
      child.stdin?.destroy();
      await closeAll();
    }
  }
}
