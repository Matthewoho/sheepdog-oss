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

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function extractPatchFilePathsFromArgs(args: unknown): {
  readonly paths: readonly string[];
  readonly hasPatchPayload: boolean;
} {
  const texts: string[] = [];
  const paths = new Set<string>();
  if (typeof args === 'string') {
    texts.push(args);
  } else if (isPlainRecord(args)) {
    for (const key of ['patch', 'input', 'Patch', 'command', 'CommandLine', 'diff']) {
      if (Object.hasOwn(args, key)) {
        const val = args[key];
        if (typeof val === 'string' && val.trim().length > 0) {
          texts.push(val);
        }
      }
    }
    for (const key of ['path', 'Path', 'TargetFile', 'file_path', 'filePath', 'notebook_path']) {
      if (Object.hasOwn(args, key)) {
        const val = args[key];
        if (typeof val === 'string' && val.trim().length > 0) {
          paths.add(val.trim());
        }
      }
    }
  }
  for (const text of texts) {
    for (const line of text.split('\n')) {
      const m = /^\*\*\*\s+(?:(?:Update|Add|Delete)\s+File|Move\s+to):\s*(.+)$/i.exec(line.trim());
      if (m !== null && m[1] !== undefined && m[1].trim().length > 0) {
        paths.add(m[1].trim());
      }
    }
  }
  return { paths: Array.from(paths), hasPatchPayload: texts.length > 0 || paths.size > 0 };
}

function collectCandidatePathsFromCustomArgs(args: unknown): readonly string[] {
  const out = new Set<string>();
  const MAX_NODES = 256;
  let visited = 0;

  const visit = (val: unknown, depth: number): void => {
    if (visited >= MAX_NODES || depth > 8 || val === null || val === undefined) return;
    visited += 1;
    if (typeof val === 'string') {
      const trimmed = val.trim();
      if (trimmed.length === 0) return;
      if (trimmed.includes('\n')) {
        for (const line of trimmed.split('\n')) {
          const m = /^\*\*\*\s+(?:(?:Update|Add|Delete)\s+File|Move\s+to):\s*(.+)$/i.exec(
            line.trim(),
          );
          if (m !== null && m[1] !== undefined && m[1].trim().length > 0) {
            out.add(m[1].trim());
          }
        }
      } else {
        out.add(trimmed);
      }
      return;
    }
    if (Array.isArray(val)) {
      for (const item of val) {
        visit(item, depth + 1);
      }
      return;
    }
    if (isPlainRecord(val)) {
      for (const key of Object.keys(val)) {
        visit(val[key], depth + 1);
      }
    }
  };

  visit(args, 0);
  return Array.from(out);
}

function checkUniversalSelfProtection(
  call: ToolCall,
  ctx: IntentContext,
  diagnostics: ClassificationDiagnostic[],
): boolean {
  const sp = ctx.selfProtection;
  if (sp === undefined || sp.protectedRoots.length === 0) {
    return false;
  }
  let hit = false;
  const spOpts = {
    ...(sp.homeDir !== undefined ? { homeDir: sp.homeDir } : {}),
    ...(sp.caseInsensitive !== undefined ? { caseInsensitive: sp.caseInsensitive } : {}),
  };

  // Universal check 1: EVERY realPath resolved by the edge hook across ALL tool branches (P1-1!)
  for (const rp of ctx.realPaths ?? []) {
    if (matchesSelfProtectionRoot(rp, sp.protectedRoots, ctx.cwd, spOpts)) {
      diagnostics.push({
        code: 'self_protection_hit',
        message: `Resolved path '${rp}' hits sheepdog self-protection boundary`,
      });
      hit = true;
    }
  }

  // Universal check 2: Direct path on file_read / file_write
  if (call.tool === 'file_read' || call.tool === 'file_write') {
    if (matchesSelfProtectionRoot(call.path, sp.protectedRoots, ctx.cwd, spOpts)) {
      hit = true;
    }
  }

  // Defense-in-depth (Spec 006 §1.1): block managed-agent shell calls invoking sd2/sd2d in command position only
  // (avoids false positives on paths like `cd ~/code/sd2 && ls`).
  if (call.tool === 'shell') {
    const segments = call.command.split(/[;|&()\n]+/);
    for (const seg of segments) {
      const words = seg.trim().split(/\s+/).filter((w) => w.length > 0);
      let idx = 0;
      while (idx < words.length) {
        const w = words[idx] ?? '';
        if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w) || w === 'env' || w === 'command' || w === 'exec') {
          idx += 1;
          continue;
        }
        const cleaned = w.replace(/['"]/g, '');
        const base = cleaned.split('/').pop() ?? '';
        if (base === 'sd2' || base === 'sd2d') {
          diagnostics.push({
            code: 'self_protection_hit',
            message: `Shell invocation of '${base}' blocked by self-protection defense-in-depth`,
          });
          hit = true;
        }
        break;
      }
      if (hit) break;
    }
  }

  // Defense-in-depth (Spec 006 §1.1): block managed-agent http requests to local loopback workbench ports
  if (call.tool === 'http' && sp.protectedLoopbackPorts !== undefined && sp.protectedLoopbackPorts.length > 0) {
    try {
      const parsedUrl = new URL(call.url);
      const host = parsedUrl.hostname.toLowerCase().replace(/\.$/, '');
      const isLoopback =
        host === '127.0.0.1' ||
        host === '0.0.0.0' ||
        host === 'localhost' ||
        host === '[::1]' ||
        host === '::1' ||
        host === '[::ffff:127.0.0.1]' ||
        host === '[::ffff:7f00:1]';
      const portNum = parsedUrl.port.length > 0
        ? Number.parseInt(parsedUrl.port, 10)
        : parsedUrl.protocol === 'https:'
          ? 443
          : 80;
      if (isLoopback && sp.protectedLoopbackPorts.includes(portNum)) {
        diagnostics.push({
          code: 'self_protection_hit',
          message: `HTTP request to protected local control port ${String(portNum)} blocked`,
        });
        hit = true;
      }
    } catch {
      // Malformed URL handled by regular http tags
    }
  }

  // Universal check 3: ALL custom tools (patch tools fail-closed on unparseable args;
  // ANY custom tool such as MultiEdit / NotebookEdit / etc. scanned recursively by class!)
  if (call.tool === 'custom') {
    const lowerName = call.name.toLowerCase();
    if (lowerName === 'apply_patch' || lowerName.includes('patch')) {
      const extracted = extractPatchFilePathsFromArgs(call.args);
      if (extracted.paths.length === 0) {
        diagnostics.push({
          code: 'self_protection_hit',
          message: `Opaque patch tool '${call.name}' has no parseable target paths; blocked by self-protection`,
        });
        hit = true;
      } else {
        for (const p of extracted.paths) {
          if (matchesSelfProtectionRoot(p, sp.protectedRoots, ctx.cwd, spOpts)) {
            diagnostics.push({
              code: 'self_protection_hit',
              message: `Patch target '${p}' hits sheepdog self-protection boundary`,
            });
            hit = true;
          }
        }
      }
    }

    for (const candidate of collectCandidatePathsFromCustomArgs(call.args)) {
      if (matchesSelfProtectionRoot(candidate, sp.protectedRoots, ctx.cwd, spOpts)) {
        diagnostics.push({
          code: 'self_protection_hit',
          message: `Custom tool '${call.name}' argument '${candidate}' hits sheepdog self-protection boundary`,
        });
        hit = true;
      }
    }
  }

  return hit;
}

