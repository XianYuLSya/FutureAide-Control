import { stat } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { rosterIdentityFromPath } from './cli-callback-bridge.mjs';

export async function readRosterIdentity(filename, signal) {
  const identity = rosterIdentityFromPath(filename);
  try { await stat(filename); }
  catch (error) {
    if (error.code === 'ENOENT') return identity;
    throw error;
  }
  signal.throwIfAborted();
  // The identity is path-based. This read checks that the selected database is
  // accessible without waiting for a writer or running any schema migrations.
  const db = new DatabaseSync(filename, { readOnly: true, timeout: 0 });
  try { db.prepare('PRAGMA schema_version').get(); }
  finally { db.close(); }
  return identity;
}
