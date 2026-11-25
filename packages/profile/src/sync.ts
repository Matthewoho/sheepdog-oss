import {
  decide,
  evolve,
  getParty,
  listGrants,
  type Command,
  type Event,
  type Grant,
  type Role,
  type State,
} from '@sheepdog/kernel';
import { canonicalStandingGrantKey, standingGrantHash16 } from './canonical.js';
import type { CompiledProfile } from './compile.js';
import type { StandingGrantRule } from './schema.js';

export type UnsentCommand = Command extends infer C
  ? C extends Command
    ? Omit<C, 'at'>
    : never
  : never;

export interface ProfileSyncError {
  readonly code: 'party_kind_mismatch';
  readonly partyId: string;
  readonly message: string;
}

export type ProfileSyncPlan =
  | {
      readonly ok: true;
      readonly commands: readonly UnsentCommand[];
    }
  | {
      readonly ok: false;
      readonly errors: readonly ProfileSyncError[];
    };

export type DryRunSyncResult =
  | {
      readonly ok: true;
      readonly commands: readonly UnsentCommand[];
      readonly events: readonly Event[];
      readonly nextState: State;
    }
  | {
      readonly ok: false;
      readonly errors: readonly string[];
    };

function sameRoleSet(a: readonly Role[], b: readonly Role[]): boolean {
  if (a.length !== b.length) return false;
  const setA = new Set(a);
  return b.every((r) => setA.has(r));
}

function isStrictGrantEffect(effect: StandingGrantRule['effect']): boolean {
  return effect === 'deny' || effect === 'ask';
}

function existingGrantKey(g: Grant): string {
  return canonicalStandingGrantKey({
    effect: g.effect,
    scope: g.scope,
    ...(g.validFrom !== undefined ? { validFrom: g.validFrom } : {}),
    ...(g.validUntil !== undefined ? { validUntil: g.validUntil } : {}),
    grantedBy: g.grantedBy,
  });
}

function desiredGrantKey(rule: StandingGrantRule, ownerPartyId: string): string {
  return canonicalStandingGrantKey({
    effect: rule.effect,
    scope: rule.scope,
    ...(rule.validFrom !== undefined ? { validFrom: rule.validFrom } : {}),
    ...(rule.validUntil !== undefined ? { validUntil: rule.validUntil } : {}),
    grantedBy: rule.grantedBy ?? ownerPartyId,
  });
}

function countPrefixGenerations(allGrants: readonly Grant[], prefix: string): number {
  let count = 0;
  for (const g of allGrants) {
    if (g.id.startsWith(prefix)) {
      count += 1;
    }
  }
  return count;
}

/**
 * Compiles an idempotent, A->B->A-safe, tighten-before-loosen command sequence to synchronize
 * a compiled profile into kernel `state`.
 *
 * Ordering guarantees:
 * - Empty kernel (`state.policy === null`): `policy.apply` first to unlock kernel, then parties, then strict grants, then permissive grants.
 * - Non-empty kernel:
 *   1. `party.register` (new) + `party.setRoles` (parties gaining roles — so new owners exist before `grant.issue`)
 *   2. `grant.issue` (`deny` / `ask` — tighten first!)
 *   3. `grant.revoke` (removed `origin: 'profile'` grants; never touches `origin: 'click'`)
 *   4. `grant.issue` (`allow` / `allow_report` — loosen after revocations)
 *   5. `party.setRoles` (parties losing roles — after new owners are active so last-owner invariant holds!)
 *   6. `policy.apply` (flip version/params last once all grants match)
 */
