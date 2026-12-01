import type { ChannelAudienceKind, ChannelPlatform } from './channel-id.js';

export interface ChannelCapabilities {
  readonly interactiveCards: boolean;
  readonly inPlaceCardUpdate: boolean;
  readonly threads: boolean;
  readonly reactions: boolean;
  readonly supportsEdit: boolean;
  readonly supportsRedact: boolean;
  /**
   * Server-side deduplication window in milliseconds (`0` when platform has no native dedup key,
   * e.g. Slack/Telegram; `3_000_000` for Lark `uuid` 50m safety margin; `Number.MAX_SAFE_INTEGER` for Web).
   */
  readonly idempotencyWindowMs: number;
  readonly maxMessageChars: number;
  readonly maxCallbackBytes: number;
}

export interface ChannelActionButton {
  readonly tokenId: string;
  readonly actionKind: 'approve' | 'deny' | 'stop' | 'option' | 'loop_promote' | 'loop_pause' | 'done';
  readonly label: string;
  readonly optionId?: string;
  readonly targetKind?: 'pending_ask' | 'outbox_option' | 'loop' | 'item';
  readonly targetRef?: string;
}

export interface ChannelSignalAttachment {
  readonly id: string;
  readonly mimeType: string;
  readonly bytes: number;
  readonly localPath?: string;
  readonly name?: string;
}

export interface ChannelReactionOp {
  readonly action: 'add' | 'remove';
  readonly emoji: string;
  readonly targetMessageTs: string;
  readonly identityMode?: 'bot' | 'user';
  readonly reactionId?: string;
}

export interface ChannelReactionOptions {
  readonly identityMode?: 'bot' | 'user';
  readonly reactionId?: string;
}

export interface OutboundMessage {
  readonly outboxId: string;
  readonly kind: 'ask' | 'report' | 'reply' | 'approval_card' | 'notice';
  readonly channelId: string;
  readonly externalChannelId: string;
  readonly idempotencyKey: string;
  readonly identityMode?: 'auto' | 'bot' | 'user';
  readonly upsertKey?: string | null;
  readonly existingExternalMessageId?: string | null;
  readonly pinInChannel?: boolean;
  readonly replyBroadcast?: boolean;
  readonly reactionOp?: ChannelReactionOp;
  readonly startCard?: boolean;
  readonly cardTone?: 'amber' | 'blue' | 'neutral';
  readonly clearActions?: boolean;
  readonly title?: string;
  readonly summary?: string;
  readonly body: string;
  readonly cardSpec?: Record<string, unknown>;
  readonly notice?: string;
  readonly tags?: readonly string[];
  readonly askRef?: string;
  readonly askKind?: 'tool_call' | 'say_submit';
  readonly partyId?: string;
  readonly targetChannelId?: string;
  readonly audienceLabel?: string;
  readonly itemId?: string | null;
  readonly replyToExternalId?: string;
  readonly threadExternalId?: string;
  readonly actionButtons?: readonly ChannelActionButton[];
}

export interface ChannelSendResult {
  readonly externalChannelId: string;
  readonly externalMessageId: string;
  readonly externalThreadId?: string;
  readonly degradedToPlainText?: boolean;
}

export interface ChannelMessageRef {
  readonly externalChannelId: string;
  readonly externalMessageId: string;
  readonly externalThreadId?: string;
}

export interface ChannelCardUpdate {
  readonly statusLabel: string;
  readonly body: string;
  readonly title?: string;
  readonly summary?: string;
  readonly targetChannelId?: string;
  readonly resolvedAt?: number;
  readonly cardTone?: 'amber' | 'blue' | 'neutral';
  readonly resolved?: boolean;
  readonly pinInChannel?: boolean;
  readonly actionButtons?: readonly ChannelActionButton[];
}

export type ChannelSendErrorKind =
  | 'retryable_pre_send'
  | 'rate_limited'
  | 'auth_paused'
  | 'permanent'
  | 'ambiguous';

export class ChannelDeliveryError extends Error {
  readonly errorKind: ChannelSendErrorKind;
  readonly retryAfterMs?: number;

  constructor(
    errorKind: ChannelSendErrorKind,
    message: string,
    retryAfterMs?: number,
  ) {
    super(message);
    this.name = 'ChannelDeliveryError';
    this.errorKind = errorKind;
    if (retryAfterMs !== undefined) {
      this.retryAfterMs = retryAfterMs;
    }
  }
}

export interface ChannelAudienceFact {
  readonly channelId: string;
  readonly channelKind: ChannelAudienceKind;
  readonly hasExternalOrg: boolean;
  readonly memberCount: number;
  readonly ownerOnly?: boolean;
  readonly isOwnerBotDm?: boolean;
  readonly checkedWithTokenKind?: 'bot' | 'user';
  readonly observedAt: number;
  readonly ttlMs: number;
}

