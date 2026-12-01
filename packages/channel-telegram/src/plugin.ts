import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  writeSync,
} from 'node:fs';
import { dirname } from 'node:path';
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
  type ChannelSendResult,
  type OutboundMessage,
} from '@sheepdog/channel';
import { SecretRedactor } from '@sheepdog/channel/runtime';

export const TELEGRAM_MAX_CALLBACK_BYTES = 64;
export const TELEGRAM_MAX_MESSAGE_CHARS = 4096;

export const TELEGRAM_ALLOWED_UPDATES: readonly string[] = [
  'message',
  'edited_message',
  'business_message',
  'edited_business_message',
  'callback_query',
  'chat_member',
  'my_chat_member',
  'deleted_business_messages',
];

export const TELEGRAM_CAPABILITIES: ChannelCapabilities = {
  interactiveCards: true,
  inPlaceCardUpdate: true,
  threads: true,
  reactions: false,
  supportsEdit: true,
  // Supported for Telegram Business `deleted_business_messages`; regular Bot API chats do not emit deletion updates.
  supportsRedact: true,
  // Telegram sendMessage has NO native server-side deduplication key!
  idempotencyWindowMs: 0,
  maxMessageChars: TELEGRAM_MAX_MESSAGE_CHARS,
  maxCallbackBytes: TELEGRAM_MAX_CALLBACK_BYTES,
};

