// Named model selection for the scoped state machine. This module is deliberately
// independent of agents.mjs: the durable agent registry keeps its old provider/model
// resolution, while scoped names accept a model ID or substring plus an optional effort.
//
// DSH's live catalog (session/modelCatalog) has this shape:
//   {
//     default: { provider, model, reasoningEffort? },
//     routableProviders: [providerId, ...],
//     groups: [{ id: providerId, models: [{
//       id, name, reasoning?: { efforts: [{ id, name }], defaultEffort? }
//     }] }]
//   }
// Older fixtures and adapters may expose `reasoningEfforts: ['high']` instead of
// `reasoning.efforts`; both are accepted, so a catalog is read the same way everywhere.

const text = value => typeof value === 'string' ? value.trim() : '';
const modelId = model => text(model?.id) || text(model?.model);
const providerId = group => text(group?.id) || text(group?.provider);

const failure = (code, message, details = {}) => Object.assign(new Error(message), { code, ...details });

const agyFamilies = Object.freeze({
  'gemini-4-carbon': Object.freeze(['low', 'medium', 'high']),
  'gemini-4-neon': Object.freeze(['low', 'medium', 'high', 'xhigh']),
});

export function agyFamily(id) {
  const match = /^(gemini-4-(?:carbon|neon))(?:-([a-z]+))?$/i.exec(id);
  if (!match) return undefined;
  const family = match[1].toLowerCase();
  const effort = match[2]?.toLowerCase();
  const tier = family === 'gemini-4-neon' && effort === 'max' ? 'xhigh' : effort;
  if (tier && !agyFamilies[family].includes(tier)) return undefined;
  return { family, effort, tier, tiers: agyFamilies[family] };
}

export function agyWireModel(model, effort) {
  const family = agyFamily(model);
  if (!family) return model;
  const requested = agyFamily(family.family + '-' + effort);
  return family.family + '-' + (family.tier ?? requested?.tier ?? 'high');
}

function groupsOf(catalog) {
  const groups = Array.isArray(catalog?.groups) ? catalog.groups : [];
  const routable = Array.isArray(catalog?.routableProviders)
    ? new Set(catalog.routableProviders.filter(provider => typeof provider === 'string'))
    : undefined;
  return groups.filter(group => group && Array.isArray(group.models) && group.models.length > 0
    && (!routable || routable.has(providerId(group))));
}

function entriesOf(catalog) {
  const entries = [];
  for (const group of groupsOf(catalog)) {
    for (const model of group.models) {
      const id = modelId(model);
      if (id) entries.push({ provider: providerId(group), model, id });
    }
  }
  return entries;
}

const equalId = (left, right) => Boolean(text(left)) && text(left).toLowerCase() === text(right).toLowerCase();
const knownId = (entry, query) => [entry.id, entry.model.resolvedModel, entry.model.model].some(id => equalId(id, query));
const catalogDefault = catalog => catalog?.default?.model
  ?? (typeof catalog?.defaultModel === 'string' ? catalog.defaultModel : catalog?.defaultModel?.model);

const CLI_PASS_THROUGH_EFFORTS = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max']);
const CLI_PROVIDER_BY_TARGET = Object.freeze({
  'codex-cli': 'openai',
  'claude-cli': 'claude-cli',
  'agy-cli': 'antigravity',
});

function cliCatalogTarget(catalog) {
  if (catalog?.visibleModelTarget) return catalog.visibleModelTarget;
  if (catalog?.headlessCliTarget) return catalog.headlessCliTarget;
  if (catalog?.agyCatalog) return 'agy-cli';
  if (Array.isArray(catalog?.routableProviders) && catalog.routableProviders.length === 1
      && catalog.routableProviders[0] === 'claude-cli') return 'claude-cli';
  if (/Codex CLI/i.test(String(catalog?.note ?? ''))) return 'codex-cli';
  return undefined;
}

