import { expect } from 'vitest';
import {
  decide,
  evolve,
  initialState,
  type Command,
  type Decision,
  type Event,
  type PolicyParams,
  type State,
} from '../src/index.js';

export const DEFAULT_POLICY_PARAMS: PolicyParams = {
  archiveAfterMs: 10_000,
  reopenWindowMs: 5_000,
  defaultClaimWindowMs: 3_000,
};

export function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    Object.freeze(value);
    for (const key of Object.keys(value)) {
      const prop = (value as Record<string, unknown>)[key];
      if (prop !== null && typeof prop === 'object' && !Object.isFrozen(prop)) {
        deepFreeze(prop);
      }
    }
  }
  return value;
}

export function findEvents<TType extends Event['type']>(
  events: readonly Event[],
  type: TType,
): Array<Extract<Event, { type: TType }>> {
  const out: Array<Extract<Event, { type: TType }>> = [];
  for (const ev of events) {
    if (ev.type === type) {
      out.push(ev as Extract<Event, { type: TType }>);
    }
  }
  return out;
}

export function applyCommand(
  state: State,
  command: Command,
): { state: State; events: Event[] } {
  const decision = decide(deepFreeze(state), deepFreeze(command));
  expect(
    decision.ok,
    decision.ok ? '' : `Unexpected rejection: ${decision.rejection.code} - ${decision.rejection.message}`,
  ).toBe(true);
  if (!decision.ok) {
    throw new Error(`Command failed: ${decision.rejection.code}`);
  }
  let next = state;
  for (const ev of decision.events) {
    next = evolve(next, ev);
  }
  return { state: next, events: decision.events };
}

export function rejectCommand(
  state: State,
  command: Command,
): Extract<Decision, { ok: false }>['rejection'] {
  const decision = decide(deepFreeze(state), deepFreeze(command));
  expect(decision.ok).toBe(false);
  if (decision.ok) {
    throw new Error(`Expected command '${command.type}' to be rejected, but it succeeded`);
  }
  return decision.rejection;
}

export function setupBaseState(): State {
  let state = initialState();
  state = applyCommand(state, {
    id: 'init-policy',
    type: 'policy.apply',
    actor: 'system',
    at: 0,
    payload: {
      version: 'v1',
      params: DEFAULT_POLICY_PARAMS,
    },
  }).state;

  const parties: Array<{
    partyId: string;
    kind: 'seat' | 'ephemeral' | 'external';
    roles: Array<'owner' | 'triage'>;
  }> = [
    { partyId: 'owner1', kind: 'seat', roles: ['owner'] },
    { partyId: 'triage1', kind: 'seat', roles: ['triage'] },
    { partyId: 'seatA', kind: 'seat', roles: [] },
    { partyId: 'seatB', kind: 'seat', roles: [] },
    { partyId: 'temp1', kind: 'ephemeral', roles: [] },
    { partyId: 'ext1', kind: 'external', roles: [] },
  ];

  for (const p of parties) {
    state = applyCommand(state, {
      id: `init-party-${p.partyId}`,
      type: 'party.register',
      actor: 'system',
      at: 0,
      payload: p,
    }).state;
  }

  return state;
}
