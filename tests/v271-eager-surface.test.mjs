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

const guidedTools = ['FAC_new_T', 'FAC_new_A', 'FAC_run', 'FAC_answer', 'FAC_team', 'FAC_ask', 'FAC_report'];

test('the Antigravity plugin marks exactly the five public tools and two callbacks eager', async t => {
  const pluginRoot = await mkdtemp(path.join(tmpdir(), 'fa-eager-'));
  t.after(() => rm(pluginRoot, { recursive: true, force: true }));
  await installAntigravityPlugin({ antigravityPluginDir: pluginRoot });
  const config = JSON.parse(await readFile(path.join(pluginRoot, 'mcp_config.json'), 'utf8'));
  assert.deepEqual(config.mcpServers.fac.tools,
    Object.fromEntries(guidedTools.map(name => [name, { eager: true }])));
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
  assert.ok(skill.trimEnd().split(/\r?\n/).length <= 15);
  assert.match(skill, /^description:\s*调度子代理。$/m);
  assert.match(skill, /工具前缀 `FAC_`，直接调用/);
  assert.match(skill, /改配置预设时读 \[REFERENCE\.md\]\(REFERENCE\.md\)/);
  assert.match(SERVER_INSTRUCTIONS, /^调度子代理。/);
  const instructionLines = SERVER_INSTRUCTIONS.split('\n');
  assert.equal(instructionLines.length, 5);
  for (const name of guidedTools) {
    assert.match(SERVER_INSTRUCTIONS, new RegExp('\\b' + name + '\\b'));
    assert.match(skill, new RegExp('\\b' + name + '\\b'));
  }
  for (const guidance of [skill.replaceAll('`', ''), SERVER_INSTRUCTIONS]) {
    assert.match(guidance, /wakeCmd/);
  }
});
