import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { enqueueCommandToDisk } from '@sheepdog/client';
import { rebuildSessionIndexFromState, resolveCallerSessionContext } from '@sheepdog/delivery';
import { StateSchema } from '@sheepdog/kernel';
import {
  evaluateToolGateOffline,
  verifyPolicySnapshotV2Integrity,
  type HostDialect,
  type PolicySnapshotV2,
  type ToolCall,
} from '@sheepdog/policy';
import type { CompiledProfile } from '@sheepdog/profile';
import { loadProfileSnapshotByDigest } from '@sheepdog/profile/loader';

export interface OfflineHookInput {
  readonly dataDir: string;
  readonly partyId: string;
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

function readSnapshotFileSafe(dataDir: string): PolicySnapshotV2 | null {
  try {
    const resolvedDir = resolve(dataDir);
    const snapPath = join(resolvedDir, 'policy-snapshot.json');
    if (!existsSync(snapPath)) return null;
    const lst = lstatSync(snapPath);
    if (lst.isSymbolicLink() || !lst.isFile()) return null;
    if (typeof process.getuid === 'function' && lst.uid !== process.getuid()) return null;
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

function buildOfflineProtectedRoots(dataDir: string, extras: readonly string[]): readonly string[] {
  const roots = new Set<string>();
  const add = (p: string): void => {
    const abs = resolve(p);
    roots.add(abs);
    if (existsSync(abs)) {
      try {
        roots.add(realpathSync(abs));
      } catch {
        // ignore realpath error
      }
    }
  };
  add(dataDir);
  for (const e of extras) {
    if (e.trim().length > 0) add(e);
  }
  return Array.from(roots);
}

export function evaluatePreToolUseOffline(input: OfflineHookInput): OfflineHookDecision {
  const snapshot = readSnapshotFileSafe(input.dataDir);
  let profile: CompiledProfile | null = null;
  if (snapshot !== null) {
    profile = loadProfileSnapshotByDigest(input.dataDir, snapshot.profileDigest);
  }

  let sessionRole: 'main' | 'lamb' = 'lamb';
  let resolvedItemId: string | undefined;
  let resolvedDeliveryId: string | undefined = input.deliveryId;

  if (snapshot !== null) {
    const sessionIndex = rebuildSessionIndexFromState(snapshot.state);
    const resolved = resolveCallerSessionContext(
      sessionIndex,
      input.partyId,
      input.sessionId,
      input.deliveryId,
    );
    sessionRole = resolved.sessionRole === 'main' ? 'main' : 'lamb';
    resolvedItemId = resolved.itemId;
    resolvedDeliveryId = resolved.delivery?.deliveryId ?? input.deliveryId;
  } else if (input.sessionId === undefined && input.deliveryId !== undefined) {
    sessionRole = 'main';
  }

  const protectedRoots = buildOfflineProtectedRoots(input.dataDir, input.extraProtectedRoots);
  const evalResult = evaluateToolGateOffline({
    call: input.toolCall,
    ctx: {
      intentIdPrefix: `offline-${randomUUID().slice(0, 12)}`,
      actor: input.partyId,
      enforcement: 'pre_hook',
      ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
      ...(resolvedItemId !== undefined
        ? { itemId: resolvedItemId, itemIdProvenance: 'structural' }
        : {}),
      ...(resolvedDeliveryId !== undefined ? { deliveryId: resolvedDeliveryId } : {}),
      sessionRole,
      realPaths: input.realPaths,
      selfProtection: { protectedRoots },
    },
    profile,
    snapshot,
    now: input.now,
    hostDialect: input.hostDialect,
    mcpServerName: input.mcpServerName,
  });

  let queuedAttestCommandId: string | undefined;
  const firstIntent = evalResult.intents[0];
  if (firstIntent !== undefined && input.token.length > 0) {
    try {
      const cmdId = `attest:${randomUUID()}`;
      const rawCommandText = JSON.stringify({
        id: cmdId,
        type: 'intent.attest',
        actor: input.partyId,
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