export interface TelegramChannelOptions {
  readonly botToken: string;
  readonly apiBaseUrl?: string;
  readonly offsetFilePath?: string;
  readonly redactor?: SecretRedactor;
  /** Bound internal Telegram user IDs so private DMs with known internal parties are not flagged external. */
  readonly internalUserIds?: readonly string[];
  readonly audienceTtlMs?: number;
  readonly pollTimeoutSec?: number;
  readonly requestTimeoutMs?: number;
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

function isPreSendNetworkError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const causeObj = getObj(Reflect.get(err, 'cause'));
  const code = getStr(causeObj, 'code') ?? getStr(err, 'code');
  return code === 'ECONNREFUSED' || code === 'ENOTFOUND' || code === 'EAI_AGAIN';
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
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

function readPersistedOffset(filePath: string | undefined): number {
  if (filePath === undefined || !existsSync(filePath)) {
    return 0;
  }
  try {
    const raw = readFileSync(filePath, 'utf8').trim();
    if (!/^\d+$/.test(raw)) return 0;
    const n = Number(raw);
    return Number.isSafeInteger(n) && n >= 0 ? n : 0;
  } catch {
    return 0;
  }
}

function writePersistedOffsetAtomic(filePath: string | undefined, offset: number): void {
  if (filePath === undefined) return;
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.tmp.${String(process.pid)}`;
  const fd = openSync(tmpPath, 'w', 0o600);
  try {
    writeSync(fd, `${String(offset)}\n`, null, 'utf8');
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmpPath, filePath);
  chmodSync(filePath, 0o600);
}

function formatTelegramMessageText(message: OutboundMessage): string {
  const parts: string[] = [];
  if (message.title !== undefined && message.title.length > 0) {
    parts.push(`[${sanitizeCardText(message.title)}]`);
  }
  if (message.summary !== undefined && message.summary.length > 0) {
    parts.push(sanitizeCardText(message.summary));
  }
  parts.push(sanitizeCardText(message.body));
  if (message.notice !== undefined && message.notice.length > 0) {
    parts.push(sanitizeCardText(message.notice));
  }
  const combined = parts.join('\n\n');
  if (combined.length <= TELEGRAM_MAX_MESSAGE_CHARS) {
    return combined;
  }
  const suffix = '\n... [truncated]';
  return `${combined.slice(0, TELEGRAM_MAX_MESSAGE_CHARS - suffix.length)}${suffix}`;
}

function mapTelegramChatKind(chatObj: object): ChannelAudienceKind {
  const chatType = getStr(chatObj, 'type');
  if (chatType === 'private') return 'dm';
  if (getBool(chatObj, 'is_forum') === true) return 'topic_group';
  return 'group';
}

const TELEGRAM_MEDIA_OBJECT_KEYS = [
  'document',
  'video',
  'audio',
  'voice',
  'animation',
  'sticker',
  'video_note',
] as const;

function hasTelegramMedia(msgObj: object): boolean {
  const photo: unknown = Reflect.get(msgObj, 'photo');
  if (Array.isArray(photo) && photo.length > 0) {
    return true;
  }
  for (const key of TELEGRAM_MEDIA_OBJECT_KEYS) {
    if (getObj(Reflect.get(msgObj, key)) !== null) {
      return true;
    }
  }
  return false;
}

/**
 * Normalizes one Telegram `Update` object into zero, one, or multiple canonical `ChannelInboundEvent`s.
 * - Handles `deleted_business_messages` (emitting one `message_redact` per deleted `message_id`).
 * - Never auto-follows `migrate_to_chat_id` (emits `audience_changed` on old chat instead).
 * - Requires valid `callback_query.from.id` for button callbacks.
 */
export function normalizeTelegramUpdates(
  updateObj: object,
  selfBotId: string | undefined,
  now: number = Date.now(),
): {
  readonly events: readonly ChannelInboundEvent[];
  readonly callbackQueryId?: string;
} {
  const deletedBiz = getObj(Reflect.get(updateObj, 'deleted_business_messages'));
  if (deletedBiz !== null) {
    const chatObj = getObj(Reflect.get(deletedBiz, 'chat'));
    const chatId = getNum(chatObj, 'id');
    const rawIds: unknown = Reflect.get(deletedBiz, 'message_ids');
    if (chatObj === null || chatId === undefined || !Number.isSafeInteger(chatId) || !Array.isArray(rawIds)) {
      return { events: [] };
    }
    const events: ChannelInboundEvent[] = [];
    for (const rawId of rawIds) {
      if (typeof rawId !== 'number' || !Number.isSafeInteger(rawId)) continue;
      events.push({
        type: 'message_redact',
        platform: 'telegram',
        sourceId: `${String(chatId)}:${String(rawId)}`,
        channelId: `telegram:${String(chatId)}`,
        redactedAt: now,
        reason: 'recalled_at_source',
      });
    }
    return { events };
  }

  const single = normalizeTelegramUpdateSingle(updateObj, selfBotId, now);
  return {
    events: single.event !== null ? [single.event] : [],
    ...(single.callbackQueryId !== undefined ? { callbackQueryId: single.callbackQueryId } : {}),
  };
}

/**
 * Backward-compatible single-event normalizer for one Telegram `Update` object.
 * Multi-event updates (such as `deleted_business_messages`) return their first event; prefer
 * `normalizeTelegramUpdates` when consuming updates in full.
 */
export function normalizeTelegramUpdate(
  updateObj: object,
  selfBotId: string | undefined,
  now: number = Date.now(),
): {
  readonly event: ChannelInboundEvent | null;
  readonly callbackQueryId?: string;
} {
  const res = normalizeTelegramUpdates(updateObj, selfBotId, now);
  return {
    event: res.events[0] ?? null,
    ...(res.callbackQueryId !== undefined ? { callbackQueryId: res.callbackQueryId } : {}),
  };
}

function normalizeTelegramUpdateSingle(
  updateObj: object,
  selfBotId: string | undefined,
  now: number = Date.now(),
): {
  readonly event: ChannelInboundEvent | null;
  readonly callbackQueryId?: string;
} {
  const callbackQuery = getObj(Reflect.get(updateObj, 'callback_query'));
  if (callbackQuery !== null) {
    const cbId = getStr(callbackQuery, 'id');
    const fromObj = getObj(Reflect.get(callbackQuery, 'from'));
    const fromId = getNum(fromObj, 'id');
    const data = getStr(callbackQuery, 'data');
    const msgObj = getObj(Reflect.get(callbackQuery, 'message'));
    const chatObj = getObj(msgObj !== null ? Reflect.get(msgObj, 'chat') : null);
    const chatId = getNum(chatObj, 'id');
    const messageId = getNum(msgObj, 'message_id');

    if (
      cbId === undefined ||
      fromId === undefined ||
      !Number.isSafeInteger(fromId) ||
      data === undefined ||
      data.length === 0 ||
      chatId === undefined ||
      !Number.isSafeInteger(chatId) ||
      messageId === undefined ||
      !Number.isSafeInteger(messageId)
    ) {
      return { event: null, ...(cbId !== undefined ? { callbackQueryId: cbId } : {}) };
    }

    return {
      callbackQueryId: cbId,
      event: {
        type: 'action_callback',
        platform: 'telegram',
        callbackId: cbId,
        tokenId: data,
        senderSource: 'telegram',
        senderRef: String(fromId),
        externalChannelId: String(chatId),
        externalMessageId: String(messageId),
        clickedAt: now,
      },
    };
  }

  const memberChange =
    getObj(Reflect.get(updateObj, 'chat_member')) ??
    getObj(Reflect.get(updateObj, 'my_chat_member'));
  if (memberChange !== null) {
    const chatObj = getObj(Reflect.get(memberChange, 'chat'));
    const chatId = getNum(chatObj, 'id');
    if (chatId === undefined || !Number.isSafeInteger(chatId)) {
      return { event: null };
    }
    const dateSec = getNum(memberChange, 'date');
    return {
      event: {
        type: 'audience_changed',
        platform: 'telegram',
        channelId: `telegram:${String(chatId)}`,
        observedAt: dateSec !== undefined ? dateSec * 1000 : now,
      },
    };
  }

  const editedMsg =
    getObj(Reflect.get(updateObj, 'edited_message')) ??
    getObj(Reflect.get(updateObj, 'edited_business_message'));
  if (editedMsg !== null) {
    const chatObj = getObj(Reflect.get(editedMsg, 'chat'));
    const chatId = getNum(chatObj, 'id');
    const messageId = getNum(editedMsg, 'message_id');
    const rawText = getStr(editedMsg, 'text') ?? getStr(editedMsg, 'caption');
    const hasMedia = hasTelegramMedia(editedMsg);
    const body =
      rawText !== undefined && rawText.trim().length > 0
        ? rawText
        : hasMedia
          ? '[attachment]'
          : rawText;
    if (
      chatObj === null ||
      chatId === undefined ||
      !Number.isSafeInteger(chatId) ||
      messageId === undefined ||
      body === undefined
    ) {
      return { event: null };
    }
    const fromObj = getObj(Reflect.get(editedMsg, 'from'));
    const fromId = getNum(fromObj, 'id');
    const senderRef = fromId !== undefined ? String(fromId) : 'unknown';
    const editDateSec = getNum(editedMsg, 'edit_date') ?? getNum(editedMsg, 'date');
    return {
      event: {
        type: 'message_revise',
        platform: 'telegram',
        sourceId: `${String(chatId)}:${String(messageId)}`,
        channelId: `telegram:${String(chatId)}`,
        channelKind: mapTelegramChatKind(chatObj),
        senderRef,
        isSelfBot: selfBotId !== undefined && senderRef === selfBotId,
        revisedAt: editDateSec !== undefined ? editDateSec * 1000 : now,
        body,
      },
    };
  }

  const msg =
    getObj(Reflect.get(updateObj, 'message')) ??
    getObj(Reflect.get(updateObj, 'business_message'));
  if (msg !== null) {
    const chatObj = getObj(Reflect.get(msg, 'chat'));
    const chatId = getNum(chatObj, 'id');
    if (chatObj === null || chatId === undefined || !Number.isSafeInteger(chatId)) {
      return { event: null };
    }

    // Spec 006 §3.7: NEVER auto-follow migrate_to_chat_id! Invalidate old chat audience instead.
    if (getNum(msg, 'migrate_to_chat_id') !== undefined) {
      return {
        event: {
          type: 'audience_changed',
          platform: 'telegram',
          channelId: `telegram:${String(chatId)}`,
          observedAt: now,
        },
      };
    }

    const messageId = getNum(msg, 'message_id');
    const rawText = getStr(msg, 'text') ?? getStr(msg, 'caption');
    const hasMedia = hasTelegramMedia(msg);
    const body =
      rawText !== undefined && rawText.trim().length > 0
        ? rawText
        : hasMedia
          ? '[attachment]'
          : rawText;
    if (messageId === undefined || body === undefined) {
      return { event: null };
    }

    const fromObj = getObj(Reflect.get(msg, 'from'));
    const fromId = getNum(fromObj, 'id');
    const isBot = getBool(fromObj, 'is_bot') === true;
    const senderRef = fromId !== undefined ? String(fromId) : 'unknown';
    const dateSec = getNum(msg, 'date');
    const threadId = getNum(msg, 'message_thread_id');
    const replyToObj = getObj(Reflect.get(msg, 'reply_to_message'));
    const replyToId = getNum(replyToObj, 'message_id');

    return {
      event: {
        type: 'message_upsert',
        platform: 'telegram',
        sourceId: `${String(chatId)}:${String(messageId)}`,
        channelId: `telegram:${String(chatId)}`,
        channelKind: mapTelegramChatKind(chatObj),
        senderRef,
        senderKind: isBot ? 'bot' : fromId !== undefined ? 'human' : 'unknown',
        isSelfBot: selfBotId !== undefined && senderRef === selfBotId,
        sentAt: dateSec !== undefined ? dateSec * 1000 : now,
        body,
        ...(hasMedia && (rawText === undefined || rawText.trim().length === 0)
          ? { contentType: 'media' }
          : {}),
        ...(threadId !== undefined ? { threadExternalId: String(threadId) } : {}),
        ...(replyToId !== undefined ? { replyToExternalId: String(replyToId) } : {}),
      },
    };
  }

  return { event: null };
}

/**
 * Telegram Bot API ChannelPlugin:
 * - Zero third-party dependencies (uses Node native `fetch`)
 * - `SecretRedactor` scrubs `bot<TOKEN>` URLs from ALL errors/logs
 * - Checks `getWebhookInfo` at start and halts immediately on active webhook or HTTP `409 Conflict`
 * - Enforces Spool-Before-Offset (persists `offset = update_id + 1` ONLY after `sink.onEvent` commits)
 * - Enforces `callback_data` <= 64 UTF-8 bytes hard cap
 * - Treats `editMessageText` `"message is not modified"` as success
 */
export function createTelegramChannelPlugin(options: TelegramChannelOptions): ChannelPlugin {
  const apiBase = (options.apiBaseUrl ?? 'https://api.telegram.org').replace(/\/+$/, '');
  const redactor = options.redactor ?? new SecretRedactor();
  redactor.register(options.botToken);
  redactor.register(`bot${options.botToken}`);

  const internalUsers = new Set(options.internalUserIds ?? []);
  const audienceTtlMs = options.audienceTtlMs ?? 300_000;
  const pollTimeoutSec = options.pollTimeoutSec ?? 25;
  const requestTimeoutMs = options.requestTimeoutMs ?? 12_000;

  let selfBotId: string | undefined;
  let inboundAbort: AbortController | null = null;
  let inboundLoop: Promise<void> | null = null;
  let currentOffset = readPersistedOffset(options.offsetFilePath);

  async function callTelegramApi(
    method: string,
    body: Record<string, unknown>,
    opts?: {
      readonly signal?: AbortSignal;
      readonly timeoutMs?: number;
      readonly allowConflictReturn?: boolean;
    },
  ): Promise<{
    readonly httpStatus: number;
    readonly ok: boolean;
    readonly result: unknown;
    readonly description?: string;
    readonly retryAfterMs?: number;
  }> {
    const reqAc = new AbortController();
    const timeout = opts?.timeoutMs ?? requestTimeoutMs;
    const timer = setTimeout(() => reqAc.abort(), timeout);
    const parentSignal = opts?.signal;
    const onParentAbort = (): void => reqAc.abort();
    if (parentSignal !== undefined) {
      if (parentSignal.aborted) {
        clearTimeout(timer);
        throw new ChannelDeliveryError('ambiguous', `Telegram ${method} aborted`);
      }
      parentSignal.addEventListener('abort', onParentAbort, { once: true });
    }

    const url = `${apiBase}/bot${options.botToken}/${method}`;
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: reqAc.signal,
      });

      let parsed: unknown = null;
      try {
        parsed = await res.json();
      } catch {
        parsed = null;
      }
      const obj = getObj(parsed);
      const description = getStr(obj, 'description');
      const paramsObj = getObj(obj !== null ? Reflect.get(obj, 'parameters') : null);
      const retryAfterSec = getNum(paramsObj, 'retry_after');
      const retryAfterMs = retryAfterSec !== undefined ? Math.ceil(retryAfterSec * 1000) : undefined;

      if (res.status === 409 && opts?.allowConflictReturn === true) {
        return {
          httpStatus: 409,
          ok: false,
          result: null,
          ...(description !== undefined ? { description: redactor.redact(description) } : {}),
        };
      }
      if (res.status === 429) {
        throw new ChannelDeliveryError(
          'rate_limited',
          redactor.redact(`Telegram ${method} rate limited: ${description ?? 'HTTP 429'}`),
          retryAfterMs ?? 5_000,
        );
      }
      if (res.status === 401) {
        throw new ChannelDeliveryError(
          'auth_paused',
          redactor.redact(`Telegram ${method} unauthorized: ${description ?? 'HTTP 401'}`),
        );
      }
      if (res.status >= 500) {
        throw new ChannelDeliveryError(
          'ambiguous',
          redactor.redact(`Telegram ${method} server error (HTTP ${String(res.status)})`),
        );
      }
      if (obj === null) {
        throw new ChannelDeliveryError(
          'ambiguous',
          redactor.redact(`Telegram ${method} non-JSON response (HTTP ${String(res.status)})`),
        );
      }
      const okFlag = getBool(obj, 'ok') === true;
      return {
        httpStatus: res.status,
        ok: okFlag,
        result: Reflect.get(obj, 'result'),
        ...(description !== undefined ? { description: redactor.redact(description) } : {}),
        ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      };
    } catch (err) {
      if (err instanceof ChannelDeliveryError) {
        throw err;
      }
      if (isPreSendNetworkError(err)) {
        throw new ChannelDeliveryError(
          'retryable_pre_send',
          redactor.redact(`Telegram ${method} connection failure: ${redactor.redactError(err)}`),
        );
      }
      throw new ChannelDeliveryError(
        'ambiguous',
        redactor.redact(`Telegram ${method} transport error: ${redactor.redactError(err)}`),
      );
    } finally {
      clearTimeout(timer);
      if (parentSignal !== undefined) {
        parentSignal.removeEventListener('abort', onParentAbort);
      }
    }
  }

  return {
    platform: 'telegram',
    capabilities: TELEGRAM_CAPABILITIES,

    async probe(signal?: AbortSignal): Promise<ChannelProbeResult> {
      try {
        const me = await callTelegramApi('getMe', {}, signal !== undefined ? { signal } : {});
        if (!me.ok) {
          return {
            ok: false,
            platform: 'telegram',
            details: redactor.redact(`Telegram getMe failed: ${me.description ?? 'unknown'}`),
          };
        }
        const meObj = getObj(me.result);
        const botNumId = getNum(meObj, 'id');
        selfBotId = botNumId !== undefined ? String(botNumId) : undefined;

        const wh = await callTelegramApi('getWebhookInfo', {}, signal !== undefined ? { signal } : {});
        const whObj = getObj(wh.result);
        const whUrl = getStr(whObj, 'url') ?? '';
        if (whUrl.length > 0) {
          return {
            ok: false,
            platform: 'telegram',
            ...(selfBotId !== undefined ? { selfBotId } : {}),
            competingConsumerDetected: true,
            details: 'Active Telegram webhook URL configured; refusing competing getUpdates polling',
          };
        }
        return {
          ok: true,
          platform: 'telegram',
          ...(selfBotId !== undefined ? { selfBotId } : {}),
          details: `Telegram connected (botId=${selfBotId ?? 'unknown'}, webhook=none)`,
        };
      } catch (err) {
        return {
          ok: false,
          platform: 'telegram',
          details: redactor.redactError(err),
        };
      }
    },

    async send(message: OutboundMessage, signal?: AbortSignal): Promise<ChannelSendResult> {
      const text = formatTelegramMessageText(message);
      let replyMarkup: Record<string, unknown> | undefined;

      if (message.actionButtons !== undefined && message.actionButtons.length > 0) {
        const row: Array<{ readonly text: string; readonly callback_data: string }> = [];
        for (const btn of message.actionButtons) {
          const byteLen = Buffer.byteLength(btn.tokenId, 'utf8');
          if (byteLen > TELEGRAM_MAX_CALLBACK_BYTES) {
            throw new ChannelDeliveryError(
              'permanent',
              `Telegram callback_data exceeds ${String(TELEGRAM_MAX_CALLBACK_BYTES)}-byte limit (${String(byteLen)} bytes)`,
            );
          }
          row.push({
            text: sanitizeCardText(btn.label),
            callback_data: btn.tokenId,
          });
        }
        replyMarkup = { inline_keyboard: [row] };
      }

      const payload: Record<string, unknown> = {
        chat_id: message.externalChannelId,
        text,
        disable_web_page_preview: true,
        ...(replyMarkup !== undefined ? { reply_markup: replyMarkup } : {}),
        ...(message.threadExternalId !== undefined && /^\d+$/.test(message.threadExternalId)
          ? { message_thread_id: Number(message.threadExternalId) }
          : {}),
        ...(message.replyToExternalId !== undefined && /^\d+$/.test(message.replyToExternalId)
          ? { reply_to_message_id: Number(message.replyToExternalId) }
          : {}),
      };

      const res = await callTelegramApi(
        'sendMessage',
        payload,
        signal !== undefined ? { signal } : {},
      );
      if (!res.ok) {
        if (res.httpStatus === 400 || res.httpStatus === 403) {
          throw new ChannelDeliveryError(
            'permanent',
            redactor.redact(`Telegram sendMessage rejected: ${res.description ?? 'HTTP ' + String(res.httpStatus)}`),
          );
        }
        throw new ChannelDeliveryError(
          'ambiguous',
          redactor.redact(`Telegram sendMessage failed: ${res.description ?? 'unknown'}`),
        );
      }

      const msgObj = getObj(res.result);
      const msgId = getNum(msgObj, 'message_id');
      const chatObj = getObj(msgObj !== null ? Reflect.get(msgObj, 'chat') : null);
      const chatId = getNum(chatObj, 'id');
      if (msgId === undefined) {
        throw new ChannelDeliveryError('ambiguous', 'Telegram sendMessage succeeded without message_id');
      }

      return {
        externalChannelId: chatId !== undefined ? String(chatId) : message.externalChannelId,
        externalMessageId: String(msgId),
        ...(message.threadExternalId !== undefined
          ? { externalThreadId: message.threadExternalId }
          : {}),
      };
    },

    async updateMessage(
      ref: ChannelMessageRef,
      update: ChannelCardUpdate,
      signal?: AbortSignal,
    ): Promise<void> {
      const text = `[${sanitizeCardText(update.statusLabel)}]\n\n${sanitizeCardText(update.body)}`.slice(
        0,
        TELEGRAM_MAX_MESSAGE_CHARS,
      );
      const res = await callTelegramApi(
        'editMessageText',
        {
          chat_id: ref.externalChannelId,
          message_id: Number(ref.externalMessageId),
          text,
          reply_markup: { inline_keyboard: [] },
        },
        signal !== undefined ? { signal } : {},
      );
      if (!res.ok) {
        const desc = (res.description ?? '').toLowerCase();
        // Spec 006 §3.7: Telegram returns 400 "Bad Request: message is not modified" on idempotent re-edits.
        if (desc.includes('message is not modified')) {
          return;
        }
        if (res.httpStatus === 400 || res.httpStatus === 403) {
          throw new ChannelDeliveryError(
            'permanent',
            redactor.redact(`Telegram editMessageText rejected: ${res.description ?? 'unknown'}`),
          );
        }
        throw new ChannelDeliveryError(
          'ambiguous',
          redactor.redact(`Telegram editMessageText failed: ${res.description ?? 'unknown'}`),
        );
      }
    },

    async fetchAudience(
      channelId: string,
      signal?: AbortSignal,
    ): Promise<ChannelAudienceFact | null> {
      const parsed = parseCanonicalChannelId(channelId);
      if (parsed === null || parsed.platform !== 'telegram') {
        return null;
      }

      const chatRes = await callTelegramApi(
        'getChat',
        { chat_id: parsed.externalId },
        signal !== undefined ? { signal } : {},
      );
      if (!chatRes.ok) {
        return null;
      }
      const chatObj = getObj(chatRes.result);
      if (chatObj === null) {
        return null;
      }

      const chatType = getStr(chatObj, 'type');
      const now = Date.now();
      if (chatType === 'private') {
        return {
          channelId: parsed.canonical,
          channelKind: 'dm',
          hasExternalOrg: !internalUsers.has(parsed.externalId),
          memberCount: 2,
          observedAt: now,
          ttlMs: audienceTtlMs,
        };
      }

      if (chatType === 'group' || chatType === 'supergroup' || chatType === 'channel') {
        const countRes = await callTelegramApi(
          'getChatMemberCount',
          { chat_id: parsed.externalId },
          signal !== undefined ? { signal } : {},
        );
        if (!countRes.ok || typeof countRes.result !== 'number') {
          return null;
        }
        const memberCount = countRes.result;
        if (!Number.isSafeInteger(memberCount) || memberCount < 0) {
          return null;
        }
        return {
          channelId: parsed.canonical,
          channelKind: getBool(chatObj, 'is_forum') === true ? 'topic_group' : 'group',
          // Spec 006 §3.7: non-private Telegram chats have no org boundary -> ALWAYS external!
          hasExternalOrg: true,
          memberCount,
          observedAt: now,
          ttlMs: audienceTtlMs,
        };
      }

      return null;
    },

    async startInbound(sink: ChannelInboundSink, signal: AbortSignal): Promise<void> {
      if (inboundAbort !== null) {
        throw new Error('Telegram inbound poller is already running');
      }

      // Check getWebhookInfo BEFORE starting getUpdates (fail closed if webhook check fails!)
      const probeRes = await this.probe(signal);
      if (probeRes.competingConsumerDetected === true) {
        sink.onCompetingConsumer('telegram', probeRes.details);
        return;
      }
      if (!probeRes.ok) {
        throw new Error(`Telegram probe failed before getUpdates start: ${probeRes.details}`);
      }

      const ac = new AbortController();
      inboundAbort = ac;
      const onParentAbort = (): void => ac.abort();
      if (signal.aborted) {
        ac.abort();
      } else {
        signal.addEventListener('abort', onParentAbort, { once: true });
      }

      inboundLoop = (async () => {
        let backoffMs = 500;
        try {
          while (!ac.signal.aborted) {
            try {
              const res = await callTelegramApi(
                'getUpdates',
                {
                  offset: currentOffset,
                  timeout: pollTimeoutSec,
                  allowed_updates: TELEGRAM_ALLOWED_UPDATES,
                },
                {
                  signal: ac.signal,
                  timeoutMs: (pollTimeoutSec + 10) * 1000,
                  allowConflictReturn: true,
                },
              );

              if (res.httpStatus === 409) {
                // Spec 006 §3.7: HTTP 409 Conflict -> halt immediately, NEVER retry!
                sink.onCompetingConsumer(
                  'telegram',
                  `Telegram HTTP 409 Conflict (competing getUpdates consumer): ${res.description ?? ''}`,
                );
                return;
              }

              if (!res.ok || !Array.isArray(res.result)) {
                await sleepAbortable(backoffMs, ac.signal);
                backoffMs = Math.min(backoffMs * 2, 15_000);
                continue;
              }

              backoffMs = 500;
              if (res.result.length === 0) {
                await sleepAbortable(50, ac.signal);
                continue;
              }
              for (const rawUpdate of res.result) {
                const uObj = getObj(rawUpdate);
                if (uObj === null) continue;
                const updateId = getNum(uObj, 'update_id');
                if (updateId === undefined || !Number.isSafeInteger(updateId)) continue;

                const normalized = normalizeTelegramUpdates(uObj, selfBotId);
                // Spec 006 §3.7 / M15: MUST durably commit to spool BEFORE advancing/persisting offset!
                for (const ev of normalized.events) {
                  await sink.onEvent(ev);
                }
                if (normalized.callbackQueryId !== undefined) {
                  await callTelegramApi(
                    'answerCallbackQuery',
                    { callback_query_id: normalized.callbackQueryId },
                    { signal: ac.signal },
                  ).catch(() => undefined);
                }
                currentOffset = Math.max(currentOffset, updateId + 1);
                writePersistedOffsetAtomic(options.offsetFilePath, currentOffset);
              }
            } catch (err) {
              if (!ac.signal.aborted) {
                const waitMs =
                  err instanceof ChannelDeliveryError &&
                  err.errorKind === 'rate_limited' &&
                  err.retryAfterMs !== undefined
                    ? err.retryAfterMs
                    : backoffMs;
                await sleepAbortable(waitMs, ac.signal);
                backoffMs = Math.min(backoffMs * 2, 15_000);
              }
            }
          }
        } finally {
          signal.removeEventListener('abort', onParentAbort);
        }
      })();
    },

    async stopInbound(): Promise<void> {
      if (inboundAbort !== null) {
        inboundAbort.abort();
        inboundAbort = null;
      }
      if (inboundLoop !== null) {
        await inboundLoop.catch(() => undefined);
        inboundLoop = null;
      }
    },
  };
}