function assertSafeCliModelId(raw, available = []) {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw failure('model-required', available.length
      ? `A model ID or substring is required. Available model IDs: ${available.join(', ')}.`
      : 'A model ID or substring is required; the target catalog lists no models.', { availableModels: available });
  }
  const wanted = raw.trim();
  if (/[\s\x00-\x1f\x7f]/u.test(wanted) || wanted.startsWith('-')) {
    throw failure('invalid-model',
      `Invalid model ID "${wanted}": model IDs must not contain whitespace, control characters, or a leading "-".`);
  }
  return wanted;
}

function normalizeCliPassThroughEffort(cliTarget, modelName, rawEffort) {
  const wanted = text(rawEffort).toLowerCase();
  if (!wanted) return null;
  const normalized = wanted === 'ultra' ? (cliTarget === 'codex-cli' ? 'ultra' : 'max') : wanted;
  const allowed = cliTarget === 'codex-cli'
    ? ['none', 'minimal', ...CLI_PASS_THROUGH_EFFORTS, 'ultra']
    : CLI_PASS_THROUGH_EFFORTS;
  if (!allowed.includes(normalized)) {
    throw failure('effort-not-supported',
      `Model "${modelName}" does not support reasoning effort "${text(rawEffort)}". Supported efforts: ${CLI_PASS_THROUGH_EFFORTS.join(', ')}.`,
      { availableEfforts: [...CLI_PASS_THROUGH_EFFORTS] });
  }
  return normalized;
}

/** Apply the user's ordering while retaining native model metadata. */
export function filterModelCatalog(catalog, target, models) {
  const native = entriesOf(catalog);
  const provider = CLI_PROVIDER_BY_TARGET[target];
  const groups = [];
  for (const id of models) {
    const family = target === 'agy-cli' ? agyFamily(id) : undefined;
    const wireId = family && agyWireModel(id);
    const entry = (family?.tier && native.find(item => knownId(item, wireId)))
      || native.find(item => knownId(item, id))
      || (wireId && native.find(item => knownId(item, wireId)));
    const groupId = entry?.provider || provider;
    const model = { ...entry?.model, id };
    if (family) {
      const tiers = family.tier ? [family.tier] : family.tiers;
      model.reasoning = { ...model.reasoning,
        efforts: tiers.map(tier => ({ id: tier })), defaultEffort: family.tier ?? 'high' };
    } else if (!Array.isArray(model.reasoning?.efforts) && !Array.isArray(model.reasoningEfforts)) {
      model.reasoning = { ...model.reasoning,
        efforts: CLI_PASS_THROUGH_EFFORTS.map(tier => ({ id: tier })) };
    }
    if (groups.at(-1)?.id === groupId) groups.at(-1).models.push(model);
    else groups.push({ id: groupId, models: [model] });
  }
  const filtered = { ...catalog, groups, routableProviders: groups.map(group => group.id),
    visibleModelTarget: target, defaultModel: undefined, default: undefined };
  if (catalog !== undefined) {
    Object.defineProperty(filtered, 'nativeCatalog', { value: catalog, configurable: true });
  }
  const defaults = entriesOf(filtered);
  const nativeDefault = catalogDefault(catalog);
  const preferred = catalog?.defaultModelExplicit === false ? undefined
    : defaults.find(entry => knownId(entry, nativeDefault)
      || familyAlias(filtered, entry, nativeDefault, catalog?.default?.reasoningEffort));
  const selected = preferred ?? defaults[0];
  if (selected) {
    const tier = preferred && familyAlias(filtered, preferred, nativeDefault, catalog?.default?.reasoningEffort)?.tier;
    const reasoningEffort = tier || (preferred && catalog?.default?.reasoningEffort) || undefined;
    filtered.default = { provider: selected.provider, model: selected.id, ...(reasoningEffort ? { reasoningEffort } : {}) };
  }
  return filtered;
}

