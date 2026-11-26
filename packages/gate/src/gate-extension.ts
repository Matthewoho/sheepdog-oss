import { existsSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ActionExecuteParamsSchema,
  AudienceUpsertParamsSchema,
  GateReceiptParamsSchema,
  GateStopParamsSchema,
  GateToolCallParamsSchema,
  OutboxAckParamsSchema,
  OutboxClaimParamsSchema,
  OutboxFailParamsSchema,
  OutboxInspectParamsSchema,
  OutboxListParamsSchema,
  OutboxMarkShadowSuppressedParamsSchema,
  OutboxOpenEpochParamsSchema,
  OutboxResolveAmbiguousParamsSchema,
  QueryContextParamsSchema,
  QuerySignalBodyParamsSchema,
  SaySubmitParamsSchema,
  parsePrincipal,
  type ActionExecuteResult,
  type OutboxActionButton,
  type OutboxClaimedEntry,
  type OutboxEntryProtocol,
  type PendingAskSummary,
  type SaySubmitParams,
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
  getParty,
  getSignal,
  isSignalBodyAvailable,
  listObligations,
  type Effect,
  type Event,
  type Intent,
  type IntentDenyReason,
  type RiskTag,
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
import {
  DEFAULT_MASS_REACH_THRESHOLD,
  checkAudienceTightening,
  collectIntentRiskTags,
  extractJudgedSummary,
  getDefaultIdempotencyWindowMs,
  isValidCanonicalChannelId,
  prepareApprovalDisplayText,
  resolveAuthorizedOwnerParty,
  type AudienceSnapshot,
  type LiveAudienceFact,
} from './approval-helpers.js';
import {
  openOutboxStore,
  type OutboxRow,
  type OutboxStore,
  type PendingAskRow,
} from './outbox-store.js';
import {
  isTighteningEvent,
  removePolicySnapshotFile,
  writePolicySnapshotAtomic,
} from './snapshot-writer.js';

export interface AuthoritativeChannelAudience {
  readonly channelKind: SignalChannelKind;
  readonly hasExternalOrg: boolean;
  readonly memberCount: number;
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
   * Optional authoritative channel metadata resolver (populated programmatically or via `audience.upsert`).
   * When absent, expired, or returning `undefined`, `say.submit` treats caller-supplied audience fields as
   * unverified self-reports that can only tighten risk tags, never remove them (P1-10 / Source D).
   */
  readonly resolveChannelAudience?: (channelId: string) => AuthoritativeChannelAudience | undefined;
  /** Verified owner-only approval channels (always includes `web:control`). */
  readonly approvalChannelIds?: readonly string[];
  /** Profile-level mass-reach threshold (caller cannot raise above this value). */
  readonly massReachThreshold?: number;
  /** Defense-in-depth loopback ports blocked for managed-agent http tool calls. */
  readonly protectedLoopbackPorts?: readonly number[];
  /** TTL for pending ask approval tokens (default 15 minutes). */
  readonly askTtlMs?: number;
  /** Retention period for terminal outbox & pending_asks payloads (default 7 days). */
  readonly outboxRetentionMs?: number;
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
  'outbox.openEpoch',
  'outbox.claim',
  'outbox.ack',
  'outbox.fail',
  'outbox.markShadowSuppressed',
  'outbox.resolveAmbiguous',
  'outbox.inspect',
  'audience.upsert',
  'action.execute',
];

const DEFAULT_ASK_TTL_MS = 15 * 60_000;
const DEFAULT_OUTBOX_RETENTION_MS = 7 * 24 * 60 * 60_000;

function parseJsonStringArray(raw: string): readonly string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((v): v is string => typeof v === 'string');
  } catch {
    return [];
  }
}

function parseRiskTagsArray(raw: string): readonly RiskTag[] {
  const valid = new Set<string>([
    'destructive',
    'prod_write',
    'prod_sensitive_read',
    'spend',
    'owner_credential',
    'commit_for_owner',
    'info_leaves_org',
    'others_property',
    'mass_reach',
  ]);
  const out: RiskTag[] = [];
  for (const s of parseJsonStringArray(raw)) {
    if (
      valid.has(s) &&
      (s === 'destructive' ||
        s === 'prod_write' ||
        s === 'prod_sensitive_read' ||
        s === 'spend' ||
        s === 'owner_credential' ||
        s === 'commit_for_owner' ||
        s === 'info_leaves_org' ||
        s === 'others_property' ||
        s === 'mass_reach')
    ) {
      out.push(s);
    }
  }
  return out;
}

function parseAudienceSnapshot(raw: string | null): AudienceSnapshot | null {
  if (raw === null) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== 'object') return null;
    const wasAuthoritative: unknown = Reflect.get(parsed, 'wasAuthoritative');
    const channelId: unknown = Reflect.get(parsed, 'channelId');
    const channelKind: unknown = Reflect.get(parsed, 'channelKind');
    const hasExternalOrg: unknown = Reflect.get(parsed, 'hasExternalOrg');
    const memberCount: unknown = Reflect.get(parsed, 'memberCount');
    const massReachThreshold: unknown = Reflect.get(parsed, 'massReachThreshold');
    if (
      typeof wasAuthoritative !== 'boolean' ||
      (channelId !== null && typeof channelId !== 'string') ||
      (channelKind !== 'dm' &&
        channelKind !== 'group' &&
        channelKind !== 'topic_group' &&
        channelKind !== 'internal' &&
        channelKind !== 'other') ||
      typeof hasExternalOrg !== 'boolean' ||
      (memberCount !== null && typeof memberCount !== 'number') ||
      typeof massReachThreshold !== 'number'
    ) {
      return null;
    }
    return {
      wasAuthoritative,
      channelId,
      channelKind,
      hasExternalOrg,
      memberCount,
      massReachThreshold,
    };
  } catch {
    return null;
  }
}

