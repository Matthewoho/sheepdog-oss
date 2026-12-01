import {
  ChannelDeliveryError,
  getSheepdogMessages,
  parseCanonicalChannelId,
  type ChannelAudienceFact,
  type ChannelCapabilities,
  type ChannelCardUpdate,
  type ChannelInboundEvent,
  type ChannelInboundSink,
  type ChannelMessageRef,
  type ChannelPlugin,
  type ChannelProbeResult,
  type ChannelSendResult,
  type ChannelSignalAttachment,
  type OutboundMessage,
  type SheepdogLocale,
} from '@sheepdog/channel';
import { SecretRedactor } from '@sheepdog/channel/runtime';
import { buildSlackBlocks, buildSlackCardUpdateBlocks } from './blocks.js';
import { downloadSlackMediaSafe, type SlackDownloadableFile } from './media.js';
import {
  extractSlackFiles,
  normalizeSlackBlockActions,
  normalizeSlackEvent,
} from './verify.js';

export const SLACK_CAPABILITIES: ChannelCapabilities = {
  interactiveCards: true,
  inPlaceCardUpdate: true,
  threads: true,
  reactions: true,
  supportsEdit: true,
  supportsRedact: true,
  // Slack chat.postMessage has NO native server-side deduplication key!
  idempotencyWindowMs: 0,
  maxMessageChars: 3000,
  maxCallbackBytes: 2000,
};

export interface SlackChannelOptions {
  /** Bot User OAuth Token (`xoxb-...`) — required. */
  readonly botToken: string;
  /** Optional User OAuth Token (`xoxp-...`) for Option 1A personal DM/group real-time parity & `U-051` reply identity. */
  readonly userToken?: string;
  /** App-Level Token (`xapp-...`) for Socket Mode. */
  readonly appToken?: string;
  readonly signingSecret?: string;
  /** Owner's Slack User ID (`U...`) for pinning `ownerBotDmChannelId` and verifying `#sheepdog-hub` `ownerOnly`. */
  readonly ownerUserId?: string;
  /** Optional canonical or raw `#sheepdog-hub` channel ID (`slack:G...` or `G...`). */
  readonly hubChannelId?: string;
  /** Media download directory strictly OUTSIDE `<dataDir>` protected root (e.g. `~/.cache/sheepdog-media`). */
  readonly mediaDir?: string;
  /** Test-only host allowlist for media download fixtures (empty in production -> strictly `*.slack.com`). */
  readonly allowedMediaHosts?: readonly string[];
  readonly apiBaseUrl?: string;
  readonly locale?: SheepdogLocale;
  readonly redactor?: SecretRedactor;
  /** Retained for configuration compatibility; DM internal status always requires positive `users.info` verification (except `auth.test`-verified self-identities). */
  readonly internalUserIds?: readonly string[];
  readonly audienceTtlMs?: number;
  readonly requestTimeoutMs?: number;
  readonly sleepDriftCheckMs?: number;
  readonly reconnectBaseDelayMs?: number;
  /** Debounce delay before confirming `hello.num_connections > 1` (default 3000ms to avoid lid-sleep false kills). */
  readonly competingConsumerDebounceMs?: number;
  /** Overlap window in seconds subtracted from frozen disconnect watermark during catch-up (default 180s). */
  readonly catchUpOverlapSec?: number;
  /** TTL for `users.info` resolution cache (default 6 hours). */
  readonly userInfoCacheTtlMs?: number;
  readonly getWatermark?: () => string | null;
  readonly setWatermark?: (ts: string) => void;
  readonly onHubOwnerOnlyRevoked?: (channelId: string, reason: string) => void;
  readonly onMediaDownloaded?: (signalId: string, attachment: ChannelSignalAttachment) => void;
  readonly onMediaRejected?: (signalId: string, fileId: string, reason: string) => void;
}

export interface SlackChannelPlugin extends ChannelPlugin {
  getOwnerBotDmChannelId(): string | null;
  isHubMirroringHalted(): boolean;
  catchUpSinceWatermark(
    sink: ChannelInboundSink,
    watermarkSec: number,
    signal?: AbortSignal,
  ): Promise<{ readonly channelsScanned: number; readonly eventsSpooled: number }>;
}

const SLACK_AUTH_ERRORS = new Set([
  'invalid_auth',
  'token_revoked',
  'token_expired',
  'account_inactive',
  'not_authed',
  'missing_scope',
]);

const SLACK_PERMANENT_ERRORS = new Set([
  'channel_not_found',
  'is_archived',
  'not_in_channel',
  'cant_update_message',
  'message_not_found',
  'restricted_action',
  'msg_too_long',
  'no_text',
  'invalid_arguments',
]);

const SLACK_BLOCK_FALLBACK_ERRORS = new Set([
  'invalid_blocks',
  'invalid_blocks_format',
  'msg_too_long',
]);

const MAX_KNOWN_OUTBOUND_IDS = 5_000;

function getObj(v: unknown): object | null {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? v : null;
}

function getStr(o: object | null, k: string): string | undefined {
  if (o === null || !Object.hasOwn(o, k)) return undefined;
  const v: unknown = Reflect.get(o, k);
  return typeof v === 'string' ? v : undefined;
}

function getBool(o: object | null, k: string): boolean | undefined {
  if (o === null || !Object.hasOwn(o, k)) return undefined;
  const v: unknown = Reflect.get(o, k);
  return typeof v === 'boolean' ? v : undefined;
}

function getNum(o: object | null, k: string): number | undefined {
  if (o === null || !Object.hasOwn(o, k)) return undefined;
  const v: unknown = Reflect.get(o, k);
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

function isPreSendNetworkError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const cause: unknown = Reflect.get(err, 'cause');
  const causeObj = getObj(cause);
  const code = getStr(causeObj, 'code') ?? getStr(err, 'code');
  return code === 'ECONNREFUSED' || code === 'ENOTFOUND' || code === 'EAI_AGAIN';
}

