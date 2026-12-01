import type { SheepdogClient } from '@sheepdog/client';
import {
  parseCanonicalChannelId,
  type ChannelAudienceFact,
  type ChannelPlatform,
  type ChannelPlugin,
  type ChannelProbeResult,
} from '../index.js';

export class ChannelRegistry {
  private readonly plugins = new Map<ChannelPlatform, ChannelPlugin>();

  register(plugin: ChannelPlugin): void {
    if (this.plugins.has(plugin.platform)) {
      throw new Error(`Channel plugin for platform '${plugin.platform}' is already registered`);
    }
    this.plugins.set(plugin.platform, plugin);
  }

  get(platform: ChannelPlatform): ChannelPlugin | undefined {
    return this.plugins.get(platform);
  }

  list(): readonly ChannelPlugin[] {
    return Array.from(this.plugins.values());
  }

  resolveForChannelId(channelId: string): {
    readonly plugin: ChannelPlugin;
    readonly externalChannelId: string;
  } | null {
    const parsed = parseCanonicalChannelId(channelId);
    if (parsed === null) {
      return null;
    }
    const plugin = this.plugins.get(parsed.platform);
    if (plugin === undefined) {
      return null;
    }
    return {
      plugin,
      externalChannelId: parsed.externalId,
    };
  }

  async probeAll(signal?: AbortSignal): Promise<readonly ChannelProbeResult[]> {
    const results: ChannelProbeResult[] = [];
    for (const plugin of this.plugins.values()) {
      results.push(await plugin.probe(signal));
    }
    return results;
  }

  async refreshAudience(
    channelId: string,
    client: SheepdogClient,
    signal?: AbortSignal,
  ): Promise<ChannelAudienceFact | null> {
    const resolved = this.resolveForChannelId(channelId);
    if (resolved === null || resolved.plugin.fetchAudience === undefined) {
      return null;
    }
    let fact: ChannelAudienceFact | null;
    try {
      fact = await resolved.plugin.fetchAudience(channelId, signal);
    } catch (err) {
      if (typeof client.audienceInvalidate === 'function') {
        await client.audienceInvalidate(channelId, Date.now()).catch(() => undefined);
      }
      throw err;
    }
    if (fact === null) {
      if (typeof client.audienceInvalidate === 'function') {
        await client.audienceInvalidate(channelId, Date.now());
      }
      return null;
    }
    await client.audienceUpsert({
      channelId: fact.channelId,
      channelKind: fact.channelKind,
      hasExternalOrg: fact.hasExternalOrg,
      memberCount: fact.memberCount,
      ...(fact.ownerOnly !== undefined ? { ownerOnly: fact.ownerOnly } : {}),
      ...(fact.isOwnerBotDm !== undefined ? { isOwnerBotDm: fact.isOwnerBotDm } : {}),
      ...(fact.checkedWithTokenKind !== undefined
        ? { checkedWithTokenKind: fact.checkedWithTokenKind }
        : {}),
      observedAt: fact.observedAt,
      ttlMs: fact.ttlMs,
    });
    return fact;
  }
}
