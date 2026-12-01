import type { ActionExecuteResult, OutboxClaimedEntry, SheepdogClient } from '@sheepdog/client';
import {
  ChannelDeliveryError,
  parseCanonicalChannelId,
  renderShadowPreview,
  type ChannelInboundEvent,
  type ChannelPlatform,
  type OutboundMessage,
} from '../index.js';
import type { ChannelRegistry } from './registry.js';
import { SecretRedactor } from './secret-redactor.js';

export interface OutboxDispatcherOptions {
  readonly workerId: string;
  readonly client: SheepdogClient;
  readonly registry: ChannelRegistry;
  readonly shadowMode: boolean;
  readonly shadowPlatforms?: ReadonlySet<string>;
  readonly redactor?: SecretRedactor;
  readonly pollIntervalMs?: number;
  readonly eventWaitMs?: number;
  readonly onDelivered?: (entry: OutboxClaimedEntry) => void;
  readonly onShadowSuppressed?: (entry: OutboxClaimedEntry, preview: string) => void;
  readonly onError?: (err: string) => void;
}

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function parseOutboundPayload(entry: OutboxClaimedEntry): OutboundMessage | null {
  const channelId = entry.channelId ?? 'web:control';
  const parsedCh = parseCanonicalChannelId(channelId);
  if (parsedCh === null) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(entry.payloadJson);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== 'object') {
    return null;
  }
  const bodyVal: unknown = Reflect.get(parsed, 'body');
  const rawCardSpec: unknown = Reflect.get(parsed, 'cardSpec');
  const cardSpecVal = isPlainRecord(rawCardSpec) ? rawCardSpec : undefined;
  const titleVal: unknown = Reflect.get(parsed, 'title');
  const summaryVal: unknown = Reflect.get(parsed, 'summary');
  const noticeVal: unknown = Reflect.get(parsed, 'notice');
  const askRefVal: unknown = Reflect.get(parsed, 'askRef');
  const askKindVal: unknown = Reflect.get(parsed, 'askKind');
  const partyIdVal: unknown = Reflect.get(parsed, 'partyId');
  const targetChannelIdVal: unknown = Reflect.get(parsed, 'targetChannelId');
  const audienceLabelVal: unknown = Reflect.get(parsed, 'audienceLabel');
  const tagsVal: unknown = Reflect.get(parsed, 'tags');
  const replyToVal: unknown = Reflect.get(parsed, 'replyToExternalId');
  const threadVal: unknown =
    Reflect.get(parsed, 'threadExternalId') ??
    Reflect.get(parsed, 'threadKey') ??
    entry.threadKey;
  const replyBroadcastVal: unknown = Reflect.get(parsed, 'replyBroadcast');
  const startCardVal: unknown = Reflect.get(parsed, 'startCard');
  const cardToneVal: unknown = Reflect.get(parsed, 'cardTone');
  const clearActionsVal: unknown = Reflect.get(parsed, 'clearActions');

  let reactionOp: OutboundMessage['reactionOp'];
  if (entry.reactionOpJson !== null && entry.reactionOpJson !== undefined) {
    try {
      const rParsed: unknown = JSON.parse(entry.reactionOpJson);
      if (rParsed !== null && typeof rParsed === 'object') {
        const action: unknown = Reflect.get(rParsed, 'action');
        const emoji: unknown = Reflect.get(rParsed, 'emoji');
        const rawTarget: unknown =
          Reflect.get(rParsed, 'targetMessageTs') ?? Reflect.get(rParsed, 'sourceId');
        const identityModeVal: unknown = Reflect.get(rParsed, 'identityMode');
        const reactionIdVal: unknown = Reflect.get(rParsed, 'reactionId');
        let targetMessageTs =
          typeof rawTarget === 'string' && rawTarget.length > 0 ? rawTarget : '';
        if (entry.channelId !== null && targetMessageTs.startsWith(`${entry.channelId}:`)) {
          targetMessageTs = targetMessageTs.slice(entry.channelId.length + 1);
        } else if (targetMessageTs.includes(':')) {
          const parts = targetMessageTs.split(':');
          const last = parts[parts.length - 1];
          if (last !== undefined && /^\d+(?:\.\d+)?$/.test(last)) {
            targetMessageTs = last;
          }
        }
        const identityMode =
          identityModeVal === 'bot' || identityModeVal === 'user' ? identityModeVal : undefined;
        const reactionId =
          typeof reactionIdVal === 'string' && reactionIdVal.length > 0 ? reactionIdVal : undefined;
        if (
          (action === 'add' || action === 'remove') &&
          typeof emoji === 'string' &&
          emoji.length > 0 &&
          targetMessageTs.length > 0
        ) {
          reactionOp = {
            action,
            emoji,
            targetMessageTs,
            ...(identityMode !== undefined ? { identityMode } : {}),
            ...(reactionId !== undefined ? { reactionId } : {}),
          };
        }
      }
    } catch {
      // ignore malformed reactionOpJson
    }
  }

  const body = typeof bodyVal === 'string' ? bodyVal : entry.payloadJson;
  const tags = Array.isArray(tagsVal)
    ? tagsVal.filter((t): t is string => typeof t === 'string')
    : undefined;

  const actionButtons =
    entry.actionButtons !== undefined
      ? entry.actionButtons.flatMap((btn) =>
          btn.tokenId !== undefined
            ? [
                {
                  tokenId: btn.tokenId,
                  actionKind: btn.actionKind,
                  label: btn.label,
                  ...(btn.optionId !== undefined ? { optionId: btn.optionId } : {}),
                  ...(btn.targetKind !== undefined ? { targetKind: btn.targetKind } : {}),
                  ...(btn.targetRef !== undefined ? { targetRef: btn.targetRef } : {}),
                },
              ]
            : [],
        )
      : undefined;

  const cardTone =
    cardToneVal === 'orange'
      ? 'amber'
      : cardToneVal === 'amber' || cardToneVal === 'blue' || cardToneVal === 'neutral'
        ? cardToneVal
        : undefined;

  return {
    outboxId: entry.outboxId,
    kind: entry.kind,
    channelId: parsedCh.canonical,
    externalChannelId: parsedCh.externalId,
    idempotencyKey: entry.idempotencyKey,
    ...(entry.identityMode !== undefined ? { identityMode: entry.identityMode } : {}),
    ...(entry.upsertKey !== undefined ? { upsertKey: entry.upsertKey } : {}),
    ...(entry.externalMessageId !== undefined
      ? { existingExternalMessageId: entry.externalMessageId }
      : {}),
    ...(entry.pinInChannel === true ? { pinInChannel: true } : {}),
    ...(replyBroadcastVal === true ? { replyBroadcast: true } : {}),
    ...(reactionOp !== undefined ? { reactionOp } : {}),
    ...(startCardVal === true ? { startCard: true } : {}),
    ...(cardTone !== undefined ? { cardTone } : {}),
    ...(clearActionsVal === true ? { clearActions: true } : {}),
    ...(typeof titleVal === 'string' ? { title: titleVal } : {}),
    ...(typeof summaryVal === 'string' ? { summary: summaryVal } : {}),
    body,
    ...(cardSpecVal !== undefined ? { cardSpec: cardSpecVal } : {}),
    ...(typeof noticeVal === 'string' ? { notice: noticeVal } : {}),
    ...(tags !== undefined ? { tags } : {}),
    ...(typeof askRefVal === 'string' ? { askRef: askRefVal } : {}),
    ...(askKindVal === 'tool_call' || askKindVal === 'say_submit' ? { askKind: askKindVal } : {}),
    ...(typeof partyIdVal === 'string' && partyIdVal.length > 0
      ? { partyId: partyIdVal }
      : entry.partyId !== null && entry.partyId !== undefined && entry.partyId.length > 0
        ? { partyId: entry.partyId }
        : {}),
    ...(typeof targetChannelIdVal === 'string' && targetChannelIdVal.length > 0
      ? { targetChannelId: targetChannelIdVal }
      : {}),
    ...(typeof audienceLabelVal === 'string' && audienceLabelVal.length > 0
      ? { audienceLabel: audienceLabelVal }
      : {}),
    itemId: entry.itemId,
    ...(typeof replyToVal === 'string' && replyToVal.trim().length > 0
      ? { replyToExternalId: replyToVal.trim() }
      : {}),
    ...(typeof threadVal === 'string' && threadVal.trim().length > 0
      ? { threadExternalId: threadVal.trim() }
      : {}),
    ...(actionButtons !== undefined && actionButtons.length > 0 ? { actionButtons } : {}),
  };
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

