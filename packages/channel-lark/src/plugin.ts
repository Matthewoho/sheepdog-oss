import { createHash } from 'node:crypto';
import { basename } from 'node:path';
import {
  ChannelDeliveryError,
  parseCanonicalChannelId,
  sanitizeCardText,
  type ChannelAudienceFact,
  type ChannelAudienceKind,
  type ChannelCapabilities,
  type ChannelCardUpdate,
  type ChannelInboundEvent,
  type ChannelInboundSink,
  type ChannelMessageRef,
  type ChannelPlugin,
  type ChannelProbeResult,
  type ChannelReactionOptions,
  type ChannelSendResult,
  type OutboundMessage,
  type SheepdogLocale,
} from '@sheepdog/channel';
import { SecretRedactor } from '@sheepdog/channel/runtime';
import {
  LARK_DEFAULT_REPLY_SUFFIX,
  buildLarkCardV2,
  buildLarkCardV2Resolved,
  buildLarkCompactReplyCard,
  formatBeijingTime,
} from './card.js';
import { parseLarkMessageContent, type LarkRawMention } from './content.js';
import {
  PBBP2_METHOD_CONTROL,
  PBBP2_METHOD_DATA,
  Pbbp2FragmentAssembler,
  buildPbbp2AckFrame,
  buildPbbp2PingFrame,
  decodePbbp2Frame,
  getPbbp2Header,
} from './pbbp2.js';
import { isSafeLarkId, type LarkUserMessage, type LarkUserTransport } from './user-transport.js';

/** 50-minute safety margin inside Lark's 1-hour `uuid` deduplication window (Spec 006 §3.4 / §3.7). */
export const LARK_UUID_IDEMPOTENCY_WINDOW_MS = 3_000_000;
export const LARK_UUID_MAX_CHARS = 50;

/** 13-day renewal threshold before Feishu's hard 14-day card PATCH wall (Spec 008 Wave 2 / I-008-7). */
export const LARK_PINNED_INDEX_RENEW_MS = 13 * 24 * 60 * 60 * 1000;

export const LARK_DEFAULT_MEDIA_MAX_BYTES = 20 * 1024 * 1024;

const MAX_TRACKED_SELF_IDS = 5_000;
const MAX_PERSISTED_SELF_ACK_IDS = 500;
const MAX_TRACKED_POLL_MESSAGES = 500;
const MAX_TRACKED_SEEN_REACTIONS = 2_000;
const MAX_TRACKED_MEDIA_DOWNLOADS = 2_000;
const CHAT_LIST_CACHE_TTL_MS = 300_000;

/**
 * Returns true when a pinned hub index card is >= 13 days old and should be renewed + re-pinned
 * before hitting Feishu's 14-day PATCH expiry wall.
 */
export function shouldRenewLarkPinnedIndex(
  createdAtMs: number,
  nowMs: number = Date.now(),
): boolean {
  return nowMs - createdAtMs >= LARK_PINNED_INDEX_RENEW_MS;
}

/**
 * Produces a collision-free Lark `uuid` within the 50-char API limit (leaving room for `_txt` fallback).
 * Long keys (e.g. `card:<askRef>:<channelId>`) are SHA-256 hashed instead of prefix-truncated.
 */
export function formatLarkUuid(idempotencyKey: string): string {
  if (idempotencyKey.length <= LARK_UUID_MAX_CHARS - 4) {
    return idempotencyKey;
  }
  const digest = createHash('sha256').update(idempotencyKey, 'utf8').digest('hex').slice(0, 42);
  return `sd_${digest}`;
}

export const LARK_CAPABILITIES: ChannelCapabilities = {
  interactiveCards: true,
  inPlaceCardUpdate: true,
  threads: true,
  reactions: true,
  supportsEdit: true,
  supportsRedact: true,
  idempotencyWindowMs: LARK_UUID_IDEMPOTENCY_WINDOW_MS,
  maxMessageChars: 4000,
  maxCallbackBytes: 2048,
};

/** Explicit Lark business error codes that indicate card schema/rendering rejection (safe for plain-text fallback). */
const LARK_CARD_FALLBACK_CODES = new Set<number>([
  11310,
  200621,
  230001,
  230099,
  300317,
]);

/** Lark business error codes indicating a card PATCH expired (>14d) or target cannot be patched -> fallback to reply. */
const LARK_PATCH_FALLBACK_CODES = new Set<number>([
  230099,
  230072,
  230011,
]);

/** Lark reaction codes treated as idempotent no-op (deleted message, bot not in chat, no permission, already reacted). */
const LARK_REACTION_NOOP_CODES = new Set<number>([
  231001,
  231002,
  231003,
  230002,
  230011,
]);

/** Lark pin codes indicating message is already pinned (idempotent no-op). */
const LARK_PIN_ALREADY_CODES = new Set<number>([
  232001,
  232003,
]);

const LARK_AUTH_CODES = new Set<number>([
  99991663,
  99991664,
  99991668,
  99991672,
  10003,
  10014,
]);

const LARK_PERMANENT_CODES = new Set<number>([
  230002,
  230006,
  230011,
  230013,
  230025,
  230027,
  231003,
]);

export type LarkInboundMode = 'dual' | 'bot_ws_only' | 'user_poll_shadow';

export interface LarkDownloadedMediaAttachment {
  readonly name: string;
  readonly localPath: string;
  readonly mimeType: string;
  readonly bytes: number;
}

export interface LarkEventTransport {
  start(sink: ChannelInboundSink, signal: AbortSignal): Promise<void>;
  stop(): Promise<void>;
}

export interface LarkTrackedMessageMeta {
  readonly chatId: string;
  readonly channelKind: ChannelAudienceKind;
  readonly dmPeer?: 'self_bot' | 'other';
  readonly lastBody?: string;
}

export interface LarkChannelPlugin extends ChannelPlugin {
  isHubMirroringHalted(): boolean;
}

export interface NormalizeLarkEventOptions {
  readonly appId?: string;
  readonly ownerOpenId?: string;
  readonly ownerBotDmChannelId?: string;
  readonly topicGroupChannelId?: string;
  readonly replySuffix?: string;
  readonly sentUserMessageIds?: ReadonlySet<string>;
  readonly selfAckReactionIds?: ReadonlySet<string>;
  readonly fromBotWs?: boolean;
  readonly resolveMessageMeta?: (messageId: string) => LarkTrackedMessageMeta | undefined;
}

export interface LarkChannelOptions {
  readonly appId: string;
  readonly appSecret: string;
  readonly encryptKey?: string;
  readonly verificationToken?: string;
  readonly apiBaseUrl?: string;
  readonly wsEndpointUrl?: string;
  readonly locale?: SheepdogLocale;
  readonly redactor?: SecretRedactor;
  /** Bound internal Lark `open_id`s so p2p DMs with known internal peers are not flagged external. */
  readonly internalOpenIds?: readonly string[];
  readonly audienceTtlMs?: number;
  readonly requestTimeoutMs?: number;
  readonly eventTransport?: LarkEventTransport;
  /** Spec 008 Wave 1 & Wave 2 options */
  readonly ownerOpenId?: string;
  readonly ownerBotDmChannelId?: string;
  readonly topicGroupChannelId?: string;
  readonly userTransport?: LarkUserTransport;
  readonly inboundMode?: LarkInboundMode;
  readonly pollIntervalMs?: number;
  readonly overlapMs?: number;
  readonly reactionPollIntervalMs?: number;
  readonly ignoreMutedChats?: boolean;
  readonly replySuffix?: string;
  readonly mediaDir?: string;
  readonly mediaMaxBytes?: number;
  readonly onMediaDownloaded?: (
    signalId: string,
    attachment: LarkDownloadedMediaAttachment,
  ) => void;
  readonly onHubOwnerOnlyRevoked?: (channelId: string, reason: string) => void;
  readonly getWatermark?: () => string | null;
  readonly setWatermark?: (iso: string) => void;
  readonly getSelfAckReactionIds?: () => readonly string[];
  readonly setSelfAckReactionIds?: (ids: readonly string[]) => void;
}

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

function getArr(o: object | null, k: string): readonly unknown[] | undefined {
  if (o === null || !Object.hasOwn(o, k)) return undefined;
  const v: unknown = Reflect.get(o, k);
  return Array.isArray(v) ? v : undefined;
}

function stripLarkPrefix(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return undefined;
  return trimmed.startsWith('lark:') ? trimmed.slice('lark:'.length) : trimmed;
}

function addBoundedSet(set: Set<string>, value: string, cap: number): void {
  if (value.length === 0) return;
  if (set.has(value)) {
    set.delete(value);
  }
  set.add(value);
  while (set.size > cap) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
    else break;
  }
}

function setBoundedMap<V>(map: Map<string, V>, key: string, value: V, cap: number): void {
  if (map.has(key)) {
    map.delete(key);
  }
  map.set(key, value);
  while (map.size > cap) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
    else break;
  }
}

/**
 * Strictly parses Lark `user_count`, which Feishu OpenAPI returns as a decimal string (e.g. `"42"`),
 * or occasionally as a number. Rejects `NaN`, negatives, floats, or malformed strings (`null` -> non-authoritative).
 */
export function parseLarkUserCount(raw: unknown): number | null {
  if (typeof raw === 'number') {
    return Number.isSafeInteger(raw) && raw >= 0 ? raw : null;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!/^\d{1,9}$/.test(trimmed)) {
      return null;
    }
    const n = Number(trimmed);
    return Number.isSafeInteger(n) && n >= 0 ? n : null;
  }
  return null;
}

function isPreSendNetworkError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const causeObj = getObj(Reflect.get(err, 'cause'));
  const code = getStr(causeObj, 'code') ?? getStr(err, 'code');
  return code === 'ECONNREFUSED' || code === 'ENOTFOUND' || code === 'EAI_AGAIN';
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

function wsBinaryToUint8Array(data: unknown): Uint8Array | null {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  return null;
}

function parseLarkTimestampMs(raw: string | undefined, fallback: number): number {
  if (raw === undefined || !/^\d+$/.test(raw)) return fallback;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n <= 0) return fallback;
  return n < 10_000_000_000 ? n * 1000 : n;
}

function mapLarkMsgTypeToContentType(
  msgType: string | undefined,
): 'text' | 'rich' | 'card' | 'file' | 'media' | 'other' {
  switch ((msgType ?? '').trim().toLowerCase()) {
    case 'text':
      return 'text';
    case 'post':
    case 'merge_forward':
      return 'rich';
    case 'interactive':
      return 'card';
    case 'file':
      return 'file';
    case 'image':
    case 'audio':
    case 'media':
      return 'media';
    default:
      return 'other';
  }
}

function classifyLarkChannelKind(
  chatType: string | undefined,
  chatId: string,
  topicGroupExternalId: string | undefined,
): ChannelAudienceKind {
  if (chatType === 'p2p') return 'dm';
  if (chatType === 'topic' || (topicGroupExternalId !== undefined && chatId === topicGroupExternalId)) {
    return 'topic_group';
  }
  return 'group';
}

function isReactionNoopErrorText(text: string): boolean {
  const lower = text.toLowerCase();
  return (
    text.includes('231003') ||
    text.includes('231002') ||
    text.includes('231001') ||
    text.includes('230002') ||
    text.includes('230011') ||
    lower.includes('already') ||
    lower.includes('not in chat') ||
    lower.includes('has no permission') ||
    lower.includes('message not found') ||
    lower.includes('deleted') ||
    lower.includes('recalled')
  );
}

