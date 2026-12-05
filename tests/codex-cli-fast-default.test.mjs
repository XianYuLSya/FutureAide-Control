import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  CODEX_SERVICE_TIER_ENV,
  CODEX_TURN_FILES,
  DEFAULT_CODEX_SERVICE_TIER,
  buildCodexCliArgs,
  resolveCodexServiceTier,
  startCodexTurn,
} from '../src/codex-cli-runner.mjs';
import { loadConfig } from '../src/config.mjs';

const serviceTiers = ['fast', 'priority', 'flex', 'default'];
const serviceTierAliases = ['codexServiceTier', 'codexCliServiceTier', 'serviceTier'];

function extractConfigOverrides(args) {
  const values = [];
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '-c' && i + 1 < args.length) {
      values.push(args[i + 1]);
      i += 1;
    }
  }
  return values;
}

test('resolveCodexServiceTier defaults to null and checks explicit, env, then config', () => {
  assert.equal(DEFAULT_CODEX_SERVICE_TIER, null);
  assert.equal(CODEX_SERVICE_TIER_ENV, 'FUTUREAIDE_CODEX_SERVICE_TIER');

  assert.equal(resolveCodexServiceTier({ env: {} }), null);
  assert.equal(resolveCodexServiceTier({ serviceTier: null, env: { FUTUREAIDE_CODEX_SERVICE_TIER: '   ' } }), null);

  assert.equal(resolveCodexServiceTier({ config: { codexServiceTier: 'default' }, env: {} }), 'default');
  assert.equal(resolveCodexServiceTier({ config: { codexCliServiceTier: 'flex' }, env: {} }), 'flex');
  assert.equal(resolveCodexServiceTier({ config: { serviceTier: 'priority' }, env: {} }), 'priority');
  assert.equal(resolveCodexServiceTier({ config: { behavior: { codexServiceTier: 'DEFAULT' } }, env: {} }), 'default');

  assert.equal(resolveCodexServiceTier({
    config: { codexServiceTier: 'flex' },
    env: { FUTUREAIDE_CODEX_SERVICE_TIER: '  Default ' },
  }), 'default');

  assert.equal(resolveCodexServiceTier({
    serviceTier: '  PRIORITY ',
    config: { codexServiceTier: 'flex' },
    env: { FUTUREAIDE_CODEX_SERVICE_TIER: 'default' },
  }), 'priority');

  assert.equal(resolveCodexServiceTier({ serviceTier: false, env: { FUTUREAIDE_CODEX_SERVICE_TIER: 'default' } }), null);
  assert.equal(resolveCodexServiceTier({ config: { codexServiceTier: false }, env: {} }), null);
});

test('buildCodexCliArgs omits service_tier by default for fresh and resume turns', () => {
  const fresh = buildCodexCliArgs({
    workspace: 'fixture-repo',
    model: 'gpt-6.2-sol',
    effort: 'xhigh',
    env: {},
  });
  assert.deepEqual(fresh, [
    'exec',
    '--json',
    '--skip-git-repo-check',
    '--cd', 'fixture-repo',
    '--model', 'gpt-6.2-sol',
    '-c', 'model_reasoning_effort="xhigh"',
    '-',
  ]);

  const resumed = buildCodexCliArgs({
    resume: true,
    threadId: 'thread-123',
    model: 'gpt-6.2-sol',
    env: {},
  });
  assert.deepEqual(resumed, [
    'exec',
    'resume',
    '--json',
    '--skip-git-repo-check',
    '--model', 'gpt-6.2-sol',
    'thread-123',
    '-',
  ]);
});

test('buildCodexCliArgs honors explicit, env, config overrides and false opt-out', () => {
  for (const tier of serviceTiers) {
    const fromExplicit = buildCodexCliArgs({
      serviceTier: tier,
      config: { codexServiceTier: false },
      env: { FUTUREAIDE_CODEX_SERVICE_TIER: tier === 'default' ? 'fast' : 'default' },
    });
    assert.deepEqual(extractConfigOverrides(fromExplicit), [`service_tier="${tier}"`], 'explicit');

    const fromEnv = buildCodexCliArgs({
      config: { codexServiceTier: false },
      env: { FUTUREAIDE_CODEX_SERVICE_TIER: tier },
    });
    assert.deepEqual(extractConfigOverrides(fromEnv), [`service_tier="${tier}"`], 'env');
  }

  for (const alias of serviceTierAliases) {
    for (const tier of [...serviceTiers, false]) {
      const fromConfig = buildCodexCliArgs({
        config: { behavior: { codexServiceTier: 'fast' }, [alias]: tier },
        env: {},
      });
      assert.deepEqual(extractConfigOverrides(fromConfig), tier ? [`service_tier="${tier}"`] : [], alias);
    }
  }

  const disabled = buildCodexCliArgs({
    serviceTier: false,
    config: { codexServiceTier: 'fast' },
    env: { FUTUREAIDE_CODEX_SERVICE_TIER: 'default' },
  });
  assert.deepEqual(extractConfigOverrides(disabled), []);
});