export function compileProfileSyncCommands(
  state: State,
  profile: CompiledProfile,
  basisSeq: number,
): ProfileSyncPlan {
  const errors: ProfileSyncError[] = [];
  const data = profile.data;
  const ownerPartyId = data.persona.ownerPartyId;

  // 1. Verify immutable party kinds before emitting any command
  for (const def of data.lexicon.parties) {
    const existing = getParty(state, def.id);
    if (existing !== undefined && existing.kind !== def.kind) {
      errors.push({
        code: 'party_kind_mismatch',
        partyId: def.id,
        message: `Party '${def.id}' already exists with kind '${existing.kind}', cannot change to '${def.kind}'`,
      });
    }
  }
  if (errors.length > 0) {
    return { ok: false, errors };
  }

  let stepIdx = 0;
  const nextCmdId = (): string => {
    const id = `prof:${String(basisSeq)}:${String(stepIdx)}`;
    stepIdx += 1;
    return id;
  };

  const commands: UnsentCommand[] = [];
  const isInitialBootstrap = state.policy === null;

  const needsPolicyApply =
    state.policy === null ||
    state.policy.version !== profile.version ||
    state.policy.params.archiveAfterMs !== data.kernelParams.archiveAfterMs ||
    state.policy.params.reopenWindowMs !== data.kernelParams.reopenWindowMs ||
    state.policy.params.defaultClaimWindowMs !== data.kernelParams.defaultClaimWindowMs;

  if (isInitialBootstrap && needsPolicyApply) {
    commands.push({
      id: nextCmdId(),
      type: 'policy.apply',
      actor: 'system',
      payload: {
        version: profile.version,
        params: {
          archiveAfterMs: data.kernelParams.archiveAfterMs,
          reopenWindowMs: data.kernelParams.reopenWindowMs,
          defaultClaimWindowMs: data.kernelParams.defaultClaimWindowMs,
        },
      },
    });
  }

  // Register new parties and split role changes into additive-first vs subtractive-last
  const roleUpdatesRemove: {
    readonly partyId: string;
    readonly roles: readonly Role[];
    readonly expectedRev: number;
  }[] = [];

  for (const def of data.lexicon.parties) {
    const existing = getParty(state, def.id);
    if (existing === undefined) {
      commands.push({
        id: nextCmdId(),
        type: 'party.register',
        actor: 'system',
        payload: {
          partyId: def.id,
          kind: def.kind,
          roles: [...def.roles],
        },
      });
    } else if (!sameRoleSet(existing.roles, def.roles)) {
      const existingSet = new Set(existing.roles);
      const desiredSet = new Set(def.roles);
      const addsAny = def.roles.some((r) => !existingSet.has(r));
      const removesAny = existing.roles.some((r) => !desiredSet.has(r));

      if (addsAny && !removesAny) {
        commands.push({
          id: nextCmdId(),
          type: 'party.setRoles',
          actor: 'system',
          expectedRev: existing.rev,
          payload: { partyId: def.id, roles: [...def.roles] },
        });
      } else if (addsAny && removesAny) {
        // Two-step safe transition: add union first, trim removals at end
        const unionRoles: Role[] = [...existing.roles];
        for (const r of def.roles) {
          if (!existingSet.has(r)) unionRoles.push(r);
        }
        commands.push({
          id: nextCmdId(),
          type: 'party.setRoles',
          actor: 'system',
          expectedRev: existing.rev,
          payload: { partyId: def.id, roles: unionRoles },
        });
        roleUpdatesRemove.push({
          partyId: def.id,
          roles: [...def.roles],
          expectedRev: existing.rev + 1,
        });
      } else {
        roleUpdatesRemove.push({
          partyId: def.id,
          roles: [...def.roles],
          expectedRev: existing.rev,
        });
      }
    }
  }

  // Reconcile standing grants by canonical content (origin === 'profile' only!)
  const allGrants = listGrants(state);
  const activeProfileGrantsByKey = new Map<string, Grant[]>();
  for (const g of allGrants) {
    if (g.origin !== 'profile' || g.kind !== 'standing' || g.revoked) {
      continue;
    }
    const key = existingGrantKey(g);
    const list = activeProfileGrantsByKey.get(key);
    if (list !== undefined) {
      list.push(g);
    } else {
      activeProfileGrantsByKey.set(key, [g]);
    }
  }

  const desiredKeys = new Set<string>();
  const toIssueStrict: StandingGrantRule[] = [];
  const toIssuePermissive: StandingGrantRule[] = [];

  for (const rule of data.grants) {
    const key = desiredGrantKey(rule, ownerPartyId);
    desiredKeys.add(key);
    const existingList = activeProfileGrantsByKey.get(key);
    if (existingList === undefined || existingList.length === 0) {
      if (isStrictGrantEffect(rule.effect)) {
        toIssueStrict.push(rule);
      } else {
        toIssuePermissive.push(rule);
      }
    }
  }

  const toRevoke: Grant[] = [];
  for (const [key, list] of activeProfileGrantsByKey.entries()) {
    if (!desiredKeys.has(key)) {
      toRevoke.push(...list);
    } else if (list.length > 1) {
      // Deduplicate if multiple active copies of identical canonical content somehow exist
      toRevoke.push(...list.slice(1));
    }
  }
  toRevoke.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  const allocatedGenByPrefix = new Map<string, number>();
  const allocateGrantId = (rule: StandingGrantRule): string => {
    const hash16 = standingGrantHash16({
      effect: rule.effect,
      scope: rule.scope,
      ...(rule.validFrom !== undefined ? { validFrom: rule.validFrom } : {}),
      ...(rule.validUntil !== undefined ? { validUntil: rule.validUntil } : {}),
      grantedBy: rule.grantedBy ?? ownerPartyId,
    });
    const prefix = `pg:${hash16}:`;
    const baseGen =
      allocatedGenByPrefix.get(prefix) ?? countPrefixGenerations(allGrants, prefix);
    allocatedGenByPrefix.set(prefix, baseGen + 1);
    return `${prefix}${String(baseGen)}`;
  };

  const pushGrantIssue = (rule: StandingGrantRule): void => {
    commands.push({
      id: nextCmdId(),
      type: 'grant.issue',
      actor: 'system',
      payload: {
        grantId: allocateGrantId(rule),
        kind: 'standing',
        effect: rule.effect,
        scope: {
          tags: [...rule.scope.tags],
          ...(rule.scope.resource !== undefined ? { resource: rule.scope.resource } : {}),
          ...(rule.scope.actor !== undefined ? { actor: [...rule.scope.actor] } : {}),
          ...(rule.scope.requester !== undefined ? { requester: [...rule.scope.requester] } : {}),
          ...(rule.scope.itemId !== undefined ? { itemId: rule.scope.itemId } : {}),
        },
        ...(rule.validFrom !== undefined ? { validFrom: rule.validFrom } : {}),
        ...(rule.validUntil !== undefined ? { validUntil: rule.validUntil } : {}),
        grantedBy: rule.grantedBy ?? ownerPartyId,
        origin: 'profile',
      },
    });
  };

  // Tighten first: issue new deny/ask grants before revoking old grants
  for (const rule of toIssueStrict) {
    pushGrantIssue(rule);
  }

  // Revoke removed profile grants
  for (const g of toRevoke) {
    commands.push({
      id: nextCmdId(),
      type: 'grant.revoke',
      actor: 'system',
      payload: { grantId: g.id },
    });
  }

  // Loosen after revocations: issue new allow/allow_report grants
  for (const rule of toIssuePermissive) {
    pushGrantIssue(rule);
  }

  // Remove old roles last (after new owners & grants are live)
  for (const rm of roleUpdatesRemove) {
    commands.push({
      id: nextCmdId(),
      type: 'party.setRoles',
      actor: 'system',
      expectedRev: rm.expectedRev,
      payload: { partyId: rm.partyId, roles: [...rm.roles] },
    });
  }

  // Non-initial sync flips policy.apply LAST once everything converges
  if (!isInitialBootstrap && needsPolicyApply) {
    commands.push({
      id: nextCmdId(),
      type: 'policy.apply',
      actor: 'system',
      payload: {
        version: profile.version,
        params: {
          archiveAfterMs: data.kernelParams.archiveAfterMs,
          reopenWindowMs: data.kernelParams.reopenWindowMs,
          defaultClaimWindowMs: data.kernelParams.defaultClaimWindowMs,
        },
      },
    });
  }

  return { ok: true, commands };
}

