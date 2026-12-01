import { canonicalDigest16, canonicalDigestHex } from './canonical.js';
import {
  FORBIDDEN_KEY_NAMES,
  ProfileInputSchema,
  ProfilePackLayerSchema,
  type CommandRule,
  type InertProgramRule,
  type PartyDefinition,
  type ProfileInput,
  type ProfilePackLayer,
  type ProtectedPathRule,
  type ResourceDefinition,
} from './schema.js';

const COMPILED_PROFILE_BRAND = Symbol('sheepdog.compiledProfile');

export interface CompiledProfile {
  readonly [COMPILED_PROFILE_BRAND]: true;
  readonly version: string;
  readonly digest: string;
  readonly data: ProfileInput;
  readonly partyById: ReadonlyMap<string, PartyDefinition>;
  readonly partyBySenderKey: ReadonlyMap<string, PartyDefinition>;
  readonly resourceById: ReadonlyMap<string, ResourceDefinition>;
  readonly resourceByAlias: ReadonlyMap<string, ResourceDefinition>;
  readonly commandRulesByProgram: ReadonlyMap<string, readonly CommandRule[]>;
  readonly inertByProgram: ReadonlyMap<string, readonly InertProgramRule[]>;
  readonly ignoredChannels: ReadonlySet<string>;
  readonly selfBotSenderRefs: ReadonlySet<string>;
  readonly selfBotSenderKeys: ReadonlySet<string>;
  readonly botSenderRefs: ReadonlySet<string>;
}

export function isCompiledProfile(value: unknown): value is CompiledProfile {
  return (
    typeof value === 'object' &&
    value !== null &&
    COMPILED_PROFILE_BRAND in value
  );
}

export function assertNoForbiddenKeys(value: unknown, path = '$'): void {
  if (value === null || typeof value !== 'object') {
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      assertNoForbiddenKeys(value[i], `${path}[${String(i)}]`);
    }
    return;
  }
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_KEY_NAMES.has(key)) {
      throw new Error(`Forbidden property key '${key}' at ${path}`);
    }
  }
  for (const [k, v] of Object.entries(value)) {
    assertNoForbiddenKeys(v, `${path}.${k}`);
  }
}

function mergeById<T extends { readonly id: string }>(
  base: readonly T[],
  overlay: readonly T[] | undefined,
  disabledIds: readonly string[] | undefined,
): T[] {
  const disabled = new Set(disabledIds ?? []);
  const order: string[] = [];
  const byId = new Map<string, T>();

  for (const item of base) {
    if (disabled.has(item.id)) continue;
    order.push(item.id);
    byId.set(item.id, item);
  }
  for (const item of overlay ?? []) {
    if (disabled.has(item.id)) continue;
    if (!byId.has(item.id)) {
      order.push(item.id);
    }
    byId.set(item.id, item);
  }

  const out: T[] = [];
  for (const id of order) {
    const entry = byId.get(id);
    if (entry !== undefined) {
      out.push(entry);
    }
  }
  return out;
}

function mergeUniqueStrings(
  base: readonly string[],
  overlay: readonly string[] | undefined,
): string[] {
  if (overlay === undefined) {
    return [...base];
  }
  const seen = new Set(base);
  const out = [...base];
  for (const s of overlay) {
    if (!seen.has(s)) {
      seen.add(s);
      out.push(s);
    }
  }
  return out;
}

function mergeProtectedPathsMonotonic(
  base: readonly ProtectedPathRule[],
  overlay: readonly ProtectedPathRule[] | undefined,
): ProtectedPathRule[] {
  const order: string[] = [];
  const byId = new Map<string, ProtectedPathRule>();
  for (const item of base) {
    order.push(item.id);
    byId.set(item.id, item);
  }
  for (const item of overlay ?? []) {
    const prev = byId.get(item.id);
    if (prev === undefined) {
      order.push(item.id);
      byId.set(item.id, item);
    } else {
      // Pack layers can only tighten protectedPaths: union patterns, union tags, never downgrade read_and_write -> write_only
      byId.set(item.id, {
        id: item.id,
        pathPatterns: mergeUniqueStrings(prev.pathPatterns, item.pathPatterns),
        tags: Array.from(new Set([...prev.tags, ...item.tags])),
        appliesTo:
          prev.appliesTo === 'read_and_write' || item.appliesTo === 'read_and_write'
            ? 'read_and_write'
            : 'write_only',
      });
    }
  }
  return order.map((id) => byId.get(id)!);
}

