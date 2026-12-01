import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { CODEX_ASK_PARENT_INSTRUCTION, FINAL_REPORT_CONTRACT, QUESTION_CONTRACT } from '../src/report-contract.mjs';
import { createCliCallbackServer } from '../src/cli-callback-bridge.mjs';
import { makeScopedServer } from '../src/mcp-server.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const connected = async server => {
  const client = new Client({ name: 'report-contract-test', version: '1.0.0' });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  await client.connect(clientSide);
  return { client, close: async () => { await client.close(); await server.close(); } };
};

test('the final report contract names every part a lead wants to check', () => {
  for (const part of ['Result:', 'Changes:', 'Verified:', 'Not verified:', 'Decisions:', '300 words']) {
    assert.ok(FINAL_REPORT_CONTRACT.includes(part), `the contract must name ${part}`);
  }
  assert.match(FINAL_REPORT_CONTRACT, /spot-check it, not re-read your work/);
  assert.match(FINAL_REPORT_CONTRACT, /If you delegated work, send one summary/,
    'a team lead reports the team, not each member');
  assert.match(QUESTION_CONTRACT, /recommendation/);
  assert.ok(QUESTION_CONTRACT.length < 300, 'a question stays short enough to answer without the work');
});

test('all three headless callback entries carry the shared contracts word for word', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'fa-contract-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  for (const target of ['codex-cli', 'claude-cli', 'agy-cli']) {
    const bridge = createCliCallbackServer({ roster: path.join(directory, 'roster.sqlite'),
      agentId: 'fixture', taskId: 'task', requestId: 'request', target, env: {} });
    try {
      const tools = await bridge.listTools();
      assert.ok(tools.find(tool => tool.name === 'report_parent').description.includes(FINAL_REPORT_CONTRACT), target);
      assert.ok(tools.find(tool => tool.name === 'ask_parent').description.includes(QUESTION_CONTRACT), target);
      assert.doesNotMatch(JSON.stringify(tools), /controlling Codex agent/);
    } finally { await bridge.close(); }
  }
});

test('the Codex surface carries both contracts in its parent tools', async () => {
  const service = { async resume() {}, async ensureIdleMonitor() {}, async submitToParent(args) { return { accepted: true, ...args }; } };
  const server = makeScopedServer({ configPath: path.join(root, 'clean', 'report-contract-config-absent.json'), scopedFactory: () => service });
  const { client, close } = await connected(server);
  try {
    const tools = (await client.listTools()).tools;
    assert.ok(tools.every(tool => !['ask_parent', 'report_parent'].includes(tool.name)));
    for (const [name, args] of [['ask_parent', { message: 'Which backend?' }],
      ['report_parent', { message: 'Verified the fixture.', final: true }]]) {
      const result = await client.callTool({ name, arguments: args });
      assert.equal(result.isError, undefined);
      const receipt = JSON.parse(result.content[0].text);
      assert.equal(receipt.accepted, true);
      assert.equal(receipt.message, args.message);
    }
    assert.match(CODEX_ASK_PARENT_INSTRUCTION, /ask_parent/);
  } finally { await close(); }
});