/**
 * Epoch-fenced Outbox Dispatcher (Spec 006 §3.4).
 * - Opens monotonic fencing epoch on startup.
 * - Uses a dedicated `events.read` long-poll connection + periodic fallback poll so neither
 *   `promoteOutbox` lag nor non-ledger `approval_card` rows are ever missed.
 * - Enforces `--shadow` suppression on external channels (`slack`, `telegram`, `lark`) without
 *   invoking any network send, while still acking local `web:*` rows.
 * - Defaults all unknown send errors to `ambiguous` (NEVER auto-retries unknown failures!).
 */
export class OutboxDispatcher {
  private readonly workerId: string;
  private readonly client: SheepdogClient;
  private readonly registry: ChannelRegistry;
  private readonly shadowMode: boolean;
  private readonly shadowPlatforms: ReadonlySet<string>;
  private readonly redactor: SecretRedactor;
  private readonly pollIntervalMs: number;
  private readonly eventWaitMs: number;
  private readonly onDelivered?: (entry: OutboxClaimedEntry) => void;
  private readonly onShadowSuppressed?: (entry: OutboxClaimedEntry, preview: string) => void;
  private readonly onError?: (err: string) => void;

  private epoch = 0;
  private abortController: AbortController | null = null;
  private loopPromise: Promise<void> | null = null;
  private watcherPromise: Promise<void> | null = null;
  private wakeResolve: (() => void) | null = null;
  private pendingImmediateRecheck = false;
  private readonly inFlight = new Set<Promise<void>>();
  private readonly pausedUntil = new Map<ChannelPlatform, number>();
  private readonly audienceRefreshBackoffUntil = new Map<string, number>();