function isPatchExpiredMessage(msg: string): boolean {
  const lower = msg.toLowerCase();
  return (
    lower.includes('14 day') ||
    lower.includes('expired') ||
    lower.includes('exceed') ||
    lower.includes('too old') ||
    lower.includes('cannot be updated') ||
    lower.includes('not support update')
  );
}

function extractRawMentionsFromEvent(msgObj: object): readonly LarkRawMention[] {
  const rawArr = getArr(msgObj, 'mentions');
  if (rawArr === undefined) return [];
  const out: LarkRawMention[] = [];
  for (const item of rawArr) {
    const obj = getObj(item);
    if (obj === null) continue;
    const key = getStr(obj, 'key');
    const idObj = getObj(Reflect.get(obj, 'id'));
    const id = getStr(idObj, 'open_id') ?? getStr(obj, 'id');
    const name = getStr(obj, 'name');
    out.push({
      ...(key !== undefined ? { key } : {}),
      ...(id !== undefined ? { id } : {}),
      ...(name !== undefined ? { name } : {}),
    });
  }
  return out;
}

/**
 * Normalizes a decoded Feishu/Lark v2 event payload (from WS `pbbp2` or Webhook)
 * into a canonical `ChannelInboundEvent`.
 */
export function normalizeLarkEventPayload(
  payloadObj: object,
  selfBotOpenId: string | undefined,
  now: number = Date.now(),
  opts?: NormalizeLarkEventOptions,
): {
  readonly event: ChannelInboundEvent | null;
  readonly isCardAction: boolean;
  readonly imageKeys?: readonly string[];
  readonly unresolvedReactionMessageId?: string;
} {
  const headerObj = getObj(Reflect.get(payloadObj, 'header'));
  const eventType = getStr(headerObj, 'event_type') ?? getStr(payloadObj, 'type');
  const eventObj = getObj(Reflect.get(payloadObj, 'event'));

  const ownerBotDmExt = stripLarkPrefix(opts?.ownerBotDmChannelId);
  const topicGroupExt = stripLarkPrefix(opts?.topicGroupChannelId);
  const replySuffix = opts?.replySuffix ?? LARK_DEFAULT_REPLY_SUFFIX;

  if (eventType === 'card.action.trigger' && eventObj !== null) {
    const operatorObj = getObj(Reflect.get(eventObj, 'operator'));
    const senderOpenId = getStr(operatorObj, 'open_id');
    const actionObj = getObj(Reflect.get(eventObj, 'action'));
    const valObj = getObj(actionObj !== null ? Reflect.get(actionObj, 'value') : null);
    const tokenId = getStr(valObj, 'action_token');
    const ctxObj = getObj(Reflect.get(eventObj, 'context'));
    const externalChannelId = getStr(ctxObj, 'open_chat_id');
    const externalMessageId = getStr(ctxObj, 'open_message_id');
    const callbackId = getStr(headerObj, 'event_id') ?? getStr(eventObj, 'token') ?? String(now);

    if (
      senderOpenId === undefined ||
      tokenId === undefined ||
      externalChannelId === undefined ||
      externalMessageId === undefined
    ) {
      return { event: null, isCardAction: true };
    }
    return {
      isCardAction: true,
      event: {
        type: 'action_callback',
        platform: 'lark',
        callbackId,
        tokenId,
        senderSource: 'lark',
        senderRef: senderOpenId,
        externalChannelId,
        externalMessageId,
        clickedAt: parseLarkTimestampMs(getStr(headerObj, 'create_time'), now),
      },
    };
  }

  if (
    (eventType === 'im.chat.member.user.added_v1' ||
      eventType === 'im.chat.member.user.deleted_v1' ||
      eventType === 'im.chat.member.bot.added_v1' ||
      eventType === 'im.chat.member.bot.deleted_v1' ||
      eventType === 'im.chat.updated_v1') &&
    eventObj !== null
  ) {
    const chatId = getStr(eventObj, 'chat_id');
    if (chatId === undefined || !isSafeLarkId(chatId, 'oc')) {
      return { event: null, isCardAction: false };
    }
    return {
      isCardAction: false,
      event: {
        type: 'audience_changed',
        platform: 'lark',
        channelId: `lark:${chatId}`,
        observedAt: parseLarkTimestampMs(getStr(headerObj, 'create_time'), now),
      },
    };
  }

  if (eventType === 'im.message.recalled_v1' && eventObj !== null) {
    const chatId = getStr(eventObj, 'chat_id');
    const msgId = getStr(eventObj, 'message_id');
    if (chatId === undefined || msgId === undefined || !isSafeLarkId(chatId, 'oc')) {
      return { event: null, isCardAction: false };
    }
    return {
      isCardAction: false,
      event: {
        type: 'message_redact',
        platform: 'lark',
        sourceId: msgId,
        channelId: `lark:${chatId}`,
        redactedAt: parseLarkTimestampMs(getStr(eventObj, 'recall_time'), now),
        reason: 'source_deleted',
      },
    };
  }

  if (eventType === 'im.message.reaction.created_v1' && eventObj !== null) {
    const msgId = getStr(eventObj, 'message_id');
    const reactionTypeObj = getObj(Reflect.get(eventObj, 'reaction_type'));
    const emojiType = getStr(reactionTypeObj, 'emoji_type');
    const reactionId = getStr(eventObj, 'reaction_id');
    const operatorType = getStr(eventObj, 'operator_type');
    const userIdObj = getObj(Reflect.get(eventObj, 'user_id'));
    const senderOpenId =
      getStr(userIdObj, 'open_id') ??
      getStr(eventObj, 'app_id') ??
      '';

    if (
      msgId === undefined ||
      emojiType === undefined ||
      emojiType.length === 0 ||
      senderOpenId.length === 0
    ) {
      return { event: null, isCardAction: false };
    }
    // Suppress self-added reactions (REG-045) and self-bot reactions
    if (reactionId !== undefined && opts?.selfAckReactionIds?.has(reactionId) === true) {
      return { event: null, isCardAction: false };
    }
    if (
      (selfBotOpenId !== undefined && senderOpenId === selfBotOpenId) ||
      (opts?.appId !== undefined &&
        (senderOpenId === opts.appId || (operatorType === 'app' && getStr(eventObj, 'app_id') === opts.appId)))
    ) {
      return { event: null, isCardAction: false };
    }

    const rawChatId = getStr(eventObj, 'chat_id') ?? getStr(eventObj, 'open_chat_id');
    const cachedMeta =
      rawChatId !== undefined && isSafeLarkId(rawChatId, 'oc')
        ? undefined
        : opts?.resolveMessageMeta?.(msgId);
    const resolvedChatId =
      rawChatId !== undefined && isSafeLarkId(rawChatId, 'oc')
        ? rawChatId
        : cachedMeta !== undefined && isSafeLarkId(cachedMeta.chatId, 'oc')
          ? cachedMeta.chatId
          : undefined;

    if (resolvedChatId === undefined) {
      // NEVER fabricate invalid `lark:om_...` channel IDs; allow async resolver on cache miss or drop safely!
      return {
        event: null,
        isCardAction: false,
        unresolvedReactionMessageId: msgId,
      };
    }

    const chatType = getStr(eventObj, 'chat_type');
    const channelKind: ChannelAudienceKind =
      chatType !== undefined
        ? classifyLarkChannelKind(chatType, resolvedChatId, topicGroupExt)
        : cachedMeta?.channelKind ?? classifyLarkChannelKind(undefined, resolvedChatId, topicGroupExt);
    const dmPeer: 'self_bot' | 'other' | undefined =
      channelKind === 'dm'
        ? cachedMeta?.dmPeer ??
          (opts?.fromBotWs === true
            ? 'self_bot'
            : ownerBotDmExt !== undefined && resolvedChatId === ownerBotDmExt
              ? 'self_bot'
              : 'other')
        : undefined;

    return {
      isCardAction: false,
      event: {
        type: 'reaction_added',
        platform: 'lark',
        sourceId:
          reactionId !== undefined && reactionId.length > 0
            ? `react:${msgId}:${reactionId}`
            : `react:${msgId}:${senderOpenId}:${emojiType}`,
        channelId: `lark:${resolvedChatId}`,
        channelKind,
        ...(dmPeer !== undefined ? { dmPeer } : {}),
        senderRef: senderOpenId,
        reaction: emojiType,
        targetMessageId: msgId,
        reactedAt: parseLarkTimestampMs(
          getStr(eventObj, 'action_time') ?? getStr(headerObj, 'create_time'),
          now,
        ),
      },
    };
  }

  if (eventType === 'im.message.receive_v1' && eventObj !== null) {
    const msgObj = getObj(Reflect.get(eventObj, 'message'));
    const senderObj = getObj(Reflect.get(eventObj, 'sender'));
    const senderIdObj = getObj(senderObj !== null ? Reflect.get(senderObj, 'sender_id') : null);
    if (msgObj === null) return { event: null, isCardAction: false };

    const chatId = getStr(msgObj, 'chat_id');
    const msgId = getStr(msgObj, 'message_id');
    if (chatId === undefined || msgId === undefined || !isSafeLarkId(chatId, 'oc')) {
      return { event: null, isCardAction: false };
    }

    const chatType = getStr(msgObj, 'chat_type');
    const channelKind = classifyLarkChannelKind(chatType, chatId, topicGroupExt);
    const dmPeer: 'self_bot' | 'other' | undefined =
      channelKind === 'dm'
        ? opts?.fromBotWs === true
          ? 'self_bot'
          : ownerBotDmExt !== undefined && chatId === ownerBotDmExt
            ? 'self_bot'
            : 'other'
        : undefined;

    const senderOpenId =
      getStr(senderIdObj, 'open_id') ??
      getStr(senderIdObj, 'app_id') ??
      getStr(senderObj, 'id') ??
      'unknown';
    const senderAppId = getStr(senderObj, 'app_id') ?? getStr(senderIdObj, 'app_id');
    const senderType = getStr(senderObj, 'sender_type');

    const msgType = getStr(msgObj, 'message_type');
    const rawMentions = extractRawMentionsFromEvent(msgObj);
    const parsedContent = parseLarkMessageContent(msgType, getStr(msgObj, 'content'), rawMentions);

    // I-008-4: Dual-key self-bot (bot open_id OR app_id) + tightened self-agent user-reply detection
    const isSelfReplySuffixFallback =
      replySuffix.length > 0 &&
      (opts?.ownerOpenId === undefined || senderOpenId === opts.ownerOpenId) &&
      (msgType === 'interactive' || parsedContent.text.trimEnd().endsWith(replySuffix)) &&
      parsedContent.text.includes(replySuffix);
    const isSelf =
      (selfBotOpenId !== undefined && senderOpenId === selfBotOpenId) ||
      (opts?.appId !== undefined &&
        (senderOpenId === opts.appId || senderAppId === opts.appId)) ||
      opts?.sentUserMessageIds?.has(msgId) === true ||
      isSelfReplySuffixFallback;

    const threadId = getStr(msgObj, 'thread_id');
    const rootId = getStr(msgObj, 'root_id');
    const parentId = getStr(msgObj, 'parent_id');
    const contentType = mapLarkMsgTypeToContentType(msgType);

    return {
      isCardAction: false,
      ...(parsedContent.imageKeys.length > 0 ? { imageKeys: parsedContent.imageKeys } : {}),
      event: {
        type: 'message_upsert',
        platform: 'lark',
        sourceId: msgId,
        channelId: `lark:${chatId}`,
        channelKind,
        ...(dmPeer !== undefined ? { dmPeer } : {}),
        senderRef: senderOpenId,
        senderKind: senderType === 'app' || senderType === 'bot' ? 'bot' : 'human',
        isSelfBot: isSelf,
        sentAt: parseLarkTimestampMs(getStr(msgObj, 'create_time'), now),
        body: parsedContent.text,
        contentType,
        ...(parsedContent.mentions.length > 0 ? { mentions: parsedContent.mentions } : {}),
        ...(threadId !== undefined && threadId.length > 0 ? { threadExternalId: threadId } : {}),
        ...(rootId !== undefined && rootId.length > 0 ? { rootExternalId: rootId } : {}),
        ...(parentId !== undefined && parentId.length > 0 ? { replyToExternalId: parentId } : {}),
      },
    };
  }

  return { event: null, isCardAction: false };
}

