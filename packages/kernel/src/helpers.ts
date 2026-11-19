import { getById, hasId } from './records.js';
import type {
  Actor,
  Decision,
  Effect,
  Event,
  Rejection,
  RejectionCode,
  Role,
  State,
} from './schemas.js';

export function assertNever(value: never): never {
  throw new Error(`Unhandled discriminated union variant: ${JSON.stringify(value)}`);
}

/** Deterministic UTF-16 code-unit comparison avoiding locale sensitivity. */
export function compareIds(a: string, b: string): number {
  if (a < b) {
    return -1;
  }
  if (a > b) {
    return 1;
  }
  return 0;
}

export function ok(events: Event[]): Decision {
  return { ok: true, events };
}

export function reject(
  code: RejectionCode,
  message: string,
  details?: Record<string, unknown>,
): Decision {
  return {
    ok: false,
    rejection: {
      code,
      message,
      ...(details !== undefined ? { details } : {}),
    },
  };
}

export function rejection(
  code: RejectionCode,
  message: string,
  details?: Record<string, unknown>,
): Rejection {
  return {
    code,
    message,
    ...(details !== undefined ? { details } : {}),
  };
}

export function hasRole(state: State, actor: Actor, role: Role): boolean {
  if (actor === 'system') {
    return false;
  }
  const party = getById(state.parties, actor);
  if (party === undefined) {
    return false;
  }
  return party.roles.includes(role);
}

export function checkPartyExists(state: State, partyId: string, label: string): Rejection | null {
  if (!hasId(state.parties, partyId)) {
    return rejection('not_found', `${label} '${partyId}' is not registered`, {
      partyId,
      field: label,
    });
  }
  return null;
}

export function checkActorExists(state: State, actor: Actor): Rejection | null {
  if (actor === 'system') {
    return null;
  }
  return checkPartyExists(state, actor, 'actor');
}

export function checkExpectedRev(
  expectedRev: number | undefined,
  currentRev: number,
  targetLabel: string,
): Rejection | null {
  if (expectedRev !== undefined && expectedRev !== currentRev) {
    return rejection(
      'stale',
      `${targetLabel} revision mismatch: expected ${String(expectedRev)}, actual ${String(currentRev)}`,
      { expectedRev, actualRev: currentRev },
    );
  }
  return null;
}

export function effectRank(effect: Effect): number {
  switch (effect) {
    case 'allow':
      return 0;
    case 'allow_report':
      return 1;
    case 'ask':
      return 2;
    case 'deny':
      return 3;
    default:
      return assertNever(effect);
  }
}

export function strictestEffect(a: Effect, b: Effect): Effect {
  return effectRank(a) >= effectRank(b) ? a : b;
}

export function loosestEffect(a: Effect, b: Effect): Effect {
  return effectRank(a) <= effectRank(b) ? a : b;
}

export function uniqueSortedStrings(values: readonly string[]): string[] {
  return Array.from(new Set(values)).sort(compareIds);
}
