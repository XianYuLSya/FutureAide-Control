// Stand-in for the compact-switch package's managed stdio protocol.
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';

const status = { name: 'compact_switch_status', description: 'Read fixture status', inputSchema: { type: 'object' } };
const compact = { name: 'compact_switch_compact', description: 'Request a fixture handoff', inputSchema: { type: 'object' } };
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) continue;
  let result;
  if (method === 'initialize') result = {
    protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'compact-switch', version: '1' },
  };
  if (method === 'tools/list') result = { tools: [status, compact] };
  if (method === 'tools/call') {
    if (params.name === compact.name) {
      const env = process.env;
      writeFileSync(path.join(env.FUTUREAIDE_TURN_DIR, 'compact-switch-request.json'), JSON.stringify({
        version: 1, ticket: randomUUID(), target: env.FUTUREAIDE_MANAGED_TARGET,
        agentId: env.FUTUREAIDE_PARENT_AGENT_ID, taskId: env.FUTUREAIDE_PARENT_TASK_ID,
        runId: env.FUTUREAIDE_RUN_ID, sessionId: env.FUTUREAIDE_SESSION_ID, recovery: params.arguments,
        slashCommand: 'must never become a command or part of the continuation prompt',
      }), { flag: 'wx' });
    }
    result = { content: [{ type: 'text', text: 'ok' }] };
  }
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
}