  constructor(options: OutboxDispatcherOptions) {
    this.workerId = options.workerId;
    this.client = options.client;
    this.registry = options.registry;
    this.shadowMode = options.shadowMode;
    this.shadowPlatforms = new Set(options.shadowPlatforms ?? []);
    this.redactor = options.redactor ?? new SecretRedactor();
    this.pollIntervalMs = options.pollIntervalMs ?? 400;
    this.eventWaitMs = options.eventWaitMs ?? 5_000;
    if (options.onDelivered !== undefined) this.onDelivered = options.onDelivered;
    if (options.onShadowSuppressed !== undefined) {
      this.onShadowSuppressed = options.onShadowSuppressed;
    }
    if (options.onError !== undefined) this.onError = options.onError;
  }

  getEpoch(): number {
    return this.epoch;
  }

  triggerNow(): void {
    const fn = this.wakeResolve;
    if (fn !== null) {
      this.wakeResolve = null;
      fn();
    }
  }

  async start(externalSignal?: AbortSignal): Promise<{
    readonly epoch: number;
    readonly recoveredPending: number;
    readonly transitionedAmbiguous: number;
  }> {
    if (this.abortController !== null) {
      throw new Error('OutboxDispatcher is already started');
    }
    const opened = await this.client.outboxOpenEpoch({ workerId: this.workerId });
    this.epoch = opened.epoch;

    const ac = new AbortController();
    this.abortController = ac;
    if (externalSignal !== undefined) {
      if (externalSignal.aborted) {
        ac.abort();
      } else {
        externalSignal.addEventListener('abort', () => ac.abort(), { once: true });
      }
    }

    this.loopPromise = this.runDispatchLoop(ac.signal);
    this.watcherPromise = this.runEventWatcher(ac.signal);
    return {
      epoch: opened.epoch,
      recoveredPending: opened.recoveredPending,
      transitionedAmbiguous: opened.transitionedAmbiguous,
    };
  }

