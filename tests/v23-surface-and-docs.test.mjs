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

test('MCP v2.7 advertises unlimited named dispatch and preserves hidden proxy and keyed merge calls', async (t) => {
  const calls = [];
  const mockService = {
    async resume() {},
    async manageCliProxy(args) {
      calls.push({ op: 'cliProxy', args });
      return { ok: true, action: args.action, target: args.target, proxy: args.proxy ?? null };
    },
    async run(args) {
      calls.push({ op: 'run', args });
      const receipt = (name, taskKey) => ({
        name, taskKey, target: 'agy-cli', actualModel: 'probe-model', timeoutMinutes: 45,
        wakeCmd: 'fac-wait --keys ' + taskKey,
      });
      if (args.tasks) return { batch: true, items: args.tasks.map(task => receipt(task.name, 'key-' + task.name)),
        wakeCmd: 'fac-wait --keys key-one,key-two' };
      return receipt(args.name, 'key-' + args.name);
    },
    async manageTeam(args) {
      calls.push({ op: 'team', args });
      return { action: args.action, ok: true, name: args.name ?? args.target,
        mergedFiles: [{ path: 'src/auth.mjs', operation: 'update' }], worktreeRemoved: true };
    },
  };

  const mcp = await connectMcp(mockService);
  t.after(() => mcp.close());
  assert.equal(mcp.client.getServerVersion().version, '3.0.0');

  const { tools } = await mcp.client.listTools();
  assert.deepEqual(tools.map(tool => tool.name).sort(),
    ['answer', 'board', 'inspect', 'list', 'run', 'status', 'team', 'wait'].map(name => 'fac_' + name));
  const run = tools.find(tool => tool.name === 'fac_run').inputSchema;
  assert.ok(run.properties.name && run.properties.message);
  for (const field of ['role', 'role_tier', 'timeout', 'timeout_minutes', 'proxy', 'detail']) {
    assert.ok(!Object.hasOwn(run.properties, field), field + ' is hidden from discovery');
    assert.ok(!Object.hasOwn(run.properties.tasks.items.properties, field), field + ' is hidden from batch discovery');
  }
  const team = tools.find(tool => tool.name === 'fac_team').inputSchema;
  assert.ok(team.properties.name);
  for (const field of ['target', 'task_key', 'taskKey', 'detail', 'timeout', 'timeout_minutes']) {
    assert.ok(!Object.hasOwn(team.properties, field), field + ' is hidden from discovery');
  }

  const call = (name, args) => mcp.client.callTool({ name: name === 'cli_proxy' ? 'futureaide_cli_proxy' : 'fac_' + name, arguments: args });
  const proxy = await call('cli_proxy', { action: 'bind', target: 'agy-cli', proxy: 17913 });
  assert.notEqual(proxy.isError, true);
  assert.deepEqual(calls.at(-1), { op: 'cliProxy', args: { action: 'bind', target: 'agy-cli', proxy: 17913 } });

  const single = await call('run', { name: 'one', message: 'execute', timeout_minutes: 45 });
  assert.notEqual(single.isError, true, single.content[0].text);
  assert.equal(calls.at(-1).args.timeoutMinutes ?? calls.at(-1).args.timeout, undefined);
  assert.ok(!Object.hasOwn(calls.at(-1).args, 'timeout_minutes'));
  assert.deepEqual(JSON.parse(single.content[0].text), {
    name: 'one', taskKey: 'key-one', wakeCmd: 'fac-wait --keys key-one',
  });

  const batch = await call('run', { tasks: [
    { name: 'one', message: 'first', timeout_minutes: 20 },
    { name: 'two', message: 'second', timeout: 'max' },
  ] });
  assert.notEqual(batch.isError, true, batch.content[0].text);
  const [first, second] = calls.at(-1).args.tasks;
  assert.equal(first.timeoutMinutes ?? first.timeout, undefined);
  assert.equal(second.timeout, undefined);
  const batchResult = JSON.parse(batch.content[0].text);
  assert.deepEqual(Object.keys(batchResult).sort(), ['items', 'wakeCmd']);
  assert.deepEqual(batchResult.items.map(item => item.name), ['one', 'two']);

  const dispatched = calls.length;
  for (const invalid of [{ message: 'no name' }, { name: 'no-message' },
    { tasks: [{ message: 'no name' }] }]) {
    assert.equal((await call('run', invalid)).isError, true);
  }
  assert.equal(calls.length, dispatched, 'invalid inputs did not reach the service');

  const keyed = await call('team', { action: 'merge', name: 'one', taskKey: 'key-one' });
  assert.notEqual(keyed.isError, true, keyed.content[0].text);
  assert.equal(calls.at(-1).args.taskKey ?? calls.at(-1).args.task_key, 'key-one');
  const merge = JSON.parse(keyed.content[0].text);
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
    'fac_board',
    'fac_team',
    'fac_status',
    'merge',
    'Git Bash',
  ]) {
    assert.ok(readme.includes(feature), `README.md is missing a highlight: ${feature}`);
  }

  assert.equal(changelog.match(/^## (\S+)/m)?.[1], pkg.version);
  assert.match(reference, /^# FutureAide Control reference$/m);
  assert.match(reference, /codex-cli.*claude-cli.*agy-cli/);
  assert.match(reference, /old `timeout` or `timeout_minutes` fields, which are ignored/);
  assert.match(reference, /merge.*original.*taskKey/);

  assert.match(skill, /explicit.*name.*nonempty.*message/i);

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
