import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadConfig, resolveClaudeFallbackHomes, resolveClaudeHomeCooldownMs, usesExplicitClaudeHomes } from '../src/config.mjs';

test('Claude home configuration accepts aliases and validates per-account settings', () => {
  const directory = path.resolve('fixture');
  const homes = resolveClaudeFallbackHomes({ claudeHomes: [
    '~/account-one',
    { claudeConfigDir: 'two', label: 'second', proxy: ' socks5://127.0.0.1:1080 ', proxyPort: 1080 },
    { home: 'three', proxyPort: 65535 },
    { path: 'four', enabled: false },
  ] }, {}, directory);
  assert.deepEqual(homes, [
    { claudeConfigDir: path.join(homedir(), 'account-one') },
    { claudeConfigDir: path.join(directory, 'two'), label: 'second', proxy: 'socks5://127.0.0.1:1080', proxyPort: 1080 },
    { claudeConfigDir: path.join(directory, 'three'), proxyPort: 65535 },
    { claudeConfigDir: path.join(directory, 'four'), enabled: false },
  ]);
  for (const entry of [null, {}, { home: ' ' }, { home: 'two', enabled: 1 }, { home: 'two', label: true },
    { home: 'two', proxy: 'direct' }, { home: 'two', proxyPort: 65536 }]) {
    assert.throws(() => resolveClaudeFallbackHomes({ claudeHomes: [entry] }, {}), /claudeFallbackHomes\[0\]/);
  }
  const parseEnv = value => resolveClaudeFallbackHomes({}, { FUTUREAIDE_CLAUDE_FALLBACK_HOMES: value }, directory);
  assert.throws(() => parseEnv('[{"home":"two","proxy":"http://127.0.0.1:8123","proxyPort":8124}]'),
    /claudeFallbackHomes\[0\].proxy and proxyPort specify different ports/);
  assert.deepEqual(parseEnv(' one ; ; two '), ['one', 'two'].map(name => ({ claudeConfigDir: path.join(directory, name) })));
  assert.deepEqual(parseEnv('[{"path":"one","proxyPort":1}]'), [{ claudeConfigDir: path.join(directory, 'one'), proxyPort: 1 }]);
  assert.throws(() => parseEnv('[invalid'), /FUTUREAIDE_CLAUDE_FALLBACK_HOMES/);
  assert.equal(resolveClaudeHomeCooldownMs({}), 1800000);
  for (const value of [-1, 1.5, '100', Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => resolveClaudeHomeCooldownMs({ claudeHomeCooldownMs: value }), /claudeHomeCooldownMs/);
  }
});

test('Claude profiles inherit homes and cooldown independently and the environment restores fallback mode', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'fac-claude-home-config-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const envKey = 'FUTUREAIDE_CLAUDE_FALLBACK_HOMES';
  const original = process.env[envKey];
  delete process.env[envKey];
  t.after(() => {
    if (original === undefined) delete process.env[envKey];
    else process.env[envKey] = original;
  });
  const base = path.join(root, 'config.json');
  const profiles = path.join(root, 'profiles');
  await mkdir(profiles);
  await writeFile(base, JSON.stringify({ claudeConfigDir: 'main', claudeHomes: ['base'], claudeHomeCooldownMs: 500 }));
  await writeFile(path.join(profiles, 'inherit.json'), JSON.stringify({ workspace: root, claudeHomeCooldownMs: 0 }));
  await writeFile(path.join(profiles, 'override.json'), JSON.stringify({ workspace: root, claudeFallbackHomes: ['override'] }));
  const inherited = await loadConfig(base, 'inherit');
  assert.deepEqual(inherited.claudeFallbackHomes, [{ claudeConfigDir: path.join(root, 'base') }]);
  assert.equal(inherited.claudeConfigDir, path.join(root, 'main'));
  assert.equal(usesExplicitClaudeHomes(inherited), true);
  assert.equal(inherited.claudeHomeCooldownMs, 0);
  const override = await loadConfig(base, 'override');
  assert.deepEqual(override.claudeFallbackHomes, [{ claudeConfigDir: path.join(profiles, 'override') }]);
  assert.equal(usesExplicitClaudeHomes(override), false);
  assert.equal(override.claudeHomeCooldownMs, 500);
  await writeFile(base, JSON.stringify({ claudeConfigDir: '~/main', claudeHomes: ['base'] }));
  assert.equal((await loadConfig(base, 'inherit')).claudeConfigDir, path.join(homedir(), 'main'));
  process.env[envKey] = 'env-one;env-two';
  const fromEnv = await loadConfig(base, 'inherit');
  assert.deepEqual(fromEnv.claudeFallbackHomes, ['env-one', 'env-two'].map(name => ({ claudeConfigDir: path.join(root, name) })));
  assert.equal(usesExplicitClaudeHomes(fromEnv, {}), false);
});
