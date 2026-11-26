import type {
  ChannelCapabilities,
  ChannelPlugin,
  ChannelProbeResult,
  ChannelSendResult,
  OutboundMessage,
} from '@sheepdog/channel';

export const WEB_CHANNEL_CAPABILITIES: ChannelCapabilities = {
  interactiveCards: true,
  inPlaceCardUpdate: true,
  threads: false,
  reactions: false,
  supportsEdit: false,
  supportsRedact: false,
  idempotencyWindowMs: Number.MAX_SAFE_INTEGER,
  maxMessageChars: 64_000,
  maxCallbackBytes: 256,
};

/**
 * Channel #0 (`web:*`) plugin: pure view over `outbox.db` + `ledger.db` (zero extra DB).
 * Sending to `web:*` immediately acks and pushes a lightweight invalidation ping to connected Web SSE streams.
 */
export function createWebChannelPlugin(onOutboxActivity?: (channelId: string) => void): ChannelPlugin {
  return {
    platform: 'web',
    capabilities: WEB_CHANNEL_CAPABILITIES,
    probe(): Promise<ChannelProbeResult> {
      return Promise.resolve({
        ok: true,
        platform: 'web',
        selfBotId: 'web:sheepdog',
        details: 'Local loopback Web workbench channel ready',
      });
    },
    send(message: OutboundMessage): Promise<ChannelSendResult> {
      onOutboxActivity?.(message.channelId);
      return Promise.resolve({
        externalChannelId: message.externalChannelId,
        externalMessageId: `web:${message.outboxId}`,
      });
    },
    updateMessage(ref): Promise<void> {
      onOutboxActivity?.(`web:${ref.externalChannelId}`);
      return Promise.resolve();
    },
    fetchAudience(channelId: string) {
      return Promise.resolve({
        channelId,
        channelKind: 'internal' as const,
        hasExternalOrg: false,
        memberCount: 1,
        observedAt: Date.now(),
        ttlMs: 3_600_000,
      });
    },
  };
}
