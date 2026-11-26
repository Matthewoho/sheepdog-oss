import {
  ChannelDeliveryError,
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
  type OutboundMessage,
} from '@sheepdog/channel';
import { SecretRedactor } from '@sheepdog/channel/runtime';
import { buildSlackBlocks, buildSlackCardUpdateBlocks } from './blocks.js';
import { normalizeSlackBlockActions, normalizeSlackEvent } from './verify.js';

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
  readonly botToken: string;
  readonly appToken?: string;
  readonly signingSecret?: string;
  readonly apiBaseUrl?: string;
  readonly redactor?: SecretRedactor;
  /** Bound internal Slack user IDs so DMs with known internal parties are not flagged external. */
  readonly internalUserIds?: readonly string[];
  readonly audienceTtlMs?: number;
  readonly requestTimeoutMs?: number;
  readonly sleepDriftCheckMs?: number;
  readonly reconnectBaseDelayMs?: number;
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

function wsMessageDataToString(data: unknown): string {
  if (typeof data === 'string') return data;
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8');
  if (ArrayBuffer.isView(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('utf8');
  }
  return '';
}

/**
 * Slack ChannelPlugin using zero third-party WebSocket/SDK dependencies:
 * - Native Node `globalThis.WebSocket` for Socket Mode (`apps.connections.open`)
 * - Spool-Before-ACK: awaits `sink.onEvent(ev)` before replying `{ envelope_id }` (<3s)
 * - Immediate competing-consumer halt on `hello.num_connections > 1` (never retries)
 * - Stop reconnecting on `disconnect.reason === 'link_disabled'`
 * - Timer-drift sleep watchdog + bounded exponential backoff
 * - Block Kit with `reply_broadcast: false`, `metadata.event_payload.outbox_id`, `chat.update`
 */
export function createSlackChannelPlugin(options: SlackChannelOptions): ChannelPlugin {
  const apiBase = (options.apiBaseUrl ?? 'https://slack.com/api').replace(/\/+$/, '');
  const redactor = options.redactor ?? new SecretRedactor();
  redactor.register(options.botToken);
  redactor.register(options.appToken);
  redactor.register(options.signingSecret);

  const internalUsers = new Set(options.internalUserIds ?? []);
  const audienceTtlMs = options.audienceTtlMs ?? 300_000;
  const requestTimeoutMs = options.requestTimeoutMs ?? 10_000;
  const sleepDriftCheckMs = options.sleepDriftCheckMs ?? 15_000;
  const reconnectBaseDelayMs = options.reconnectBaseDelayMs ?? 1_000;

  let selfBotId: string | undefined;
  let selfUserId: string | undefined;
  let inboundAbort: AbortController | null = null;
  let inboundLoop: Promise<void> | null = null;
  let activeWs: WebSocket | null = null;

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

  async function processSocketEnvelope(
    ws: WebSocket,
    rawText: string,
    sink: ChannelInboundSink,
  ): Promise<'ok' | 'hello_ok' | 'halt' | 'reconnect'> {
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
        sink.onCompetingConsumer(
          'slack',
          `Slack Socket Mode detected hello.num_connections=${String(numConnections)} (> 1); halting immediately`,
        );
        return 'halt';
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

    if (envType === 'events_api' && payloadObj !== null) {
      const normalized = normalizeSlackEvent(Reflect.get(payloadObj, 'event'), {
        ...(selfBotId !== undefined ? { selfBotId } : {}),
        ...(selfUserId !== undefined ? { selfUserId } : {}),
      });
      if (normalized !== null) {
        eventsToSpool.push(normalized);
      }
    } else if (envType === 'interactive' && payloadObj !== null) {
      const actions = normalizeSlackBlockActions(payloadObj);
      for (const act of actions) {
        eventsToSpool.push(act);
      }
    }

    // Spec 006 §3.7 / M15: MUST durably commit to spool BEFORE sending Slack Socket Mode ACK!
    for (const ev of eventsToSpool) {
      await sink.onEvent(ev);
    }
    if (envelopeId !== undefined && ws.readyState === globalThis.WebSocket.OPEN) {
      ws.send(JSON.stringify({ envelope_id: envelopeId }));
    }
    return 'ok';
  }

  return {
    platform: 'slack',
    capabilities: SLACK_CAPABILITIES,

    async probe(signal?: AbortSignal): Promise<ChannelProbeResult> {
      try {
        const res = await callSlackApi('auth.test', {}, options.botToken, signal);
        if (getBool(res.data, 'ok') !== true) {
          const errCode = getStr(res.data, 'error') ?? 'unknown_error';
          return {
            ok: false,
            platform: 'slack',
            details: `Slack auth.test failed: ${errCode}`,
          };
        }
        selfBotId = getStr(res.data, 'bot_id');
        selfUserId = getStr(res.data, 'user_id');
        return {
          ok: true,
          platform: 'slack',
          ...(selfBotId !== undefined ? { selfBotId } : {}),
          details: `Slack connected (user=${selfUserId ?? 'unknown'}, bot=${selfBotId ?? 'unknown'})`,
        };
      } catch (err) {
        return {
          ok: false,
          platform: 'slack',
          details: redactor.redactError(err),
        };
      }
    },

    async send(message: OutboundMessage, signal?: AbortSignal): Promise<ChannelSendResult> {
      const blockPayload = buildSlackBlocks(message);
      const threadTs = message.threadExternalId ?? message.replyToExternalId;
      const baseBody: Record<string, unknown> = {
        channel: message.externalChannelId,
        text: blockPayload.text,
        reply_broadcast: false,
        metadata: blockPayload.metadata,
        ...(threadTs !== undefined ? { thread_ts: threadTs } : {}),
      };

      const res = await callSlackApi(
        'chat.postMessage',
        { ...baseBody, blocks: blockPayload.blocks },
        options.botToken,
        signal,
      );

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
        const fallbackRes = await callSlackApi('chat.postMessage', baseBody, options.botToken, signal);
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
      const rendered = buildSlackCardUpdateBlocks(update);
      const res = await callSlackApi(
        'chat.update',
        {
          channel: ref.externalChannelId,
          ts: ref.externalMessageId,
          text: rendered.text,
          blocks: rendered.blocks,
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
        if (errCode === 'already_reacted') return;
        throw classifySlackApiError('reactions.add', errCode);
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

      // Slack's read endpoints (`conversations.info`, `conversations.members`) require
      // `application/x-www-form-urlencoded` (or GET query params); JSON bodies are ignored by real slack.com!
      const infoRes = await callSlackApi(
        'conversations.info',
        {
          channel: parsed.externalId,
          include_num_members: 'true',
        },
        options.botToken,
        signal,
        'form',
      );
      if (getBool(infoRes.data, 'ok') !== true) {
        return null;
      }
      const chObj = getObj(Reflect.get(infoRes.data, 'channel'));
      if (chObj === null) {
        return null;
      }

      const isIm = getBool(chObj, 'is_im') === true;
      const isMpim = getBool(chObj, 'is_mpim') === true;
      const isExtShared = getBool(chObj, 'is_ext_shared') === true;
      const isPendingExtShared = getBool(chObj, 'is_pending_ext_shared') === true;
      const isShared = getBool(chObj, 'is_shared') === true;
      const isOrgShared = getBool(chObj, 'is_org_shared') === true;
      const hasRestrictedGuest =
        getBool(chObj, 'has_restricted_guest') === true ||
        getBool(chObj, 'is_restricted') === true ||
        getBool(chObj, 'is_ultra_restricted') === true;
      const now = Date.now();

      if (isIm) {
        const peerUser = getStr(chObj, 'user');
        const peerIsInternal = peerUser !== undefined && internalUsers.has(peerUser);
        return {
          channelId: parsed.canonical,
          channelKind: 'dm',
          hasExternalOrg: isExtShared || isPendingExtShared || !peerIsInternal,
          memberCount: 2,
          observedAt: now,
          ttlMs: audienceTtlMs,
        };
      }

      const hasExternalOrg =
        isExtShared ||
        isPendingExtShared ||
        (isShared && !isOrgShared) ||
        hasRestrictedGuest;

      if (isMpim) {
        // Slack conversations.info often omits num_members on MPIMs; fetch conversations.members!
        try {
          const membersRes = await callSlackApi(
            'conversations.members',
            { channel: parsed.externalId, limit: '1000' },
            options.botToken,
            signal,
            'form',
          );
          if (getBool(membersRes.data, 'ok') !== true) {
            return null;
          }
          const membersRaw: unknown = Reflect.get(membersRes.data, 'members');
          if (!Array.isArray(membersRaw)) {
            return null;
          }
          return {
            channelId: parsed.canonical,
            channelKind: 'group',
            hasExternalOrg,
            memberCount: membersRaw.length,
            observedAt: now,
            ttlMs: audienceTtlMs,
          };
        } catch {
          return null;
        }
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
        observedAt: now,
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

            await new Promise<void>((resolveSession) => {
              let settled = false;
              let lastTickAt = Date.now();

              const finish = (): void => {
                if (!settled) {
                  settled = true;
                  clearInterval(driftTimer);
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
                    const action = await processSocketEnvelope(ws, rawText, sink);
                    if (action === 'hello_ok') {
                      backoffMs = reconnectBaseDelayMs;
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
              await sleepAbortable(backoffMs, ac.signal);
              backoffMs = Math.min(backoffMs * 2, 30_000);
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
    },
  };
}
