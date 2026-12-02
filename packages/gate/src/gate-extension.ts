import { existsSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  ActionExecuteParamsSchema,
  AudienceInvalidateParamsSchema,
  AudienceUpsertParamsSchema,
  CliControlKindSchema,
  ControlSubmitParamsSchema,
  GateAckRulesParamsSchema,
  GateObligationUpdateParamsSchema,
  GateReceiptParamsSchema,
  GateStopParamsSchema,
  GateToolCallParamsSchema,
  NoticeSubmitParamsSchema,
  OutboxAckParamsSchema,
  OutboxClaimParamsSchema,
  OutboxFailParamsSchema,
  OutboxInspectParamsSchema,
  OutboxListParamsSchema,
  OutboxMarkShadowSuppressedParamsSchema,
  OutboxOpenEpochParamsSchema,
  OutboxResolveAmbiguousParamsSchema,
  QueryContextParamsSchema,
  QueryDutyParamsSchema,
  QuerySignalBodyParamsSchema,
  SaySubmitParamsSchema,
  SessionControlKindSchema,
  WebIssueBootstrapLinkParamsSchema,
  WebRedeemBootstrapCodeParamsSchema,
  WebRegisterEndpointParamsSchema,
  parsePrincipal,
  type ActionExecuteResult,
  type DutyLoopSummary,
  type OutboxActionButton,
  type OutboxClaimedEntry,
  type OutboxEntryProtocol,
  type PendingAskSummary,
  type SaySubmitParams,
  type SaySubmitResult,
} from '@sheepdog/client/protocol';
import {
  isHostSystemPrincipal,
  isLambPartyId,
  type DaemonExtensionContext,
  type DaemonExtensionRpcResponse,
  type DaemonRpcExtension,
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
  EMPTY_BODY_SHA256,
  EventSchema,
  decide,
  getDelivery,
  getGrant,
  getItem,
  getObligation,
  getParty,
  getSignal,
  isSignalBodyAvailable,
  listDeliveries,
  listItems,
  listObligations,
  listSessions,
  listSignals,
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
import { STARTER_PROFILE, canonicalJson, sha256Hex, type CompiledProfile } from '@sheepdog/profile';
import { loadProfileSnapshotByDigest } from '@sheepdog/profile/loader';
import {
  DEFAULT_MASS_REACH_THRESHOLD,
  EXTERNAL_CARD_SAFE_CHARS,
  checkAudienceTightening,
  collectIntentRiskTags,
  extractJudgedSummary,
  getDefaultIdempotencyWindowMs,
  getGateMessages,
  isValidCanonicalChannelId,
  prepareApprovalDisplayText,
  resolveAuthorizedOwnerParty,
  type AudienceSnapshot,
  type GateLocale,
  type GateLocalizedMessages,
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
  readonly loopsDir?: string;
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
  /** Configured alert channels allowed as targets for `notice.submit` (never allowed for `identity: 'user'`). */
  readonly alertChannelIds?: readonly string[];
  /** Configured auto-reply templates keyed by `ruleId` for `notice.submit(mode: 'auto_reply')`. */
  readonly autoReplyTemplates?: Readonly<Record<string, string>>;
  /** Profile-level mass-reach threshold (caller cannot raise above this value). */
  readonly massReachThreshold?: number;
  /** Defense-in-depth loopback ports blocked for managed-agent http tool calls. */
  readonly protectedLoopbackPorts?: readonly number[];
  /** TTL for pending ask approval tokens (default 15 minutes). */
  readonly askTtlMs?: number;
  /** Retention period for terminal outbox & pending_asks payloads (default 7 days). */
  readonly outboxRetentionMs?: number;
  /** Bounded wait for on-demand audience refresh during cold say.submit (default 2500ms when worker active). */
  readonly audienceRefreshWaitMs?: number;
  /** Display locale for owner-facing approval cards, buttons, and status summaries (default `'en'`). */
  readonly locale?: GateLocale;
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
  loopsDir: string | undefined,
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
  add(join(dataDir, 'tokens'));
  add(join(dataDir, 'antigravity_env.json'));
  for (const pkgRoot of discoverSheepdogRuntimeRoots(RUNTIME_GATE_DIR)) {
    add(pkgRoot);
  }
  if (profileStateDir !== undefined) {
    add(profileStateDir);
  }
  if (loopsDir !== undefined && loopsDir.trim().length > 0) {
    add(loopsDir);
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
    // Wildcard pattern matched by paths.ts for any sheepdog LaunchAgent plist (Spec 007 §0.1)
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
  'gate.ackRules',
  'gate.obligationUpdate',
  'say.submit',
  'query.context',
  'query.signalBody',
  'query.duty',
  'notice.submit',
  'control.submit',
  'outbox.list',
  'outbox.openEpoch',
  'outbox.claim',
  'outbox.ack',
  'outbox.fail',
  'outbox.markShadowSuppressed',
  'outbox.resolveAmbiguous',
  'outbox.inspect',
  'audience.upsert',
  'audience.invalidate',
  'action.execute',
  'web.registerEndpoint',
  'web.issueBootstrapLink',
  'web.redeemBootstrapCode',
];

const DEFAULT_ASK_TTL_MS = 15 * 60_000;
const DEFAULT_OUTBOX_RETENTION_MS = 7 * 24 * 60 * 60_000;
const DEFAULT_AUDIENCE_REFRESH_WAIT_MS = 2_500;
const PENDING_AUDIENCE_REFRESH_TTL_MS = 15_000;
const MAX_CARD_SPEC_BYTES = 65_536;

/**
 * Zero-dependency security validation and full text extraction for `json-render` cardSpec inside `sd2d`:
 * - Enforces <= 64 KiB, valid `{ root, elements }` shape, <= 1 Table, <= 2 Charts+Images.
 * - Forbids interactive `Button` elements (prevents forging Sheepdog `sd2_act:` callbacks).
 * - Enforces `https://` ONLY on `Image` and `LinkButton` URLs.
 * - Extracts all visible text strings (headers, rows, fields, chart titles, state) so OutboundGates
 *   and the >500-char approval guard inspect EVERY word of the card (zero gate bypass!).
 */
function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

const FORBIDDEN_CARD_SPEC_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function validateAndExtractCardSpecText(
  cardSpec: Record<string, unknown>,
): { readonly ok: true; readonly extractedText: string } | { readonly ok: false; readonly reason: string } {
  // Check depth & prototype-pollution keys BEFORE JSON.stringify to prevent stack overflow / nested key smuggling.
  let preCheckError: string | undefined;
  const checkDepthAndKeys = (val: unknown, depth: number): void => {
    if (preCheckError !== undefined) return;
    if (depth > 16) {
      preCheckError = 'cardSpec exceeds maximum nesting depth (16)';
      return;
    }
    if (Array.isArray(val)) {
      for (const item of val) checkDepthAndKeys(item, depth + 1);
      return;
    }
    if (isPlainRecord(val)) {
      for (const [k, v] of Object.entries(val)) {
        if (FORBIDDEN_CARD_SPEC_KEYS.has(k)) {
          preCheckError = `cardSpec contains forbidden object key "${k}"`;
          return;
        }
        checkDepthAndKeys(v, depth + 1);
      }
    }
  };
  checkDepthAndKeys(cardSpec, 0);
  if (preCheckError !== undefined) {
    return { ok: false, reason: preCheckError };
  }

  const serialized = JSON.stringify(cardSpec);
  if (Buffer.byteLength(serialized, 'utf8') > MAX_CARD_SPEC_BYTES) {
    return {
      ok: false,
      reason: `cardSpec exceeds maximum size of ${String(MAX_CARD_SPEC_BYTES)} bytes`,
    };
  }
  const rootVal = cardSpec.root;
  const elementsVal = cardSpec.elements;
  if (typeof rootVal !== 'string' || rootVal.trim().length === 0) {
    return { ok: false, reason: 'cardSpec.root must be a non-empty string' };
  }
  if (!isPlainRecord(elementsVal)) {
    return { ok: false, reason: 'cardSpec.elements must be a JSON object' };
  }

  let tableCount = 0;
  let visualCount = 0;
  for (const [elKey, elVal] of Object.entries(elementsVal)) {
    if (!isPlainRecord(elVal)) {
      return { ok: false, reason: `cardSpec.elements["${elKey}"] must be an object` };
    }
    const elType: unknown = Reflect.get(elVal, 'type');
    const rawProps: unknown = Reflect.get(elVal, 'props');
    const elProps = isPlainRecord(rawProps) ? rawProps : {};
    if (elType === 'Button') {
      return {
        ok: false,
        reason: `cardSpec.elements["${elKey}"]: interactive Button is forbidden inside cardSpec`,
      };
    }
    if (elType === 'Card' && elProps.imageUrl !== undefined && elProps.imageUrl !== null && elProps.imageUrl !== '') {
      visualCount += 1;
      const imgUrl = elProps.imageUrl;
      if (typeof imgUrl !== 'string') {
        return {
          ok: false,
          reason: `cardSpec.elements["${elKey}"]: Card.props.imageUrl must be an https:// URL`,
        };
      }
      try {
        if (new URL(imgUrl.trim()).protocol !== 'https:') {
          return {
            ok: false,
            reason: `cardSpec.elements["${elKey}"]: Card.props.imageUrl must use https://`,
          };
        }
      } catch {
        return {
          ok: false,
          reason: `cardSpec.elements["${elKey}"]: invalid URL in Card.props.imageUrl`,
        };
      }
    }
    if (elType === 'LinkButton' || elType === 'Image') {
      const urlVal = elProps.url;
      if (typeof urlVal !== 'string') {
        return {
          ok: false,
          reason: `cardSpec.elements["${elKey}"]: ${String(elType)}.props.url must be an https:// URL`,
        };
      }
      try {
        if (new URL(urlVal.trim()).protocol !== 'https:') {
          return {
            ok: false,
            reason: `cardSpec.elements["${elKey}"]: ${String(elType)}.props.url must use https://`,
          };
        }
      } catch {
        return {
          ok: false,
          reason: `cardSpec.elements["${elKey}"]: invalid URL in ${String(elType)}.props.url`,
        };
      }
    }
    if (elType === 'Table') tableCount += 1;
    if (elType === 'Chart' || elType === 'Image') visualCount += 1;
  }

  if (tableCount > 1) {
    return { ok: false, reason: `cardSpec exceeds Slack max 1 table limit (got ${String(tableCount)})` };
  }
  if (visualCount > 2) {
    return {
      ok: false,
      reason: `cardSpec exceeds Slack max 2 charts/images limit (got ${String(visualCount)})`,
    };
  }

  // Extract EVERY string inside element props/visible/repeat and state (skipping ONLY element-level
  // structural `type` and `children` keys so `state: { type: "<secret>" }` is NEVER missed).
  const strings: string[] = [];
  let limitError: string | undefined;
  const collectAllStrings = (val: unknown, depth: number): void => {
    if (limitError !== undefined) return;
    if (depth > 16) {
      limitError = 'cardSpec exceeds maximum nesting depth (16)';
      return;
    }
    if (typeof val === 'string') {
      const trimmed = val.trim();
      if (trimmed.length > 0) {
        if (strings.length >= 2000) {
          limitError = 'cardSpec exceeds maximum inspectable string count (2000)';
          return;
        }
        strings.push(trimmed);
      }
      return;
    }
    if (Array.isArray(val)) {
      for (const item of val) collectAllStrings(item, depth + 1);
      return;
    }
    if (isPlainRecord(val)) {
      for (const v of Object.values(val)) {
        collectAllStrings(v, depth + 1);
      }
    }
  };
  for (const elVal of Object.values(elementsVal)) {
    if (!isPlainRecord(elVal)) continue;
    for (const [k, v] of Object.entries(elVal)) {
      if (k === 'type' || k === 'children') continue;
      collectAllStrings(v, 1);
    }
  }
  if (cardSpec.state !== undefined) {
    collectAllStrings(cardSpec.state, 1);
  }
  if (limitError !== undefined) {
    return { ok: false, reason: limitError };
  }
  return { ok: true, extractedText: strings.join('\n') };
}

function formatCardSpecReadablePreview(cardSpec: Record<string, unknown>): string {
  const elementsVal = cardSpec.elements;
  if (!isPlainRecord(elementsVal)) return '';
  const lines: string[] = [];
  for (const elVal of Object.values(elementsVal)) {
    if (!isPlainRecord(elVal)) continue;
    const elType = Reflect.get(elVal, 'type');
    const rawProps = Reflect.get(elVal, 'props');
    const props = isPlainRecord(rawProps) ? rawProps : {};
    if (elType === 'Card') {
      const title = Reflect.get(props, 'title');
      if (typeof title === 'string' && title.trim().length > 0) {
        lines.push(`Card: ${title.trim()}`);
      }
    } else if (elType === 'Text') {
      const content = Reflect.get(props, 'content');
      if (typeof content === 'string' && content.trim().length > 0) {
        lines.push(content.trim());
      }
    } else if (elType === 'Table') {
      const headers = Reflect.get(props, 'headers');
      const rows = Reflect.get(props, 'rows');
      if (Array.isArray(headers) && headers.length > 0) {
        const hdrText = headers
          .map((h) => (typeof h === 'string' ? h.trim() : String(h)))
          .filter((h) => h.length > 0)
          .join(' | ');
        if (hdrText.length > 0) {
          lines.push(hdrText);
        }
      }
      if (Array.isArray(rows)) {
        for (const row of rows.slice(0, 8)) {
          if (!Array.isArray(row)) continue;
          const cells = row
            .map((c) => (typeof c === 'string' ? c.trim() : String(c)))
            .filter((c) => c.length > 0);
          if (cells.length > 0) {
            lines.push(`• ${cells.join(': ')}`);
          }
        }
        if (rows.length > 8) {
          lines.push(`• ... (+${String(rows.length - 8)} more rows)`);
        }
      }
    } else if (elType === 'Chart' || elType === 'Image') {
      const title = Reflect.get(props, 'title') ?? Reflect.get(props, 'alt');
      if (typeof title === 'string' && title.trim().length > 0) {
        lines.push(`${String(elType)}: ${title.trim()}`);
      }
    }
  }
  return lines.join('\n');
}

function extractItemSourcePlatformPrefix(state: State, itemId: string | undefined): string | null {
  if (itemId === undefined) return null;
  const item = getItem(state, itemId);
  if (item !== undefined) {
    for (let i = item.signals.length - 1; i >= 0; i -= 1) {
      const sigId = item.signals[i];
      if (sigId === undefined) continue;
      const sig = getSignal(state, sigId);
      if (sig === undefined) continue;
      if (sig.source === 'lark' || sig.source === 'slack' || sig.source === 'telegram') {
        return `${sig.source}:`;
      }
      const chId = sig.channel?.id;
      if (chId !== undefined) {
        if (chId.startsWith('lark:')) return 'lark:';
        if (chId.startsWith('slack:')) return 'slack:';
        if (chId.startsWith('telegram:')) return 'telegram:';
      }
    }
  }
  return null;
}

function extractApprovalCardPresentation(
  ask: PendingAskRow,
  msgs: GateLocalizedMessages,
): {
  readonly title: string;
  readonly summary?: string;
  readonly audienceLabel?: string;
} {
  let frozen: Record<string, unknown> | null = null;
  try {
    const parsed: unknown = JSON.parse(ask.frozenPayloadJson);
    if (isPlainRecord(parsed)) frozen = parsed;
  } catch {
    frozen = null;
  }

  let audienceLabel: string | undefined;
  if (ask.audienceSnapshotJson !== null) {
    try {
      const snap: unknown = JSON.parse(ask.audienceSnapshotJson);
      if (isPlainRecord(snap)) {
        const auth =
          Reflect.get(snap, 'wasAuthoritative') === true ||
          Reflect.get(snap, 'authoritative') === true;
        const kind = Reflect.get(snap, 'channelKind');
        const ext = Reflect.get(snap, 'hasExternalOrg') === true;
        const members = Reflect.get(snap, 'memberCount');
        if (!auth) {
          audienceLabel = msgs.unverifiedAudience;
        } else {
          const parts: string[] = [];
          if (kind === 'dm') parts.push(msgs.channelDm);
          else if (kind === 'group') parts.push(msgs.channelGroup);
          else if (kind === 'topic_group') parts.push(msgs.channelTopicGroup);
          else if (kind === 'internal') parts.push(msgs.channelInternal);
          else if (typeof kind === 'string' && kind.length > 0) parts.push(kind);
          if (typeof members === 'number') parts.push(msgs.memberCount(members));
          if (ext) parts.push(msgs.externalOrg);
          audienceLabel = parts.join(' · ');
        }
      }
    } catch {
      audienceLabel = undefined;
    }
  }

  if (ask.askKind === 'say_submit') {
    const params = frozen !== null && isPlainRecord(frozen.params) ? frozen.params : null;
    const rawKind = params !== null ? Reflect.get(params, 'kind') : undefined;
    const kindStr = typeof rawKind === 'string' && rawKind.length > 0 ? rawKind : 'message';
    const kindLabel =
      kindStr === 'reply'
        ? msgs.approvalTitleReply
        : kindStr === 'ask'
          ? msgs.approvalTitleAsk
          : kindStr === 'report'
            ? msgs.approvalTitleReport
            : msgs.approvalTitleOutbound(kindStr);
    const rawSummary = params !== null ? Reflect.get(params, 'summary') : undefined;
    const summary =
      typeof rawSummary === 'string' && rawSummary.trim().length > 0
        ? rawSummary.trim()
        : undefined;
    return {
      title: kindLabel,
      ...(summary !== undefined ? { summary } : {}),
      ...(audienceLabel !== undefined ? { audienceLabel } : {}),
    };
  }

  const toolCall = frozen !== null && isPlainRecord(frozen.toolCall) ? frozen.toolCall : null;
  const rawTool = toolCall !== null ? Reflect.get(toolCall, 'tool') : undefined;
  const toolStr = typeof rawTool === 'string' && rawTool.length > 0 ? rawTool : 'action';
  const rawCwd = frozen !== null ? Reflect.get(frozen, 'cwd') : undefined;
  const summary =
    toolStr === 'shell' && typeof rawCwd === 'string' && rawCwd.length > 0
      ? `shell in ${rawCwd}`
      : undefined;
  return {
    title: msgs.approvalTitleTool(toolStr),
    ...(summary !== undefined ? { summary } : {}),
  };
}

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
  const msgs = getGateMessages(options.locale);
  const configuredApprovalChannelIds: readonly string[] = Array.from(
    new Set(
      ['web:control', ...(options.approvalChannelIds ?? [])].filter((ch) => {
        if (ch === 'web:control') return true;
        if (!isValidCanonicalChannelId(ch)) return false;
        if (ch.startsWith('telegram:-')) return false;
        return true;
      }),
    ),
  );
  const configuredAlertChannelIds: ReadonlySet<string> = new Set(
    (options.alertChannelIds ?? []).filter((ch) => isValidCanonicalChannelId(ch)),
  );
  const autoReplyTemplates: Readonly<Record<string, string>> = options.autoReplyTemplates ?? {};

  let sessionIndex: SessionIndex = createEmptySessionIndex();
  let outboxStore: OutboxStore | null = null;
  let activeProfile: CompiledProfile | null = options.profile ?? null;
  let protectedRoots: readonly string[] = [];
  let debounceTimer: NodeJS.Timeout | undefined;
  let lastCtx: DaemonExtensionContext | null = null;

  const callCache = new Map<string, ToolCallCacheEntry>();
  const fpCounters = new Map<string, number>();
  const stopBlockCounts = new Map<string, number>();
  const allowedLedgerIntentIds = new Set<string>();
  const latestHumanTextByChannel = new Map<
    string,
    { readonly seq: number; readonly signalId: string; readonly isOwner: boolean; readonly sentAt: number }
  >();
  const pendingAudienceRefresh = new Map<
    string,
    { requestedAt: number; readonly waiters: Set<() => void> }
  >();

  const pruneExpiredAudienceRefreshes = (now: number): void => {
    for (const [chId, entry] of pendingAudienceRefresh.entries()) {
      if (now - entry.requestedAt > PENDING_AUDIENCE_REFRESH_TTL_MS && entry.waiters.size === 0) {
        pendingAudienceRefresh.delete(chId);
      }
    }
  };

  const notifyAudienceRefreshReady = (channelId: string): void => {
    const entry = pendingAudienceRefresh.get(channelId);
    if (entry === undefined) return;
    pendingAudienceRefresh.delete(channelId);
    for (const wake of Array.from(entry.waiters)) {
      wake();
    }
  };

  const waitForAudienceRefresh = (channelId: string, now: number, waitMs: number): Promise<void> => {
    let entry = pendingAudienceRefresh.get(channelId);
    if (entry === undefined) {
      entry = { requestedAt: now, waiters: new Set() };
      pendingAudienceRefresh.set(channelId, entry);
    } else {
      entry.requestedAt = now;
    }
    if (waitMs <= 0) {
      return Promise.resolve();
    }
    const targetEntry = entry;
    return new Promise<void>((resolveWait) => {
      let settled = false;
      const done = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        targetEntry.waiters.delete(done);
        resolveWait();
      };
      const timer = setTimeout(done, waitMs);
      timer.unref();
      targetEntry.waiters.add(done);
    });
  };

  const isStructurallyGuaranteedDmChannel = (channelId: string): boolean => {
    if (/^slack:D[A-Z0-9]+$/i.test(channelId)) return true;
    if (/^telegram:\d+$/.test(channelId)) return true;
    return false;
  };

  const resolveEffectiveApprovalChannels = (now: number): readonly string[] => {
    const out = new Set<string>(['web:control']);
    for (const pinnedOwnerDm of outboxStore?.listOwnerBotDmChannelIds() ?? []) {
      out.add(pinnedOwnerDm);
    }
    const verifiedOwnerOnly = outboxStore?.listVerifiedOwnerOnlyChannels(now) ?? [];
    for (const row of verifiedOwnerOnly) {
      if (row.ownerOnly || row.isOwnerBotDm) {
        out.add(row.channelId);
      }
    }
    for (const ch of configuredApprovalChannelIds) {
      if (ch === 'web:control' || out.has(ch)) {
        out.add(ch);
        continue;
      }
      const cached = outboxStore?.getAudienceCache(ch);
      if (cached !== undefined) {
        // Already added above if `isOwnerBotDm` or non-expired `ownerOnly`.
        // Any cached non-DM or ambiguous-prefix channel (e.g. Lark `oc_*`) without fresh `ownerOnly` / `isOwnerBotDm` MUST fail closed (I-008-1)!
        if (cached.channelKind !== 'dm' || !isStructurallyGuaranteedDmChannel(ch)) {
          continue;
        }
        if (cached.hasExternalOrg || cached.memberCount > 2) {
          continue;
        }
        out.add(ch);
        continue;
      }
      // Uncached configured channel: ONLY allow structurally unambiguous 1:1 DM IDs;
      // ambiguous prefixes (e.g. Lark `oc_*`) and non-DM channels MUST pass authoritative audience_cache verification (I-008-1)!
      if (isStructurallyGuaranteedDmChannel(ch)) {
        out.add(ch);
      }
    }
    return Array.from(out);
  };

  const isAllowedNoticeTargetChannel = (channelId: string, now: number): boolean => {
    if (channelId === 'web:control') return true;
    if (configuredAlertChannelIds.has(channelId)) return true;
    return resolveEffectiveApprovalChannels(now).includes(channelId);
  };

  const isForbiddenUserIdentityChannel = (channelId: string, now: number): boolean => {
    if (channelId === 'web:control') return true;
    if (configuredAlertChannelIds.has(channelId)) return true;
    const pinnedOwnerDms = outboxStore?.listOwnerBotDmChannelIds() ?? [];
    if (pinnedOwnerDms.includes(channelId)) return true;
    const cached = outboxStore?.getAudienceCache(channelId);
    if (cached !== undefined && (cached.isOwnerBotDm || cached.ownerOnly)) return true;
    if (resolveEffectiveApprovalChannels(now).includes(channelId)) return true;
    return false;
  };

  const rebuildLatestHumanTextIndex = (state: State, currentSeq: number): void => {
    latestHumanTextByChannel.clear();
    const prof = activeProfile;
    for (const sig of listSignals(state)) {
      if (sig.redacted) continue;
      if (sig.sender === undefined || sig.channel === undefined || sig.source === undefined) continue;
      if (sig.sender.kind !== 'human') continue;
      if (sig.contentType !== 'text' && sig.contentType !== 'rich') continue;
      const existing = latestHumanTextByChannel.get(sig.channel.id);
      if (existing === undefined || sig.sentAt >= existing.sentAt) {
        const isOwner = resolveAuthorizedOwnerParty(prof, state, sig.source, sig.sender.ref).ok;
        latestHumanTextByChannel.set(sig.channel.id, {
          seq: currentSeq,
          signalId: sig.id,
          isOwner,
          sentAt: sig.sentAt,
        });
      }
    }
  };

  const emitClickSignal = async (
    ctx: DaemonExtensionContext,
    input: {
      readonly tokenId: string;
      readonly senderSource: string;
      readonly senderRef: string;
      readonly channelId: string;
      readonly bodyObj: Readonly<Record<string, unknown>>;
    },
  ): Promise<string> => {
    const signalId = `click:${input.tokenId}`;
    const cmdId = `sig_click:${input.tokenId}`;
    const body = JSON.stringify(input.bodyObj);
    const cachedAud = outboxStore?.getAudienceCache(input.channelId);
    const pinnedOwnerDms = outboxStore?.listOwnerBotDmChannelIds() ?? [];
    const isPinnedOwnerDm = pinnedOwnerDms.includes(input.channelId);
    const channelKind: SignalChannelKind =
      cachedAud?.channelKind ??
      (input.channelId.startsWith('web:')
        ? 'internal'
        : isPinnedOwnerDm || isStructurallyGuaranteedDmChannel(input.channelId)
          ? 'dm'
          : 'group');
    const dmPeer: 'self_bot' | 'other' | undefined =
      channelKind === 'dm' ? (isPinnedOwnerDm ? 'self_bot' : 'other') : undefined;
    await ctx.ingestSignalInternal({
      id: cmdId,
      principal: 'system:gate',
      skeleton: {
        signalId,
        source: input.senderSource,
        sourceId: input.tokenId,
        channel: {
          id: input.channelId,
          kind: channelKind,
          ...(dmPeer !== undefined ? { dmPeer } : {}),
        },
        sender: { ref: input.senderRef, kind: 'human' },
        sentAt: ctx.clock(),
        refs: { mentions: [] },
        contentType: 'click',
        bodyHash: EMPTY_BODY_SHA256,
        bodyBytes: 0,
      },
      body,
    });
    return signalId;
  };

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
    if (cached.ttlMs <= 0 || now - cached.observedAt > cached.ttlMs) {
      return undefined;
    }
    return {
      channelKind: cached.channelKind,
      hasExternalOrg: cached.hasExternalOrg,
      memberCount: cached.memberCount,
    };
  };

  const formatOutboxEntry = (row: OutboxRow, redactTokens = false): OutboxClaimedEntry => {
    const tokens = outboxStore?.listActionTokensForOutbox(row.outboxId, true) ?? [];
    const actionButtons: OutboxActionButton[] = tokens.map((t) => ({
      ...(redactTokens ? {} : { tokenId: t.tokenId }),
      actionKind: t.actionKind,
      label: t.label,
      ...(t.optionId !== null ? { optionId: t.optionId } : {}),
      targetKind: t.targetKind,
      targetRef: t.targetRef,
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
      ...(row.upsertKey !== null ? { upsertKey: row.upsertKey } : {}),
      ...(row.pinInChannel ? { pinInChannel: true } : {}),
      ...(row.reactionOpJson !== null ? { reactionOpJson: row.reactionOpJson } : {}),
      identityMode: row.identityMode,
      ...(row.replyBroadcast ? { replyBroadcast: true } : {}),
      ...(row.threadKey !== null ? { threadKey: row.threadKey } : {}),
      ...(row.autoReplyRuleId !== null ? { autoReplyRuleId: row.autoReplyRuleId } : {}),
      ...(row.startCard ? { startCard: true } : {}),
      ...(actionButtons.length > 0 ? { actionButtons } : {}),
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      sentAt: row.sentAt,
    };
  };

  const formatPendingAskSummary = (ask: PendingAskRow, redactTokens = false): PendingAskSummary => {
    const tokens = outboxStore?.listActionTokensForAsk(ask.askRef) ?? [];
    // Deduplicate buttons preferring web:control tokens for Web workbench display
    const byKind = new Map<string, OutboxActionButton>();
    for (const tok of tokens) {
      if (tok.consumedAt !== null) continue;
      if (!byKind.has(tok.actionKind) || tok.expectedChannelId === 'web:control') {
        byKind.set(tok.actionKind, {
          ...(redactTokens ? {} : { tokenId: tok.tokenId }),
          actionKind: tok.actionKind,
          label: tok.label,
          ...(tok.optionId !== null ? { optionId: tok.optionId } : {}),
          targetKind: tok.targetKind,
          targetRef: tok.targetRef,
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
    const presentation = extractApprovalCardPresentation(ask, msgs);
    for (const targetCh of resolveEffectiveApprovalChannels(now)) {
      const isWeb = targetCh === 'web:control';
      const cardOutboxId = `card:${ask.askRef}:${targetCh}`;
      if (outboxStore.getOutbox(cardOutboxId) !== undefined) {
        continue;
      }
      const allowApproveOnChannel =
        canApproveOneOff && (isWeb || !ask.truncatedForExternal);
      const displayText = isWeb ? ask.fullText : ask.previewText;
      const reasonNote = !canApproveOneOff
        ? msgs.noticeMissingItemBinding
        : !isWeb && ask.truncatedForExternal
          ? msgs.noticeContentTruncated(EXTERNAL_CARD_SAFE_CHARS)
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
          title: presentation.title,
          ...(presentation.summary !== undefined ? { summary: presentation.summary } : {}),
          ...(presentation.audienceLabel !== undefined
            ? { audienceLabel: presentation.audienceLabel }
            : {}),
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
          label: msgs.btnApproveOnce,
          expectedChannelId: targetCh,
          expiresAt: ask.expiresAt,
          createdAt: now,
        });
      }
      outboxStore.createActionToken({
        askRef: ask.askRef,
        outboxId: cardOutboxId,
        actionKind: 'deny',
        label: msgs.btnDeny,
        expectedChannelId: targetCh,
        expiresAt: ask.expiresAt,
        createdAt: now,
      });
      if (ask.itemId !== null) {
        outboxStore.createActionToken({
          askRef: ask.askRef,
          outboxId: cardOutboxId,
          actionKind: 'stop',
          label: msgs.btnStopItem,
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
        options.loopsDir,
        options.extraProtectedRoots ?? [],
      );
      outboxStore = openOutboxStore(ctx.dataDir);
      allowedLedgerIntentIds.clear();
      // P1-3 & Fix 5: Single-pass startup backfill of `signal_thread_refs` and allowed ledger intents
      // from existing ledger events without modifying `@sheepdog/kernel` snapshot compatibility.
      if (ctx.readEventsAfter !== undefined) {
        let afterSeq = 0;
        const pageLimit = 500;
        const rowsToUpsert: Array<{
          readonly signalId: string;
          readonly channelId: string;
          readonly threadRef: string;
          readonly updatedAt: number;
        }> = [];
        for (;;) {
          const page = ctx.readEventsAfter(afterSeq, pageLimit);
          if (page.events.length === 0) break;
          for (const rec of page.events) {
            afterSeq = rec.seq;
            if (rec.type === 'signal.recorded') {
              const parsedEv = EventSchema.safeParse(rec.event);
              if (!parsedEv.success || parsedEv.data.type !== 'signal.recorded') continue;
              const sk = parsedEv.data.payload.skeleton;
              const threadRef = sk.refs.thread ?? sk.refs.root;
              if (threadRef !== undefined && threadRef.trim().length > 0) {
                rowsToUpsert.push({
                  signalId: sk.signalId,
                  channelId: sk.channel.id,
                  threadRef: threadRef.trim(),
                  updatedAt: rec.at,
                });
              }
            } else if (rec.type === 'intent.judged') {
              const parsedEv = EventSchema.safeParse(rec.event);
              if (
                parsedEv.success &&
                parsedEv.data.type === 'intent.judged' &&
                (parsedEv.data.payload.decision === 'allow' ||
                  parsedEv.data.payload.decision === 'allow_report')
              ) {
                allowedLedgerIntentIds.add(parsedEv.data.payload.intentId);
              }
            }
          }
          if (page.events.length < pageLimit || afterSeq >= page.lastSeq) break;
        }
        if (rowsToUpsert.length > 0) {
          outboxStore.upsertSignalThreadRefsBatch(rowsToUpsert);
        }
      }
      sessionIndex = rebuildSessionIndexFromState(ctx.getState());
      rebuildLatestHumanTextIndex(ctx.getState(), ctx.getSeq());
      reconcileStagedOutbox(ctx, true);
      reconcileExecutingAsks(ctx);
      outboxStore.scrubExpiredPayloads(ctx.clock(), outboxRetentionMs);
      flushSnapshotNow(ctx);
    },

    onCommittedEvents(events: readonly Event[], ctx: DaemonExtensionContext): void {
      lastCtx = ctx;
      let shouldFlushSync = false;
      const curState = ctx.getState();
      const curSeq = ctx.getSeq();
      const prof = resolveActiveProfile(ctx);
      for (const ev of events) {
        sessionIndex = evolveSessionIndex(sessionIndex, ev);
        if (
          ev.type === 'intent.judged' &&
          (ev.payload.decision === 'allow' || ev.payload.decision === 'allow_report')
        ) {
          allowedLedgerIntentIds.add(ev.payload.intentId);
        }
        if (ev.type === 'signal.recorded') {
          const sk = ev.payload.skeleton;
          const threadRef = sk.refs.thread ?? sk.refs.root;
          if (threadRef !== undefined && threadRef.trim().length > 0) {
            outboxStore?.upsertSignalThreadRef(sk.signalId, sk.channel.id, threadRef.trim(), ev.at);
          }
          if (
            sk.sender.kind === 'human' &&
            (sk.contentType === 'text' || sk.contentType === 'rich')
          ) {
            const isOwner = resolveAuthorizedOwnerParty(prof, curState, sk.source, sk.sender.ref).ok;
            latestHumanTextByChannel.set(sk.channel.id, {
              seq: curSeq,
              signalId: sk.signalId,
              isOwner,
              sentAt: sk.sentAt,
            });
          }
        }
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
      for (const entry of Array.from(pendingAudienceRefresh.values())) {
        for (const wake of Array.from(entry.waiters)) {
          wake();
        }
      }
      pendingAudienceRefresh.clear();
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
          const toolCall: ToolCall =
            p.toolCall.tool === 'custom'
              ? {
                  tool: 'custom',
                  name: p.toolCall.name,
                  ...(p.toolCall.server !== undefined ? { server: p.toolCall.server } : {}),
                  args: p.toolCall.args,
                }
              : p.toolCall;
          const state: State = ctx.getState();
          const seq = ctx.getSeq();

          // Fable R3 / P1-6 / Claude P1-3: Self-protection runs UNCONDITIONALLY BEFORE checking
          // whether `sessionId` is bound AND even before first `policy.apply` (fallback to STARTER_PROFILE)!
          const preCheckProf = resolveActiveProfile(ctx) ?? STARTER_PROFILE;
          const cwdRoots: string[] = [];
          if (p.cwd !== undefined && p.cwd.trim().length > 0) {
            let cur = resolve(p.cwd);
            for (let depth = 0; depth < 8; depth += 1) {
              for (const rel of [
                join('.agents', 'hooks.json'),
                join('.codex', 'hooks.json'),
                join('.codex', 'config.toml'),
                join('.gemini', 'settings.json'),
              ]) {
                const candidate = resolve(join(cur, rel));
                cwdRoots.push(candidate, resolveRealOrParent(candidate));
              }
              const parent = dirname(cur);
              if (parent === cur) break;
              cur = parent;
            }
          }
          const callerExtraRoots: string[] = [];
          if (p.extraProtectedRoots !== undefined) {
            for (const rawRoot of p.extraProtectedRoots) {
              const absRoot = resolve(rawRoot);
              callerExtraRoots.push(absRoot, resolveRealOrParent(absRoot));
            }
          }
          const preCheckProtectedRoots =
            cwdRoots.length > 0 || callerExtraRoots.length > 0
              ? [...protectedRoots, ...cwdRoots, ...callerExtraRoots]
              : protectedRoots;
          const preSp = classifyToolCall(
            toolCall,
            {
              intentIdPrefix: 'pre_sp',
              actor: parsedPrincipal.kind === 'party' ? parsedPrincipal.partyId : (p.partyId ?? 'unbound'),
              enforcement: 'pre_hook',
              ...(p.cwd !== undefined ? { cwd: p.cwd } : {}),
              ...(p.realPaths !== undefined ? { realPaths: p.realPaths } : {}),
              selfProtection: {
                protectedRoots: preCheckProtectedRoots,
                homeDir: homedir(),
                caseInsensitive: true,
                ...(options.protectedLoopbackPorts !== undefined
                  ? { protectedLoopbackPorts: options.protectedLoopbackPorts }
                  : {}),
              },
            },
            preCheckProf,
          );
          if (preSp.intents.some((i) => i.hardDeny === 'self_protection')) {
            return {
              ok: true,
              result: {
                decision: 'deny',
                reason: 'self_protection: target path is inside a protected Sheepdog root',
                denyReason: 'self_protection',
                cached: false,
                seq,
              },
            };
          }

          let partyId: string;
          let forcedLambPrincipal = false;
          if (parsedPrincipal.kind === 'party') {
            if (p.partyId !== undefined && p.partyId !== parsedPrincipal.partyId) {
              return {
                ok: false,
                code: 'forbidden_actor',
                message: `Principal '${principal}' cannot call gate.toolCall for '${p.partyId}'`,
              };
            }
            partyId = parsedPrincipal.partyId;
            forcedLambPrincipal = isLambPartyId(partyId);
          } else if (isHostSystemPrincipal(principal)) {
            const bound =
              p.sessionId !== undefined ? sessionIndex.bySession.get(p.sessionId) : undefined;
            if (bound === undefined || bound.closed === true) {
              // Unmanaged personal window: self-protection already passed above; allow business tool call
              return {
                ok: true,
                result: {
                  decision: 'allow',
                  reason: 'Unmanaged personal session allowed (self-protection passed)',
                  cached: false,
                  seq,
                },
              };
            }
            partyId = bound.ownerParty;
            forcedLambPrincipal = isLambPartyId(bound.ownerParty);
          } else {
            if (p.partyId === undefined) {
              return {
                ok: false,
                code: 'bad_request',
                message: "system:* callers must specify 'partyId' for gate.toolCall",
              };
            }
            partyId = p.partyId;
            forcedLambPrincipal = isLambPartyId(partyId);
          }

          const resolved = resolveCallerSessionContext(
            sessionIndex,
            partyId,
            p.sessionId,
            p.deliveryId,
          );
          const effectiveRole: 'main' | 'lamb' =
            forcedLambPrincipal ? 'lamb' : resolved.sessionRole === 'main' ? 'main' : 'lamb';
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
                    ...callerExtraRoots,
                    resolve(join(p.cwd, '.agents', 'hooks.json')),
                    resolveRealOrParent(join(p.cwd, '.agents', 'hooks.json')),
                    resolve(join(p.cwd, '.codex', 'hooks.json')),
                    resolveRealOrParent(join(p.cwd, '.codex', 'hooks.json')),
                    resolve(join(p.cwd, '.codex', 'config.toml')),
                    resolveRealOrParent(join(p.cwd, '.codex', 'config.toml')),
                    resolve(join(p.cwd, '.gemini', 'settings.json')),
                    resolveRealOrParent(join(p.cwd, '.gemini', 'settings.json')),
                  ]
                : callerExtraRoots.length > 0
                  ? [...protectedRoots, ...callerExtraRoots]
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
                  ...callerExtraRoots,
                  resolve(join(p.cwd, '.agents', 'hooks.json')),
                  resolveRealOrParent(join(p.cwd, '.agents', 'hooks.json')),
                  resolve(join(p.cwd, '.codex', 'hooks.json')),
                  resolveRealOrParent(join(p.cwd, '.codex', 'hooks.json')),
                  resolve(join(p.cwd, '.codex', 'config.toml')),
                  resolveRealOrParent(join(p.cwd, '.codex', 'config.toml')),
                  resolve(join(p.cwd, '.gemini', 'settings.json')),
                  resolveRealOrParent(join(p.cwd, '.gemini', 'settings.json')),
                ]
              : callerExtraRoots.length > 0
                ? [...protectedRoots, ...callerExtraRoots]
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
          const parsed = GateStopParamsSchema.safeParse(rawParams);
          if (!parsed.success) {
            return {
              ok: false,
              code: 'bad_request',
              message: parsed.error.issues[0]?.message ?? 'Invalid params for gate.stop',
            };
          }
          const p = parsed.data;
          let stopPartyId: string;
          if (parsedPrincipal.kind === 'party') {
            stopPartyId = parsedPrincipal.partyId;
          } else if (isHostSystemPrincipal(principal)) {
            const bound =
              p.sessionId !== undefined ? sessionIndex.bySession.get(p.sessionId) : undefined;
            if (bound === undefined || bound.closed === true) {
              return {
                ok: true,
                result: {
                  action: 'allow',
                  reason: 'Unmanaged personal session allowed to stop',
                  blockCount: 0,
                },
              };
            }
            stopPartyId = bound.ownerParty;
          } else {
            return {
              ok: false,
              code: 'forbidden_method',
              message: "Method 'gate.stop' is restricted to party:* or host principals",
            };
          }
          const resolved = resolveCallerSessionContext(
            sessionIndex,
            stopPartyId,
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
          let receiptActorPartyId: string;
          let receiptSubmitPrincipal: string;
          if (parsedPrincipal.kind === 'party') {
            if (delivery.targetParty !== parsedPrincipal.partyId) {
              return {
                ok: false,
                code: 'forbidden_actor',
                message: `Delivery '${p.deliveryId}' does not belong to '${parsedPrincipal.partyId}'`,
              };
            }
            receiptActorPartyId = parsedPrincipal.partyId;
            receiptSubmitPrincipal = principal;
          } else if (isHostSystemPrincipal(principal)) {
            const bound =
              p.sessionId !== undefined ? sessionIndex.bySession.get(p.sessionId) : undefined;
            if (bound === undefined || bound.closed === true) {
              return {
                ok: false,
                code: 'forbidden_actor',
                message: 'Unbound host session cannot invoke gate.receipt',
              };
            }
            if (isLambPartyId(bound.ownerParty) || bound.ownerParty !== delivery.targetParty) {
              return {
                ok: false,
                code: 'forbidden_actor',
                message: `Session '${p.sessionId ?? ''}' is not authorized to submit receipt for '${delivery.targetParty}'`,
              };
            }
            receiptActorPartyId = bound.ownerParty;
            receiptSubmitPrincipal = `party:${bound.ownerParty}`;
          } else {
            return {
              ok: false,
              code: 'forbidden_method',
              message: "Method 'gate.receipt' is restricted to party:* or host principals",
            };
          }

          const noteHash = sha256Hex(p.note);
          outboxStore?.putReceiptNote(delivery.id, noteHash, p.note, ctx.clock());

          const cmdId = `receipt:${delivery.id}:${String(delivery.rev)}:${noteHash.slice(0, 16)}`;
          const res = await ctx.submitInternal({
            id: cmdId,
            type: 'delivery.report',
            actor: receiptActorPartyId,
            expectedRev: delivery.rev,
            principal: receiptSubmitPrincipal,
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

        case 'gate.ackRules': {
          const parsed = GateAckRulesParamsSchema.safeParse(rawParams);
          if (!parsed.success) {
            return {
              ok: false,
              code: 'bad_request',
              message: parsed.error.issues[0]?.message ?? 'Invalid params for gate.ackRules',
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
          let actorPartyId: string;
          let submitPrincipal: string;
          if (parsedPrincipal.kind === 'party') {
            if (isLambPartyId(parsedPrincipal.partyId)) {
              return {
                ok: false,
                code: 'forbidden_actor',
                message: 'Lamb sessions cannot acknowledge delivery rules',
              };
            }
            if (delivery.targetParty !== parsedPrincipal.partyId) {
              return {
                ok: false,
                code: 'forbidden_actor',
                message: `Delivery '${p.deliveryId}' does not belong to '${parsedPrincipal.partyId}'`,
              };
            }
            actorPartyId = parsedPrincipal.partyId;
            submitPrincipal = principal;
          } else if (isHostSystemPrincipal(principal)) {
            const bound =
              p.sessionId !== undefined ? sessionIndex.bySession.get(p.sessionId) : undefined;
            if (bound === undefined || bound.closed === true) {
              return {
                ok: false,
                code: 'forbidden_actor',
                message: 'Unbound host session cannot invoke gate.ackRules',
              };
            }
            if (isLambPartyId(bound.ownerParty) || bound.ownerParty !== delivery.targetParty) {
              return {
                ok: false,
                code: 'forbidden_actor',
                message: `Session '${p.sessionId ?? ''}' is not authorized to acknowledge rules for '${delivery.targetParty}'`,
              };
            }
            actorPartyId = bound.ownerParty;
            submitPrincipal = `party:${bound.ownerParty}`;
          } else {
            return {
              ok: false,
              code: 'forbidden_method',
              message: "Method 'gate.ackRules' is restricted to party:* or host principals",
            };
          }
          const cmdId = `ackRules:${delivery.id}:${p.policyVersion ?? 'v1'}:${String(delivery.rev)}`;
          const res = await ctx.submitInternal({
            id: cmdId,
            type: 'delivery.ackRules',
            actor: actorPartyId,
            expectedRev: delivery.rev,
            principal: submitPrincipal,
            payload: { deliveryId: delivery.id, state: 'read' },
          });
          if (res.outcome === 'rejected' && res.rejection.code !== 'invalid_state') {
            return {
              ok: false,
              code: 'bad_request',
              message: `${res.rejection.code}: ${res.rejection.message}`,
            };
          }
          return {
            ok: true,
            result: {
              ok: true as const,
              deliveryId: delivery.id,
              seq: ctx.getSeq(),
            },
          };
        }

        case 'gate.obligationUpdate': {
          const parsed = GateObligationUpdateParamsSchema.safeParse(rawParams);
          if (!parsed.success) {
            return {
              ok: false,
              code: 'bad_request',
              message:
                parsed.error.issues[0]?.message ?? 'Invalid params for gate.obligationUpdate',
            };
          }
          const p = parsed.data;
          let actorPartyId: string;
          let submitPrincipal: string;
          if (parsedPrincipal.kind === 'party') {
            if (isLambPartyId(parsedPrincipal.partyId)) {
              return {
                ok: false,
                code: 'forbidden_actor',
                message: 'Lamb sessions cannot update obligations',
              };
            }
            actorPartyId = parsedPrincipal.partyId;
            submitPrincipal = principal;
          } else if (isHostSystemPrincipal(principal)) {
            const bound =
              p.sessionId !== undefined ? sessionIndex.bySession.get(p.sessionId) : undefined;
            if (bound === undefined || bound.closed === true) {
              return {
                ok: false,
                code: 'forbidden_actor',
                message: 'Unbound host session cannot invoke gate.obligationUpdate',
              };
            }
            if (isLambPartyId(bound.ownerParty)) {
              return {
                ok: false,
                code: 'forbidden_actor',
                message: 'Lamb sessions cannot update obligations',
              };
            }
            actorPartyId = bound.ownerParty;
            submitPrincipal = `party:${bound.ownerParty}`;
          } else {
            return {
              ok: false,
              code: 'forbidden_method',
              message: "Method 'gate.obligationUpdate' is restricted to party:* or host principals",
            };
          }
          const ob = getObligation(ctx.getState(), p.obligationId);
          if (ob === undefined) {
            return {
              ok: false,
              code: 'not_found',
              message: `Obligation '${p.obligationId}' not found`,
            };
          }
          let cmdType: string;
          let cmdPayload: Record<string, unknown>;
          switch (p.action) {
            case 'acknowledge':
              cmdType = 'obligation.acknowledge';
              cmdPayload = { obligationId: p.obligationId };
              break;
            case 'claim':
              cmdType = 'obligation.claim';
              cmdPayload = {
                obligationId: p.obligationId,
                source: 'debtor',
                ...(p.note !== undefined ? { note: p.note } : {}),
              };
              break;
            case 'confirm':
              cmdType = 'obligation.confirm';
              cmdPayload = { obligationId: p.obligationId };
              break;
            case 'dispute':
              if (p.reason === undefined) {
                return { ok: false, code: 'bad_request', message: 'dispute requires reason' };
              }
              cmdType = 'obligation.dispute';
              cmdPayload = { obligationId: p.obligationId, reason: p.reason };
              break;
            case 'drop':
              if (p.reason === undefined) {
                return { ok: false, code: 'bad_request', message: 'drop requires reason' };
              }
              cmdType = 'obligation.drop';
              cmdPayload = { obligationId: p.obligationId, reason: p.reason };
              break;
            case 'delegate':
              if (p.to === undefined || p.ackObligationId === undefined) {
                return {
                  ok: false,
                  code: 'bad_request',
                  message: 'delegate requires to and ackObligationId',
                };
              }
              cmdType = 'obligation.delegate';
              cmdPayload = {
                obligationId: p.obligationId,
                to: p.to,
                ackObligationId: p.ackObligationId,
              };
              break;
          }
          const cmdId = `gate_ob:${p.action}:${p.obligationId}:${String(ob.rev)}:${sha256Hex(`${actorPartyId}:${String(ctx.clock())}`).slice(0, 12)}`;
          const res = await ctx.submitInternal({
            id: cmdId,
            type: cmdType,
            actor: actorPartyId,
            expectedRev: ob.rev,
            principal: submitPrincipal,
            payload: cmdPayload,
          });
          if (res.outcome === 'rejected') {
            return {
              ok: true,
              result: {
                ok: false,
                outcome: 'rejected' as const,
                obligationId: p.obligationId,
                errorCode: res.rejection.code,
                message: res.rejection.message,
                seq: ctx.getSeq(),
              },
            };
          }
          return {
            ok: true,
            result: {
              ok: true,
              outcome: 'accepted' as const,
              obligationId: p.obligationId,
              seq: ctx.getSeq(),
            },
          };
        }

        case 'say.submit': {
          const parsed = SaySubmitParamsSchema.safeParse(rawParams);
          if (!parsed.success) {
            return {
              ok: false,
              code: 'bad_request',
              message: parsed.error.issues[0]?.message ?? 'Invalid params for say.submit',
            };
          }
          const p = parsed.data;
          let partyId: string;
          let isForcedLamb = false;
          if (parsedPrincipal.kind === 'party') {
            partyId = parsedPrincipal.partyId;
            isForcedLamb = isLambPartyId(partyId);
          } else if (isHostSystemPrincipal(principal)) {
            const bound =
              p.sessionId !== undefined ? sessionIndex.bySession.get(p.sessionId) : undefined;
            if (bound === undefined || bound.closed === true) {
              const resp: SaySubmitResult = {
                status: 'denied',
                accepted: false,
                reason: 'session_unbound',
                guidance: 'Host session is unbound; outbound messages are forbidden.',
              };
              return { ok: true, result: resp };
            }
            partyId = bound.ownerParty;
            isForcedLamb = isLambPartyId(bound.ownerParty);
          } else {
            return {
              ok: false,
              code: 'forbidden_method',
              message: "Method 'say.submit' is restricted to party:* or bound host principals",
            };
          }

          if (isForcedLamb) {
            const resp: SaySubmitResult = {
              status: 'denied',
              accepted: false,
              reason: 'lamb_forbidden',
              guidance: 'Subagent (lamb) sessions cannot send outbound messages; return to parent.',
            };
            return { ok: true, result: resp };
          }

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

          // I-007-5: Hard `xoxp-` user-identity guardrails in sd2d!
          const requestedIdentity = p.identity ?? 'auto';
          if (requestedIdentity === 'user' && p.kind !== 'reply') {
            const resp: SaySubmitResult = {
              status: 'denied',
              accepted: false,
              reason: 'user_identity_reply_only',
              guidance: "identity='user' is only permitted for kind='reply' messages.",
            };
            return { ok: true, result: resp };
          }
          if (requestedIdentity === 'user' && p.cardSpec !== undefined) {
            const resp: SaySubmitResult = {
              status: 'denied',
              accepted: false,
              reason: 'card_spec_bot_identity_only',
              guidance: "Native json-render cardSpec messages must use bot identity ('auto' or 'bot'), never 'user'.",
            };
            return { ok: true, result: resp };
          }
          let extractedCardSpecText = '';
          if (p.cardSpec !== undefined) {
            const cardCheck = validateAndExtractCardSpecText(p.cardSpec);
            if (!cardCheck.ok) {
              const resp: SaySubmitResult = {
                status: 'rejected',
                accepted: false,
                findings: [
                  {
                    gateId: 'json_render_card_spec',
                    severity: 'reject',
                    code: 'invalid_card_spec',
                    message: cardCheck.reason,
                    fixHint:
                      'Provide a valid json-render spec (<=64 KiB, <=1 Table, <=2 Charts/Images, no Button, https:// URLs only).',
                  },
                ],
                guidance: `Invalid cardSpec: ${cardCheck.reason}`,
              };
              return { ok: true, result: resp };
            }
            extractedCardSpecText = cardCheck.extractedText;
          }
          if (requestedIdentity === 'user') {
            if (p.audience.channelId === undefined || p.audience.channelId.trim().length === 0) {
              const resp: SaySubmitResult = {
                status: 'denied',
                accepted: false,
                reason: 'user_identity_requires_channel_id',
                guidance:
                  "identity='user' requires an explicit non-owner audience.channelId.",
              };
              return { ok: true, result: resp };
            }
            if (isForbiddenUserIdentityChannel(p.audience.channelId, now)) {
              const resp: SaySubmitResult = {
                status: 'denied',
                accepted: false,
                reason: 'user_identity_forbidden_channel',
                guidance:
                  "identity='user' is forbidden on owner DM, Hub, Alert, or control channels.",
              };
              return { ok: true, result: resp };
            }
          }

          // U-052 / U-075: pre_send_glance check against latest human text signal in channel
          if (
            p.lastSeenSignalSeq !== undefined &&
            p.acknowledgeLatestSeq !== true &&
            p.audience.channelId !== undefined
          ) {
            const latestHuman = latestHumanTextByChannel.get(p.audience.channelId);
            if (latestHuman !== undefined && latestHuman.seq > p.lastSeenSignalSeq) {
              const resp: SaySubmitResult = {
                status: 'rejected',
                accepted: false,
                staleChannelContext: {
                  latestSeq: latestHuman.seq,
                  latestSignalId: latestHuman.signalId,
                  isOwner: latestHuman.isOwner,
                  sentAt: latestHuman.sentAt,
                },
                findings: [
                  {
                    gateId: 'pre_send_glance',
                    severity: 'reject',
                    code: latestHuman.isOwner ? 'owner_spoke_recently' : 'channel_has_newer_human_message',
                    message: latestHuman.isOwner
                      ? `Owner sent a newer message (${latestHuman.signalId}, seq=${String(latestHuman.seq)}) after lastSeenSignalSeq=${String(p.lastSeenSignalSeq)}.`
                      : `A newer human message (${latestHuman.signalId}, seq=${String(latestHuman.seq)}) arrived after lastSeenSignalSeq=${String(p.lastSeenSignalSeq)}.`,
                    fixHint:
                      'Inspect the latest message first, then adjust or re-submit with acknowledgeLatestSeq: true.',
                  },
                ],
                guidance:
                  'New human message arrived in target channel; review before sending (or re-submit with acknowledgeLatestSeq: true).',
              };
              return { ok: true, result: resp };
            }
          }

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

          // Owner-directed `ask` / `report` with omitted `channelId` always targets the owner's own
          // verified surface (matching item platform from live kernel signals if available, else primary owner Bot DM, else `web:control`),
          // so asking/reporting to the owner NEVER gets double-wrapped as an `Unverified audience` approval card!
          const isOwnerDirectedAskOrReport =
            (p.kind === 'ask' || p.kind === 'report') && p.audience.channelId === undefined;
          let resolvedTargetChannelId: string | undefined = p.audience.channelId;
          if (isOwnerDirectedAskOrReport) {
            const ownerDms = outboxStore?.listOwnerBotDmChannelIds() ?? [];
            const itemPrefix = extractItemSourcePlatformPrefix(ctx.getState(), resolved.itemId);
            const matchedOwnerDm =
              itemPrefix !== null
                ? ownerDms.find((ch) => ch.startsWith(itemPrefix))
                : undefined;
            resolvedTargetChannelId =
              matchedOwnerDm ??
              outboxStore?.getOwnerBotDmChannelId() ??
              'web:control';
          }

          // Classify outbound intent & judge via kernel (P1-10 + Spec 006 Source D: self-reported audience & threshold can ONLY tighten, NEVER loosen!)
          let liveAudienceFact = resolveLiveAudience(resolvedTargetChannelId, now);
          if (
            liveAudienceFact === undefined &&
            !isOwnerDirectedAskOrReport &&
            resolvedTargetChannelId !== undefined &&
            !resolvedTargetChannelId.startsWith('web:') &&
            isValidCanonicalChannelId(resolvedTargetChannelId)
          ) {
            const hasActiveChannelWorker = (outboxStore?.getCurrentEpoch() ?? 0) > 0;
            const refreshWaitMs =
              options.audienceRefreshWaitMs !== undefined
                ? Math.max(0, options.audienceRefreshWaitMs)
                : hasActiveChannelWorker
                  ? DEFAULT_AUDIENCE_REFRESH_WAIT_MS
                  : 0;
            await waitForAudienceRefresh(resolvedTargetChannelId, now, refreshWaitMs);
            liveAudienceFact = resolveLiveAudience(resolvedTargetChannelId, ctx.clock());
          }
          const authAudience: LiveAudienceFact | undefined =
            liveAudienceFact ??
            (isOwnerDirectedAskOrReport
              ? {
                  channelKind: resolvedTargetChannelId === 'web:control' ? 'internal' : 'dm',
                  hasExternalOrg: false,
                  memberCount: resolvedTargetChannelId === 'web:control' ? 1 : 2,
                }
              : undefined);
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
            channelId: resolvedTargetChannelId ?? null,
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

          // Run @sheepdog/policy OutboundGates (CardContracts + PhraseLint + custom gates)
          // AFTER classifying `intent` so built-in & private gates receive authoritative `proposedIntent`!
          // When cardSpec is present, inspect BOTH p.body AND all visible text inside cardSpec (zero gate bypass!)
          const gateInspectBody =
            extractedCardSpecText.length > 0 ? `${p.body}\n\n${extractedCardSpecText}` : p.body;
          const prof = resolveActiveProfile(ctx);
          if (prof !== null) {
            const verifiedEvidenceIntentIds =
              p.evidenceIntentIds !== undefined
                ? Array.from(
                    new Set(p.evidenceIntentIds.filter((id) => allowedLedgerIntentIds.has(id))),
                  )
                : [];
            const sayReq: SayRequest = {
              kind: p.kind,
              actor: partyId,
              ...(resolved.itemId !== undefined ? { itemId: resolved.itemId } : {}),
              ...(p.summary !== undefined ? { summary: p.summary } : {}),
              body: gateInspectBody,
              ...(p.options !== undefined
                ? {
                    options: p.options.map((opt) => ({
                      id: opt.id,
                      label: opt.label,
                      ...(opt.isRejectOnly !== undefined ? { isRejectOnly: opt.isRejectOnly } : {}),
                    })),
                  }
                : {}),
              proposedIntent: intent,
              ...(p.risk !== undefined ? { risk: p.risk } : {}),
              ...(p.rollback !== undefined ? { rollback: p.rollback } : {}),
              ...(p.floor !== undefined ? { floor: p.floor } : {}),
              ...(p.evidenceIntentIds !== undefined
                ? { evidenceIntentIds: p.evidenceIntentIds }
                : {}),
              verifiedEvidenceIntentIds,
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

          // Spec 009 Track 1 Bug C: Automatically derive threadKey when replying to a threaded signal on the same channel
          let effectiveThreadKey = p.threadKey;
          if (
            effectiveThreadKey === undefined &&
            p.kind === 'reply' &&
            resolved.itemId !== undefined &&
            resolvedTargetChannelId !== undefined
          ) {
            const curState = ctx.getState();
            const item = getItem(curState, resolved.itemId);
            if (item !== undefined) {
              for (let i = item.signals.length - 1; i >= 0; i -= 1) {
                const sigId = item.signals[i];
                if (sigId === undefined) continue;
                const sig = getSignal(curState, sigId);
                if (
                  sig === undefined ||
                  sig.channel?.id !== resolvedTargetChannelId ||
                  sig.contentType === 'reaction' ||
                  sig.contentType === 'click'
                ) {
                  continue;
                }
                const derived = outboxStore?.getSignalThreadRef(sigId);
                if (derived !== undefined && derived.trim().length > 0) {
                  effectiveThreadKey = derived;
                }
                break;
              }
            }
          }

          const sayPayloadObj = {
            kind: p.kind,
            ...(p.kind === 'ask'
              ? { title: msgs.askTitle }
              : p.kind === 'report'
                ? { title: msgs.reportTitle }
                : {}),
            summary: p.summary,
            body: p.body,
            ...(p.cardSpec !== undefined ? { cardSpec: p.cardSpec } : {}),
            audience: {
              ...p.audience,
              ...(resolvedTargetChannelId !== undefined
                ? { channelId: resolvedTargetChannelId }
                : {}),
            },
            identity: requestedIdentity,
            startCard: p.startCard === true,
            threadKey: effectiveThreadKey,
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
            channelId: resolvedTargetChannelId ?? null,
            payloadJson: JSON.stringify(sayPayloadObj),
            idempotencyKey: outboxId,
            idempotencyWindowMs: getDefaultIdempotencyWindowMs(resolvedTargetChannelId ?? null),
            audienceSnapshotJson,
            identityMode: requestedIdentity,
            threadKey: effectiveThreadKey ?? null,
            startCard: p.startCard === true,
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
            const promoNow = ctx.clock();
            outboxStore?.promoteOutbox(outboxId, promoNow);
            // Spec 007 §0.3.6: Mint option action tokens for ask options and stop token for startCard!
            if (outboxStore !== null) {
              const targetCh = resolvedTargetChannelId ?? 'web:control';
              const optTtl = Math.max(askTtlMs, 24 * 60 * 60_000);
              if (p.kind === 'ask' && p.options !== undefined && p.options.length > 0) {
                for (const opt of p.options) {
                  outboxStore.createActionToken({
                    outboxId,
                    targetKind: 'outbox_option',
                    targetRef: outboxId,
                    optionId: opt.id,
                    actionKind: 'option',
                    label: opt.label,
                    expectedChannelId: targetCh,
                    expiresAt: promoNow + optTtl,
                    createdAt: promoNow,
                  });
                }
              }
              if (p.startCard === true && resolved.itemId !== undefined) {
                outboxStore.createActionToken({
                  outboxId,
                  targetKind: 'item',
                  targetRef: resolved.itemId,
                  actionKind: 'stop',
                  label: msgs.btnStop,
                  expectedChannelId: targetCh,
                  expiresAt: promoNow + optTtl,
                  createdAt: promoNow,
                });
              }
            }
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
              const inspectDisplay = prepareApprovalDisplayText(gateInspectBody);
              const cardPreview =
                p.cardSpec !== undefined ? formatCardSpecReadablePreview(p.cardSpec) : '';
              const readableBody = [p.body.trim(), cardPreview]
                .filter((part) => part.length > 0)
                .join('\n\n');
              const display = prepareApprovalDisplayText(
                readableBody.length > 0 ? readableBody : gateInspectBody,
              );
              const truncatedForExternal =
                inspectDisplay.truncatedForExternal || display.truncatedForExternal;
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
                  params: {
                    ...p,
                    ...(effectiveThreadKey !== undefined ? { threadKey: effectiveThreadKey } : {}),
                    audience: {
                      ...p.audience,
                      ...(resolvedTargetChannelId !== undefined
                        ? { channelId: resolvedTargetChannelId }
                        : {}),
                    },
                  },
                  intent,
                }),
                audienceSnapshotJson,
                targetChannelId: resolvedTargetChannelId ?? null,
                previewText: display.previewText,
                fullText: inspectDisplay.fullText,
                truncatedForExternal,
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
          const parsed = QueryContextParamsSchema.safeParse(rawParams);
          if (!parsed.success) {
            return {
              ok: false,
              code: 'bad_request',
              message: parsed.error.issues[0]?.message ?? 'Invalid params for query.context',
            };
          }
          let partyId: string;
          if (parsedPrincipal.kind === 'party') {
            partyId = parsedPrincipal.partyId;
          } else if (isHostSystemPrincipal(principal)) {
            const bound =
              parsed.data.sessionId !== undefined
                ? sessionIndex.bySession.get(parsed.data.sessionId)
                : undefined;
            if (bound === undefined || bound.closed === true) {
              return {
                ok: true,
                result: {
                  partyId: 'unbound',
                  sessionRole: 'unbound' as const,
                  policyVersion: ctx.getState().policy?.version ?? null,
                  delivery: null,
                  item: null,
                  obligations: [],
                  signalIds: [],
                  rulesAcked: false,
                  stopped: false,
                  seq: ctx.getSeq(),
                },
              };
            }
            partyId = bound.ownerParty;
          } else {
            return {
              ok: false,
              code: 'forbidden_method',
              message: "Method 'query.context' is restricted to party:* or host principals",
            };
          }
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
          const prof = resolveActiveProfile(ctx);
          let hasVipSignal = false;
          if (prof !== null) {
            for (const sigId of signalIdsSet) {
              const sig = getSignal(state, sigId);
              if (sig?.source !== undefined && sig.sender !== undefined) {
                const matched = prof.partyBySenderKey.get(`${sig.source}\0${sig.sender.ref}`);
                if (matched?.vip !== undefined) {
                  hasVipSignal = true;
                  break;
                }
              }
            }
            if (!hasVipSignal && item !== null) {
              if (prof.partyById.get(item.openedBy)?.vip !== undefined) {
                hasVipSignal = true;
              }
            }
            if (!hasVipSignal) {
              for (const ob of obligations) {
                if (
                  prof.partyById.get(ob.creditor)?.vip !== undefined ||
                  (ob.onBehalfOf !== undefined &&
                    prof.partyById.get(ob.onBehalfOf)?.vip !== undefined)
                ) {
                  hasVipSignal = true;
                  break;
                }
              }
            }
          }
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
              ...(hasVipSignal ? { hasVipSignal: true } : {}),
              rulesAcked,
              stopped: resolved.stopped,
              seq: ctx.getSeq(),
            },
          };
        }

        case 'query.signalBody': {
          if (parsedPrincipal.kind !== 'party' && !isHostSystemPrincipal(principal)) {
            return {
              ok: false,
              code: 'forbidden_method',
              message: "Method 'query.signalBody' is restricted to party:* or host principals",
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
          if (isHostSystemPrincipal(principal)) {
            const bound =
              p.sessionId !== undefined ? sessionIndex.bySession.get(p.sessionId) : undefined;
            if (bound === undefined || bound.closed === true) {
              return {
                ok: false,
                code: 'forbidden_actor',
                message: 'Unbound host session cannot invoke query.signalBody',
              };
            }
            if (bound.ownerParty !== delivery.targetParty) {
              return {
                ok: false,
                code: 'forbidden_actor',
                message: `Session '${p.sessionId ?? ''}' is not authorized to read signals for '${delivery.targetParty}'`,
              };
            }
          }
          if (parsedPrincipal.kind === 'party' && !isLambPartyId(parsedPrincipal.partyId) && delivery.targetParty !== parsedPrincipal.partyId) {
            return {
              ok: false,
              code: 'forbidden_actor',
              message: `Delivery '${p.deliveryId}' does not belong to '${parsedPrincipal.partyId}'`,
            };
          }
          if (parsedPrincipal.kind === 'party' && isLambPartyId(parsedPrincipal.partyId)) {
            const lambMeta = ctx.getEphemeralPrincipalMeta(principal);
            if (lambMeta?.parentPartyId !== undefined && delivery.targetParty !== lambMeta.parentPartyId && delivery.targetParty !== parsedPrincipal.partyId) {
              return {
                ok: false,
                code: 'forbidden_actor',
                message: `Delivery '${p.deliveryId}' is not visible to lamb '${parsedPrincipal.partyId}'`,
              };
            }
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
                  // Spec 009 Track 1 Bug C: ALWAYS require fresh audience verification for external judged rows
                  // (whether original snapshot was authoritative or not) so unverified rows never slip past claim!
                  return { kind: 'needs_refresh', channelId: snap.channelId };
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
          pruneExpiredAudienceRefreshes(now);
          const mergedNeedsRefresh = new Set<string>(claimRes.needsAudienceRefresh);
          const claimPrefixes = parsed.data.channelPrefixes;
          for (const [chId, pending] of pendingAudienceRefresh.entries()) {
            if (now - pending.requestedAt > PENDING_AUDIENCE_REFRESH_TTL_MS) {
              continue;
            }
            if (
              claimPrefixes === undefined ||
              claimPrefixes.length === 0 ||
              claimPrefixes.some((pfx) => chId.startsWith(pfx))
            ) {
              mergedNeedsRefresh.add(chId);
            }
          }
          return {
            ok: true,
            result: {
              entries: claimRes.claimed.map((row) => formatOutboxEntry(row)),
              needsAudienceRefresh: Array.from(mergedNeedsRefresh),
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
          // Spec 007 §0.1: `system:cli` receives redacted outbox.inspect with NO action tokenIds!
          const redactTokens = principal !== 'system:channel' && principal !== 'system:admin';
          return {
            ok: true,
            result: {
              entries: rows.map((row) => formatOutboxEntry(row, redactTokens)),
              pendingAsks: asks.map((ask) => formatPendingAskSummary(ask, redactTokens)),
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
          if (p.isOwnerBotDm === true && (p.channelKind !== 'dm' || p.hasExternalOrg || p.memberCount > 2)) {
            return {
              ok: false,
              code: 'bad_request',
              message: `Channel '${p.channelId}' cannot be pinned as isOwnerBotDm unless kind='dm', !hasExternalOrg, memberCount<=2`,
            };
          }
          if (p.ownerOnly === true && (p.hasExternalOrg || p.memberCount > 2)) {
            return {
              ok: false,
              code: 'bad_request',
              message: `Channel '${p.channelId}' cannot declare ownerOnly=true when hasExternalOrg or memberCount>2`,
            };
          }
          if (outboxStore === null) {
            return { ok: false, code: 'internal', message: 'Outbox store is not initialized' };
          }
          // Clamp observedAt to daemon clock and cap ttlMs <= 1 hour so future timestamps cannot make cache immortal
          const now = ctx.clock();
          const clampedObservedAt = Math.min(p.observedAt, now);
          const clampedTtlMs = Math.min(p.ttlMs, 3_600_000);
          const prevAud = outboxStore.getAudienceCache(p.channelId);
          const isStaleWrite =
            prevAud !== undefined &&
            (clampedObservedAt < prevAud.observedAt ||
              (clampedObservedAt === prevAud.observedAt &&
                ((prevAud.hasExternalOrg && !p.hasExternalOrg) ||
                  (!prevAud.ownerOnly && p.ownerOnly === true))));
          outboxStore.upsertAudienceCache({
            channelId: p.channelId,
            channelKind: p.channelKind,
            hasExternalOrg: p.hasExternalOrg,
            memberCount: p.memberCount,
            observedAt: clampedObservedAt,
            ttlMs: clampedTtlMs,
            ...(p.ownerOnly !== undefined ? { ownerOnly: p.ownerOnly } : {}),
            ...(p.isOwnerBotDm !== undefined ? { isOwnerBotDm: p.isOwnerBotDm } : {}),
            ...(p.checkedWithTokenKind !== undefined
              ? { checkedWithTokenKind: p.checkedWithTokenKind }
              : {}),
          });
          notifyAudienceRefreshReady(p.channelId);
          // Spec 007 I-007-4 & Spec 008 I-008-1 / I-008-8: Dynamic revocation of ANY external non-DM Hub
          // `ownerOnly` IMMEDIATELY invalidates pre-existing open approve tokens on that channel AND emits
          // an authoritative owner security alert to ALL pinned owner Bot DMs + web:control + alert channels!
          const isExternalNonDm =
            !p.channelId.startsWith('web:') &&
            p.channelKind !== 'dm' &&
            p.isOwnerBotDm !== true;
          const ownerOnlyRevoked =
            p.ownerOnly === false || (prevAud?.ownerOnly === true && p.ownerOnly !== true);
          if (!isStaleWrite && isExternalNonDm && ownerOnlyRevoked) {
            outboxStore.invalidateOpenApproveTokensForChannel(
              p.channelId,
              'system:hub_owner_only_revoked',
              now,
            );
            if (prevAud?.ownerOnly === true || configuredApprovalChannelIds.includes(p.channelId)) {
              const alertTargets = new Set<string>(['web:control']);
              for (const ownerDm of outboxStore.listOwnerBotDmChannelIds()) {
                if (ownerDm !== p.channelId) alertTargets.add(ownerDm);
              }
              for (const alertCh of configuredAlertChannelIds) {
                if (alertCh !== p.channelId) alertTargets.add(alertCh);
              }
              const bucket = String(Math.floor(now / 60_000));
              for (const targetCh of alertTargets) {
                const alertId = `hub_revoked:${sha256Hex(`${p.channelId}:${targetCh}:${bucket}`).slice(0, 24)}`;
                if (outboxStore.getOutbox(alertId) === undefined) {
                  outboxStore.stageOutbox({
                    outboxId: alertId,
                    origin: 'system_notice',
                    intentId: alertId,
                    commandId: alertId,
                    partyId: 'system',
                    kind: 'notice',
                    channelId: targetCh,
                    payloadJson: JSON.stringify({
                      kind: 'notice',
                      title: 'Hub Security Alert',
                      body: `Hub channel '${p.channelId}' is no longer owner-only (members=${String(p.memberCount)}, external=${String(p.hasExternalOrg)}). All open approval buttons on it were revoked immediately.`,
                      cardTone: 'orange',
                    }),
                    identityMode: 'bot',
                    idempotencyKey: alertId,
                    idempotencyWindowMs: getDefaultIdempotencyWindowMs(targetCh),
                    initialStatus: 'pending',
                    createdAt: now,
                  });
                }
              }
            }
          }
          return {
            ok: true,
            result: {
              ok: true as const,
              channelId: p.channelId,
              seq: ctx.getSeq(),
            },
          };
        }

        case 'audience.invalidate': {
          if (parsedPrincipal.kind !== 'system') {
            return {
              ok: false,
              code: 'forbidden_method',
              message: "Method 'audience.invalidate' is restricted to system:* principals",
            };
          }
          const parsed = AudienceInvalidateParamsSchema.safeParse(rawParams);
          if (!parsed.success) {
            return {
              ok: false,
              code: 'bad_request',
              message: parsed.error.issues[0]?.message ?? 'Invalid params for audience.invalidate',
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
          if (outboxStore === null) {
            return { ok: false, code: 'internal', message: 'Outbox store is not initialized' };
          }
          const now = ctx.clock();
          const effectiveObservedAt = Math.min(p.observedAt ?? now, now);
          const invalidated = outboxStore.invalidateAudienceCache(p.channelId, effectiveObservedAt);
          notifyAudienceRefreshReady(p.channelId);
          return {
            ok: true,
            result: {
              ok: true,
              channelId: p.channelId,
              invalidated,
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

          // Verify channel & message binding for external callbacks (handles click-before-ack race!)
          if (p.senderSource !== 'web') {
            if (
              p.externalChannelId === undefined ||
              p.externalMessageId === undefined
            ) {
              const resp: ActionExecuteResult = {
                ok: true,
                outcome: 'channel_mismatch',
                ...(token.askRef !== null ? { askRef: token.askRef } : {}),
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
                ...(token.askRef !== null ? { askRef: token.askRef } : {}),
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
                  ...(token.askRef !== null ? { askRef: token.askRef } : {}),
                  outboxId: token.outboxId,
                  summary: 'Card delivery is still finalizing; please retry in a moment.',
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
                  ...(token.askRef !== null ? { askRef: token.askRef } : {}),
                  summary: 'Action callback channel does not match the issued card',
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
                  ...(token.askRef !== null ? { askRef: token.askRef } : {}),
                  summary: 'Action callback message ID does not match the issued card',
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
              ...(token.askRef !== null ? { askRef: token.askRef } : {}),
              summary: `Only the owner can act on this card (${ownerCheck.reason})`,
              seq: ctx.getSeq(),
            };
            return { ok: true, result: resp };
          }
          const ownerPartyId = ownerCheck.partyId;

          // --- Spec 007 P1-2: Non-ask interactive cards (outbox_option / loop / item) with whole-card atomic CAS ---
          if (token.targetKind !== 'pending_ask') {
            const consumed = outboxStore.consumeCardActionToken(p.tokenId, ownerPartyId, now);
            if (!consumed.ok) {
              const resp: ActionExecuteResult = {
                ok: true,
                outcome:
                  consumed.reason === 'expired'
                    ? 'expired'
                    : consumed.reason === 'not_found'
                      ? 'not_found'
                      : 'already_resolved',
                outboxId: token.outboxId,
                summary:
                  consumed.reason === 'expired'
                    ? 'Card action has expired'
                    : 'Card action was already resolved',
                seq: ctx.getSeq(),
              };
              return { ok: true, result: resp };
            }

            const cardRow = outboxStore.getOutbox(token.outboxId);
            const clickSignalId = await emitClickSignal(ctx, {
              tokenId: token.tokenId,
              senderSource: p.senderSource,
              senderRef: p.senderRef,
              channelId: token.expectedChannelId,
              bodyObj: {
                tokenId: token.tokenId,
                outboxId: token.outboxId,
                itemId: cardRow?.itemId ?? (token.targetKind === 'item' ? token.targetRef : null),
                targetKind: token.targetKind,
                targetRef: token.targetRef,
                actionKind: token.actionKind,
                optionId: token.optionId,
                label: token.label,
                ownerPartyId,
              },
            });

            if (token.actionKind === 'stop') {
              const stopItemId = token.targetKind === 'item' ? token.targetRef : cardRow?.itemId ?? null;
              if (stopItemId !== null && getItem(ctx.getState(), stopItemId) !== undefined) {
                await ctx.submitInternal({
                  id: `stop_card:${token.tokenId}`,
                  type: 'item.stop',
                  actor: 'system',
                  principal: 'system:gate',
                  payload: {
                    itemId: stopItemId,
                    reasonCode: 'owner_stop',
                    causeSignalId: clickSignalId,
                  },
                });
              }
              const resp: ActionExecuteResult = {
                ok: true,
                outcome: 'stopped',
                outboxId: token.outboxId,
                clickSignalId,
                summary: msgs.stoppedSummary(ownerPartyId),
                cardStatusLabel: msgs.stoppedStatusLabel(ownerPartyId),
                seq: ctx.getSeq(),
              };
              return { ok: true, result: resp };
            }

            if (token.actionKind === 'option') {
              // U-082: Claim matching open decision obligation as `inferred` so owner typing within 10m can dispute!
              const cardItemId = cardRow?.itemId ?? null;
              if (cardItemId !== null) {
                const openDecisionOb = listObligations(ctx.getState()).find(
                  (ob) =>
                    ob.itemId === cardItemId &&
                    ob.status === 'open' &&
                    ob.debtor === ownerPartyId,
                );
                if (openDecisionOb !== undefined) {
                  await ctx.submitInternal({
                    id: `claim_click:${token.tokenId}:${openDecisionOb.id}`,
                    type: 'obligation.claim',
                    actor: 'system',
                    principal: 'system:gate',
                    payload: {
                      obligationId: openDecisionOb.id,
                      source: 'inferred',
                      note: `Selected option ${token.optionId ?? token.label} (${clickSignalId})`,
                    },
                  });
                }
              }
              const resp: ActionExecuteResult = {
                ok: true,
                outcome: 'option_selected',
                outboxId: token.outboxId,
                clickSignalId,
                ...(token.optionId !== null ? { optionId: token.optionId } : {}),
                summary: msgs.selectedOptionSummary(token.label, ownerPartyId),
                cardStatusLabel: msgs.selectedOptionStatusLabel(token.label),
                seq: ctx.getSeq(),
              };
              return { ok: true, result: resp };
            }

            const outcomeMap =
              token.actionKind === 'loop_promote'
                ? ('loop_promoted' as const)
                : token.actionKind === 'loop_pause'
                  ? ('loop_paused' as const)
                  : ('done' as const);
            const resp: ActionExecuteResult = {
              ok: true,
              outcome: outcomeMap,
              outboxId: token.outboxId,
              clickSignalId,
              summary: `${token.label} (${ownerPartyId})`,
              cardStatusLabel: `${token.label} by ${ownerPartyId}`,
              seq: ctx.getSeq(),
            };
            return { ok: true, result: resp };
          }

          const ask = token.askRef !== null ? outboxStore.getPendingAsk(token.askRef) : undefined;
          if (ask === undefined) {
            const resp: ActionExecuteResult = {
              ok: true,
              outcome: 'not_found',
              summary: 'Approval request no longer exists',
              seq: ctx.getSeq(),
            };
            return { ok: true, result: resp };
          }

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
              summary: msgs.expiredSummary,
              cardStatusLabel: msgs.expiredStatusLabel,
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
              resolutionSummary: msgs.deniedSummary(ownerPartyId),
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
            const clickSignalId = await emitClickSignal(ctx, {
              tokenId: token.tokenId,
              senderSource: p.senderSource,
              senderRef: p.senderRef,
              channelId: token.expectedChannelId,
              bodyObj: {
                tokenId: token.tokenId,
                askRef: ask.askRef,
                outboxId: token.outboxId,
                itemId: ask.itemId,
                actionKind: 'deny',
                ownerPartyId,
              },
            });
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
              clickSignalId,
              summary: msgs.deniedSummary(ownerPartyId),
              cardStatusLabel: msgs.deniedStatusLabel(ownerPartyId),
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
              resolutionSummary: msgs.stoppedSummary(ownerPartyId),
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
            const clickSignalId = await emitClickSignal(ctx, {
              tokenId: token.tokenId,
              senderSource: p.senderSource,
              senderRef: p.senderRef,
              channelId: token.expectedChannelId,
              bodyObj: {
                tokenId: token.tokenId,
                askRef: ask.askRef,
                outboxId: token.outboxId,
                itemId: ask.itemId,
                actionKind: 'stop',
                ownerPartyId,
              },
            });
            await ctx.submitInternal({
              id: `stop:${ask.askRef}`,
              type: 'item.stop',
              actor: 'system',
              principal: 'system:gate',
              payload: {
                itemId: ask.itemId,
                reasonCode: 'owner_stop',
                causeSignalId: clickSignalId,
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
              clickSignalId,
              summary: msgs.stoppedSummary(ownerPartyId),
              cardStatusLabel: msgs.stoppedStatusLabel(ownerPartyId),
              seq: ctx.getSeq(),
            };
            return { ok: true, result: resp };
          }

          // token.actionKind === 'approve'
          // Spec 007 I-007-4 & Spec 008 I-008-1: Re-verify live Hub `ownerOnly` status before executing any external approval!
          const pinnedOwnerDms = outboxStore.listOwnerBotDmChannelIds();
          if (
            token.expectedChannelId !== 'web:control' &&
            !pinnedOwnerDms.includes(token.expectedChannelId) &&
            !resolveEffectiveApprovalChannels(now).includes(token.expectedChannelId)
          ) {
            const resp: ActionExecuteResult = {
              ok: true,
              outcome: 'channel_mismatch',
              askRef: ask.askRef,
              outboxId: token.outboxId,
              summary: `Channel '${token.expectedChannelId}' is no longer an owner-only approval surface (I-007-4 / I-008-1)`,
              seq: ctx.getSeq(),
            };
            return { ok: true, result: resp };
          }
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
            const clickSignalId = await emitClickSignal(ctx, {
              tokenId: token.tokenId,
              senderSource: p.senderSource,
              senderRef: p.senderRef,
              channelId: token.expectedChannelId,
              bodyObj: {
                tokenId: token.tokenId,
                askRef: ask.askRef,
                outboxId: token.outboxId,
                itemId: ask.itemId,
                actionKind: 'approve',
                askKind: 'tool_call',
                ownerPartyId,
              },
            });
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
              clickSignalId,
              summary: msgs.approvedTicketSummary(ownerPartyId),
              cardStatusLabel: msgs.approvedTicketStatusLabel(ownerPartyId),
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
                  resolutionSummary: msgs.approvedButBlockedSummary(tightened),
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
                  summary: msgs.approvedButBlockedSummary(tightened),
                  cardStatusLabel: msgs.blockedStatusLabel(tightened),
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

          const effectiveApprovedChannelId =
            frozenSayParams.audience.channelId ?? ask.targetChannelId ?? null;
          const approvedIdentityMode = frozenSayParams.identity ?? 'auto';
          if (
            approvedIdentityMode === 'user' &&
            (effectiveApprovedChannelId === null ||
              isForbiddenUserIdentityChannel(effectiveApprovedChannelId, now))
          ) {
            const blockReason = 'user_identity_forbidden_channel';
            outboxStore.updatePendingAskState({
              askRef: ask.askRef,
              status: 'approved_but_blocked',
              resolutionSummary: msgs.approvedButBlockedSummary(blockReason),
              now: ctx.clock(),
            });
            const resp: ActionExecuteResult = {
              ok: true,
              outcome: 'approved_but_blocked',
              askRef: ask.askRef,
              outboxId: token.outboxId,
              summary: msgs.approvedButBlockedSummary(blockReason),
              cardStatusLabel: msgs.blockedStatusLabel(blockReason),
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
            ...(frozenSayParams.kind === 'ask'
              ? { title: msgs.askTitle }
              : frozenSayParams.kind === 'report'
                ? { title: msgs.reportTitle }
                : {}),
            summary: frozenSayParams.summary,
            body: frozenSayParams.body,
            ...(frozenSayParams.cardSpec !== undefined
              ? { cardSpec: frozenSayParams.cardSpec }
              : {}),
            audience: {
              ...frozenSayParams.audience,
              ...(effectiveApprovedChannelId !== null
                ? { channelId: effectiveApprovedChannelId }
                : {}),
            },
            identity: approvedIdentityMode,
            startCard: frozenSayParams.startCard === true,
            threadKey: frozenSayParams.threadKey,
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
            channelId: effectiveApprovedChannelId,
            payloadJson: approvedPayloadJson,
            idempotencyKey: newOutboxId,
            idempotencyWindowMs: getDefaultIdempotencyWindowMs(effectiveApprovedChannelId),
            audienceSnapshotJson: ask.audienceSnapshotJson,
            identityMode: approvedIdentityMode,
            threadKey: frozenSayParams.threadKey ?? null,
            startCard: frozenSayParams.startCard === true,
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
              resolutionSummary: msgs.approvedButBlockedSummary(batchRes.reason),
              now: ctx.clock(),
            });
            const resp: ActionExecuteResult = {
              ok: true,
              outcome: 'approved_but_blocked',
              askRef: ask.askRef,
              outboxId: token.outboxId,
              summary: msgs.approvedButBlockedSummary(batchRes.reason),
              cardStatusLabel: msgs.blockedStatusLabel(batchRes.reason),
              seq: ctx.getSeq(),
            };
            return { ok: true, result: resp };
          }

          const promoNow = ctx.clock();
          outboxStore.promoteOutbox(newOutboxId, promoNow);
          const approvedTargetCh = effectiveApprovedChannelId ?? 'web:control';
          const optTtl = Math.max(askTtlMs, 24 * 60 * 60_000);
          if (
            frozenSayParams.kind === 'ask' &&
            frozenSayParams.options !== undefined &&
            frozenSayParams.options.length > 0
          ) {
            for (const opt of frozenSayParams.options) {
              outboxStore.createActionToken({
                outboxId: newOutboxId,
                targetKind: 'outbox_option',
                targetRef: newOutboxId,
                optionId: opt.id,
                actionKind: 'option',
                label: opt.label,
                expectedChannelId: approvedTargetCh,
                expiresAt: promoNow + optTtl,
                createdAt: promoNow,
              });
            }
          }
          if (frozenSayParams.startCard === true && ask.itemId !== null) {
            outboxStore.createActionToken({
              outboxId: newOutboxId,
              targetKind: 'item',
              targetRef: ask.itemId,
              actionKind: 'stop',
              label: msgs.btnStop,
              expectedChannelId: approvedTargetCh,
              expiresAt: promoNow + optTtl,
              createdAt: promoNow,
            });
          }
          outboxStore.updatePendingAskState({
            askRef: ask.askRef,
            status: 'approved_completed',
            resolutionSummary: msgs.approvedQueuedSummary(ownerPartyId),
            newOutboxId,
            now: promoNow,
          });
          const clickSignalId = await emitClickSignal(ctx, {
            tokenId: token.tokenId,
            senderSource: p.senderSource,
            senderRef: p.senderRef,
            channelId: token.expectedChannelId,
            bodyObj: {
              tokenId: token.tokenId,
              askRef: ask.askRef,
              outboxId: token.outboxId,
              newOutboxId,
              itemId: ask.itemId,
              actionKind: 'approve',
              askKind: 'say_submit',
              ownerPartyId,
            },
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
            clickSignalId,
            summary: msgs.approvedQueuedSummary(ownerPartyId),
            cardStatusLabel: msgs.approvedStatusLabel(ownerPartyId),
            seq: ctx.getSeq(),
          };
          return { ok: true, result: resp };
        }

        case 'notice.submit': {
          if (principal !== 'system:orchestrator' && principal !== 'system:admin') {
            return {
              ok: false,
              code: 'forbidden_method',
              message: "Method 'notice.submit' is restricted to system:orchestrator or system:admin",
            };
          }
          const parsed = NoticeSubmitParamsSchema.safeParse(rawParams);
          if (!parsed.success) {
            return {
              ok: false,
              code: 'bad_request',
              message: parsed.error.issues[0]?.message ?? 'Invalid params for notice.submit',
            };
          }
          if (outboxStore === null) {
            return { ok: false, code: 'internal', message: 'Outbox store is not initialized' };
          }
          const p = parsed.data;
          const now = ctx.clock();

          if (p.mode === 'reaction') {
            const sig = getSignal(ctx.getState(), p.signalId);
            if (sig === undefined || sig.channel === undefined || sig.sourceId === undefined) {
              return {
                ok: false,
                code: 'not_found',
                message: `Signal '${p.signalId}' not found or missing channel metadata for reaction notice`,
              };
            }
            const effectiveReactionIdentity: 'bot' | 'user' = p.identityMode ?? 'bot';
            if (effectiveReactionIdentity === 'user') {
              if (
                !sig.channel.id.startsWith('lark:') ||
                p.emoji !== 'Get' ||
                isForbiddenUserIdentityChannel(sig.channel.id, now)
              ) {
                return {
                  ok: false,
                  code: 'bad_request',
                  message:
                    "Reaction identityMode='user' is only permitted for Lark 'Get' reactions on non-owner channels (I-008-2 / I-008-9)",
                };
              }
            }
            const rawSourceId = sig.sourceId;
            let targetMessageTs = rawSourceId;
            if (targetMessageTs.startsWith(`${sig.channel.id}:`)) {
              targetMessageTs = targetMessageTs.slice(sig.channel.id.length + 1);
            } else if (targetMessageTs.includes(':')) {
              const parts = targetMessageTs.split(':');
              const last = parts[parts.length - 1];
              if (last !== undefined && /^\d+(?:\.\d+)?$/.test(last)) {
                targetMessageTs = last;
              }
            }
            const reactionOutboxId =
              p.outboxId ??
              `react:${sha256Hex(canonicalJson({ signalId: p.signalId, action: p.action, emoji: p.emoji })).slice(0, 32)}`;
            const reactionOpPayload = {
              signalId: p.signalId,
              sourceId: sig.sourceId,
              targetMessageTs,
              action: p.action,
              emoji: p.emoji,
              identityMode: effectiveReactionIdentity,
              ...(p.action === 'remove' && p.reactionId !== undefined
                ? { reactionId: p.reactionId }
                : {}),
            };
            if (outboxStore.getOutbox(reactionOutboxId) === undefined) {
              outboxStore.stageOutbox({
                outboxId: reactionOutboxId,
                origin: 'system_notice',
                intentId: reactionOutboxId,
                commandId: reactionOutboxId,
                partyId: 'system',
                kind: 'notice',
                channelId: sig.channel.id,
                payloadJson: JSON.stringify({
                  kind: 'reaction',
                  ...reactionOpPayload,
                }),
                reactionOpJson: JSON.stringify(reactionOpPayload),
                identityMode: 'bot',
                idempotencyKey: reactionOutboxId,
                idempotencyWindowMs: getDefaultIdempotencyWindowMs(sig.channel.id),
                initialStatus: 'pending',
                createdAt: now,
              });
            }
            return {
              ok: true,
              result: {
                ok: true as const,
                outboxId: reactionOutboxId,
                updated: false,
                seq: ctx.getSeq(),
              },
            };
          }

          if (p.mode === 'auto_reply') {
            const state = ctx.getState();
            const sig = getSignal(state, p.signalId);
            if (
              sig === undefined ||
              sig.channel === undefined ||
              sig.sender === undefined ||
              sig.source === undefined ||
              sig.sourceId === undefined
            ) {
              return {
                ok: false,
                code: 'not_found',
                message: `Signal '${p.signalId}' not found or missing metadata for auto_reply`,
              };
            }
            // I-007-3: U-131 auto_reply is STRICTLY restricted to non-owner DM with the bot itself!
            if (sig.channel.kind !== 'dm' || sig.channel.dmPeer !== 'self_bot') {
              return {
                ok: false,
                code: 'bad_request',
                message:
                  "auto_reply is only permitted for dm signals with dmPeer === 'self_bot'",
              };
            }
            const prof = resolveActiveProfile(ctx);
            if (resolveAuthorizedOwnerParty(prof, state, sig.source, sig.sender.ref).ok) {
              return {
                ok: false,
                code: 'bad_request',
                message: 'auto_reply is forbidden for signals sent by the owner',
              };
            }
            const templateBody = autoReplyTemplates[p.ruleId];
            if (templateBody === undefined || templateBody.trim().length === 0) {
              return {
                ok: false,
                code: 'not_found',
                message: `No compiled auto-reply template configured for ruleId '${p.ruleId}'`,
              };
            }
            const replyOutboxId =
              p.outboxId ??
              `autoreply:${sha256Hex(canonicalJson({ signalId: p.signalId, ruleId: p.ruleId })).slice(0, 32)}`;
            if (outboxStore.getOutbox(replyOutboxId) === undefined) {
              outboxStore.stageOutbox({
                outboxId: replyOutboxId,
                origin: 'system_notice',
                intentId: replyOutboxId,
                commandId: replyOutboxId,
                partyId: 'system',
                kind: 'notice',
                channelId: sig.channel.id,
                payloadJson: JSON.stringify({
                  kind: 'auto_reply',
                  ruleId: p.ruleId,
                  replyToSourceId: sig.sourceId,
                  body: templateBody,
                }),
                identityMode: 'bot',
                autoReplyRuleId: p.ruleId,
                idempotencyKey: replyOutboxId,
                idempotencyWindowMs: getDefaultIdempotencyWindowMs(sig.channel.id),
                initialStatus: 'pending',
                createdAt: now,
              });
            }
            return {
              ok: true,
              result: {
                ok: true as const,
                outboxId: replyOutboxId,
                updated: false,
                seq: ctx.getSeq(),
              },
            };
          }

          // Mode A: notice / card / Hub / pin (STRICT target channel whitelist!)
          if (!isValidCanonicalChannelId(p.channelId)) {
            return {
              ok: false,
              code: 'bad_request',
              message: `Invalid canonical channelId '${p.channelId}'`,
            };
          }
          if (!isAllowedNoticeTargetChannel(p.channelId, now)) {
            return {
              ok: false,
              code: 'forbidden_method',
              message: `Target channel '${p.channelId}' is not an authorized notice/approval/hub/alert channel`,
            };
          }

          if (p.cardSpec !== undefined) {
            const noticeCardCheck = validateAndExtractCardSpecText(p.cardSpec);
            if (!noticeCardCheck.ok) {
              return {
                ok: false,
                code: 'bad_request',
                message: `Invalid cardSpec for notice.submit: ${noticeCardCheck.reason}`,
              };
            }
          }

          const noticePayloadJson = JSON.stringify({
            kind: 'notice',
            ...(p.title !== undefined ? { title: p.title } : {}),
            body: p.body,
            ...(p.cardSpec !== undefined ? { cardSpec: p.cardSpec } : {}),
            ...(p.cardTone !== undefined ? { cardTone: p.cardTone } : {}),
            ...(p.statusFootnote !== undefined ? { statusFootnote: p.statusFootnote } : {}),
          });
          const noticeOutboxId =
            p.outboxId ??
            (p.upsertKey !== undefined
              ? `notice_up:${sha256Hex(canonicalJson({ upsertKey: p.upsertKey, channelId: p.channelId })).slice(0, 32)}`
              : `notice:${sha256Hex(canonicalJson({ channelId: p.channelId, partyId: p.partyId, body: p.body, now })).slice(0, 32)}`);

          let targetOutboxId = noticeOutboxId;
          let updated = false;
          let queuedWhileSending = false;

          if (p.upsertKey !== undefined) {
            const up = outboxStore.upsertNoticeOutbox({
              outboxId: noticeOutboxId,
              partyId: p.partyId,
              itemId: p.itemId ?? null,
              channelId: p.channelId,
              upsertKey: p.upsertKey,
              payloadJson: noticePayloadJson,
              ...(p.statusFootnote !== undefined ? { statusFootnote: p.statusFootnote } : {}),
              ...(p.footnoteOnly !== undefined ? { footnoteOnly: p.footnoteOnly } : {}),
              ...(p.clearActions !== undefined ? { clearActions: p.clearActions } : {}),
              ...(p.pinInChannel !== undefined ? { pinInChannel: p.pinInChannel } : {}),
              ...(p.replyBroadcast !== undefined ? { replyBroadcast: p.replyBroadcast } : {}),
              threadKey: p.threadKey ?? null,
              idempotencyWindowMs: getDefaultIdempotencyWindowMs(p.channelId),
              now,
              expiresAt: p.expiresInMs !== undefined ? now + p.expiresInMs : null,
            });
            if (!up.ok) {
              return {
                ok: false,
                code: 'forbidden_method',
                message: up.reason,
              };
            }
            targetOutboxId = up.outboxId;
            updated = up.updated;
            queuedWhileSending = up.queuedWhileSending;
          } else if (outboxStore.getOutbox(noticeOutboxId) === undefined) {
            outboxStore.stageOutbox({
              outboxId: noticeOutboxId,
              origin: 'system_notice',
              intentId: noticeOutboxId,
              commandId: noticeOutboxId,
              partyId: p.partyId,
              ...(p.itemId !== undefined ? { itemId: p.itemId } : {}),
              kind: 'notice',
              channelId: p.channelId,
              payloadJson: noticePayloadJson,
              pinInChannel: p.pinInChannel === true,
              identityMode: 'bot',
              replyBroadcast: p.replyBroadcast === true,
              threadKey: p.threadKey ?? null,
              idempotencyKey: noticeOutboxId,
              idempotencyWindowMs: getDefaultIdempotencyWindowMs(p.channelId),
              initialStatus: 'pending',
              createdAt: now,
              expiresAt: p.expiresInMs !== undefined ? now + p.expiresInMs : null,
            });
          }

          if (p.actions !== undefined && p.actions.length > 0 && !queuedWhileSending) {
            const actionTtl = p.expiresInMs ?? Math.max(askTtlMs, 24 * 60 * 60_000);
            for (const act of p.actions) {
              outboxStore.createActionToken({
                outboxId: targetOutboxId,
                targetKind: act.targetKind,
                targetRef: act.targetRef,
                optionId: act.optionId ?? null,
                actionKind: act.actionKind,
                label: act.label,
                expectedChannelId: p.channelId,
                expiresAt: now + actionTtl,
                createdAt: now,
              });
            }
          }

          return {
            ok: true,
            result: {
              ok: true as const,
              outboxId: targetOutboxId,
              updated,
              ...(queuedWhileSending ? { queuedWhileSending: true } : {}),
              seq: ctx.getSeq(),
            },
          };
        }

        case 'control.submit': {
          const parsed = ControlSubmitParamsSchema.safeParse(rawParams);
          if (!parsed.success) {
            return {
              ok: false,
              code: 'bad_request',
              message: parsed.error.issues[0]?.message ?? 'Invalid params for control.submit',
            };
          }
          const p = parsed.data;
          let actorPartyId: string;
          let parentPartyId: string | undefined;

          if (principal === 'system:cli' || principal === 'system:admin') {
            if (principal === 'system:cli' && !CliControlKindSchema.safeParse(p.kind).success) {
              return {
                ok: false,
                code: 'forbidden_method',
                message: `Principal 'system:cli' is not permitted to submit control kind '${p.kind}'`,
              };
            }
            actorPartyId = 'system';
          } else if (isHostSystemPrincipal(principal)) {
            if (!SessionControlKindSchema.safeParse(p.kind).success || p.kind === 'lamb_report') {
              return {
                ok: false,
                code: 'forbidden_method',
                message: `Host principal '${principal}' is not permitted to submit control kind '${p.kind}'`,
              };
            }
            const bound =
              p.sessionId !== undefined ? sessionIndex.bySession.get(p.sessionId) : undefined;
            if (bound === undefined || bound.closed === true) {
              return {
                ok: false,
                code: 'forbidden_actor',
                message: 'Unbound host session cannot invoke control.submit',
              };
            }
            if (isLambPartyId(bound.ownerParty)) {
              return {
                ok: false,
                code: 'forbidden_actor',
                message: 'Lamb session cannot invoke non-lamb control commands via host principal',
              };
            }
            actorPartyId = bound.ownerParty;
          } else if (parsedPrincipal.kind === 'party') {
            if (isLambPartyId(parsedPrincipal.partyId)) {
              if (p.kind !== 'lamb_report') {
                return {
                  ok: false,
                  code: 'forbidden_method',
                  message: `Lamb principal '${principal}' may only submit control kind 'lamb_report'`,
                };
              }
              const lambMeta = ctx.getEphemeralPrincipalMeta(principal);
              if (lambMeta?.parentPartyId === undefined) {
                return {
                  ok: false,
                  code: 'forbidden_actor',
                  message: `Lamb principal '${principal}' has no bound parentPartyId`,
                };
              }
              actorPartyId = parsedPrincipal.partyId;
              parentPartyId = lambMeta.parentPartyId;
            } else {
              if (!SessionControlKindSchema.safeParse(p.kind).success || p.kind === 'lamb_report') {
                return {
                  ok: false,
                  code: 'forbidden_method',
                  message: `Party principal '${principal}' is not permitted to submit control kind '${p.kind}'`,
                };
              }
              actorPartyId = parsedPrincipal.partyId;
            }
          } else {
            return {
              ok: false,
              code: 'forbidden_method',
              message: `Principal '${principal}' cannot invoke control.submit`,
            };
          }

          // Spec 007 I-007-2: `forward` derives authoritative `ownerVerified` from ledger signal, NEVER trusts caller!
          // Also strip `parentPartyId` from lamb callers so a lamb can NEVER spoof its parent target!
          const sanitizedPayload: Record<string, unknown> = { ...p.payload };
          if (parentPartyId !== undefined) {
            delete sanitizedPayload.parentPartyId;
          }
          let ownerVerified: boolean | undefined;
          if (p.kind === 'forward') {
            delete sanitizedPayload.ownerVerified;
            const fwdSigId = sanitizedPayload.signalId;
            if (typeof fwdSigId !== 'string' || fwdSigId.trim().length === 0) {
              return {
                ok: false,
                code: 'bad_request',
                message: "control.submit(kind='forward') requires payload.signalId",
              };
            }
            const targetSig = getSignal(ctx.getState(), fwdSigId);
            if (targetSig === undefined || targetSig.source === undefined || targetSig.sender === undefined) {
              return {
                ok: false,
                code: 'not_found',
                message: `Signal '${fwdSigId}' not found or missing sender metadata for forward`,
              };
            }
            const prof = resolveActiveProfile(ctx);
            ownerVerified = resolveAuthorizedOwnerParty(
              prof,
              ctx.getState(),
              targetSig.source,
              targetSig.sender.ref,
            ).ok;
          }

          const principalHash = sha256Hex(principal).slice(0, 12);
          const signalId = `ctrl:${principalHash}:${p.requestId}`;
          const cmdId = `sig_ctrl:${principalHash}:${p.requestId}`;
          const alreadyExists = getSignal(ctx.getState(), signalId) !== undefined;

          if (!alreadyExists) {
            const controlBody = JSON.stringify({
              kind: p.kind,
              actorPartyId,
              principal,
              ...(p.sessionId !== undefined ? { sessionId: p.sessionId } : {}),
              ...(parentPartyId !== undefined ? { parentPartyId } : {}),
              ...(ownerVerified !== undefined ? { ownerVerified } : {}),
              payload: sanitizedPayload,
            });
            await ctx.ingestSignalInternal({
              id: cmdId,
              principal: 'system:gate',
              skeleton: {
                signalId,
                source: 'internal:control',
                sourceId: `${principalHash}:${p.requestId}`,
                channel: { id: 'internal:control', kind: 'internal' },
                sender: { ref: actorPartyId, kind: 'app' },
                sentAt: ctx.clock(),
                refs: { mentions: [] },
                contentType: 'text',
                bodyHash: EMPTY_BODY_SHA256,
                bodyBytes: 0,
              },
              body: controlBody,
            });
          }

          return {
            ok: true,
            result: {
              ok: true as const,
              signalId,
              replayed: alreadyExists,
              seq: ctx.getSeq(),
            },
          };
        }

        case 'query.duty': {
          const parsed = QueryDutyParamsSchema.safeParse(rawParams);
          if (!parsed.success) {
            return {
              ok: false,
              code: 'bad_request',
              message: parsed.error.issues[0]?.message ?? 'Invalid params for query.duty',
            };
          }
          const state = ctx.getState();
          const allDeliveries = listDeliveries(state);
          const pendingDeliveries = allDeliveries.filter(
            (d) => d.status === 'queued' || d.status === 'dispatched' || d.status === 'started',
          );
          const sessions = listSessions(state).map((s) => {
            const active = pendingDeliveries.find((d) => d.hostSessionRef === s.hostSessionRef);
            const queuedCount = pendingDeliveries.filter(
              (d) => d.targetParty === s.partyId && d.status === 'queued',
            ).length;
            const role: 'main' | 'lamb' = isLambPartyId(s.partyId) ? 'lamb' : 'main';
            return {
              sessionId: s.hostSessionRef,
              partyId: s.partyId,
              hostKind: s.hostKind,
              sessionRole: role,
              lifecycle: s.lifecycle,
              status: s.status,
              activeDeliveryId: active?.id ?? null,
              activeDeliveryStatus: active?.status ?? null,
              activeItemId: active?.itemId ?? null,
              queuedDeliveries: queuedCount,
              updatedAt: s.closedAt ?? s.boundAt,
            };
          });
          const activeItems = listItems(state)
            .filter((it) => it.status === 'open')
            .map((it) => ({
              itemId: it.id,
              title: it.title,
              responsible: it.responsible,
              stopped: it.stop !== undefined,
              lastActivityAt: it.lastActivityAt,
              signalCount: it.signals.length,
            }));
          const openObligations = listObligations(state)
            .filter((ob) => ob.status !== 'closed')
            .map((ob) => ({
              obligationId: ob.id,
              itemId: ob.itemId,
              debtor: ob.debtor,
              creditor: ob.creditor,
              owes: ob.owes,
              status: ob.status,
              claimSource: ob.claimSource ?? null,
              createdAt: ob.createdAt,
            }));
          const openAsksCount =
            outboxStore?.listPendingAsks(200).filter((a) => a.status === 'open').length ?? 0;
          const outboxCounts = outboxStore?.countByStatus() ?? {
            staged: 0,
            pending: 0,
            sending: 0,
            sent: 0,
            shadow_suppressed: 0,
            ambiguous: 0,
            failed_permanent: 0,
            quarantined_legacy: 0,
            audience_drifted: 0,
          };
          const now = ctx.clock();
          const verifiedOwnerOnlyHubIds = (outboxStore?.listVerifiedOwnerOnlyChannels(now) ?? [])
            .filter((r) => r.ownerOnly && !r.isOwnerBotDm)
            .map((r) => r.channelId);
          const ownerBotDmChannelIds = outboxStore?.listOwnerBotDmChannelIds() ?? [];
          const loops: DutyLoopSummary[] = [];
          const dataDirForLoops =
            outboxStore !== null ? dirname(outboxStore.dbPath) : options.profileStateDir;
          if (dataDirForLoops !== undefined) {
            const orchDbPath = join(dataDirForLoops, 'orchestrator.db');
            if (existsSync(orchDbPath)) {
              let roDb: DatabaseSync | null = null;
              try {
                roDb = new DatabaseSync(`${pathToFileURL(orchDbPath).href}?mode=ro`, {
                  readOnly: true,
                });
                roDb.exec('PRAGMA query_only = ON; PRAGMA busy_timeout = 1000;');
                const hasState = roDb
                  .prepare(`SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'loop_state'`)
                  .get();
                if (hasState !== undefined) {
                  const activeCounts = new Map<string, number>();
                  const hasItems = roDb
                    .prepare(`SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'loop_items'`)
                    .get();
                  if (hasItems !== undefined) {
                    const cntRows = roDb
                      .prepare(
                        `SELECT loop_id, COUNT(*) AS cnt FROM loop_items WHERE status = 'active' GROUP BY loop_id`,
                      )
                      .all();
                    for (const cr of cntRows) {
                      if (cr !== null && typeof cr === 'object') {
                        const lid: unknown = Reflect.get(cr, 'loop_id');
                        const cnt: unknown = Reflect.get(cr, 'cnt');
                        if (typeof lid === 'string' && typeof cnt === 'number') {
                          activeCounts.set(lid, cnt);
                        }
                      }
                    }
                  }
                  const approvedSet = new Set<string>();
                  const hasHashes = roDb
                    .prepare(`SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'loop_hashes'`)
                    .get();
                  if (hasHashes !== undefined) {
                    const hashRows = roDb.prepare(`SELECT loop_id FROM loop_hashes`).all();
                    for (const hr of hashRows) {
                      if (hr !== null && typeof hr === 'object') {
                        const lid: unknown = Reflect.get(hr, 'loop_id');
                        if (typeof lid === 'string') approvedSet.add(lid);
                      }
                    }
                  }
                  const stateRows = roDb
                    .prepare(
                      `SELECT loop_id, autonomy, paused, pause_reason, last_run_at FROM loop_state ORDER BY loop_id ASC`,
                    )
                    .all();
                  for (const sr of stateRows) {
                    if (sr === null || typeof sr !== 'object') continue;
                    const lidVal: unknown = Reflect.get(sr, 'loop_id');
                    if (typeof lidVal !== 'string' || lidVal.length === 0) continue;
                    const autoVal: unknown = Reflect.get(sr, 'autonomy');
                    const autonomy: 'shadow' | 'supervised' | 'autonomous' =
                      autoVal === 'shadow' || autoVal === 'autonomous' ? autoVal : 'supervised';
                    const pausedVal: unknown = Reflect.get(sr, 'paused');
                    const pauseReasonVal: unknown = Reflect.get(sr, 'pause_reason');
                    const lastRunVal: unknown = Reflect.get(sr, 'last_run_at');
                    loops.push({
                      loopId: lidVal,
                      name: lidVal,
                      autonomy,
                      paused: pausedVal === 1 || pausedVal === true,
                      pauseReason: typeof pauseReasonVal === 'string' ? pauseReasonVal : null,
                      hashApproved: approvedSet.has(lidVal),
                      activeItemsCount: activeCounts.get(lidVal) ?? 0,
                      lastRunAt: typeof lastRunVal === 'number' ? lastRunVal : null,
                    });
                  }
                }
              } catch {
                // Non-fatal: orchestrator.db may not have loop tables initialized yet
              } finally {
                roDb?.close();
              }
            }
          }
          return {
            ok: true,
            result: {
              sessions,
              activeItems,
              pendingDeliveries: pendingDeliveries.map((d) => ({
                deliveryId: d.id,
                targetParty: d.targetParty,
                itemId: d.itemId ?? null,
                status: d.status,
                priority: d.priority,
                attempt: d.attempt,
                createdAt: d.createdAt,
              })),
              openObligations,
              openAsksCount,
              outboxCounts,
              verifiedOwnerOnlyHubIds,
              ownerBotDmChannelIds,
              loops,
              seq: ctx.getSeq(),
            },
          };
        }

        case 'web.registerEndpoint': {
          if (principal !== 'system:channel' && principal !== 'system:admin') {
            return {
              ok: false,
              code: 'forbidden_method',
              message: "Method 'web.registerEndpoint' is restricted to system:channel or system:admin",
            };
          }
          const parsed = WebRegisterEndpointParamsSchema.safeParse(rawParams);
          if (!parsed.success) {
            return {
              ok: false,
              code: 'bad_request',
              message: parsed.error.issues[0]?.message ?? 'Invalid params for web.registerEndpoint',
            };
          }
          if (outboxStore === null) {
            return { ok: false, code: 'internal', message: 'Outbox store is not initialized' };
          }
          outboxStore.setWebEndpoint(parsed.data.webUrl, ctx.clock());
          return { ok: true, result: { ok: true as const } };
        }

        case 'web.issueBootstrapLink': {
          if (principal !== 'system:cli' && principal !== 'system:admin') {
            return {
              ok: false,
              code: 'forbidden_method',
              message: "Method 'web.issueBootstrapLink' is restricted to system:cli or system:admin",
            };
          }
          const parsed = WebIssueBootstrapLinkParamsSchema.safeParse(rawParams);
          if (!parsed.success) {
            return {
              ok: false,
              code: 'bad_request',
              message:
                parsed.error.issues[0]?.message ?? 'Invalid params for web.issueBootstrapLink',
            };
          }
          if (outboxStore === null) {
            return { ok: false, code: 'internal', message: 'Outbox store is not initialized' };
          }
          const issued = outboxStore.issueWebBootstrapCode(
            parsed.data.ttlMs ?? 5 * 60_000,
            ctx.clock(),
          );
          if (issued === null) {
            return {
              ok: false,
              code: 'not_found',
              message: 'Web workbench endpoint is not currently registered (is sd2 up running?)',
            };
          }
          return {
            ok: true,
            result: {
              ok: true as const,
              url: issued.url,
              expiresAt: issued.expiresAt,
            },
          };
        }

        case 'web.redeemBootstrapCode': {
          if (principal !== 'system:channel' && principal !== 'system:admin') {
            return {
              ok: false,
              code: 'forbidden_method',
              message:
                "Method 'web.redeemBootstrapCode' is restricted to system:channel or system:admin",
            };
          }
          const parsed = WebRedeemBootstrapCodeParamsSchema.safeParse(rawParams);
          if (!parsed.success) {
            return {
              ok: false,
              code: 'bad_request',
              message:
                parsed.error.issues[0]?.message ?? 'Invalid params for web.redeemBootstrapCode',
            };
          }
          if (outboxStore === null) {
            return { ok: false, code: 'internal', message: 'Outbox store is not initialized' };
          }
          const redeemed = outboxStore.redeemWebBootstrapCode(parsed.data.code, ctx.clock());
          return {
            ok: true,
            result: redeemed,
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