function familyAlias(catalog, entry, query, effort) {
  if (catalog?.visibleModelTarget !== 'agy-cli') return undefined;
  const requested = agyFamily(query);
  const configured = agyFamily(entry.id);
  if (!requested || !configured || requested.family !== configured.family) return undefined;
  const alias = requested.tier ? requested : effort && agyFamily(requested.family + '-' + effort);
  return alias?.tier && (!configured.tier || alias.tier === configured.tier) ? alias : undefined;
}

/** A model's advertised efforts, normalized to objects with a string `id`. */
function modelEfforts(model) {
  const efforts = model?.reasoning?.efforts ?? model?.reasoningEfforts;
  if (!Array.isArray(efforts)) return [];
  return efforts
    .map(effort => typeof effort === 'string' ? { id: effort } : effort)
    .filter(effort => text(effort?.id));
}

/** The model's own default effort, when the catalog advertises one. */
function modelDefaultEffort(model) {
  return text(model?.reasoning?.defaultEffort) || text(model?.defaultEffort) || undefined;
}

/**
 * Compact catalog view shared with `futureaide_status`.
 * Models are listed in catalog order (provider groups, then each group's models),
 * without duplicates; `defaultModel` is the full default ID or null.
 * @param {object} catalog Raw target catalog.
 * @returns {{models: string[], defaultModel: string|null}}
 */
export function modelCatalogSummary(catalog) {
  const models = [];
  for (const entry of entriesOf(catalog)) {
    if (!models.includes(entry.id)) models.push(entry.id);
  }
  return { models, defaultModel: text(catalogDefault(catalog)) || null };
}

/**
 * Find one catalog entry by full ID or substring.
 * Matching is case-insensitive. An exact ID wins over every substring; when several
 * entries match a substring, the first in catalog order wins. A miss reports the
 * available full IDs so the caller can correct the request without guessing.
 */
function findCatalogModel(catalog, query) {
  const wanted = text(query);
  const available = modelCatalogSummary(catalog).models;
  if (!wanted) {
    throw failure('model-required', available.length
      ? `A model ID or substring is required. Available model IDs: ${available.join(', ')}.`
      : 'A model ID or substring is required; the target catalog lists no models.', { availableModels: available });
  }
  const entries = entriesOf(catalog);
  const lower = wanted.toLowerCase();
  const exact = entries.find(entry => entry.id.toLowerCase() === lower);
  if (exact) return exact;
  const alias = entries.find(entry => familyAlias(catalog, entry, wanted));
  if (alias) return alias;
  if (catalog?.agyCatalog && !catalog.visibleModelTarget && agyFamily(wanted)) {
    const wireModel = agyWireModel(wanted);
    const native = entries.find(entry => equalId(entry.id, wireModel));
    if (native) return native;
  }
  const exactFamily = catalog?.visibleModelTarget === 'agy-cli' && Object.hasOwn(agyFamilies, lower);
  const partial = !exactFamily && entries.find(entry => entry.id.toLowerCase().includes(lower));
  if (partial) return partial;
  throw failure('model-not-found', available.length
    ? `Unknown model "${wanted}". Available model IDs: ${available.join(', ')}.`
    : `Unknown model "${wanted}". The target catalog lists no available model IDs.`, { availableModels: available });
}

/** Canonical effort ID advertised by this model, or a clear refusal. */
function resolveCatalogEffort(model, effort) {
  const wanted = text(effort);
  const efforts = modelEfforts(model);
  const available = efforts.map(item => text(item.id));
  const exact = wanted ? efforts.find(item => text(item.id).toLowerCase() === wanted.toLowerCase()) : undefined;
  if (!exact) {
    throw failure('effort-not-supported', available.length
      ? `Model "${modelId(model)}" does not support reasoning effort "${wanted}". Supported efforts: ${available.join(', ')}.`
      : `Model "${modelId(model)}" does not advertise any reasoning effort.`, { availableEfforts: available });
  }
  return text(exact.id);
}

