const retrySerially = Symbol('retry before kick writes');

class RecordedKick {
  constructor(result) {
    this.result = result;
  }
}

function kickPlan(identity, snapshot) {
  if (Object.hasOwn(snapshot, 'result')) throw new RecordedKick(snapshot.result);
  return {
    members: new Set([identity.agentId, ...snapshot.members]),
    commonDirs: new Set(snapshot.commonDirs.map(directory => process.platform === 'win32' ? directory.toLowerCase() : directory)),
    topology: snapshot.topology,
    verified: snapshot.verified === true && snapshot.commonDirs.length > 0,
  };
}

const overlaps = (left, right) => [...left].some(value => right.has(value));
const sameSet = (left, right) => left.size === right.size && [...left].every(value => right.has(value));

function independent(left, right) {
  return left.verified && right.verified
    && !overlaps(left.members, right.members) && !overlaps(left.commonDirs, right.commonDirs);
}

function unchanged(left, right) {
  return left.verified === right.verified
    && left.topology === right.topology && sameSet(left.members, right.members) && sameSet(left.commonDirs, right.commonDirs);
}

// Resolve input names only once. From then on, callbacks take the original
// identity, including when a previous exit promoted or removed that member.
export async function batchKick(names, { resolve, inspect, execute, onError }) {
  const byName = new Map();
  const byAgent = new Map();
  for (const [index, name] of names.entries()) {
    if (byName.has(name)) continue;
    try {
      const identity = Object.freeze({ ...(await resolve(name, index)) });
      if (!byAgent.has(identity.agentId)) byAgent.set(identity.agentId, { identity, name, index });
      byName.set(name, byAgent.get(identity.agentId));
    } catch (error) {
      byName.set(name, { result: await onError(error, name, index) });
    }
  }

  const readPlan = async item => kickPlan(item.identity, await inspect(item.identity));
  const settle = async (item, error) => {
    if (error === retrySerially) return false;
    item.result = error instanceof RecordedKick ? error.result : await onError(error, item.name, item.index);
    return true;
  };

  const run = async (item, verify, admitted) => {
    try {
      item.result = await execute(item.identity, {
        name: item.name,
        index: item.index,
        // Called under the original lock, before reserving a single exit or
        // writing anything. A rejected check must unwind that attempt.
        check: async (snapshot, reserve) => {
          const live = snapshot === undefined ? await readPlan(item) : kickPlan(item.identity, snapshot);
          await verify?.(live);
          let reservation;
          try {
            reservation = reserve?.();
          } catch (error) {
            if (error.code === 'worktree-binding-changed' && !item.readmission) throw retrySerially;
            throw error;
          }
          admitted?.();
          return reservation;
        },
      });
      return true;
    } catch (error) {
      return settle(item, error);
    }
  };

  const pending = [...byAgent.values()];
  for (const item of pending) {
    try { item.plan = await readPlan(item); }
    catch { item.plan = null; } // Recheck this result when the item reaches the head.
  }

  let serial = false;
  while (pending.length) {
    const first = pending.shift();
    let firstPlan;
    try {
      firstPlan = await readPlan(first);
    } catch (error) {
      await settle(first, error);
      continue;
    }

    if (!first.plan || !unchanged(first.plan, firstPlan)) serial = true;
    const ahead = [first];
    let peer;
    if (!serial && firstPlan.verified) {
      for (const [index, item] of pending.entries()) {
        if (!item.plan?.verified) break;
        if (ahead.every(earlier => independent(earlier.plan, item.plan))) {
          peer = { item, index };
          break;
        }
        ahead.push(item);
      }
    }
    if (!peer) {
      const complete = await run(first, live => {
        if (!unchanged(firstPlan, live)) serial = true;
      });
      if (!complete) {
        first.readmission = true;
        pending.unshift(first);
        serial = true;
      }
      continue;
    }

    // Start the peer only after the head has confirmed its write set. The
    // head's check never waits for the peer or for any of its locks.
    const armed = Promise.withResolvers();
    const firstDone = run(first, live => {
      if (!unchanged(firstPlan, live)) throw retrySerially;
    }, () => armed.resolve(true)).finally(() => armed.resolve(false));

    if (!await armed.promise) {
      if (!await firstDone) {
        first.readmission = true;
        pending.unshift(first);
        serial = true;
      }
      continue;
    }

    const peerDone = run(peer.item, async live => {
      if (!unchanged(peer.item.plan, live)) throw retrySerially;
      // Entries skipped to reach the peer can also have gained dependencies.
      for (const earlier of ahead.slice(1)) {
        let previous;
        try { previous = await readPlan(earlier); }
        catch { throw retrySerially; }
        if (!unchanged(earlier.plan, previous)) throw retrySerially;
      }
    });
    const [, complete] = await Promise.all([firstDone, peerDone]);
    if (complete) pending.splice(peer.index, 1);
    else {
      peer.item.readmission = true;
      serial = true;
    }
  }

  return { items: names.map(name => byName.get(name).result) };
}
