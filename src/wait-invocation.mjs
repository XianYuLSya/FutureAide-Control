// Exact detection and in-flight tracking for blocking subagent wait invocations
// across MCP tool calls and shell wrappers (Codex CLI, Claude CLI, Antigravity CLI).

export const ANONYMOUS_WAIT_ID = '__anonymous_wait__';

const MCP_WAIT_TOOL = /(?:^|__|\/|:)(?:FAC_wait|fac_wait|futureaide_wait(?:_agents)?)$/i;
const MCP_META_CALL_TOOL = /(?:^|__|\/|:)call_mcp_tool$/i;
const DIRECT_WAIT_SHIM = /^(?:fac|futureaide)-wait(?:\.(?:cmd|bat|exe|ps1|mjs|js|cjs|sh))?$/i;
const CLI_ENTRY_SCRIPT = /^(?:cli\.(?:mjs|js|cjs)|(?:fac|futureaide)(?:\.(?:cmd|bat|exe|ps1|mjs|js|cjs|sh))?)$/i;
const POSIX_SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ash', 'ksh']);
const POWERSHELLS = new Set(['powershell', 'pwsh']);
const SHELL_TOOL_NAMES = new Set([
  'run_command', 'bash', 'shell', 'shell_command', 'local_shell',
  'exec_command', 'command_execution', 'command', 'exec',
  'terminal', 'powershell', 'pwsh', 'cmd', 'sh', 'zsh',
]);
const NODE_VALUE_FLAGS = new Set([
  '-r', '--require', '--import', '--loader', '--experimental-loader',
  '-C', '--conditions', '--env-file', '--env-file-if-exists',
  '--redirect-warnings', '--diagnostic-dir', '--title', '--watch-path', '--inspect-port',
]);
const NODE_NON_SCRIPT_FLAGS = new Set([
  '--test', '-e', '--eval', '-p', '--print', '-c', '--check',
  '-i', '--interactive', '-v', '--version', '-h', '--help',
]);
const PS_VALUE_FLAGS = new Set([
  '-executionpolicy', '-ep', '-windowstyle', '-w', '-inputformat', '-if',
  '-outputformat', '-of', '-configurationname', '-config', '-workingdirectory', '-wd',
]);
const PS_HELP_FLAGS = new Set(['-version', '-v', '-help', '-h', '-?']);

// Synchronized with `parseArgs` options in `src/cli.mjs`.
const CLI_STRING_OPTIONS = new Set([
  '-c', '--conv', '--conversation',
  '--config', '--profile', '--workspace',
  '--session-id', '--codex-thread-id',
  '--query', '--limit', '--max-messages', '--through-seq', '--view',
  '--message', '--message-file', '--request-id', '--mode',
  '--timeout-seconds', '--timeout', '--poll-interval-ms', '--after-seq',
  '--keys', '--names', '--task-keys', '--task-key',
  '--barrier', '--after', '--target', '--proxy',
  '--event', '--summary', '--evidence',
  '--agent-preset', '--provider', '--model', '--reasoning-effort', '--tool-name',
  '--host-profile-directory', '--agent-id', '--task-name',
  '--project-workspace', '--project-name',
  '--peer-id', '--kind', '--label', '--state',
  '--from-peer-id', '--to-peer-id', '--exchange-id', '--parent-exchange-id',
  '--timeout-minutes', '--id', '--through', '--todo',
  '--output', '--manifest', '--decisions', '--approval', '--ticket', '--original-id',
  '--scopes', '--key', '--name', '--owner', '--from', '--to', '--worktree-review',
  '--parent', '--reparent-to', '--keep-children', '--author',
  '--lifetime', '--base-sha', '--question-id',
]);
const CLI_BOOLEAN_OPTIONS = new Set([
  '--background', '--follow-chain', '--raw', '--reports', '--no-activate',
  '--refresh', '--rebind', '--help', '-h',
  '--kill-tree', '--urgent', '--worktree', '--discard-worktree',
]);
const MAX_WRAPPER_DEPTH = 5;

