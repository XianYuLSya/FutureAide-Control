import { setTimeout as sleep } from 'node:timers/promises';
import { McpError, ListToolsResultSchema } from '@modelcontextprotocol/sdk/types.js';

export const discoveryUnavailable = () => new McpError(-32002,
  'Tool discovery is temporarily unavailable. Retry tools/list.', { retryable: true });

export function verifiedTools(tools) {
  return tools?.length && ListToolsResultSchema.safeParse({ tools }).success ? tools : undefined;
}

export function untilAborted(signal, operation) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => {
      signal.removeEventListener('abort', abort);
      reject(signal.reason);
    };
    signal.addEventListener('abort', abort, { once: true });
    Promise.resolve().then(() => {
      signal.throwIfAborted();
      return operation();
    }).then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

export function discoveryBudget(ms, ...signals) {
  const controller = new AbortController();
  const deadline = performance.now() + Math.max(1, ms);
  const timer = setTimeout(() => controller.abort(discoveryUnavailable()), Math.max(1, ms));
  const signal = AbortSignal.any([controller.signal, ...signals.filter(Boolean)]);
  return { signal, remaining: () => Math.max(1, Math.ceil(deadline - performance.now())),
    close() { clearTimeout(timer); controller.abort(); } };
}

export async function idleCleanupEnabled(load, configPath) {
  const budget = discoveryBudget(1000);
  try {
    const config = await untilAborted(budget.signal, () => load(configPath));
    return config?.idleSessionCleanup !== false;
  } catch { return true; }
  finally { budget.close(); }
}

// A host cancellation only releases its own waiter. The last waiter aborts the
// shared I/O, even when an implementation of a probe is still returning.
export function shareDiscovery() {
  const pending = new Map();
  return async (key, waiter, operation) => {
    waiter.signal.throwIfAborted();
    let flight = pending.get(key);
    if (!flight) {
      const controller = new AbortController();
      const waiters = new Set();
      const remaining = () => Math.max(1, ...Array.from(waiters, budget => budget.remaining()));
      flight = { controller, waiters, result: untilAborted(controller.signal,
        () => operation({ signal: controller.signal, remaining })) };
      pending.set(key, flight);
    }
    flight.waiters.add(waiter);
    try { return await untilAborted(waiter.signal, () => flight.result); }
    finally {
      flight.waiters.delete(waiter);
      if (!flight.waiters.size) {
        pending.delete(key);
        flight.controller.abort();
      }
    }
  };
}

export async function pollDiscovery(probe, budget, pollMs) {
  for (;;) {
    const result = await untilAborted(budget.signal, probe);
    if (result) return result;
    await sleep(Math.min(pollMs, budget.remaining()), undefined, { signal: budget.signal });
  }
}

// One bounded read-only observation for the connection's current discovery scope.
export function observeDiscovery({ signal, pollMs, notify }) {
  let active;
  const stop = () => { active?.budget.close(); active = undefined; };
  const start = (key, probe) => {
    if (signal.aborted || active?.key === key) return;
    stop();
    const budget = discoveryBudget(30_000, signal);
    const observation = { key, budget };
    active = observation;
    const observe = async () => {
      await sleep(Math.max(500, pollMs), undefined, { signal: budget.signal, ref: false });
      return pollDiscovery(async () => {
        const attempt = discoveryBudget(Math.min(1500, budget.remaining()), budget.signal);
        try { return await untilAborted(attempt.signal, () => probe(attempt)); }
        catch { budget.signal.throwIfAborted(); }
        finally { attempt.close(); }
      }, budget, Math.max(500, pollMs));
    };
    void observe().then(result => {
      if (!budget.signal.aborted) return notify(result);
    }).catch(() => {}).finally(() => {
      budget.close();
      if (active === observation) active = undefined;
    });
  };
  return { start, stop };
}
