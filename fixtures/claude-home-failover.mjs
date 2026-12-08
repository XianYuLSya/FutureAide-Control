import { existsSync } from 'node:fs';
import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';

const args = process.argv.slice(2);
const home = process.env.CLAUDE_CONFIG_DIR || path.join(homedir(), '.claude');
const emit = value => process.stdout.write(JSON.stringify(value) + '\n');

if (args[0] === '--run-worker') {
  const { runClaudeTurn } = await import('../src/claude-cli-worker.mjs');
  await runClaudeTurn({ directory: args[1], pollMs: 15,
    checkProxy: async url => ({ ok: url === args[2] }),
    // The fixture CLI has no descendants. Verify that it actually exited before
    // permitting a replay without invoking host-wide process enumeration.
    killCage: async ({ pids }) => ({ ok: pids.every(pid => {
      try { process.kill(pid, 0); return false; }
      catch (error) { return error.code === 'ESRCH'; }
    }) }),
  });
} else if (args[0] === 'auth' && args[1] === 'status') {
  const scenario = JSON.parse(await readFile(path.join(home, 'fixture-scenario.json'), 'utf8'));
  const loggedIn = !scenario.signedOut && (scenario.keychainSignIn === true || existsSync(path.join(home, '.credentials.json')));
  emit({ loggedIn, authMethod: loggedIn ? 'claude.ai' : 'none' });
  process.exitCode = loggedIn ? 0 : 1;
} else if (args[0] === '--help') {
  process.stdout.write('--permission-mode <mode>  (choices: "default", "auto")\n'
    + '--permission-prompts <target>  (choices: "host", "none")\n');
} else if (args.includes('-p')) {
  await printTurn();
} else {
  throw new Error('Unexpected CLI invocation: ' + args.join(' '));
}

async function printTurn() {
  const scenario = JSON.parse(await readFile(path.join(home, 'fixture-scenario.json'), 'utf8'));
  const resumed = args.includes('--resume');
  const sessionId = args[args.indexOf(resumed ? '--resume' : '--session-id') + 1];
  const project = path.join(home, 'projects', 'fixture-project');
  const transcript = path.join(project, sessionId + '.jsonl');
  if (resumed && !existsSync(transcript)) throw new Error('No conversation found with session ID ' + sessionId);
  await mkdir(project, { recursive: true });
  const model = 'fixture-model';
  const configIndex = args.indexOf('--mcp-config');
  const mcp = configIndex < 0 ? {} : JSON.parse(await readFile(args[configIndex + 1], 'utf8')).mcpServers;
  emit({ type: 'system', subtype: 'init', session_id: sessionId, model, permissionMode: 'auto',
    mcp_servers: Object.keys(mcp).map(name => ({ name, status: 'connected' })) });
  if (!args.includes('--input-format')) throw new Error('Expected a staged control turn');
  for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
    const event = JSON.parse(line);
    if (event.type === 'control_request') {
      const responses = { initialize: {}, list_models: { models: [{ resolvedModel: model, supportedEffortLevels: ['high'] }] },
        get_settings: { applied: { model, effort: 'high' } } };
      if (!Object.hasOwn(responses, event.request.subtype)) throw new Error('Unexpected control request');
      emit({ type: 'control_response', response: { subtype: 'success', request_id: event.request_id,
        response: responses[event.request.subtype] } });
      continue;
    }
    if (event.type !== 'user') throw new Error('Expected a business input');
    const prompt = event.message.content;
    await appendFile(transcript, JSON.stringify(event) + '\n');
    await appendFile('business-inputs.jsonl', JSON.stringify({ home, configDirEnv: process.env.CLAUDE_CONFIG_DIR ?? null,
      sessionId, resumed, prompt,
      requestId: process.env.FUTUREAIDE_RUN_ID, proxy: process.env.HTTPS_PROXY ?? null }) + '\n');
    emit(event);
    if (scenario.tool) {
      emit({ type: 'assistant', session_id: sessionId, message: { role: 'assistant',
        content: [{ type: scenario.toolType ?? 'tool_use', id: 'tool-1', name: scenario.tool, input: {} }] } });
    }
    if (scenario.assistantError) {
      emit({ type: 'assistant', session_id: sessionId, error: scenario.assistantError, message: { content: [] } });
    }
    if (scenario.waitForRelease) {
      const deadline = Date.now() + 30000;
      while (!existsSync('release-turn')) {
        if (Date.now() >= deadline) throw new Error('Fixture release timed out');
        await delay(15);
      }
    }
    if (scenario.stderr) {
      process.stderr.write(scenario.stderr + '\n');
      process.exitCode = 1;
    } else {
      emit({ type: 'result', session_id: sessionId, subtype: scenario.error ? 'error_during_execution' : 'success',
        is_error: Boolean(scenario.error), result: scenario.error ?? 'Completed' });
      process.exitCode = scenario.error ? 1 : 0;
    }
  }
}