test('startCodexTurn records the resolved service tier in turn.json', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'fa-codex-tier-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const workspace = path.join(root, 'ws');
  const spawnWorker = async () => ({ pid: 43210 });

  const cases = [
    { name: 'default-speed', input: {}, env: {}, expectedTier: null, expectedOverride: null },
    { name: 'env-override', input: {}, env: { FUTUREAIDE_CODEX_SERVICE_TIER: 'default' }, expectedTier: 'default', expectedOverride: 'service_tier="default"' },
    { name: 'config-override', input: { config: { codexServiceTier: 'priority' } }, env: {}, expectedTier: 'priority', expectedOverride: 'service_tier="priority"' },
    { name: 'explicit-override', input: { serviceTier: 'flex', config: { codexServiceTier: 'priority' } }, env: { FUTUREAIDE_CODEX_SERVICE_TIER: 'default' }, expectedTier: 'flex', expectedOverride: 'service_tier="flex"' },
    { name: 'explicit-disable', input: { serviceTier: false }, env: {}, expectedTier: null, expectedOverride: null },
  ];

  for (const item of cases) {
    const dir = path.join(root, item.name);
    const started = await startCodexTurn({
      cli: 'fixture-codex.exe',
      directory: dir,
      workspace,
      requestId: `req-${item.name}`,
      message: 'hello',
      ...item.input,
      config: { ...item.input.config, cliRoutes: { 'codex-cli': 'direct' } },
    }, {
      spawnWorker,
      env: item.env,
    });
    assert.equal(started.accepted, true);

    const turn = JSON.parse(await readFile(path.join(dir, CODEX_TURN_FILES.turn), 'utf8'));
    assert.equal(turn.serviceTier, item.expectedTier);
    const overrides = extractConfigOverrides(turn.args);
    if (item.expectedOverride) {
      assert.ok(overrides.includes(item.expectedOverride), `${item.name} should include ${item.expectedOverride}`);
    } else {
      assert.ok(!overrides.some(entry => entry.startsWith('service_tier=')), `${item.name} should omit service_tier`);
    }
  }
});

test('named profiles inherit and override Codex service tiers for fresh and resumed turns', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'fa-profile-tier-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const configFile = path.join(root, 'config.json');
  const profiles = path.join(root, 'profiles');
  const profileFile = path.join(profiles, 'local.json');
  await mkdir(profiles);
  const codexHome = path.join(root, 'codex-home');
  const threadId = 'thread-123';
  const sessions = path.join(codexHome, 'sessions', '2026', '12', '03');
  await mkdir(sessions, { recursive: true });
  await writeFile(path.join(sessions, `rollout-2026-12-03T00-00-00-${threadId}.jsonl`),
    JSON.stringify({ type: 'session_meta', payload: { id: threadId } }) + '\n');
  const workspace = root;
  const spawnWorker = async () => ({ pid: 43210 });

  for (const baseField of serviceTierAliases) {
    const cases = [
      [baseField, false, undefined],
      ...serviceTierAliases.flatMap(profileField =>
        [...serviceTiers, false].map(profileTier =>
          [profileField, profileTier === 'fast' ? 'priority' : 'fast', profileTier])),
    ];
    for (const [profileField, baseTier, profileTier] of cases) {
      const name = `${baseField}-${baseTier}-${profileField}-${profileTier}`;
      await t.test(name, async () => {
        await writeFile(configFile, JSON.stringify({ [baseField]: baseTier, cliRoutes: { 'codex-cli': 'direct' } }));
        await writeFile(profileFile, JSON.stringify({ workspace, [profileField]: profileTier }));
        assert.equal((await loadConfig(configFile))[baseField], baseTier);
        const config = await loadConfig(configFile, 'local');
        const expected = profileTier ?? baseTier;

        for (const resume of [false, true]) {
          const mode = resume ? 'resume' : 'fresh';
          const directory = path.join(root, name, mode);
          const started = await startCodexTurn({
            cli: 'fixture-codex.exe', directory, workspace: config.workspace, config,
            requestId: `${name}-${mode}`, message: 'hello', resume, threadId: resume ? threadId : undefined,
          }, { spawnWorker, env: { CODEX_HOME: codexHome } });
          assert.equal(started.accepted, true, mode);

          const turn = JSON.parse(await readFile(path.join(directory, CODEX_TURN_FILES.turn), 'utf8'));
          assert.equal(turn.resume, resume, mode);
          assert.deepEqual(turn.args.slice(0, 2), ['exec', resume ? 'resume' : '--json'], mode);
          assert.equal(turn.serviceTier, expected || null, mode);
          assert.deepEqual(extractConfigOverrides(turn.args).filter(value => value.startsWith('service_tier=')),
            expected ? [`service_tier="${expected}"`] : [], mode);
        }

        assert.equal(config[profileField], expected);
        for (const alias of serviceTierAliases.filter(alias => alias !== profileField)) {
          assert.equal(Object.hasOwn(config, alias), false, alias);
        }
      });
    }
  }
});
