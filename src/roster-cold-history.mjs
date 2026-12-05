import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';

const phaseKey = 'cold-history-v1';
const cursorKey = 'cold-history-v1-cursor';
const outer = 'snapshots';
const pageHint = Symbol('archive page');
const current = '';
const legacyIndexes = `
  CREATE INDEX IF NOT EXISTS agents_parent ON agents(json_extract(body,'$.parentAgentId'),name);
  CREATE INDEX IF NOT EXISTS agents_lifecycle ON agents(
    json_extract(body,'$.sessionId'),json_extract(body,'$.state'),json_extract(body,'$.closed'),
    json_extract(body,'$.callbackBlocked'),json_extract(body,'$.sleep'),json_extract(body,'$.task.taskId'),
    json_extract(body,'$.task.reports'),json_extract(body,'$.task.cancelRequested'),
    json_extract(body,'$.task.cancelVerified'),json_extract(body,'$.task.cancelTreeSettled'),id,owner,name)`;

function init(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS roster_cold_values (
      hash TEXT PRIMARY KEY, body TEXT NOT NULL) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS roster_cold_refs (
      agent TEXT NOT NULL, round TEXT NOT NULL, task TEXT NOT NULL, slot TEXT NOT NULL, hash TEXT NOT NULL,
      PRIMARY KEY(agent,round,slot)) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS roster_cold_hash ON roster_cold_refs(hash);
    CREATE TRIGGER IF NOT EXISTS roster_cold_release AFTER DELETE ON roster_cold_refs BEGIN
      DELETE FROM roster_cold_values WHERE hash=OLD.hash AND NOT EXISTS (
        SELECT 1 FROM roster_cold_refs WHERE hash=OLD.hash);
    END;
    CREATE TRIGGER IF NOT EXISTS roster_cold_remove_agent AFTER DELETE ON agents BEGIN
      DELETE FROM roster_cold_refs WHERE agent=OLD.id AND round='';
    END;
    CREATE TRIGGER IF NOT EXISTS roster_cold_remove_round AFTER DELETE ON agent_history BEGIN
      DELETE FROM roster_cold_refs WHERE agent=OLD.agent AND round=CAST(OLD.seq AS TEXT);
    END`);
}

function phase(db) {
  return db.prepare('SELECT value FROM schema_meta WHERE key=?').get(phaseKey)?.value ?? 'legacy';
}

export function ensureLegacyIndexes(db) {
  if (phase(db) !== 'legacy' || db.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE name IN ('agents_parent','agents_lifecycle')").get().n === 2) return;
  db.exec('BEGIN IMMEDIATE');
  try {
    if (phase(db) === 'legacy') db.exec(legacyIndexes);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

// The row's primary key scopes every position. Business IDs survive reordering.
// Repeated IDs get their occurrence number. Anonymous items use their version's index.
function* positions(array, identity) {
  const seen = new Map();
  if (!Array.isArray(array)) return;
  for (const [index, value] of array.entries()) {
    if (!value || typeof value !== 'object') continue;
    const id = identity(value);
    const key = JSON.stringify(id ?? { index });
    const occurrence = seen.get(key) ?? 0;
    seen.set(key, occurrence + 1);
    yield { value, index, key: JSON.stringify([key, occurrence]) };
  }
}

const nodes = values => positions(values, n => n.sessionId ?? n.nativeSessionId ?? n.id);
const snapshots = values => positions(values, s => s.agentId == null && s.taskId == null
  ? undefined : [s.agentId ?? null, s.taskId ?? null]);
const nodeSlot = (prefix, key) => prefix + '/' + key;
const parts = (value, round) => round === current
  ? { task: value.task, observation: value.observation } : { task: value, observation: value };

function readRefs(db, agent, round) {
  return new Map(db.prepare('SELECT slot,hash,task FROM roster_cold_refs WHERE agent=? AND round=?')
    .all(agent, round).map(row => [row.slot, row]));
}

function readValue(db, hash) {
  const row = db.prepare('SELECT body FROM roster_cold_values WHERE hash=?').get(hash);
  if (!row) throw new Error('Missing roster cold history value: ' + hash);
  return JSON.parse(row.body);
}

function storeValue(db, value) {
  const body = JSON.stringify(value);
  const hash = createHash('sha256').update(body).digest('hex');
  const existing = db.prepare('SELECT body FROM roster_cold_values WHERE hash=?').get(hash);
  if (existing) {
    if (existing.body !== body) throw new Error('Roster cold history digest collision.');
  } else db.prepare('INSERT INTO roster_cold_values(hash,body) VALUES(?,?)').run(hash, body);
  return hash;
}

function unpackNodes(db, list, refs, prefix, topology = false, source) {
  for (const { value, key } of nodes(list)) {
    const hash = refs.get(nodeSlot(prefix, key))?.hash;
    if (topology) {
      if (hash || value.archivedHistory != null) {
        value[pageHint] = hash ? { ...source, slot: nodeSlot(prefix, key), hash } : { page: value.archivedHistory };
      }
      delete value.archivedHistory;
    } else if (hash && value.archivedHistory === null) value.archivedHistory = readValue(db, hash);
  }
}

function unpackSnapshots(db, task, refs, topology = false, source) {
  if (!task) return;
  if (refs.has(outer) && task.childSnapshots === null) task.childSnapshots = readValue(db, refs.get(outer).hash);
  for (const { value, key } of snapshots(task.childSnapshots)) unpackNodes(db, value.nodes, refs, 'child/' + key, topology, source);
}

function unpack(db, value, round, refs) {
  const { task, observation } = parts(value, round);
  unpackSnapshots(db, task, refs);
  unpackNodes(db, observation?.tree?.nodes, refs, 'observation');
  return value;
}

// Also used by read-only cleanup connections, including a frozen roster with no schema_meta.
export function originalRosterBody(db, table, row) {
  if (!['agents', 'agent_history'].includes(table)) throw new TypeError('Unknown roster body table.');
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='roster_cold_refs'").get()) return row.body;
  const round = table === 'agents' ? current : String(row.seq);
  const refs = readRefs(db, table === 'agents' ? row.id : row.agent, round);
  if (!refs.size) return row.body;
  return JSON.stringify(unpack(db, JSON.parse(row.body), round, refs));
}

function syncRefs(db, agent, round, task, before, after) {
  const replaced = new Set();
  for (const [slot, hash] of after) {
    const previous = before.get(slot);
    if (previous?.hash === hash && previous.task === task) continue;
    db.prepare(`INSERT INTO roster_cold_refs(agent,round,slot,task,hash) VALUES (?,?,?,?,?)
      ON CONFLICT(agent,round,slot) DO UPDATE SET task=excluded.task,hash=excluded.hash`)
      .run(agent, round, slot, task, hash);
    if (previous && previous.hash !== hash) replaced.add(previous.hash);
  }
  for (const slot of before.keys()) {
    if (!after.has(slot)) db.prepare('DELETE FROM roster_cold_refs WHERE agent=? AND round=? AND slot=?')
      .run(agent, round, slot);
  }
  for (const hash of replaced) db.prepare(`DELETE FROM roster_cold_values WHERE hash=?1
    AND NOT EXISTS (SELECT 1 FROM roster_cold_refs WHERE hash=?1)`).run(hash);
}

// A child can be archived again after observe() releases its read transaction.
function resolveHint(db, hint) {
  if (!hint?.hash) return hint?.page == null ? undefined : { page: hint.page };
  const ref = db.prepare(`SELECT hash FROM roster_cold_refs WHERE agent=? AND round='' AND task=? AND slot=?`)
    .get(hint.agent, hint.task, hint.slot);
  if (ref) return ref;
  // On rollback the source page may already be inline and its blob reclaimed.
  const row = db.prepare(`SELECT json_extract(body,'$.task.childSnapshots') AS snapshots FROM agents
    WHERE id=? AND json_extract(body,'$.task.taskId') IS ? AND json_type(body,'$.task.childSnapshots')='array'`)
    .get(hint.agent, JSON.parse(hint.task));
  for (const child of snapshots(row && JSON.parse(row.snapshots))) {
    for (const node of nodes(child.value.nodes)) {
      if (nodeSlot('child/' + child.key, node.key) === hint.slot) return { page: node.value.archivedHistory };
    }
  }
}

function pack(db, value, round, before, { keepSnapshots = false, hints, previous } = {}) {
  const { task, observation } = parts(value, round);
  const taskKey = JSON.stringify(task?.taskId ?? null);
  const after = new Map();
  const matching = slot => before.get(slot)?.task === taskKey ? before.get(slot).hash : undefined;
  const pages = (list, prefix, source, oldNodes, preserve) => {
    const old = new Map([...nodes(oldNodes)].map(({ key, value }) => [key, value.archivedHistory]));
    for (const { value: node, key, index } of nodes(list)) {
      const slot = nodeSlot(prefix, key);
      const hint = resolveHint(db, source?.[index]?.[pageHint]);
      let hash;
      if (node.archivedHistory != null) hash = storeValue(db, node.archivedHistory);
      else if (hint?.hash) hash = hint.hash;
      else if (hint?.page != null) hash = storeValue(db, hint.page);
      else if (preserve && (node.archivedHistory === null || node.archived)) {
        hash = matching(slot);
        if (!hash && old.get(key) != null) hash = storeValue(db, old.get(key));
      }
      if (hash) {
        node.archivedHistory = null;
        after.set(slot, hash);
      }
    }
  };
  if (task && matching(outer) && (keepSnapshots || task.childSnapshots === null)) {
    task.childSnapshots = null;
    for (const [slot, ref] of before) {
      if (slot === outer || slot.startsWith('child/')) after.set(slot, ref.hash);
    }
  } else if (task?.childSnapshots != null) {
    for (const { value: child, key } of snapshots(task.childSnapshots)) pages(child.nodes, 'child/' + key);
    after.set(outer, storeValue(db, task.childSnapshots));
    task.childSnapshots = null;
  }
  pages(observation?.tree?.nodes, 'observation', hints, previous, true);
  return { after, taskKey };
}

// Rollback can finish while a client still holds a thin record. Match immutable
// node identities in the current task to preserve its pages on that later save.
function restoreInlinePages(db, value, old, hints) {
  if (value.task?.taskId !== old?.task?.taskId) old = undefined;
  const prior = new Map([...nodes(old?.observation?.tree?.nodes)].map(n => [n.key, n.value]));
  for (const { value: node, key, index } of nodes(value.observation?.tree?.nodes)) {
    if (node.archivedHistory != null) continue;
    const hint = resolveHint(db, hints?.[index]?.[pageHint]);
    const previousPage = prior.get(key)?.archivedHistory;
    if (hint?.page != null) node.archivedHistory = hint.page;
    else if (hint?.hash) node.archivedHistory = readValue(db, hint.hash);
    else if ((node.archivedHistory === null || node.archived) && previousPage != null) node.archivedHistory = previousPage;
  }
}

export function writeColdBody(db, agent, round, body, { previousBody, hints, keepSnapshots = false } = {}) {
  const mode = phase(db);
  if (mode === 'legacy') {
    if (round !== current || !hints?.some(n => n && (n[pageHint] || n.archivedHistory === null))) return body;
    const value = JSON.parse(body);
    restoreInlinePages(db, value, previousBody && JSON.parse(previousBody), hints);
    return JSON.stringify(value);
  }
  const value = JSON.parse(body);
  const before = readRefs(db, agent, round);
  const previous = previousBody && JSON.parse(previousBody);
  const sameTask = value.task?.taskId === previous?.task?.taskId;
  const { after, taskKey } = pack(db, value, round, before, {
    hints, keepSnapshots, previous: sameTask ? previous?.observation?.tree?.nodes : undefined,
  });
  if (mode === 'rolling-back') {
    const refs = new Map([...after].map(([slot, hash]) => [slot, { hash }]));
    unpack(db, value, round, refs);
    // Temporary values used to carry a new page into a legacy row are unreferenced.
    for (const hash of after.values()) {
      db.prepare('DELETE FROM roster_cold_values WHERE hash=?1 AND NOT EXISTS (SELECT 1 FROM roster_cold_refs WHERE hash=?1)').run(hash);
    }
    after.clear();
  }
  syncRefs(db, agent, round, taskKey, before, after);
  return JSON.stringify(value);
}

export function captureArchivedRound(db, agent, item, currentTask) {
  if (!item?.taskId || !currentTask && item.childSnapshots !== null && !item.tree?.nodes?.some(n => n?.archivedHistory === null)) return item;
  const row = db.prepare("SELECT id,body FROM agents WHERE id=? AND json_extract(body,'$.task.taskId')=?").get(agent, item.taskId);
  if (!row) return item;
  const current = JSON.parse(originalRosterBody(db, 'agents', row));
  const result = { ...item };
  if (Object.hasOwn(current.task, 'childSnapshots') && (currentTask || item.childSnapshots === null)) {
    result.childSnapshots = current.task.childSnapshots;
  }
  if (Array.isArray(item.tree?.nodes)) {
    const prior = new Map([...nodes(current.observation?.tree?.nodes)].map(n => [n.key, n.value]));
    const list = [...item.tree.nodes];
    for (const { index, value, key } of nodes(list)) {
      if (value.archivedHistory === null && prior.get(key)?.archivedHistory != null) list[index] = {
        ...value, archivedHistory: prior.get(key).archivedHistory,
      };
    }
    result.tree = { ...item.tree, nodes: list };
  }
  return result;
}

export function readTransaction(db, action) {
  if (db.isTransaction) return action();
  db.exec('BEGIN');
  try {
    const result = action();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function currentSnapshots(db, record, history) {
  return readTransaction(db, () => {
    let task = record?.task;
    if (!task || !Object.hasOwn(task, 'childSnapshots')) return [];
    let refs = new Map();
    if (task.childSnapshots == null && phase(db) !== 'legacy') {
      refs = readRefs(db, record.agentId, current);
      if (refs.get(outer)?.task !== JSON.stringify(task.taskId ?? null)) refs.clear();
    }
    if (task.childSnapshots == null && !refs.has(outer)) {
      // A cached thin reader can survive a rollback that just restored its array.
      const row = db.prepare(`SELECT json_extract(body,'$.task.childSnapshots') AS snapshots FROM agents
        WHERE id=? AND json_extract(body,'$.task.taskId') IS ? AND json_type(body,'$.task.childSnapshots')='array'`)
        .get(record.agentId, task.taskId ?? null);
      if (row) task = { ...task, childSnapshots: JSON.parse(row.snapshots) };
    }
    if (Array.isArray(task.childSnapshots) && !refs.size && history) return task.childSnapshots;
    const copy = { childSnapshots: Array.isArray(task.childSnapshots) ? task.childSnapshots.map(child =>
      Array.isArray(child?.nodes) ? { ...child, nodes: child.nodes.map(node => node && { ...node }) } : child) : null };
    unpackSnapshots(db, copy, refs, !history, { agent: record.agentId, task: JSON.stringify(task.taskId ?? null) });
    return Array.isArray(copy.childSnapshots) ? copy.childSnapshots : [];
  });
}

export function hasArchiveHints(list) {
  return Array.isArray(list) && list.some(n => n?.[pageHint]);
}

export function currentObservation(db, record) {
  return readTransaction(db, () => {
    const observation = record?.observation;
    const list = observation?.tree?.nodes;
    if (!Array.isArray(list) || !list.some(n => n && (n.archivedHistory === null || n[pageHint]))) return observation;
    const copy = { ...observation, tree: { ...observation.tree, nodes: list.map(n => n && { ...n }) } };
    const row = db.prepare('SELECT body FROM agents WHERE id=? AND json_extract(body,\'$.task.taskId\') IS ?')
      .get(record.agentId, record.task?.taskId ?? null);
    if (row) {
      const refs = phase(db) === 'legacy' ? new Map() : readRefs(db, record.agentId, current);
      unpackNodes(db, copy.tree.nodes, refs, 'observation');
      restoreInlinePages(db, { task: record.task, observation: copy }, JSON.parse(row.body), list);
    }
    return copy;
  });
}

function nextRow(db, cursor) {
  const live = cursor.table === 'agents';
  const from = live ? 'SELECT id,body FROM agents' : 'SELECT agent,seq,body FROM agent_history';
  const order = live ? ' ORDER BY id LIMIT 1' : ' ORDER BY agent,seq LIMIT 1';
  if (cursor.agent === undefined) return db.prepare(from + order).get();
  return live ? db.prepare(from + ' WHERE id>?' + order).get(cursor.agent)
    : db.prepare(from + ' WHERE (agent,seq)>(?,?)' + order).get(cursor.agent, cursor.seq);
}

// Each durable cursor identifies the last committed primary key. Writers pick their
// format inside the same SQLite write lock, including new rows behind the cursor.
export function migrateColdHistory(db, enabled, { maxRows = Infinity } = {}) {
  if (typeof enabled !== 'boolean') throw new TypeError('Expected a boolean cold-history mode.');
  if (!(maxRows === Infinity || Number.isSafeInteger(maxRows) && maxRows >= 0)) throw new TypeError('Invalid migration batch size.');
  const work = enabled ? 'activating' : 'rolling-back';
  const done = enabled ? 'active' : 'legacy';
  const result = { complete: false, scanned: 0, rewritten: 0, preservedLegacy: 0, maxTransactionMs: 0 };
  const put = db.prepare('INSERT INTO schema_meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value');
  const busy = db.prepare('PRAGMA busy_timeout').get().timeout;
  const transaction = action => {
    const start = performance.now();
    db.exec('BEGIN IMMEDIATE');
    try {
      const value = action();
      if (performance.now() - start >= 15000) throw Object.assign(new Error('Migration lock budget exhausted.'), { code: 'cold-history-busy' });
      db.exec('COMMIT');
      return value;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    } finally { result.maxTransactionMs = Math.max(result.maxTransactionMs, performance.now() - start); }
  };
  try {
    db.exec('PRAGMA busy_timeout=500');
    if (phase(db) !== done) transaction(() => {
      const state = phase(db);
      if (state === work || state === done) return;
      init(db);
      if (enabled) db.exec('DROP INDEX IF EXISTS agents_parent; DROP INDEX IF EXISTS agents_lifecycle');
      put.run(phaseKey, work);
      put.run(cursorKey, JSON.stringify({ table: 'agents' }));
    });
    while (result.scanned < maxRows && phase(db) === work) transaction(() => {
      if (phase(db) !== work) return;
      const cursor = JSON.parse(db.prepare('SELECT value FROM schema_meta WHERE key=?').get(cursorKey).value);
      const live = cursor.table === 'agents';
      const row = nextRow(db, cursor);
      if (!row) {
        if (live) put.run(cursorKey, JSON.stringify({ table: 'agent_history', verify: cursor.verify }));
        else if (!cursor.verify) put.run(cursorKey, JSON.stringify({ table: 'agents', verify: true }));
        else {
          if (!enabled) db.exec(legacyIndexes);
          put.run(phaseKey, done);
          db.prepare('DELETE FROM schema_meta WHERE key=?').run(cursorKey);
        }
        return;
      }
      const agent = live ? row.id : row.agent;
      const round = live ? current : String(row.seq);
      const before = readRefs(db, agent, round);
      const value = JSON.parse(row.body);
      let body = row.body;
      const { task, observation } = parts(value, round);
      const needsSplit = task?.childSnapshots != null || (Array.isArray(observation?.tree?.nodes)
        && observation.tree.nodes.some(node => node?.archivedHistory != null));
      if (enabled && needsSplit && JSON.stringify(value) !== row.body) {
        if (!cursor.verify) result.preservedLegacy++;
      } else if (enabled && needsSplit) {
        const { after, taskKey } = pack(db, value, round, before);
        if (after.size) {
          body = JSON.stringify(value);
          const roundTrip = unpack(db, JSON.parse(body), round, new Map([...after].map(([slot, hash]) => [slot, { hash }])));
          const original = before.size ? originalRosterBody(db, cursor.table, row) : row.body;
          if (!Buffer.from(JSON.stringify(roundTrip)).equals(Buffer.from(original))) throw new Error('Roster migration failed UTF-8 round trip.');
          syncRefs(db, agent, round, taskKey, before, after);
        }
      } else if (!enabled && before.size) {
        body = JSON.stringify(unpack(db, value, round, before));
        syncRefs(db, agent, round, '', before, new Map());
      }
      if (body !== row.body) {
        if (live) db.prepare('UPDATE agents SET body=? WHERE id=?').run(body, agent);
        else db.prepare('UPDATE agent_history SET body=? WHERE agent=? AND seq=?').run(body, agent, row.seq);
        result.rewritten++;
      }
      put.run(cursorKey, JSON.stringify({ table: cursor.table, agent, seq: row.seq, verify: cursor.verify }));
      result.scanned++;
    });
    result.complete = phase(db) === done;
    const checkpoint = db.prepare('PRAGMA wal_checkpoint(PASSIVE)').get();
    result.checkpointDeferred = Boolean(checkpoint.busy || checkpoint.log > checkpoint.checkpointed);
  } catch (error) {
    if (error.code !== 'cold-history-busy' && ![5, 6].includes(error.errcode & 255)) throw error;
    result.deferred = 'database-busy';
  } finally { db.exec('PRAGMA busy_timeout=' + busy); }
  return result;
}
