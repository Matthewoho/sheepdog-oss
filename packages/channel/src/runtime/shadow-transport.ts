import type {
  ChannelCapabilities,
  ChannelPlatform,
  ChannelPlugin,
  ChannelProbeResult,
  ChannelSendResult,
  OutboundMessage,
} from '../index.js';

export class ShadowModeBlockedError extends Error {
  readonly platform: ChannelPlatform;

  constructor(platform: ChannelPlatform, operation: string) {
    super(`Shadow mode hard-blocked external ${platform}.${operation} call`);
    this.name = 'ShadowModeBlockedError';
    this.platform = platform;
  }
}

/**
 * Shadow-mode stub plugin guaranteeing by construction (Spec 006 §1.1 / E4) that external
 * channels do NOT hold live outbound send transports when `--shadow` is active.
 */
export function createShadowBlockedPlugin(
  platform: Exclude<ChannelPlatform, 'web'>,
  capabilities: ChannelCapabilities,
): ChannelPlugin {
  return {
    platform,
    capabilities,
    probe(): Promise<ChannelProbeResult> {
      return Promise.resolve({
        ok: true,
        platform,
        details: 'Shadow mode active: external outbound transport not instantiated',
      });
    },
    send(_message: OutboundMessage): Promise<ChannelSendResult> {
      return Promise.reject(new ShadowModeBlockedError(platform, 'send'));
    },
    updateMessage(): Promise<void> {
      return Promise.reject(new ShadowModeBlockedError(platform, 'updateMessage'));
    },
    addReaction(): Promise<void> {
      return Promise.reject(new ShadowModeBlockedError(platform, 'addReaction'));
    },
    removeReaction(): Promise<void> {
      return Promise.reject(new ShadowModeBlockedError(platform, 'removeReaction'));
    },
  };
}