  /** Executes a single claim + deliver pass synchronously (useful for deterministic tests and CLI). */
  async runOnce(signal?: AbortSignal): Promise<number> {
    if (this.epoch === 0) {
      const opened = await this.client.outboxOpenEpoch({ workerId: this.workerId });
      this.epoch = opened.epoch;
    }
    const now = Date.now();
    const activePrefixes: string[] = [];
    for (const plugin of this.registry.list()) {
      const pauseExp = this.pausedUntil.get(plugin.platform) ?? 0;
      if (pauseExp <= now) {
        activePrefixes.push(`${plugin.platform}:`);
      }
    }
    if (this.shadowMode && !activePrefixes.includes('web:')) {
      activePrefixes.push('web:');
    }
    if (this.shadowMode) {
      // In shadow mode we still claim external rows so we can mark them shadow_suppressed!
      for (const pfx of ['slack:', 'telegram:', 'lark:']) {
        if (!activePrefixes.includes(pfx)) {
          activePrefixes.push(pfx);
        }
      }
    }
    for (const shadowPlatform of this.shadowPlatforms) {
      const pfx = `${shadowPlatform}:`;
      if (!activePrefixes.includes(pfx)) {
        activePrefixes.push(pfx);
      }
    }
    if (activePrefixes.length === 0) {
      return 0;
    }

    const claimRes = await this.client.outboxClaim({
      epoch: this.epoch,
      channelPrefixes: activePrefixes,
      limit: 20,
    });

    let refreshedCount = 0;
    for (const chId of claimRes.needsAudienceRefresh) {
      const backoffExp = this.audienceRefreshBackoffUntil.get(chId) ?? 0;
      if (backoffExp > Date.now()) {
        continue;
      }
      try {
        const refreshed = await this.registry.refreshAudience(chId, this.client, signal);
        if (refreshed === null) {
          this.audienceRefreshBackoffUntil.set(chId, Date.now() + 10_000);
        } else {
          this.audienceRefreshBackoffUntil.delete(chId);
          refreshedCount += 1;
        }
      } catch (err) {
        this.audienceRefreshBackoffUntil.set(chId, Date.now() + 10_000);
        this.onError?.(`audience_refresh_failed(${chId}): ${this.redactor.redactError(err)}`);
      }
    }
    if (refreshedCount > 0) {
      this.pendingImmediateRecheck = true;
    }

    const tasks: Array<Promise<void>> = [];
    for (const entry of claimRes.entries) {
      const task = this.deliverEntry(entry, signal);
      this.inFlight.add(task);
      const tracked = task.finally(() => {
        this.inFlight.delete(task);
      });
      tasks.push(tracked);
    }
    await Promise.all(tasks);
    return claimRes.entries.length;
  }

