// Stateless role normalization and generic managed-CLI privilege classification.
//
// `role` auto-numbers the subagent name as-is (e.g. "backend" -> "backend1") and leaves
// `model` and `effort` unset (`null`) so every turn follows the target CLI's configured defaults.

export const FALLBACK_ROLE_DEFAULTS = Object.freeze({});

export const DEFAULT_HEADLESS_FALLBACK = Object.freeze({
  target: 'codex-cli',
  model: null,
  effort: null,
  lifetime: 'once',
});

const LEAD_ROLE_LABELS = new Set([
  'lead', 'team-lead', 'tech-lead', 'coordinator', 'manager',
]);

const REVIEW_ROLE_LABELS = new Set([
  'reviewer', 'code-reviewer', 'auditor',
]);

const SCOUT_ROLE_LABELS = new Set([
  'scout', 'researcher', 'investigator',
]);

function stripParenthetical(value, replace = () => ' ') {
  let text = String(value ?? '');
  let prev;
  do {
    prev = text;
    text = text.replace(/（[^（）]*）|\([^()]*\)/g, replace);
  } while (text !== prev);
  return text.replace(/\s+/g, ' ').trim();
}

export function normalizeRoleKey(rawRole) {
  if (typeof rawRole !== 'string') return '';
  const cleaned = stripParenthetical(rawRole)
    .replace(/`/g, '')
    .trim();
  if (!cleaned) return '';
  return cleaned.replace(/-?\d+$/u, '').trim() || cleaned;
}

function inferCliBrandTarget(roleKey) {
  const lower = String(roleKey ?? '').trim().toLowerCase();
  if (lower === 'agy' || lower === 'antigravity' || lower === 'agy-cli') return 'agy-cli';
  if (lower === 'claude' || lower === 'claude-cli') return 'claude-cli';
  if (lower === 'codex' || lower === 'codex-cli') return 'codex-cli';
  return null;
}

/**
 * Resolve stateless `{ target, model, effort, lifetime, roleKey, matched, source }` for a role label.
 * Always keeps `model: null` and `effort: null` so the target CLI's own configured defaults apply.
 */
export function resolveRoleDefaults(role) {
  const canonical = normalizeRoleKey(role);
  const brandTarget = inferCliBrandTarget(canonical);
  return {
    target: brandTarget ?? DEFAULT_HEADLESS_FALLBACK.target,
    model: null,
    effort: null,
    lifetime: 'once',
    roleKey: canonical || null,
    matched: false,
    source: 'default',
  };
}

/**
 * Classify a role label into `'lead' | 'review' | 'scout' | 'base'` using generic English role labels.
 */
export function classifyManagedRole(role) {
  const candidates = [
    normalizeRoleKey(role),
    ...(typeof role === 'string' && role.includes('/') ? role.split('/').map(s => normalizeRoleKey(s)) : []),
  ].filter(Boolean);
  if (candidates.some(item => REVIEW_ROLE_LABELS.has(item.toLowerCase())
      || /^(?:reviewer|code-reviewer|auditor)-/iu.test(item))) return 'review';
  if (candidates.some(item => LEAD_ROLE_LABELS.has(item.toLowerCase()))) return 'lead';
  if (candidates.some(item => SCOUT_ROLE_LABELS.has(item.toLowerCase()))) return 'scout';
  return 'base';
}

export const MANAGED_ROLE_TIERS = Object.freeze(['lead', 'review', 'scout', 'base']);

export function managedRoleTier(record) {
  if (record?.readOnlyScout === true) return 'scout';
  if (MANAGED_ROLE_TIERS.includes(record?.roleTier)) return record.roleTier;
  if (record?.roleTier !== undefined && record.roleTier !== null) return 'base';
  return classifyManagedRole(record?.role);
}

export function canCreateManagedChild(parent, child) {
  const parentTier = managedRoleTier(parent);
  if (parentTier === 'lead') return true;
  const childTier = managedRoleTier({ role: child.role, roleTier: child.roleTier });
  return parentTier === 'review' && childTier === 'scout' && child.readOnlyScout === true
    && child.target === 'codex-cli' && child.lifetime === 'once'
    && child.workspaceMode !== 'worktree' && child.proxyOverride === undefined;
}
