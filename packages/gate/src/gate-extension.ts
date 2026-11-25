import { existsSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  GateReceiptParamsSchema,
  GateStopParamsSchema,
  GateToolCallParamsSchema,
  OutboxListParamsSchema,
  QueryContextParamsSchema,
  QuerySignalBodyParamsSchema,
  SaySubmitParamsSchema,
  parsePrincipal,
  type OutboxEntryProtocol,
  type SaySubmitResult,
} from '@sheepdog/client/protocol';
import type {
  DaemonExtensionContext,
  DaemonExtensionRpcResponse,
  DaemonRpcExtension,
} from '@sheepdog/daemon';
import {
  DEFAULT_MAX_STOP_BLOCKS,
  createEmptySessionIndex,
  evaluateStopGate,
  evolveSessionIndex,
  rebuildSessionIndexFromState,
  resolveCallerSessionContext,
  type SessionIndex,
} from '@sheepdog/delivery';
import {
  decide,
  getDelivery,
  getGrant,
  getItem,
  getSignal,
  isSignalBodyAvailable,
  listObligations,
  type Effect,
  type Event,
  type Intent,
  type IntentDenyReason,
  type SignalChannelKind,
  type State,
} from '@sheepdog/kernel';
import {
  classifyMessageIntent,
  classifyToolCall,
  evaluateOutboundGates,
  isAntigravityExitPlanMode,
  isOwnMcpTool,
  type OutboundGate,
  type SayRequest,
  type ToolCall,
} from '@sheepdog/policy';
import { canonicalJson, sha256Hex, type CompiledProfile } from '@sheepdog/profile';
import { loadProfileSnapshotByDigest } from '@sheepdog/profile/loader';
import { openOutboxStore, type OutboxStore } from './outbox-store.js';
import {
  isTighteningEvent,
  removePolicySnapshotFile,
  writePolicySnapshotAtomic,
} from './snapshot-writer.js';

export interface AuthoritativeChannelAudience {
  readonly channelKind: SignalChannelKind;
  readonly hasExternalOrg?: boolean;
  readonly memberCount?: number;
}

export interface GateExtensionOptions {
  readonly profile?: CompiledProfile;
  readonly profileStateDir?: string;
  readonly snapshotTtlMs?: number;
  readonly snapshotDebounceMs?: number;
  readonly maxStopBlocks?: number;
  readonly defaultMcpServerName?: string;
  readonly extraProtectedRoots?: readonly string[];
  readonly trustedWorkspaceRoots?: readonly string[];
  readonly extraOutboundGates?: readonly OutboundGate[];
  /**
   * Optional authoritative channel metadata resolver (populated by channel adapters in Spec 006).
   * When absent or returning `undefined`, `say.submit` treats caller-supplied audience fields as
   * unverified self-reports that can only tighten risk tags, never remove them (P1-10).
   */
  readonly resolveChannelAudience?: (channelId: string) => AuthoritativeChannelAudience | undefined;
}

interface ToolCallCacheEntry {
  readonly normHash: string;
  readonly decision: Effect;
  readonly reason: string;
  readonly denyReason?: IntentDenyReason;
  readonly askRef?: string;
  readonly commandId?: string;
  readonly seenChannels: Set<'hook' | 'approval'>;
  readonly seq: number;
}

const DEFAULT_SNAPSHOT_TTL_MS = 60_000;
const DEFAULT_SNAPSHOT_DEBOUNCE_MS = 200;
const MAX_CACHE_ENTRIES = 4096;
const DEFAULT_SIGNAL_CHUNK_BYTES = 8192;
const MAX_SIGNAL_CHUNK_BYTES = 32_768;

const RUNTIME_GATE_DIR = dirname(dirname(fileURLToPath(import.meta.url)));

function safeRealpath(p: string): string {
  if (typeof realpathSync.native === 'function') {
    return realpathSync.native(p);
  }
  return realpathSync(p);
}

function resolveRealOrParent(rawPath: string): string {
  const abs = resolve(rawPath);
  if (existsSync(abs)) {
    try {
      return safeRealpath(abs);
    } catch {
      return abs;
    }
  }
  const parent = dirname(abs);
  if (parent !== abs && existsSync(parent)) {
    try {
      return resolve(safeRealpath(parent), abs.slice(parent.length + 1));
    } catch {
      return abs;
    }
  }
  return abs;
}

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