/**
 * @experimental Native `pbbp2` WebSocket event transport using Node's built-in `globalThis.WebSocket`.
 * - Fetches `{ URL, ClientConfig }` from `/callback/ws/endpoint`
 * - Sends periodic `CONTROL/ping` frames using server `PingInterval`
 * - Reassembles multi-frame `DATA` payloads (`message_id`, `sum`, `seq`)
 * - Commits to `sink.onEvent(ev)` BEFORE sending the `pbbp2` ACK frame (<3s from last fragment)
 */
export function createExperimentalLarkWsTransport(options: {
  readonly appId: string;
  readonly appSecret: string;
  readonly wsEndpointUrl: string;
  readonly getSelfBotOpenId: () => string | undefined;
  readonly getNormalizeOptions?: () => NormalizeLarkEventOptions;
  readonly resolveMessageMetaAsync?: (
    messageId: string,
    signal?: AbortSignal,
  ) => Promise<LarkTrackedMessageMeta | null>;
  readonly onMessageSpooled?: (
    ev: Extract<ChannelInboundEvent, { type: 'message_upsert' }>,
    imageKeys: readonly string[],
  ) => void;
  readonly redactor: SecretRedactor;
  readonly defaultPingIntervalSec?: number;
  readonly reconnectBaseDelayMs?: number;
}): LarkEventTransport {
  let abortCtrl: AbortController | null = null;
  let loopPromise: Promise<void> | null = null;
  let activeWs: WebSocket | null = null;

  return {
    async start(sink: ChannelInboundSink, signal: AbortSignal): Promise<void> {
      if (abortCtrl !== null) {
        throw new Error('Lark WS transport is already started');
      }
      const ac = new AbortController();
      abortCtrl = ac;
      const onParentAbort = (): void => ac.abort();
      if (signal.aborted) {
        ac.abort();
      } else {
        signal.addEventListener('abort', onParentAbort, { once: true });
      }

      const firstGate: { resolve: () => void; reject: (err: Error) => void } = {
        resolve: () => undefined,
        reject: () => undefined,
      };
      const firstReady = new Promise<void>((res, rej) => {
        firstGate.resolve = res;
        firstGate.reject = rej;
      });

      loopPromise = (async () => {
        let backoffMs = options.reconnectBaseDelayMs ?? 1_000;
        let connectedOnce = false;
        const assembler = new Pbbp2FragmentAssembler();

        try {
          while (!ac.signal.aborted) {
            let wsUrl: string;
            let pingSec = options.defaultPingIntervalSec ?? 120;
            let serviceId = 0;

            try {
              const epRes = await fetch(options.wsEndpointUrl, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  AppID: options.appId,
                  AppSecret: options.appSecret,
                }),
                signal: ac.signal,
              });
              if (!epRes.ok) {
                throw new Error(`Lark ws endpoint HTTP ${String(epRes.status)}`);
              }
              const parsed: unknown = await epRes.json();
              const obj = getObj(parsed);
              const dataObj = getObj(obj !== null ? Reflect.get(obj, 'data') : null);
              const urlStr = getStr(dataObj, 'URL');
              if (urlStr === undefined || urlStr.length === 0) {
                throw new Error('Lark ws endpoint missing data.URL');
              }
              wsUrl = urlStr;
              const clientCfg = getObj(dataObj !== null ? Reflect.get(dataObj, 'ClientConfig') : null);
              const cfgPing = getNum(clientCfg, 'PingInterval');
              if (cfgPing !== undefined && cfgPing > 0) {
                pingSec = cfgPing;
              }
              try {
                const parsedUrl = new URL(wsUrl);
                const sidStr = parsedUrl.searchParams.get('service_id');
                if (sidStr !== null && /^-?\d+$/.test(sidStr)) {
                  serviceId = Number(sidStr);
                }
              } catch {
                serviceId = 0;
              }
            } catch (err) {
              if (!connectedOnce) {
                firstGate.reject(err instanceof Error ? err : new Error(options.redactor.redactError(err)));
                return;
              }
              await sleepAbortable(backoffMs, ac.signal);
              backoffMs = Math.min(backoffMs * 2, 30_000);
              continue;
            }

            const ws = new globalThis.WebSocket(wsUrl);
            ws.binaryType = 'arraybuffer';
            activeWs = ws;

            await new Promise<void>((resolveSession) => {
              let settled = false;
              let pingTimer: NodeJS.Timeout | null = null;
              let stableTimer: NodeJS.Timeout | null = null;
              let pingSeq = 1n;

              const finish = (): void => {
                if (!settled) {
                  settled = true;
                  if (pingTimer !== null) clearInterval(pingTimer);
                  if (stableTimer !== null) clearTimeout(stableTimer);
                  ac.signal.removeEventListener('abort', onAbortWs);
                  if (activeWs === ws) activeWs = null;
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

              ws.addEventListener('open', () => {
                // Only reset reconnect backoff after connection stays stable >= 5s (prevent immediate-drop thrash)
                stableTimer = setTimeout(() => {
                  backoffMs = options.reconnectBaseDelayMs ?? 1_000;
                }, 5_000);
                stableTimer.unref();
                pingTimer = setInterval(() => {
                  if (ws.readyState === globalThis.WebSocket.OPEN) {
                    ws.send(buildPbbp2PingFrame(serviceId, pingSeq));
                    pingSeq += 1n;
                  }
                }, Math.max(50, Math.round(pingSec * 1000)));
                pingTimer.unref();
                if (!connectedOnce) {
                  connectedOnce = true;
                  firstGate.resolve();
                }
              });

              ws.addEventListener('message', (ev) => {
                const rawBytes = wsBinaryToUint8Array(ev.data);
                if (rawBytes === null) return;
                void (async () => {
                  const t0 = Date.now();
                  const frame = decodePbbp2Frame(rawBytes);

                  if (frame.method === PBBP2_METHOD_CONTROL) {
                    const ctrlType = getPbbp2Header(frame, 'type');
                    if (ctrlType === 'pong' && frame.payload !== undefined && frame.payload.byteLength > 0) {
                      try {
                        const pongJson: unknown = JSON.parse(Buffer.from(frame.payload).toString('utf8'));
                        const pongObj = getObj(pongJson);
                        const nextPing = getNum(pongObj, 'PingInterval');
                        if (nextPing !== undefined && nextPing > 0 && pingTimer !== null) {
                          clearInterval(pingTimer);
                          pingTimer = setInterval(() => {
                            if (ws.readyState === globalThis.WebSocket.OPEN) {
                              ws.send(buildPbbp2PingFrame(serviceId, pingSeq));
                              pingSeq += 1n;
                            }
                          }, Math.max(50, Math.round(nextPing * 1000)));
                          pingTimer.unref();
                        }
                      } catch {
                        // ignore non-json pong
                      }
                    }
                    return;
                  }

                  if (frame.method !== PBBP2_METHOD_DATA) return;

                  const assembled = assembler.feed(frame);
                  if (assembled === null) {
                    return;
                  }

                  let eventPayload: object | null = null;
                  try {
                    const parsed: unknown = JSON.parse(Buffer.from(assembled).toString('utf8'));
                    eventPayload = getObj(parsed);
                  } catch {
                    eventPayload = null;
                  }

                  let ackData: Record<string, unknown> = { ok: true };
                  let spooledMsg: {
                    readonly ev: Extract<ChannelInboundEvent, { type: 'message_upsert' }>;
                    readonly imageKeys: readonly string[];
                  } | null = null;

                  if (eventPayload !== null) {
                    const normOpts: NormalizeLarkEventOptions = {
                      ...(options.getNormalizeOptions?.() ?? {}),
                      appId: options.appId,
                      fromBotWs: true,
                    };
                    const evNow = Date.now();
                    let normalized = normalizeLarkEventPayload(
                      eventPayload,
                      options.getSelfBotOpenId(),
                      evNow,
                      normOpts,
                    );
                    if (
                      normalized.event === null &&
                      normalized.unresolvedReactionMessageId !== undefined &&
                      options.resolveMessageMetaAsync !== undefined
                    ) {
                      const targetMid = normalized.unresolvedReactionMessageId;
                      const resolvedMeta = await options
                        .resolveMessageMetaAsync(targetMid, ac.signal)
                        .catch(() => null);
                      if (resolvedMeta !== null) {
                        normalized = normalizeLarkEventPayload(
                          eventPayload,
                          options.getSelfBotOpenId(),
                          evNow,
                          {
                            ...normOpts,
                            resolveMessageMeta: (mid) =>
                              mid === targetMid
                                ? resolvedMeta
                                : normOpts.resolveMessageMeta?.(mid),
                          },
                        );
                      }
                    }
                    if (normalized.event !== null) {
                      // Spool-Before-ACK: commit to channel-spool.db BEFORE sending pbbp2 ACK!
                      await sink.onEvent(normalized.event);
                      if (normalized.event.type === 'message_upsert') {
                        spooledMsg = {
                          ev: normalized.event,
                          imageKeys: normalized.imageKeys ?? [],
                        };
                      }
                    }
                    if (normalized.isCardAction) {
                      ackData = { toast: { type: 'info', content: 'Processing...' } };
                    }
                  }

                  if (ws.readyState === globalThis.WebSocket.OPEN) {
                    const ackBytes = buildPbbp2AckFrame(frame, ackData, Date.now() - t0);
                    ws.send(ackBytes);
                  }

                  // Trigger post-ACK async media download AFTER pbbp2 ACK!
                  if (spooledMsg !== null) {
                    options.onMessageSpooled?.(spooledMsg.ev, spooledMsg.imageKeys);
                  }
                })().catch(() => {
                  // Spool/decode failed -> do NOT ACK; close so server redelivers!
                  try {
                    ws.close(1011, 'frame_processing_failed');
                  } catch {
                    // ignore
                  }
                  finish();
                });
              });

              ws.addEventListener('error', () => {
                if (!connectedOnce) {
                  firstGate.reject(new Error('Lark pbbp2 WebSocket connection error'));
                }
                finish();
              });

              ws.addEventListener('close', () => {
                finish();
              });
            });

            if (!ac.signal.aborted) {
              await sleepAbortable(backoffMs, ac.signal);
              backoffMs = Math.min(backoffMs * 2, 30_000);
            }
          }
        } finally {
          signal.removeEventListener('abort', onParentAbort);
          if (!connectedOnce) {
            firstGate.resolve();
          }
        }
      })();

      try {
        await firstReady;
      } catch (err) {
        ac.abort();
        if (abortCtrl === ac) abortCtrl = null;
        loopPromise = null;
        throw err;
      }
    },

    async stop(): Promise<void> {
      if (abortCtrl !== null) {
        abortCtrl.abort();
        abortCtrl = null;
      }
      if (activeWs !== null) {
        try {
          activeWs.close(1000, 'stop');
        } catch {
          // ignore
        }
        activeWs = null;
      }
      if (loopPromise !== null) {
        await loopPromise.catch(() => undefined);
        loopPromise = null;
      }
    },
  };
}

