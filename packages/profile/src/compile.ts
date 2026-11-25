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

/**
 * Purely merges a validated base profile with ordered pack layers (`extends` / `profile.d/`),
 * applying `disabledIds` and overriding or appending rules by `id`, then re-validating the merged result.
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

    const nextCandidate: ProfileInput = {
      schemaVersion: 1,
      persona: layer.persona ?? merged.persona,
      kernelParams: layer.kernelParams ?? merged.kernelParams,
      lexicon: {
        parties: mergeById(merged.lexicon.parties, layer.lexicon?.parties, dis?.parties),
        resources: mergeById(merged.lexicon.resources, layer.lexicon?.resources, dis?.resources),
        protectedPaths: mergeById(
          merged.lexicon.protectedPaths,
          layer.lexicon?.protectedPaths,
          dis?.protectedPaths,
        ),
        inertPrograms: mergeById(
          merged.lexicon.inertPrograms,
          layer.lexicon?.inertPrograms,
          dis?.inertPrograms,
        ),
        commandRules: mergeById(
          merged.lexicon.commandRules,
          layer.lexicon?.commandRules,
          dis?.commandRules,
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
    botSenderRefs: new Set(parsed.routing.botLoopGuard.botSenderRefs),
  };
}
