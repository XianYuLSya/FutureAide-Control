// One fake CLI for all three production worker protocols.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { submitCliCallback } from '../src/cli-callback-bridge.mjs';

const args = process.argv.slice(2);
const flag = name => args.includes(name) ? args[args.indexOf(name) + 1] : undefined;
const emit = frame => process.stdout.write(JSON.stringify(frame) + '\n');
const env = process.env;
if (args.includes('--version')) { console.log('2.1.321'); process.exit(0); }
if (args[0] === 'login') { console.log('Logged in using ChatGPT'); process.exit(0); }
if (args[0] === 'auth') { emit({ loggedIn: true, authMethod: 'claude.ai', subscriptionType: 'max' }); process.exit(0); }
if (args[0] === 'mcp') { emit([]); process.exit(0); }
if (args[0] === 'models') { console.log('gemini-4-neon-high\tGemini 4 Neon (High)'); process.exit(0); }
if (args.includes('--help')) {
  console.log('--permission-mode <mode> (choices: "auto")\n--permission-prompts <target> (choices: "none")');
  process.exit(0);
}

const target = env.FUTUREAIDE_MANAGED_TARGET;
const turnDir = env.FUTUREAIDE_TURN_DIR;
const session = flag('--session-id') ?? flag('--resume') ?? flag('--conversation') ?? randomUUID();
const codex = target === 'codex-cli';
const claude = target === 'claude-cli';
const model = flag('--model') ?? 'fixture-model';
const effort = flag('--effort') ?? 'high';
async function readClaudePrompt() {
  for await (const line of createInterface({ input: process.stdin })) {
    const input = JSON.parse(line);
    if (input.type === 'user') {
      emit(input);
      return input.message.content;
    }
    const response = {
      initialize: {}, list_models: { models: [{ resolvedModel: model, supportedEffortLevels: [effort] }] },
      get_settings: { applied: { model, effort } },
    }[input.request.subtype];
    emit({ type: 'control_response', response: { request_id: input.request_id, subtype: 'success', response } });
  }
}
if (!target && args.includes('--input-format')) {
  await readClaudePrompt();
  process.exit(0);
}
let prompt;
let plugin;
let callback;
if (codex) {
  prompt = readFileSync(0, 'utf8');
  const setting = (server, key) => JSON.parse(args.find(value => value.startsWith('mcp_servers.' + server + '.' + key + '=')).split('=').slice(1).join('='));
  plugin = { command: setting('compact-switch', 'command'), args: setting('compact-switch', 'args') };
  callback = { command: setting('futureaide_report', 'command'), args: setting('futureaide_report', 'args') };
  emit({ type: 'thread.started', thread_id: session });
  assert.ok(!args.includes('resume'));
} else if (claude) {
  const configuration = JSON.parse(readFileSync(flag('--mcp-config'), 'utf8'));
  plugin = configuration.mcpServers['compact-switch'];
  callback = configuration.mcpServers.futureaide;
  assert.deepEqual(flag('--allowedTools').split(',').filter(tool => tool.startsWith('mcp__compact-switch__')).sort(),
    ['mcp__compact-switch__compact_switch_compact', 'mcp__compact-switch__compact_switch_status']);
  assert.ok(!args.includes('--resume'));
  prompt = await readClaudePrompt();
  emit({ type: 'system', subtype: 'init', model, permissionMode: 'auto', session_id: session,
    mcp_servers: ['futureaide', 'compact-switch'].map(name => ({ name, status: 'connected' })) });
} else {
  assert.equal(target, 'agy-cli');
  assert.ok(!args.includes('--conversation'));
  prompt = flag('-p');
  const configuration = JSON.parse(readFileSync(path.join(env.HOME, '.gemini', 'config', 'mcp_config.json'), 'utf8'));
  plugin = configuration.mcpServers['compact-switch'];
  emit({ event: 'init', conversation_id: session, init: { model } });
}

async function call(server, name, input) {
  const client = new Client({ name: 'managed-compact-switch-test', version: '1' });
  try {
    await client.connect(new StdioClientTransport({ command: server.command, args: server.args, cwd: process.cwd(),
      env: { ...env, ...server.env } }));
    const result = await client.callTool({ name, arguments: input });
    assert.equal(Boolean(result.isError), false, JSON.stringify(result));
  } finally { await client.close(); }
}

writeFileSync(path.join(turnDir, 'fixture-observation.json'), JSON.stringify({ prompt, session, cwd: process.cwd() }));
const first = !prompt.includes('Verbatim carryover:');
const binding = {
  roster: env.FUTUREAIDE_ROSTER_PATH, agentId: env.FUTUREAIDE_PARENT_AGENT_ID, taskId: env.FUTUREAIDE_PARENT_TASK_ID,
  requestId: env.FUTUREAIDE_PARENT_REQUEST_ID, target, port: Number(env.FUTUREAIDE_REPORT_PORT), kind: 'report', final: true,
};
if (first) {
  writeFileSync('compact-worktree-marker.txt', 'carried');
  await call(plugin, 'compact_switch_status', {});
  await call(plugin, 'compact_switch_compact', { goal: 'goal from compact', keep: 'keep verbatim\n  exact', roleCard: 'bound role card text' });
} else {
  assert.equal(readFileSync('compact-worktree-marker.txt', 'utf8'), 'carried');
  const oldRun = JSON.parse(readFileSync(path.join(turnDir, 'turn.json'), 'utf8')).compactSwitchFrom;
  await assert.rejects(submitCliCallback({ ...binding, requestId: oldRun, message: 'stale final' }),
    { code: 'submission-not-owned' });
  if (callback) await call(callback, 'report_parent', { message: target + ' final', final: true });
  else await submitCliCallback({ ...binding, message: target + ' final' });
}
const usage = { input_tokens: 10, output_tokens: 2 };
if (codex) emit({ type: 'turn.completed', usage });
else if (claude) emit({ type: 'result', subtype: 'success', is_error: false, result: 'ok', usage, session_id: session });
else emit({ event: 'result', result: { conversation_id: session, status: 'SUCCESS', response: 'ok', usage } });
