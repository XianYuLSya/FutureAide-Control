import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const suites = [
  {
    files: ['src/scoped-wait.mjs', 'src/scoped-projections.mjs', 'src/wait-invocation.mjs'],
    tests: ['tests/v270-wait-runtime.test.mjs', 'tests/v23-surface-and-docs.test.mjs', 'tests/v25-managed-reliability.test.mjs'],
  },
  {
    files: ['src/scoped-reports.mjs', 'src/report-contract.mjs'],
    tests: ['tests/report-contract.test.mjs', 'tests/v23-surface-and-docs.test.mjs'],
  },
  {
    files: ['src/cli.mjs', 'src/mcp-server.mjs', 'src/tool-contract.mjs', 'src/control-errors.mjs'],
    tests: ['tests/v270-tool-surface.test.mjs', 'tests/v23-surface-and-docs.test.mjs'],
  },
  {
    files: ['src/cli-callback-bridge.mjs', 'src/claude-report-server.mjs', 'src/report-endpoint.mjs', 'src/config.mjs'],
    tests: ['tests/bridge-binding.test.mjs', 'tests/report-contract.test.mjs', 'tests/report-endpoint.test.mjs',
      'tests/v271-bridge-reload-ask.test.mjs'],
  },
  {
    files: ['src/worktree-guard.mjs', 'src/scoped-worktree.mjs', 'src/cleanup-worktree.mjs', 'src/scoped-input.mjs'],
    tests: ['tests/v271-worktree-guard-and-kick.test.mjs', 'tests/v271-worktree-ff-merge.test.mjs'],
  },
  {
    files: ['src/scoped-input.mjs', 'src/scoped-dispatch.mjs', 'src/scoped-team.mjs', 'src/managed-cli-policy.mjs'],
    tests: ['tests/v270-members.test.mjs', 'tests/input-mode-inspect.test.mjs'],
  },
  {
    files: ['src/config.mjs', 'src/scoped-input.mjs', 'src/tool-contract.mjs', 'src/cli.mjs'],
    tests: ['tests/v271-name-presets.test.mjs'],
  },
  {
    files: ['src/codex-cli-backend.mjs', 'src/scoped-context.mjs'],
    tests: ['tests/v271-codex-probe-errors.test.mjs', 'tests/v271-status-proxy.test.mjs'],
  },
  {
    files: ['src/codex-cli-runner.mjs', 'src/codex-cli-backend.mjs'],
    tests: ['test/codex-cli-runner.test.mjs', 'test/codex-cli-backend.test.mjs'],
  },
  {
    files: ['src/claude-cli-runner.mjs', 'src/claude-cli-worker.mjs', 'src/claude-report-reminder.mjs'],
    tests: ['tests/claude-cli-runner.test.mjs', 'tests/claude-callback-reminder.test.mjs', 'tests/v271-claude-awaiting-heal.test.mjs'],
  },
  {
    files: ['src/agy-cli-runner.mjs', 'src/agy-cli-worker.mjs'],
    tests: ['tests/v270-wait-runtime.test.mjs', 'tests/v270-stall-waiting.test.mjs'],
  },
  {
    files: ['src/codex-cli-worker.mjs', 'src/worker-exit-grace.mjs', 'src/turn-final-receipt.mjs'],
    tests: ['tests/v270-wait-runtime.test.mjs', 'tests/v270-members.test.mjs'],
  },
  {
    files: ['src/roster-store.mjs'],
    tests: ['tests/roster-store-cas.test.mjs', 'tests/roster-store-projections.test.mjs'],
  },
  {
    files: ['src/scoped-worker.mjs', 'src/shared-monitor.mjs'],
    tests: ['tests/shared-monitor.test.mjs'],
  },
  {
    files: ['README.md', 'REFERENCE.md', 'skills/futureaide-control/SKILL.md',
      'skills/futureaide-control/REFERENCE.md', 'scripts/test-impact-map.mjs'],
    tests: ['tests/skill-guidance.test.mjs', 'tests/v23-surface-and-docs.test.mjs'],
  },
  {
    files: ['scripts/install-plugin.mjs', 'src/antigravity-caller-bootstrap.mjs', 'src/claude-report-server.mjs',
      'src/mcp-server.mjs', 'src/tool-contract.mjs', 'skills/futureaide-control/SKILL.md'],
    tests: ['test/antigravity-caller.test.mjs', 'tests/v271-eager-surface.test.mjs'],
  },
  {
    files: ['src/claude-report-server.mjs'],
    tests: ['test/claude-report-server.test.mjs'],
  },
  {
    files: ['src/proxy-launch.mjs', 'src/cli-proxy.mjs', 'src/config.mjs', 'tests/proxy-launch.test.mjs'],
    tests: ['tests/proxy-launch.test.mjs', 'test/cli-proxy.test.mjs', 'tests/v3-proxy.test.mjs',
      'tests/v271-proxy-hardening.test.mjs', 'tests/v271-status-proxy.test.mjs'],
  },
  {
    files: ['src/team-folders.mjs', 'src/tool-contract.mjs', 'src/mcp-server.mjs', 'tests/v3-fac-team.test.mjs'],
    tests: ['tests/v3-fac-team.test.mjs', 'tests/v3-fac-say-and-delete.test.mjs', 'tests/v270-tool-surface.test.mjs'],
  },
  {
    files: ['tests/v25-release-gates.test.mjs', 'tests/v271-feedback-fixes.test.mjs'],
    tests: ['tests/v271-feedback-fixes.test.mjs'],
  },
  {
    files: ['tests/v270-tool-surface.test.mjs'],
    tests: ['tests/v270-tool-surface.test.mjs'],
  },
  {
    files: ['src/tool-view.mjs'],
    tests: ['tests/tool-view.test.mjs'],
  },
];

