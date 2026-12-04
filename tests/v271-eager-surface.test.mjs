import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { installAntigravityPlugin } from '../scripts/install-plugin.mjs';
import { createForwardServer, INSTRUCTIONS as antigravityInstructions } from '../src/antigravity-caller-bootstrap.mjs';
import { createClaudeReportServer, createUnavailableReportServer, INSTRUCTIONS as claudeInstructions } from '../src/claude-report-server.mjs';
import { makeScopedServer } from '../src/mcp-server.mjs';
import { CODEX_REPORT_SURFACE_ENV } from '../src/report-contract.mjs';
import { SERVER_INSTRUCTIONS } from '../src/tool-contract.mjs';

const guidedTools = ['futureaide_run', 'futureaide_wait', 'futureaide_answer', 'futureaide_list',
  'futureaide_board', 'futureaide_team', 'futureaide_status', 'futureaide_inspect', 'ask_parent', 'report_parent'];

test('the Antigravity plugin marks exactly the eight public tools and three callbacks eager', async t => {
  const pluginRoot = await mkdtemp(path.join(tmpdir(), 'fa-eager-'));
  t.after(() => rm(pluginRoot, { recursive: true, force: true }));
  await installAntigravityPlugin({ antigravityPluginDir: pluginRoot });
  const config = JSON.parse(await readFile(path.join(pluginRoot, 'mcp_config.json'), 'utf8'));
  assert.deepEqual(config.mcpServers.futureaide.tools,
    Object.fromEntries([...guidedTools, 'feedback'].map(name => [name, { eager: true }])));
});

test('the three normal surfaces initialize with the same instructions', async t => {
  assert.equal(antigravityInstructions, SERVER_INSTRUCTIONS);
  assert.equal(claudeInstructions, SERVER_INSTRUCTIONS);

  const surfaces = [
    ['Antigravity', createForwardServer({ fetchTools: async () => [] }), SERVER_INSTRUCTIONS],
    ['Claude', createClaudeReportServer({ resolveCaller: async () => ({}) }), SERVER_INSTRUCTIONS],
    ['Codex', makeScopedServer({ env: {}, configReady: Promise.resolve({}), scopedFactory: () => ({}) }), SERVER_INSTRUCTIONS],
    ['unverified Claude', createUnavailableReportServer(), undefined],
    ['Codex registration probe', makeScopedServer({ env: { [CODEX_REPORT_SURFACE_ENV]: 'probe' } }), undefined],
  ];
  for (const [name, server, instructions] of surfaces) {
    const client = new Client({ name: 'eager-surface-test', version: '1.0.0' });
    const [left, right] = InMemoryTransport.createLinkedPair();
    t.after(async () => {
      await client.close();
      await server.close();
    });
    await server.connect(left);
    await client.connect(right);
    assert.equal(client.getInstructions(), instructions, name);
  }
});

test('the Skill is self-contained and matches the MCP tool signatures', async () => {
  const skill = await readFile(new URL('../skills/futureaide-control/SKILL.md', import.meta.url), 'utf8');
  assert.ok(skill.trimEnd().split(/\r?\n/).length <= 20);
  assert.match(skill, /Call tools directly without reading `REFERENCE\.md` or individual tool schema JSON files/);
  assert.match(skill, /Read \[REFERENCE\.md\]\(REFERENCE\.md\) only when editing runtime configuration/);
  assert.match(SERVER_INSTRUCTIONS, /Call tools directly without reading individual tool schema JSON files/);
  const signatureLines = SERVER_INSTRUCTIONS.split('\n').filter(line => /^\w+\(\{/.test(line));
  assert.deepEqual(signatureLines.map(line => line.slice(0, line.indexOf('('))), guidedTools);
  const skillLines = [...skill.matchAll(/^- `\w+\(\{.*$/gm)].map(([line]) => line.slice(2).replaceAll('`', ''));
  assert.deepEqual(skillLines, signatureLines);
  for (const guidance of [skill.replaceAll('`', ''), SERVER_INSTRUCTIONS]) {
    assert.match(guidance, /wakeCmd once in the background with the host timeout disabled/);
    assert.match(guidance, /nextCursor as after/);
  }
});