export function createGateExtension(options: GateExtensionOptions = {}): DaemonRpcExtension {
  const snapshotTtlMs = options.snapshotTtlMs ?? DEFAULT_SNAPSHOT_TTL_MS;
  const snapshotDebounceMs = options.snapshotDebounceMs ?? DEFAULT_SNAPSHOT_DEBOUNCE_MS;
  const maxStopBlocks = options.maxStopBlocks ?? DEFAULT_MAX_STOP_BLOCKS;
  const defaultMcpServerName = options.defaultMcpServerName ?? 'sheepdog';
  const profileMassReachThreshold = options.massReachThreshold ?? DEFAULT_MASS_REACH_THRESHOLD;
  const askTtlMs = options.askTtlMs ?? DEFAULT_ASK_TTL_MS;
  const outboxRetentionMs = options.outboxRetentionMs ?? DEFAULT_OUTBOX_RETENTION_MS;
  const approvalChannelIds: readonly string[] = Array.from(
    new Set(
      ['web:control', ...(options.approvalChannelIds ?? [])].filter((ch) => {
        if (ch === 'web:control') return true;
        // Spec 006 §3.4: approval cards MUST target verified owner DM or web:control, NEVER public channels!
        if (!isValidCanonicalChannelId(ch)) return false;
        if (ch.startsWith('slack:') && !ch.startsWith('slack:D')) return false;
        if (ch.startsWith('telegram:-')) return false;
        return true;
      }),
    ),
  );

  let sessionIndex: SessionIndex = createEmptySessionIndex();
  let outboxStore: OutboxStore | null = null;
  let activeProfile: CompiledProfile | null = options.profile ?? null;
  let protectedRoots: readonly string[] = [];
  let debounceTimer: NodeJS.Timeout | undefined;
  let lastCtx: DaemonExtensionContext | null = null;

  const callCache = new Map<string, ToolCallCacheEntry>();
  const fpCounters = new Map<string, number>();
  const stopBlockCounts = new Map<string, number>();

  const resolveLiveAudience = (
    channelId: string | undefined,
    now: number,
  ): LiveAudienceFact | undefined => {
    if (channelId === undefined) return undefined;
    // Spec 006 invariant: valid canonical web:* channels are ALWAYS authoritative internal!
    if (channelId.startsWith('web:') && isValidCanonicalChannelId(channelId)) {
      return {
        channelKind: 'internal',
        hasExternalOrg: false,
        memberCount: 1,
      };
    }
    const direct = options.resolveChannelAudience?.(channelId);
    if (direct !== undefined) {
      return {
        channelKind: direct.channelKind,
        hasExternalOrg: direct.hasExternalOrg,
        memberCount: direct.memberCount,
      };
    }
    const cached = outboxStore?.getAudienceCache(channelId);
    if (cached === undefined) return undefined;
    if (now - cached.observedAt > cached.ttlMs) {
      return undefined;
    }
    return {
      channelKind: cached.channelKind,
      hasExternalOrg: cached.hasExternalOrg,
      memberCount: cached.memberCount,
    };
  };

  const formatOutboxEntry = (row: OutboxRow): OutboxClaimedEntry => {
    const tokens = outboxStore?.listActionTokensForOutbox(row.outboxId) ?? [];
    const actionButtons: OutboxActionButton[] = tokens.map((t) => ({
      tokenId: t.tokenId,
      actionKind: t.actionKind,
      label: t.label,
    }));
    return {
      outboxId: row.outboxId,
      origin: row.origin,
      intentId: row.intentId,
      commandId: row.commandId,
      partyId: row.partyId,
      deliveryId: row.deliveryId,
      itemId: row.itemId,
      kind: row.kind,
      channelId: row.channelId,
      payloadJson: row.payloadJson,
      idempotencyKey: row.idempotencyKey,
      idempotencyWindowMs: row.idempotencyWindowMs,
      status: row.status,
      attempt: row.attempt,
      fencingEpoch: row.fencingEpoch,
      externalChannelId: row.externalChannelId,
      externalMessageId: row.externalMessageId,
      externalThreadId: row.externalThreadId,
      lastError: row.lastError,
      ...(actionButtons.length > 0 ? { actionButtons } : {}),
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      sentAt: row.sentAt,
    };
  };

  const formatPendingAskSummary = (ask: PendingAskRow): PendingAskSummary => {
    const tokens = outboxStore?.listActionTokensForAsk(ask.askRef) ?? [];
    // Deduplicate buttons preferring web:control tokens for Web workbench display
    const byKind = new Map<'approve' | 'deny' | 'stop', OutboxActionButton>();
    for (const tok of tokens) {
      if (!byKind.has(tok.actionKind) || tok.expectedChannelId === 'web:control') {
        byKind.set(tok.actionKind, {
          tokenId: tok.tokenId,
          actionKind: tok.actionKind,
          label: tok.label,
        });
      }
    }
    return {
      askRef: ask.askRef,
      askKind: ask.askKind,
      partyId: ask.partyId,
      itemId: ask.itemId,
      status: ask.status,
      truncatedForExternal: ask.truncatedForExternal,
      previewText: ask.previewText,
      fullText: ask.fullText,
      allowedTags: [...parseJsonStringArray(ask.allowedTagsJson)],
      targetChannelId: ask.targetChannelId,
      resolutionSummary: ask.resolutionSummary,
      resolvedBy: ask.resolvedBy,
      expiresAt: ask.expiresAt,
      createdAt: ask.createdAt,
      actionButtons: Array.from(byKind.values()),
    };
  };

  const emitWebAuditNotice = (
    noticeId: string,
    partyId: string,
    title: string,
    body: string,
    itemId: string | null,
    now: number,
  ): void => {
    if (outboxStore === null) return;
    if (outboxStore.getOutbox(noticeId) !== undefined) return;
    outboxStore.stageOutbox({
      outboxId: noticeId,
      origin: 'system_notice',
      intentId: noticeId,
      commandId: noticeId,
      partyId,
      ...(itemId !== null ? { itemId } : {}),
      kind: 'notice',
      channelId: 'web:control',
      payloadJson: JSON.stringify({
        kind: 'notice',
        title,
        body: body.slice(0, 1000),
      }),
      idempotencyKey: noticeId,
      idempotencyWindowMs: getDefaultIdempotencyWindowMs('web:control'),
      initialStatus: 'pending',
      createdAt: now,
    });
  };

  const enqueueApprovalCards = (
    ask: PendingAskRow,
    canApproveOneOff: boolean,
    now: number,
  ): void => {
    if (outboxStore === null) return;
    const tags = parseJsonStringArray(ask.allowedTagsJson);
    for (const targetCh of approvalChannelIds) {
      const isWeb = targetCh === 'web:control';
      // For Lark oc_* approval channels, verify cached audience is explicitly a DM (skip if known group!)
      if (!isWeb && targetCh.startsWith('lark:')) {
        const larkAud = outboxStore.getAudienceCache(targetCh);
        if (larkAud !== undefined && larkAud.channelKind !== 'dm') {
          continue;
        }
      }
      const cardOutboxId = `card:${ask.askRef}:${targetCh}`;
      if (outboxStore.getOutbox(cardOutboxId) !== undefined) {
        continue;
      }
      const allowApproveOnChannel =
        canApproveOneOff && (isWeb || !ask.truncatedForExternal);
      const displayText = isWeb ? ask.fullText : ask.previewText;
      const reasonNote = !canApproveOneOff
        ? 'No verified item binding; one-off approval unavailable (Deny only).'
        : !isWeb && ask.truncatedForExternal
          ? 'Content exceeds 500 chars; inspect full text in Web workbench to approve.'
          : undefined;

      outboxStore.stageOutbox({
        outboxId: cardOutboxId,
        origin: 'system_notice',
        intentId: cardOutboxId,
        commandId: cardOutboxId,
        partyId: ask.partyId,
        ...(ask.deliveryId !== null ? { deliveryId: ask.deliveryId } : {}),
        ...(ask.itemId !== null ? { itemId: ask.itemId } : {}),
        kind: 'approval_card',
        channelId: targetCh,
        payloadJson: JSON.stringify({
          kind: 'approval_card',
          askRef: ask.askRef,
          askKind: ask.askKind,
          partyId: ask.partyId,
          itemId: ask.itemId,
          targetChannelId: ask.targetChannelId,
          tags,
          truncatedForExternal: ask.truncatedForExternal,
          body: displayText,
          ...(reasonNote !== undefined ? { notice: reasonNote } : {}),
          expiresAt: ask.expiresAt,
        }),
        idempotencyKey: cardOutboxId,
        idempotencyWindowMs: getDefaultIdempotencyWindowMs(targetCh),
        initialStatus: 'pending',
        createdAt: now,
      });

      if (allowApproveOnChannel) {
        outboxStore.createActionToken({
          askRef: ask.askRef,
          outboxId: cardOutboxId,
          actionKind: 'approve',
          label: 'Approve once',
          expectedChannelId: targetCh,
          expiresAt: ask.expiresAt,
          createdAt: now,
        });
      }
      outboxStore.createActionToken({
        askRef: ask.askRef,
        outboxId: cardOutboxId,
        actionKind: 'deny',
        label: 'Deny',
        expectedChannelId: targetCh,
        expiresAt: ask.expiresAt,
        createdAt: now,
      });
      if (ask.itemId !== null) {
        outboxStore.createActionToken({
          askRef: ask.askRef,
          outboxId: cardOutboxId,
          actionKind: 'stop',
          label: 'Stop item',
          expectedChannelId: targetCh,
          expiresAt: ask.expiresAt,
          createdAt: now,
        });
      }
    }
  };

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

  const STAGED_RECONCILE_GRACE_MS = 5_000;

  const reconcileStagedOutbox = (ctx: DaemonExtensionContext, forceAll = false): void => {
    if (outboxStore === null) {
      return;
    }
    const now = ctx.clock();
    // Reconcile ONLY origin='judged' staged rows; system_notice cards are never deleted by ledger check (Source C).
    // During live RPCs (`forceAll=false`), skip very recent staged rows (<5s) so concurrent `outbox.claim`/`inspect`
    // cannot delete an in-flight `say.submit` or `action.execute` row before its ledger commit finishes.
    for (const row of outboxStore.listStagedOutbox('judged')) {
      const cmdRec = ctx.getCommandRecord(row.commandId);
      if (cmdRec === undefined) {
        if (forceAll || now - row.createdAt >= STAGED_RECONCILE_GRACE_MS) {
          outboxStore.deleteOutbox(row.outboxId);
        }
        continue;
      }
      if (cmdRec.outcome === 'accepted') {
        const judged = extractJudgedOutcomeFromEvents(cmdRec.events.map((e) => e.event));
        if (judged.decision === 'allow' || judged.decision === 'allow_report') {
          outboxStore.promoteOutbox(row.outboxId, now);
          continue;
        }
      }
      outboxStore.deleteOutbox(row.outboxId);
    }
  };

  const reconcileExecutingAsks = (ctx: DaemonExtensionContext): void => {
    if (outboxStore === null) {
      return;
    }
    const now = ctx.clock();
    for (const ask of outboxStore.listExecutingPendingAsks()) {
      const targetCmdId =
        ask.askKind === 'say_submit' ? `cmd_appr_${ask.askRef}` : `gate_jit_${ask.askRef}`;
      const cmdRec = ctx.getCommandRecord(targetCmdId);
      if (cmdRec !== undefined && cmdRec.outcome === 'accepted') {
        const judged = extractJudgedOutcomeFromEvents(cmdRec.events.map((e) => e.event));
        if (judged.decision === 'allow' || judged.decision === 'allow_report') {
          if (ask.askKind === 'say_submit') {
            outboxStore.promoteOutbox(`ob_appr_${ask.askRef}`, now);
          }
          outboxStore.updatePendingAskState({
            askRef: ask.askRef,
            status: 'approved_completed',
            resolutionSummary: 'Recovered completed approval after restart',
            ...(ask.askKind === 'say_submit' ? { newOutboxId: `ob_appr_${ask.askRef}` } : {}),
            now,
          });
          continue;
        }
      }
      // Crash occurred before ledger commit: revert cleanly so owner can re-approve or retry
      outboxStore.updatePendingAskState({
        askRef: ask.askRef,
        status: ask.askKind === 'tool_call' ? 'approved_ticket' : 'open',
        resolutionSummary: 'Recovered interrupted execution after restart',
        now,
      });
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
      reconcileStagedOutbox(ctx, true);
      reconcileExecutingAsks(ctx);
      outboxStore.scrubExpiredPayloads(ctx.clock(), outboxRetentionMs);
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
          // P1-1: Content-bound approval ticket hash includes toolCall + cwd + sorted realPaths!
          const approvalContentHash = sha256Hex(
            canonicalJson({
              toolCall,
              cwd: p.cwd ?? '',
              realPaths: [...(p.realPaths ?? [])].sort(),
            }),
          );
          const now = ctx.clock();

          const baseCallKey =
            p.callId !== undefined
              ? sha256Hex(
                  canonicalJson({
                    mode: 'callId',
                    partyId,
                    sessionId: p.sessionId ?? '',
                    turnId: p.turnId ?? '',
                    callId: p.callId,
                  }),
                )
              : sha256Hex(
                  canonicalJson({
                    mode: 'fp',
                    partyId,
                    sessionId: p.sessionId ?? '',
                    turnId: p.turnId ?? '',
                    contentHash: approvalContentHash,
                  }),
                );

          // Check for existing approved content-bound ticket BEFORE callCache & priorRec (Spec 006 §3.3)!
          const matchingTicket =
            outboxStore !== null && resolved.itemId !== undefined
              ? outboxStore.findOpenApprovedTicket(partyId, resolved.itemId, approvalContentHash, now)
              : undefined;

          if (matchingTicket !== undefined && outboxStore !== null && resolved.itemId !== undefined) {
            // Re-classify fresh intents with live cwd & realPaths to block substitution or newly introduced hardDeny/tags (P1-1)
            const profForTicket = resolveActiveProfile(ctx);
            const ticketProtectedRoots =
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
            const jitJudgeCmdId = `gate_jit_${matchingTicket.askRef}`;
            const ticketIntents: readonly Intent[] =
              profForTicket !== null
                ? classifyToolCall(
                    toolCall,
                    {
                      intentIdPrefix: jitJudgeCmdId,
                      actor: partyId,
                      enforcement: 'pre_hook',
                      ...(p.cwd !== undefined ? { cwd: p.cwd } : {}),
                      ...(options.trustedWorkspaceRoots !== undefined
                        ? { trustedWorkspaceRoots: options.trustedWorkspaceRoots }
                        : {}),
                      itemId: resolved.itemId,
                      itemIdProvenance: 'structural',
                      ...(resolved.delivery !== undefined
                        ? { deliveryId: resolved.delivery.deliveryId }
                        : {}),
                      sessionRole: effectiveRole,
                      ...(p.realPaths !== undefined ? { realPaths: p.realPaths } : {}),
                      selfProtection: {
                        protectedRoots: ticketProtectedRoots,
                        homeDir: homedir(),
                        caseInsensitive: true,
                        ...(options.protectedLoopbackPorts !== undefined
                          ? { protectedLoopbackPorts: options.protectedLoopbackPorts }
                          : {}),
                      },
                    },
                    profForTicket,
                  ).intents
                : [
                    {
                      intentId: `${jitJudgeCmdId}:0`,
                      actor: partyId,
                      itemId: resolved.itemId,
                      itemIdProvenance: 'structural',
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
            const freshHardDeny = ticketIntents.some((i) => i.hardDeny === 'self_protection');
            const freshTags = collectIntentRiskTags(ticketIntents);
            const allowedTags = parseRiskTagsArray(matchingTicket.allowedTagsJson);
            const allowedTagSet = new Set<RiskTag>(allowedTags);
            const tagsWithinApproved =
              allowedTags.length > 0 && freshTags.every((t) => allowedTagSet.has(t));

            if (
              !freshHardDeny &&
              tagsWithinApproved &&
              matchingTicket.contentHash === approvalContentHash &&
              matchingTicket.resolvedBy !== null
            ) {
              const claimedTicket = outboxStore.casPendingAskStatus({
                askRef: matchingTicket.askRef,
                fromStatus: 'approved_ticket',
                toStatus: 'executing',
                requireUnexpiredAt: now,
                now,
              });
              if (claimedTicket) {
                const jitGrantId = `g_jit_${matchingTicket.askRef}`;
                let batchRes;
                try {
                  batchRes = await ctx.submitBatchInternal(
                    [
                      {
                        id: `cmd_grant_${matchingTicket.askRef}`,
                        type: 'grant.issue',
                        actor: 'system',
                        principal: 'system:gate',
                        payload: {
                          grantId: jitGrantId,
                          kind: 'one_off',
                          effect: 'allow',
                          scope: {
                            tags: [...allowedTags],
                            actor: [partyId],
                            itemId: resolved.itemId,
                          },
                          usesLeft: 1,
                          grantedBy: matchingTicket.resolvedBy,
                          origin: 'click',
                        },
                      },
                      {
                        id: jitJudgeCmdId,
                        type: 'intent.judgeBatch',
                        actor: 'system',
                        principal: 'system:gate',
                        payload: {
                          batchId: jitJudgeCmdId,
                          intents: [...ticketIntents],
                        },
                      },
                    ],
                    {
                      verifyBatch: (_draftState, draftEventsPerCmd) => {
                        const judgeEvs = draftEventsPerCmd[1] ?? [];
                        const summary = extractJudgedSummary(judgeEvs);
                        if (summary.decision !== 'allow' && summary.decision !== 'allow_report') {
                          return {
                            ok: false,
                            reason:
                              summary.denyReason ?? `judge_returned_${summary.decision ?? 'none'}`,
                          };
                        }
                        if (!summary.consumedGrants.includes(jitGrantId)) {
                          return {
                            ok: false,
                            reason: 'jit_grant_not_consumed',
                          };
                        }
                        return { ok: true };
                      },
                    },
                  );
                } catch (err) {
                  outboxStore.updatePendingAskState({
                    askRef: matchingTicket.askRef,
                    status: 'approved_ticket',
                    resolutionSummary: `Transient tool_call batch error; ticket restored: ${err instanceof Error ? err.message : String(err)}`,
                    now: ctx.clock(),
                  });
                  throw err;
                }

                if (batchRes.ok) {
                  const judgeRes = batchRes.results[1];
                  const judged =
                    judgeRes !== undefined && judgeRes.outcome === 'accepted'
                      ? extractJudgedOutcomeFromEvents(judgeRes.events)
                      : {};
                  const finalDec: Effect = judged.decision ?? 'allow';
                  outboxStore.updatePendingAskState({
                    askRef: matchingTicket.askRef,
                    status: 'approved_completed',
                    resolutionSummary: `JIT approved & consumed (${finalDec})`,
                    now: ctx.clock(),
                  });
                  return {
                    ok: true,
                    result: {
                      decision: finalDec,
                      reason: `Allowed via content-bound owner approval ticket (${matchingTicket.askRef})`,
                      commandId: jitJudgeCmdId,
                      cached: false,
                      seq: ctx.getSeq(),
                    },
                  };
                }

                // Batch aborted: ZERO grant written to ledger.db! (P0-2)
                outboxStore.updatePendingAskState({
                  askRef: matchingTicket.askRef,
                  status: 'approved_but_blocked',
                  resolutionSummary: `Approved by owner, but blocked on execution: ${batchRes.reason}`,
                  now: ctx.clock(),
                });
                return {
                  ok: true,
                  result: {
                    decision: 'deny',
                    reason: `Approval ticket could not execute: ${batchRes.reason}`,
                    commandId: jitJudgeCmdId,
                    cached: false,
                    seq: ctx.getSeq(),
                  },
                };
              }
            }
          }

          // P1-3: Pending ask replay table for callId mode (handles open / denied / expired / terminal generations)
          let generationSuffix = '';
          let askGeneration = 1;
          if (p.callId !== undefined && outboxStore !== null) {
            const latestAsk = outboxStore.getLatestPendingAskByCallKey(baseCallKey);
            if (latestAsk !== undefined) {
              if (latestAsk.status === 'open') {
                if (latestAsk.expiresAt > now) {
                  return {
                    ok: true,
                    result: {
                      decision: 'ask',
                      reason: `Requires owner approval (ref: ${latestAsk.askRef})`,
                      askRef: latestAsk.askRef,
                      commandId: latestAsk.askRef,
                      cached: true,
                      seq,
                    },
                  };
                }
                outboxStore.casPendingAskStatus({
                  askRef: latestAsk.askRef,
                  fromStatus: 'open',
                  toStatus: 'expired',
                  resolutionSummary: 'Approval request expired',
                  now,
                });
                askGeneration = latestAsk.generation + 1;
                generationSuffix = `:g${String(askGeneration)}`;
              } else if (latestAsk.status === 'approved_ticket' && latestAsk.expiresAt <= now) {
                outboxStore.casPendingAskStatus({
                  askRef: latestAsk.askRef,
                  fromStatus: 'approved_ticket',
                  toStatus: 'expired',
                  resolutionSummary: 'Approved ticket expired before retry',
                  now,
                });
                askGeneration = latestAsk.generation + 1;
                generationSuffix = `:g${String(askGeneration)}`;
              } else if (latestAsk.status === 'denied') {
                return {
                  ok: true,
                  result: {
                    decision: 'deny',
                    reason: `Denied by owner (${latestAsk.askRef})`,
                    commandId: latestAsk.askRef,
                    cached: true,
                    seq,
                  },
                };
              } else if (
                latestAsk.status === 'expired' ||
                latestAsk.status === 'approved_completed' ||
                latestAsk.status === 'approved_but_blocked'
              ) {
                askGeneration = latestAsk.generation + 1;
                generationSuffix = `:g${String(askGeneration)}`;
              }
            }
          }

          let pairKey: string;
          if (p.callId !== undefined) {
            pairKey = sha256Hex(
              canonicalJson({
                mode: 'callId',
                partyId,
                sessionId: p.sessionId ?? '',
                turnId: p.turnId ?? '',
                callId: p.callId,
                ...(generationSuffix.length > 0 ? { gen: askGeneration } : {}),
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
            const nextSeq =
              outboxStore !== null
                ? outboxStore.nextCounter(`fp:${fpScope}`)
                : (fpCounters.get(fpScope) ?? 0) + 1;
            fpCounters.set(fpScope, nextSeq);
            trimFpCountersIfNeeded();
            askGeneration = nextSeq;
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
                      ...(options.protectedLoopbackPorts !== undefined
                        ? { protectedLoopbackPorts: options.protectedLoopbackPorts }
                        : {}),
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

          if (finalDec === 'ask' && outboxStore !== null && outboxStore.getPendingAsk(commandId) === undefined) {
            const askTags = collectIntentRiskTags(intents);
            const rawDisplay =
              toolCall.tool === 'shell'
                ? `shell (cwd: ${p.cwd ?? '.'}):\n${toolCall.command}`
                : toolCall.tool === 'file_write' || toolCall.tool === 'file_read'
                  ? `${toolCall.tool}: ${toolCall.path}`
                  : toolCall.tool === 'http'
                    ? `http ${toolCall.method} ${toolCall.url}`
                    : `custom ${toolCall.name}: ${JSON.stringify(toolCall.args)}`;
            const display = prepareApprovalDisplayText(rawDisplay);
            const canApproveOneOff = resolved.itemId !== undefined && askTags.length > 0;
            const askCreatedAt = ctx.clock();
            outboxStore.createPendingAsk({
              askRef: commandId,
              askKind: 'tool_call',
              generation: askGeneration,
              callKey: baseCallKey,
              partyId,
              sessionId: p.sessionId ?? null,
              deliveryId: resolved.delivery?.deliveryId ?? null,
              itemId: resolved.itemId ?? null,
              itemIdProvenance: resolved.itemId !== undefined ? 'structural' : null,
              contentHash: approvalContentHash,
              allowedTagsJson: JSON.stringify(askTags),
              frozenPayloadJson: JSON.stringify({
                toolCall,
                cwd: p.cwd ?? null,
                realPaths: p.realPaths ?? [],
              }),
              targetChannelId: null,
              previewText: display.previewText,
              fullText: display.fullText,
              truncatedForExternal: display.truncatedForExternal,
              expiresAt: askCreatedAt + askTtlMs,
              createdAt: askCreatedAt,
            });
            const createdAsk = outboxStore.getPendingAsk(commandId);
            if (createdAsk !== undefined) {
              enqueueApprovalCards(createdAsk, canApproveOneOff, askCreatedAt);
            }
          }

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
          const now = ctx.clock();

          // Deterministic idempotency replay for MCP internal retries (Fable R2 §3 + Spec 006 P0 fix: NEVER delete approved outbox rows!)
          const existingRec = ctx.getCommandRecord(commandId);
          if (existingRec !== undefined && existingRec.outcome === 'accepted') {
            const priorJudged = extractJudgedOutcomeFromEvents(
              existingRec.events.map((e) => e.event),
            );
            if (priorJudged.decision === 'allow' || priorJudged.decision === 'allow_report') {
              outboxStore?.promoteOutbox(outboxId, now);
              const resp: SaySubmitResult = {
                status: priorJudged.decision === 'allow_report' ? 'queued_and_reported' : 'queued',
                accepted: true,
                outboxId,
                guidance: 'Message accepted into outbox for channel delivery; do not resend.',
              };
              return { ok: true, result: resp };
            }
            if (priorJudged.decision === 'ask') {
              const existingAsk = outboxStore?.getPendingAsk(commandId);
              if (existingAsk !== undefined && existingAsk.status === 'approved_completed' && existingAsk.newOutboxId !== null) {
                const resp: SaySubmitResult = {
                  status: 'queued',
                  accepted: true,
                  outboxId: existingAsk.newOutboxId,
                  guidance: 'Owner approved this message; it is already queued in outbox. Do not resend.',
                };
                return { ok: true, result: resp };
              }
              if (existingAsk !== undefined && existingAsk.status === 'denied') {
                const resp: SaySubmitResult = {
                  status: 'denied',
                  accepted: false,
                  reason: 'ask_denied',
                  guidance: 'Owner denied this outbound message; do not retry.',
                };
                return { ok: true, result: resp };
              }
              if (existingAsk !== undefined && existingAsk.status === 'approved_but_blocked') {
                const resp: SaySubmitResult = {
                  status: 'denied',
                  accepted: false,
                  reason: existingAsk.resolutionSummary ?? 'approved_but_blocked',
                  guidance: 'Message was approved by owner but blocked by current safety state.',
                };
                return { ok: true, result: resp };
              }
              const resp: SaySubmitResult = {
                status: 'pending_approval',
                accepted: false,
                askRef: commandId,
                guidance:
                  'Message was NOT sent and is awaiting owner approval. Do not reword or resend.',
              };
              return { ok: true, result: resp };
            }
            const stagedRow = outboxStore?.getOutbox(outboxId);
            if (stagedRow !== undefined && stagedRow.status === 'staged') {
              outboxStore?.deleteOutbox(outboxId);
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

          // Classify outbound intent & judge via kernel (P1-10 + Spec 006 Source D: self-reported audience & threshold can ONLY tighten, NEVER loosen!)
          const authAudience = resolveLiveAudience(p.audience.channelId, now);
          const isAuthoritative = authAudience !== undefined;
          const effectiveChannelKind = isAuthoritative
            ? authAudience.channelKind
            : p.audience.channelKind;
          const mergedHasExternalOrg = isAuthoritative
            ? authAudience.hasExternalOrg === true || p.audience.hasExternalOrg === true
            : p.audience.hasExternalOrg;
          const mergedMemberCount = isAuthoritative
            ? p.audience.memberCount !== undefined
              ? Math.max(authAudience.memberCount, p.audience.memberCount)
              : authAudience.memberCount
            : p.audience.memberCount;
          // Spec 006 P0 fix: caller CANNOT raise massReachThreshold above profile threshold!
          const effectiveMassReachThreshold =
            p.audience.massReachThreshold !== undefined
              ? Math.min(profileMassReachThreshold, p.audience.massReachThreshold)
              : profileMassReachThreshold;

          const audienceSnapshot: AudienceSnapshot = {
            wasAuthoritative: isAuthoritative,
            channelId: p.audience.channelId ?? null,
            channelKind: effectiveChannelKind,
            hasExternalOrg: isAuthoritative ? mergedHasExternalOrg === true : true,
            memberCount: mergedMemberCount ?? null,
            massReachThreshold: effectiveMassReachThreshold,
          };
          const audienceSnapshotJson = JSON.stringify(audienceSnapshot);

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
              massReachThreshold: effectiveMassReachThreshold,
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

          const sayPayloadObj = {
            kind: p.kind,
            summary: p.summary,
            body: p.body,
            audience: p.audience,
            options: p.options,
            risk: p.risk,
            rollback: p.rollback,
            floor: p.floor,
          };

          // Stage in outbox.db BEFORE committing intent.judge to ledger.db!
          outboxStore?.stageOutbox({
            outboxId,
            origin: 'judged',
            intentId: outboxId,
            commandId,
            partyId,
            ...(resolved.delivery !== undefined
              ? { deliveryId: resolved.delivery.deliveryId }
              : {}),
            ...(resolved.itemId !== undefined ? { itemId: resolved.itemId } : {}),
            kind: p.kind,
            channelId: p.audience.channelId ?? null,
            payloadJson: JSON.stringify(sayPayloadObj),
            idempotencyKey: outboxId,
            idempotencyWindowMs: getDefaultIdempotencyWindowMs(p.audience.channelId ?? null),
            audienceSnapshotJson,
            createdAt: now,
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
            const existingAfterErr = ctx.getCommandRecord(commandId);
            if (existingAfterErr === undefined) {
              outboxStore?.deleteOutbox(outboxId);
            }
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
            outboxStore?.promoteOutbox(outboxId, ctx.clock());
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
            if (outboxStore !== null && outboxStore.getPendingAsk(commandId) === undefined) {
              const askTags = collectIntentRiskTags([intent]);
              const sayContentHash = sha256Hex(canonicalJson(sayPayloadObj));
              const audienceNote = isAuthoritative
                ? `${effectiveChannelKind} (external=${String(mergedHasExternalOrg === true)}, members=${String(mergedMemberCount ?? 'unknown')})`
                : `UNVERIFIED audience (${p.audience.channelId ?? p.audience.channelKind})`;
              const rawDisplay = `[${p.kind} -> ${p.audience.channelId ?? p.audience.channelKind} | ${audienceNote}]\n${p.body}`;
              const display = prepareApprovalDisplayText(rawDisplay);
              const canApproveOneOff = resolved.itemId !== undefined && askTags.length > 0;
              const askCreatedAt = ctx.clock();
              outboxStore.createPendingAsk({
                askRef: commandId,
                askKind: 'say_submit',
                generation: 1,
                callKey: commandId,
                partyId,
                sessionId: p.sessionId ?? null,
                deliveryId: resolved.delivery?.deliveryId ?? null,
                itemId: resolved.itemId ?? null,
                itemIdProvenance: resolved.itemId !== undefined ? 'structural' : null,
                contentHash: sayContentHash,
                allowedTagsJson: JSON.stringify(askTags),
                frozenPayloadJson: JSON.stringify({
                  params: p,
                  intent,
                }),
                audienceSnapshotJson,
                targetChannelId: p.audience.channelId ?? null,
                previewText: display.previewText,
                fullText: display.fullText,
                truncatedForExternal: display.truncatedForExternal,
                expiresAt: askCreatedAt + askTtlMs,
                createdAt: askCreatedAt,
              });
              const createdAsk = outboxStore.getPendingAsk(commandId);
              if (createdAsk !== undefined) {
                enqueueApprovalCards(createdAsk, canApproveOneOff, askCreatedAt);
              }
            }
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
            row.status === 'pending' &&
            row.origin === 'judged' &&
            (row.kind === 'ask' || row.kind === 'report' || row.kind === 'reply')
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

        case 'outbox.openEpoch': {
          if (parsedPrincipal.kind !== 'system') {
            return {
              ok: false,
              code: 'forbidden_method',
              message: "Method 'outbox.openEpoch' is restricted to system:* principals",
            };
          }
          const parsed = OutboxOpenEpochParamsSchema.safeParse(rawParams);
          if (!parsed.success) {
            return {
              ok: false,
              code: 'bad_request',
              message: parsed.error.issues[0]?.message ?? 'Invalid params for outbox.openEpoch',
            };
          }
          if (outboxStore === null) {
            return { ok: false, code: 'internal', message: 'Outbox store is not initialized' };
          }
          reconcileStagedOutbox(ctx);
          const res = outboxStore.openEpoch(parsed.data.workerId, ctx.clock());
          return {
            ok: true,
            result: {
              epoch: res.epoch,
              recoveredPending: res.recoveredPending,
              transitionedAmbiguous: res.transitionedAmbiguous,
              seq: ctx.getSeq(),
            },
          };
        }

        case 'outbox.claim': {
          if (parsedPrincipal.kind !== 'system') {
            return {
              ok: false,
              code: 'forbidden_method',
              message: "Method 'outbox.claim' is restricted to system:* principals",
            };
          }
          const parsed = OutboxClaimParamsSchema.safeParse(rawParams);
          if (!parsed.success) {
            return {
              ok: false,
              code: 'bad_request',
              message: parsed.error.issues[0]?.message ?? 'Invalid params for outbox.claim',
            };
          }
          if (outboxStore === null) {
            return { ok: false, code: 'internal', message: 'Outbox store is not initialized' };
          }
          reconcileStagedOutbox(ctx);
          const now = ctx.clock();
          let claimRes;
          try {
            claimRes = outboxStore.claimOutboxBatch({
              epoch: parsed.data.epoch,
              now,
              ...(parsed.data.limit !== undefined ? { limit: parsed.data.limit } : {}),
              ...(parsed.data.channelPrefixes !== undefined
                ? { channelPrefixes: parsed.data.channelPrefixes }
                : {}),
              checkAudience: (row) => {
                if (row.origin !== 'judged') {
                  return { kind: 'ok' };
                }
                const snap = parseAudienceSnapshot(row.audienceSnapshotJson);
                if (snap === null || snap.channelId === null || snap.channelId.startsWith('web:')) {
                  return { kind: 'ok' };
                }
                const live = resolveLiveAudience(snap.channelId, now);
                if (live === undefined) {
                  // P1-4: Missing or expired cache triggers refresh rather than killing the row!
                  if (snap.wasAuthoritative) {
                    return { kind: 'needs_refresh', channelId: snap.channelId };
                  }
                  return { kind: 'ok' };
                }
                const tightening = checkAudienceTightening(snap, live);
                if (tightening !== null) {
                  return { kind: 'drifted', reason: tightening };
                }
                return { kind: 'ok' };
              },
            });
          } catch (err) {
            return {
              ok: false,
              code: 'bad_request',
              message: err instanceof Error ? err.message : String(err),
            };
          }
          for (const drifted of claimRes.driftedRows) {
            emitWebAuditNotice(
              `notice:drift:${drifted.row.outboxId}`,
              drifted.row.partyId,
              'Outbound message held: audience tightened',
              `Outbox ${drifted.row.outboxId} to ${drifted.row.channelId ?? 'unknown'} was held (${drifted.reason}). Re-submit after review.`,
              drifted.row.itemId,
              now,
            );
          }
          return {
            ok: true,
            result: {
              entries: claimRes.claimed.map(formatOutboxEntry),
              needsAudienceRefresh: [...claimRes.needsAudienceRefresh],
              seq: ctx.getSeq(),
            },
          };
        }

        case 'outbox.ack': {
          if (parsedPrincipal.kind !== 'system') {
            return {
              ok: false,
              code: 'forbidden_method',
              message: "Method 'outbox.ack' is restricted to system:* principals",
            };
          }
          const parsed = OutboxAckParamsSchema.safeParse(rawParams);
          if (!parsed.success) {
            return {
              ok: false,
              code: 'bad_request',
              message: parsed.error.issues[0]?.message ?? 'Invalid params for outbox.ack',
            };
          }
          if (outboxStore === null) {
            return { ok: false, code: 'internal', message: 'Outbox store is not initialized' };
          }
          const res = outboxStore.ackOutbox({
            outboxId: parsed.data.outboxId,
            epoch: parsed.data.epoch,
            externalChannelId: parsed.data.externalChannelId,
            externalMessageId: parsed.data.externalMessageId,
            ...(parsed.data.externalThreadId !== undefined
              ? { externalThreadId: parsed.data.externalThreadId }
              : {}),
            now: ctx.clock(),
          });
          if (!res.ok) {
            return {
              ok: false,
              code: res.reason === 'not_found' ? 'not_found' : 'bad_request',
              message: res.reason,
            };
          }
          return {
            ok: true,
            result: {
              ok: true as const,
              status: 'sent' as const,
              staleEpochAccepted: res.staleEpochAccepted,
              seq: ctx.getSeq(),
            },
          };
        }

        case 'outbox.fail': {
          if (parsedPrincipal.kind !== 'system') {
            return {
              ok: false,
              code: 'forbidden_method',
              message: "Method 'outbox.fail' is restricted to system:* principals",
            };
          }
          const parsed = OutboxFailParamsSchema.safeParse(rawParams);
          if (!parsed.success) {
            return {
              ok: false,
              code: 'bad_request',
              message: parsed.error.issues[0]?.message ?? 'Invalid params for outbox.fail',
            };
          }
          if (outboxStore === null) {
            return { ok: false, code: 'internal', message: 'Outbox store is not initialized' };
          }
          const res = outboxStore.failOutbox({
            outboxId: parsed.data.outboxId,
            epoch: parsed.data.epoch,
            errorKind: parsed.data.errorKind,
            errorMessage: parsed.data.errorMessage,
            ...(parsed.data.retryAfterMs !== undefined
              ? { retryAfterMs: parsed.data.retryAfterMs }
              : {}),
            now: ctx.clock(),
          });
          if (!res.ok) {
            return {
              ok: false,
              code: res.reason === 'not_found' ? 'not_found' : 'bad_request',
              message: res.reason,
            };
          }
          return {
            ok: true,
            result: {
              ok: true as const,
              status: res.status,
              nextRetryAt: res.nextRetryAt,
              seq: ctx.getSeq(),
            },
          };
        }

        case 'outbox.markShadowSuppressed': {
          if (parsedPrincipal.kind !== 'system') {
            return {
              ok: false,
              code: 'forbidden_method',
              message: "Method 'outbox.markShadowSuppressed' is restricted to system:* principals",
            };
          }
          const parsed = OutboxMarkShadowSuppressedParamsSchema.safeParse(rawParams);
          if (!parsed.success) {
            return {
              ok: false,
              code: 'bad_request',
              message:
                parsed.error.issues[0]?.message ??
                'Invalid params for outbox.markShadowSuppressed',
            };
          }
          if (outboxStore === null) {
            return { ok: false, code: 'internal', message: 'Outbox store is not initialized' };
          }
          const res = outboxStore.markShadowSuppressed({
            outboxId: parsed.data.outboxId,
            epoch: parsed.data.epoch,
            renderedPreview: parsed.data.renderedPreview,
            now: ctx.clock(),
          });
          if (!res.ok) {
            return {
              ok: false,
              code: res.reason === 'not_found' ? 'not_found' : 'bad_request',
              message: res.reason,
            };
          }
          return {
            ok: true,
            result: {
              ok: true as const,
              status: 'shadow_suppressed' as const,
              seq: ctx.getSeq(),
            },
          };
        }

        case 'outbox.resolveAmbiguous': {
          const isOwnerParty =
            parsedPrincipal.kind === 'party' &&
            (getParty(ctx.getState(), parsedPrincipal.partyId)?.roles.includes('owner') ?? false);
          if (parsedPrincipal.kind !== 'system' && !isOwnerParty) {
            return {
              ok: false,
              code: 'forbidden_method',
              message:
                "Method 'outbox.resolveAmbiguous' is restricted to system:* or owner principals",
            };
          }
          const parsed = OutboxResolveAmbiguousParamsSchema.safeParse(rawParams);
          if (!parsed.success) {
            return {
              ok: false,
              code: 'bad_request',
              message:
                parsed.error.issues[0]?.message ?? 'Invalid params for outbox.resolveAmbiguous',
            };
          }
          if (outboxStore === null) {
            return { ok: false, code: 'internal', message: 'Outbox store is not initialized' };
          }
          const res = outboxStore.resolveAmbiguous({
            outboxId: parsed.data.outboxId,
            resolution: parsed.data.resolution,
            ...(parsed.data.externalChannelId !== undefined
              ? { externalChannelId: parsed.data.externalChannelId }
              : {}),
            ...(parsed.data.externalMessageId !== undefined
              ? { externalMessageId: parsed.data.externalMessageId }
              : {}),
            ...(parsed.data.note !== undefined ? { note: parsed.data.note } : {}),
            now: ctx.clock(),
          });
          if (!res.ok) {
            return {
              ok: false,
              code: res.reason === 'not_found' ? 'not_found' : 'bad_request',
              message: res.reason,
            };
          }
          return {
            ok: true,
            result: {
              ok: true as const,
              status: res.status,
              seq: ctx.getSeq(),
            },
          };
        }

        case 'outbox.inspect': {
          if (parsedPrincipal.kind !== 'system') {
            return {
              ok: false,
              code: 'forbidden_method',
              message: "Method 'outbox.inspect' is restricted to system:* principals",
            };
          }
          const parsed = OutboxInspectParamsSchema.safeParse(rawParams);
          if (!parsed.success) {
            return {
              ok: false,
              code: 'bad_request',
              message: parsed.error.issues[0]?.message ?? 'Invalid params for outbox.inspect',
            };
          }
          if (outboxStore === null) {
            return { ok: false, code: 'internal', message: 'Outbox store is not initialized' };
          }
          reconcileStagedOutbox(ctx);
          const limit = parsed.data.limit ?? 100;
          const rows = outboxStore.listOutbox(parsed.data.statuses, limit);
          const asks = outboxStore.listPendingAsks(limit);
          const counts = outboxStore.countByStatus();
          return {
            ok: true,
            result: {
              entries: rows.map(formatOutboxEntry),
              pendingAsks: asks.map(formatPendingAskSummary),
              counts,
              seq: ctx.getSeq(),
            },
          };
        }

        case 'audience.upsert': {
          if (parsedPrincipal.kind !== 'system') {
            return {
              ok: false,
              code: 'forbidden_method',
              message: "Method 'audience.upsert' is restricted to system:* principals",
            };
          }
          const parsed = AudienceUpsertParamsSchema.safeParse(rawParams);
          if (!parsed.success) {
            return {
              ok: false,
              code: 'bad_request',
              message: parsed.error.issues[0]?.message ?? 'Invalid params for audience.upsert',
            };
          }
          const p = parsed.data;
          if (!isValidCanonicalChannelId(p.channelId)) {
            return {
              ok: false,
              code: 'bad_request',
              message: `Invalid canonical channelId '${p.channelId}'`,
            };
          }
          // Spec 006 §1.1 sanity invariants on audience.upsert
          if (!p.channelId.startsWith('web:') && p.channelKind === 'internal') {
            return {
              ok: false,
              code: 'bad_request',
              message: `Non-web channel '${p.channelId}' cannot claim channelKind 'internal'`,
            };
          }
          if (p.channelKind === 'dm' && p.memberCount > 2) {
            return {
              ok: false,
              code: 'bad_request',
              message: `DM channel '${p.channelId}' cannot declare memberCount > 2`,
            };
          }
          if (outboxStore === null) {
            return { ok: false, code: 'internal', message: 'Outbox store is not initialized' };
          }
          // Clamp observedAt to daemon clock and cap ttlMs <= 1 hour so future timestamps cannot make cache immortal
          const clampedObservedAt = Math.min(p.observedAt, ctx.clock());
          const clampedTtlMs = Math.min(p.ttlMs, 3_600_000);
          outboxStore.upsertAudienceCache({
            channelId: p.channelId,
            channelKind: p.channelKind,
            hasExternalOrg: p.hasExternalOrg,
            memberCount: p.memberCount,
            observedAt: clampedObservedAt,
            ttlMs: clampedTtlMs,
          });
          return {
            ok: true,
            result: {
              ok: true as const,
              channelId: p.channelId,
              seq: ctx.getSeq(),
            },
          };
        }

        case 'action.execute': {
          const isOwnerParty =
            parsedPrincipal.kind === 'party' &&
            (getParty(ctx.getState(), parsedPrincipal.partyId)?.roles.includes('owner') ?? false);
          if (parsedPrincipal.kind !== 'system' && !isOwnerParty) {
            return {
              ok: false,
              code: 'forbidden_method',
              message: "Method 'action.execute' is restricted to system:* or owner principals",
            };
          }
          const parsed = ActionExecuteParamsSchema.safeParse(rawParams);
          if (!parsed.success) {
            return {
              ok: false,
              code: 'bad_request',
              message: parsed.error.issues[0]?.message ?? 'Invalid params for action.execute',
            };
          }
          if (outboxStore === null) {
            return { ok: false, code: 'internal', message: 'Outbox store is not initialized' };
          }
          const p = parsed.data;
          const now = ctx.clock();
          const token = outboxStore.getActionToken(p.tokenId);
          if (token === undefined) {
            const resp: ActionExecuteResult = {
              ok: true,
              outcome: 'not_found',
              summary: 'Unknown or invalid action token',
              seq: ctx.getSeq(),
            };
            return { ok: true, result: resp };
          }

          const ask = outboxStore.getPendingAsk(token.askRef);
          if (ask === undefined) {
            const resp: ActionExecuteResult = {
              ok: true,
              outcome: 'not_found',
              summary: 'Approval request no longer exists',
              seq: ctx.getSeq(),
            };
            return { ok: true, result: resp };
          }

          // Verify channel & message binding for external callbacks (handles click-before-ack race!)
          if (p.senderSource !== 'web') {
            if (
              p.externalChannelId === undefined ||
              p.externalMessageId === undefined
            ) {
              const resp: ActionExecuteResult = {
                ok: true,
                outcome: 'channel_mismatch',
                askRef: ask.askRef,
                summary:
                  'External action callbacks must supply both externalChannelId and externalMessageId',
                seq: ctx.getSeq(),
              };
              return { ok: true, result: resp };
            }
            const canonicalCallerCh = `${p.senderSource}:${p.externalChannelId}`;
            if (token.expectedChannelId !== canonicalCallerCh) {
              const resp: ActionExecuteResult = {
                ok: true,
                outcome: 'channel_mismatch',
                askRef: ask.askRef,
                summary: 'Action callback channel does not match token expectedChannelId',
                seq: ctx.getSeq(),
              };
              return { ok: true, result: resp };
            }
            const cardOutbox = outboxStore.getOutbox(token.outboxId);
            if (cardOutbox !== undefined) {
              if (cardOutbox.status === 'sending' && cardOutbox.externalMessageId === null) {
                const resp: ActionExecuteResult = {
                  ok: true,
                  outcome: 'retry_later',
                  askRef: ask.askRef,
                  outboxId: token.outboxId,
                  summary: 'Approval card delivery is still finalizing; please retry in a moment.',
                  seq: ctx.getSeq(),
                };
                return { ok: true, result: resp };
              }
              if (
                cardOutbox.externalChannelId !== null &&
                p.externalChannelId !== cardOutbox.externalChannelId
              ) {
                const resp: ActionExecuteResult = {
                  ok: true,
                  outcome: 'channel_mismatch',
                  askRef: ask.askRef,
                  summary: 'Action callback channel does not match the issued approval card',
                  seq: ctx.getSeq(),
                };
                return { ok: true, result: resp };
              }
              if (
                cardOutbox.externalMessageId !== null &&
                p.externalMessageId !== cardOutbox.externalMessageId
              ) {
                const resp: ActionExecuteResult = {
                  ok: true,
                  outcome: 'channel_mismatch',
                  askRef: ask.askRef,
                  summary: 'Action callback message ID does not match the issued approval card',
                  seq: ctx.getSeq(),
                };
                return { ok: true, result: resp };
              }
            }
          }

          // Authoritatively resolve platform sender identity -> owner PartyId (NEVER trust self-reported partyId!)
          const prof = resolveActiveProfile(ctx);
          const ownerCheck = resolveAuthorizedOwnerParty(
            prof,
            ctx.getState(),
            p.senderSource,
            p.senderRef,
          );
          if (!ownerCheck.ok) {
            const resp: ActionExecuteResult = {
              ok: true,
              outcome: 'forbidden_actor',
              askRef: ask.askRef,
              summary: `Only the owner can act on this approval (${ownerCheck.reason})`,
              seq: ctx.getSeq(),
            };
            return { ok: true, result: resp };
          }
          const ownerPartyId = ownerCheck.partyId;

          // P1-2: Truncated external cards cannot be approved from external platforms (Web only!)
          if (
            token.actionKind === 'approve' &&
            ask.truncatedForExternal &&
            p.senderSource !== 'web'
          ) {
            const resp: ActionExecuteResult = {
              ok: true,
              outcome: 'truncated_web_only',
              askRef: ask.askRef,
              summary:
                'Content was truncated for external channels; inspect full text and approve in the Web workbench.',
              seq: ctx.getSeq(),
            };
            return { ok: true, result: resp };
          }

          if (token.expiresAt <= now || ask.expiresAt <= now) {
            outboxStore.casPendingAskStatus({
              askRef: ask.askRef,
              fromStatus: 'open',
              toStatus: 'expired',
              resolutionSummary: 'Approval request expired',
              now,
            });
            const resp: ActionExecuteResult = {
              ok: true,
              outcome: 'expired',
              askRef: ask.askRef,
              summary: 'Approval request has expired',
              cardStatusLabel: 'Expired',
              seq: ctx.getSeq(),
            };
            return { ok: true, result: resp };
          }

          if (token.actionKind === 'deny') {
            const won = outboxStore.casPendingAskStatus({
              askRef: ask.askRef,
              fromStatus: 'open',
              toStatus: 'denied',
              resolvedBy: ownerPartyId,
              resolutionSummary: `Denied by ${ownerPartyId} via ${p.senderSource}`,
              requireUnexpiredAt: now,
              now,
            });
            if (!won) {
              const resp: ActionExecuteResult = {
                ok: true,
                outcome: 'already_resolved',
                askRef: ask.askRef,
                summary: `Approval already resolved (${outboxStore.getPendingAsk(ask.askRef)?.status ?? 'unknown'})`,
                seq: ctx.getSeq(),
              };
              return { ok: true, result: resp };
            }
            emitWebAuditNotice(
              `notice:deny:${ask.askRef}`,
              ownerPartyId,
              'Approval denied',
              `Owner ${ownerPartyId} denied ${ask.askRef} via ${p.senderSource}.`,
              ask.itemId,
              now,
            );
            const resp: ActionExecuteResult = {
              ok: true,
              outcome: 'denied',
              askRef: ask.askRef,
              outboxId: token.outboxId,
              summary: `Denied by ${ownerPartyId}`,
              cardStatusLabel: `Denied by ${ownerPartyId}`,
              seq: ctx.getSeq(),
            };
            return { ok: true, result: resp };
          }

          if (token.actionKind === 'stop') {
            if (ask.itemId === null) {
              const resp: ActionExecuteResult = {
                ok: true,
                outcome: 'approved_but_blocked',
                askRef: ask.askRef,
                summary: 'No item bound to this approval request',
                seq: ctx.getSeq(),
              };
              return { ok: true, result: resp };
            }
            const won = outboxStore.casPendingAskStatus({
              askRef: ask.askRef,
              fromStatus: 'open',
              toStatus: 'denied',
              resolvedBy: ownerPartyId,
              resolutionSummary: `Item stopped by ${ownerPartyId} via ${p.senderSource}`,
              requireUnexpiredAt: now,
              now,
            });
            if (!won) {
              const resp: ActionExecuteResult = {
                ok: true,
                outcome: 'already_resolved',
                askRef: ask.askRef,
                summary: `Approval already resolved (${outboxStore.getPendingAsk(ask.askRef)?.status ?? 'unknown'})`,
                seq: ctx.getSeq(),
              };
              return { ok: true, result: resp };
            }
            await ctx.submitInternal({
              id: `stop:${ask.askRef}`,
              type: 'item.stop',
              actor: 'system',
              principal: 'system:gate',
              payload: {
                itemId: ask.itemId,
                reasonCode: 'owner_stop',
              },
            });
            emitWebAuditNotice(
              `notice:stop:${ask.askRef}`,
              ownerPartyId,
              'Item stopped by owner',
              `Owner ${ownerPartyId} stopped item ${ask.itemId} via ${p.senderSource}.`,
              ask.itemId,
              now,
            );
            const resp: ActionExecuteResult = {
              ok: true,
              outcome: 'stopped',
              askRef: ask.askRef,
              outboxId: token.outboxId,
              summary: `Stopped item ${ask.itemId}`,
              cardStatusLabel: `Stopped by ${ownerPartyId}`,
              seq: ctx.getSeq(),
            };
            return { ok: true, result: resp };
          }

          // token.actionKind === 'approve'
          if (
            ask.itemId === null ||
            (ask.itemIdProvenance !== 'structural' && ask.itemIdProvenance !== 'parsed')
          ) {
            const resp: ActionExecuteResult = {
              ok: true,
              outcome: 'approved_but_blocked',
              askRef: ask.askRef,
              summary:
                'One-off approval requires a verified structural/parsed itemId (kernel invariant)',
              seq: ctx.getSeq(),
            };
            return { ok: true, result: resp };
          }

          const allowedTags = parseRiskTagsArray(ask.allowedTagsJson);
          if (allowedTags.length === 0) {
            const resp: ActionExecuteResult = {
              ok: true,
              outcome: 'approved_but_blocked',
              askRef: ask.askRef,
              summary: 'Approval request has no bound risk tags',
              seq: ctx.getSeq(),
            };
            return { ok: true, result: resp };
          }

          if (ask.askKind === 'tool_call') {
            const won = outboxStore.casPendingAskStatus({
              askRef: ask.askRef,
              fromStatus: 'open',
              toStatus: 'approved_ticket',
              resolvedBy: ownerPartyId,
              approvedAt: now,
              resolutionSummary: `Approved once by ${ownerPartyId} via ${p.senderSource}; awaiting exact command retry`,
              requireUnexpiredAt: now,
              now,
            });
            if (!won) {
              const resp: ActionExecuteResult = {
                ok: true,
                outcome: 'already_resolved',
                askRef: ask.askRef,
                summary: `Approval already resolved (${outboxStore.getPendingAsk(ask.askRef)?.status ?? 'unknown'})`,
                seq: ctx.getSeq(),
              };
              return { ok: true, result: resp };
            }
            emitWebAuditNotice(
              `notice:appr:${ask.askRef}`,
              ownerPartyId,
              'Tool call approved (content-bound ticket)',
              `Owner ${ownerPartyId} approved ${ask.askRef} via ${p.senderSource}. Retry the exact blocked tool call to consume once.`,
              ask.itemId,
              now,
            );
            const resp: ActionExecuteResult = {
              ok: true,
              outcome: 'approved_ticket',
              askRef: ask.askRef,
              outboxId: token.outboxId,
              summary: `Approved once by ${ownerPartyId}; retry exact tool call to execute`,
              cardStatusLabel: `Approved by ${ownerPartyId} (awaiting retry)`,
              seq: ctx.getSeq(),
            };
            return { ok: true, result: resp };
          }

          // ask.askKind === 'say_submit': re-check audience tightening, then JIT atomic [grant.issue, intent.judge]
          const snap = parseAudienceSnapshot(ask.audienceSnapshotJson);
          if (snap !== null && snap.channelId !== null && !snap.channelId.startsWith('web:')) {
            const liveAud = resolveLiveAudience(snap.channelId, now);
            if (liveAud !== undefined) {
              const tightened = checkAudienceTightening(snap, liveAud);
              if (tightened !== null) {
                const won = outboxStore.casPendingAskStatus({
                  askRef: ask.askRef,
                  fromStatus: 'open',
                  toStatus: 'approved_but_blocked',
                  resolvedBy: ownerPartyId,
                  approvedAt: now,
                  resolutionSummary: `Approved by ${ownerPartyId}, but blocked: ${tightened}`,
                  requireUnexpiredAt: now,
                  now,
                });
                if (!won) {
                  const resp: ActionExecuteResult = {
                    ok: true,
                    outcome: 'already_resolved',
                    askRef: ask.askRef,
                    summary: 'Approval already resolved',
                    seq: ctx.getSeq(),
                  };
                  return { ok: true, result: resp };
                }
                const resp: ActionExecuteResult = {
                  ok: true,
                  outcome: 'approved_but_blocked',
                  askRef: ask.askRef,
                  outboxId: token.outboxId,
                  summary: `Approved by owner, but blocked because audience tightened (${tightened})`,
                  cardStatusLabel: `Blocked (${tightened})`,
                  seq: ctx.getSeq(),
                };
                return { ok: true, result: resp };
              }
            }
          }

          const wonExec = outboxStore.casPendingAskStatus({
            askRef: ask.askRef,
            fromStatus: 'open',
            toStatus: 'executing',
            resolvedBy: ownerPartyId,
            approvedAt: now,
            requireUnexpiredAt: now,
            now,
          });
          if (!wonExec) {
            const resp: ActionExecuteResult = {
              ok: true,
              outcome: 'already_resolved',
              askRef: ask.askRef,
              summary: `Approval already resolved (${outboxStore.getPendingAsk(ask.askRef)?.status ?? 'unknown'})`,
              seq: ctx.getSeq(),
            };
            return { ok: true, result: resp };
          }

          // Parse frozen say payload
          let frozenSayParams: SaySubmitParams | null = null;
          try {
            const parsedFrozen: unknown = JSON.parse(ask.frozenPayloadJson);
            if (parsedFrozen !== null && typeof parsedFrozen === 'object' && Object.hasOwn(parsedFrozen, 'params')) {
              const sp = SaySubmitParamsSchema.safeParse(Reflect.get(parsedFrozen, 'params'));
              if (sp.success) {
                frozenSayParams = sp.data;
              }
            }
          } catch {
            frozenSayParams = null;
          }

          if (frozenSayParams === null) {
            outboxStore.updatePendingAskState({
              askRef: ask.askRef,
              status: 'approved_but_blocked',
              resolutionSummary: 'Frozen say payload missing or expired',
              now: ctx.clock(),
            });
            const resp: ActionExecuteResult = {
              ok: true,
              outcome: 'approved_but_blocked',
              askRef: ask.askRef,
              summary: 'Frozen outbound payload is no longer available',
              seq: ctx.getSeq(),
            };
            return { ok: true, result: resp };
          }

          // Brand-new outbox_id & command_id (fixes Spec 006 P0 deletion & UNIQUE collision!)
          const newOutboxId = `ob_appr_${ask.askRef}`;
          const newJudgeCmdId = `cmd_appr_${ask.askRef}`;
          const jitGrantId = `g_jit_${ask.askRef}`;

          const sayIntent: Intent = {
            intentId: newOutboxId,
            actor: ask.partyId,
            itemId: ask.itemId,
            itemIdProvenance: ask.itemIdProvenance,
            ...(ask.deliveryId !== null ? { deliveryId: ask.deliveryId } : {}),
            sessionRole: 'main',
            kind: 'say',
            resolution: 'parsed',
            tags: allowedTags.map((tag) => ({ tag, provenance: 'structural' as const })),
            enforcement: 'pre_hook',
          };

          const approvedPayloadJson = JSON.stringify({
            kind: frozenSayParams.kind,
            summary: frozenSayParams.summary,
            body: frozenSayParams.body,
            audience: frozenSayParams.audience,
            options: frozenSayParams.options,
            risk: frozenSayParams.risk,
            rollback: frozenSayParams.rollback,
            floor: frozenSayParams.floor,
          });

          // Stage NEW judged outbox row BEFORE atomic ledger commit!
          outboxStore.stageOutbox({
            outboxId: newOutboxId,
            origin: 'judged',
            intentId: newOutboxId,
            commandId: newJudgeCmdId,
            partyId: ask.partyId,
            ...(ask.deliveryId !== null ? { deliveryId: ask.deliveryId } : {}),
            itemId: ask.itemId,
            kind: frozenSayParams.kind,
            channelId: frozenSayParams.audience.channelId ?? null,
            payloadJson: approvedPayloadJson,
            idempotencyKey: newOutboxId,
            idempotencyWindowMs: getDefaultIdempotencyWindowMs(
              frozenSayParams.audience.channelId ?? null,
            ),
            audienceSnapshotJson: ask.audienceSnapshotJson,
            createdAt: now,
          });

          let batchRes;
          try {
            batchRes = await ctx.submitBatchInternal(
              [
                {
                  id: `cmd_grant_${ask.askRef}`,
                  type: 'grant.issue',
                  actor: 'system',
                  principal: 'system:gate',
                  payload: {
                    grantId: jitGrantId,
                    kind: 'one_off',
                    effect: 'allow',
                    scope: {
                      tags: [...allowedTags],
                      actor: [ask.partyId],
                      itemId: ask.itemId,
                    },
                    usesLeft: 1,
                    grantedBy: ownerPartyId,
                    origin: 'click',
                  },
                },
                {
                  id: newJudgeCmdId,
                  type: 'intent.judge',
                  actor: 'system',
                  principal: 'system:gate',
                  payload: {
                    intent: sayIntent,
                  },
                },
              ],
              {
                verifyBatch: (_draftState, draftEventsPerCmd) => {
                  const judgeEvs = draftEventsPerCmd[1] ?? [];
                  const summary = extractJudgedSummary(judgeEvs);
                  if (summary.decision !== 'allow' && summary.decision !== 'allow_report') {
                    return {
                      ok: false,
                      reason: summary.denyReason ?? `judge_returned_${summary.decision ?? 'none'}`,
                    };
                  }
                  if (!summary.consumedGrants.includes(jitGrantId)) {
                    return {
                      ok: false,
                      reason: 'jit_grant_not_consumed',
                    };
                  }
                  return { ok: true };
                },
              },
            );
          } catch (err) {
            outboxStore.deleteOutbox(newOutboxId);
            outboxStore.updatePendingAskState({
              askRef: ask.askRef,
              status: 'open',
              resolutionSummary: `Transient batch error; reverted to open: ${err instanceof Error ? err.message : String(err)}`,
              now: ctx.clock(),
            });
            throw err;
          }

          if (!batchRes.ok) {
            // ZERO grant written to ledger.db! Clean up only our newly staged row.
            outboxStore.deleteOutbox(newOutboxId);
            outboxStore.updatePendingAskState({
              askRef: ask.askRef,
              status: 'approved_but_blocked',
              resolutionSummary: `Approved by ${ownerPartyId}, but blocked: ${batchRes.reason}`,
              now: ctx.clock(),
            });
            const resp: ActionExecuteResult = {
              ok: true,
              outcome: 'approved_but_blocked',
              askRef: ask.askRef,
              outboxId: token.outboxId,
              summary: `Approved by ${ownerPartyId}, but blocked (${batchRes.reason})`,
              cardStatusLabel: `Blocked (${batchRes.reason})`,
              seq: ctx.getSeq(),
            };
            return { ok: true, result: resp };
          }

          outboxStore.promoteOutbox(newOutboxId, ctx.clock());
          outboxStore.updatePendingAskState({
            askRef: ask.askRef,
            status: 'approved_completed',
            resolutionSummary: `Approved by ${ownerPartyId} via ${p.senderSource}; queued as ${newOutboxId}`,
            newOutboxId,
            now: ctx.clock(),
          });
          emitWebAuditNotice(
            `notice:appr:${ask.askRef}`,
            ownerPartyId,
            'Outbound message approved & queued',
            `Owner ${ownerPartyId} approved ${ask.askRef} via ${p.senderSource}; queued as ${newOutboxId}.`,
            ask.itemId,
            ctx.clock(),
          );
          const resp: ActionExecuteResult = {
            ok: true,
            outcome: 'approved',
            askRef: ask.askRef,
            outboxId: token.outboxId,
            newOutboxId,
            summary: `Approved by ${ownerPartyId} and queued for delivery`,
            cardStatusLabel: `Approved by ${ownerPartyId}`,
            seq: ctx.getSeq(),
          };
          return { ok: true, result: resp };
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
