import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { enqueueCommandToDisk } from '@sheepdog/client';
import { rebuildSessionIndexFromState, resolveCallerSessionContext } from '@sheepdog/delivery';
import { StateSchema } from '@sheepdog/kernel';
import {
  classifyToolCall,
  evaluateToolGateOffline,
  verifyPolicySnapshotV2Integrity,
  type HostDialect,
  type PolicySnapshotV2,
  type ToolCall,
} from '@sheepdog/policy';
import { STARTER_PROFILE, type CompiledProfile } from '@sheepdog/profile';
import { loadProfileSnapshotByDigest } from '@sheepdog/profile/loader';

export interface OfflineHookInput {
  readonly dataDir: string;
  readonly partyId?: string;
  readonly token: string;
  readonly sessionId?: string;
  readonly deliveryId?: string;
  readonly hostDialect: HostDialect;
  readonly toolCall: ToolCall;
  readonly cwd?: string;
  readonly realPaths: readonly string[];
  readonly mcpServerName: string;
  readonly extraProtectedRoots: readonly string[];
  readonly now: number;
}

export interface OfflineHookDecision {
  readonly allow: boolean;
  readonly reason: string;
  readonly queuedAttestCommandId?: string;
}

function safeRealpath(p: string): string {
  if (typeof realpathSync.native === 'function') {
    return realpathSync.native(p);
  }
  return realpathSync(p);
}

function readSnapshotFileSafe(dataDir: string): PolicySnapshotV2 | null {
  try {
    const resolvedDir = resolve(dataDir);
    if (!existsSync(resolvedDir)) return null;
    const dirLst = lstatSync(resolvedDir);
    if (dirLst.isSymbolicLink() || !dirLst.isDirectory()) return null;
    if (typeof process.getuid === 'function' && dirLst.uid !== process.getuid()) return null;
    if ((dirLst.mode & 0o022) !== 0) return null;

    const snapPath = join(resolvedDir, 'policy-snapshot.json');
    if (!existsSync(snapPath)) return null;
    const lst = lstatSync(snapPath);
    if (lst.isSymbolicLink() || !lst.isFile()) return null;
    if (typeof process.getuid === 'function' && lst.uid !== process.getuid()) return null;
    if ((lst.mode & 0o077) !== 0) return null;
    const raw: unknown = JSON.parse(readFileSync(snapPath, 'utf8'));
    if (raw === null || typeof raw !== 'object') return null;
    const schemaVersion: unknown = Reflect.get(raw, 'schemaVersion');
    const seq: unknown = Reflect.get(raw, 'seq');
    const capturedAt: unknown = Reflect.get(raw, 'capturedAt');
    const ttlMs: unknown = Reflect.get(raw, 'ttlMs');
    const profileVersion: unknown = Reflect.get(raw, 'profileVersion');
    const profileDigest: unknown = Reflect.get(raw, 'profileDigest');
    const rawState: unknown = Reflect.get(raw, 'state');
    const sha256: unknown = Reflect.get(raw, 'sha256');
    if (
      schemaVersion !== 2 ||
      typeof seq !== 'number' ||
      typeof capturedAt !== 'number' ||
      typeof ttlMs !== 'number' ||
      typeof profileVersion !== 'string' ||
      typeof profileDigest !== 'string' ||
      typeof sha256 !== 'string'
    ) {
      return null;
    }
    const parsedState = StateSchema.safeParse(rawState);
    if (!parsedState.success) return null;
    const snap: PolicySnapshotV2 = {
      schemaVersion: 2,
      seq,
      capturedAt,
      ttlMs,
      profileVersion,
      profileDigest,
      state: parsedState.data,
      sha256,
    };
    return verifyPolicySnapshotV2Integrity(snap) ? snap : null;
  } catch {
    return null;
  }
}

const RUNTIME_HOOKS_DIR = dirname(dirname(fileURLToPath(import.meta.url)));

function isSheepdogPackageDir(dirPath: string): boolean {
  const pkgPath = join(dirPath, 'package.json');
  if (!existsSync(pkgPath)) return false;
  try {
    const parsed: unknown = JSON.parse(readFileSync(pkgPath, 'utf8'));
    if (parsed !== null && typeof parsed === 'object' && Object.hasOwn(parsed, 'name')) {
      const name: unknown = Reflect.get(parsed, 'name');
      return typeof name === 'string' && name.startsWith('@sheepdog/');
    }
  } catch {
    // ignore invalid package.json
  }
  return false;
}