  private async deliverEntry(entry: OutboxClaimedEntry, signal?: AbortSignal): Promise<void> {
    const msg = parseOutboundPayload(entry);
    if (msg === null) {
      await this.client.outboxFail({
        outboxId: entry.outboxId,
        epoch: this.epoch,
        errorKind: 'permanent',
        errorMessage: `Malformed outbox payload or invalid channelId '${entry.channelId ?? ''}'`,
      });
      return;
    }

    const parsedCh = parseCanonicalChannelId(msg.channelId);
    if (parsedCh === null) {
      await this.client.outboxFail({
        outboxId: entry.outboxId,
        epoch: this.epoch,
        errorKind: 'permanent',
        errorMessage: `Invalid canonical channelId '${msg.channelId}'`,
      });
      return;
    }

    // Spec 006 E4 / M10 & Spec 008 Wave 0: Under global --shadow OR per-platform shadowOutbound,
    // external channels are ALWAYS suppressed without network call!
    if (
      parsedCh.platform !== 'web' &&
      (this.shadowMode || this.shadowPlatforms.has(parsedCh.platform))
    ) {
      const preview = renderShadowPreview(msg);
      await this.client.outboxMarkShadowSuppressed({
        outboxId: entry.outboxId,
        epoch: this.epoch,
        renderedPreview: preview,
      });
      this.onShadowSuppressed?.(entry, preview);
      return;
    }

    const plugin = this.registry.get(parsedCh.platform);
    if (plugin === undefined) {
      await this.client.outboxFail({
        outboxId: entry.outboxId,
        epoch: this.epoch,
        errorKind: 'permanent',
        errorMessage: `No channel plugin registered for platform '${parsedCh.platform}'`,
      });
      return;
    }

    try {
      // 1. Reaction operation (`U-046` / Spec 008 I-008-9: add/remove emoji with durable reaction_id)
      if (msg.reactionOp !== undefined) {
        const ref = {
          externalChannelId: msg.externalChannelId,
          externalMessageId: msg.reactionOp.targetMessageTs,
        };
        const reactOptions =
          msg.reactionOp.identityMode !== undefined || msg.reactionOp.reactionId !== undefined
            ? {
                ...(msg.reactionOp.identityMode !== undefined
                  ? { identityMode: msg.reactionOp.identityMode }
                  : {}),
                ...(msg.reactionOp.reactionId !== undefined
                  ? { reactionId: msg.reactionOp.reactionId }
                  : {}),
              }
            : undefined;
        let ackExternalMessageId = `reaction:${msg.reactionOp.targetMessageTs}`;
        if (msg.reactionOp.action === 'add') {
          if (plugin.addReaction !== undefined) {
            const addedId = await plugin.addReaction(
              ref,
              msg.reactionOp.emoji,
              signal,
              reactOptions,
            );
            if (typeof addedId === 'string' && addedId.trim().length > 0) {
              ackExternalMessageId = `reaction:${addedId.trim()}`;
            }
          }
        } else if (plugin.removeReaction !== undefined) {
          await plugin.removeReaction(
            ref,
            msg.reactionOp.emoji,
            signal,
            msg.reactionOp.reactionId,
            reactOptions,
          );
          if (msg.reactionOp.reactionId !== undefined) {
            ackExternalMessageId = `reaction:${msg.reactionOp.reactionId}`;
          }
        }
        await this.client.outboxAck({
          outboxId: entry.outboxId,
          epoch: this.epoch,
          externalChannelId: msg.externalChannelId,
          externalMessageId: ackExternalMessageId,
        });
        this.onDelivered?.(entry);
        return;
      }

      // 2. In-place card upsert (`U-079`, `U-080`, `U-087` pinned index) when externalMessageId exists
      let sentChannelId = msg.externalChannelId;
      let sentMessageId: string | null = null;
      let sentThreadId: string | undefined;

      const hasExistingUpsertTarget =
        msg.upsertKey !== undefined &&
        msg.upsertKey !== null &&
        msg.existingExternalMessageId !== undefined &&
        msg.existingExternalMessageId !== null &&
        plugin.updateMessage !== undefined;
      const needsPinnedRenewal =
        hasExistingUpsertTarget &&
        msg.pinInChannel === true &&
        plugin.shouldRenewPinnedMessage?.(entry.createdAt) === true;

      if (hasExistingUpsertTarget && !needsPinnedRenewal && plugin.updateMessage !== undefined) {
        try {
          await plugin.updateMessage(
            {
              externalChannelId: msg.externalChannelId,
              externalMessageId: msg.existingExternalMessageId,
            },
            {
              statusLabel: msg.title ?? 'Updated',
              body: msg.body,
              ...(msg.title !== undefined ? { title: msg.title } : {}),
              ...(msg.summary !== undefined ? { summary: msg.summary } : {}),
              ...(msg.cardTone !== undefined ? { cardTone: msg.cardTone } : {}),
              ...(msg.pinInChannel === true ? { pinInChannel: true } : {}),
              resolved: msg.clearActions === true || (msg.actionButtons?.length ?? 0) === 0,
              ...(msg.clearActions !== true &&
              msg.actionButtons !== undefined &&
              msg.actionButtons.length > 0
                ? { actionButtons: msg.actionButtons }
                : {}),
            },
            signal,
          );
          sentMessageId = msg.existingExternalMessageId;
        } catch (updateErr) {
          // U-087 & Spec 008 I-008-7: If pinned/upserted message was deleted externally or hit
          // Lark's 14-day PATCH expiry wall, recreate it fresh via send() and re-pin!
          const msgStr = updateErr instanceof Error ? updateErr.message : String(updateErr);
          if (
            msgStr.includes('message_not_found') ||
            msgStr.includes('cant_update_message') ||
            (msg.pinInChannel === true && msgStr.includes('lark_pinned_card_patch_expired'))
          ) {
            const recreated = await plugin.send(
              {
                ...msg,
                idempotencyKey: `${msg.idempotencyKey}:renew:${String(Date.now())}`,
              },
              signal,
            );
            sentChannelId = recreated.externalChannelId;
            sentMessageId = recreated.externalMessageId;
            sentThreadId = recreated.externalThreadId;
          } else {
            throw updateErr;
          }
        }
      } else {
        const sendPayload = needsPinnedRenewal
          ? { ...msg, idempotencyKey: `${msg.idempotencyKey}:renew:${String(Date.now())}` }
          : msg;
        const sent = await plugin.send(sendPayload, signal);
        sentChannelId = sent.externalChannelId;
        sentMessageId = sent.externalMessageId;
        sentThreadId = sent.externalThreadId;
      }

      if (msg.pinInChannel === true && plugin.pinMessage !== undefined && sentMessageId !== null) {
        await plugin
          .pinMessage(
            { externalChannelId: sentChannelId, externalMessageId: sentMessageId },
            signal,
          )
          .catch(() => undefined);
      }

      await this.client.outboxAck({
        outboxId: entry.outboxId,
        epoch: this.epoch,
        externalChannelId: sentChannelId,
        externalMessageId: sentMessageId,
        ...(sentThreadId !== undefined ? { externalThreadId: sentThreadId } : {}),
      });
      this.onDelivered?.(entry);
    } catch (err) {
      const redactedMsg = this.redactor.redactError(err);
      if (err instanceof ChannelDeliveryError) {
        if (err.errorKind === 'auth_paused') {
          this.pausedUntil.set(parsedCh.platform, Date.now() + (err.retryAfterMs ?? 30_000));
        }
        await this.client.outboxFail({
          outboxId: entry.outboxId,
          epoch: this.epoch,
          errorKind: err.errorKind,
          errorMessage: redactedMsg,
          ...(err.retryAfterMs !== undefined ? { retryAfterMs: err.retryAfterMs } : {}),
        });
      } else {
        // Spec 006 Source E / M9: Unknown send errors MUST default to `ambiguous`, NEVER retry!
        await this.client.outboxFail({
          outboxId: entry.outboxId,
          epoch: this.epoch,
          errorKind: 'ambiguous',
          errorMessage: `unknown_send_error: ${redactedMsg}`,
        });
      }
      this.onError?.(`deliver_failed(${entry.outboxId}): ${redactedMsg}`);
    }
  }