function mergeCommandRulesMonotonic(
  base: readonly CommandRule[],
  overlay: readonly CommandRule[] | undefined,
): CommandRule[] {
  const order: string[] = [];
  const byId = new Map<string, CommandRule>();
  for (const item of base) {
    order.push(item.id);
    byId.set(item.id, item);
  }
  for (const item of overlay ?? []) {
    const prev = byId.get(item.id);
    if (prev === undefined) {
      order.push(item.id);
      byId.set(item.id, item);
    } else {
      // Pack overrides on an existing commandRule cannot retarget, narrow its matcher, or strip resourceExtract;
      // keep the base matcher & existing resourceExtract intact and only allow adding tags / note.
      byId.set(item.id, {
        ...prev,
        tags: Array.from(new Set([...prev.tags, ...item.tags])),
        ...(prev.resourceExtract === undefined && item.resourceExtract !== undefined
          ? { resourceExtract: item.resourceExtract }
          : {}),
        ...(item.note !== undefined ? { note: item.note } : {}),
      });
    }
  }
  return order.map((id) => byId.get(id)!);
}

function mergeInertProgramsMonotonic(
  base: readonly InertProgramRule[],
  overlay: readonly InertProgramRule[] | undefined,
  disabledIds: readonly string[] | undefined,
): InertProgramRule[] {
  const disabled = new Set(disabledIds ?? []);
  const order: string[] = [];
  const byId = new Map<string, InertProgramRule>();
  for (const item of base) {
    if (disabled.has(item.id)) continue;
    order.push(item.id);
    byId.set(item.id, item);
  }
  for (const item of overlay ?? []) {
    if (disabled.has(item.id)) continue;
    const prev = byId.get(item.id);
    if (prev === undefined) {
      order.push(item.id);
      byId.set(item.id, item);
    } else {
      // Pack overrides on existing inertPrograms cannot strip disqualifyingFlags or raise maxPositionals
      const mergedDisq = mergeUniqueStrings(prev.disqualifyingFlags ?? [], item.disqualifyingFlags);
      const mergedMaxPos =
        prev.maxPositionals !== undefined && item.maxPositionals !== undefined
          ? Math.min(prev.maxPositionals, item.maxPositionals)
          : (prev.maxPositionals ?? item.maxPositionals);
      byId.set(item.id, {
        ...prev,
        ...(mergedDisq.length > 0 ? { disqualifyingFlags: mergedDisq } : {}),
        ...(mergedMaxPos !== undefined ? { maxPositionals: mergedMaxPos } : {}),
      });
    }
  }
  return order.map((id) => byId.get(id)!);
}

