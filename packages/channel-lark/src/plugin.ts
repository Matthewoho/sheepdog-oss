import { createHash } from 'node:crypto';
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
import { buildLarkCardV2, buildLarkCardV2Resolved } from './card.js';
import {
  PBBP2_METHOD_CONTROL,
  PBBP2_METHOD_DATA,
  Pbbp2FragmentAssembler,
  buildPbbp2AckFrame,
  buildPbbp2PingFrame,
  decodePbbp2Frame,
  getPbbp2Header,
} from './pbbp2.js';

/** 50-minute safety margin inside Lark's 1-hour `uuid` deduplication window (Spec 006 §3.4 / §3.7). */
export const LARK_UUID_IDEMPOTENCY_WINDOW_MS = 3_000_000;
export const LARK_UUID_MAX_CHARS = 50;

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

export interface LarkEventTransport {
  start(sink: ChannelInboundSink, signal: AbortSignal): Promise<void>;
  stop(): Promise<void>;
}

export interface LarkChannelOptions {
  readonly appId: string;
  readonly appSecret: string;
  readonly encryptKey?: string;
  readonly verificationToken?: string;
  readonly apiBaseUrl?: string;
  readonly wsEndpointUrl?: string;
  readonly redactor?: SecretRedactor;
  /** Bound internal Lark `open_id`s so p2p DMs with known internal peers are not flagged external. */
  readonly internalOpenIds?: readonly string[];
  readonly audienceTtlMs?: number;
  readonly requestTimeoutMs?: number;
  readonly eventTransport?: LarkEventTransport;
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

function wsBinaryToUint8Array(data: unknown): Uint8Array | null {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  return null;
}

function extractLarkMessageText(msgType: string | undefined, contentRaw: string | undefined): string {
  if (contentRaw === undefined) return '';
  if (msgType === 'text') {
    try {
      const parsed: unknown = JSON.parse(contentRaw);
      const obj = getObj(parsed);
      const txt = getStr(obj, 'text');
      if (txt !== undefined) return txt;
    } catch {
      // fall through
    }
  }
  return contentRaw;
}

function parseLarkTimestampMs(raw: string | undefined, fallback: number): number {
  if (raw === undefined || !/^\d+$/.test(raw)) return fallback;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n <= 0) return fallback;
  return n < 10_000_000_000 ? n * 1000 : n;
}

/**
 * Normalizes a decoded Feishu/Lark v2 event payload (from WS `pbbp2` or Webhook)
 * into a canonical `ChannelInboundEvent`.
 */