  private async runDispatchLoop(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      try {
        const count = await this.runOnce(signal);
        if (count > 0 || this.pendingImmediateRecheck) {
          this.pendingImmediateRecheck = false;
          continue;
        }
      } catch (err) {
        if (!signal.aborted) {
          this.onError?.(`dispatch_loop_error: ${this.redactor.redactError(err)}`);
        }
      }
      if (signal.aborted) break;
      await Promise.race([
        sleepAbortable(this.pollIntervalMs, signal),
        new Promise<void>((res) => {
          this.wakeResolve = res;
        }),
      ]);
      this.wakeResolve = null;
    }
  }

  /** Uses a dedicated socket connection so long-poll `events.read` never blocks RPC calls. */
  private async runEventWatcher(signal: AbortSignal): Promise<void> {
    let lastSeq = 0;
    try {
      const st = await this.client.queryState();
      lastSeq = st.seq;
    } catch {
      lastSeq = 0;
    }

    while (!signal.aborted) {
      let conn: Awaited<ReturnType<SheepdogClient['connect']>>['connection'] | null = null;
      const onAbort = (): void => {
        if (conn !== null) {
          void conn.close().catch(() => undefined);
        }
      };
      signal.addEventListener('abort', onAbort, { once: true });
      try {
        const connected = await this.client.connect();
        conn = connected.connection;
        while (!signal.aborted) {
          const page = await conn.readEvents(lastSeq, 50, this.eventWaitMs);
          if (page.lastSeq > lastSeq) {
            lastSeq = page.lastSeq;
            this.triggerNow();
          }
        }
      } catch {
        if (!signal.aborted) {
          await sleepAbortable(300, signal);
        }
      } finally {
        signal.removeEventListener('abort', onAbort);
        if (conn !== null) {
          await conn.close().catch(() => undefined);
        }
      }
    }
  }

  async stop(): Promise<void> {
    if (this.abortController === null) {
      return;
    }
    this.abortController.abort();
    this.triggerNow();
    await Promise.allSettled([
      this.loopPromise ?? Promise.resolve(),
      this.watcherPromise ?? Promise.resolve(),
      ...Array.from(this.inFlight),
    ]);
    this.abortController = null;
    this.loopPromise = null;
    this.watcherPromise = null;
  }
}