function baseExecutableName(token) {
  const leaf = String(token ?? '').trim().replaceAll('\\', '/').split('/').at(-1) ?? '';
  return leaf.toLowerCase();
}

function stripWindowsExeSuffix(name) {
  return name.replace(/\.(?:exe|cmd|bat)$/i, '');
}

export function isWaitToolName(rawTool) {
  if (typeof rawTool !== 'string') return false;
  const cleaned = rawTool.trim().replace(/^(?:mcp|tool):\s*/i, '').trim();
  if (!cleaned || /\s/.test(cleaned)) return false;
  return MCP_WAIT_TOOL.test(cleaned);
}

function isKnownShellToolName(rawTool) {
  if (typeof rawTool !== 'string') return false;
  const cleaned = rawTool.trim().replace(/^(?:tool:\s*)/i, '').trim();
  if (!cleaned || /\s/.test(cleaned) || cleaned.includes('__')) return false;
  const leaf = cleaned.split(/[:/.]/).at(-1)?.toLowerCase() ?? '';
  return SHELL_TOOL_NAMES.has(leaf);
}

/**
 * Split top-level shell statements by `;`, `&&`, `\r`, `\n`.
 * Returns `null` immediately if top-level `||`, pipe `|`, or background `&` is present.
 */
function splitChainedStatements(command) {
  const statements = [];
  let start = 0;
  let quote = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (ch === '\\' && command[i + 1] === '"') { i++; continue; }
      if (ch === '"') quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === ';' || ch === '\r' || ch === '\n') {
      statements.push(command.slice(start, i));
      start = i + 1;
      continue;
    }
    if (ch === '|') {
      // Reject both `||` fallback chains and `|` pipelines.
      return null;
    }
    if (ch === '&') {
      if (command[i + 1] === '&') {
        statements.push(command.slice(start, i));
        i++;
        start = i + 1;
        continue;
      }
      const prev = i > start ? command[i - 1] : '';
      const next = command[i + 1] ?? '';
      if (prev === '>' || next === '>') continue;
      // Leading `&` at the beginning of a statement is PowerShell's call operator;
      // any trailing or mid-statement `&` is a background operator and is rejected.
      if (command.slice(start, i).trim().length > 0) return null;
    }
  }
  if (quote !== null) return null;
  statements.push(command.slice(start));
  return statements.map(part => part.trim()).filter(Boolean);
}

function tokenizeSegment(segment) {
  const tokens = [];
  let current = '';
  let hasToken = false;
  let quote = null;
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      else current += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '\\' && segment[i + 1] === '"') {
        current += '"';
        i++;
      } else if (ch === '"') {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(current);
        current = '';
        hasToken = false;
      }
      continue;
    }
    hasToken = true;
    current += ch;
  }
  if (hasToken) tokens.push(current);
  return tokens;
}

/**
 * Only pure directory changes or environment variable assignments may precede
 * the final wait command in a multi-statement shell line.
 */