function discoverSheepdogRuntimeRoots(thisPkgDir: string): readonly string[] {
  const discovered = new Set<string>();
  const addWithReal = (p: string): void => {
    const abs = resolve(p);
    discovered.add(abs);
    discovered.add(resolveRealOrParent(abs));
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

  // 1. Sibling @sheepdog/* packages (covers both monorepo `packages/*` and `node_modules/@sheepdog/*`)
  const realThisPkg = resolveRealOrParent(thisPkgDir);
  for (const basePkg of [thisPkgDir, realThisPkg]) {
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

    // 2. Installed `node_modules/@sheepdog` walking up ancestors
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

  return Array.from(discovered);
}

function buildProtectedRoots(
  dataDir: string,
  profileStateDir: string | undefined,
  extraRoots: readonly string[],
): readonly string[] {
  const home = homedir();
  const roots = new Set<string>();
  const add = (p: string): void => {
    const abs = resolve(p);
    roots.add(abs);
    roots.add(resolveRealOrParent(abs));
  };
  add(dataDir);
  add(join(dataDir, 'antigravity_env.json'));
  for (const pkgRoot of discoverSheepdogRuntimeRoots(RUNTIME_GATE_DIR)) {
    add(pkgRoot);
  }
  if (profileStateDir !== undefined) {
    add(profileStateDir);
  }
  if (home.trim().length > 0) {
    add(join(home, '.gemini', 'config', 'hooks.json'));
    add(join(home, '.gemini', 'config', 'mcp_config.json'));
    add(join(home, '.codex', 'hooks.json'));
    add(join(home, '.codex', 'config.toml'));
  }
  for (const r of extraRoots) {
    if (r.trim().length > 0) {
      add(r);
    }
  }
  return Array.from(roots);
}

function sliceUtf8Chunk(
  text: string,
  byteOffset: number,
  maxBytes: number,
): { readonly chunk: string; readonly nextOffset: number | null; readonly totalBytes: number } {
  const fullBuf = Buffer.from(text, 'utf8');
  const totalBytes = fullBuf.byteLength;
  if (byteOffset >= totalBytes) {
    return { chunk: '', nextOffset: null, totalBytes };
  }
  let curByte = 0;
  let startChar = 0;
  let endChar = 0;
  let endByte = byteOffset;
  let started = false;
  let chunkBytes = 0;

  for (const cp of text) {
    const cpBytes = Buffer.byteLength(cp, 'utf8');
    if (!started) {
      if (curByte + cpBytes > byteOffset) {
        started = true;
        // Always include at least one full UTF-8 codepoint to guarantee forward pagination progress
        chunkBytes = cpBytes;
        endChar = startChar + cp.length;
        endByte = curByte + cpBytes;
      } else {
        startChar += cp.length;
      }
      curByte += cpBytes;
      continue;
    }
    if (chunkBytes + cpBytes > maxBytes) {
      break;
    }
    chunkBytes += cpBytes;
    endChar += cp.length;
    curByte += cpBytes;
    endByte = curByte;
  }

  const chunk = text.slice(startChar, endChar);
  const nextOffset = endByte < totalBytes ? endByte : null;
  return { chunk, nextOffset, totalBytes };
}

function extractJudgedOutcomeFromEvents(events: readonly unknown[]): {
  readonly decision?: Effect;
  readonly denyReason?: IntentDenyReason;
} {
  let aggregate: Effect | undefined;
  let denyReason: IntentDenyReason | undefined;
  for (const ev of events) {
    if (ev === null || typeof ev !== 'object') continue;
    if (Reflect.get(ev, 'type') !== 'intent.judged') continue;
    const payload: unknown = Reflect.get(ev, 'payload');
    if (payload === null || typeof payload !== 'object') continue;
    const batch: unknown = Reflect.get(payload, 'batch');
    const rawDec: unknown =
      batch !== null && typeof batch === 'object'
        ? Reflect.get(batch, 'aggregate')
        : Reflect.get(payload, 'decision');
    if (
      rawDec === 'allow' ||
      rawDec === 'allow_report' ||
      rawDec === 'ask' ||
      rawDec === 'deny'
    ) {
      aggregate = rawDec;
    }
    const rawReason: unknown = Reflect.get(payload, 'denyReason');
    if (
      denyReason === undefined &&
      (rawReason === 'self_protection' ||
        rawReason === 'item_stopped' ||
        rawReason === 'delivery_cancelled' ||
        rawReason === 'rules_not_read' ||
        rawReason === 'lamb_forbidden')
    ) {
      denyReason = rawReason;
    }
  }
  return {
    ...(aggregate !== undefined ? { decision: aggregate } : {}),
    ...(denyReason !== undefined ? { denyReason } : {}),
  };
}

export const GATE_RPC_METHODS: readonly string[] = [
  'gate.toolCall',
  'gate.stop',
  'gate.receipt',
  'say.submit',
  'query.context',
  'query.signalBody',
  'outbox.list',
];

export function createGateExtension(options: GateExtensionOptions = {}): DaemonRpcExtension {
  const snapshotTtlMs = options.snapshotTtlMs ?? DEFAULT_SNAPSHOT_TTL_MS;
  const snapshotDebounceMs = options.snapshotDebounceMs ?? DEFAULT_SNAPSHOT_DEBOUNCE_MS;
  const maxStopBlocks = options.maxStopBlocks ?? DEFAULT_MAX_STOP_BLOCKS;
  const defaultMcpServerName = options.defaultMcpServerName ?? 'sheepdog';

  let sessionIndex: SessionIndex = createEmptySessionIndex();
  let outboxStore: OutboxStore | null = null;
  let activeProfile: CompiledProfile | null = options.profile ?? null;
  let protectedRoots: readonly string[] = [];
  let debounceTimer: NodeJS.Timeout | undefined;
  let lastCtx: DaemonExtensionContext | null = null;

  const callCache = new Map<string, ToolCallCacheEntry>();
  const fpCounters = new Map<string, number>();
  const stopBlockCounts = new Map<string, number>();

  const resolveActiveProfile = (ctx: DaemonExtensionContext): CompiledProfile | null => {
    const state = ctx.getState();
    const policyVersion = state.policy?.version;
    if (
      policyVersion !== undefined &&
      activeProfile !== null &&
      activeProfile.version === policyVersion
    ) {
      return activeProfile;
    }
    if (policyVersion !== undefined && /^[0-9a-f]{64}$/.test(policyVersion)) {
      const stateDir = options.profileStateDir ?? ctx.dataDir;
      const loaded = loadProfileSnapshotByDigest(stateDir, policyVersion);
      if (loaded !== null) {
        activeProfile = loaded;
        return loaded;
      }
    }
    return activeProfile;
  };

  const flushSnapshotNow = (ctx: DaemonExtensionContext): void => {
    if (debounceTimer !== undefined) {
      clearTimeout(debounceTimer);
      debounceTimer = undefined;
    }
    const prof = resolveActiveProfile(ctx);
    if (prof === null) {
      return;
    }
    const state = ctx.getState();
    if (state.policy === null) {
      return;
    }
    writePolicySnapshotAtomic(
      ctx.dataDir,
      prof,
      state,
      ctx.getSeq(),
      ctx.clock(),
      snapshotTtlMs,
    );
  };

  const scheduleDebouncedSnapshot = (ctx: DaemonExtensionContext): void => {
    if (debounceTimer !== undefined) {
      return;
    }
    debounceTimer = setTimeout(() => {
      debounceTimer = undefined;
      try {
        flushSnapshotNow(ctx);
      } catch (err) {
        ctx.logger.error('policy_snapshot_write_failed', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }, snapshotDebounceMs);
  };

  const reconcileStagedOutbox = (ctx: DaemonExtensionContext): void => {
    if (outboxStore === null) {
      return;
    }
    for (const row of outboxStore.listStagedOutbox()) {
      const cmdRec = ctx.getCommandRecord(row.commandId);
      if (cmdRec === undefined) {
        outboxStore.deleteOutbox(row.outboxId);
        continue;
      }
      if (cmdRec.outcome === 'accepted') {
        const judged = extractJudgedOutcomeFromEvents(cmdRec.events.map((e) => e.event));
        if (judged.decision === 'allow' || judged.decision === 'allow_report') {
          outboxStore.promoteOutbox(row.outboxId);
          continue;
        }
      }
      outboxStore.deleteOutbox(row.outboxId);
    }
  };

  const trimCallCacheIfNeeded = (): void => {
    if (callCache.size <= MAX_CACHE_ENTRIES) {
      return;
    }
    const excess = callCache.size - Math.floor(MAX_CACHE_ENTRIES * 0.75);
    let removed = 0;
    for (const k of callCache.keys()) {
      callCache.delete(k);
      removed += 1;
      if (removed >= excess) {
        break;
      }
    }
  };

  const trimFpCountersIfNeeded = (): void => {
    if (fpCounters.size <= MAX_CACHE_ENTRIES) {
      return;
    }
    const excess = fpCounters.size - Math.floor(MAX_CACHE_ENTRIES * 0.75);
    let removed = 0;
    for (const k of fpCounters.keys()) {
      fpCounters.delete(k);
      removed += 1;
      if (removed >= excess) {
        break;
      }
    }
  };

  return {
    methods: GATE_RPC_METHODS,

    onStartup(ctx: DaemonExtensionContext): void {
      lastCtx = ctx;
      protectedRoots = buildProtectedRoots(
        ctx.dataDir,
        options.profileStateDir,
        options.extraProtectedRoots ?? [],
      );
      outboxStore = openOutboxStore(ctx.dataDir);
      sessionIndex = rebuildSessionIndexFromState(ctx.getState());
      reconcileStagedOutbox(ctx);
      flushSnapshotNow(ctx);
    },

    onCommittedEvents(events: readonly Event[], ctx: DaemonExtensionContext): void {
      lastCtx = ctx;
      let shouldFlushSync = false;
      for (const ev of events) {
        sessionIndex = evolveSessionIndex(sessionIndex, ev);
        if (isTighteningEvent(ev)) {
          shouldFlushSync = true;
        }
        if (
          ev.type === 'delivery.finished' ||
          ev.type === 'delivery.failed' ||
          ev.type === 'delivery.cancelled'
        ) {
          stopBlockCounts.delete(ev.payload.deliveryId);
        }
      }
      if (shouldFlushSync) {
        try {
          flushSnapshotNow(ctx);
        } catch (err) {
          // P2-1: If tightening flush fails, unlink stale snapshot so offline hooks fail closed!
          const unlinkRes = removePolicySnapshotFile(ctx.dataDir);
          ctx.logger.error('policy_snapshot_tightening_flush_failed', {
            error: err instanceof Error ? err.message : String(err),
            staleSnapshotRemoved: unlinkRes.removed,
            ...(unlinkRes.error !== undefined ? { unlinkError: unlinkRes.error } : {}),
          });
        }
      } else {
        scheduleDebouncedSnapshot(ctx);
      }
    },

    onShutdown(): void {
      if (debounceTimer !== undefined) {
        clearTimeout(debounceTimer);
        debounceTimer = undefined;
      }
      if (lastCtx !== null) {
        try {
          flushSnapshotNow(lastCtx);
        } catch {
          // ignore snapshot error during shutdown
        }
      }
      if (outboxStore !== null) {
        outboxStore.close();
        outboxStore = null;
      }
    },

    async handleMethod(
      method: string,
      rawParams: unknown,
      principal: string,
      ctx: DaemonExtensionContext,
    ): Promise<DaemonExtensionRpcResponse> {
      const parsedPrincipal = parsePrincipal(principal);

      switch (method) {
        case 'gate.toolCall': {
          const parsed = GateToolCallParamsSchema.safeParse(rawParams);
          if (!parsed.success) {
            return {
              ok: false,
              code: 'bad_request',
              message: parsed.error.issues[0]?.message ?? 'Invalid params for gate.toolCall',
            };
          }
          const p = parsed.data;
          let partyId: string;
          if (parsedPrincipal.kind === 'party') {
            if (p.partyId !== undefined && p.partyId !== parsedPrincipal.partyId) {
              return {
                ok: false,
                code: 'forbidden_actor',
                message: `Principal '${principal}' cannot call gate.toolCall for '${p.partyId}'`,
              };
            }
            partyId = parsedPrincipal.partyId;
          } else {
            if (p.partyId === undefined) {
              return {
                ok: false,
                code: 'bad_request',
                message: "system:* callers must specify 'partyId' for gate.toolCall",
              };
            }
            partyId = p.partyId;
          }

          const state: State = ctx.getState();
          const seq = ctx.getSeq();
          const resolved = resolveCallerSessionContext(
            sessionIndex,
            partyId,
            p.sessionId,
            p.deliveryId,
          );
          const effectiveRole: 'main' | 'lamb' =
            resolved.sessionRole === 'main' ? 'main' : 'lamb';
          const toolCall: ToolCall =
            p.toolCall.tool === 'custom'
              ? {
                  tool: 'custom',
                  name: p.toolCall.name,
                  ...(p.toolCall.server !== undefined ? { server: p.toolCall.server } : {}),
                  args: p.toolCall.args,
                }
              : p.toolCall;
          const mcpServerName = p.mcpServerName ?? defaultMcpServerName;
          const normHash = sha256Hex(canonicalJson(toolCall));

          let pairKey: string;
          if (p.callId !== undefined) {
            pairKey = sha256Hex(
              canonicalJson({
                mode: 'callId',
                partyId,
                sessionId: p.sessionId ?? '',
                turnId: p.turnId ?? '',
                callId: p.callId,
              }),
            );
          } else {
            const fpScope = sha256Hex(
              canonicalJson({
                partyId,
                sessionId: p.sessionId ?? '',
                turnId: p.turnId ?? '',
                channel: p.channel,
                normHash,
              }),
            );
            const nextSeq = (fpCounters.get(fpScope) ?? 0) + 1;
            fpCounters.set(fpScope, nextSeq);
            trimFpCountersIfNeeded();
            pairKey = sha256Hex(
              canonicalJson({
                mode: 'fp',
                partyId,
                sessionId: p.sessionId ?? '',
                turnId: p.turnId ?? '',
                normHash,
                channelSeq: nextSeq,
              }),
            );
          }
          const commandId = `gate:${pairKey.slice(0, 40)}`;

          // Check pairing cache / replay idempotency
          const cached = callCache.get(pairKey);
          if (cached !== undefined) {
            if (cached.normHash !== normHash) {
              ctx.logger.error('gate_channel_call_mismatch', {
                partyId,
                callId: p.callId,
                channel: p.channel,
              });
              return {
                ok: true,
                result: {
                  decision: 'deny',
                  reason: 'Normalized tool call mismatch between hook and approval channels',
                  cached: false,
                  seq,
                },
              };
            }

            // Live recheck of stop/cancel on replay (Fable R2 §4)
            if (resolved.stopped) {
              const denyReason: IntentDenyReason =
                resolved.itemId !== undefined && sessionIndex.stoppedItems.has(resolved.itemId)
                  ? 'item_stopped'
                  : 'delivery_cancelled';
              const recheckCmdId = `${commandId}:recheck:${p.channel}`;
              await ctx.submitInternal({
                id: recheckCmdId,
                type: 'intent.judge',
                actor: 'system',
                principal: 'system:gate',
                payload: {
                  intent: {
                    intentId: recheckCmdId,
                    actor: partyId,
                    ...(resolved.itemId !== undefined
                      ? { itemId: resolved.itemId, itemIdProvenance: 'structural' }
                      : {}),
                    ...(resolved.delivery !== undefined
                      ? { deliveryId: resolved.delivery.deliveryId }
                      : {}),
                    sessionRole: effectiveRole,
                    kind: 'do',
                    resolution: 'parsed',
                    tags: [],
                    enforcement: 'pre_hook',
                  },
                },
              });
              return {
                ok: true,
                result: {
                  decision: 'deny',
                  reason: `Blocked on live recheck: ${denyReason}`,
                  denyReason,
                  commandId: recheckCmdId,
                  cached: false,
                  seq: ctx.getSeq(),
                },
              };
            }

            cached.seenChannels.add(p.channel);
            return {
              ok: true,
              result: {
                decision: cached.decision,
                reason: cached.reason,
                ...(cached.denyReason !== undefined ? { denyReason: cached.denyReason } : {}),
                ...(cached.askRef !== undefined ? { askRef: cached.askRef } : {}),
                ...(cached.commandId !== undefined ? { commandId: cached.commandId } : {}),
                cached: true,
                seq,
              },
            };
          }

          // Antigravity built-in exit_plan_mode
          if (isAntigravityExitPlanMode(toolCall, p.hostDialect)) {
            if (resolved.stopped) {
              return {
                ok: true,
                result: {
                  decision: 'deny',
                  reason: 'Blocked: item stopped or delivery cancelled',
                  denyReason: 'item_stopped',
                  cached: false,
                  seq,
                },
              };
            }
            const entry: ToolCallCacheEntry = {
              normHash,
              decision: 'allow',
              reason: 'Antigravity built-in exit_plan_mode allowed',
              seenChannels: new Set([p.channel]),
              seq,
            };
            callCache.set(pairKey, entry);
            trimCallCacheIfNeeded();
            return {
              ok: true,
              result: {
                decision: 'allow',
                reason: entry.reason,
                cached: false,
                seq,
              },
            };
          }

          // Own sheepdog MCP tool (exact string equality)
          if (isOwnMcpTool(toolCall, mcpServerName)) {
            if (resolved.stopped) {
              return {
                ok: true,
                result: {
                  decision: 'deny',
                  reason: 'Blocked: item stopped or delivery cancelled',
                  denyReason: 'item_stopped',
                  cached: false,
                  seq,
                },
              };
            }
            const entry: ToolCallCacheEntry = {
              normHash,
              decision: 'allow',
              reason: 'Own sheepdog MCP tool allowed at hook boundary',
              seenChannels: new Set([p.channel]),
              seq,
            };
            callCache.set(pairKey, entry);
            trimCallCacheIfNeeded();
            return {
              ok: true,
              result: {
                decision: 'allow',
                reason: entry.reason,
                cached: false,
                seq,
              },
            };
          }

          // Classify tool call
          const prof = resolveActiveProfile(ctx);
          const effectiveProtectedRoots =
            p.cwd !== undefined && p.cwd.trim().length > 0
              ? [
                  ...protectedRoots,
                  resolve(join(p.cwd, '.agents', 'hooks.json')),
                  resolveRealOrParent(join(p.cwd, '.agents', 'hooks.json')),
                  resolve(join(p.cwd, '.codex', 'hooks.json')),
                  resolveRealOrParent(join(p.cwd, '.codex', 'hooks.json')),
                  resolve(join(p.cwd, '.codex', 'config.toml')),
                  resolveRealOrParent(join(p.cwd, '.codex', 'config.toml')),
                  resolve(join(p.cwd, '.gemini', 'settings.json')),
                  resolveRealOrParent(join(p.cwd, '.gemini', 'settings.json')),
                ]
              : protectedRoots;
          const intents: readonly Intent[] =
            prof !== null
              ? classifyToolCall(
                  toolCall,
                  {
                    intentIdPrefix: commandId,
                    actor: partyId,
                    enforcement: 'pre_hook',
                    ...(p.cwd !== undefined ? { cwd: p.cwd } : {}),
                    ...(options.trustedWorkspaceRoots !== undefined
                      ? { trustedWorkspaceRoots: options.trustedWorkspaceRoots }
                      : {}),
                    ...(resolved.itemId !== undefined
                      ? { itemId: resolved.itemId, itemIdProvenance: 'structural' }
                      : {}),
                    ...(resolved.delivery !== undefined
                      ? { deliveryId: resolved.delivery.deliveryId }
                      : {}),
                    sessionRole: effectiveRole,
                    ...(p.realPaths !== undefined ? { realPaths: p.realPaths } : {}),
                    selfProtection: {
                      protectedRoots: effectiveProtectedRoots,
                      homeDir: homedir(),
                      caseInsensitive: true,
                    },
                  },
                  prof,
                ).intents
              : [
                  {
                    intentId: `${commandId}:0`,
                    actor: partyId,
                    ...(resolved.itemId !== undefined
                      ? { itemId: resolved.itemId, itemIdProvenance: 'structural' }
                      : {}),
                    ...(resolved.delivery !== undefined
                      ? { deliveryId: resolved.delivery.deliveryId }
                      : {}),
                    sessionRole: effectiveRole,
                    kind: 'do',
                    resolution: 'unparsed',
                    tags: [],
                    enforcement: 'pre_hook',
                  },
                ];

          const hasHardDeny = intents.some((i) => i.hardDeny === 'self_protection');
          const hasRiskOrUnparsed = intents.some(
            (i) => i.resolution === 'unparsed' || i.tags.length > 0,
          );

          // Untagged, parsed, non-stopped, main-session safe call -> in-memory allow (zero ledger fsync bloat!)
          if (!hasHardDeny && !resolved.stopped && effectiveRole === 'main' && !hasRiskOrUnparsed) {
            const entry: ToolCallCacheEntry = {
              normHash,
              decision: 'allow',
              reason: 'Untagged parsed safe tool call allowed',
              seenChannels: new Set([p.channel]),
              seq,
            };
            callCache.set(pairKey, entry);
            trimCallCacheIfNeeded();
            return {
              ok: true,
              result: {
                decision: 'allow',
                reason: entry.reason,
                cached: false,
                seq,
              },
            };
          }

          // Check store-level idempotency across daemon restarts
          const priorRec = ctx.getCommandRecord(commandId);
          if (priorRec !== undefined && priorRec.outcome === 'accepted') {
            const judged = extractJudgedOutcomeFromEvents(priorRec.events.map((e) => e.event));
            const priorDec = judged.decision ?? 'deny';
            if (resolved.stopped && (priorDec === 'allow' || priorDec === 'allow_report')) {
              const denyReason: IntentDenyReason =
                resolved.itemId !== undefined && sessionIndex.stoppedItems.has(resolved.itemId)
                  ? 'item_stopped'
                  : 'delivery_cancelled';
              const recheckCmdId = `${commandId}:recheck:${p.channel}`;
              await ctx.submitInternal({
                id: recheckCmdId,
                type: 'intent.judge',
                actor: 'system',
                principal: 'system:gate',
                payload: {
                  intent: {
                    intentId: recheckCmdId,
                    actor: partyId,
                    ...(resolved.itemId !== undefined
                      ? { itemId: resolved.itemId, itemIdProvenance: 'structural' }
                      : {}),
                    ...(resolved.delivery !== undefined
                      ? { deliveryId: resolved.delivery.deliveryId }
                      : {}),
                    sessionRole: effectiveRole,
                    kind: 'do',
                    resolution: 'parsed',
                    tags: [],
                    enforcement: 'pre_hook',
                  },
                },
              });
              return {
                ok: true,
                result: {
                  decision: 'deny',
                  reason: `Blocked on live recheck: ${denyReason}`,
                  denyReason,
                  commandId: recheckCmdId,
                  cached: false,
                  seq: ctx.getSeq(),
                },
              };
            }
            return {
              ok: true,
              result: {
                decision: priorDec,
                reason: `Replayed prior gate decision (${priorDec})`,
                ...(judged.denyReason !== undefined ? { denyReason: judged.denyReason } : {}),
                ...(priorDec === 'ask' ? { askRef: commandId } : {}),
                commandId,
                cached: true,
                seq,
              },
            };
          }

          // Fingerprint mode non-consuming guard for approval channel (Fable R2 §4)
          if (p.callId === undefined && p.channel === 'approval' && state.policy !== null) {
            const preview = decide(state, {
              id: `preview:${commandId}`,
              type: 'intent.judgeBatch',
              actor: 'system',
              at: ctx.clock(),
              payload: { batchId: `preview:${commandId}`, intents: [...intents] },
            });
            if (preview.ok) {
              let usesOneOff = false;
              for (const ev of preview.events) {
                if (ev.type === 'intent.judged') {
                  for (const gid of [...ev.payload.appliedGrants, ...ev.payload.consumedGrants]) {
                    const g = getGrant(state, gid);
                    if (g !== undefined && g.kind === 'one_off') {
                      usesOneOff = true;
                    }
                  }
                }
              }
              if (usesOneOff) {
                return {
                  ok: true,
                  result: {
                    decision: 'deny',
                    reason:
                      'Approval channel without shared callId cannot consume one-off grants independently',
                    cached: false,
                    seq,
                  },
                };
              }
            }
          }

          // Commit authoritative kernel judgment via daemon mutex
          const submitRes = await ctx.submitInternal({
            id: commandId,
            type: 'intent.judgeBatch',
            actor: 'system',
            principal: 'system:gate',
            payload: {
              batchId: commandId,
              intents: [...intents],
            },
          });

          if (submitRes.outcome === 'rejected') {
            return {
              ok: true,
              result: {
                decision: 'deny',
                reason: `Kernel rejected gate judgment: ${submitRes.rejection.message}`,
                commandId,
                cached: false,
                seq: ctx.getSeq(),
              },
            };
          }

          const judged = extractJudgedOutcomeFromEvents(submitRes.events);
          const finalDec: Effect = judged.decision ?? 'deny';
          const reason =
            judged.denyReason !== undefined
              ? `Denied by kernel gate: ${judged.denyReason}`
              : finalDec === 'ask'
                ? `Requires owner approval (ref: ${commandId})`
                : finalDec === 'deny'
                  ? 'Denied by standing policy'
                  : `Allowed (${finalDec})`;

          const cacheEntry: ToolCallCacheEntry = {
            normHash,
            decision: finalDec,
            reason,
            ...(judged.denyReason !== undefined ? { denyReason: judged.denyReason } : {}),
            ...(finalDec === 'ask' ? { askRef: commandId } : {}),
            commandId,
            seenChannels: new Set([p.channel]),
            seq: ctx.getSeq(),
          };
          callCache.set(pairKey, cacheEntry);
          trimCallCacheIfNeeded();

          return {
            ok: true,
            result: {
              decision: finalDec,
              reason,
              ...(judged.denyReason !== undefined ? { denyReason: judged.denyReason } : {}),
              ...(finalDec === 'ask' ? { askRef: commandId } : {}),
              commandId,
              cached: false,
              seq: ctx.getSeq(),
            },
          };
        }

        case 'gate.stop': {
          if (parsedPrincipal.kind !== 'party') {
            return {
              ok: false,
              code: 'forbidden_method',
              message: "Method 'gate.stop' is restricted to party:* principals",
            };
          }
          const parsed = GateStopParamsSchema.safeParse(rawParams);
          if (!parsed.success) {
            return {
              ok: false,
              code: 'bad_request',
              message: parsed.error.issues[0]?.message ?? 'Invalid params for gate.stop',
            };
          }
          const p = parsed.data;
          const resolved = resolveCallerSessionContext(
            sessionIndex,
            parsedPrincipal.partyId,
            p.sessionId,
            p.deliveryId,
          );
          const activeDel = resolved.delivery;
          const curBlocks =
            activeDel !== undefined ? (stopBlockCounts.get(activeDel.deliveryId) ?? 0) : 0;

          const stopDecision = evaluateStopGate({
            isManagedMainSession: resolved.sessionRole === 'main',
            stopped: resolved.stopped,
            normalCompletion: p.normalCompletion,
            hostDialect: p.hostDialect,
            ...(activeDel !== undefined ? { activeDeliveryId: activeDel.deliveryId } : {}),
            activeDeliveryStarted: activeDel?.status === 'started',
            receiptRequired: activeDel?.receiptRequired ?? false,
            hasReceipt: activeDel?.hasReceipt ?? false,
            ...(activeDel?.hostTurnRef !== undefined
              ? { deliveryTurnRef: activeDel.hostTurnRef }
              : {}),
            ...(p.turnId !== undefined ? { currentTurnId: p.turnId } : {}),
            ...(p.lastUserMessageContainsMarker !== undefined
              ? { lastUserMessageContainsMarker: p.lastUserMessageContainsMarker }
              : {}),
            daemonBlockCount: curBlocks,
            maxBlocks: maxStopBlocks,
            ...(p.executionNum !== undefined ? { executionNum: p.executionNum } : {}),
            ...(p.stopHookActive !== undefined ? { stopHookActive: p.stopHookActive } : {}),
          });

          const nextBlocks =
            stopDecision.incrementBlockCount && activeDel !== undefined
              ? curBlocks + 1
              : curBlocks;
          if (stopDecision.incrementBlockCount && activeDel !== undefined) {
            stopBlockCounts.set(activeDel.deliveryId, nextBlocks);
          }

          return {
            ok: true,
            result: {
              action: stopDecision.action,
              reason: stopDecision.reason,
              blockCount: nextBlocks,
              ...(activeDel !== undefined ? { deliveryId: activeDel.deliveryId } : {}),
            },
          };
        }

        case 'gate.receipt': {
          if (parsedPrincipal.kind !== 'party') {
            return {
              ok: false,
              code: 'forbidden_method',
              message: "Method 'gate.receipt' is restricted to party:* principals",
            };
          }
          const parsed = GateReceiptParamsSchema.safeParse(rawParams);
          if (!parsed.success) {
            return {
              ok: false,
              code: 'bad_request',
              message: parsed.error.issues[0]?.message ?? 'Invalid params for gate.receipt',
            };
          }
          const p = parsed.data;
          const delivery = getDelivery(ctx.getState(), p.deliveryId);
          if (delivery === undefined) {
            return {
              ok: false,
              code: 'not_found',
              message: `Delivery '${p.deliveryId}' not found`,
            };
          }
          if (delivery.targetParty !== parsedPrincipal.partyId) {
            return {
              ok: false,
              code: 'forbidden_actor',
              message: `Delivery '${p.deliveryId}' does not belong to '${parsedPrincipal.partyId}'`,
            };
          }

          const noteHash = sha256Hex(p.note);
          outboxStore?.putReceiptNote(delivery.id, noteHash, p.note, ctx.clock());

          const cmdId = `receipt:${delivery.id}:${String(delivery.rev)}:${noteHash.slice(0, 16)}`;
          const res = await ctx.submitInternal({
            id: cmdId,
            type: 'delivery.report',
            actor: parsedPrincipal.partyId,
            expectedRev: delivery.rev,
            principal,
            payload: {
              deliveryId: delivery.id,
              outcome: p.outcome,
              ...(p.obligationIds !== undefined ? { obligationIds: p.obligationIds } : {}),
              ...(p.signalIds !== undefined ? { signalIds: p.signalIds } : {}),
              noteHash,
            },
          });
          if (res.outcome === 'rejected') {
            return {
              ok: false,
              code: 'bad_request',
              message: `${res.rejection.code}: ${res.rejection.message}`,
            };
          }
          return {
            ok: true,
            result: {
              ok: true,
              deliveryId: delivery.id,
              noteHash,
              seq: ctx.getSeq(),
            },
          };
        }

        case 'say.submit': {
          if (parsedPrincipal.kind !== 'party') {
            return {
              ok: false,
              code: 'forbidden_method',
              message: "Method 'say.submit' is restricted to party:* principals",
            };
          }
          const parsed = SaySubmitParamsSchema.safeParse(rawParams);
          if (!parsed.success) {
            return {
              ok: false,
              code: 'bad_request',
              message: parsed.error.issues[0]?.message ?? 'Invalid params for say.submit',
            };
          }
          const p = parsed.data;
          const partyId = parsedPrincipal.partyId;
          const resolved = resolveCallerSessionContext(
            sessionIndex,
            partyId,
            p.sessionId,
            p.deliveryId,
          );

          if (resolved.sessionRole === 'unbound') {
            const resp: SaySubmitResult = {
              status: 'denied',
              accepted: false,
              reason: 'session_unbound',
              guidance: 'Session is unbound; write/outbound tools are disabled in read-only mode.',
            };
            return { ok: true, result: resp };
          }

          const commandId = `say:${sha256Hex(canonicalJson({ partyId, requestId: p.requestId })).slice(0, 40)}`;
          const outboxId = commandId;

          // Deterministic idempotency replay for MCP internal retries (Fable R2 §3)
          const existingRec = ctx.getCommandRecord(commandId);
          if (existingRec !== undefined && existingRec.outcome === 'accepted') {
            const priorJudged = extractJudgedOutcomeFromEvents(
              existingRec.events.map((e) => e.event),
            );
            if (priorJudged.decision === 'allow' || priorJudged.decision === 'allow_report') {
              outboxStore?.promoteOutbox(outboxId);
              const resp: SaySubmitResult = {
                status: priorJudged.decision === 'allow_report' ? 'queued_and_reported' : 'queued',
                accepted: true,
                outboxId,
                guidance: 'Message accepted into outbox for channel delivery; do not resend.',
              };
              return { ok: true, result: resp };
            }
            outboxStore?.deleteOutbox(outboxId);
            if (priorJudged.decision === 'ask') {
              const resp: SaySubmitResult = {
                status: 'pending_approval',
                accepted: false,
                askRef: commandId,
                guidance:
                  'Message was NOT sent and is awaiting owner approval. Do not reword or resend.',
              };
              return { ok: true, result: resp };
            }
            const resp: SaySubmitResult = {
              status: 'denied',
              accepted: false,
              reason: priorJudged.denyReason ?? 'policy_denied',
              guidance: 'Message denied by policy; do not retry.',
            };
            return { ok: true, result: resp };
          }

          // Check hard blocks before outbound gates
          if (resolved.sessionRole === 'lamb') {
            const resp: SaySubmitResult = {
              status: 'denied',
              accepted: false,
              reason: 'lamb_forbidden',
              guidance: 'Subagent (lamb) sessions cannot send outbound messages; return to parent.',
            };
            return { ok: true, result: resp };
          }

          if (resolved.stopped) {
            const resp: SaySubmitResult = {
              status: 'denied',
              accepted: false,
              reason: 'item_stopped',
              guidance: 'Item is stopped or delivery cancelled; outbound message denied.',
            };
            return { ok: true, result: resp };
          }

          // Run @sheepdog/policy OutboundGates (CardContracts + PhraseLint + custom gates)
          const prof = resolveActiveProfile(ctx);
          if (prof !== null) {
            const sayReq: SayRequest = {
              kind: p.kind,
              actor: partyId,
              ...(resolved.itemId !== undefined ? { itemId: resolved.itemId } : {}),
              ...(p.summary !== undefined ? { summary: p.summary } : {}),
              body: p.body,
              ...(p.options !== undefined
                ? {
                    options: p.options.map((opt) => ({
                      id: opt.id,
                      label: opt.label,
                      ...(opt.isRejectOnly !== undefined ? { isRejectOnly: opt.isRejectOnly } : {}),
                    })),
                  }
                : {}),
              ...(p.risk !== undefined ? { risk: p.risk } : {}),
              ...(p.rollback !== undefined ? { rollback: p.rollback } : {}),
              ...(p.floor !== undefined ? { floor: p.floor } : {}),
              ...(p.evidenceIntentIds !== undefined
                ? { evidenceIntentIds: p.evidenceIntentIds }
                : {}),
            };
            const gateRes = evaluateOutboundGates(sayReq, prof, options.extraOutboundGates);
            if (!gateRes.ok) {
              const resp: SaySubmitResult = {
                status: 'rejected',
                accepted: false,
                findings: [...gateRes.findings],
                guidance: 'Outbound message rejected by quality/contract gates; fix findings first.',
              };
              return { ok: true, result: resp };
            }
          }

          // Classify outbound intent & judge via kernel (P1-10: self-reported audience can ONLY tighten, never loosen!)
          const authAudience =
            p.audience.channelId !== undefined
              ? options.resolveChannelAudience?.(p.audience.channelId)
              : undefined;
          const isAuthoritative = authAudience !== undefined;
          const effectiveChannelKind = isAuthoritative
            ? authAudience.channelKind
            : p.audience.channelKind;
          const mergedHasExternalOrg = isAuthoritative
            ? authAudience.hasExternalOrg === true || p.audience.hasExternalOrg === true
            : p.audience.hasExternalOrg;
          const mergedMemberCount = isAuthoritative
            ? authAudience.memberCount !== undefined && p.audience.memberCount !== undefined
              ? Math.max(authAudience.memberCount, p.audience.memberCount)
              : (authAudience.memberCount ?? p.audience.memberCount)
            : p.audience.memberCount;
          const intent = classifyMessageIntent({
            intentId: outboxId,
            actor: partyId,
            enforcement: 'pre_hook',
            audience: {
              channelKind: effectiveChannelKind,
              authoritative: isAuthoritative,
              ...(mergedMemberCount !== undefined ? { memberCount: mergedMemberCount } : {}),
              ...(mergedHasExternalOrg !== undefined
                ? { hasExternalOrg: mergedHasExternalOrg }
                : {}),
              ...(p.audience.massReachThreshold !== undefined
                ? { massReachThreshold: p.audience.massReachThreshold }
                : {}),
            },
            ...(p.commitsForOwner !== undefined ? { commitsForOwner: p.commitsForOwner } : {}),
            ...(resolved.itemId !== undefined
              ? { itemId: resolved.itemId, itemIdProvenance: 'structural' }
              : {}),
            ...(resolved.delivery !== undefined
              ? { deliveryId: resolved.delivery.deliveryId }
              : {}),
            sessionRole: resolved.sessionRole,
          });

          // Stage in outbox.db BEFORE committing intent.judge to ledger.db!
          outboxStore?.stageOutbox({
            outboxId,
            intentId: outboxId,
            commandId,
            partyId,
            ...(resolved.delivery !== undefined
              ? { deliveryId: resolved.delivery.deliveryId }
              : {}),
            ...(resolved.itemId !== undefined ? { itemId: resolved.itemId } : {}),
            kind: p.kind,
            payloadJson: JSON.stringify({
              kind: p.kind,
              summary: p.summary,
              body: p.body,
              audience: p.audience,
              options: p.options,
              risk: p.risk,
              rollback: p.rollback,
              floor: p.floor,
            }),
            createdAt: ctx.clock(),
          });

          let submitRes;
          try {
            submitRes = await ctx.submitInternal({
              id: commandId,
              type: 'intent.judge',
              actor: 'system',
              principal: 'system:gate',
              payload: { intent },
            });
          } catch (err) {
            outboxStore?.deleteOutbox(outboxId);
            throw err;
          }

          if (submitRes.outcome === 'rejected') {
            outboxStore?.deleteOutbox(outboxId);
            const resp: SaySubmitResult = {
              status: 'denied',
              accepted: false,
              reason: `${submitRes.rejection.code}: ${submitRes.rejection.message}`,
              guidance: 'Outbound message rejected by kernel.',
            };
            return { ok: true, result: resp };
          }

          const judged = extractJudgedOutcomeFromEvents(submitRes.events);
          if (judged.decision === 'allow' || judged.decision === 'allow_report') {
            outboxStore?.promoteOutbox(outboxId);
            const resp: SaySubmitResult = {
              status: judged.decision === 'allow_report' ? 'queued_and_reported' : 'queued',
              accepted: true,
              outboxId,
              guidance: 'Message accepted into outbox for channel delivery; do not resend.',
            };
            return { ok: true, result: resp };
          }

          outboxStore?.deleteOutbox(outboxId);
          if (judged.decision === 'ask') {
            const resp: SaySubmitResult = {
              status: 'pending_approval',
              accepted: false,
              askRef: commandId,
              guidance:
                'Message was NOT sent and is awaiting owner approval. Do not reword or resend.',
            };
            return { ok: true, result: resp };
          }

          const resp: SaySubmitResult = {
            status: 'denied',
            accepted: false,
            reason: judged.denyReason ?? 'policy_denied',
            guidance: 'Message denied by policy; do not retry.',
          };
          return { ok: true, result: resp };
        }

        case 'query.context': {
          if (parsedPrincipal.kind !== 'party') {
            return {
              ok: false,
              code: 'forbidden_method',
              message: "Method 'query.context' is restricted to party:* principals",
            };
          }
          const parsed = QueryContextParamsSchema.safeParse(rawParams);
          if (!parsed.success) {
            return {
              ok: false,
              code: 'bad_request',
              message: parsed.error.issues[0]?.message ?? 'Invalid params for query.context',
            };
          }
          const partyId = parsedPrincipal.partyId;
          const state = ctx.getState();
          const resolved = resolveCallerSessionContext(
            sessionIndex,
            partyId,
            parsed.data.sessionId,
            parsed.data.deliveryId,
          );
          const delivery =
            resolved.delivery !== undefined
              ? getDelivery(state, resolved.delivery.deliveryId) ?? null
              : null;
          const item =
            resolved.itemId !== undefined ? getItem(state, resolved.itemId) ?? null : null;
          const obligations = listObligations(state).filter(
            (ob) =>
              (item !== null && ob.itemId === item.id) ||
              (item === null && (ob.debtor === partyId || ob.creditor === partyId)),
          );
          const signalIdsSet = new Set<string>([
            ...(delivery?.signalIds ?? []),
            ...(item?.signals ?? []),
          ]);
          const policyVersion = state.policy?.version ?? null;
          const rulesAcked =
            policyVersion !== null &&
            delivery !== null &&
            delivery.rulesAckVersion === policyVersion;

          return {
            ok: true,
            result: {
              partyId,
              sessionRole: resolved.sessionRole,
              policyVersion,
              delivery,
              item,
              obligations,
              signalIds: Array.from(signalIdsSet),
              rulesAcked,
              stopped: resolved.stopped,
              seq: ctx.getSeq(),
            },
          };
        }

        case 'query.signalBody': {
          if (parsedPrincipal.kind !== 'party') {
            return {
              ok: false,
              code: 'forbidden_method',
              message: "Method 'query.signalBody' is restricted to party:* principals",
            };
          }
          const parsed = QuerySignalBodyParamsSchema.safeParse(rawParams);
          if (!parsed.success) {
            return {
              ok: false,
              code: 'bad_request',
              message: parsed.error.issues[0]?.message ?? 'Invalid params for query.signalBody',
            };
          }
          const p = parsed.data;
          const state = ctx.getState();
          const delivery = getDelivery(state, p.deliveryId);
          if (delivery === undefined) {
            return {
              ok: false,
              code: 'not_found',
              message: `Delivery '${p.deliveryId}' not found`,
            };
          }
          if (delivery.targetParty !== parsedPrincipal.partyId) {
            return {
              ok: false,
              code: 'forbidden_actor',
              message: `Delivery '${p.deliveryId}' does not belong to '${parsedPrincipal.partyId}'`,
            };
          }
          const item = delivery.itemId !== undefined ? getItem(state, delivery.itemId) : undefined;
          const visible =
            delivery.signalIds.includes(p.signalId) ||
            (item !== undefined && item.signals.includes(p.signalId));
          if (!visible) {
            return {
              ok: false,
              code: 'forbidden_actor',
              message: `Signal '${p.signalId}' is not visible to delivery '${p.deliveryId}'`,
            };
          }

          const sig = getSignal(state, p.signalId);
          if (sig === undefined) {
            return { ok: true, result: { status: 'gone', reason: 'missing' } };
          }
          if (sig.redacted) {
            return { ok: true, result: { status: 'gone', reason: 'redacted' } };
          }
          if (!isSignalBodyAvailable(state, p.signalId)) {
            return { ok: true, result: { status: 'gone', reason: 'expired' } };
          }
          if (p.rev !== undefined && p.rev !== sig.rev) {
            return { ok: true, result: { status: 'rev_changed', currentRev: sig.rev } };
          }

          const stored = ctx.readSignalBody(p.signalId, sig.rev);
          if (stored === undefined) {
            return { ok: true, result: { status: 'gone', reason: 'missing' } };
          }

          const offset = p.offset ?? 0;
          const maxBytes = Math.min(p.maxBytes ?? DEFAULT_SIGNAL_CHUNK_BYTES, MAX_SIGNAL_CHUNK_BYTES);
          const sliced = sliceUtf8Chunk(stored.body, offset, maxBytes);
          return {
            ok: true,
            result: {
              status: 'ok',
              chunk: sliced.chunk,
              nextOffset: sliced.nextOffset,
              totalBytes: sliced.totalBytes,
              rev: stored.rev,
            },
          };
        }

        case 'outbox.list': {
          if (parsedPrincipal.kind !== 'system') {
            return {
              ok: false,
              code: 'forbidden_method',
              message: "Method 'outbox.list' is restricted to system:* principals",
            };
          }
          const parsed = OutboxListParamsSchema.safeParse(rawParams);
          if (!parsed.success) {
            return {
              ok: false,
              code: 'bad_request',
              message: parsed.error.issues[0]?.message ?? 'Invalid params for outbox.list',
            };
          }
          reconcileStagedOutbox(ctx);
          const rows = outboxStore?.listPendingOutbox(parsed.data.limit ?? 100) ?? [];
          const entries: OutboxEntryProtocol[] = rows.flatMap((row) =>
            row.status === 'pending'
              ? [
                  {
                    outboxId: row.outboxId,
                    intentId: row.intentId,
                    commandId: row.commandId,
                    partyId: row.partyId,
                    deliveryId: row.deliveryId,
                    itemId: row.itemId,
                    kind: row.kind,
                    payloadJson: row.payloadJson,
                    status: 'pending' as const,
                    createdAt: row.createdAt,
                  },
                ]
              : [],
          );
          return {
            ok: true,
            result: { entries, seq: ctx.getSeq() },
          };
        }

        default:
          return {
            ok: false,
            code: 'bad_request',
            message: `Unknown gate method '${method}'`,
          };
      }
    },
  };
}
