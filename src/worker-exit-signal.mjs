export function watchWorkerExit(child, sleep, onExit) {
  let result = null;
  let wake;
  const settle = value => {
    if (result) return;
    result = value;
    wake?.(value);
  };
  const exited = code => {
    onExit?.();
    settle({ code: code ?? null });
  };
  const failed = error => settle({ code: null, spawnError: error });
  child.once('exit', exited);
  child.once('error', failed);

  return {
    get result() { return result; },
    async wait(ms) {
      if (result) return result;
      const timer = new AbortController();
      // Only the current poll is reachable from the child listeners.
      const exit = new Promise(resolve => { wake = resolve; });
      try {
        return await Promise.race([exit, sleep(ms, undefined, { signal: timer.signal }).then(() => null)]);
      } finally {
        wake = undefined;
        timer.abort();
      }
    },
    [Symbol.dispose]() {
      child.off('exit', exited);
      child.off('error', failed);
    },
  };
}