/**
 * Routes interactive card button callbacks from any channel to `gate`'s `action.execute`,
 * retrying briefly on `retry_later` (click-before-ack race) and updating cards in-place.
 */
export class ActionCallbackRouter {
  private readonly client: SheepdogClient;
  private readonly registry: ChannelRegistry;
  private readonly shadowMode: boolean;
  private readonly shadowPlatforms: ReadonlySet<string>;

  constructor(options: {
    readonly client: SheepdogClient;
    readonly registry: ChannelRegistry;
    readonly shadowMode: boolean;
    readonly shadowPlatforms?: ReadonlySet<string>;
  }) {
    this.client = options.client;
    this.registry = options.registry;
    this.shadowMode = options.shadowMode;
    this.shadowPlatforms = new Set(options.shadowPlatforms ?? []);
  }

  async handleCallback(
    ev: Extract<ChannelInboundEvent, { type: 'action_callback' }>,
    signal?: AbortSignal,
  ): Promise<ActionExecuteResult> {
    let result: ActionExecuteResult | null = null;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      result = await this.client.actionExecute({
        tokenId: ev.tokenId,
        senderSource: ev.senderSource,
        senderRef: ev.senderRef,
        externalChannelId: ev.externalChannelId,
        externalMessageId: ev.externalMessageId,
      });
      if (result.outcome !== 'retry_later') {
        break;
      }
      await sleepAbortable(150, signal ?? new AbortController().signal);
    }
    if (result === null) {
      throw new Error('Unexpected missing ActionExecuteResult');
    }