function mergeSenderBindings(
  base: readonly { readonly source: string; readonly ref: string }[] | undefined,
  overlay: readonly { readonly source: string; readonly ref: string }[] | undefined,
): { readonly source: string; readonly ref: string }[] | undefined {
  if (base === undefined && overlay === undefined) {
    return undefined;
  }
  const seen = new Set<string>();
  const out: { readonly source: string; readonly ref: string }[] = [];
  for (const entry of [...(base ?? []), ...(overlay ?? [])]) {
    const key = `${entry.source}\0${entry.ref}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push(entry);
    }
  }
  return out;
}

/**
 * Purely merges a validated base profile with ordered pack layers (`extends` / `profile.d/`),
 * applying `disabledIds` and overriding or appending rules by `id` while enforcing monotonic
 * security floors on `protectedPaths` and `commandRules`, then re-validating the merged result.
 */
export function mergeProfileLayers(
  baseInput: unknown,
  layerInputs: readonly unknown[],
): ProfileInput {
  assertNoForbiddenKeys(baseInput, 'base');
  let merged = ProfileInputSchema.parse(baseInput);

  for (let idx = 0; idx < layerInputs.length; idx += 1) {
    const rawLayer = layerInputs[idx];
    assertNoForbiddenKeys(rawLayer, `layer[${String(idx)}]`);
    const layer: ProfilePackLayer = ProfilePackLayerSchema.parse(rawLayer);
    const dis = layer.disabledIds;
    const mergedSelfBotSenders = mergeSenderBindings(
      merged.routing.selfBotSenders,
      layer.routing?.selfBotSenders,
    );

    const mergedPersona =
      layer.persona !== undefined
        ? {
            ...merged.persona,
            ...(layer.persona.assistantName !== undefined
              ? { assistantName: layer.persona.assistantName }
              : {}),
            ...(layer.persona.ownerPartyId !== undefined
              ? { ownerPartyId: layer.persona.ownerPartyId }
              : {}),
            ...(layer.persona.triagePartyId !== undefined
              ? { triagePartyId: layer.persona.triagePartyId }
              : {}),
            ...(layer.persona.commonPlaybook !== undefined
              ? { commonPlaybook: layer.persona.commonPlaybook }
              : {}),
            ...(layer.persona.vipPlaybook !== undefined
              ? { vipPlaybook: layer.persona.vipPlaybook }
              : {}),
          }
        : merged.persona;

    const nextCandidate: ProfileInput = {
      schemaVersion: 1,
      persona: mergedPersona,
      kernelParams: layer.kernelParams ?? merged.kernelParams,
      lexicon: {
        parties: mergeById(merged.lexicon.parties, layer.lexicon?.parties, dis?.parties),
        resources: mergeById(merged.lexicon.resources, layer.lexicon?.resources, dis?.resources),
        protectedPaths: mergeProtectedPathsMonotonic(
          merged.lexicon.protectedPaths,
          layer.lexicon?.protectedPaths,
        ),
        inertPrograms: mergeInertProgramsMonotonic(
          merged.lexicon.inertPrograms,
          layer.lexicon?.inertPrograms,
          dis?.inertPrograms,
        ),
        commandRules: mergeCommandRulesMonotonic(
          merged.lexicon.commandRules,
          layer.lexicon?.commandRules,
        ),
        ticketTemplates: mergeById(
          merged.lexicon.ticketTemplates,
          layer.lexicon?.ticketTemplates,
          dis?.ticketTemplates,
        ),
      },
      routing: {
        ignoredChannels: mergeUniqueStrings(
          merged.routing.ignoredChannels,
          layer.routing?.ignoredChannels,
        ),
        selfBotSenderRefs: mergeUniqueStrings(
          merged.routing.selfBotSenderRefs,
          layer.routing?.selfBotSenderRefs,
        ),
        ...(mergedSelfBotSenders !== undefined ? { selfBotSenders: mergedSelfBotSenders } : {}),
        botLoopGuard: layer.routing?.botLoopGuard ?? merged.routing.botLoopGuard,
        coalesce: layer.routing?.coalesce ?? merged.routing.coalesce,
        inboundGuards: mergeById(
          merged.routing.inboundGuards,
          layer.routing?.inboundGuards,
          dis?.inboundGuards,
        ),
        ownerCommands: mergeById(
          merged.routing.ownerCommands,
          layer.routing?.ownerCommands,
          dis?.ownerCommands,
        ),
        triageRules: mergeById(
          merged.routing.triageRules,
          layer.routing?.triageRules,
          dis?.triageRules,
        ),
      },
      grants: mergeById(merged.grants, layer.grants, dis?.grants),
      precedents: mergeById(merged.precedents, layer.precedents, dis?.precedents),
      ...(merged.phraseLint !== undefined || layer.phraseLint !== undefined
        ? {
            phraseLint: mergeById(merged.phraseLint ?? [], layer.phraseLint, dis?.phraseLint),
          }
        : {}),
      cardContracts: layer.cardContracts ?? merged.cardContracts,
    };

    merged = ProfileInputSchema.parse(nextCandidate);
  }

  return merged;
}

export function parseProfile(input: unknown): ProfileInput {
  assertNoForbiddenKeys(input, 'profile');
  return ProfileInputSchema.parse(input);
}

export function compileProfile(input: unknown): CompiledProfile {
  const parsed = parseProfile(input);
  // Strip `extends` from digest payload since merged content determines version identity
  const { extends: _ignoredExtends, ...canonicalBody } = parsed;
  const digest = canonicalDigestHex(canonicalBody);
  const version = `prof_${canonicalDigest16(canonicalBody)}`;

  const partyById = new Map<string, PartyDefinition>();
  const partyBySenderKey = new Map<string, PartyDefinition>();
  for (const p of parsed.lexicon.parties) {
    partyById.set(p.id, p);
    for (const sr of p.senderRefs ?? []) {
      partyBySenderKey.set(`${sr.source}\0${sr.ref}`, p);
    }
  }

  const resourceById = new Map<string, ResourceDefinition>();
  const resourceByAlias = new Map<string, ResourceDefinition>();
  for (const r of parsed.lexicon.resources) {
    resourceById.set(r.id, r);
    resourceByAlias.set(r.id.toLowerCase(), r);
    for (const alias of r.aliases ?? []) {
      resourceByAlias.set(alias.toLowerCase(), r);
    }
  }

  const commandRulesByProgram = new Map<string, CommandRule[]>();
  for (const rule of parsed.lexicon.commandRules) {
    const existing = commandRulesByProgram.get(rule.program);
    if (existing !== undefined) {
      existing.push(rule);
    } else {
      commandRulesByProgram.set(rule.program, [rule]);
    }
  }

  const inertByProgram = new Map<string, InertProgramRule[]>();
  for (const rule of parsed.lexicon.inertPrograms) {
    const existing = inertByProgram.get(rule.program);
    if (existing !== undefined) {
      existing.push(rule);
    } else {
      inertByProgram.set(rule.program, [rule]);
    }
  }

  const selfBotSenderKeys = new Set<string>();
  for (const sb of parsed.routing.selfBotSenders ?? []) {
    selfBotSenderKeys.add(`${sb.source}\0${sb.ref}`);
  }

  return {
    [COMPILED_PROFILE_BRAND]: true,
    version,
    digest,
    data: parsed,
    partyById,
    partyBySenderKey,
    resourceById,
    resourceByAlias,
    commandRulesByProgram,
    inertByProgram,
    ignoredChannels: new Set(parsed.routing.ignoredChannels),
    selfBotSenderRefs: new Set(parsed.routing.selfBotSenderRefs),
    selfBotSenderKeys,
    botSenderRefs: new Set(parsed.routing.botLoopGuard.botSenderRefs),
  };
}
