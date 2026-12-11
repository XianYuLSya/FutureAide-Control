import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

import { makeScopedServer } from '../src/mcp-server.mjs';
import {
  compactAgent,
  compactInspect,
  compactList,
  compactRun,
  compactSend,
  compactTeamManage,
  compactWait,
  formatUsage,
} from '../src/tool-view.mjs';

const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readPluginFile = rel => readFile(path.join(pluginRoot, rel), 'utf8');

async function connectMcp(service) {
  const server = makeScopedServer({
    configPath: path.join(pluginRoot, 'clean', 'scoped-mcp-config-absent.json'),
    scopedFactory: () => service,
  });
  const client = new Client({ name: 'surface-test', version: '2.4.0' });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  await client.connect(clientSide);
  return {
    client,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

test('MCP v3.0 advertises the strict five FAC_* tools and rejects legacy names and hidden fields', async (t) => {
  const calls = [];
  const mockService = {
    async resume() {},
    async newAgent(args) {
      calls.push({ op: 'newAgent', args });
      return {
        name: args.name, taskKey: 'key-' + args.name, target: 'agy-cli', actualModel: 'probe-model',
        wakeCmd: 'fac-wait --keys key-' + args.name,
      };
    },
    async say(args) {
      calls.push({ op: 'say', args });
      return {
        name: args.name, taskKey: 'say-' + args.name, target: 'agy-cli', actualModel: 'probe-model',
        wakeCmd: 'fac-wait --keys say-' + args.name,
      };
    },
    async manageTeam(args) {
      calls.push({ op: 'team', args });
      return { action: args.action, ok: true, name: args.name,
        mergedFiles: [{ path: 'src/auth.mjs', operation: 'update' }], worktreeRemoved: true };
    },
  };

  const mcp = await connectMcp(mockService);
  t.after(() => mcp.close());
  assert.equal(mcp.client.getServerVersion().version, '3.0.0');

  const { tools } = await mcp.client.listTools();
  assert.deepEqual(tools.map(tool => tool.name).sort(), ['FAC_answer', 'FAC_new_A', 'FAC_new_T', 'FAC_run', 'FAC_team']);
  const run = tools.find(tool => tool.name === 'FAC_new_A').inputSchema;
  assert.deepEqual(Object.keys(run.properties).sort(), ['baseSha', 'effort', 'message', 'model', 'name', 'target', 'worktree']);
  assert.deepEqual(run.required, ['name', 'message']);
  for (const field of ['tasks', 'role', 'role_tier', 'timeout', 'timeout_minutes', 'proxy', 'detail']) {
    assert.ok(!Object.hasOwn(run.properties, field), field + ' is excluded from FAC_new_A');
  }
  assert.deepEqual(tools.find(tool => tool.name === 'FAC_new_T').inputSchema.required, ['root']);
  const say = tools.find(tool => tool.name === 'FAC_run').inputSchema;
  assert.deepEqual(Object.keys(say.properties).sort(), ['ifIdle', 'message', 'name']);
  assert.deepEqual(say.required, ['name', 'message']);
  const team = tools.find(tool => tool.name === 'FAC_team').inputSchema;
  assert.ok(team.properties.name);
  assert.deepEqual(team.properties.action.enum, ['list', 'inspect', 'stop', 'delete', 'merge', 'reparent']);
  for (const field of ['target', 'task_key', 'taskKey', 'detail', 'timeout', 'timeout_minutes']) {
    assert.ok(!Object.hasOwn(team.properties, field), field + ' is excluded from FAC_team');
  }

  // Legacy tools are strictly rejected
  for (const legacy of ['FAC_say', 'futureaide_cli_proxy', 'fac_run', 'fac_team', 'futureaide_run']) {
    const res = await mcp.client.callTool({ name: legacy, arguments: {} });
    assert.equal(res.isError, true, legacy);
    assert.equal(JSON.parse(res.content[0].text).error.code, 'unknown-tool');
  }

  const single = await mcp.client.callTool({ name: 'FAC_new_A', arguments: { name: 'one', message: 'execute' } });
  assert.notEqual(single.isError, true, single.content[0].text);
  assert.deepEqual(JSON.parse(single.content[0].text), {
    name: 'one', taskKey: 'key-one', wakeCmd: 'fac-wait --keys key-one',
  });

  const urgent = await mcp.client.callTool({ name: 'FAC_run', arguments: { name: 'one', message: 'urgent' } });
  assert.notEqual(urgent.isError, true, urgent.content[0].text);
  assert.deepEqual(JSON.parse(urgent.content[0].text), {
    name: 'one', taskKey: 'say-one', wakeCmd: 'fac-wait --keys say-one',
  });

  const dispatched = calls.length;
  for (const [tool, invalid] of [
    ['FAC_new_A', { message: 'no name' }],
    ['FAC_new_A', { name: 'no-message' }],
    ['FAC_new_A', { name: 'one', message: 'x', timeout_minutes: 45 }],
    ['FAC_new_A', { tasks: [{ name: 'one', message: 'first' }] }],
    ['FAC_run', { name: 'one', message: 'x', mode: 'queue' }],
    ['FAC_new_T', { root: 'D:/project', name: 'team1' }],
    ['FAC_team', { action: 'merge', name: 'one', taskKey: 'key-one' }],
    ['FAC_team', { action: 'status' }],
    ['FAC_team', { action: 'kick', name: 'one' }],
  ]) {
    const res = await mcp.client.callTool({ name: tool, arguments: invalid });
    assert.equal(res.isError, true);
    assert.equal(JSON.parse(res.content[0].text).error.code, 'invalid-arguments');
  }
  assert.equal(calls.length, dispatched, 'invalid inputs did not reach the service');

  const merged = await mcp.client.callTool({ name: 'FAC_team', arguments: { action: 'merge', name: 'one' } });
  assert.notEqual(merged.isError, true, merged.content[0].text);
  const merge = JSON.parse(merged.content[0].text);
  assert.deepEqual(merge.mergedFiles, ['src/auth.mjs']);
  assert.equal(merge.worktreeRemoved, true);
});

test('V2.3 compact usage formatting outputs concise cost string only when positive and keeps zero-usage items clean', () => {
  assert.equal(formatUsage(undefined), undefined);
  assert.equal(formatUsage(null), undefined);
  assert.equal(formatUsage({ totalTokens: 0, durationSec: 0 }), undefined);
  assert.equal(formatUsage({ totalTokens: 14200, durationSec: 18 }), '18s · 14.2k tok');
  assert.equal(formatUsage({ inputTokens: 10000, outputTokens: 4000, durationMs: 18400 }), '18s · 14k tok');
  assert.equal(formatUsage({ totalTokens: 850 }), '850 tok');
  assert.equal(formatUsage({ durationSec: 25 }), '25s');
  assert.equal(formatUsage({ totalTokens: 1250000, durationSec: 92 }), '92s · 1.25M tok');

  // Zero or missing usage adds no field at all
  const plainAgent = compactAgent({ name: 'build-member', state: 'idle', lifetime: 'once', usage: { totalTokens: 0, durationSec: 0 } });
  assert.deepEqual(plainAgent, { name: 'build-member', state: 'idle', lifetime: 'once' });
  assert.equal('usage' in plainAgent, false);

  // Positive usage surfaces cleanly across list, wait, run, send, inspect, and team merge
  const billedItem = {
    name: 'build-member',
    role: 'build',
    target: 'codex-cli',
    state: 'idle',
    lifetime: 'once',
    usage: { totalTokens: 14200, durationSec: 18 },
  };
  assert.equal(compactAgent(billedItem).usage, '18s · 14.2k tok');
  assert.equal(compactList({ scope: 'team', items: [billedItem] }).items[0].usage, '18s · 14.2k tok');
  assert.equal(compactList({ scope: 'agent', agent: billedItem }).agent.usage, '18s · 14.2k tok');
  assert.equal(compactRun({ name: 'build-member', role: 'build', target: 'codex-cli', actualModel: 'gpt-6.1-terra', usage: { totalTokens: 14200, durationSec: 18 } }).usage, '18s · 14.2k tok');
  assert.equal(compactSend({ name: 'build-member', state: 'running', usage: { totalTokens: 3100, durationSec: 6 } }).usage, '6s · 3.1k tok');
  assert.equal(compactInspect({ ...billedItem, tree: { nodes: [] }, changes: {}, reports: {} }).usage, '18s · 14.2k tok');

  const waited = compactWait({
    timedOut: false,
    nextCursor: 'cur-2',
    items: [billedItem],
    events: [
      {
        name: 'build-member',
        role: 'build',
        type: 'final',
        message: '结论：通过',
        usage: { totalTokens: 14200, durationSec: 18 },
      },
    ],
  });
  assert.equal(waited.events[0].usage, '18s · 14.2k tok');

  assert.deepEqual(compactTeamManage({
    action: 'merge',
    ok: true,
    summary: '合入完成',
    files: ['a.mjs'],
    applied: true,
    worktreeRemoved: true,
    recordClosed: false,
    recordCloseRequired: false,
    stage: 'complete',
  }), {
    action: 'merge',
    ok: true,
    summary: '合入完成',
    mergedFiles: ['a.mjs'],
    applied: true,
    worktreeRemoved: true,
    recordClosed: false,
    recordCloseRequired: false,
    stage: 'complete',
  });
});

test('release metadata is aligned at 3.0.0 and public files respect standalone open-source boundaries', async () => {
  const [pkgRaw, lockRaw, codexPluginRaw, claudePluginRaw, readme, changelog, reference, skill] = await Promise.all([
    readPluginFile('package.json'),
    readPluginFile('package-lock.json'),
    readPluginFile('.codex-plugin/plugin.json'),
    readPluginFile('.claude-plugin/plugin.json'),
    readPluginFile('README.md'),
    readPluginFile('CHANGELOG.md'),
    readPluginFile('REFERENCE.md'),
    readPluginFile('skills/futureaide-control/SKILL.md'),
  ]);

  const pkg = JSON.parse(pkgRaw);
  const lock = JSON.parse(lockRaw);
  const codexPlugin = JSON.parse(codexPluginRaw);
  const claudePlugin = JSON.parse(claudePluginRaw);

  assert.equal(pkg.version, '3.0.0');
  assert.equal(lock.version, pkg.version);
  assert.equal(lock.packages[''].version, pkg.version);
  assert.equal(codexPlugin.version, pkg.version);
  assert.equal(claudePlugin.version, pkg.version);

  for (const manifest of [pkg, codexPlugin, claudePlugin]) {
    assert.match(manifest.description, /Antigravity/i);
    assert.match(manifest.description, /codex-cli/);
    assert.match(manifest.description, /claude-cli/);
    assert.match(manifest.description, /agy-cli/);
  }

  assert.match(readme, /\[reference\]\(REFERENCE\.md\)/);
  assert.match(readme, /\[change log\]\(CHANGELOG\.md\)/);
  for (const feature of [
    'Git',
    'worktree',
    'wakeCmd',
    'FAC_new_T',
    'FAC_new_A',
    'FAC_run',
    'FAC_answer',
    'FAC_team',
    'merge',
    'delete',
    'Git Bash',
  ]) {
    assert.ok(readme.includes(feature), `README.md is missing a highlight: ${feature}`);
  }

  assert.equal(changelog.match(/^## (\S+)/m)?.[1], pkg.version);
  assert.match(reference, /^# FutureAide Control 参考$/m);
  assert.match(reference, /codex-cli.*claude-cli.*agy-cli/);
  assert.match(reference, /FAC_new_T/);
  assert.match(reference, /FAC_new_A/);
  assert.match(reference, /`delete`/);
  assert.match(reference, /`merge`/);

  assert.match(skill, /^调度子代理。/m);
  assert.match(skill, /FAC_new_T/);
  assert.match(skill, /FAC_new_A/);
  assert.match(skill, /FAC_run/);
  assert.match(skill, /FAC_team/);

  // Standalone open-source hygiene: public docs & manifests must not leak external private canvas or workflow names
  const privateCanvasPattern = /\u0070\u0072\u006f\u006a\u0065\u0063\u0074-\u006d\u0061\u0070|\u81ea\u7531\u753b\u5e03|\u753b\u5e03\s*Team|\u0034\u0037\u0033\u0033\u0030|\u0077\u006f\u0072\u006b-\u0077\u006f\u0072\u006b\u0066\u006c\u006f\u0077|\u56e2\u961f\u914d\u7f6e\.md/i;
  for (const [docName, content] of [
    ['package.json', pkgRaw],
    ['.codex-plugin/plugin.json', codexPluginRaw],
    ['.claude-plugin/plugin.json', claudePluginRaw],
    ['README.md', readme],
    ['CHANGELOG.md', changelog],
    ['REFERENCE.md', reference],
    ['SKILL.md', skill],
  ]) {
    assert.doesNotMatch(content, privateCanvasPattern, `${docName} must remain standalone without private canvas references`);
  }
});