function attachAt(cmd: UnsentCommand, at: number): Command {
  return { ...cmd, at };
}

/**
 * Purely dry-runs a profile sync against real kernel `decide`/`evolve`.
 * A profile is only accepted as "good" when every compiled command passes kernel validation.
 */
export function dryRunProfileSync(
  state: State,
  profile: CompiledProfile,
  basisSeq: number,
  at: number,
): DryRunSyncResult {
  const plan = compileProfileSyncCommands(state, profile, basisSeq);
  if (!plan.ok) {
    return { ok: false, errors: plan.errors.map((e) => `${e.code}: ${e.message}`) };
  }

  let curState = state;
  const allEvents: Event[] = [];
  for (let i = 0; i < plan.commands.length; i += 1) {
    const unsent = plan.commands[i];
    if (unsent === undefined) continue;
    const cmd = attachAt(unsent, at + i);
    const dec = decide(curState, cmd);
    if (!dec.ok) {
      return {
        ok: false,
        errors: [
          `Command '${cmd.id}' (${cmd.type}) rejected by kernel: ${dec.rejection.code}: ${dec.rejection.message}`,
        ],
      };
    }
    for (const ev of dec.events) {
      curState = evolve(curState, ev);
      allEvents.push(ev);
    }
  }

  return {
    ok: true,
    commands: plan.commands,
    events: allEvents,
    nextState: curState,
  };
}