export function normalizeLarkEventPayload(
  payloadObj: object,
  selfBotOpenId: string | undefined,
  now: number = Date.now(),
): {
  readonly event: ChannelInboundEvent | null;
  readonly isCardAction: boolean;
} {
  const headerObj = getObj(Reflect.get(payloadObj, 'header'));
  const eventType = getStr(headerObj, 'event_type') ?? getStr(payloadObj, 'type');
  const eventObj = getObj(Reflect.get(payloadObj, 'event'));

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
      eventType === 'im.chat.updated_v1') &&
    eventObj !== null
  ) {
    const chatId = getStr(eventObj, 'chat_id');
    if (chatId === undefined || !/^oc_[A-Za-z0-9_-]{4,64}$/.test(chatId)) {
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
    if (chatId === undefined || msgId === undefined || !/^oc_[A-Za-z0-9_-]{4,64}$/.test(chatId)) {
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

  if (eventType === 'im.message.receive_v1' && eventObj !== null) {
    const msgObj = getObj(Reflect.get(eventObj, 'message'));
    const senderObj = getObj(Reflect.get(eventObj, 'sender'));
    const senderIdObj = getObj(senderObj !== null ? Reflect.get(senderObj, 'sender_id') : null);
    if (msgObj === null) return { event: null, isCardAction: false };

    const chatId = getStr(msgObj, 'chat_id');
    const msgId = getStr(msgObj, 'message_id');
    if (chatId === undefined || msgId === undefined || !/^oc_[A-Za-z0-9_-]{4,64}$/.test(chatId)) {
      return { event: null, isCardAction: false };
    }

    const chatType = getStr(msgObj, 'chat_type');
    const channelKind: ChannelAudienceKind = chatType === 'p2p' ? 'dm' : 'group';
    const senderOpenId = getStr(senderIdObj, 'open_id') ?? 'unknown';
    const senderType = getStr(senderObj, 'sender_type');
    const isSelf = selfBotOpenId !== undefined && senderOpenId === selfBotOpenId;
    const msgType = getStr(msgObj, 'message_type');
    const body = extractLarkMessageText(msgType, getStr(msgObj, 'content'));
    const threadId = getStr(msgObj, 'thread_id');
    const parentId = getStr(msgObj, 'parent_id');

    return {
      isCardAction: false,
      event: {
        type: 'message_upsert',
        platform: 'lark',
        sourceId: msgId,
        channelId: `lark:${chatId}`,
        channelKind,
        senderRef: senderOpenId,
        senderKind: senderType === 'app' || senderType === 'bot' ? 'bot' : 'human',
        isSelfBot: isSelf,
        sentAt: parseLarkTimestampMs(getStr(msgObj, 'create_time'), now),
        body,
        ...(threadId !== undefined && threadId.length > 0 ? { threadExternalId: threadId } : {}),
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
                      // Server may update ClientConfig.PingInterval in pong payload JSON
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
                    // Waiting for remaining fragments; ACK only once last fragment arrives!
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
                  if (eventPayload !== null) {
                    const normalized = normalizeLarkEventPayload(
                      eventPayload,
                      options.getSelfBotOpenId(),
                    );
                    if (normalized.event !== null) {
                      // Spool-Before-ACK: commit to channel-spool.db BEFORE sending pbbp2 ACK!
                      await sink.onEvent(normalized.event);
                    }
                    if (normalized.isCardAction) {
                      ackData = { toast: { type: 'info', content: 'Processing...' } };
                    }
                  }

                  if (ws.readyState === globalThis.WebSocket.OPEN) {
                    const ackBytes = buildPbbp2AckFrame(frame, ackData, Date.now() - t0);
                    ws.send(ackBytes);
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

/**
 * Lark / Feishu ChannelPlugin:
 * - Zero third-party SDK / protobuf / `ws` dependencies
 * - Pluggable `LarkEventTransport` (defaults to experimental native proto2 `pbbp2` WS)
 * - Card v2 (`schema: "2.0"`, `behaviors`, `element_id` `^[a-z][a-z0-9_]{0,19}$`)
 * - Plain-text fallback ONLY on explicit card-rejection codes (NEVER on timeout/5xx!)
 * - 50-minute `uuid` idempotency window (`<= 50` chars)
 * - Strict string/number `user_count` parsing and `topic_group` classification
 */
export function createLarkChannelPlugin(options: LarkChannelOptions): ChannelPlugin {
  const apiBase = (options.apiBaseUrl ?? 'https://open.feishu.cn').replace(/\/+$/, '');
  const wsEndpointUrl = options.wsEndpointUrl ?? `${apiBase}/callback/ws/endpoint`;
  const redactor = options.redactor ?? new SecretRedactor();
  redactor.register(options.appId);
  redactor.register(options.appSecret);
  redactor.register(options.encryptKey);
  redactor.register(options.verificationToken);

  const internalOpenIds = new Set(options.internalOpenIds ?? []);
  const audienceTtlMs = options.audienceTtlMs ?? 300_000;
  const requestTimeoutMs = options.requestTimeoutMs ?? 10_000;

  let cachedToken: { readonly token: string; readonly expiresAt: number } | null = null;
  let selfBotOpenId: string | undefined;

  const transport =
    options.eventTransport ??
    createExperimentalLarkWsTransport({
      appId: options.appId,
      appSecret: options.appSecret,
      wsEndpointUrl,
      getSelfBotOpenId: () => selfBotOpenId,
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

  return {
    platform: 'lark',
    capabilities: LARK_CAPABILITIES,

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

    async send(message: OutboundMessage, signal?: AbortSignal): Promise<ChannelSendResult> {
      const token = await getTenantAccessToken(signal);
      const uuid = formatLarkUuid(message.idempotencyKey);
      const useCard =
        message.kind === 'approval_card' ||
        (message.actionButtons !== undefined && message.actionButtons.length > 0);
      const isReply = message.replyToExternalId !== undefined && message.replyToExternalId.length > 0;
      const endpoint = isReply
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

      if (useCard) {
        const cardContent = JSON.stringify(buildLarkCardV2(message));
        const res = await sendRaw('interactive', cardContent, uuid);
        if (res.code === 0) {
          if (res.messageId === undefined) {
            throw new ChannelDeliveryError('ambiguous', 'Lark send succeeded without data.message_id');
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
      }

      const textRes = await sendRaw('text', plainContent, uuid);
      if (textRes.code !== 0 || textRes.messageId === undefined) {
        throw classifyLarkCode('im.messages.send', textRes.code, textRes.msg);
      }
      return {
        externalChannelId: message.externalChannelId,
        externalMessageId: textRes.messageId,
        ...(textRes.threadId !== undefined ? { externalThreadId: textRes.threadId } : {}),
      };
    },

    async updateMessage(
      ref: ChannelMessageRef,
      update: ChannelCardUpdate,
      signal?: AbortSignal,
    ): Promise<void> {
      const token = await getTenantAccessToken(signal);
      const cardContent = JSON.stringify(buildLarkCardV2Resolved(update));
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
      if (code !== 0) {
        throw classifyLarkCode('im.messages.patch', code, getStr(res.data, 'msg') ?? 'unknown');
      }
    },

    async addReaction(
      ref: ChannelMessageRef,
      emoji: string,
      signal?: AbortSignal,
    ): Promise<void> {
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
        'im.messages.reactions',
        signal,
      );
      const code = getNum(res.data, 'code') ?? -1;
      if (code !== 0) {
        throw classifyLarkCode('im.messages.reactions', code, getStr(res.data, 'msg') ?? 'unknown');
      }
    },

    async fetchAudience(
      channelId: string,
      signal?: AbortSignal,
    ): Promise<ChannelAudienceFact | null> {
      const parsed = parseCanonicalChannelId(channelId);
      if (parsed === null || parsed.platform !== 'lark') {
        return null;
      }

      const token = await getTenantAccessToken(signal);
      const res = await fetchJson(
        `${apiBase}/open-apis/im/v1/chats/${encodeURIComponent(parsed.externalId)}`,
        {
          method: 'GET',
          headers: { Authorization: `Bearer ${token}` },
        },
        'im.chats.get',
        signal,
      );
      const code = getNum(res.data, 'code') ?? -1;
      if (code !== 0) {
        return null;
      }
      const dataObj = getObj(Reflect.get(res.data, 'data'));
      if (dataObj === null) {
        return null;
      }

      const chatMode = getStr(dataObj, 'chat_mode');
      const groupMsgType = getStr(dataObj, 'group_message_type');
      const externalOpt = getBool(dataObj, 'external');
      const now = Date.now();

      if (chatMode === 'p2p') {
        const peerOpenId = getStr(dataObj, 'owner_id');
        const peerInternal = peerOpenId !== undefined && internalOpenIds.has(peerOpenId);
        return {
          channelId: parsed.canonical,
          channelKind: 'dm',
          hasExternalOrg: externalOpt === true || !peerInternal,
          memberCount: 2,
          observedAt: now,
          ttlMs: audienceTtlMs,
        };
      }

      // Fail closed if Feishu omitted the boolean `external` flag on a group chat!
      if (externalOpt === undefined) {
        return null;
      }

      const userCount = parseLarkUserCount(Reflect.get(dataObj, 'user_count'));
      if (userCount === null) {
        return null;
      }

      const channelKind: ChannelAudienceKind =
        chatMode === 'topic' || groupMsgType === 'thread' ? 'topic_group' : 'group';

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
      if (selfBotOpenId === undefined) {
        await this.probe(signal);
      }
      await transport.start(sink, signal);
    },

    async stopInbound(): Promise<void> {
      await transport.stop();
    },
  };
}
