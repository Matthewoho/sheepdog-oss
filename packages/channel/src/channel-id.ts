export type ChannelPlatform = 'web' | 'slack' | 'telegram' | 'lark';

export type ChannelAudienceKind = 'dm' | 'group' | 'topic_group' | 'internal' | 'other';

export interface ParsedCanonicalChannelId {
  readonly platform: ChannelPlatform;
  readonly externalId: string;
  readonly canonical: string;
}

const PLATFORM_ID_PATTERNS: Readonly<Record<ChannelPlatform, RegExp>> = {
  web: /^[a-z0-9_-]{1,64}$/,
  slack: /^[CDG][A-Z0-9]{4,32}$/,
  telegram: /^-?\d{1,24}$/,
  lark: /^oc_[A-Za-z0-9_-]{4,64}$/,
};

export function isChannelPlatform(raw: string): raw is ChannelPlatform {
  return raw === 'web' || raw === 'slack' || raw === 'telegram' || raw === 'lark';
}

/**
 * Parses and strictly validates canonical `<platform>:<externalId>` channel identifiers.
 * Rejects `@username`, `#channel`, user IDs, whitespace, or case variants.
 */
export function parseCanonicalChannelId(channelId: string): ParsedCanonicalChannelId | null {
  const colonIdx = channelId.indexOf(':');
  if (colonIdx <= 0) {
    return null;
  }
  const platformRaw = channelId.slice(0, colonIdx);
  const externalId = channelId.slice(colonIdx + 1);
  if (!isChannelPlatform(platformRaw)) {
    return null;
  }
  const pattern = PLATFORM_ID_PATTERNS[platformRaw];
  if (!pattern.test(externalId)) {
    return null;
  }
  return {
    platform: platformRaw,
    externalId,
    canonical: `${platformRaw}:${externalId}`,
  };
}

export function isValidCanonicalChannelId(channelId: string): boolean {
  return parseCanonicalChannelId(channelId) !== null;
}

export function formatCanonicalChannelId(platform: ChannelPlatform, externalId: string): string {
  const parsed = parseCanonicalChannelId(`${platform}:${externalId}`);
  if (parsed === null) {
    throw new Error(`Invalid external channel id '${externalId}' for platform '${platform}'`);
  }
  return parsed.canonical;
}
