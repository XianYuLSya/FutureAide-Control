import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { CODEX_ASK_PARENT_INSTRUCTION } from '../src/report-contract.mjs';
import { PARENT_TOOL_DEFINITIONS, askParentSchema, reportParentSchema } from '../src/tool-contract.mjs';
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

test('callbacks accept a nonblank message and an optional final report flag', () => {
  assert.equal(askParentSchema.safeParse({ message: ' ' }).success, false);
  assert.equal(askParentSchema.safeParse({ message: 'Which backend?' }).success, true);
  assert.equal(reportParentSchema.safeParse({ message: 'Done.', final: true }).success, true);
  assert.equal(reportParentSchema.safeParse({ message: 'Progress.' }).success, true);
  assert.equal(reportParentSchema.safeParse({ message: 'Done.', final: 'yes' }).success, false);
});

test('all three headless callback entries carry the shared contracts word for word', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'fa-contract-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  for (const target of ['codex-cli', 'claude-cli', 'agy-cli']) {
    const bridge = createCliCallbackServer({ roster: path.join(directory, 'roster.sqlite'),
      agentId: 'fixture', taskId: 'task', requestId: 'request', target, env: {} });
    try {
      const tools = await bridge.listTools();
      for (const definition of PARENT_TOOL_DEFINITIONS) {
        const tool = tools.find(item => item.name === definition.name);
        assert.equal(tool?.description, definition.description, target);
        assert.deepEqual(tool?.inputSchema, definition.inputSchema, target);
      }
    } finally { await bridge.close(); }
  }
});

test('the Codex surface carries both contracts in its parent tools', async () => {
  const service = { async resume() {}, async ensureIdleMonitor() {}, async submitToParent(args) { return { accepted: true, ...args }; } };
  const server = makeScopedServer({ configPath: path.join(root, 'clean', 'report-contract-config-absent.json'),
    scopedFactory: () => service, env: {} });
  const { client, close } = await connected(server);
  try {
    const tools = (await client.listTools()).tools;
    assert.ok(tools.every(tool => !['FAC_ask', 'FAC_report', 'ask_parent', 'report_parent'].includes(tool.name)));
    for (const [name, args] of [['FAC_ask', { message: 'Which backend?' }],
      ['FAC_report', { message: 'Verified the fixture.', final: true }]]) {
      const result = await client.callTool({ name, arguments: args });
      assert.equal(result.isError, undefined);
      const receipt = JSON.parse(result.content[0].text);
      assert.equal(receipt.accepted, true);
      assert.equal(receipt.message, args.message);
    }
    for (const [name, args] of [['ask_parent', { message: 'Legacy question?' }],
      ['report_parent', { message: 'Legacy final.', final: true }]]) {
      const result = await client.callTool({ name, arguments: args });
      assert.equal(result.isError, true);
      assert.equal(JSON.parse(result.content[0].text).error.code, 'unknown-tool');
    }
    assert.match(CODEX_ASK_PARENT_INSTRUCTION, /FAC_ask/);
  } finally { await close(); }
});