export function createLarkChannelPlugin(options: LarkChannelOptions): LarkChannelPlugin {
  const apiBase = (options.apiBaseUrl ?? 'https://open.feishu.cn').replace(/\/+$/, '');
  const wsEndpointUrl = options.wsEndpointUrl ?? `${apiBase}/callback/ws/endpoint`;
  const redactor = options.redactor ?? new SecretRedactor();
  redactor.register(options.appId);
  redactor.register(options.appSecret);
  redactor.register(options.encryptKey);
  redactor.register(options.verificationToken);

  const internalOpenIds = new Set(options.internalOpenIds ?? []);
  if (options.ownerOpenId !== undefined && options.ownerOpenId.length > 0) {
    internalOpenIds.add(options.ownerOpenId);
  }
  const audienceTtlMs = options.audienceTtlMs ?? 300_000;
  const requestTimeoutMs = options.requestTimeoutMs ?? 10_000;
  const inboundMode: LarkInboundMode = options.inboundMode ?? 'bot_ws_only';
  const pollIntervalMs = options.pollIntervalMs ?? 25_000;
  const overlapMs = options.overlapMs ?? 180_000;
  const reactionPollIntervalMs = options.reactionPollIntervalMs ?? 300_000;
  const ignoreMutedChats = options.ignoreMutedChats ?? true;
  const replySuffix = options.replySuffix ?? LARK_DEFAULT_REPLY_SUFFIX;
  const mediaMaxBytes = options.mediaMaxBytes ?? LARK_DEFAULT_MEDIA_MAX_BYTES;
  const ownerBotDmExt = stripLarkPrefix(options.ownerBotDmChannelId);
  const topicGroupExt = stripLarkPrefix(options.topicGroupChannelId);
  const cardOptions = options.locale !== undefined ? { locale: options.locale } : undefined;

  let cachedToken: { readonly token: string; readonly expiresAt: number } | null = null;
  let selfBotOpenId: string | undefined;
  let discoveredBotAppId: string | undefined = options.appId;
  let hubMirrorsHalted = false;

  const sentUserMessageIds = new Set<string>();
  const selfAckReactionIds = new Set<string>();
  const initialSelfAckIds = options.getSelfAckReactionIds?.() ?? [];
  for (const rid of initialSelfAckIds.slice(-MAX_PERSISTED_SELF_ACK_IDS)) {
    if (typeof rid === 'string' && rid.length > 0) {
      addBoundedSet(selfAckReactionIds, rid, MAX_TRACKED_SELF_IDS);
    }
  }
  const mutedChatIds = new Set<string>();
  const botChatIds = new Set<string>();
  let botChatIdsLoaded = false;
  let lastChatListRefreshAt = 0;
  const knownChatTypes = new Map<string, string>();
  const recentPolledMessages = new Map<string, LarkTrackedMessageMeta>();
  const redactedPolledMessageIds = new Set<string>();
  const seenPolledReactions = new Set<string>();
  const scheduledImageDownloads = new Set<string>();
  const activeMediaDownloads = new Set<Promise<void>>();

  let wsStarted = false;
  let pollerAbort: AbortController | null = null;
  let pollerLoop: Promise<void> | null = null;

  function assertNotUserPollShadow(operation: string): void {
    if (inboundMode === 'user_poll_shadow') {
      throw new ChannelDeliveryError(
        'permanent',
        `lark_user_poll_shadow_outbound_blocked: '${operation}' is blocked in inboundMode=user_poll_shadow`,
      );
    }
  }

  function recordSelfAckReactionId(reactionId: string): void {
    if (reactionId.length === 0) return;
    addBoundedSet(selfAckReactionIds, reactionId, MAX_TRACKED_SELF_IDS);
    options.setSelfAckReactionIds?.(Array.from(selfAckReactionIds).slice(-MAX_PERSISTED_SELF_ACK_IDS));
  }

  function scheduleAsyncImageDownloads(
    channelId: string,
    messageId: string,
    imageKeys: readonly string[],
  ): void {
    const mediaDir = options.mediaDir;
    const userTransport = options.userTransport;
    if (mediaDir === undefined || userTransport === undefined || imageKeys.length === 0) {
      return;
    }
    if (!isSafeLarkId(messageId, 'om')) {
      return;
    }
    const signalId = `lark:${channelId}:${messageId}`;
    for (const imgKey of imageKeys) {
      if (!isSafeLarkId(imgKey, 'img')) continue;
      const dedup = `${messageId}:${imgKey}`;
      if (scheduledImageDownloads.has(dedup)) continue;
      addBoundedSet(scheduledImageDownloads, dedup, MAX_TRACKED_MEDIA_DOWNLOADS);
      const task = userTransport
        .downloadImage(messageId, imgKey, mediaDir, mediaMaxBytes)
        .then((res) => {
          if (res.ok) {
            options.onMediaDownloaded?.(signalId, {
              name: basename(res.localPath),
              localPath: res.localPath,
              mimeType: res.mimeType,
              bytes: res.bytes,
            });
          }
        })
        .catch(() => undefined);
      activeMediaDownloads.add(task);
      void task.finally(() => activeMediaDownloads.delete(task));
    }
  }

  function buildNormalizeOptions(): NormalizeLarkEventOptions {
    return {
      appId: discoveredBotAppId ?? options.appId,
      ...(options.ownerOpenId !== undefined ? { ownerOpenId: options.ownerOpenId } : {}),
      ...(ownerBotDmExt !== undefined ? { ownerBotDmChannelId: ownerBotDmExt } : {}),
      ...(topicGroupExt !== undefined ? { topicGroupChannelId: topicGroupExt } : {}),
      replySuffix,
      sentUserMessageIds,
      selfAckReactionIds,
      fromBotWs: true,
      resolveMessageMeta: (mid) => recentPolledMessages.get(mid),
    };
  }

  async function resolveMessageMetaAsync(
    messageId: string,
    signal?: AbortSignal,
  ): Promise<LarkTrackedMessageMeta | null> {
    const cached = recentPolledMessages.get(messageId);
    if (cached !== undefined) {
      return cached;
    }
    if (!isSafeLarkId(messageId, 'om')) {
      return null;
    }
    // Try fast Bot OpenAPI GET /im/v1/messages/:id first (unless in user_poll_shadow)
    if (inboundMode !== 'user_poll_shadow') {
      try {
        const lookupAc = new AbortController();
        const timer = setTimeout(() => lookupAc.abort(), Math.min(1_500, requestTimeoutMs));
        const onParent = (): void => lookupAc.abort();
        signal?.addEventListener('abort', onParent, { once: true });
        try {
          const token = await getTenantAccessToken(lookupAc.signal);
          const res = await fetchJson(
            `${apiBase}/open-apis/im/v1/messages/${encodeURIComponent(messageId)}`,
            {
              method: 'GET',
              headers: { Authorization: `Bearer ${token}` },
            },
            'im.messages.get',
            lookupAc.signal,
          );
          if ((getNum(res.data, 'code') ?? -1) === 0) {
            const dataObj = getObj(Reflect.get(res.data, 'data'));
            const items = getArr(dataObj, 'items');
            const firstObj = items !== undefined && items.length > 0 ? getObj(items[0]) : dataObj;
            const chatId = getStr(firstObj, 'chat_id');
            if (chatId !== undefined && isSafeLarkId(chatId, 'oc')) {
              const chatType = getStr(firstObj, 'chat_type') ?? knownChatTypes.get(chatId);
              const channelKind = classifyLarkChannelKind(chatType, chatId, topicGroupExt);
              const dmPeer: 'self_bot' | 'other' | undefined =
                channelKind === 'dm' ? 'self_bot' : undefined;
              const meta: LarkTrackedMessageMeta = {
                chatId,
                channelKind,
                ...(dmPeer !== undefined ? { dmPeer } : {}),
              };
              setBoundedMap(recentPolledMessages, messageId, meta, MAX_TRACKED_POLL_MESSAGES);
              return meta;
            }
          }
        } finally {
          clearTimeout(timer);
          signal?.removeEventListener('abort', onParent);
        }
      } catch {
        // fall through to optional userTransport lookup
      }
    }

    if (options.userTransport !== undefined) {
      try {
        const msgs = await options.userTransport.mgetMessages([messageId], 'user');
        const found = msgs.find((m) => m.messageId === messageId && isSafeLarkId(m.chatId, 'oc'));
        if (found !== undefined) {
          const channelKind = classifyLarkChannelKind(found.chatType, found.chatId, topicGroupExt);
          const dmPeer: 'self_bot' | 'other' | undefined =
            channelKind === 'dm'
              ? ownerBotDmExt !== undefined && found.chatId === ownerBotDmExt
                ? 'self_bot'
                : 'other'
              : undefined;
          const meta: LarkTrackedMessageMeta = {
            chatId: found.chatId,
            channelKind,
            ...(dmPeer !== undefined ? { dmPeer } : {}),
          };
          setBoundedMap(recentPolledMessages, messageId, meta, MAX_TRACKED_POLL_MESSAGES);
          return meta;
        }
      } catch {
        // ignore lookup failure; drop reaction safely
      }
    }

    return null;
  }

  const transport =
    options.eventTransport ??
    createExperimentalLarkWsTransport({
      appId: options.appId,
      appSecret: options.appSecret,
      wsEndpointUrl,
      getSelfBotOpenId: () => selfBotOpenId,
      getNormalizeOptions: buildNormalizeOptions,
      resolveMessageMetaAsync,
      onMessageSpooled: (ev, imageKeys) => {
        const extChat = stripLarkPrefix(ev.channelId);
        if (extChat !== undefined) {
          knownChatTypes.set(extChat, ev.channelKind === 'dm' ? 'p2p' : ev.channelKind);
          if (!ev.isSelfBot && isSafeLarkId(ev.sourceId, 'om')) {
            setBoundedMap(
              recentPolledMessages,
              ev.sourceId,
              {
                chatId: extChat,
                channelKind: ev.channelKind,
                ...(ev.dmPeer !== undefined ? { dmPeer: ev.dmPeer } : {}),
                lastBody: ev.body,
              },
              MAX_TRACKED_POLL_MESSAGES,
            );
          }
        }
        if (!ev.isSelfBot && imageKeys.length > 0) {
          scheduleAsyncImageDownloads(ev.channelId, ev.sourceId, imageKeys);
        }
      },
      redactor,
    });

  async function fetchJson(
    url: string,
    init: RequestInit,
    label: string,
    signal?: AbortSignal,
  ): Promise<{ readonly httpStatus: number; readonly data: object; readonly retryAfterMs?: number }> {
    const reqAc = new AbortController();
    const timer = setTimeout(() => reqAc.abort(), requestTimeoutMs);
    const onParentAbort = (): void => reqAc.abort();
    if (signal !== undefined) {
      if (signal.aborted) {
        clearTimeout(timer);
        throw new ChannelDeliveryError('ambiguous', `Lark ${label} aborted`);
      }
      signal.addEventListener('abort', onParentAbort, { once: true });
    }

    try {
      const res = await fetch(url, { ...init, signal: reqAc.signal });
      if (res.status === 429) {
        const ra = Number(res.headers.get('retry-after') ?? '5');
        const retryAfterMs = Number.isFinite(ra) && ra > 0 ? Math.ceil(ra * 1000) : 5_000;
        throw new ChannelDeliveryError('rate_limited', `Lark ${label} rate limited (HTTP 429)`, retryAfterMs);
      }
      if (res.status === 401 || res.status === 403) {
        cachedToken = null;
        throw new ChannelDeliveryError('auth_paused', `Lark ${label} auth error (HTTP ${String(res.status)})`);
      }
      if (res.status >= 500) {
        throw new ChannelDeliveryError('ambiguous', `Lark ${label} server error (HTTP ${String(res.status)})`);
      }
      let parsed: unknown;
      try {
        parsed = await res.json();
      } catch (err) {
        throw new ChannelDeliveryError(
          'ambiguous',
          `Lark ${label} invalid JSON: ${redactor.redactError(err)}`,
        );
      }
      const obj = getObj(parsed);
      if (obj === null) {
        throw new ChannelDeliveryError('ambiguous', `Lark ${label} non-object response`);
      }
      return { httpStatus: res.status, data: obj };
    } catch (err) {
      if (err instanceof ChannelDeliveryError) {
        throw err;
      }
      if (isPreSendNetworkError(err)) {
        throw new ChannelDeliveryError(
          'retryable_pre_send',
          `Lark ${label} connection failed: ${redactor.redactError(err)}`,
        );
      }
      throw new ChannelDeliveryError(
        'ambiguous',
        `Lark ${label} transport error: ${redactor.redactError(err)}`,
      );
    } finally {
      clearTimeout(timer);
      if (signal !== undefined) {
        signal.removeEventListener('abort', onParentAbort);
      }
    }
  }

  async function getTenantAccessToken(signal?: AbortSignal): Promise<string> {
    const now = Date.now();
    if (cachedToken !== null && cachedToken.expiresAt > now + 60_000) {
      return cachedToken.token;
    }
    const res = await fetchJson(
      `${apiBase}/open-apis/auth/v3/tenant_access_token/internal`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ app_id: options.appId, app_secret: options.appSecret }),
      },
      'tenant_access_token',
      signal,
    );
    const code = getNum(res.data, 'code') ?? -1;
    const token = getStr(res.data, 'tenant_access_token');
    const expireSec = getNum(res.data, 'expire') ?? 7200;
    if (code !== 0 || token === undefined || token.length === 0) {
      throw new ChannelDeliveryError(
        'auth_paused',
        `Lark tenant_access_token failed (code=${String(code)}): ${getStr(res.data, 'msg') ?? ''}`,
      );
    }
    redactor.register(token);
    cachedToken = { token, expiresAt: now + expireSec * 1000 };
    return token;
  }

  function classifyLarkCode(label: string, code: number, msg: string): ChannelDeliveryError {
    if (LARK_AUTH_CODES.has(code)) {
      cachedToken = null;
      return new ChannelDeliveryError('auth_paused', `Lark ${label} auth error (${String(code)}): ${msg}`);
    }
    if (LARK_PERMANENT_CODES.has(code)) {
      return new ChannelDeliveryError('permanent', `Lark ${label} rejected (${String(code)}): ${msg}`);
    }
    return new ChannelDeliveryError('ambiguous', `Lark ${label} error (${String(code)}): ${msg}`);
  }

  async function refreshChatLists(force = false): Promise<void> {
    const userTransport = options.userTransport;
    if (userTransport === undefined) return;
    const now = Date.now();
    if (!force && botChatIdsLoaded && now - lastChatListRefreshAt < CHAT_LIST_CACHE_TTL_MS) {
      return;
    }
    try {
      const botIds = await userTransport.listBotChatIds();
      botChatIds.clear();
      for (const id of botIds) botChatIds.add(id);
      botChatIdsLoaded = true;
    } catch {
      // keep previous botChatIds on transient failure
    }
    if (ignoreMutedChats) {
      try {
        const muted = await userTransport.listMutedChatIds();
        mutedChatIds.clear();
        for (const id of muted) mutedChatIds.add(id);
      } catch {
        // keep previous mutedChatIds on transient failure
      }
    }
    lastChatListRefreshAt = Date.now();
  }

  function isSelfEchoUserMessage(msg: LarkUserMessage, parsedText: string): boolean {
    if (selfBotOpenId !== undefined && msg.senderId === selfBotOpenId) return true;
    if (msg.senderId === options.appId) return true;
    if (discoveredBotAppId !== undefined && msg.senderId === discoveredBotAppId) return true;
    if (sentUserMessageIds.has(msg.messageId)) return true;
    if (
      replySuffix.length > 0 &&
      (options.ownerOpenId === undefined || msg.senderId === options.ownerOpenId) &&
      (msg.msgType === 'interactive' || parsedText.trimEnd().endsWith(replySuffix)) &&
      (parsedText.includes(replySuffix) || msg.content.includes(replySuffix))
    ) {
      return true;
    }
    return false;
  }

  function parseInitialWatermarkMs(): number {
    const stored = options.getWatermark?.();
    if (stored !== null && stored !== undefined && stored.trim().length > 0) {
      const trimmed = stored.trim();
      if (/^\d+$/.test(trimmed)) {
        const n = Number(trimmed);
        if (Number.isSafeInteger(n) && n > 0) {
          return n < 10_000_000_000 ? n * 1000 : n;
        }
      }
      const parsed = Date.parse(trimmed);
      if (Number.isFinite(parsed) && parsed > 0) {
        return parsed;
      }
    }
    return Date.now();
  }

  function startUserPoller(sink: ChannelInboundSink, parentSignal: AbortSignal): void {
    const userTransport = options.userTransport;
    if (userTransport === undefined) return;
    const ac = new AbortController();
    pollerAbort = ac;
    const onParentAbort = (): void => ac.abort();
    if (parentSignal.aborted) {
      ac.abort();
    } else {
      parentSignal.addEventListener('abort', onParentAbort, { once: true });
    }

    pollerLoop = (async () => {
      try {
        const cliAppId = await userTransport.getBotAppId().catch(() => undefined);
        if (cliAppId !== undefined && cliAppId.length > 0) {
          discoveredBotAppId = cliAppId;
        }

        let watermarkMs = parseInitialWatermarkMs();
        let lastReactionPollAt = 0;

        while (!ac.signal.aborted) {
          await refreshChatLists(false);

          const startMs = Math.max(0, watermarkMs - overlapMs);
          const startIso = new Date(startMs).toISOString();

          try {
            const searchRes = await userTransport.searchMessagesSince(startIso);
            let maxSeenMs = watermarkMs;

            for (const msg of searchRes.messages) {
              if (ac.signal.aborted) break;
              if (!isSafeLarkId(msg.chatId, 'oc')) continue;
              if (ignoreMutedChats && mutedChatIds.has(msg.chatId)) continue;

              if (msg.deleted === true) {
                if (!redactedPolledMessageIds.has(msg.messageId)) {
                  await sink.onEvent({
                    type: 'message_redact',
                    platform: 'lark',
                    sourceId: msg.messageId,
                    channelId: `lark:${msg.chatId}`,
                    redactedAt: Math.max(Date.now(), msg.createTimeMs),
                    reason: 'recalled_at_source',
                  });
                  addBoundedSet(redactedPolledMessageIds, msg.messageId, MAX_TRACKED_POLL_MESSAGES);
                }
                if (msg.createTimeMs > maxSeenMs) maxSeenMs = msg.createTimeMs;
                continue;
              }

              const rawMentions: LarkRawMention[] = msg.mentions.map((m) => ({
                ...(m.key !== undefined ? { key: m.key } : {}),
                id: m.isAll ? 'all' : m.id,
                name: m.name,
              }));
              const parsedContent = parseLarkMessageContent(msg.msgType, msg.content, rawMentions);

              // I-008-4: Skip dual-key self-bot & self-agent user replies cleanly (real owner messages pass through!)
              if (isSelfEchoUserMessage(msg, parsedContent.text)) {
                if (msg.createTimeMs > maxSeenMs) maxSeenMs = msg.createTimeMs;
                continue;
              }

              const channelKind = classifyLarkChannelKind(msg.chatType, msg.chatId, topicGroupExt);
              knownChatTypes.set(msg.chatId, msg.chatType || (channelKind === 'dm' ? 'p2p' : channelKind));
              const dmPeer: 'self_bot' | 'other' | undefined =
                channelKind === 'dm'
                  ? ownerBotDmExt !== undefined && msg.chatId === ownerBotDmExt
                    ? 'self_bot'
                    : 'other'
                  : undefined;

              const prevMeta = recentPolledMessages.get(msg.messageId);
              if (msg.updated === true && prevMeta !== undefined) {
                if (prevMeta.lastBody === undefined || prevMeta.lastBody !== parsedContent.text) {
                  await sink.onEvent({
                    type: 'message_revise',
                    platform: 'lark',
                    sourceId: msg.messageId,
                    channelId: `lark:${msg.chatId}`,
                    channelKind,
                    senderRef: msg.senderId || 'unknown',
                    isSelfBot: false,
                    revisedAt: Math.max(msg.updateTimeMs ?? Date.now(), msg.createTimeMs),
                    body: parsedContent.text,
                  });
                  if (isSafeLarkId(msg.messageId, 'om')) {
                    setBoundedMap(
                      recentPolledMessages,
                      msg.messageId,
                      {
                        chatId: msg.chatId,
                        channelKind,
                        ...(dmPeer !== undefined ? { dmPeer } : {}),
                        lastBody: parsedContent.text,
                      },
                      MAX_TRACKED_POLL_MESSAGES,
                    );
                  }
                }
                if (msg.createTimeMs > maxSeenMs) {
                  maxSeenMs = msg.createTimeMs;
                }
                continue;
              }

              const mentionList = [...parsedContent.mentions];
              for (const m of msg.mentions) {
                const target = m.isAll ? 'all' : m.id;
                if (target.length > 0 && !mentionList.includes(target)) {
                  mentionList.push(target);
                }
              }

              const ev: ChannelInboundEvent = {
                type: 'message_upsert',
                platform: 'lark',
                sourceId: msg.messageId,
                channelId: `lark:${msg.chatId}`,
                channelKind,
                ...(dmPeer !== undefined ? { dmPeer } : {}),
                senderRef: msg.senderId || 'unknown',
                senderKind:
                  msg.senderType === 'app' || msg.senderType === 'bot' ? 'bot' : 'human',
                isSelfBot: false,
                sentAt: msg.createTimeMs,
                body: parsedContent.text,
                contentType: mapLarkMsgTypeToContentType(msg.msgType),
                ...(mentionList.length > 0 ? { mentions: mentionList } : {}),
                ...(msg.threadId !== undefined && msg.threadId.length > 0
                  ? { threadExternalId: msg.threadId }
                  : {}),
                ...(msg.rootId !== undefined && msg.rootId.length > 0
                  ? { rootExternalId: msg.rootId }
                  : {}),
                ...(msg.replyTo !== undefined && msg.replyTo.length > 0
                  ? { replyToExternalId: msg.replyTo }
                  : {}),
              };

              await sink.onEvent(ev);

              // Post-restart edit coverage: when `updated === true` on a message not yet in in-memory
              // `recentPolledMessages`, also emit `message_revise` so already-ingested signals get updated
              // (while brand-new signals cleanly no-op on identical bodyHash).
              if (msg.updated === true) {
                await sink.onEvent({
                  type: 'message_revise',
                  platform: 'lark',
                  sourceId: msg.messageId,
                  channelId: `lark:${msg.chatId}`,
                  channelKind,
                  senderRef: msg.senderId || 'unknown',
                  isSelfBot: false,
                  revisedAt: Math.max(msg.updateTimeMs ?? Date.now(), msg.createTimeMs),
                  body: parsedContent.text,
                });
              }

              if (isSafeLarkId(msg.messageId, 'om')) {
                setBoundedMap(
                  recentPolledMessages,
                  msg.messageId,
                  {
                    chatId: msg.chatId,
                    channelKind,
                    ...(dmPeer !== undefined ? { dmPeer } : {}),
                    lastBody: parsedContent.text,
                  },
                  MAX_TRACKED_POLL_MESSAGES,
                );
              }

              if (parsedContent.imageKeys.length > 0) {
                scheduleAsyncImageDownloads(ev.channelId, ev.sourceId, parsedContent.imageKeys);
              }

              if (msg.createTimeMs > maxSeenMs) {
                maxSeenMs = msg.createTimeMs;
              }
            }

            // U-009: Freeze watermark when search returned partial results!
            if (!searchRes.partial && maxSeenMs > watermarkMs) {
              watermarkMs = maxSeenMs;
              options.setWatermark?.(new Date(watermarkMs).toISOString());
            }
          } catch {
            // Transient poll failure -> freeze watermark and retry on next cycle
          }

          // Periodic reaction polling (REG-045: strictly filters selfAckReactionIds & self-bot!)
          const now = Date.now();
          if (
            !ac.signal.aborted &&
            recentPolledMessages.size > 0 &&
            now - lastReactionPollAt >= reactionPollIntervalMs
          ) {
            lastReactionPollAt = now;
            const recentIds = [...recentPolledMessages.keys()].slice(-100);
            try {
              const reactMap = await userTransport.batchQueryReactions(recentIds);
              for (const [mid, reactions] of reactMap.entries()) {
                if (ac.signal.aborted) break;
                const meta = recentPolledMessages.get(mid);
                if (meta === undefined) continue;
                for (const rec of reactions) {
                  // REG-045 structural fix: NEVER emit reactions we added ourselves!
                  if (rec.reactionId.length > 0 && selfAckReactionIds.has(rec.reactionId)) {
                    continue;
                  }
                  if (
                    (selfBotOpenId !== undefined && rec.operatorId === selfBotOpenId) ||
                    rec.operatorId === options.appId ||
                    (discoveredBotAppId !== undefined && rec.operatorId === discoveredBotAppId)
                  ) {
                    continue;
                  }
                  const dedupKey =
                    rec.reactionId.length > 0
                      ? `${mid}:${rec.reactionId}`
                      : `${mid}:${rec.operatorId}:${rec.emojiType}`;
                  if (seenPolledReactions.has(dedupKey)) continue;
                  addBoundedSet(seenPolledReactions, dedupKey, MAX_TRACKED_SEEN_REACTIONS);

                  await sink.onEvent({
                    type: 'reaction_added',
                    platform: 'lark',
                    sourceId:
                      rec.reactionId.length > 0
                        ? `react:${mid}:${rec.reactionId}`
                        : `react:${mid}:${rec.operatorId}:${rec.emojiType}`,
                    channelId: `lark:${meta.chatId}`,
                    channelKind: meta.channelKind,
                    ...(meta.dmPeer !== undefined ? { dmPeer: meta.dmPeer } : {}),
                    senderRef: rec.operatorId || 'unknown',
                    reaction: rec.emojiType,
                    targetMessageId: mid,
                    reactedAt: Date.now(),
                  });
                }
              }
            } catch {
              // Ignore transient reaction poll errors
            }
          }

          if (!ac.signal.aborted) {
            await sleepAbortable(pollIntervalMs, ac.signal);
          }
        }
      } finally {
        parentSignal.removeEventListener('abort', onParentAbort);
      }
    })();
  }

  async function shouldRouteReplyViaUser(message: OutboundMessage): Promise<boolean> {
    // Hard safety rule (U-051 / I-008-2): owner DM, Topic Group Hub, ask, approval_card, report, notice ALWAYS use Bot TAT!
    if (message.kind !== 'reply') {
      return false;
    }
    if (ownerBotDmExt !== undefined && message.externalChannelId === ownerBotDmExt) {
      return false;
    }
    if (topicGroupExt !== undefined && message.externalChannelId === topicGroupExt) {
      return false;
    }

    const mode = message.identityMode ?? 'auto';
    if (mode === 'bot') {
      return false;
    }
    if (mode === 'user') {
      if (options.userTransport === undefined) {
        throw new ChannelDeliveryError(
          'permanent',
          'identityMode=user requested but Lark userTransport is not configured',
        );
      }
      return true;
    }

    // mode === 'auto'
    if (options.userTransport === undefined) {
      return false;
    }
    if (!botChatIdsLoaded) {
      await refreshChatLists(true);
    }
    const isPersonalDm =
      knownChatTypes.get(message.externalChannelId) === 'p2p' &&
      message.externalChannelId !== ownerBotDmExt;
    const botAbsent = botChatIdsLoaded && !botChatIds.has(message.externalChannelId);
    return isPersonalDm || botAbsent;
  }

  async function fetchPaginatedChatHumanMembers(
    externalChatId: string,
    token: string,
    signal?: AbortSignal,
  ): Promise<{
    readonly ok: true;
    readonly humanMemberIds: ReadonlySet<string>;
    readonly hasUnauthorizedBot: boolean;
  } | { readonly ok: false }> {
    const humanMemberIds = new Set<string>();
    let hasUnauthorizedBot = false;
    let pageToken: string | undefined;

    for (let page = 0; page < 20; page += 1) {
      const qs = new URLSearchParams({
        member_id_type: 'open_id',
        page_size: '100',
      });
      if (pageToken !== undefined && pageToken.length > 0) {
        qs.set('page_token', pageToken);
      }
      let res: { readonly httpStatus: number; readonly data: object };
      try {
        res = await fetchJson(
          `${apiBase}/open-apis/im/v1/chats/${encodeURIComponent(externalChatId)}/members?${qs.toString()}`,
          {
            method: 'GET',
            headers: { Authorization: `Bearer ${token}` },
          },
          'im.chats.members.get',
          signal,
        );
      } catch {
        return { ok: false };
      }

      const code = getNum(res.data, 'code') ?? -1;
      if (code !== 0) {
        return { ok: false };
      }
      const dataObj = getObj(Reflect.get(res.data, 'data'));
      if (dataObj === null) {
        return { ok: false };
      }
      const items = getArr(dataObj, 'items');
      if (items === undefined) {
        return { ok: false };
      }

      for (const rawItem of items) {
        const item = getObj(rawItem);
        if (item === null) continue;
        const memberId = getStr(item, 'member_id') ?? getStr(item, 'open_id');
        const memberType = (getStr(item, 'member_type') ?? '').toLowerCase();
        if (memberId === undefined || memberId.length === 0) continue;
        if (memberType === 'bot' || memberType === 'app' || memberId.startsWith('cli_')) {
          if (
            memberId !== options.appId &&
            memberId !== discoveredBotAppId &&
            memberId !== selfBotOpenId
          ) {
            hasUnauthorizedBot = true;
          }
          continue;
        }
        if (selfBotOpenId !== undefined && memberId === selfBotOpenId) {
          continue;
        }
        humanMemberIds.add(memberId);
      }

      const hasMore = getBool(dataObj, 'has_more') === true;
      const nextToken = getStr(dataObj, 'page_token');
      if (!hasMore) {
        return { ok: true, humanMemberIds, hasUnauthorizedBot };
      }
      if (nextToken === undefined || nextToken.length === 0) {
        // Fail-Closed: has_more=true without page_token cannot prove ownerOnly
        return { ok: false };
      }
      pageToken = nextToken;
    }

    // Fail-Closed: exceeded page cap while has_more remained true
    return { ok: false };
  }

  const plugin: LarkChannelPlugin = {
    platform: 'lark',
    capabilities: LARK_CAPABILITIES,

    isHubMirroringHalted(): boolean {
      return hubMirrorsHalted;
    },

    shouldRenewPinnedMessage: shouldRenewLarkPinnedIndex,

    async probe(signal?: AbortSignal): Promise<ChannelProbeResult> {
      try {
        const token = await getTenantAccessToken(signal);
        const res = await fetchJson(
          `${apiBase}/open-apis/bot/v3/info`,
          {
            method: 'GET',
            headers: { Authorization: `Bearer ${token}` },
          },
          'bot.info',
          signal,
        );
        const code = getNum(res.data, 'code') ?? -1;
        if (code !== 0) {
          return {
            ok: false,
            platform: 'lark',
            details: `Lark bot/v3/info failed (code=${String(code)}): ${getStr(res.data, 'msg') ?? ''}`,
          };
        }
        const botObj = getObj(Reflect.get(res.data, 'bot'));
        selfBotOpenId = getStr(botObj, 'open_id');
        return {
          ok: true,
          platform: 'lark',
          ...(selfBotOpenId !== undefined ? { selfBotId: selfBotOpenId } : {}),
          details: `Lark connected (botOpenId=${selfBotOpenId ?? 'unknown'})`,
        };
      } catch (err) {
        return {
          ok: false,
          platform: 'lark',
          details: redactor.redactError(err),
        };
      }
    },

    async resolveOwnerBotDm(signal?: AbortSignal): Promise<ChannelAudienceFact | null> {
      if (ownerBotDmExt === undefined) return null;
      return plugin.fetchAudience?.(`lark:${ownerBotDmExt}`, signal) ?? null;
    },

    async send(message: OutboundMessage, signal?: AbortSignal): Promise<ChannelSendResult> {
      assertNotUserPollShadow('send');
      if (hubMirrorsHalted && topicGroupExt !== undefined && message.externalChannelId === topicGroupExt) {
        throw new ChannelDeliveryError(
          'permanent',
          `hub_owner_only_revoked: Lark Topic Group 'lark:${topicGroupExt}' is no longer owner-only`,
        );
      }
      const uuid = formatLarkUuid(message.idempotencyKey);
      const isReply = message.replyToExternalId !== undefined && message.replyToExternalId.length > 0;

      // U-051: Route colleague replies via User transport when configured & applicable
      if (await shouldRouteReplyViaUser(message)) {
        const userTransport = options.userTransport;
        if (userTransport === undefined) {
          throw new ChannelDeliveryError('permanent', 'Lark userTransport is not configured');
        }
        const compactCardJson = JSON.stringify(
          buildLarkCompactReplyCard(message, replySuffix, cardOptions),
        );
        try {
          const sent =
            isReply && message.replyToExternalId !== undefined
              ? await userTransport.replyAsUser(message.replyToExternalId, {
                  cardJson: compactCardJson,
                  idempotencyKey: uuid,
                  ...(message.threadExternalId !== undefined ? { replyInThread: true } : {}),
                })
              : await userTransport.sendAsUser(message.externalChannelId, {
                  cardJson: compactCardJson,
                  idempotencyKey: uuid,
                });
          addBoundedSet(sentUserMessageIds, sent.messageId, MAX_TRACKED_SELF_IDS);
          return {
            externalChannelId: sent.chatId ?? message.externalChannelId,
            externalMessageId: sent.messageId,
            ...(sent.threadId !== undefined ? { externalThreadId: sent.threadId } : {}),
          };
        } catch (err) {
          if (err instanceof ChannelDeliveryError) throw err;
          throw new ChannelDeliveryError(
            'ambiguous',
            `Lark user send failed: ${redactor.redactError(err)}`,
          );
        }
      }

      const token = await getTenantAccessToken(signal);
      const endpoint =
        isReply && message.replyToExternalId !== undefined
          ? `${apiBase}/open-apis/im/v1/messages/${encodeURIComponent(message.replyToExternalId)}/reply`
          : `${apiBase}/open-apis/im/v1/messages?receive_id_type=chat_id`;

      const sendRaw = async (
        msgType: 'interactive' | 'text',
        contentStr: string,
        reqUuid: string,
      ): Promise<{ readonly code: number; readonly msg: string; readonly messageId?: string; readonly threadId?: string }> => {
        const body: Record<string, unknown> = isReply
          ? {
              msg_type: msgType,
              content: contentStr,
              uuid: reqUuid,
              ...(message.threadExternalId !== undefined ? { reply_in_thread: true } : {}),
            }
          : {
              receive_id: message.externalChannelId,
              msg_type: msgType,
              content: contentStr,
              uuid: reqUuid,
            };
        const res = await fetchJson(
          endpoint,
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${token}`,
              'Content-Type': 'application/json; charset=utf-8',
            },
            body: JSON.stringify(body),
          },
          'im.messages.send',
          signal,
        );
        const code = getNum(res.data, 'code') ?? -1;
        const msg = getStr(res.data, 'msg') ?? 'unknown';
        const dataObj = getObj(Reflect.get(res.data, 'data'));
        const messageId = getStr(dataObj, 'message_id');
        const threadId = getStr(dataObj, 'thread_id');
        return {
          code,
          msg,
          ...(messageId !== undefined ? { messageId } : {}),
          ...(threadId !== undefined ? { threadId } : {}),
        };
      };

      const plainContent = JSON.stringify({
        text: [message.title, message.summary, message.body, message.notice]
          .filter((s): s is string => s !== undefined && s.length > 0)
          .map((s) => sanitizeCardText(s))
          .join('\n\n')
          .slice(0, 4000),
      });

      const cardObj =
        message.kind === 'reply'
          ? buildLarkCompactReplyCard(message, replySuffix, cardOptions)
          : buildLarkCardV2(message, cardOptions);
      const cardContent = JSON.stringify(cardObj);

      const res = await sendRaw('interactive', cardContent, uuid);
      if (res.code === 0) {
        if (res.messageId === undefined) {
          throw new ChannelDeliveryError('ambiguous', 'Lark send succeeded without data.message_id');
        }
        if (message.kind === 'reply') {
          addBoundedSet(sentUserMessageIds, res.messageId, MAX_TRACKED_SELF_IDS);
        }
        return {
          externalChannelId: message.externalChannelId,
          externalMessageId: res.messageId,
          ...(res.threadId !== undefined ? { externalThreadId: res.threadId } : {}),
        };
      }

      // Spec 006 §3.7: Fall back to plain text ONLY on explicit card-rejection business codes (NEVER on timeout/5xx!)
      if (LARK_CARD_FALLBACK_CODES.has(res.code)) {
        const fallbackUuid = `${uuid.slice(0, LARK_UUID_MAX_CHARS - 4)}_txt`;
        const fbRes = await sendRaw('text', plainContent, fallbackUuid);
        if (fbRes.code === 0 && fbRes.messageId !== undefined) {
          if (message.kind === 'reply') {
            addBoundedSet(sentUserMessageIds, fbRes.messageId, MAX_TRACKED_SELF_IDS);
          }
          return {
            externalChannelId: message.externalChannelId,
            externalMessageId: fbRes.messageId,
            ...(fbRes.threadId !== undefined ? { externalThreadId: fbRes.threadId } : {}),
            degradedToPlainText: true,
          };
        }
        throw classifyLarkCode('im.messages.send_fallback', fbRes.code, fbRes.msg);
      }

      throw classifyLarkCode('im.messages.send', res.code, res.msg);
    },

    async updateMessage(
      ref: ChannelMessageRef,
      update: ChannelCardUpdate,
      signal?: AbortSignal,
    ): Promise<void> {
      assertNotUserPollShadow('updateMessage');
      if (hubMirrorsHalted && topicGroupExt !== undefined && ref.externalChannelId === topicGroupExt) {
        throw new ChannelDeliveryError(
          'permanent',
          `hub_owner_only_revoked: Lark Topic Group 'lark:${topicGroupExt}' is no longer owner-only`,
        );
      }
      const token = await getTenantAccessToken(signal);
      const cardContent = JSON.stringify(buildLarkCardV2Resolved(update, cardOptions));
      const res = await fetchJson(
        `${apiBase}/open-apis/im/v1/messages/${encodeURIComponent(ref.externalMessageId)}`,
        {
          method: 'PATCH',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json; charset=utf-8',
          },
          body: JSON.stringify({ content: cardContent }),
        },
        'im.messages.patch',
        signal,
      );
      const code = getNum(res.data, 'code') ?? -1;
      if (code === 0) {
        return;
      }

      const msg = getStr(res.data, 'msg') ?? 'unknown';

      // I-008-7: Pinned cards hitting 14-day PATCH expiry MUST renew + re-pin (handled by OutboxDispatcher),
      // while non-pinned cards fall back cleanly to posting a concise reply update!
      if (LARK_PATCH_FALLBACK_CODES.has(code) || isPatchExpiredMessage(msg)) {
        if (update.pinInChannel === true) {
          throw new ChannelDeliveryError(
            'permanent',
            `lark_pinned_card_patch_expired(code=${String(code)}): ${msg}`,
          );
        }
        const safeStatus = sanitizeCardText(update.statusLabel);
        const safeSummary =
          update.summary !== undefined
            ? sanitizeCardText(update.summary).split(/\r?\n/)[0]?.trim()
            : update.title !== undefined
              ? sanitizeCardText(update.title)
              : undefined;
        const timeText = formatBeijingTime(update.resolvedAt ?? Date.now());
        const fallbackLines = [
          [
            `[${safeStatus}]`,
            safeSummary,
            update.targetChannelId !== undefined ? `(${sanitizeCardText(update.targetChannelId)})` : undefined,
            timeText,
          ]
            .filter((s): s is string => s !== undefined && s.length > 0)
            .join(' '),
          sanitizeCardText(update.body),
        ]
          .filter((s) => s.length > 0)
          .join('\n')
          .slice(0, 4000);

        const fbUuid = formatLarkUuid(
          `patch_fb:${ref.externalMessageId}:${safeStatus}:${String(update.resolvedAt ?? 0)}`,
        );
        const replyRes = await fetchJson(
          `${apiBase}/open-apis/im/v1/messages/${encodeURIComponent(ref.externalMessageId)}/reply`,
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${token}`,
              'Content-Type': 'application/json; charset=utf-8',
            },
            body: JSON.stringify({
              msg_type: 'text',
              content: JSON.stringify({ text: fallbackLines }),
              uuid: fbUuid,
              ...(ref.externalThreadId !== undefined ? { reply_in_thread: true } : {}),
            }),
          },
          'im.messages.patch_fallback_reply',
          signal,
        );
        const replyCode = getNum(replyRes.data, 'code') ?? -1;
        if (replyCode === 0) {
          return;
        }
        // If target message itself was deleted, fall back to concise channel message
        if (ref.externalChannelId.length > 0 && (replyCode === 230011 || replyCode === 231003)) {
          const chRes = await fetchJson(
            `${apiBase}/open-apis/im/v1/messages?receive_id_type=chat_id`,
            {
              method: 'POST',
              headers: {
                Authorization: `Bearer ${token}`,
                'Content-Type': 'application/json; charset=utf-8',
              },
              body: JSON.stringify({
                receive_id: ref.externalChannelId,
                msg_type: 'text',
                content: JSON.stringify({ text: fallbackLines }),
                uuid: formatLarkUuid(`patch_ch:${ref.externalMessageId}:${safeStatus}`),
              }),
            },
            'im.messages.patch_fallback_chat',
            signal,
          );
          if ((getNum(chRes.data, 'code') ?? -1) === 0) {
            return;
          }
        }
      }

      throw classifyLarkCode('im.messages.patch', code, msg);
    },

    async pinMessage(ref: ChannelMessageRef, signal?: AbortSignal): Promise<void> {
      assertNotUserPollShadow('pinMessage');
      const token = await getTenantAccessToken(signal);
      const res = await fetchJson(
        `${apiBase}/open-apis/im/v1/pins`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json; charset=utf-8',
          },
          body: JSON.stringify({ message_id: ref.externalMessageId }),
        },
        'im.pins.create',
        signal,
      );
      const code = getNum(res.data, 'code') ?? -1;
      if (code === 0) return;
      const msg = getStr(res.data, 'msg') ?? 'unknown';
      if (LARK_PIN_ALREADY_CODES.has(code) || msg.toLowerCase().includes('already')) {
        return;
      }
      throw classifyLarkCode('im.pins.create', code, msg);
    },

    async addReaction(
      ref: ChannelMessageRef,
      emoji: string,
      signal?: AbortSignal,
      reactionOptions?: ChannelReactionOptions,
    ): Promise<string> {
      assertNotUserPollShadow('addReaction');
      // Ensure message is tracked for subsequent reaction polling if applicable
      if (isSafeLarkId(ref.externalMessageId, 'om') && isSafeLarkId(ref.externalChannelId, 'oc')) {
        if (!recentPolledMessages.has(ref.externalMessageId)) {
          const chKind = classifyLarkChannelKind(
            knownChatTypes.get(ref.externalChannelId),
            ref.externalChannelId,
            topicGroupExt,
          );
          setBoundedMap(
            recentPolledMessages,
            ref.externalMessageId,
            {
              chatId: ref.externalChannelId,
              channelKind: chKind,
            },
            MAX_TRACKED_POLL_MESSAGES,
          );
        }
      }

      if (reactionOptions?.identityMode === 'user') {
        if (
          (ownerBotDmExt !== undefined && ref.externalChannelId === ownerBotDmExt) ||
          (topicGroupExt !== undefined && ref.externalChannelId === topicGroupExt)
        ) {
          throw new ChannelDeliveryError(
            'permanent',
            "lark_user_identity_forbidden_channel: reaction identityMode='user' is forbidden on owner DM or Topic Group Hub",
          );
        }
        if (options.userTransport === undefined) {
          throw new ChannelDeliveryError(
            'permanent',
            'identityMode=user requested for addReaction but Lark userTransport is not configured',
          );
        }
        try {
          const rid = await options.userTransport.addReactionAsUser(ref.externalMessageId, emoji);
          if (rid.length > 0) {
            recordSelfAckReactionId(rid);
          }
          return rid;
        } catch (err) {
          const errText = redactor.redactError(err);
          if (isReactionNoopErrorText(errText)) {
            return '';
          }
          throw new ChannelDeliveryError('ambiguous', `Lark user addReaction failed: ${errText}`);
        }
      }

      const token = await getTenantAccessToken(signal);
      const res = await fetchJson(
        `${apiBase}/open-apis/im/v1/messages/${encodeURIComponent(ref.externalMessageId)}/reactions`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json; charset=utf-8',
          },
          body: JSON.stringify({ reaction_type: { emoji_type: emoji } }),
        },
        'im.messages.reactions.create',
        signal,
      );
      const code = getNum(res.data, 'code') ?? -1;
      const msg = getStr(res.data, 'msg') ?? 'unknown';
      if (code === 0) {
        const dataObj = getObj(Reflect.get(res.data, 'data'));
        const rid = getStr(dataObj, 'reaction_id') ?? '';
        if (rid.length > 0) {
          recordSelfAckReactionId(rid);
        }
        return rid;
      }
      if (LARK_REACTION_NOOP_CODES.has(code) || isReactionNoopErrorText(msg)) {
        return '';
      }
      throw classifyLarkCode('im.messages.reactions.create', code, msg);
    },

    async removeReaction(
      ref: ChannelMessageRef,
      _emoji: string,
      signal?: AbortSignal,
      reactionId?: string,
      reactionOptions?: ChannelReactionOptions,
    ): Promise<void> {
      assertNotUserPollShadow('removeReaction');
      if (
        reactionOptions?.identityMode === 'user' &&
        ((ownerBotDmExt !== undefined && ref.externalChannelId === ownerBotDmExt) ||
          (topicGroupExt !== undefined && ref.externalChannelId === topicGroupExt))
      ) {
        throw new ChannelDeliveryError(
          'permanent',
          "lark_user_identity_forbidden_channel: reaction identityMode='user' is forbidden on owner DM or Topic Group Hub",
        );
      }
      const effectiveReactionId = reactionId ?? reactionOptions?.reactionId;
      if (effectiveReactionId === undefined || effectiveReactionId.length === 0) {
        return;
      }

      if (reactionOptions?.identityMode === 'user') {
        if (options.userTransport === undefined) {
          throw new ChannelDeliveryError(
            'permanent',
            'identityMode=user requested for removeReaction but Lark userTransport is not configured',
          );
        }
        try {
          await options.userTransport.removeReactionAsUser(
            ref.externalMessageId,
            effectiveReactionId,
          );
          return;
        } catch (err) {
          const errText = redactor.redactError(err);
          if (isReactionNoopErrorText(errText)) {
            return;
          }
          throw new ChannelDeliveryError('ambiguous', `Lark user removeReaction failed: ${errText}`);
        }
      }

      const token = await getTenantAccessToken(signal);
      const res = await fetchJson(
        `${apiBase}/open-apis/im/v1/messages/${encodeURIComponent(ref.externalMessageId)}/reactions/${encodeURIComponent(effectiveReactionId)}`,
        {
          method: 'DELETE',
          headers: {
            Authorization: `Bearer ${token}`,
          },
        },
        'im.messages.reactions.delete',
        signal,
      );
      const code = getNum(res.data, 'code') ?? -1;
      const msg = getStr(res.data, 'msg') ?? 'unknown';
      if (code === 0 || LARK_REACTION_NOOP_CODES.has(code) || isReactionNoopErrorText(msg)) {
        return;
      }
      throw classifyLarkCode('im.messages.reactions.delete', code, msg);
    },

    async fetchAudience(
      channelId: string,
      signal?: AbortSignal,
    ): Promise<ChannelAudienceFact | null> {
      if (inboundMode === 'user_poll_shadow') {
        return null;
      }
      const parsed = parseCanonicalChannelId(channelId);
      if (parsed === null || parsed.platform !== 'lark') {
        return null;
      }

      const isConfiguredOwnerDm = ownerBotDmExt !== undefined && parsed.externalId === ownerBotDmExt;
      const isConfiguredTopicHub = topicGroupExt !== undefined && parsed.externalId === topicGroupExt;
      const now = Date.now();

      const failClosedHubFact = (reason: string): ChannelAudienceFact => {
        if (isConfiguredTopicHub) {
          hubMirrorsHalted = true;
          options.onHubOwnerOnlyRevoked?.(parsed.canonical, reason);
        }
        return {
          channelId: parsed.canonical,
          channelKind: 'topic_group',
          hasExternalOrg: true,
          memberCount: 999,
          ownerOnly: false,
          isOwnerBotDm: false,
          checkedWithTokenKind: 'bot',
          observedAt: now,
          ttlMs: audienceTtlMs,
        };
      };

      let token: string;
      let res: { readonly httpStatus: number; readonly data: object };
      try {
        token = await getTenantAccessToken(signal);
        res = await fetchJson(
          `${apiBase}/open-apis/im/v1/chats/${encodeURIComponent(parsed.externalId)}`,
          {
            method: 'GET',
            headers: { Authorization: `Bearer ${token}` },
          },
          'im.chats.get',
          signal,
        );
      } catch (err) {
        if (isConfiguredTopicHub) {
          return failClosedHubFact(
            `im.chats.get failed for Lark Topic Group: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
        throw err;
      }

      const code = getNum(res.data, 'code') ?? -1;
      if (code !== 0) {
        return isConfiguredTopicHub
          ? failClosedHubFact(`im.chats.get returned code=${String(code)}`)
          : null;
      }
      const dataObj = getObj(Reflect.get(res.data, 'data'));
      if (dataObj === null) {
        return isConfiguredTopicHub
          ? failClosedHubFact('im.chats.get returned missing data object')
          : null;
      }

      const chatMode = getStr(dataObj, 'chat_mode');
      const groupMsgType = getStr(dataObj, 'group_message_type');
      const externalOpt = getBool(dataObj, 'external');
      if (chatMode !== undefined) {
        knownChatTypes.set(parsed.externalId, chatMode);
      }

      // P0-1: NEVER blindly pin `isOwnerBotDm: true` for ambiguous Lark `oc_*` IDs!
      // Require `chatMode === 'p2p'`, `externalOpt !== true`, AND when `ownerOpenId` is configured,
      // verify via `/chats/:id/members` that the sole human member is `options.ownerOpenId` with no unauthorized bots.
      if (isConfiguredOwnerDm && chatMode !== 'p2p') {
        const nonDmKind: ChannelAudienceKind =
          chatMode === 'topic' || groupMsgType === 'thread' ? 'topic_group' : 'group';
        const nonDmCount = parseLarkUserCount(Reflect.get(dataObj, 'user_count')) ?? 999;
        return {
          channelId: parsed.canonical,
          channelKind: nonDmKind,
          hasExternalOrg: externalOpt ?? true,
          memberCount: nonDmCount,
          ownerOnly: false,
          isOwnerBotDm: false,
          checkedWithTokenKind: 'bot',
          observedAt: now,
          ttlMs: audienceTtlMs,
        };
      }

      if (chatMode === 'p2p') {
        if (isConfiguredOwnerDm) {
          const isExternal = externalOpt === true;
          let verifiedOwnerDm = !isExternal;
          if (
            verifiedOwnerDm &&
            options.ownerOpenId !== undefined &&
            options.ownerOpenId.length > 0
          ) {
            const membersRes = await fetchPaginatedChatHumanMembers(parsed.externalId, token, signal);
            verifiedOwnerDm =
              membersRes.ok &&
              !membersRes.hasUnauthorizedBot &&
              membersRes.humanMemberIds.size === 1 &&
              membersRes.humanMemberIds.has(options.ownerOpenId);
          }
          return {
            channelId: parsed.canonical,
            channelKind: 'dm',
            hasExternalOrg: isExternal || !verifiedOwnerDm,
            memberCount: 2,
            ownerOnly: verifiedOwnerDm,
            isOwnerBotDm: verifiedOwnerDm,
            checkedWithTokenKind: 'bot',
            observedAt: now,
            ttlMs: audienceTtlMs,
          };
        }
        const peerOpenId = getStr(dataObj, 'owner_id');
        const peerInternal = peerOpenId !== undefined && internalOpenIds.has(peerOpenId);
        return {
          channelId: parsed.canonical,
          channelKind: 'dm',
          hasExternalOrg: externalOpt === true || !peerInternal,
          memberCount: 2,
          ownerOnly: false,
          isOwnerBotDm: false,
          checkedWithTokenKind: 'bot',
          observedAt: now,
          ttlMs: audienceTtlMs,
        };
      }

      // Fail closed if Feishu omitted the boolean `external` flag on a group chat!
      if (externalOpt === undefined) {
        return isConfiguredTopicHub
          ? failClosedHubFact('im.chats.get omitted boolean external flag')
          : null;
      }

      const userCount = parseLarkUserCount(Reflect.get(dataObj, 'user_count'));
      if (userCount === null) {
        return isConfiguredTopicHub
          ? failClosedHubFact('im.chats.get returned non-authoritative user_count')
          : null;
      }

      const channelKind: ChannelAudienceKind =
        chatMode === 'topic' || groupMsgType === 'thread' || isConfiguredTopicHub
          ? 'topic_group'
          : 'group';

      // I-008-8 & P0-3: Topic Group / Hub Fail-Closed member & bot_count guard + hubMirrorsHalted!
      if (channelKind === 'topic_group' || isConfiguredTopicHub) {
        const botCount = parseLarkUserCount(Reflect.get(dataObj, 'bot_count'));
        if (options.ownerOpenId === undefined || options.ownerOpenId.length === 0) {
          if (isConfiguredTopicHub) {
            return failClosedHubFact('ownerOpenId is not configured for Topic Group ownerOnly guard');
          }
          return {
            channelId: parsed.canonical,
            channelKind,
            hasExternalOrg: externalOpt,
            memberCount: userCount,
            ownerOnly: false,
            isOwnerBotDm: false,
            checkedWithTokenKind: 'bot',
            observedAt: now,
            ttlMs: audienceTtlMs,
          };
        }

        const membersRes = await fetchPaginatedChatHumanMembers(parsed.externalId, token, signal);
        if (!membersRes.ok) {
          if (isConfiguredTopicHub) {
            hubMirrorsHalted = true;
            options.onHubOwnerOnlyRevoked?.(
              parsed.canonical,
              `Lark Topic Group '${parsed.canonical}' members lookup failed`,
            );
          }
          return {
            channelId: parsed.canonical,
            channelKind,
            hasExternalOrg: externalOpt,
            memberCount: userCount,
            ownerOnly: false,
            isOwnerBotDm: false,
            checkedWithTokenKind: 'bot',
            observedAt: now,
            ttlMs: audienceTtlMs,
          };
        }

        const botCountSafe = botCount !== null && botCount <= 1;
        const ownerOnly =
          !externalOpt &&
          botCountSafe &&
          !membersRes.hasUnauthorizedBot &&
          membersRes.humanMemberIds.size === 1 &&
          membersRes.humanMemberIds.has(options.ownerOpenId);

        if (isConfiguredTopicHub) {
          if (!ownerOnly) {
            hubMirrorsHalted = true;
            options.onHubOwnerOnlyRevoked?.(
              parsed.canonical,
              `Lark Topic Group '${parsed.canonical}' failed ownerOnly check (external=${String(externalOpt)}, botCount=${String(botCount)}, unauthorizedBot=${String(membersRes.hasUnauthorizedBot)}, humans=${String(membersRes.humanMemberIds.size)})`,
            );
          } else {
            hubMirrorsHalted = false;
          }
        }

        return {
          channelId: parsed.canonical,
          channelKind,
          hasExternalOrg: externalOpt,
          memberCount: membersRes.humanMemberIds.size,
          ownerOnly,
          isOwnerBotDm: false,
          checkedWithTokenKind: 'bot',
          observedAt: now,
          ttlMs: audienceTtlMs,
        };
      }

      return {
        channelId: parsed.canonical,
        channelKind,
        hasExternalOrg: externalOpt,
        memberCount: userCount,
        observedAt: now,
        ttlMs: audienceTtlMs,
      };
    },

    async startInbound(sink: ChannelInboundSink, signal: AbortSignal): Promise<void> {
      // CRITICAL I-008-5: `user_poll_shadow` NEVER starts pbbp2 WS (zero WS attempts, never steals events from live v1)!
      if (inboundMode === 'user_poll_shadow') {
        if (options.userTransport !== undefined) {
          startUserPoller(sink, signal);
        }
        return;
      }

      if (selfBotOpenId === undefined) {
        await plugin.probe(signal);
      }

      await transport.start(sink, signal);
      wsStarted = true;

      if (inboundMode === 'dual' && options.userTransport !== undefined) {
        startUserPoller(sink, signal);
      }
    },

    async stopInbound(): Promise<void> {
      if (pollerAbort !== null) {
        pollerAbort.abort();
        pollerAbort = null;
      }
      if (pollerLoop !== null) {
        await pollerLoop.catch(() => undefined);
        pollerLoop = null;
      }
      if (wsStarted) {
        wsStarted = false;
        await transport.stop();
      }
      if (activeMediaDownloads.size > 0) {
        await Promise.allSettled([...activeMediaDownloads]);
      }
    },
  };

  return plugin;
}