function discoverOfflineSheepdogRoots(thisPkgDir: string): readonly string[] {
  const found = new Set<string>();
  const addWithReal = (p: string): void => {
    const abs = resolve(p);
    found.add(abs);
    if (existsSync(abs)) {
      try {
        found.add(safeRealpath(abs));
      } catch {
        // ignore realpath error
      }
    }
  };

  addWithReal(thisPkgDir);

  const scanScopeDir = (scopeDir: string): void => {
    if (!existsSync(scopeDir)) return;
    addWithReal(scopeDir);
    try {
      for (const entry of readdirSync(scopeDir, { withFileTypes: true })) {
        if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
        addWithReal(join(scopeDir, entry.name));
      }
    } catch {
      // ignore unreadable scope directory
    }
  };

  let realThisPkg = resolve(thisPkgDir);
  if (existsSync(realThisPkg)) {
    try {
      realThisPkg = safeRealpath(realThisPkg);
    } catch {
      // keep lexical path
    }
  }

  for (const basePkg of [resolve(thisPkgDir), realThisPkg]) {
    const parent = dirname(basePkg);
    if (parent !== basePkg && existsSync(parent)) {
      if (basename(parent) === '@sheepdog') {
        scanScopeDir(parent);
      } else {
        try {
          for (const entry of readdirSync(parent, { withFileTypes: true })) {
            if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
            const candidate = join(parent, entry.name);
            if (isSheepdogPackageDir(candidate)) {
              addWithReal(candidate);
            }
          }
        } catch {
          // ignore unreadable parent directory
        }
      }
    }

    let cur = basePkg;
    for (let depth = 0; depth < 6; depth += 1) {
      const nmScope = join(cur, 'node_modules', '@sheepdog');
      if (existsSync(nmScope)) {
        scanScopeDir(nmScope);
      }
      const up = dirname(cur);
      if (up === cur) break;
      cur = up;
    }
  }

  return Array.from(found);
}

