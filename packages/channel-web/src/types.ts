import type { ChannelActionButton, SheepdogLocale } from '@sheepdog/channel';

export interface WebOutboxItemView {
  readonly outboxId: string;
  readonly origin: 'judged' | 'system_notice';
  readonly kind: 'ask' | 'report' | 'reply' | 'approval_card' | 'notice';
  readonly channelId: string | null;
  readonly status:
    | 'staged'
    | 'pending'
    | 'sending'
    | 'sent'
    | 'shadow_suppressed'
    | 'ambiguous'
    | 'failed_permanent'
    | 'quarantined_legacy'
    | 'audience_drifted';
  readonly itemId: string | null;
  readonly partyId: string;
  readonly body: string;
  readonly lastError: string | null;
  readonly externalMessageId: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface WebPendingAskView {
  readonly askRef: string;
  readonly askKind: 'tool_call' | 'say_submit';
  readonly partyId: string;
  readonly itemId: string | null;
  readonly status:
    | 'open'
    | 'approved_ticket'
    | 'executing'
    | 'approved_completed'
    | 'approved_but_blocked'
    | 'denied'
    | 'expired';
  readonly truncatedForExternal: boolean;
  readonly previewText: string;
  readonly fullText: string;
  readonly allowedTags: readonly string[];
  readonly targetChannelId: string | null;
  readonly resolutionSummary: string | null;
  readonly resolvedBy: string | null;
  readonly expiresAt: number;
  readonly createdAt: number;
  readonly actionButtons: readonly ChannelActionButton[];
}

export interface WebItemSummaryView {
  readonly id: string;
  readonly title: string;
  readonly responsible?: string;
  readonly phase: 'active' | 'quiescent' | 'closed';
  readonly stopped: boolean;
  readonly openObligations: number;
  readonly signalCount?: number;
  readonly updatedAt: number;
}

export interface WebSessionSummaryView {
  readonly hostSessionRef: string;
  readonly partyId: string;
  readonly hostKind: string;
  readonly sessionRole: 'main' | 'lamb';
  readonly lifecycle: 'standing' | 'oneshot';
  readonly status: 'open' | 'closed';
  readonly activeDeliveryId: string | null;
  readonly activeDeliveryStatus: string | null;
  readonly activeItemId: string | null;
  readonly queuedDeliveries: number;
  readonly updatedAt: number;
}

export interface WebDeliveryTimelineView {
  readonly deliveryId: string;
  readonly targetParty: string;
  readonly itemId: string | null;
  readonly status: string;
  readonly priority: 'normal' | 'owner_urgent';
  readonly attempt: number;
  readonly createdAt: number;
}

export interface WebLoopSummaryView {
  readonly loopId: string;
  readonly name: string;
  readonly autonomy: 'shadow' | 'supervised' | 'autonomous';
  readonly paused: boolean;
  readonly pauseReason: string | null;
  readonly hashApproved: boolean;
  readonly activeItemsCount: number;
  readonly lastRunAt: number | null;
}

export interface WebOpsSummaryView {
  readonly registeredPlatforms: readonly string[];
  readonly openSessionsCount: number;
  readonly activeItemsCount: number;
  readonly pendingDeliveriesCount: number;
  readonly openObligationsCount: number;
  readonly openAsksCount: number;
}

export interface WebWorkbenchState {
  readonly seq: number;
  readonly locale?: SheepdogLocale;
  readonly shadowMode: boolean;
  readonly ownerPartyId: string;
  readonly daemonHealthy: boolean;
  readonly items: readonly WebItemSummaryView[];
  readonly pendingAsks: readonly WebPendingAskView[];
  readonly outboxEntries: readonly WebOutboxItemView[];
  readonly outboxCounts: Readonly<Record<string, number>>;
  readonly sessions?: readonly WebSessionSummaryView[];
  readonly deliveries?: readonly WebDeliveryTimelineView[];
  readonly loops?: readonly WebLoopSummaryView[];
  readonly ops?: WebOpsSummaryView;
}

export interface WebActionResponse {
  readonly ok: boolean;
  readonly outcome: string;
  readonly summary: string;
  readonly askRef?: string;
  readonly newOutboxId?: string;
}

export interface WebResolveOutboxInput {
  readonly outboxId: string;
  readonly resolution: 'confirm_sent' | 'abandon' | 'force_resend' | 'release_quarantine';
  readonly note?: string;
}

/**
 * Narrow RPC-backed interface decoupling `@sheepdog/channel-web` from `@sheepdog/daemon`,
 * `@sheepdog/client`, and SQLite stores (Spec 006 §3.6).
 */
export interface WebWorkbenchBackend {
  getState(): Promise<WebWorkbenchState>;
  executeAction(tokenId: string): Promise<WebActionResponse>;
  resolveOutbox(input: WebResolveOutboxInput): Promise<{ readonly ok: boolean; readonly status: string }>;
  stopItem(itemId: string): Promise<{ readonly ok: boolean; readonly summary: string }>;
  sendOwnerMessage(body: string, channelId: string): Promise<{ readonly ok: boolean; readonly sourceId: string }>;
  /** Optional daemon-backed single-use code redemption for `sd2 web-link` (Spec 007 P0-A). */
  redeemBootstrapCode?(code: string): Promise<boolean>;
}