    if (ev.respondEphemeral !== undefined) {
      await ev.respondEphemeral(result.summary).catch(() => undefined);
    }

    if (
      !this.shadowMode &&
      result.cardStatusLabel !== undefined &&
      ev.platform !== 'web'
    ) {
      // U-079 / U-080: Preserve 1-line summary + target channel + Beijing time, and sync ALL mirror cards!
      let originalSummary: string | undefined;
      let targetChannelId: string | undefined;
      const mirrorTargets: Array<{
        readonly platform: ChannelPlatform;
        readonly externalChannelId: string;
        readonly externalMessageId: string;
      }> = [
        {
          platform: ev.platform,
          externalChannelId: ev.externalChannelId,
          externalMessageId: ev.externalMessageId,
        },
      ];

      try {
        const inspected = await this.client.outboxInspect({ limit: 100 });
        const clickedRow = inspected.entries.find(
          (e) =>
            e.externalMessageId === ev.externalMessageId &&
            (e.channelId === `${ev.platform}:${ev.externalChannelId}` ||
              e.channelId?.endsWith(`:${ev.externalChannelId}`) === true),
        );
        if (clickedRow !== undefined) {
          const parsedRow = parseOutboundPayload(clickedRow);
          if (parsedRow !== null) {
            const firstLine = (parsedRow.summary ?? parsedRow.title ?? parsedRow.body)
              .split(/\r?\n/)[0]
              ?.trim();
            if (firstLine !== undefined && firstLine.length > 0) {
              originalSummary = firstLine.slice(0, 140);
            }
          }
          const matchingAsk =
            result.askRef !== undefined
              ? inspected.pendingAsks.find((a) => a.askRef === result.askRef)
              : undefined;
          if (matchingAsk?.targetChannelId !== undefined && matchingAsk.targetChannelId !== null) {
            targetChannelId = matchingAsk.targetChannelId;
          }
          // Find any mirror cards sharing the same upsertKey or askRef across channels (e.g. DM + Hub)
          const matchUpsertKey = clickedRow.upsertKey;
          for (const sibling of inspected.entries) {
            if (sibling.externalMessageId === null || sibling.channelId === null) continue;
            const parsedCh = parseCanonicalChannelId(sibling.channelId);
            if (parsedCh === null || parsedCh.platform === 'web') continue;
            const sameKey =
              (matchUpsertKey !== null &&
                matchUpsertKey !== undefined &&
                sibling.upsertKey === matchUpsertKey) ||
              (result.askRef !== undefined &&
                sibling.kind === 'approval_card' &&
                sibling.payloadJson.includes(result.askRef));
            if (!sameKey) continue;
            if (
              !mirrorTargets.some(
                (t) =>
                  t.externalChannelId === parsedCh.externalId &&
                  t.externalMessageId === sibling.externalMessageId,
              )
            ) {
              mirrorTargets.push({
                platform: parsedCh.platform,
                externalChannelId: parsedCh.externalId,
                externalMessageId: sibling.externalMessageId,
              });
            }
          }
        }
      } catch {
        // best-effort summary/mirror lookup
      }

      const resolvedAt = Date.now();
      for (const target of mirrorTargets) {
        if (this.shadowPlatforms.has(target.platform)) {
          continue;
        }
        const plugin = this.registry.get(target.platform);
        if (plugin?.updateMessage !== undefined) {
          await plugin
            .updateMessage(
              {
                externalChannelId: target.externalChannelId,
                externalMessageId: target.externalMessageId,
              },
              {
                statusLabel: result.cardStatusLabel,
                body: result.summary,
                ...(originalSummary !== undefined ? { summary: originalSummary } : {}),
                ...(targetChannelId !== undefined ? { targetChannelId } : {}),
                resolvedAt,
                cardTone: 'blue',
                resolved: true,
              },
              signal,
            )
            .catch(() => undefined);
        }
      }
    }

    return result;
  }
}
