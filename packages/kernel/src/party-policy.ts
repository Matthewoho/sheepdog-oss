import { checkActorExists, checkExpectedRev, hasRole, ok, reject } from './helpers.js';
import { getById, hasId, valuesOf } from './records.js';
import type { Command, Decision, Role, State } from './schemas.js';

function sameRoleSet(a: readonly Role[], b: readonly Role[]): boolean {
  if (a.length !== b.length) {
    return false;
  }
  const setA = new Set(a);
  for (const r of b) {
    if (!setA.has(r)) {
      return false;
    }
  }
  return true;
}

export function handlePolicyApply(
  _state: State,
  cmd: Extract<Command, { type: 'policy.apply' }>,
): Decision {
  if (cmd.actor !== 'system') {
    return reject('forbidden', "Only 'system' may apply policy");
  }
  return ok([
    {
      type: 'policy.applied',
      v: 1,
      at: cmd.at,
      causedBy: cmd.id,
      actor: cmd.actor,
      payload: {
        version: cmd.payload.version,
        params: {
          archiveAfterMs: cmd.payload.params.archiveAfterMs,
          reopenWindowMs: cmd.payload.params.reopenWindowMs,
          defaultClaimWindowMs: cmd.payload.params.defaultClaimWindowMs,
        },
      },
    },
  ]);
}

export function handlePartyRegister(
  state: State,
  cmd: Extract<Command, { type: 'party.register' }>,
): Decision {
  const actorMissing = checkActorExists(state, cmd.actor);
  if (actorMissing !== null) {
    return { ok: false, rejection: actorMissing };
  }

  if (cmd.actor !== 'system' && !hasRole(state, cmd.actor, 'owner')) {
    return reject('forbidden', "Only 'system' or an 'owner' party may register parties");
  }

  if (hasId(state.parties, cmd.payload.partyId)) {
    return reject('already_exists', `Party '${cmd.payload.partyId}' is already registered`, {
      partyId: cmd.payload.partyId,
    });
  }

  return ok([
    {
      type: 'party.registered',
      v: 1,
      at: cmd.at,
      causedBy: cmd.id,
      actor: cmd.actor,
      payload: {
        partyId: cmd.payload.partyId,
        kind: cmd.payload.kind,
        roles: [...cmd.payload.roles],
      },
    },
  ]);
}

export function handlePartySetRoles(
  state: State,
  cmd: Extract<Command, { type: 'party.setRoles' }>,
): Decision {
  const actorMissing = checkActorExists(state, cmd.actor);
  if (actorMissing !== null) {
    return { ok: false, rejection: actorMissing };
  }

  if (cmd.actor !== 'system' && !hasRole(state, cmd.actor, 'owner')) {
    return reject('forbidden', "Only 'system' or an 'owner' party may update party roles");
  }

  const party = getById(state.parties, cmd.payload.partyId);
  if (party === undefined) {
    return reject('not_found', `Party '${cmd.payload.partyId}' does not exist`, {
      partyId: cmd.payload.partyId,
    });
  }

  const stale = checkExpectedRev(cmd.expectedRev, party.rev, `Party '${party.id}'`);
  if (stale !== null) {
    return { ok: false, rejection: stale };
  }

  if (party.kind === 'external' && cmd.payload.roles.length > 0) {
    return reject('invalid_state', 'External parties cannot hold internal roles', {
      partyId: party.id,
    });
  }

  if (sameRoleSet(party.roles, cmd.payload.roles)) {
    return reject('invalid_state', `Party '${party.id}' roles are unchanged`, {
      partyId: party.id,
    });
  }

  const removingOwner =
    party.roles.includes('owner') && !cmd.payload.roles.includes('owner');
  if (removingOwner) {
    const otherOwners = valuesOf(state.parties).filter(
      (p) => p.id !== party.id && p.kind !== 'external' && p.roles.includes('owner'),
    );
    if (otherOwners.length === 0) {
      return reject(
        'invalid_state',
        "Cannot remove 'owner' role from the last remaining owner party",
        { partyId: party.id },
      );
    }
  }

  return ok([
    {
      type: 'party.rolesUpdated',
      v: 1,
      at: cmd.at,
      causedBy: cmd.id,
      actor: cmd.actor,
      payload: {
        partyId: party.id,
        roles: [...cmd.payload.roles],
      },
    },
  ]);
}
