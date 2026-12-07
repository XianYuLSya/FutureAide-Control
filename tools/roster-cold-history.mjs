import { statSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { RosterStore } from '../src/roster-store.mjs';

const [action, file, batch, ...extra] = process.argv.slice(2);
if (!['activate', 'rollback'].includes(action) || !file || !path.isAbsolute(file) || extra.length
    || (batch !== undefined && !/^[1-9]\d*$/.test(batch))) {
  throw new Error('Usage: node tools/roster-cold-history.mjs activate|rollback ABSOLUTE_ROSTER_FILE [ROWS]');
}
if (!statSync(file).isFile()) throw new Error('Expected an existing roster file.');
const check = new DatabaseSync(file, { readOnly: true });
try {
  if (check.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE type='table' AND name IN ('agents','agent_history','schema_meta')").get().n !== 3) {
    throw new Error('Expected a compatible roster database.');
  }
} finally { check.close(); }

const store = new RosterStore(file);
try {
  const result = store.setColdHistoryMode(action === 'activate', { maxRows: batch ? Number(batch) : Infinity });
  console.log(JSON.stringify(result));
  if (result.deferred) process.exitCode = 75;
} finally { store.close(); }
