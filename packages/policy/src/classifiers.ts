import { listGrants, type Intent, type IntentTag, type RiskTag, type State } from '@sheepdog/kernel';
import type { CompiledProfile, PrecedentEntry } from '@sheepdog/profile';
import {
  isExemptDevicePath,
  isNetworkDevicePath,
  matchProtectedPaths,
  matchesSelfProtectionRoot,
  normalizeLexicalPath,
  resolveLexicalAgainstCwd,
  resolveTrustedWorkspaceRef,
} from './paths.js';
import { classifyCommandIntent } from './shell-classifier.js';
import type {
  ClassificationDiagnostic,
  ClassificationResult,
  IntentClassifier,
  IntentContext,
  MessageIntentInput,
  PolicySnapshot,
  PrecedentQuery,
  ToolCall,
} from './types.js';

function compareStr(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function classifyFileAccessIntent(
  rawPath: string,
  mode: 'read' | 'write',
  ctx: IntentContext,
  profile: CompiledProfile,
): ClassificationResult {
  const diagnostics: ClassificationDiagnostic[] = [];
  const tags = new Set<RiskTag>();

  const selfProtRoots = ctx.selfProtection?.protectedRoots;
  let selfProtectionHit = matchesSelfProtectionRoot(rawPath, selfProtRoots, ctx.cwd);
  for (const rp of ctx.realPaths ?? []) {
    if (matchesSelfProtectionRoot(rp, selfProtRoots, ctx.cwd)) {
      selfProtectionHit = true;
    }
  }
  if (selfProtectionHit) {
    diagnostics.push({
      code: 'self_protection_hit',
      message: `File ${mode} '${rawPath}' hits sheepdog self-protection boundary`,
    });
  }

  if (isNetworkDevicePath(rawPath)) {
    diagnostics.push({
      code: 'dynamic_eval',
      message: `Network device path '${rawPath}' is unparsed`,
    });
    return {
      intents: [
        {
          intentId: `${ctx.intentIdPrefix}:0`,
          actor: ctx.actor,
          ...(ctx.itemId !== undefined ? { itemId: ctx.itemId } : {}),
          ...(ctx.itemIdProvenance !== undefined
            ? { itemIdProvenance: ctx.itemIdProvenance }
            : {}),
          ...(ctx.deliveryId !== undefined ? { deliveryId: ctx.deliveryId } : {}),
          ...(ctx.sessionRole !== undefined ? { sessionRole: ctx.sessionRole } : {}),
          ...(selfProtectionHit ? { hardDeny: 'self_protection' as const } : {}),
          kind: 'do',
          resolution: 'unparsed',
          tags: [],
          ...(ctx.requester !== undefined ? { requester: ctx.requester } : {}),
          enforcement: ctx.enforcement,
        },
      ],
      diagnostics,
    };
  }

  const allPathForms = [
    rawPath,
    resolveLexicalAgainstCwd(rawPath, ctx.cwd),
    ...(ctx.realPaths ?? []),
  ];
  if (!isExemptDevicePath(rawPath)) {
    for (const candidatePath of allPathForms) {
      const hits = matchProtectedPaths(candidatePath, mode, profile.data.lexicon.protectedPaths);
      for (const hit of hits) {
        for (const t of hit.tags) tags.add(t);
        diagnostics.push({
          code: 'protected_path_hit',
          message: `File ${mode} '${candidatePath}' hit protected path rule '${hit.ruleId}'`,
        });
      }
    }
  }

  const normPath = normalizeLexicalPath(resolveLexicalAgainstCwd(rawPath, ctx.cwd));
  // Check if path matches a declared ResourceDefinition pathPrefix
  let matchedResourceId: string | undefined;
  for (const res of profile.data.lexicon.resources) {
    for (const pref of res.pathPrefixes ?? []) {
      const normPref = normalizeLexicalPath(pref);
      if (normPath === normPref || normPath.startsWith(`${normPref}/`)) {
        matchedResourceId = res.id;
        for (const rt of res.riskTags ?? []) {
          tags.add(rt);
        }
        break;
      }
    }
    if (matchedResourceId !== undefined) break;
  }

  const wsRef =
    matchedResourceId ?? resolveTrustedWorkspaceRef(normPath, ctx.trustedWorkspaceRoots);

  const sortedTags: IntentTag[] = Array.from(tags)
    .sort(compareStr)
    .map((tag) => ({ tag, provenance: 'structural' as const }));

  return {
    intents: [
      {
        intentId: `${ctx.intentIdPrefix}:0`,
        actor: ctx.actor,
        ...(ctx.itemId !== undefined ? { itemId: ctx.itemId } : {}),
        ...(ctx.itemIdProvenance !== undefined
          ? { itemIdProvenance: ctx.itemIdProvenance }
          : {}),
        ...(ctx.deliveryId !== undefined ? { deliveryId: ctx.deliveryId } : {}),
        ...(ctx.sessionRole !== undefined ? { sessionRole: ctx.sessionRole } : {}),
        ...(selfProtectionHit ? { hardDeny: 'self_protection' as const } : {}),
        kind: 'do',
        resolution: 'parsed',
        tags: sortedTags,
        ...(wsRef !== undefined ? { resource: { ref: wsRef, provenance: 'structural' } } : {}),
        ...(ctx.requester !== undefined ? { requester: ctx.requester } : {}),
        enforcement: ctx.enforcement,
      },
    ],
    diagnostics,
  };
}

/**
 * Classifies any normalized `ToolCall` (`shell`, `file_write`, `file_read`, `http`, `custom`)
 * and merges optional plugin `IntentClassifier` outputs under the strict monotonicity rule:
 * plugins may ONLY tighten (add tags or upgrade to `unparsed`), NEVER loosen.
 */
export function classifyToolCall(
  call: ToolCall,
  ctx: IntentContext,
  profile: CompiledProfile,
  plugins: readonly IntentClassifier[] = [],
): ClassificationResult {
  let baseResult: ClassificationResult;
  switch (call.tool) {
    case 'shell':
      baseResult = classifyCommandIntent(call.command, ctx, profile);
      break;
    case 'file_write':
      baseResult = classifyFileAccessIntent(call.path, 'write', ctx, profile);
      break;
    case 'file_read':
      baseResult = classifyFileAccessIntent(call.path, 'read', ctx, profile);
      break;
    case 'http': {
      const isMutating = !['GET', 'HEAD', 'OPTIONS'].includes(call.method.toUpperCase());
      const tags: IntentTag[] = [
        { tag: 'info_leaves_org', provenance: 'structural' },
        ...(isMutating ? [{ tag: 'prod_write' as const, provenance: 'structural' as const }] : []),
      ];
      baseResult = {
        intents: [
          {
            intentId: `${ctx.intentIdPrefix}:0`,
            actor: ctx.actor,
            ...(ctx.itemId !== undefined ? { itemId: ctx.itemId } : {}),
            ...(ctx.itemIdProvenance !== undefined
              ? { itemIdProvenance: ctx.itemIdProvenance }
              : {}),
            ...(ctx.deliveryId !== undefined ? { deliveryId: ctx.deliveryId } : {}),
            ...(ctx.sessionRole !== undefined ? { sessionRole: ctx.sessionRole } : {}),
            kind: 'do',
            resolution: 'parsed',
            tags,
            ...(ctx.requester !== undefined ? { requester: ctx.requester } : {}),
            enforcement: ctx.enforcement,
          },
        ],
        diagnostics: [],
      };
      break;
    }
    case 'custom': {
      baseResult = {
        intents: [
          {
            intentId: `${ctx.intentIdPrefix}:0`,
            actor: ctx.actor,
            ...(ctx.itemId !== undefined ? { itemId: ctx.itemId } : {}),
            ...(ctx.itemIdProvenance !== undefined
              ? { itemIdProvenance: ctx.itemIdProvenance }
              : {}),
            ...(ctx.deliveryId !== undefined ? { deliveryId: ctx.deliveryId } : {}),
            ...(ctx.sessionRole !== undefined ? { sessionRole: ctx.sessionRole } : {}),
            kind: 'do',
            resolution: 'unparsed',
            tags: [],
            ...(ctx.requester !== undefined ? { requester: ctx.requester } : {}),
            enforcement: ctx.enforcement,
          },
        ],
        diagnostics: [
          {
            code: 'unknown_program',
            message: `Custom tool '${call.name}' has no built-in classifier`,
          },
        ],
      };
      break;
    }
  }

  const matchingPlugins = plugins.filter((p) => p.handles === call.tool);
  if (matchingPlugins.length === 0) {
    return baseResult;
  }

  const extraTags = new Map<RiskTag, IntentTag['provenance']>();
  let forceUnparsed = false;
  const mergedDiagnostics: ClassificationDiagnostic[] = [...baseResult.diagnostics];

  for (const plugin of matchingPlugins) {
    const plugRes = plugin.classify(call, ctx, profile);
    mergedDiagnostics.push(...plugRes.diagnostics);
    for (const pi of plugRes.intents) {
      if (pi.resolution === 'unparsed') {
        forceUnparsed = true;
      }
      for (const t of pi.tags) {
        if (!extraTags.has(t.tag)) {
          extraTags.set(t.tag, t.provenance);
        }
      }
    }
  }

  // Apply plugin tightening monotonically onto every base intent
  const tightenedIntents: Intent[] = baseResult.intents.map((intent) => {
    const existingTagMap = new Map<RiskTag, IntentTag>();
    for (const t of intent.tags) {
      existingTagMap.set(t.tag, t);
    }
    for (const [tag, prov] of extraTags.entries()) {
      if (!existingTagMap.has(tag)) {
        existingTagMap.set(tag, { tag, provenance: prov });
      }
    }
    const mergedTags = Array.from(existingTagMap.values()).sort((a, b) =>
      compareStr(a.tag, b.tag),
    );
    return {
      ...intent,
      resolution: forceUnparsed ? 'unparsed' : intent.resolution,
      tags: mergedTags,
    };
  });

  return {
    intents: tightenedIntents,
    diagnostics: mergedDiagnostics,
  };
}

/**
 * Classifies an outbound message (`kind: 'say'`) using structural audience facts.
 * Note: kernel does NOT auto-add `prod_write` to `kind: 'say'` when `unparsed`, so
 * all message risk tags MUST be attached explicitly here.
 */
export function classifyMessageIntent(input: MessageIntentInput): Intent {
  const tags: IntentTag[] = [];
  const threshold = input.audience.massReachThreshold ?? 20;

  if (input.audience.hasExternalOrg === true) {
    tags.push({ tag: 'info_leaves_org', provenance: 'structural' });
  }
  if (
    input.audience.channelKind !== 'dm' &&
    input.audience.memberCount !== undefined &&
    input.audience.memberCount >= threshold
  ) {
    tags.push({ tag: 'mass_reach', provenance: 'structural' });
  }
  if (input.commitsForOwner === true) {
    tags.push({
      tag: 'commit_for_owner',
      provenance: input.commitsForOwnerProvenance ?? 'claimed',
    });
  }

  tags.sort((a, b) => compareStr(a.tag, b.tag));

  return {
    intentId: input.intentId,
    actor: input.actor,
    ...(input.itemId !== undefined ? { itemId: input.itemId } : {}),
    ...(input.itemIdProvenance !== undefined
      ? { itemIdProvenance: input.itemIdProvenance }
      : {}),
    ...(input.deliveryId !== undefined ? { deliveryId: input.deliveryId } : {}),
    ...(input.sessionRole !== undefined ? { sessionRole: input.sessionRole } : {}),
    kind: 'say',
    resolution: 'parsed',
    tags,
    ...(input.requester !== undefined ? { requester: input.requester } : {}),
    enforcement: input.enforcement,
  };
}

/**
 * Pure table lookup of relevant profile precedents by tags, resources, or parties.
 * Never scans free-form message bodies.
 */
export function matchPrecedents(
  query: PrecedentQuery,
  profile: CompiledProfile,
): readonly PrecedentEntry[] {
  const qTags = new Set(query.tags ?? []);
  const qResources = new Set(query.resources ?? []);
  const qParties = new Set(query.parties ?? []);

  if (qTags.size === 0 && qResources.size === 0 && qParties.size === 0) {
    return [];
  }

  const hits: PrecedentEntry[] = [];
  for (const entry of profile.data.precedents) {
    const tagHit = (entry.tags ?? []).some((t) => qTags.has(t));
    const resHit = (entry.resources ?? []).some((r) => qResources.has(r));
    const partyHit = (entry.parties ?? []).some((p) => qParties.has(p));
    if (tagHit || resHit || partyHit) {
      hits.push(entry);
    }
  }
  return hits;
}

export function buildPolicySnapshot(
  profile: CompiledProfile,
  state: State,
  capturedAt: number,
): PolicySnapshot {
  const activeGrants = listGrants(state).filter(
    (g) => !g.revoked && (g.usesLeft === undefined || g.usesLeft > 0),
  );
  return {
    schemaVersion: 1,
    profileVersion: profile.version,
    profileDigest: profile.digest,
    capturedAt,
    activeGrants,
  };
}