function copySelection(selection) {
  if (!selection || typeof selection.model !== 'string' || !selection.model) return undefined;
  return {
    provider: text(selection.provider),
    model: text(selection.model),
    ...(text(selection.reasoningEffort) ? { reasoningEffort: text(selection.reasoningEffort) } : {}),
  };
}

/**
 * Resolve a requested selection against a live catalog.
 *
 * - `model` plus optional `effort`: find the model, validate the effort, and use the
 *   model's advertised default effort when `effort` is omitted.
 * - `effort` alone: only valid when this name already has an explicit pin; the pin's
 *   model is the one validated. This deliberately never falls back to the current
 *   host default, because doing so would turn "follow the default" into a new pin.
 * - neither: return the existing pin (for freezing later dispatches), or undefined.
 *
 * @param {object} catalog Raw target catalog.
 * @param {{model?: string, effort?: string}} input Caller's request.
 * @param {{pinned?: object}} [options] Existing explicit selection for this name.
 * @returns {{provider: string, model: string, reasoningEffort?: string}|undefined}
 */
export function resolveModelSelection(catalog, input = {}, { pinned } = {}) {
  const hasModel = input.model !== undefined && input.model !== null;
  const hasEffort = input.effort !== undefined && input.effort !== null;
  const existing = copySelection(pinned);
  if (!hasModel && !hasEffort) return existing;

  if (!hasModel) {
    if (!existing) {
      throw failure('model-required-for-effort',
        'Provide model together with effort: this name has no explicitly selected model yet. An effort alone cannot be based on the host default.');
    }
    const entry = entriesOf(catalog).find(item => (equalId(item.id, existing.model)
      || familyAlias(catalog, item, existing.model, existing.reasoningEffort ?? 'high'))
      && (!existing.provider || item.provider === existing.provider));
    if (!entry) {
      const available = modelCatalogSummary(catalog).models;
      throw failure('model-not-found', available.length
        ? `The selected model "${existing.model}" is no longer available. Provide model together with effort. Available model IDs: ${available.join(', ')}.`
        : `The selected model "${existing.model}" is no longer available; the target catalog lists no models.`, { availableModels: available });
    }
    return {
      provider: entry.provider || existing.provider,
      model: entry.id,
      reasoningEffort: resolveCatalogEffort(entry.model, familyEffort(catalog, entry, input.effort) ?? input.effort),
    };
  }

  const entry = findCatalogModel(catalog, input.model);
  const effort = hasEffort ? resolveCatalogEffort(entry.model, familyEffort(catalog, entry, input.effort) ?? input.effort)
    : familyAlias(catalog, entry, input.model)?.tier ?? modelDefaultEffort(entry.model);
  return {
    provider: entry.provider,
    model: entry.id,
    ...(effort ? { reasoningEffort: effort } : {}),
  };
}

/** Name-level intent, with a fallback for records written before CLI selections were pinned. */
export function storedModelPin(record) {
  const dispatch = record?.task?.dispatches?.findLast(item => item.accepted === true && (item.deliverySelection?.model || item.model?.model));
  const prior = dispatch?.deliverySelection ?? dispatch?.model ?? record?.task?.modelSelection ?? record?.creationSelection;
  const pin = record?.modelPin ?? prior;
  if (pin?.model) {
    const effort = pin.reasoningEffort ?? (prior?.model === pin.model ? prior.reasoningEffort : undefined);
    return { ...pin, ...(effort !== undefined ? { reasoningEffort: effort } : {}) };
  }
  return record?.resumeSessionId !== undefined && typeof record.model === 'string' && record.model
    ? { model: record.model } : undefined;
}

/** True when two selections name the same provider, model and effort. */
export function sameModelSelection(left, right) {
  if (!left || !right) return false;
  return text(left.provider) === text(right.provider)
    && text(left.model) === text(right.model)
    && (text(left.reasoningEffort) || undefined) === (text(right.reasoningEffort) || undefined);
}

/** Full model ID for a persisted display value, or null when it is not known yet. */
export function actualModelName(value) {
  if (typeof value === 'string') return text(value) || null;
  return text(value?.model) || null;
}