function parseRetryAfterMs(headerVal: string | null): number {
  if (headerVal === null) return 5_000;
  const sec = Number(headerVal);
  if (!Number.isFinite(sec) || sec <= 0) return 5_000;
  return Math.min(Math.ceil(sec * 1000), 120_000);
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) return Promise.resolve();
  return new Promise((resolveSleep) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolveSleep();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      resolveSleep();
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function wsMessageDataToString(data: unknown): string {
  if (typeof data === 'string') return data;
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8');
  if (ArrayBuffer.isView(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('utf8');
  }
  return '';
}

function normalizeCanonicalHubId(raw: string | undefined): string | null {
  if (raw === undefined || raw.trim().length === 0) return null;
  const trimmed = raw.trim();
  if (trimmed.startsWith('slack:')) return trimmed;
  return `slack:${trimmed}`;
}

interface ParsedPersistedWatermark {
  readonly lastEventTsSec: number | null;
  readonly lastEventTsStr: string | undefined;
  readonly failedCatchupFloorSec: number | null;
}

function parsePersistedWatermark(raw: string | null | undefined): ParsedPersistedWatermark {
  if (raw === null || raw === undefined) {
    return { lastEventTsSec: null, lastEventTsStr: undefined, failedCatchupFloorSec: null };
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { lastEventTsSec: null, lastEventTsStr: undefined, failedCatchupFloorSec: null };
  }
  if (trimmed.startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      const obj = getObj(parsed);
      if (obj !== null) {
        const lastEventTsStr = getStr(obj, 'lastEventTs');
        const parsedLast = lastEventTsStr !== undefined ? Number(lastEventTsStr) : NaN;
        const lastEventTsSec =
          Number.isFinite(parsedLast) && parsedLast > 0 ? parsedLast : null;
        const floorRaw = getNum(obj, 'failedCatchupFloorSec');
        const failedCatchupFloorSec =
          floorRaw !== undefined && Number.isFinite(floorRaw) && floorRaw > 0 ? floorRaw : null;
        return {
          lastEventTsSec,
          lastEventTsStr: lastEventTsSec !== null ? lastEventTsStr : undefined,
          failedCatchupFloorSec,
        };
      }
    } catch {
      return { lastEventTsSec: null, lastEventTsStr: undefined, failedCatchupFloorSec: null };
    }
  }
  const sec = Number(trimmed);
  if (Number.isFinite(sec) && sec > 0) {
    return { lastEventTsSec: sec, lastEventTsStr: trimmed, failedCatchupFloorSec: null };
  }
  return { lastEventTsSec: null, lastEventTsStr: undefined, failedCatchupFloorSec: null };
}

interface CachedUserInfo {
  readonly userId: string;
  readonly displayName: string;
  readonly isExternal: boolean;
  readonly expiresAt: number;
}

/**
 * Slack Dual-Token (`xoxb-` + `xoxp-` + `xapp-`) ChannelPlugin (Spec 007 Wave 2a / 2b):
 * - Native Node `globalThis.WebSocket` Socket Mode (`apps.connections.open`), zero external SDK.
 * - Spool-Before-ACK: awaits `sink.onEvent(ev)` before replying `{ envelope_id }` (<3s).
 * - 3s debounce re-confirmation on `hello.num_connections > 1` (prevents false kills after laptop sleep).
 * - Frozen-watermark + 180s overlap + paginated `users.conversations` -> `conversations.history` +
 *   active-thread `conversations.replies(include_all_metadata=true)` catch-up on reconnect.
 * - Post-ACK async anti-SSRF media downloader to `<mediaDir>` outside `<dataDir>`.
 * - Strict `#sheepdog-hub` `ownerOnly` verification on `member_joined_channel` & reconnect (revokes BOTH approval & mirroring).
 * - `U-051` auto identity routing (`xoxp-` for personal DM / bot-absent group replies; `xoxb-` for bot-present groups, owner cards, notices, reactions, pins).
 * - `U-093` orange (`#f59e0b`) / blue (`#3b82f6`) `attachments[].color` cards + deterministic button ordering + 50-block cap.
 */
export function createSlackChannelPlugin(options: SlackChannelOptions): SlackChannelPlugin {
  const apiBase = (options.apiBaseUrl ?? 'https://slack.com/api').replace(/\/+$/, '');
  const redactor = options.redactor ?? new SecretRedactor();
  redactor.register(options.botToken);
  redactor.register(options.userToken);
  redactor.register(options.appToken);
  redactor.register(options.signingSecret);

  const audienceTtlMs = options.audienceTtlMs ?? 300_000;
  const requestTimeoutMs = options.requestTimeoutMs ?? 10_000;
  const sleepDriftCheckMs = options.sleepDriftCheckMs ?? 15_000;
  const reconnectBaseDelayMs = options.reconnectBaseDelayMs ?? 1_000;
  const competingConsumerDebounceMs = options.competingConsumerDebounceMs ?? 3_000;
  const catchUpOverlapSec = options.catchUpOverlapSec ?? 180;
  const userInfoCacheTtlMs = options.userInfoCacheTtlMs ?? 6 * 3_600_000;
  const canonicalHubChannelId = normalizeCanonicalHubId(options.hubChannelId);

  let selfBotId: string | undefined;
  let selfUserId: string | undefined;
  let selfAppId: string | undefined;
  let selfTeamId: string | undefined;
  let verifiedUserTokenUserId: string | undefined;
  let userTokenRejected = false;
  let effectiveOwnerUserId: string | undefined = options.ownerUserId;
  let ownerBotDmChannelId: string | null = null;
  let hubMirrorsHalted = false;
  let hubVerifiedOnce = false;
  let hubInitialVerifyPromise: Promise<boolean> | null = null;
  let hubAudienceSeq = 0;
  let lastHubRevokedObservedAt = 0;
  let lastHubRevokedSeq = 0;
  let inboundAbort: AbortController | null = null;
  let inboundLoop: Promise<void> | null = null;
  let activeWs: WebSocket | null = null;
  let lastSeenEventTsSec: number | null = null;
  let latestLiveTsStr: string | undefined;
  let failedCatchupFloorSec: number | null = null;
  const knownOutboundIds = new Set<string>();
  const botInChannelCache = new Map<string, boolean>();
  const userInfoCache = new Map<string, CachedUserInfo>();
  const dmPeerLabelCache = new Map<string, { readonly label: string; readonly expiresAt: number }>();
  const activeMediaDownloads = new Set<Promise<void>>();
  const trackedThreadRoots = new Map<string, Set<string>>();
  const MAX_TRACKED_THREADS_PER_CHANNEL = 50;

  function getUsableUserToken(): string | undefined {
    if (userTokenRejected || options.userToken === undefined || options.userToken.length === 0) {
      return undefined;
    }
    return options.userToken;
  }

  function isVerifiedSelfIdentity(userId: string): boolean {
    if (selfTeamId === undefined || selfTeamId.length === 0) return false;
    if (selfUserId !== undefined && userId === selfUserId) return true;
    if (verifiedUserTokenUserId !== undefined && userId === verifiedUserTokenUserId) return true;
    return false;
  }

  function trackThreadRoot(rawChannelId: string, threadTs: string | undefined): void {
    if (threadTs === undefined || threadTs.trim().length === 0) return;
    const chId = rawChannelId.startsWith('slack:') ? rawChannelId.slice(6) : rawChannelId;
    let set = trackedThreadRoots.get(chId);
    if (set === undefined) {
      set = new Set<string>();
      trackedThreadRoots.set(chId, set);
    }
    if (set.has(threadTs)) {
      set.delete(threadTs);
    }
    set.add(threadTs);
    while (set.size > MAX_TRACKED_THREADS_PER_CHANNEL) {
      const oldest = set.values().next().value;
      if (oldest !== undefined) set.delete(oldest);
      else break;
    }
  }

  function trackOutboundId(outboxId: string): void {
    knownOutboundIds.add(outboxId);
    if (knownOutboundIds.size > MAX_KNOWN_OUTBOUND_IDS) {
      const oldest = knownOutboundIds.values().next().value;
      if (oldest !== undefined) knownOutboundIds.delete(oldest);
    }
  }

  function persistWatermarkFloor(): void {
    if (failedCatchupFloorSec !== null) {
      options.setWatermark?.(
        JSON.stringify({
          lastEventTs: latestLiveTsStr ?? failedCatchupFloorSec.toFixed(6),
          failedCatchupFloorSec,
        }),
      );
    } else if (latestLiveTsStr !== undefined) {
      options.setWatermark?.(latestLiveTsStr);
    }
  }

  function advanceWatermark(tsStr: string | undefined, forcePersist = false): void {
    if (tsStr === undefined) return;
    const sec = Number(tsStr);
    if (!Number.isFinite(sec) || sec <= 0) return;
    let updated = false;
    if (lastSeenEventTsSec === null || sec > lastSeenEventTsSec) {
      lastSeenEventTsSec = sec;
      latestLiveTsStr = tsStr;
      updated = true;
    }
    // NEVER advance persisted watermark past an active failed catch-up floor!
    if (failedCatchupFloorSec === null && (updated || forcePersist)) {
      options.setWatermark?.(latestLiveTsStr ?? tsStr);
    }
  }

  async function callSlackApi(
    method: string,
    body: Record<string, unknown>,
    token: string,
    signal?: AbortSignal,
    encoding: 'json' | 'form' = 'json',
  ): Promise<{ readonly httpStatus: number; readonly retryAfterMs?: number; readonly data: object }> {
    const reqAc = new AbortController();
    const timer = setTimeout(() => reqAc.abort(), requestTimeoutMs);
    const onParentAbort = (): void => reqAc.abort();
    if (signal !== undefined) {
      if (signal.aborted) {
        clearTimeout(timer);
        throw new ChannelDeliveryError('ambiguous', `Slack ${method} aborted`);
      }
      signal.addEventListener('abort', onParentAbort, { once: true });
    }

    try {
      let reqBody: string;
      let contentType: string;
      if (encoding === 'form') {
        const params = new URLSearchParams();
        for (const [k, v] of Object.entries(body)) {
          if (typeof v === 'string') {
            params.set(k, v);
          } else if (typeof v === 'number' || typeof v === 'boolean') {
            params.set(k, String(v));
          }
        }
        reqBody = params.toString();
        contentType = 'application/x-www-form-urlencoded; charset=utf-8';
      } else {
        reqBody = JSON.stringify(body);
        contentType = 'application/json; charset=utf-8';
      }

      const res = await fetch(`${apiBase}/${method}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': contentType,
        },
        body: reqBody,
        signal: reqAc.signal,
      });

      if (res.status === 429) {
        const retryAfterMs = parseRetryAfterMs(res.headers.get('retry-after'));
        throw new ChannelDeliveryError('rate_limited', `Slack ${method} rate limited (HTTP 429)`, retryAfterMs);
      }
      if (res.status === 401 || res.status === 403) {
        throw new ChannelDeliveryError('auth_paused', `Slack ${method} auth error (HTTP ${String(res.status)})`);
      }
      if (res.status >= 500) {
        throw new ChannelDeliveryError('ambiguous', `Slack ${method} server error (HTTP ${String(res.status)})`);
      }

      let parsed: unknown;
      try {
        parsed = await res.json();
      } catch (err) {
        throw new ChannelDeliveryError(
          'ambiguous',
          `Slack ${method} invalid JSON response: ${redactor.redactError(err)}`,
        );
      }
      const obj = getObj(parsed);
      if (obj === null) {
        throw new ChannelDeliveryError('ambiguous', `Slack ${method} non-object response`);
      }
      return { httpStatus: res.status, data: obj };
    } catch (err) {
      if (err instanceof ChannelDeliveryError) {
        throw err;
      }
      if (isPreSendNetworkError(err)) {
        throw new ChannelDeliveryError(
          'retryable_pre_send',
          `Slack ${method} connection refused/DNS failure: ${redactor.redactError(err)}`,
        );
      }
      throw new ChannelDeliveryError(
        'ambiguous',
        `Slack ${method} transport error: ${redactor.redactError(err)}`,
      );
    } finally {
      clearTimeout(timer);
      if (signal !== undefined) {
        signal.removeEventListener('abort', onParentAbort);
      }
    }
  }

  function classifySlackApiError(method: string, slackError: string): ChannelDeliveryError {
    if (SLACK_AUTH_ERRORS.has(slackError)) {
      return new ChannelDeliveryError('auth_paused', `Slack ${method} auth failure: ${slackError}`);
    }
    if (SLACK_PERMANENT_ERRORS.has(slackError)) {
      return new ChannelDeliveryError('permanent', `Slack ${method} rejected: ${slackError}`);
    }
    return new ChannelDeliveryError('ambiguous', `Slack ${method} error: ${slackError}`);
  }

  async function resolveUserInfo(
    userId: string,
    signal?: AbortSignal,
    bypassCache = false,
  ): Promise<CachedUserInfo | null> {
    const now = Date.now();
    const cached = userInfoCache.get(userId);
    if (!bypassCache && cached !== undefined && cached.expiresAt > now) {
      return cached;
    }
    try {
      let res = await callSlackApi('users.info', { user: userId }, options.botToken, signal, 'form').catch(
        () => null,
      );
      const usableUserToken = getUsableUserToken();
      if (
        (res === null || getBool(res.data, 'ok') !== true) &&
        usableUserToken !== undefined
      ) {
        res = await callSlackApi('users.info', { user: userId }, usableUserToken, signal, 'form').catch(
          () => null,
        );
      }
      if (res === null || getBool(res.data, 'ok') !== true) return null;
      const u = getObj(Reflect.get(res.data, 'user'));
      if (u === null) return null;
      const profile = getObj(Reflect.get(u, 'profile'));
      const displayName =
        getStr(profile, 'display_name') ||
        getStr(profile, 'real_name') ||
        getStr(u, 'real_name') ||
        getStr(u, 'name') ||
        userId;
      const userTeamId = getStr(u, 'team_id');
      // Require positive proof of matching workspace `team_id`; missing `selfTeamId` or `userTeamId` fails closed.
      const isExternal =
        getBool(u, 'is_stranger') === true ||
        getBool(u, 'is_restricted') === true ||
        getBool(u, 'is_ultra_restricted') === true ||
        selfTeamId === undefined ||
        userTeamId === undefined ||
        userTeamId !== selfTeamId;
      const entry: CachedUserInfo = {
        userId,
        displayName,
        isExternal,
        expiresAt: now + userInfoCacheTtlMs,
      };
      userInfoCache.set(userId, entry);
      return entry;
    } catch {
      return null;
    }
  }

  async function resolveDmPeerLabel(
    rawChannelId: string | undefined,
    signal?: AbortSignal,
  ): Promise<string | undefined> {
    if (rawChannelId === undefined) return undefined;
    const m = /^(?:slack:)?(D[A-Z0-9]{4,32})$/.exec(rawChannelId.trim());
    if (m === null || m[1] === undefined) return undefined;
    const dmId = m[1];
    const now = Date.now();
    const cached = dmPeerLabelCache.get(dmId);
    if (cached !== undefined && cached.expiresAt > now) {
      return cached.label;
    }
    try {
      const lookupToken =
        dmId === ownerBotDmChannelId ? options.botToken : (getUsableUserToken() ?? options.botToken);
      const infoRes = await callSlackApi('conversations.info', { channel: dmId }, lookupToken, signal, 'form');
      if (getBool(infoRes.data, 'ok') !== true) return undefined;
      const chObj = getObj(Reflect.get(infoRes.data, 'channel'));
      const peerUserId = getStr(chObj, 'user');
      if (peerUserId === undefined || peerUserId.length === 0) return undefined;
      const uInfo = await resolveUserInfo(peerUserId, signal);
      const label = getSheepdogMessages(options.locale).dmWithPeer(
        uInfo !== null ? uInfo.displayName : peerUserId,
      );
      dmPeerLabelCache.set(dmId, { label, expiresAt: now + userInfoCacheTtlMs });
      return label;
    } catch {
      return undefined;
    }
  }

  async function fetchAllMembers(
    externalChannelId: string,
    token: string,
    signal?: AbortSignal,
  ): Promise<readonly string[] | null> {
    const members: string[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 20; page += 1) {
      const res = await callSlackApi(
        'conversations.members',
        {
          channel: externalChannelId,
          limit: '1000',
          ...(cursor !== undefined && cursor.length > 0 ? { cursor } : {}),
        },
        token,
        signal,
        'form',
      );
      if (getBool(res.data, 'ok') !== true) {
        return null;
      }
      const rawMembers: unknown = Reflect.get(res.data, 'members');
      if (!Array.isArray(rawMembers)) return null;
      for (const m of rawMembers) {
        if (typeof m === 'string') members.push(m);
      }
      const meta = getObj(Reflect.get(res.data, 'response_metadata'));
      const next = getStr(meta, 'next_cursor');
      if (next === undefined || next.length === 0) {
        cursor = undefined;
        break;
      }
      cursor = next;
    }
    // Fail closed if pagination hit the 20-page ceiling with remaining members (truncated list).
    if (cursor !== undefined && cursor.length > 0) {
      return null;
    }
    return members;
  }

  function schedulePostAckMediaDownloads(
    signalId: string,
    files: readonly SlackDownloadableFile[],
    signal?: AbortSignal,
  ): void {
    const mediaDir = options.mediaDir;
    if (mediaDir === undefined || files.length === 0) return;
    const downloadToken = getUsableUserToken() ?? options.botToken;
    for (const file of files) {
      const task = downloadSlackMediaSafe({
        file,
        token: downloadToken,
        mediaDir,
        signalId,
        ...(options.allowedMediaHosts !== undefined
          ? { allowedHosts: options.allowedMediaHosts }
          : {}),
        requestTimeoutMs,
        ...(signal !== undefined ? { signal } : {}),
      })
        .then((res) => {
          if (res.ok) {
            options.onMediaDownloaded?.(signalId, res.attachment);
          } else {
            options.onMediaRejected?.(signalId, file.id, res.reason);
          }
        })
        .catch(() => undefined);
      activeMediaDownloads.add(task);
      void task.finally(() => activeMediaDownloads.delete(task));
    }
  }

  function buildNormalizeContext() {
    return {
      ...(selfBotId !== undefined ? { selfBotId } : {}),
      ...(selfUserId !== undefined ? { selfUserId } : {}),
      ...(selfAppId !== undefined ? { selfAppId } : {}),
      ...(effectiveOwnerUserId !== undefined ? { ownerUserId: effectiveOwnerUserId } : {}),
      ownerBotDmChannelId,
      knownOutboundIds,
    };
  }

  async function processSocketEnvelope(
    ws: WebSocket,
    rawText: string,
    sink: ChannelInboundSink,
    signal: AbortSignal,
  ): Promise<'ok' | 'hello_ok' | 'competing_candidate' | 'halt' | 'reconnect'> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      return 'ok';
    }
    const env = getObj(parsed);
    if (env === null) return 'ok';

    const envType = getStr(env, 'type');
    if (envType === 'hello') {
      const numConnections = getNum(env, 'num_connections');
      if (numConnections !== undefined && numConnections > 1) {
        return 'competing_candidate';
      }
      return 'hello_ok';
    }

    if (envType === 'disconnect') {
      const reason = getStr(env, 'reason') ?? 'unknown';
      if (reason === 'link_disabled') {
        sink.onCompetingConsumer('slack', 'Slack Socket Mode disconnected with link_disabled');
        return 'halt';
      }
      return 'reconnect';
    }

    const envelopeId = getStr(env, 'envelope_id');
    const payloadObj = getObj(Reflect.get(env, 'payload'));
    const eventsToSpool: ChannelInboundEvent[] = [];
    const pendingMedia: Array<{ readonly signalId: string; readonly files: readonly SlackDownloadableFile[] }> = [];
    const pendingThreadRoots: Array<{ readonly channelId: string; readonly threadRoot: string }> = [];
    let eventWatermarkTs: string | undefined;

    if (envType === 'events_api' && payloadObj !== null) {
      const rawEvent: unknown = Reflect.get(payloadObj, 'event');
      const rawEventObj = getObj(rawEvent);
      eventWatermarkTs = getStr(rawEventObj, 'ts') ?? getStr(rawEventObj, 'event_ts');
      const normalized = normalizeSlackEvent(rawEvent, buildNormalizeContext());
      if (normalized !== null) {
        eventsToSpool.push(normalized);
        if (normalized.type === 'message_upsert') {
          const thrRoot = getStr(rawEventObj, 'thread_ts') ?? getStr(rawEventObj, 'ts');
          if (thrRoot !== undefined && thrRoot.trim().length > 0) {
            pendingThreadRoots.push({ channelId: normalized.channelId, threadRoot: thrRoot });
          }
        }
        if (normalized.type === 'message_upsert' && !normalized.isSelfBot) {
          const files = extractSlackFiles(rawEvent);
          if (files.length > 0) {
            pendingMedia.push({
              signalId: `slack:${normalized.channelId}:${normalized.sourceId}`,
              files,
            });
          }
        }
      }
    } else if (envType === 'interactive' && payloadObj !== null) {
      const actions = normalizeSlackBlockActions(payloadObj);
      for (const act of actions) {
        eventsToSpool.push(act);
      }
    }

    // Spec 006 §3.7 / M15: MUST durably commit to spool BEFORE tracking thread roots, advancing watermark, or sending ACK!
    for (const ev of eventsToSpool) {
      await sink.onEvent(ev);
    }
    for (const tr of pendingThreadRoots) {
      trackThreadRoot(tr.channelId, tr.threadRoot);
    }
    advanceWatermark(eventWatermarkTs);
    if (envelopeId !== undefined && ws.readyState === globalThis.WebSocket.OPEN) {
      ws.send(JSON.stringify({ envelope_id: envelopeId }));
    }

    // Spec 007 §2 Wave 2a: Download media ASYNCHRONOUSLY AFTER spool commit & <3s ACK!
    for (const item of pendingMedia) {
      schedulePostAckMediaDownloads(item.signalId, item.files, signal);
    }

    return 'ok';
  }

  async function listConversationsForToken(
    token: string,
    signal?: AbortSignal,
  ): Promise<{
    readonly channels: readonly { readonly id: string; readonly channelType: string }[];
    readonly ok: boolean;
  }> {
    const out: Array<{ readonly id: string; readonly channelType: string }> = [];
    let cursor: string | undefined;
    let ok = true;
    for (let page = 0; page < 20; page += 1) {
      const res = await callSlackApi(
        'users.conversations',
        {
          types: 'public_channel,private_channel,mpim,im',
          exclude_archived: 'true',
          limit: '200',
          ...(cursor !== undefined && cursor.length > 0 ? { cursor } : {}),
        },
        token,
        signal,
        'form',
      );
      if (getBool(res.data, 'ok') !== true) {
        ok = false;
        break;
      }
      const chans: unknown = Reflect.get(res.data, 'channels');
      if (Array.isArray(chans)) {
        for (const ch of chans) {
          const chObj = getObj(ch);
          const id = getStr(chObj, 'id');
          if (id === undefined) continue;
          const channelType =
            getBool(chObj, 'is_im') === true
              ? 'im'
              : getBool(chObj, 'is_mpim') === true
                ? 'mpim'
                : getBool(chObj, 'is_private') === true
                  ? 'group'
                  : 'channel';
          out.push({ id, channelType });
        }
      }
      const meta = getObj(Reflect.get(res.data, 'response_metadata'));
      const next = getStr(meta, 'next_cursor');
      if (next === undefined || next.length === 0) {
        cursor = undefined;
        break;
      }
      cursor = next;
    }
    if (cursor !== undefined && cursor.length > 0) {
      ok = false;
    }
    return { channels: out, ok };
  }

  async function catchUpSinceWatermark(
    sink: ChannelInboundSink,
    watermarkSec: number,
    signal?: AbortSignal,
  ): Promise<{ readonly channelsScanned: number; readonly eventsSpooled: number }> {
    const effectiveSinceSec =
      failedCatchupFloorSec !== null
        ? Math.min(watermarkSec, failedCatchupFloorSec)
        : watermarkSec;
    const oldestSec = Math.max(0, effectiveSinceSec - catchUpOverlapSec);
    const oldestStr = oldestSec.toFixed(6);

    // Track sweep completeness: global watermark MUST ONLY advance after ALL channels/threads succeed!
    let allChannelsSucceeded = true;
    let maxSpooledTsSec: number | null = null;
    let maxSpooledTsStr: string | undefined;

    // Union channels accessible to botToken and (if valid) userToken
    const channelMap = new Map<string, { readonly channelType: string; readonly token: string }>();
    const failedChannelList: {
      readonly channels: readonly { readonly id: string; readonly channelType: string }[];
      readonly ok: boolean;
    } = { channels: [], ok: false };
    const botChannelsRes = await listConversationsForToken(options.botToken, signal).catch(
      () => failedChannelList,
    );
    if (!botChannelsRes.ok) {
      allChannelsSucceeded = false;
    }
    for (const ch of botChannelsRes.channels) {
      botInChannelCache.set(ch.id, true);
      channelMap.set(ch.id, { channelType: ch.channelType, token: options.botToken });
    }
    const usableUserToken = getUsableUserToken();
    if (usableUserToken !== undefined) {
      const userChannelsRes = await listConversationsForToken(usableUserToken, signal).catch(
        () => failedChannelList,
      );
      if (!userChannelsRes.ok) {
        allChannelsSucceeded = false;
      }
      for (const ch of userChannelsRes.channels) {
        if (!channelMap.has(ch.id)) {
          botInChannelCache.set(ch.id, false);
          channelMap.set(ch.id, { channelType: ch.channelType, token: usableUserToken });
        }
      }
    }

    let eventsSpooled = 0;

    const recordMaxSpooledTs = (tsStr: string | undefined): void => {
      if (tsStr === undefined) return;
      const sec = Number(tsStr);
      if (!Number.isFinite(sec) || sec <= 0) return;
      if (maxSpooledTsSec === null || sec > maxSpooledTsSec) {
        maxSpooledTsSec = sec;
        maxSpooledTsStr = tsStr;
      }
    };

    const spoolHistoryMessage = async (
      chId: string,
      channelType: string,
      rawMsg: object,
    ): Promise<void> => {
      // Inject `channel`, `channel_type`, and `type: 'message'` (conversations.history/replies omit them!)
      const hydrated: Record<string, unknown> = {
        type: 'message',
        channel: chId,
        channel_type: channelType,
      };
      for (const key of Object.keys(rawMsg)) {
        hydrated[key] = Reflect.get(rawMsg, key);
      }

      const normalized = normalizeSlackEvent(hydrated, buildNormalizeContext());
      if (normalized !== null) {
        await sink.onEvent(normalized);
        eventsSpooled += 1;

        // If message has `edited.ts`, also emit `message_revise` so edits during downtime aren't lost!
        const edited = getObj(Reflect.get(rawMsg, 'edited'));
        const editedTs = getStr(edited, 'ts');
        if (editedTs !== undefined && normalized.type === 'message_upsert' && !normalized.isSelfBot) {
          const revisedAt = Math.floor(Number(editedTs) * 1000);
          if (Number.isFinite(revisedAt) && revisedAt > 0) {
            await sink.onEvent({
              type: 'message_revise',
              platform: 'slack',
              sourceId: normalized.sourceId,
              channelId: normalized.channelId,
              channelKind: normalized.channelKind,
              senderRef: normalized.senderRef,
              isSelfBot: false,
              revisedAt,
              body: normalized.body,
            });
            eventsSpooled += 1;
          }
        }
        recordMaxSpooledTs(getStr(rawMsg, 'ts'));
      }
    };

    const isAborted = (): boolean => signal?.aborted === true;

    for (const [chId, meta] of channelMap.entries()) {
      if (isAborted()) {
        allChannelsSucceeded = false;
        break;
      }
      // Seed activeThreadRoots with recently tracked threads so replies posted during disconnect
      // to pre-disconnect older parent threads (`ts < oldestStr`) are ALWAYS caught up (U-009)!
      const activeThreadRoots = new Set<string>(trackedThreadRoots.get(chId) ?? []);
      let cursor: string | undefined;

      // 1. Paginated conversations.history with include_all_metadata=true
      for (let page = 0; page < 50; page += 1) {
        const histRes = await callSlackApi(
          'conversations.history',
          {
            channel: chId,
            oldest: oldestStr,
            inclusive: 'true',
            limit: '200',
            include_all_metadata: 'true',
            ...(cursor !== undefined && cursor.length > 0 ? { cursor } : {}),
          },
          meta.token,
          signal,
          'form',
        ).catch(() => null);
        if (histRes === null || getBool(histRes.data, 'ok') !== true) {
          allChannelsSucceeded = false;
          cursor = undefined;
          break;
        }

        const msgsRaw: unknown = Reflect.get(histRes.data, 'messages');
        if (Array.isArray(msgsRaw)) {
          for (const rawItem of msgsRaw) {
            const msgObj = getObj(rawItem);
            if (msgObj === null) continue;
            await spoolHistoryMessage(chId, meta.channelType, msgObj);

            const replyCount = getNum(msgObj, 'reply_count') ?? 0;
            const latestReply = Number(getStr(msgObj, 'latest_reply') ?? '0');
            const rootTs = getStr(msgObj, 'thread_ts') ?? getStr(msgObj, 'ts');
            if (
              rootTs !== undefined &&
              replyCount > 0 &&
              (!Number.isFinite(latestReply) || latestReply === 0 || latestReply >= oldestSec)
            ) {
              activeThreadRoots.add(rootTs);
            }
          }
        }

        const respMeta = getObj(Reflect.get(histRes.data, 'response_metadata'));
        const nextCursor = getStr(respMeta, 'next_cursor');
        if (nextCursor === undefined || nextCursor.length === 0) {
          cursor = undefined;
          break;
        }
        cursor = nextCursor;
      }
      if (cursor !== undefined && cursor.length > 0) {
        allChannelsSucceeded = false;
      }

      // 2. Also scan older thread parents that may have received new replies after oldestSec
      //    (Slack conversations.history returns old threads only if requested; inspect recent threads if present)
      for (const rootTs of activeThreadRoots) {
        if (isAborted()) {
          allChannelsSucceeded = false;
          break;
        }
        let rCursor: string | undefined;
        for (let rPage = 0; rPage < 30; rPage += 1) {
          const repRes = await callSlackApi(
            'conversations.replies',
            {
              channel: chId,
              ts: rootTs,
              oldest: oldestStr,
              inclusive: 'true',
              limit: '200',
              include_all_metadata: 'true',
              ...(rCursor !== undefined && rCursor.length > 0 ? { cursor: rCursor } : {}),
            },
            meta.token,
            signal,
            'form',
          ).catch(() => null);
          if (repRes === null || getBool(repRes.data, 'ok') !== true) {
            allChannelsSucceeded = false;
            rCursor = undefined;
            break;
          }
          const repMsgs: unknown = Reflect.get(repRes.data, 'messages');
          if (Array.isArray(repMsgs)) {
            for (const rawReply of repMsgs) {
              const repObj = getObj(rawReply);
              if (repObj === null) continue;
              const repTs = getStr(repObj, 'ts');
              if (repTs === rootTs) continue; // already spooled via history (or deduped by spool)
              await spoolHistoryMessage(chId, meta.channelType, repObj);
            }
          }
          const respMeta = getObj(Reflect.get(repRes.data, 'response_metadata'));
          const nextCursor = getStr(respMeta, 'next_cursor');
          if (nextCursor === undefined || nextCursor.length === 0) {
            rCursor = undefined;
            break;
          }
          rCursor = nextCursor;
        }
        if (rCursor !== undefined && rCursor.length > 0) {
          allChannelsSucceeded = false;
        }
      }
    }

    // Only clear failedCatchupFloorSec & advance persisted watermark when EVERY channel and thread catch-up succeeded cleanly!
    if (allChannelsSucceeded && !isAborted()) {
      const hadFloor = failedCatchupFloorSec !== null;
      failedCatchupFloorSec = null;
      const bestTsStr =
        maxSpooledTsStr !== undefined &&
        (lastSeenEventTsSec === null || Number(maxSpooledTsStr) >= lastSeenEventTsSec)
          ? maxSpooledTsStr
          : (latestLiveTsStr ?? maxSpooledTsStr);
      if (bestTsStr !== undefined) {
        advanceWatermark(bestTsStr, hadFloor);
      } else if (hadFloor) {
        // Sweep succeeded with 0 new messages; clear persisted JSON floor back to plain ts
        options.setWatermark?.(effectiveSinceSec.toFixed(6));
      }
    } else {
      // Pin floor at the earliest failed catch-up window so live events on healthy channels NEVER overwrite it!
      failedCatchupFloorSec =
        failedCatchupFloorSec === null
          ? effectiveSinceSec
          : Math.min(failedCatchupFloorSec, effectiveSinceSec);
      persistWatermarkFloor();
    }

    // 3. On reconnect, ALWAYS re-check `#sheepdog-hub` audience (catches offline `member_joined_channel`, T1 #4!)
    if (canonicalHubChannelId !== null) {
      await plugin.fetchAudience?.(canonicalHubChannelId, signal).catch(() => null);
      await sink.onEvent({
        type: 'audience_changed',
        platform: 'slack',
        channelId: canonicalHubChannelId,
        observedAt: Date.now(),
      });
    }

    return { channelsScanned: channelMap.size, eventsSpooled };
  }

  function selectOutboundToken(message: OutboundMessage): string {
    // Hard safety rule: owner cards, notices, asks, reports, and json-render native cards ALWAYS use botToken (`xoxb-`)!
    if (message.kind !== 'reply' || message.cardSpec !== undefined) {
      return options.botToken;
    }
    const mode = message.identityMode ?? 'auto';
    if (mode === 'bot') {
      return options.botToken;
    }
    const usableUserToken = getUsableUserToken();
    if (mode === 'user') {
      if (userTokenRejected) {
        throw new ChannelDeliveryError(
          'auth_paused',
          'identityMode=user requested but Slack userToken was rejected by probe()',
        );
      }
      if (usableUserToken === undefined) {
        throw new ChannelDeliveryError(
          'permanent',
          'identityMode=user requested but Slack userToken (xoxp-) is not configured',
        );
      }
      return usableUserToken;
    }
    // U-051 auto routing: personal DM -> xoxp- (ONLY when ownerBotDmChannelId is known and differs!);
    // group with bot absent -> xoxp-; group with bot present -> xoxb-
    if (usableUserToken !== undefined) {
      const isDm = message.externalChannelId.startsWith('D');
      const botAbsent = botInChannelCache.get(message.externalChannelId) === false;
      const isVerifiedNonOwnerDm =
        isDm && ownerBotDmChannelId !== null && message.channelId !== ownerBotDmChannelId;
      if (isVerifiedNonOwnerDm || botAbsent) {
        return usableUserToken;
      }
    }
    return options.botToken;
  }

  const plugin: SlackChannelPlugin = {
    platform: 'slack',
    capabilities: SLACK_CAPABILITIES,

    getOwnerBotDmChannelId(): string | null {
      return ownerBotDmChannelId;
    },

    isHubMirroringHalted(): boolean {
      return hubMirrorsHalted;
    },

    catchUpSinceWatermark,

    async probe(signal?: AbortSignal): Promise<ChannelProbeResult> {
      try {
        if (!options.botToken.startsWith('xoxb-')) {
          return {
            ok: false,
            platform: 'slack',
            details: 'Slack botToken must start with xoxb-',
          };
        }
        if (
          options.userToken !== undefined &&
          options.userToken.length > 0 &&
          !options.userToken.startsWith('xoxp-')
        ) {
          userTokenRejected = true;
          verifiedUserTokenUserId = undefined;
          return {
            ok: false,
            platform: 'slack',
            details: 'Slack userToken must start with xoxp-',
          };
        }
        if (
          options.appToken !== undefined &&
          options.appToken.length > 0 &&
          !options.appToken.startsWith('xapp-')
        ) {
          return {
            ok: false,
            platform: 'slack',
            details: 'Slack appToken must start with xapp-',
          };
        }
        const res = await callSlackApi('auth.test', {}, options.botToken, signal);
        if (getBool(res.data, 'ok') !== true) {
          const errCode = getStr(res.data, 'error') ?? 'unknown_error';
          return {
            ok: false,
            platform: 'slack',
            details: `Slack auth.test failed: ${errCode}`,
          };
        }
        const prevTeamId = selfTeamId;
        selfBotId = getStr(res.data, 'bot_id');
        selfUserId = getStr(res.data, 'user_id');
        selfAppId = getStr(res.data, 'app_id') ?? selfAppId;
        const botTeamId = getStr(res.data, 'team_id')?.trim();
        selfTeamId = botTeamId !== undefined && botTeamId.length > 0 ? botTeamId : undefined;
        if (selfTeamId !== prevTeamId) {
          userInfoCache.clear();
        }
        if (selfTeamId === undefined) {
          userTokenRejected = true;
          verifiedUserTokenUserId = undefined;
          return {
            ok: false,
            platform: 'slack',
            details: 'Slack botToken auth.test missing team_id',
          };
        }

        let userInfoSuffix = '';
        if (options.userToken !== undefined && options.userToken.length > 0) {
          const userRes = await callSlackApi('auth.test', {}, options.userToken, signal).catch(
            () => null,
          );
          if (userRes === null || getBool(userRes.data, 'ok') !== true) {
            userTokenRejected = true;
            verifiedUserTokenUserId = undefined;
            const uErr = userRes !== null ? (getStr(userRes.data, 'error') ?? 'auth_failed') : 'request_failed';
            return {
              ok: false,
              platform: 'slack',
              details: `Slack userToken auth.test failed: ${uErr}`,
            };
          }
          const userTeamId = getStr(userRes.data, 'team_id')?.trim();
          if (userTeamId === undefined || userTeamId.length === 0 || userTeamId !== selfTeamId) {
            userTokenRejected = true;
            verifiedUserTokenUserId = undefined;
            return {
              ok: false,
              platform: 'slack',
              details: `Slack userToken team_id (${userTeamId ?? 'missing'}) does not match botToken team_id (${selfTeamId})`,
            };
          }
          userTokenRejected = false;
          const uId = getStr(userRes.data, 'user_id');
          verifiedUserTokenUserId = uId;
          if (uId !== undefined) {
            if (effectiveOwnerUserId === undefined) {
              effectiveOwnerUserId = uId;
            }
            userInfoSuffix = `, userToken=${uId}`;
          }
        } else {
          userTokenRejected = false;
          verifiedUserTokenUserId = undefined;
        }

        return {
          ok: true,
          platform: 'slack',
          ...(selfBotId !== undefined ? { selfBotId } : {}),
          details: `Slack connected (user=${selfUserId ?? 'unknown'}, bot=${selfBotId ?? 'unknown'}${userInfoSuffix})`,
        };
      } catch (err) {
        return {
          ok: false,
          platform: 'slack',
          details: redactor.redactError(err),
        };
      }
    },

    async resolveOwnerBotDm(signal?: AbortSignal): Promise<ChannelAudienceFact | null> {
      if (effectiveOwnerUserId === undefined || effectiveOwnerUserId.length === 0) {
        return null;
      }
      const res = await callSlackApi(
        'conversations.open',
        { users: effectiveOwnerUserId },
        options.botToken,
        signal,
      );
      if (getBool(res.data, 'ok') !== true) {
        return null;
      }
      const chObj = getObj(Reflect.get(res.data, 'channel'));
      const dmId = getStr(chObj, 'id');
      if (dmId === undefined || !/^D[A-Z0-9]{4,32}$/.test(dmId)) {
        return null;
      }
      ownerBotDmChannelId = `slack:${dmId}`;
      botInChannelCache.set(dmId, true);
      return {
        channelId: ownerBotDmChannelId,
        channelKind: 'dm',
        hasExternalOrg: false,
        memberCount: 2,
        ownerOnly: true,
        isOwnerBotDm: true,
        checkedWithTokenKind: 'bot',
        observedAt: Date.now(),
        ttlMs: audienceTtlMs,
      };
    },

    async send(message: OutboundMessage, signal?: AbortSignal): Promise<ChannelSendResult> {
      // Spec 007 §2 Wave 2b / I-007-11: Halt ALL Hub sends & mirroring immediately once ownerOnly is revoked,
      // AND serialize cold-start Hub verification across concurrent sends BEFORE allowing any send to Hub!
      if (canonicalHubChannelId !== null && message.channelId === canonicalHubChannelId) {
        if (hubMirrorsHalted) {
          throw new ChannelDeliveryError(
            'permanent',
            `hub_owner_only_revoked: Hub channel '${canonicalHubChannelId}' is no longer owner-only`,
          );
        }
        if (!hubVerifiedOnce) {
          if (hubInitialVerifyPromise === null) {
            hubInitialVerifyPromise = (async () => {
              const hubFact = await plugin.fetchAudience?.(canonicalHubChannelId, signal).catch(() => null);
              const ok = !hubMirrorsHalted && hubFact?.ownerOnly === true;
              if (ok) {
                hubVerifiedOnce = true;
              }
              return ok;
            })().finally(() => {
              hubInitialVerifyPromise = null;
            });
          }
          const verified = await hubInitialVerifyPromise;
          if (!verified || hubMirrorsHalted) {
            throw new ChannelDeliveryError(
              'permanent',
              `hub_owner_only_revoked: Hub channel '${canonicalHubChannelId}' is not verified as owner-only`,
            );
          }
        }
      }

      // Cold-start bot membership probe before auto token selection on non-DM group replies
      if (
        message.kind === 'reply' &&
        message.cardSpec === undefined &&
        (message.identityMode ?? 'auto') === 'auto' &&
        getUsableUserToken() !== undefined &&
        !message.externalChannelId.startsWith('D') &&
        botInChannelCache.get(message.externalChannelId) === undefined
      ) {
        await plugin.fetchAudience?.(message.channelId, signal).catch(() => null);
        // Re-check Hub halt immediately after probe: cold-start fetchAudience may have just detected revocation!
        if (hubMirrorsHalted && canonicalHubChannelId !== null && message.channelId === canonicalHubChannelId) {
          throw new ChannelDeliveryError(
            'permanent',
            `hub_owner_only_revoked: Hub channel '${canonicalHubChannelId}' is no longer owner-only`,
          );
        }
      }

      const sendToken = selectOutboundToken(message);
      const targetChannelLabel =
        message.kind === 'approval_card' && message.targetChannelId !== undefined
          ? await resolveDmPeerLabel(message.targetChannelId, signal)
          : undefined;
      const blockPayload = buildSlackBlocks(
        message,
        targetChannelLabel !== undefined || options.locale !== undefined
          ? {
              ...(targetChannelLabel !== undefined ? { targetChannelLabel } : {}),
              ...(options.locale !== undefined ? { locale: options.locale } : {}),
            }
          : undefined,
      );
      trackOutboundId(message.outboxId);
      const threadTs = message.threadExternalId ?? message.replyToExternalId;
      const baseBody: Record<string, unknown> = {
        channel: message.externalChannelId,
        text: blockPayload.text,
        reply_broadcast: message.replyBroadcast === true,
        metadata: blockPayload.metadata,
        ...(threadTs !== undefined ? { thread_ts: threadTs } : {}),
      };

      const hasAttachments =
        blockPayload.attachments !== undefined && blockPayload.attachments.length > 0;
      // Slack renders BOTH top-level `text` and `attachments[].blocks` when both are non-empty,
      // duplicating the entire card above the sidebar. Send empty top-level `text` with attachments
      // (Slack uses `attachments[0].fallback` for notifications) while keeping full `text` in `baseBody`
      // for plain-text fallback on `invalid_blocks`.
      const richBody: Record<string, unknown> = hasAttachments
        ? { ...baseBody, text: '', attachments: blockPayload.attachments }
        : { ...baseBody, blocks: blockPayload.blocks };

      const res = await callSlackApi('chat.postMessage', richBody, sendToken, signal);

      if (getBool(res.data, 'ok') === true) {
        const externalMessageId = getStr(res.data, 'ts');
        const externalChannelId = getStr(res.data, 'channel') ?? message.externalChannelId;
        if (externalMessageId === undefined) {
          throw new ChannelDeliveryError('ambiguous', 'Slack chat.postMessage succeeded without ts');
        }
        return {
          externalChannelId,
          externalMessageId,
          ...(threadTs !== undefined ? { externalThreadId: threadTs } : {}),
        };
      }

      const errCode = getStr(res.data, 'error') ?? 'unknown_error';
      // Only fall back to plain text on explicit Block Kit format/size rejection — NEVER on timeout/5xx!
      if (SLACK_BLOCK_FALLBACK_ERRORS.has(errCode)) {
        const fallbackRes = await callSlackApi('chat.postMessage', baseBody, sendToken, signal);
        if (getBool(fallbackRes.data, 'ok') === true) {
          const externalMessageId = getStr(fallbackRes.data, 'ts');
          const externalChannelId = getStr(fallbackRes.data, 'channel') ?? message.externalChannelId;
          if (externalMessageId === undefined) {
            throw new ChannelDeliveryError(
              'ambiguous',
              'Slack plain-text fallback succeeded without ts',
            );
          }
          return {
            externalChannelId,
            externalMessageId,
            ...(threadTs !== undefined ? { externalThreadId: threadTs } : {}),
            degradedToPlainText: true,
          };
        }
        const fbErr = getStr(fallbackRes.data, 'error') ?? 'unknown_error';
        throw classifySlackApiError('chat.postMessage', fbErr);
      }

      throw classifySlackApiError('chat.postMessage', errCode);
    },

    async updateMessage(
      ref: ChannelMessageRef,
      update: ChannelCardUpdate,
      signal?: AbortSignal,
    ): Promise<void> {
      const rendered = buildSlackCardUpdateBlocks(
        update,
        options.locale !== undefined ? { locale: options.locale } : undefined,
      );
      const res = await callSlackApi(
        'chat.update',
        {
          channel: ref.externalChannelId,
          ts: ref.externalMessageId,
          text: '',
          blocks: [],
          attachments: rendered.attachments,
        },
        options.botToken,
        signal,
      );
      if (getBool(res.data, 'ok') !== true) {
        const errCode = getStr(res.data, 'error') ?? 'unknown_error';
        throw classifySlackApiError('chat.update', errCode);
      }
    },

    async addReaction(
      ref: ChannelMessageRef,
      emoji: string,
      signal?: AbortSignal,
    ): Promise<void> {
      // U-046: Strictly uses botToken (`xoxb-`) so xoxp- never creates self-reaction feedback loops!
      const res = await callSlackApi(
        'reactions.add',
        {
          channel: ref.externalChannelId,
          timestamp: ref.externalMessageId,
          name: emoji.replace(/^:+|:+$/g, ''),
        },
        options.botToken,
        signal,
      );
      if (getBool(res.data, 'ok') !== true) {
        const errCode = getStr(res.data, 'error') ?? 'unknown_error';
        // Non-blocking bot ack reactions cannot apply to `xoxp-`-only personal DMs or private
        // channels where the bot is not a member; treat cleanly as no-op instead of `failed_permanent`.
        if (
          errCode === 'already_reacted' ||
          errCode === 'channel_not_found' ||
          errCode === 'not_in_channel' ||
          errCode === 'message_not_found'
        ) {
          return;
        }
        throw classifySlackApiError('reactions.add', errCode);
      }
    },

    async removeReaction(
      ref: ChannelMessageRef,
      emoji: string,
      signal?: AbortSignal,
    ): Promise<void> {
      const res = await callSlackApi(
        'reactions.remove',
        {
          channel: ref.externalChannelId,
          timestamp: ref.externalMessageId,
          name: emoji.replace(/^:+|:+$/g, ''),
        },
        options.botToken,
        signal,
      );
      if (getBool(res.data, 'ok') !== true) {
        const errCode = getStr(res.data, 'error') ?? 'unknown_error';
        if (
          errCode === 'no_reaction' ||
          errCode === 'channel_not_found' ||
          errCode === 'not_in_channel' ||
          errCode === 'message_not_found'
        ) {
          return;
        }
        throw classifySlackApiError('reactions.remove', errCode);
      }
    },

    async pinMessage(ref: ChannelMessageRef, signal?: AbortSignal): Promise<void> {
      // U-087: Tolerate `already_pinned` cleanly
      const res = await callSlackApi(
        'pins.add',
        {
          channel: ref.externalChannelId,
          timestamp: ref.externalMessageId,
        },
        options.botToken,
        signal,
      );
      if (getBool(res.data, 'ok') !== true) {
        const errCode = getStr(res.data, 'error') ?? 'unknown_error';
        if (errCode === 'already_pinned') return;
        throw classifySlackApiError('pins.add', errCode);
      }
    },

    async fetchAudience(
      channelId: string,
      signal?: AbortSignal,
    ): Promise<ChannelAudienceFact | null> {
      const parsed = parseCanonicalChannelId(channelId);
      if (parsed === null || parsed.platform !== 'slack') {
        return null;
      }

      // Capture observation timestamp AT THE START of the request so slower earlier calls
      // always carry an earlier `observedAt` than faster later revocations!
      const observedAt = Date.now();
      const isHubChannel =
        canonicalHubChannelId !== null && parsed.canonical === canonicalHubChannelId;
      const reqHubSeq = isHubChannel ? ++hubAudienceSeq : 0;

      // Claude P1-1 / I-007-4: Any API failure while verifying a Hub channel MUST fail closed
      // (`ownerOnly: false` + `hubMirrorsHalted = true`) so sd2d immediately invalidates Hub approval buttons!
      const failClosedHubFact = (reason: string): ChannelAudienceFact => {
        lastHubRevokedObservedAt = Math.max(lastHubRevokedObservedAt, observedAt);
        lastHubRevokedSeq = Math.max(lastHubRevokedSeq, reqHubSeq);
        hubMirrorsHalted = true;
        options.onHubOwnerOnlyRevoked?.(parsed.canonical, reason);
        return {
          channelId: parsed.canonical,
          channelKind: 'group',
          hasExternalOrg: true,
          memberCount: 999,
          ownerOnly: false,
          isOwnerBotDm: false,
          checkedWithTokenKind: 'bot',
          observedAt,
          ttlMs: audienceTtlMs,
        };
      };

      // Slack read endpoints require form-urlencoded! Try botToken first, fallback to validated userToken for personal-only rooms.
      let checkedWithTokenKind: 'bot' | 'user' = 'bot';
      let activeToken = options.botToken;
      let infoRes: { readonly httpStatus: number; readonly retryAfterMs?: number; readonly data: object };
      try {
        infoRes = await callSlackApi(
          'conversations.info',
          {
            channel: parsed.externalId,
            include_num_members: 'true',
          },
          options.botToken,
          signal,
          'form',
        );
      } catch (err) {
        if (isHubChannel) {
          return failClosedHubFact(
            `conversations.info request failed for Hub channel: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
        throw err;
      }
      if (getBool(infoRes.data, 'ok') !== true) {
        const errCode = getStr(infoRes.data, 'error') ?? '';
        const usableUserToken = getUsableUserToken();
        if (
          usableUserToken !== undefined &&
          (errCode === 'channel_not_found' || errCode === 'not_in_channel')
        ) {
          botInChannelCache.set(parsed.externalId, false);
          checkedWithTokenKind = 'user';
          activeToken = usableUserToken;
          try {
            infoRes = await callSlackApi(
              'conversations.info',
              {
                channel: parsed.externalId,
                include_num_members: 'true',
              },
              usableUserToken,
              signal,
              'form',
            );
          } catch (err) {
            if (isHubChannel) {
              return failClosedHubFact(
                `conversations.info user fallback failed for Hub channel: ${err instanceof Error ? err.message : String(err)}`,
              );
            }
            throw err;
          }
          if (getBool(infoRes.data, 'ok') !== true) {
            if (isHubChannel) {
              return failClosedHubFact(
                `conversations.info user fallback returned ok=false (${getStr(infoRes.data, 'error') ?? 'unknown'})`,
              );
            }
            return null;
          }
        } else {
          if (isHubChannel) {
            return failClosedHubFact(
              `conversations.info failed for Hub channel (${errCode || 'unknown'})`,
            );
          }
          return null;
        }
      }

      const chObj = getObj(Reflect.get(infoRes.data, 'channel'));
      if (chObj === null) {
        if (isHubChannel) {
          return failClosedHubFact('conversations.info returned missing channel object for Hub');
        }
        return null;
      }

      const isIm = getBool(chObj, 'is_im') === true;
      if (checkedWithTokenKind === 'bot') {
        // conversations.info succeeds for public channels even when the bot is NOT a member;
        // record true membership strictly from `is_member === true` for non-DM channels.
        botInChannelCache.set(parsed.externalId, isIm ? true : getBool(chObj, 'is_member') === true);
      }
      const isMpim = getBool(chObj, 'is_mpim') === true;
      const isPrivate = getBool(chObj, 'is_private') === true;
      const isExtShared = getBool(chObj, 'is_ext_shared') === true;
      const isPendingExtShared = getBool(chObj, 'is_pending_ext_shared') === true;
      const isShared = getBool(chObj, 'is_shared') === true;
      const isOrgShared = getBool(chObj, 'is_org_shared') === true;
      const hasRestrictedGuest =
        getBool(chObj, 'has_restricted_guest') === true ||
        getBool(chObj, 'is_restricted') === true ||
        getBool(chObj, 'is_ultra_restricted') === true;

      if (isIm) {
        const peerUser = getStr(chObj, 'user');
        // Only auth.test-verified self-identities (with verified selfTeamId) skip live `users.info` verification.
        // Always bypass the 6h display-name `userInfoCache` on audience refreshes so demoted guests are caught immediately!
        let peerIsInternal = peerUser !== undefined && isVerifiedSelfIdentity(peerUser);
        if (!peerIsInternal && peerUser !== undefined) {
          const uInfo = await resolveUserInfo(peerUser, signal, true);
          if (uInfo !== null && !uInfo.isExternal) {
            peerIsInternal = true;
          }
        }
        const isOwnerBotDm =
          parsed.canonical === ownerBotDmChannelId ||
          (checkedWithTokenKind === 'bot' &&
            effectiveOwnerUserId !== undefined &&
            peerUser === effectiveOwnerUserId);
        return {
          channelId: parsed.canonical,
          channelKind: 'dm',
          hasExternalOrg: isExtShared || isPendingExtShared || !peerIsInternal,
          memberCount: 2,
          ownerOnly: isOwnerBotDm,
          isOwnerBotDm,
          checkedWithTokenKind,
          observedAt,
          ttlMs: audienceTtlMs,
        };
      }

      const hasExternalOrg =
        isExtShared ||
        isPendingExtShared ||
        (isShared && !isOrgShared) ||
        hasRestrictedGuest;

      if (isMpim || isHubChannel || isPrivate) {
        const members = await fetchAllMembers(parsed.externalId, activeToken, signal).catch(
          () => null,
        );
        if (members === null) {
          if (isHubChannel) {
            return failClosedHubFact('conversations.members unavailable for Hub channel');
          }
          // Fail closed for private channels and MPIMs when complete member list cannot be verified!
          return null;
        }
        const allowedSet = new Set<string>();
        if (effectiveOwnerUserId !== undefined) allowedSet.add(effectiveOwnerUserId);
        if (selfUserId !== undefined) allowedSet.add(selfUserId);
        const ownerOnly =
          isPrivate &&
          !isMpim &&
          !hasExternalOrg &&
          effectiveOwnerUserId !== undefined &&
          members.includes(effectiveOwnerUserId) &&
          members.every((m) => allowedSet.has(m));

        if (isHubChannel) {
          if (!ownerOnly) {
            lastHubRevokedObservedAt = Math.max(lastHubRevokedObservedAt, observedAt);
            lastHubRevokedSeq = Math.max(lastHubRevokedSeq, reqHubSeq);
            hubMirrorsHalted = true;
            hubVerifiedOnce = false;
            options.onHubOwnerOnlyRevoked?.(
              parsed.canonical,
              `Hub channel '${parsed.canonical}' failed ownerOnly check (isPrivate=${String(isPrivate)}, members=${members.join(',')})`,
            );
          } else if (
            lastHubRevokedSeq === 0 ||
            (observedAt > lastHubRevokedObservedAt && reqHubSeq > lastHubRevokedSeq)
          ) {
            hubMirrorsHalted = false;
            hubVerifiedOnce = true;
          }
        }

        return {
          channelId: parsed.canonical,
          channelKind: 'group',
          hasExternalOrg,
          memberCount: members.length,
          ownerOnly,
          isOwnerBotDm: false,
          checkedWithTokenKind,
          observedAt,
          ttlMs: audienceTtlMs,
        };
      }

      const numMembers = getNum(chObj, 'num_members');
      if (numMembers === undefined || !Number.isSafeInteger(numMembers) || numMembers < 0) {
        return null;
      }

      return {
        channelId: parsed.canonical,
        channelKind: 'group',
        hasExternalOrg,
        memberCount: numMembers,
        ownerOnly: false,
        isOwnerBotDm: false,
        checkedWithTokenKind,
        observedAt,
        ttlMs: audienceTtlMs,
      };
    },

    async startInbound(sink: ChannelInboundSink, signal: AbortSignal): Promise<void> {
      const appToken = options.appToken;
      if (appToken === undefined || appToken.length === 0) {
        throw new Error('Slack Socket Mode requires appToken (xapp-...)');
      }
      if (inboundAbort !== null) {
        throw new Error('Slack inbound listener is already running');
      }

      if (selfBotId === undefined) {
        await this.probe(signal);
      }
      if (ownerBotDmChannelId === null && effectiveOwnerUserId !== undefined) {
        await this.resolveOwnerBotDm?.(signal).catch(() => null);
      }

      let initialStartupWatermarkSec: number | null = null;
      const parsedSaved = parsePersistedWatermark(options.getWatermark?.());
      if (parsedSaved.lastEventTsSec !== null) {
        lastSeenEventTsSec = parsedSaved.lastEventTsSec;
        latestLiveTsStr = parsedSaved.lastEventTsStr;
      }
      if (parsedSaved.failedCatchupFloorSec !== null) {
        failedCatchupFloorSec =
          failedCatchupFloorSec === null
            ? parsedSaved.failedCatchupFloorSec
            : Math.min(failedCatchupFloorSec, parsedSaved.failedCatchupFloorSec);
      }
      if (failedCatchupFloorSec !== null) {
        initialStartupWatermarkSec =
          lastSeenEventTsSec !== null
            ? Math.min(lastSeenEventTsSec, failedCatchupFloorSec)
            : failedCatchupFloorSec;
      } else if (lastSeenEventTsSec !== null) {
        initialStartupWatermarkSec = lastSeenEventTsSec;
      }

      const ac = new AbortController();
      inboundAbort = ac;
      const onParentAbort = (): void => ac.abort();
      if (signal.aborted) {
        ac.abort();
      } else {
        signal.addEventListener('abort', onParentAbort, { once: true });
      }

      const firstConnectGate: { resolve: () => void; reject: (err: Error) => void } = {
        resolve: () => undefined,
        reject: () => undefined,
      };
      const firstConnectPromise = new Promise<void>((res, rej) => {
        firstConnectGate.resolve = res;
        firstConnectGate.reject = rej;
      });

      inboundLoop = (async () => {
        let backoffMs = reconnectBaseDelayMs;
        let halted = false;
        let connectedOnce = false;
        let pendingCompetingConfirm = false;
        let frozenDisconnectWatermarkSec: number | null = initialStartupWatermarkSec;

        try {
          while (!ac.signal.aborted && !halted) {
            let wssUrl: string;
            try {
              const openRes = await callSlackApi('apps.connections.open', {}, appToken, ac.signal);
              if (getBool(openRes.data, 'ok') !== true) {
                const errCode = getStr(openRes.data, 'error') ?? 'unknown_error';
                throw new Error(`apps.connections.open failed: ${errCode}`);
              }
              const urlVal = getStr(openRes.data, 'url');
              if (urlVal === undefined || urlVal.length === 0) {
                throw new Error('apps.connections.open returned empty url');
              }
              wssUrl = urlVal;
            } catch (err) {
              if (!connectedOnce) {
                firstConnectGate.reject(err instanceof Error ? err : new Error(redactor.redactError(err)));
                return;
              }
              await sleepAbortable(backoffMs, ac.signal);
              backoffMs = Math.min(backoffMs * 2, 30_000);
              continue;
            }

            const ws = new globalThis.WebSocket(wssUrl);
            activeWs = ws;
            let needDebounceReopen = false;

            await new Promise<void>((resolveSession) => {
              let settled = false;
              let lastTickAt = Date.now();

              const finish = (): void => {
                if (!settled) {
                  settled = true;
                  clearInterval(driftTimer);
                  ac.signal.removeEventListener('abort', onAbortWs);
                  if (activeWs === ws) activeWs = null;
                  // Freeze disconnect watermark so reconnect catch-up uses the exact pre-disconnect point
                  // (and NEVER skips an earlier failedCatchupFloorSec)!
                  const currentWm =
                    failedCatchupFloorSec !== null
                      ? lastSeenEventTsSec !== null
                        ? Math.min(lastSeenEventTsSec, failedCatchupFloorSec)
                        : failedCatchupFloorSec
                      : lastSeenEventTsSec;
                  if (currentWm !== null) {
                    frozenDisconnectWatermarkSec =
                      frozenDisconnectWatermarkSec === null
                        ? currentWm
                        : Math.min(frozenDisconnectWatermarkSec, currentWm);
                  }
                  resolveSession();
                }
              };

              const onAbortWs = (): void => {
                try {
                  ws.close(1000, 'shutdown');
                } catch {
                  // ignore
                }
                finish();
              };
              ac.signal.addEventListener('abort', onAbortWs, { once: true });

              // Sleep/suspend drift watchdog: if event loop jumped > 2x check interval, force reconnect!
              const driftTimer = setInterval(() => {
                const now = Date.now();
                if (now - lastTickAt > sleepDriftCheckMs * 2 + 2_000) {
                  try {
                    ws.close(1000, 'clock_drift_reconnect');
                  } catch {
                    // ignore
                  }
                }
                lastTickAt = now;
              }, sleepDriftCheckMs);
              driftTimer.unref();

              let envelopeChain: Promise<void> = Promise.resolve();

              ws.addEventListener('open', () => {
                if (!connectedOnce) {
                  connectedOnce = true;
                  firstConnectGate.resolve();
                }
              });

              ws.addEventListener('message', (ev) => {
                const rawText = wsMessageDataToString(ev.data);
                envelopeChain = envelopeChain.then(async () => {
                  if (settled) return;
                  try {
                    const action = await processSocketEnvelope(ws, rawText, sink, ac.signal);
                    if (action === 'hello_ok') {
                      backoffMs = reconnectBaseDelayMs;
                      pendingCompetingConfirm = false;
                      // Run catch-up on reconnect using frozen disconnect watermark + 180s overlap!
                      if (frozenDisconnectWatermarkSec !== null) {
                        const wm = frozenDisconnectWatermarkSec;
                        frozenDisconnectWatermarkSec = null;
                        await catchUpSinceWatermark(sink, wm, ac.signal).catch(() => undefined);
                      }
                    } else if (action === 'competing_candidate') {
                      if (competingConsumerDebounceMs <= 0 || pendingCompetingConfirm) {
                        // Confirmed persistent competing consumer -> halt permanently!
                        sink.onCompetingConsumer(
                          'slack',
                          'Slack Socket Mode confirmed hello.num_connections > 1; halting immediately',
                        );
                        halted = true;
                        try {
                          ws.close(1000, 'competing_consumer');
                        } catch {
                          // ignore
                        }
                        finish();
                      } else {
                        // First sighting (e.g. laptop lid wake): wait debounce window and re-check once!
                        pendingCompetingConfirm = true;
                        needDebounceReopen = true;
                        try {
                          ws.close(1000, 'competing_debounce_recheck');
                        } catch {
                          // ignore
                        }
                        finish();
                      }
                    } else if (action === 'halt') {
                      halted = true;
                      try {
                        ws.close(1000, 'halted');
                      } catch {
                        // ignore
                      }
                      finish();
                    } else if (action === 'reconnect') {
                      try {
                        ws.close(1000, 'server_disconnect');
                      } catch {
                        // ignore
                      }
                      finish();
                    }
                  } catch {
                    // Spool failed -> intentionally DO NOT send ACK; close socket so Slack redelivers on reconnect!
                    try {
                      ws.close(1011, 'spool_failure');
                    } catch {
                      // ignore
                    }
                    finish();
                  }
                });
              });

              ws.addEventListener('error', () => {
                if (!connectedOnce) {
                  firstConnectGate.reject(new Error('Slack Socket Mode WebSocket connection error'));
                }
                finish();
              });

              ws.addEventListener('close', () => {
                finish();
              });
            });

            if (!ac.signal.aborted && !halted) {
              if (needDebounceReopen) {
                await sleepAbortable(competingConsumerDebounceMs, ac.signal);
              } else {
                await sleepAbortable(backoffMs, ac.signal);
                backoffMs = Math.min(backoffMs * 2, 30_000);
              }
            }
          }
        } finally {
          signal.removeEventListener('abort', onParentAbort);
          if (!connectedOnce) {
            firstConnectGate.resolve();
          }
        }
      })();

      try {
        await firstConnectPromise;
      } catch (err) {
        ac.abort();
        if (inboundAbort === ac) inboundAbort = null;
        inboundLoop = null;
        throw err;
      }
    },

    async stopInbound(): Promise<void> {
      if (inboundAbort !== null) {
        inboundAbort.abort();
        inboundAbort = null;
      }
      if (activeWs !== null) {
        try {
          activeWs.close(1000, 'stop');
        } catch {
          // ignore
        }
        activeWs = null;
      }
      if (inboundLoop !== null) {
        await inboundLoop.catch(() => undefined);
        inboundLoop = null;
      }
      if (activeMediaDownloads.size > 0) {
        await Promise.allSettled(Array.from(activeMediaDownloads));
      }
    },
  };

  return plugin;
}
