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
  readonly redactor?: SecretRedactor;
  readonly pollIntervalMs?: number;
  readonly eventWaitMs?: number;
  readonly onDelivered?: (entry: OutboxClaimedEntry) => void;
  readonly onShadowSuppressed?: (entry: OutboxClaimedEntry, preview: string) => void;
  readonly onError?: (err: string) => void;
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
  const titleVal: unknown = Reflect.get(parsed, 'title');
  const summaryVal: unknown = Reflect.get(parsed, 'summary');
  const noticeVal: unknown = Reflect.get(parsed, 'notice');
  const askRefVal: unknown = Reflect.get(parsed, 'askRef');
  const tagsVal: unknown = Reflect.get(parsed, 'tags');
  const replyToVal: unknown = Reflect.get(parsed, 'replyToExternalId');
  const threadVal: unknown = Reflect.get(parsed, 'threadExternalId');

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

  return {
    outboxId: entry.outboxId,
    kind: entry.kind,
    channelId: parsedCh.canonical,
    externalChannelId: parsedCh.externalId,
    idempotencyKey: entry.idempotencyKey,
    ...(typeof titleVal === 'string' ? { title: titleVal } : {}),
    ...(typeof summaryVal === 'string' ? { summary: summaryVal } : {}),
    body,
    ...(typeof noticeVal === 'string' ? { notice: noticeVal } : {}),
    ...(tags !== undefined ? { tags } : {}),
    ...(typeof askRefVal === 'string' ? { askRef: askRefVal } : {}),
    itemId: entry.itemId,
    ...(typeof replyToVal === 'string' ? { replyToExternalId: replyToVal } : {}),
    ...(typeof threadVal === 'string' ? { threadExternalId: threadVal } : {}),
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
  private readonly inFlight = new Set<Promise<void>>();
  private readonly pausedUntil = new Map<ChannelPlatform, number>();
  private readonly audienceRefreshBackoffUntil = new Map<string, number>();

  constructor(options: OutboxDispatcherOptions) {
    this.workerId = options.workerId;
    this.client = options.client;
    this.registry = options.registry;
    this.shadowMode = options.shadowMode;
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
    if (activePrefixes.length === 0) {
      return 0;
    }

    const claimRes = await this.client.outboxClaim({
      epoch: this.epoch,
      channelPrefixes: activePrefixes,
      limit: 20,
    });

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
        }
      } catch (err) {
        this.audienceRefreshBackoffUntil.set(chId, Date.now() + 10_000);
        this.onError?.(`audience_refresh_failed(${chId}): ${this.redactor.redactError(err)}`);
      }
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

    // Spec 006 E4 / M10: Under --shadow, external channels are ALWAYS suppressed without network call!
    if (this.shadowMode && parsedCh.platform !== 'web') {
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
      const sent = await plugin.send(msg, signal);
      await this.client.outboxAck({
        outboxId: entry.outboxId,
        epoch: this.epoch,
        externalChannelId: sent.externalChannelId,
        externalMessageId: sent.externalMessageId,
        ...(sent.externalThreadId !== undefined
          ? { externalThreadId: sent.externalThreadId }
          : {}),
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
        if (count > 0) {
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

  constructor(options: {
    readonly client: SheepdogClient;
    readonly registry: ChannelRegistry;
    readonly shadowMode: boolean;
  }) {
    this.client = options.client;
    this.registry = options.registry;
    this.shadowMode = options.shadowMode;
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
      const plugin = this.registry.get(ev.platform);
      if (plugin?.updateMessage !== undefined) {
        await plugin
          .updateMessage(
            {
              externalChannelId: ev.externalChannelId,
              externalMessageId: ev.externalMessageId,
            },
            {
              statusLabel: result.cardStatusLabel,
              body: result.summary,
              resolved: true,
            },
            signal,
          )
          .catch(() => undefined);
      }
    }

    return result;
  }
}
