import type { Effect, GrantScope, PartyId } from '@sheepdog/kernel';
import { sha256Hex } from './sha256.js';

function compareCodePoint(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value === 'boolean' || typeof value === 'number') {
    return JSON.stringify(value);
  }
  if (typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? 'null' : canonicalJson(item))).join(',')}]`;
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value)
      .filter(([, v]) => v !== undefined)
      .sort(([ka], [kb]) => compareCodePoint(ka, kb));
    const parts = entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`);
    return `{${parts.join(',')}}`;
  }
  return 'null';
}

export function canonicalDigestHex(value: unknown): string {
  return sha256Hex(canonicalJson(value));
}

export function canonicalDigest16(value: unknown): string {
  return canonicalDigestHex(value).slice(0, 16);
}

export interface CanonicalStandingGrantInput {
  readonly effect: Effect;
  readonly scope: GrantScope;
  readonly validFrom?: number;
  readonly validUntil?: number;
  readonly grantedBy: PartyId;
}

/**
 * Produces a deterministic canonical key for a standing profile grant so set-like arrays
 * (`tags`, `actor`, `requester`) normalize identically regardless of YAML declaration order.
 */
export function canonicalStandingGrantKey(grant: CanonicalStandingGrantInput): string {
  const normalizedScope = {
    tags: [...grant.scope.tags].sort(compareCodePoint),
    ...(grant.scope.resource !== undefined ? { resource: grant.scope.resource } : {}),
    ...(grant.scope.actor !== undefined
      ? { actor: [...grant.scope.actor].sort(compareCodePoint) }
      : {}),
    ...(grant.scope.requester !== undefined
      ? { requester: [...grant.scope.requester].sort(compareCodePoint) }
      : {}),
    ...(grant.scope.itemId !== undefined ? { itemId: grant.scope.itemId } : {}),
  };

  return canonicalJson({
    kind: 'standing',
    origin: 'profile',
    effect: grant.effect,
    scope: normalizedScope,
    ...(grant.validFrom !== undefined ? { validFrom: grant.validFrom } : {}),
    ...(grant.validUntil !== undefined ? { validUntil: grant.validUntil } : {}),
    grantedBy: grant.grantedBy,
  });
}

export function standingGrantHash16(grant: CanonicalStandingGrantInput): string {
  return sha256Hex(canonicalStandingGrantKey(grant)).slice(0, 16);
}