export const EFFORT_ORDER = Object.freeze(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
export const FACTORY_MODEL_DEFAULT_EFFORTS = Object.freeze({ 'gpt-6.2-astra': 'high' });

function familyEffort(catalog, entry, effort) {
  const family = catalog?.visibleModelTarget === 'agy-cli' && agyFamily(entry.id);
  return family ? familyAlias(catalog, entry, family.family + '-' + text(effort))?.tier : undefined;
}

function findExactCatalogEntry(catalog, query) {
  const wanted = text(query);
  if (!wanted || !catalog) return undefined;
  const entries = entriesOf(catalog);
  const lower = wanted.toLowerCase();
  const exact = entries.find(entry => entry.id.toLowerCase() === lower);
  if (exact) return exact;
  const alias = entries.find(entry => familyAlias(catalog, entry, wanted));
  if (alias) return alias;
  if (catalog?.agyCatalog && !catalog.visibleModelTarget && agyFamily(wanted)) {
    const wireModel = agyWireModel(wanted);
    return entries.find(entry => equalId(entry.id, wireModel));
  }
}

const NON_FAMILY_WORDS = new Set([
  'gemini', 'claude', 'gpt', 'openai', 'anthropic', 'google', 'antigravity',
  'preview', 'latest', 'fast', 'stable', 'experimental', 'exp', 'alpha', 'beta', 'legacy', 'default', 'off',
  ...EFFORT_ORDER,
]);
const AGY_TIER_SUFFIX = /-(low|medium|high|xhigh|max)$/i;

function findShortFamilyEntry(catalog, query, agyEffort) {
  const family = query.toLowerCase();
  if (!/^[a-z]+$/.test(family) || NON_FAMILY_WORDS.has(family)) return undefined;
  // Prefer native metadata for duplicate IDs and keep any display-only tiers.
  const entries = new Map();
  for (const entry of [...entriesOf(catalog?.nativeCatalog), ...entriesOf(catalog)]) {
    const id = entry.id.toLowerCase();
    if (!entries.has(id)) entries.set(id, entry);
  }
  const match = [...entries.values()].find(entry => {
    // Family names follow the model prefix, with the version before or after the family.
    const parts = entry.id.toLowerCase().split('-').slice(1);
    return parts.find(part => !/^v?\d+(?:\.\d+)*$/.test(part)) === family;
  });
  if (!match || !agyEffort || !AGY_TIER_SUFFIX.test(match.id)) return match;
  const tieredId = match.id.toLowerCase().replace(AGY_TIER_SUFFIX, '') + '-' + text(agyEffort).toLowerCase();
  return entries.get(tieredId) ?? match;
}

function buildCliPassThroughSelection(cliTarget, wanted, input, { pinned, config = {}, inheritedOnly = false } = {}) {
  const provider = CLI_PROVIDER_BY_TARGET[cliTarget] ?? cliTarget;
  const normalizedDefaults = { ...FACTORY_MODEL_DEFAULT_EFFORTS, ...Object.fromEntries(
    Object.entries(config.modelDefaultEfforts ?? {}).map(([key, value]) => [key.toLowerCase(), value]),
  ) };
  if (cliTarget === 'agy-cli') {
    const family = agyFamily(wanted);
    if (family) {
      const explicit = input.effort !== undefined && input.effort !== null;
      const inheritedEffort = !explicit && pinned?.model && equalId(agyWireModel(pinned.model, pinned.reasoningEffort), agyWireModel(wanted, pinned.reasoningEffort))
        ? text(pinned.reasoningEffort) : '';
      const configuredEffort = normalizedDefaults[wanted.toLowerCase()] ?? normalizedDefaults[family.family];
      if (family.tier && explicit) {
        const requested = agyFamily(family.family + '-' + text(input.effort))?.tier;
        if (requested !== family.tier) {
          throw failure('effort-not-supported',
            `Model "${wanted}" does not support reasoning effort "${text(input.effort)}". Supported efforts: ${family.tier}.`,
            { availableEfforts: [family.tier] });
        }
      }
      const effortSource = explicit ? 'explicit'
        : family.tier ? (inheritedOnly ? 'inherited' : 'model-default')
          : inheritedEffort ? 'inherited'
            : configuredEffort ? 'model-default' : 'model-default';
      const rawEffort = explicit ? text(input.effort)
        : family.tier ?? (inheritedEffort || configuredEffort || 'high');
      const tier = family.tier ?? agyFamily(family.family + '-' + rawEffort)?.tier;
      let selectedEffort = tier;
      if (!selectedEffort) {
        const idx = EFFORT_ORDER.indexOf(rawEffort.toLowerCase());
        if (idx < 0) {
          throw failure('effort-not-supported',
            `Unknown reasoning effort "${rawEffort}". Supported efforts: ${family.tiers.join(', ')}.`,
            { availableEfforts: [...family.tiers] });
        }
        const ranked = family.tiers.map(v => ({ value: v, index: EFFORT_ORDER.indexOf(v) }))
          .filter(v => v.index >= 0)
          .sort((a, b) => Math.abs(a.index - idx) - Math.abs(b.index - idx) || a.index - b.index);
        selectedEffort = ranked[0].value;
      }
      const selectedModel = family.tier ? agyWireModel(wanted) : family.family;
      return {
        provider,
        model: selectedModel,
        reasoningEffort: selectedEffort,
        requestedEffort: rawEffort,
        effortSource,
        selectedEffort,
        ...(selectedEffort.toLowerCase() !== rawEffort.toLowerCase() && !(family.family === 'gemini-4-neon' && rawEffort.toLowerCase() === 'max' && selectedEffort === 'xhigh')
          ? { effortAdjustment: { supportedEfforts: [...family.tiers], reason: 'nearest-supported-effort' } } : {}),
      };
    }
    const suffixMatch = AGY_TIER_SUFFIX.exec(wanted);
    if (suffixMatch && input.effort === undefined) {
      const tier = suffixMatch[1].toLowerCase();
      return {
        provider,
        model: wanted,
        reasoningEffort: tier,
        requestedEffort: tier,
        effortSource: inheritedOnly ? 'inherited' : 'model-default',
        selectedEffort: tier,
      };
    }
  }
  const explicit = input.effort !== undefined && input.effort !== null;
  const samePinEffort = !explicit && pinned?.model && equalId(pinned.model, wanted) ? text(pinned.reasoningEffort) : '';
  const customDefault = !explicit ? normalizedDefaults[wanted.toLowerCase()] : undefined;
  const rawChosen = explicit ? input.effort : (samePinEffort || customDefault || '');
  const selectedEffort = rawChosen ? normalizeCliPassThroughEffort(cliTarget, wanted, rawChosen) : null;
  const effortSource = explicit ? 'explicit'
    : samePinEffort ? 'inherited'
      : customDefault ? 'model-default' : null;
  return {
    provider,
    model: wanted,
    ...(selectedEffort ? { reasoningEffort: selectedEffort } : {}),
    requestedEffort: selectedEffort,
    effortSource,
    selectedEffort,
  };
}

/** Resolve a new dispatch without changing the legacy pin resolution contract. */
export function resolveDispatchSelection(catalog, input = {}, { pinned, current, config = {}, cliTarget = cliCatalogTarget(catalog) } = {}) {
  const hasExplicitModel = input.model !== undefined && input.model !== null;
  const explicit = input.effort !== undefined && input.effort !== null;
  let entry;
  let shortAgyFamily;

  if (cliTarget && hasExplicitModel) {
    const wanted = assertSafeCliModelId(input.model, modelCatalogSummary(catalog).models);
    entry = findExactCatalogEntry(catalog, wanted);
    if (!entry) {
      const nativeCatalog = catalog?.nativeCatalog;
      entry = findExactCatalogEntry(nativeCatalog, wanted);
      if (entry) {
        catalog = nativeCatalog;
      } else {
        const agyEffort = cliTarget === 'agy-cli' ? input.effort : undefined;
        entry = findShortFamilyEntry(catalog, wanted, agyEffort);
        if (!entry) return buildCliPassThroughSelection(cliTarget, wanted, input, { pinned, config });
        if (cliTarget === 'agy-cli') shortAgyFamily = agyFamily(entry.id);
      }
    }
  }

  const filtered = Boolean(catalog?.visibleModelTarget);
  const fallback = pinned || (!filtered && current) || catalog?.default;
  const query = input.model ?? fallback?.model ?? catalogDefault(catalog);
  const rawFamily = shortAgyFamily ?? (catalog?.agyCatalog && !filtered ? agyFamily(query) : undefined);
  const nativeFamily = input.model || !rawFamily?.tier ? rawFamily : undefined;
  const entries = entriesOf(catalog);
  if (!entry && !entries.length) {
    if (cliTarget && !hasExplicitModel && pinned?.model) {
      const wantedPin = assertSafeCliModelId(pinned.model);
      return buildCliPassThroughSelection(cliTarget, wantedPin, explicit ? { effort: input.effort } : {}, {
        pinned, config, inheritedOnly: !explicit,
      });
    }
    if (filtered) throw failure('model-not-found', 'No models are allowed for this backend. Update its models list.', { availableModels: [] });
    throw failure('model-catalog-unavailable', 'The target model catalog is unavailable or empty.');
  }
  if (hasExplicitModel) entry ??= findCatalogModel(catalog, query);
  else {
    const provider = text(fallback?.provider).toLowerCase();
    entry = entries.find(item => (!provider || item.provider.toLowerCase() === provider)
      && (knownId(item, query) || familyAlias(catalog, item, query, fallback?.reasoningEffort ?? 'high')
        || (nativeFamily && equalId(item.id, agyWireModel(query, fallback?.reasoningEffort)))));
    if (!entry) {
      if (cliTarget && pinned?.model) {
        const wantedPin = assertSafeCliModelId(pinned.model, modelCatalogSummary(catalog).models);
        if (catalog?.nativeCatalog) {
          const nativeMatch = findExactCatalogEntry(catalog.nativeCatalog, wantedPin);
          if (nativeMatch) {
            return resolveDispatchSelection(catalog.nativeCatalog,
              { model: wantedPin, ...(explicit ? { effort: input.effort } : {}) },
              { pinned, current, config });
          }
        }
        return buildCliPassThroughSelection(cliTarget, wantedPin, explicit ? { effort: input.effort } : {}, {
          pinned, config, inheritedOnly: !explicit,
        });
      }
      const availableModels = modelCatalogSummary(catalog).models;
      throw failure('model-not-found', 'The effective model "' + text(query) + '" is not present in the target catalog.'
        + (filtered ? ' Available model IDs: ' + availableModels.join(', ') + '.' : ''), { availableModels });
    }
  }
  if (nativeFamily && !nativeFamily.tier && entry.id !== nativeFamily.family) {
    entry = { ...entry, id: nativeFamily.family };
  }
  const normalized = { ...FACTORY_MODEL_DEFAULT_EFFORTS, ...Object.fromEntries(
    Object.entries(config.modelDefaultEfforts ?? {}).map(([key, value]) => [key.toLowerCase(), value]),
  ) };
  const keys = [entry.id, entry.model?.resolvedModel, entry.model?.model].filter(v => text(v)).map(v => text(v).toLowerCase());
  const key = keys.find(k => Object.hasOwn(normalized, k));
  const aliasEffort = familyAlias(catalog, entry, query)?.effort ?? (shortAgyFamily ? undefined : nativeFamily?.effort);
  const explicitEffort = explicit ? input.effort : input.model ? aliasEffort : undefined;
  const configuredFamily = !shortAgyFamily && catalog?.visibleModelTarget === 'agy-cli' && agyFamily(entry.id);
  const fixedTier = configuredFamily?.tier;
  const pinnedTier = !input.model && configuredFamily && agyFamily(pinned?.model)?.tier;
  const inheritedEffort = pinnedTier || text(pinned?.reasoningEffort) || undefined;
  const agyDefaultEffort = configuredFamily
    ? (!input.model && !pinned && text(fallback?.reasoningEffort)) || modelDefaultEffort(entry.model) : undefined;
  const modelEffort = aliasEffort ?? (key ? normalized[key] : agyDefaultEffort ?? (nativeFamily ? 'high' : undefined));
  const effortSource = explicitEffort !== undefined ? 'explicit' : inheritedEffort ? 'inherited' : modelEffort ? 'model-default' : 'global-default';
  const requestedEffort = text(explicitEffort ?? inheritedEffort ?? modelEffort ?? config.defaultEffort ?? 'max');
  const raw = entry.model?.reasoning?.efforts ?? entry.model?.reasoningEfforts;
  if (!Array.isArray(raw)) {
    if (cliTarget) {
      const chosen = explicit ? normalizeCliPassThroughEffort(cliTarget, entry.id, input.effort)
        : (inheritedEffort || modelEffort || null);
      return {
        provider: entry.provider || CLI_PROVIDER_BY_TARGET[cliTarget],
        model: entry.id,
        ...(chosen ? { reasoningEffort: chosen } : {}),
        requestedEffort: chosen,
        effortSource: chosen ? effortSource : null,
        selectedEffort: chosen,
      };
    }
    throw failure('effort-capability-unknown', 'Model "' + entry.id + '" does not declare reasoning effort capabilities.');
  }
  const available = nativeFamily?.tiers ?? modelEfforts(entry.model).map(item => text(item.id));
  if (!available.length) {
    if (explicit) throw failure('effort-not-supported', 'Model "' + entry.id + '" does not support selectable reasoning effort.', { availableEfforts: [] });
    return { provider: entry.provider, model: entry.id, requestedEffort: null, effortSource: null, selectedEffort: null };
  }
  if (fixedTier && explicit) resolveCatalogEffort(entry.model, familyEffort(catalog, entry, input.effort) ?? input.effort);
  let selected = familyEffort(catalog, entry, requestedEffort)
    ?? (nativeFamily ? agyFamily(nativeFamily.family + '-' + requestedEffort)?.tier : undefined)
    ?? available.find(v => v.toLowerCase() === requestedEffort.toLowerCase());
  if (!selected) {
    const index = EFFORT_ORDER.indexOf(requestedEffort.toLowerCase());
    if (index < 0) throw failure('effort-not-supported', 'Unknown reasoning effort "' + requestedEffort + '". Supported efforts: ' + available.join(', ') + '.', { availableEfforts: available });
    // DSH calls the disabled level "off"; preserve its wire value.
    const rank = value => EFFORT_ORDER.indexOf(value.toLowerCase() === 'off' ? 'none' : value.toLowerCase());
    const ranked = available.map(v => ({ value: v, index: rank(v) })).filter(v => v.index >= 0)
      .sort((a, b) => Math.abs(a.index - index) - Math.abs(b.index - index) || a.index - b.index);
    if (!ranked.length) throw failure('effort-capability-unknown', 'Model "' + entry.id + '" exposes no comparable reasoning effort.', { availableEfforts: available });
    selected = ranked[0].value;
  }
  const selectedModel = shortAgyFamily || nativeFamily?.tier ? agyWireModel(nativeFamily.family, selected) : entry.id;
  return { provider: entry.provider, model: selectedModel, reasoningEffort: selected, requestedEffort, effortSource, selectedEffort: selected,
    ...(selected.toLowerCase() !== requestedEffort.toLowerCase() ? { effortAdjustment: { supportedEfforts: available, reason: 'nearest-supported-effort' } } : {}) };
}