function buildOfflineProtectedRoots(
  dataDir: string,
  cwd: string | undefined,
  extras: readonly string[],
): { readonly protectedRoots: readonly string[]; readonly homeDir: string } {
  const home = homedir();
  const roots = new Set<string>();
  const add = (p: string): void => {
    const abs = resolve(p);
    roots.add(abs);
    if (existsSync(abs)) {
      try {
        roots.add(safeRealpath(abs));
      } catch {
        // ignore realpath error
      }
    }
  };
  add(dataDir);
  add(join(dataDir, 'tokens'));
  add(join(dataDir, 'antigravity_env.json'));
  for (const pkgRoot of discoverOfflineSheepdogRoots(RUNTIME_HOOKS_DIR)) {
    add(pkgRoot);
  }
  if (home.trim().length > 0) {
    add(join(home, '.config', 'sheepdog2'));
    add(join(home, '.gemini', 'config', 'hooks.json'));
    add(join(home, '.gemini', 'config', 'mcp_config.json'));
    add(join(home, '.gemini', 'antigravity', 'mcp_config.json'));
    add(join(home, '.gemini', 'config', 'sidecars', 'sheepdog'));
    add(join(home, '.gemini', 'config', 'sidecars', 'sheepdog', 'sidecar.json'));
    add(join(home, '.codex', 'hooks.json'));
    add(join(home, '.codex', 'config.toml'));
    roots.add(join(home, 'Library', 'LaunchAgents', 'com.*.sheepdog*.plist'));
    const launchAgentsDir = join(home, 'Library', 'LaunchAgents');
    if (existsSync(launchAgentsDir)) {
      try {
        for (const entry of readdirSync(launchAgentsDir, { withFileTypes: true })) {
          if (entry.name.toLowerCase().includes('sheepdog') && entry.name.endsWith('.plist')) {
            add(join(launchAgentsDir, entry.name));
          }
        }
      } catch {
        // ignore unreadable LaunchAgents dir
      }
    }
  }
  const envCfgDir = process.env.SHEEPDOG2_CONFIG_DIR;
  if (typeof envCfgDir === 'string' && envCfgDir.trim().length > 0) {
    add(envCfgDir.trim());
  }
  if (cwd !== undefined && cwd.trim().length > 0) {
    let cur = resolve(cwd);
    for (let depth = 0; depth < 8; depth += 1) {
      add(join(cur, '.agents', 'hooks.json'));
      add(join(cur, '.codex', 'hooks.json'));
      add(join(cur, '.codex', 'config.toml'));
      add(join(cur, '.gemini', 'settings.json'));
      const parent = dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  }
  for (const e of extras) {
    if (e.trim().length > 0) add(e);
  }
  return { protectedRoots: Array.from(roots), homeDir: home };
}

export function evaluatePreToolUseOffline(input: OfflineHookInput): OfflineHookDecision {
  const snapshot = readSnapshotFileSafe(input.dataDir);
  let profile: CompiledProfile | null = null;
  if (snapshot !== null) {
    profile = loadProfileSnapshotByDigest(input.dataDir, snapshot.profileDigest);
  }

  const { protectedRoots, homeDir } = buildOfflineProtectedRoots(
    input.dataDir,
    input.cwd,
    input.extraProtectedRoots,
  );

  // R3-P1-1: Unconditional offline self_protection (covers BOTH file paths AND shell commands like `cat .../tokens/*` or `sd2 ...`)
  const preSp = classifyToolCall(
    input.toolCall,
    {
      intentIdPrefix: 'offline_pre_sp',
      actor: input.partyId ?? 'unbound',
      enforcement: 'pre_hook',
      ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
      realPaths: input.realPaths,
      selfProtection: { protectedRoots, homeDir, caseInsensitive: true },
    },
    profile ?? STARTER_PROFILE,
  );
  if (preSp.intents.some((i) => i.hardDeny === 'self_protection')) {
    return {
      allow: false,
      reason: 'Offline self_protection: target path or command touches a protected Sheepdog root',
    };
  }

  const sessionIndex =
    snapshot !== null ? rebuildSessionIndexFromState(snapshot.state) : null;
  let effectivePartyId: string | undefined = input.partyId;
  if (effectivePartyId === undefined && sessionIndex !== null && input.sessionId !== undefined) {
    const bound = sessionIndex.bySession.get(input.sessionId);
    if (bound !== undefined && bound.closed !== true) {
      effectivePartyId = bound.ownerParty;
    }
  }

  // Host-global desktop hook for an unbound personal window that passed full self_protection above
  if (effectivePartyId === undefined) {
    return {
      allow: true,
      reason: 'Unbound desktop session passed offline self_protection',
    };
  }

  let sessionRole: 'main' | 'lamb' = 'lamb';
  let resolvedItemId: string | undefined;
  let resolvedDeliveryId: string | undefined = input.deliveryId;

  if (sessionIndex !== null) {
    const resolved = resolveCallerSessionContext(
      sessionIndex,
      effectivePartyId,
      input.sessionId,
      input.deliveryId,
    );
    sessionRole = resolved.sessionRole === 'main' ? 'main' : 'lamb';
    resolvedItemId = resolved.itemId;
    resolvedDeliveryId = resolved.delivery?.deliveryId ?? input.deliveryId;
  } else if (input.sessionId === undefined && input.deliveryId !== undefined) {
    sessionRole = 'main';
  }

  const evalResult = evaluateToolGateOffline({
    call: input.toolCall,
    ctx: {
      intentIdPrefix: `offline-${randomUUID().slice(0, 12)}`,
      actor: effectivePartyId,
      enforcement: 'pre_hook',
      ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
      ...(resolvedItemId !== undefined
        ? { itemId: resolvedItemId, itemIdProvenance: 'structural' }
        : {}),
      ...(resolvedDeliveryId !== undefined ? { deliveryId: resolvedDeliveryId } : {}),
      sessionRole,
      realPaths: input.realPaths,
      selfProtection: { protectedRoots, homeDir, caseInsensitive: true },
    },
    profile,
    snapshot,
    now: input.now,
    hostDialect: input.hostDialect,
    mcpServerName: input.mcpServerName,
  });

  let queuedAttestCommandId: string | undefined;
  const firstIntent = evalResult.intents[0];
  if (firstIntent !== undefined && input.partyId !== undefined && input.token.length > 0) {
    try {
      const cmdId = `attest:${randomUUID()}`;
      const rawCommandText = JSON.stringify({
        id: cmdId,
        type: 'intent.attest',
        actor: effectivePartyId,
        payload: {
          intent: firstIntent,
          snapshotSeq: evalResult.snapshotSeq,
          decision: evalResult.decision,
          offlineReason: evalResult.offlineReason,
        },
      });
      enqueueCommandToDisk({
        dataDir: input.dataDir,
        token: input.token,
        commandId: cmdId,
        rawCommandText,
        queuedAt: input.now,
      });
      queuedAttestCommandId = cmdId;
    } catch {
      // Best-effort offline attestation queue write; never fail-open or crash hook
    }
  }

  return {
    allow: evalResult.decision === 'allow' || evalResult.decision === 'allow_report',
    reason: evalResult.reason,
    ...(queuedAttestCommandId !== undefined ? { queuedAttestCommandId } : {}),
  };
}