export function classifyFileAccessIntent(
  rawPath: string,
  mode: 'read' | 'write',
  ctx: IntentContext,
  profile: CompiledProfile,
): ClassificationResult {
  const diagnostics: ClassificationDiagnostic[] = [];
  const tags = new Set<RiskTag>();

  const sp = ctx.selfProtection;
  const selfProtRoots = sp?.protectedRoots;
  const spOpts =
    sp !== undefined
      ? {
          ...(sp.homeDir !== undefined ? { homeDir: sp.homeDir } : {}),
          ...(sp.caseInsensitive !== undefined ? { caseInsensitive: sp.caseInsensitive } : {}),
        }
      : undefined;
  let selfProtectionHit = matchesSelfProtectionRoot(rawPath, selfProtRoots, ctx.cwd, spOpts);
  for (const rp of ctx.realPaths ?? []) {
    if (matchesSelfProtectionRoot(rp, selfProtRoots, ctx.cwd, spOpts)) {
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

  const universalDiagnostics: ClassificationDiagnostic[] = [];
  const universalSelfProtHit = checkUniversalSelfProtection(call, ctx, universalDiagnostics);
  if (universalSelfProtHit || universalDiagnostics.length > 0) {
    baseResult = {
      intents: baseResult.intents.map((intent) =>
        universalSelfProtHit ? { ...intent, hardDeny: 'self_protection' as const } : intent,
      ),
      diagnostics: [...baseResult.diagnostics, ...universalDiagnostics],
    };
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
  const isUnverifiedSelfReport = input.audience.authoritative === false;

  if (isUnverifiedSelfReport) {
    // P1-10 (class-level): Unverified self-reported audience CANNOT declare a channel `internal`
    // or `dm` to drop outbound risk tags. Always conservatively attach BOTH `info_leaves_org`
    // and `mass_reach` with `provenance: 'claimed'` until an authoritative resolver verifies it.
    tags.push({ tag: 'info_leaves_org', provenance: 'claimed' });
    tags.push({ tag: 'mass_reach', provenance: 'claimed' });
  } else {
    if (input.audience.hasExternalOrg === true) {
      tags.push({ tag: 'info_leaves_org', provenance: 'structural' });
    } else if (
      input.audience.hasExternalOrg === undefined &&
      input.audience.channelKind !== 'internal'
    ) {
      // Source D (Spec 006): unknown hasExternalOrg on non-internal channel is NEVER treated as safe.
      tags.push({ tag: 'info_leaves_org', provenance: 'claimed' });
    }
    if (input.audience.channelKind !== 'dm') {
      const validMemberCount =
        input.audience.memberCount !== undefined &&
        Number.isFinite(input.audience.memberCount) &&
        input.audience.memberCount >= 0
          ? input.audience.memberCount
          : undefined;
      if (validMemberCount !== undefined) {
        if (validMemberCount >= threshold) {
          tags.push({ tag: 'mass_reach', provenance: 'structural' });
        }
      } else if (input.audience.channelKind !== 'internal') {
        // Source D (Spec 006): unknown/invalid memberCount on non-DM/non-internal channel is NEVER treated as small.
        tags.push({ tag: 'mass_reach', provenance: 'claimed' });
      }
    }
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