export type ChannelInboundEvent =
  | {
      readonly type: 'message_upsert';
      readonly platform: ChannelPlatform;
      readonly sourceId: string;
      readonly channelId: string;
      readonly channelKind: ChannelAudienceKind;
      readonly dmPeer?: 'self_bot' | 'other';
      readonly senderRef: string;
      readonly senderKind: 'human' | 'bot' | 'service' | 'unknown';
      readonly isSelfBot: boolean;
      readonly sentAt: number;
      readonly body: string;
      readonly contentType?: 'text' | 'rich' | 'card' | 'file' | 'media' | 'reaction' | 'click' | 'other';
      readonly mentions?: readonly string[];
      readonly attachments?: readonly ChannelSignalAttachment[];
      readonly threadExternalId?: string;
      readonly rootExternalId?: string;
      readonly replyToExternalId?: string;
    }
  | {
      readonly type: 'message_revise';
      readonly platform: ChannelPlatform;
      readonly sourceId: string;
      readonly channelId: string;
      readonly channelKind: ChannelAudienceKind;
      readonly senderRef: string;
      readonly isSelfBot: boolean;
      readonly revisedAt: number;
      /** Optional platform sub-millisecond revision order key (e.g. raw Slack microsecond `ts`). */
      readonly sourceOrderKey?: string;
      readonly body: string;
    }
  | {
      readonly type: 'message_redact';
      readonly platform: ChannelPlatform;
      readonly sourceId: string;
      readonly channelId: string;
      readonly redactedAt: number;
      readonly reason: 'source_deleted' | 'recalled_at_source' | 'owner_request' | 'policy_scrub';
    }
  | {
      readonly type: 'reaction_added';
      readonly platform: ChannelPlatform;
      readonly sourceId: string;
      readonly channelId: string;
      readonly channelKind: ChannelAudienceKind;
      readonly dmPeer?: 'self_bot' | 'other';
      readonly senderRef: string;
      readonly reaction: string;
      readonly targetMessageId: string;
      readonly reactedAt: number;
    }
  | {
      readonly type: 'action_callback';
      readonly platform: ChannelPlatform;
      readonly callbackId: string;
      readonly tokenId: string;
      readonly senderSource: ChannelPlatform;
      readonly senderRef: string;
      readonly externalChannelId: string;
      readonly externalMessageId: string;
      readonly clickedAt: number;
      readonly respondEphemeral?: (message: string) => Promise<void>;
    }
  | {
      readonly type: 'audience_changed';
      readonly platform: ChannelPlatform;
      readonly channelId: string;
      readonly observedAt: number;
    };

export interface ChannelInboundSink {
  /**
   * Must persist/commit the event durably BEFORE resolving, so callers can safely
   * send platform ACKs (Slack envelope_id, Lark 3s frame, Telegram offset) right after await.
   */
  onEvent(event: ChannelInboundEvent): Promise<void>;
  /** Called if a fatal competing-consumer error occurs (e.g. Slack num_connections > 1 or Telegram 409). */
  onCompetingConsumer(platform: ChannelPlatform, reason: string): void;
}

export interface ChannelProbeResult {
  readonly ok: boolean;
  readonly platform: ChannelPlatform;
  readonly selfBotId?: string;
  readonly details: string;
  readonly competingConsumerDetected?: boolean;
}

export interface ChannelPlugin {
  readonly platform: ChannelPlatform;
  readonly capabilities: ChannelCapabilities;
  probe(signal?: AbortSignal): Promise<ChannelProbeResult>;
  startInbound?(sink: ChannelInboundSink, signal: AbortSignal): Promise<void>;
  stopInbound?(): Promise<void>;
  send(message: OutboundMessage, signal?: AbortSignal): Promise<ChannelSendResult>;
  updateMessage?(
    ref: ChannelMessageRef,
    update: ChannelCardUpdate,
    signal?: AbortSignal,
  ): Promise<void>;
  addReaction?(
    ref: ChannelMessageRef,
    emoji: string,
    signal?: AbortSignal,
    options?: ChannelReactionOptions,
  ): Promise<string | void>;
  removeReaction?(
    ref: ChannelMessageRef,
    emoji: string,
    signal?: AbortSignal,
    reactionId?: string,
    options?: ChannelReactionOptions,
  ): Promise<void>;
  pinMessage?(
    ref: ChannelMessageRef,
    signal?: AbortSignal,
  ): Promise<void>;
  /** Returns true when a pinned/upserted card is near platform PATCH expiry and should be sent fresh + re-pinned. */
  shouldRenewPinnedMessage?(createdAtMs: number, nowMs?: number): boolean;
  resolveOwnerBotDm?(signal?: AbortSignal): Promise<ChannelAudienceFact | null>;
  fetchAudience?(
    channelId: string,
    signal?: AbortSignal,
  ): Promise<ChannelAudienceFact | null>;
}

export function renderShadowPreview(message: OutboundMessage): string {
  const buttons =
    message.actionButtons !== undefined && message.actionButtons.length > 0
      ? ` [buttons: ${message.actionButtons.map((b) => `${b.actionKind}:${b.label}`).join(', ')}]`
      : '';
  const head = message.title ?? message.summary ?? message.kind;
  return `[SHADOW ${message.channelId}] (${head})${buttons} ${message.body}`.slice(0, 1500);
}