const pluginDir = fileURLToPath(new URL('../', import.meta.url));
const usage = 'Usage: node scripts/test-impact-map.mjs [--run] (FILE... | --base SHA --head SHA)';

function main(args) {
  if (args.length === 1 && args[0] === '--help') {
    console.log(usage);
    return 0;
  }
  let options;
  try {
    options = parseArgs({ args, allowPositionals: true, options: {
      run: { type: 'boolean' }, base: { type: 'string' }, head: { type: 'string' },
    } });
  } catch (error) {
    console.error(error.message);
    return 1;
  }
  const { base, head, run } = options.values;
  let input = options.positionals;
  if (base !== undefined || head !== undefined) {
    if (!base || !head || input.length) {
      console.error(usage);
      return 1;
    }
    const diff = spawnSync('git', ['diff', '--name-only', '--relative', '-z', '--end-of-options', base, head, '--', '.'], {
      cwd: pluginDir, encoding: 'utf8', windowsHide: true,
    });
    if (diff.status !== 0) {
      console.error(diff.error?.message ?? diff.stderr.trim());
      return 1;
    }
    input = diff.stdout.split('\0').filter(Boolean);
    if (!input.length) {
      console.log('No changed package files.');
      return 0;
    }
  }
  const files = input.map(file =>
    file.replaceAll('\\', '/').replace(/^\.\//, '').replace(/^plugins\/futureaide-control\//, ''));
  if (!files.length) {
    console.error(usage);
    return 1;
  }

  const tests = new Set();
  const unmapped = new Set();
  for (const file of files) {
    const matches = suites.filter(entry => entry.files.includes(file));
    if (!matches.length) unmapped.add(file);
    for (const suite of matches) for (const test of suite.tests) tests.add(test);
  }
  if (unmapped.size) {
    console.error('No focused test mapping for: ' + [...unmapped].sort().join(', '));
    return 1;
  }

  const nodeArgs = ['--expose-internals', '--test', '--test-concurrency=2', ...[...tests].sort()];
  if (!run) {
    console.log(['node', ...nodeArgs].join(' '));
    return 0;
  }

  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(?:FUTUREAIDE|CODEX|ANTIGRAVITY|AGY|CLAUDE)_/i.test(key)));
  const result = spawnSync(process.execPath, nodeArgs, {
    cwd: pluginDir, env, stdio: 'inherit', windowsHide: true,
  });
  if (result.error) console.error('Could not start Node tests: ' + result.error.message);
  if (result.signal) console.error('Node tests exited on signal ' + result.signal);
  return result.status ?? 1;
}

process.exitCode = main(process.argv.slice(2));