function isPureSetupStatement(rawStatement) {
  if (/\$\(|`/.test(rawStatement)) return false;
  const tokens = tokenizeSegment(rawStatement);
  if (!tokens.length) return false;

  if (tokens.every(token => /^[A-Za-z_][A-Za-z0-9_]*=/.test(token))) return true;

  const head = tokens[0];
  const lower = head.toLowerCase();

  if (/^\$env:[A-Za-z_][A-Za-z0-9_]*=/i.test(head) && tokens.length === 1) return true;
  if (/^\$env:[A-Za-z_][A-Za-z0-9_]*$/i.test(head) && tokens[1] === '=' && tokens.length >= 2 && tokens.length <= 3) {
    return true;
  }

  if (lower === 'export') {
    return tokens.length >= 2
      && tokens.slice(1).every(arg => /^[A-Za-z_][A-Za-z0-9_]*(?:=.*)?$/.test(arg));
  }

  if (lower === 'set') {
    return tokens.length >= 2
      && tokens.slice(1).every(arg => !/^\/p\b/i.test(arg) && /^[A-Za-z_][A-Za-z0-9_]*=/.test(arg));
  }

  if (lower === 'cd' || lower === 'chdir') {
    const rest = tokens.slice(1).filter(arg => !/^\/d$/i.test(arg) && arg !== '-P' && arg !== '-L' && arg !== '--');
    return rest.length <= 1;
  }

  if (lower === 'pushd') {
    return tokens.length <= 2;
  }

  if (lower === 'set-location' || lower === 'push-location') {
    const rest = tokens.slice(1);
    if (rest.length === 0 || (rest.length === 1 && !rest[0].startsWith('-'))) return true;
    if (rest.length === 2 && /^-(?:path|literalpath|lp)$/i.test(rest[0])) return true;
    return false;
  }

  return false;
}

function unwrapCmdRemainder(rawSegment) {
  let rest = rawSegment.trimStart();
  if (rest.startsWith('&')) rest = rest.slice(1).trimStart();
  if (rest.startsWith('"') || rest.startsWith("'")) {
    const q = rest[0];
    const end = rest.indexOf(q, 1);
    if (end < 0) return null;
    rest = rest.slice(end + 1).trimStart();
  } else {
    const m = /^\S+/.exec(rest);
    if (!m) return null;
    rest = rest.slice(m[0].length).trimStart();
  }
  let sawSlashS = false;
  while (rest) {
    const flagMatch = /^\/(?:[dsqua]|[ev]:(?:on|off))(?=\s|\/|$)/i.exec(rest);
    if (flagMatch) {
      if (/^\/s$/i.test(flagMatch[0])) sawSlashS = true;
      rest = rest.slice(flagMatch[0].length).trimStart();
      continue;
    }
    const execMatch = /^\/[ck](?=\s|"|'|$)/i.exec(rest);
    if (execMatch) {
      let body = rest.slice(execMatch[0].length).trim();
      if (!body) return null;
      if (body.startsWith('""') && body.endsWith('"') && body.length >= 3) {
        body = body.slice(1, -1).trim();
      } else if (body.startsWith('"') && body.endsWith('"') && body.length >= 2) {
        const inner = body.slice(1, -1);
        const withoutEscaped = inner.replace(/\\"/g, '');
        const secondQuoteIdx = withoutEscaped.indexOf('"');
        const firstTokenQuotedOnly = secondQuoteIdx >= 0 && /\s/.test(withoutEscaped[secondQuoteIdx + 1] ?? '');
        if (sawSlashS || secondQuoteIdx < 0 || !firstTokenQuotedOnly) {
          body = inner.replace(/\\"/g, '"');
        }
      }
      return body;
    }
    return null;
  }
  return null;
}

function hasHelpFlag(args) {
  for (const arg of args) {
    if (arg === '--') break;
    if (arg === '-h' || arg === '--help') return true;
  }
  return false;
}

function firstCliSubcommand(args) {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') return args[i + 1] ?? null;
    if (arg.startsWith('--') && arg.includes('=')) {
      const optName = arg.slice(0, arg.indexOf('='));
      if (!CLI_STRING_OPTIONS.has(optName) && !CLI_BOOLEAN_OPTIONS.has(optName)) return null;
      continue;
    }
    if (CLI_STRING_OPTIONS.has(arg)) {
      if (i + 1 >= args.length) return null;
      i++;
      continue;
    }
    if (/^-c.+/.test(arg)) continue;
    if (CLI_BOOLEAN_OPTIONS.has(arg)) continue;
    if (arg.startsWith('-')) return null;
    return arg;
  }
  return null;
}

function isWaitScriptFile(scriptToken, args) {
  if (hasHelpFlag(args)) return false;
  const base = baseExecutableName(scriptToken);
  if (!base) return false;
  if (DIRECT_WAIT_SHIM.test(base)) return true;
  if (CLI_ENTRY_SCRIPT.test(base)) return firstCliSubcommand(args) === 'wait';
  return false;
}

function isWaitNodeInvocation(args) {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') {
      const script = args[i + 1];
      return script ? isWaitScriptFile(script, args.slice(i + 2)) : false;
    }
    const flagName = arg.includes('=') ? arg.slice(0, arg.indexOf('=')) : arg;
    if (NODE_NON_SCRIPT_FLAGS.has(flagName) || flagName.startsWith('--test-')) return false;
    if (!arg.includes('=') && NODE_VALUE_FLAGS.has(arg)) {
      i++;
      continue;
    }
    if (arg.startsWith('-')) continue;
    return isWaitScriptFile(arg, args.slice(i + 1));
  }
  return false;
}

function stripLeadingEnvAndCallOperator(tokens) {
  let index = 0;
  while (index < tokens.length) {
    const token = tokens[index];
    if (token === '&') {
      index++;
      continue;
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) {
      index++;
      continue;
    }
    if (stripWindowsExeSuffix(baseExecutableName(token)) === 'env') {
      index++;
      while (index < tokens.length) {
        const envArg = tokens[index];
        if (envArg === '--') { index++; break; }
        if (envArg === '-u' || envArg === '--unset' || envArg === '-C' || envArg === '--chdir') {
          index += 2;
          continue;
        }
        if (envArg.startsWith('-') || /^[A-Za-z_][A-Za-z0-9_]*=/.test(envArg)) {
          index++;
          continue;
        }
        break;
      }
      continue;
    }
    break;
  }
  return tokens.slice(index);
}

function isWaitSegment(rawSegment, depth) {
  if (depth > MAX_WRAPPER_DEPTH) return false;
  const rawTokens = tokenizeSegment(rawSegment);
  if (!rawTokens.length) return false;
  const tokens = stripLeadingEnvAndCallOperator(rawTokens);
  if (!tokens.length) return false;

  const exeLeaf = baseExecutableName(tokens[0]);
  const exeStem = stripWindowsExeSuffix(exeLeaf);
  const args = tokens.slice(1);

  if (exeStem === 'cmd') {
    const inner = unwrapCmdRemainder(rawSegment);
    return inner ? isWaitShellCommand(inner, depth + 1) : false;
  }

  if (POSIX_SHELLS.has(exeStem)) {
    for (let i = 0; i < args.length; i++) {
      const arg = args[i];
      if (arg === '-c' || /^-[a-zA-Z]*c$/.test(arg)) {
        return typeof args[i + 1] === 'string' ? isWaitShellCommand(args[i + 1], depth + 1) : false;
      }
      if (arg === '-o' || arg === '+o') { i++; continue; }
      if (arg === '--') {
        return args[i + 1] ? isWaitScriptFile(args[i + 1], args.slice(i + 2)) : false;
      }
      if (arg.startsWith('-') || arg.startsWith('+')) continue;
      return isWaitScriptFile(arg, args.slice(i + 1));
    }
    return false;
  }

  if (POWERSHELLS.has(exeStem)) {
    for (let i = 0; i < args.length; i++) {
      const arg = args[i];
      const lower = arg.toLowerCase();
      if (PS_HELP_FLAGS.has(lower)) return false;
      if (PS_VALUE_FLAGS.has(lower)) { i++; continue; }
      if (lower === '-encodedcommand' || lower === '-ec' || lower === '-e') {
        const b64 = args[i + 1];
        if (typeof b64 !== 'string' || !b64.trim()) return false;
        try {
          const decoded = Buffer.from(b64.trim(), 'base64').toString('utf16le');
          return isWaitShellCommand(decoded, depth + 1);
        } catch {
          return false;
        }
      }
      if (lower === '-file' || lower === '-f') {
        return args[i + 1] ? isWaitScriptFile(args[i + 1], args.slice(i + 2)) : false;
      }
      if (lower === '-command' || lower === '-c') {
        const rest = args.slice(i + 1);
        if (!rest.length) return false;
        return isWaitShellCommand(rest.length === 1 ? rest[0] : rest.join(' '), depth + 1);
      }
      if (lower.startsWith('-')) continue;
      const rest = args.slice(i);
      return isWaitShellCommand(rest.length === 1 ? rest[0] : rest.join(' '), depth + 1);
    }
    return false;
  }

  if (exeStem === 'node') {
    return isWaitNodeInvocation(args);
  }

  return isWaitScriptFile(tokens[0], args);
}

export function isWaitShellCommand(rawCommand, depth = 0) {
  if (typeof rawCommand !== 'string' || depth > MAX_WRAPPER_DEPTH) return false;
  const trimmed = rawCommand.trim().replace(/^shell:\s*/i, '').trim();
  if (!trimmed) return false;
  const statements = splitChainedStatements(trimmed);
  if (!statements || !statements.length) return false;
  for (let i = 0; i < statements.length - 1; i++) {
    if (!isPureSetupStatement(statements[i])) return false;
  }
  return isWaitSegment(statements.at(-1), depth);
}

function parseArgsObject(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw === 'string' && raw.trim().startsWith('{')) {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }
  return null;
}

export function isWaitInvocation(invocation) {
  if (typeof invocation === 'string') {
    const trimmed = invocation.trim();
    if (!trimmed) return false;
    if (/^shell:\s*/i.test(trimmed)) return isWaitShellCommand(trimmed);
    if (/^(?:mcp|tool):\s*/i.test(trimmed)) {
      const rest = trimmed.replace(/^(?:mcp|tool):\s*/i, '');
      return isWaitToolName(rest);
    }
    return isWaitToolName(trimmed) || isWaitShellCommand(trimmed);
  }
  if (!invocation || typeof invocation !== 'object') return false;

  const toolInfo = parseArgsObject(invocation.tool_info) ?? parseArgsObject(invocation.toolInfo);
  const paramsObj = parseArgsObject(toolInfo?.parameters)
    ?? parseArgsObject(invocation.parameters)
    ?? parseArgsObject(invocation.arguments)
    ?? parseArgsObject(invocation.input)
    ?? parseArgsObject(invocation.args);

  const rawTool = invocation.tool_name
    ?? invocation.tool
    ?? invocation.toolName
    ?? invocation.name
    ?? toolInfo?.name;

  if (typeof rawTool === 'string' && rawTool.trim() !== '') {
    const cleanedTool = rawTool.trim();
    if (isWaitToolName(cleanedTool)) return true;
    if (MCP_META_CALL_TOOL.test(cleanedTool)) {
      const nestedTool = paramsObj?.ToolName ?? paramsObj?.tool_name ?? paramsObj?.tool;
      return typeof nestedTool === 'string' && isWaitToolName(nestedTool);
    }
    if (!isKnownShellToolName(cleanedTool)) return false;
  }

  const rawCommand = paramsObj?.CommandLine
    ?? paramsObj?.command
    ?? paramsObj?.cmd
    ?? paramsObj?.command_line
    ?? paramsObj?.commandLine
    ?? invocation.CommandLine
    ?? invocation.command
    ?? invocation.cmd
    ?? invocation.command_line
    ?? invocation.commandLine;
  return typeof rawCommand === 'string' ? isWaitShellCommand(rawCommand) : false;
}

export function addInFlightWait(state, id) {
  if (!state || typeof state !== 'object') return;
  const key = typeof id === 'string' && id.trim() !== ''
    ? id.trim()
    : (typeof id === 'number' && Number.isFinite(id) ? String(id) : ANONYMOUS_WAIT_ID);
  const current = Array.isArray(state.inFlightWaits) ? state.inFlightWaits : [];
  if (!current.includes(key)) state.inFlightWaits = [...current, key];
  else state.inFlightWaits = current;
  state.waitingInFlight = state.inFlightWaits.length > 0;
}

export function removeInFlightWait(state, id) {
  if (!state || typeof state !== 'object') return;
  const current = Array.isArray(state.inFlightWaits) ? state.inFlightWaits : [];
  if (!current.length) {
    state.inFlightWaits = [];
    state.waitingInFlight = false;
    return;
  }
  const key = typeof id === 'string' && id.trim() !== ''
    ? id.trim()
    : (typeof id === 'number' && Number.isFinite(id) ? String(id) : ANONYMOUS_WAIT_ID);
  state.inFlightWaits = current.filter(entry => entry !== key);
  state.waitingInFlight = state.inFlightWaits.length > 0;
}

export function clearInFlightWaits(state) {
  if (!state || typeof state !== 'object') return;
  state.inFlightWaits = [];
  state.waitingInFlight = false;
}
