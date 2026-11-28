import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  EMPTY_BODY_SHA256,
  decide,
  evolve,
  getGrant,
  getItem,
  getObligation,
  getObligationHolders,
  getParty,
  getSignal,
  initialState,
  isSignalBodyAvailable,
  itemProgress,
  listDeliveries,
  listGrants,
  listItems,
  listObligations,
  listParties,
  listSignalIds,
  StateSchema,
  type AssumedValues,
  type Command,
  type DunAction,
  type DunStep,
  type Effect,
  type Event,
  type Grant,
  type Intent,
  type Obligation,
  type Owes,
  type PartyKind,
  type PerTagDecisionEntry,
  type PerTagDecisions,
  type Provenance,
  type RiskTag,
  type Role,
  type State,
  type UncertainField,
} from '../src/index.js';
import { deepFreeze, DEFAULT_POLICY_PARAMS, findEvents } from './helpers.js';

const ALL_COMMAND_TYPES: ReadonlyArray<Command['type']> = [
  'clock.tick',
  'policy.apply',
  'party.register',
  'item.open',
  'item.attachSignal',
  'item.handOff',
  'item.pin',
  'item.unpin',
  'item.close',
  'item.reopen',
  'obligation.create',
  'obligation.acknowledge',
  'obligation.settle',
  'obligation.claim',
  'obligation.confirm',
  'obligation.dispute',
  'obligation.withdraw',
  'obligation.drop',
  'obligation.terminate',
  'obligation.delegate',
  'obligation.assign',
  'grant.issue',
  'grant.revoke',
  'intent.judge',
];

const ALL_28_COMMAND_TYPES: ReadonlyArray<Command['type']> = [
  ...ALL_COMMAND_TYPES,
  'signal.record',
  'signal.revise',
  'signal.redact',
  'signal.expireBodies',
];

const PROTO_KEYS = ['constructor', 'toString', '__proto__', 'valueOf', 'hasOwnProperty'] as const;

const RISK_TAGS: ReadonlyArray<RiskTag> = [
  'destructive',
  'prod_write',
  'prod_sensitive_read',
  'spend',
  'owner_credential',
  'commit_for_owner',
  'info_leaves_org',
  'others_property',
  'mass_reach',
];

const PROVENANCES: ReadonlyArray<Provenance> = ['parsed', 'structural', 'claimed'];
const EFFECTS: ReadonlyArray<Effect> = ['allow', 'allow_report', 'ask', 'deny'];
const OWES_VALUES: ReadonlyArray<Owes> = [
  'response',
  'decision',
  'clarification',
  'result',
  'handover_ack',
];
const PARTY_KINDS: ReadonlyArray<PartyKind> = ['seat', 'ephemeral', 'external'];

function rankEffect(effect: Effect): number {
  switch (effect) {
    case 'allow':
      return 0;
    case 'allow_report':
      return 1;
    case 'ask':
      return 2;
    case 'deny':
      return 3;
  }
}

interface StepSeed {
  cmdType: Command['type'];
  adversarial: number;
  a: number;
  b: number;
  c: number;
  dt: number;
  flag: boolean;
  useProtoId: number;
  tag: RiskTag;
  tag2: RiskTag;
  provenance: Provenance;
  effect: Effect;
  owes: Owes;
  partyKind: PartyKind;
}

function makeStepSeedArb(commandPool: ReadonlyArray<Command['type']>): fc.Arbitrary<StepSeed> {
  return fc.record({
    cmdType: fc.constantFrom(...commandPool),
    adversarial: fc.integer({ min: 0, max: 99 }),
    a: fc.integer({ min: 0, max: 1000 }),
    b: fc.integer({ min: 0, max: 1000 }),
    c: fc.integer({ min: 0, max: 1000 }),
    dt: fc.integer({ min: 0, max: 4000 }),
    flag: fc.boolean(),
    useProtoId: fc.integer({ min: 0, max: 9 }),
    tag: fc.constantFrom(...RISK_TAGS),
    tag2: fc.constantFrom(...RISK_TAGS),
    provenance: fc.constantFrom(...PROVENANCES),
    effect: fc.constantFrom(...EFFECTS),
    owes: fc.constantFrom(...OWES_VALUES),
    partyKind: fc.constantFrom(...PARTY_KINDS),
  });
}

const stepSeedArb: fc.Arbitrary<StepSeed> = makeStepSeedArb(ALL_COMMAND_TYPES);

function pick<T>(arr: readonly T[], index: number): T | undefined {
  if (arr.length === 0) {
    return undefined;
  }
  return arr[index % arr.length];
}

function maybeProtoId(
  prefix: string,
  stepIndex: number,
  seed: StepSeed,
  exists: (id: string) => boolean,
): string {
  if (seed.useProtoId < 2) {
    const candidate = PROTO_KEYS[seed.a % PROTO_KEYS.length]!;
    if (!exists(candidate)) {
      return candidate;
    }
  }
  return `${prefix}-${String(stepIndex)}`;
}

function obligationLayer(state: State, obligationId: string): number {
  let layer = 0;
  let curr = getObligation(state, obligationId);
  while (curr !== undefined && layer <= 34) {
    layer += 1;
    curr = curr.parent !== undefined ? getObligation(state, curr.parent) : undefined;
  }
  return layer;
}

function synthesizeCommand(
  state: State,
  seed: StepSeed,
  stepIndex: number,
  usedCommandIds: ReadonlySet<string>,
): Command {
  const protoCmdId = PROTO_KEYS[stepIndex % PROTO_KEYS.length]!;
  const id =
    seed.useProtoId === 0 && !usedCommandIds.has(protoCmdId)
      ? protoCmdId
      : `cmd-${String(stepIndex)}`;
  const baseAt = (state.lastTickAt ?? 0) + seed.dt;
  const parties = listParties(state);
  const partyIds = parties.map((p) => p.id);
  const owners = parties.filter((p) => p.roles.includes('owner')).map((p) => p.id);
  const triages = parties.filter((p) => p.roles.includes('triage')).map((p) => p.id);
  const nonExternals = parties.filter((p) => p.kind !== 'external').map((p) => p.id);

  const items = listItems(state);
  const openItems = items.filter((it) => it.status === 'open');
  const closedItems = items.filter((it) => it.status === 'closed');

  const obligations = listObligations(state);
  const nonClosedObs = obligations.filter((ob) => ob.status !== 'closed');
  const openObs = obligations.filter((ob) => ob.status === 'open');
  const claimedObs = obligations.filter((ob) => ob.status === 'claimed');

  const grants = listGrants(state);
  const activeGrants = grants.filter((g) => !g.revoked);

  const isAdversarial = seed.adversarial < 12;
  const badRev = (rev: number) => (isAdversarial ? rev + 99 : rev);

  let chosenType = seed.cmdType;
  if (!isAdversarial) {
    if (state.policy === null && chosenType !== 'party.register') {
      chosenType = 'policy.apply';
    } else if (partyIds.length < 3 && chosenType !== 'policy.apply') {
      chosenType = 'party.register';
    }
  }

  switch (chosenType) {
    case 'policy.apply': {
      return {
        id,
        type: 'policy.apply',
        actor: isAdversarial ? (pick(partyIds, seed.a) ?? 'owner0') : 'system',
        at: baseAt,
        payload: {
          version: `v${String(stepIndex + 1)}`,
          params: {
            archiveAfterMs: 3000 + (seed.a % 5000),
            reopenWindowMs: 2000 + (seed.b % 4000),
            defaultClaimWindowMs: 1000 + (seed.c % 3000),
          },
        },
      };
    }

    case 'party.register': {
      const roles: Role[] =
        seed.partyKind === 'external'
          ? []
          : seed.a % 4 === 0
            ? ['owner']
            : seed.a % 4 === 1
              ? ['triage']
              : seed.a % 4 === 2
                ? ['owner', 'triage']
                : [];
      const actor =
        owners.length > 0 && seed.flag && !isAdversarial
          ? (pick(owners, seed.b) ?? 'system')
          : isAdversarial
            ? (pick(nonExternals, seed.b) ?? 'system')
            : 'system';
      const partyId =
        isAdversarial && partyIds.length > 0
          ? (pick(partyIds, seed.c) ?? `p-${String(stepIndex)}`)
          : maybeProtoId('p', stepIndex, seed, (cand) => getParty(state, cand) !== undefined);
      return {
        id,
        type: 'party.register',
        actor,
        at: baseAt,
        payload: {
          partyId,
          kind: seed.partyKind,
          roles,
        },
      };
    }

    case 'clock.tick': {
      const at =
        isAdversarial && state.lastTickAt !== null && state.lastTickAt > 0
          ? state.lastTickAt - 1
          : baseAt;
      return {
        id,
        type: 'clock.tick',
        actor: isAdversarial && partyIds.length > 0 ? (pick(partyIds, seed.a) ?? 'system') : 'system',
        at,
        payload: {},
      };
    }

    case 'item.open': {
      const actor = pick(partyIds, seed.a) ?? 'system';
      const responsible = seed.flag ? pick(nonExternals, seed.b) : undefined;
      const continues =
        closedItems.length > 0 && seed.c % 3 === 0 ? pick(closedItems, seed.c)?.id : undefined;
      const itemId = maybeProtoId('item', stepIndex, seed, (cand) => getItem(state, cand) !== undefined);
      return {
        id,
        type: 'item.open',
        actor,
        at: baseAt,
        payload: {
          itemId,
          title: `Item ${String(stepIndex)}`,
          ...(responsible !== undefined ? { responsible } : {}),
          ...(seed.b % 2 === 0 ? { signals: [PROTO_KEYS[seed.c % PROTO_KEYS.length]!] } : {}),
          ...(continues !== undefined ? { continues } : {}),
        },
      };
    }

    case 'item.attachSignal': {
      const target = pick(items, seed.a);
      if (target === undefined) {
        return synthesizeCommand(state, { ...seed, cmdType: 'item.open' }, stepIndex, usedCommandIds);
      }
      return {
        id,
        type: 'item.attachSignal',
        actor: pick(partyIds, seed.b) ?? 'system',
        expectedRev: badRev(target.rev),
        at: baseAt,
        payload: {
          itemId: target.id,
          signal: `sig-${String(seed.c % 4)}-${String(stepIndex)}`,
        },
      };
    }

    case 'item.handOff': {
      const target = pick(openItems, seed.a);
      const candidates = nonExternals.filter((p) => p !== target?.responsible);
      const to = pick(candidates, seed.b);
      if (target === undefined || to === undefined) {
        return synthesizeCommand(state, { ...seed, cmdType: 'item.open' }, stepIndex, usedCommandIds);
      }
      const actor = isAdversarial
        ? 'system'
        : (pick([target.responsible, ...owners, ...triages], seed.c) ?? target.responsible);
      const ackId = maybeProtoId(
        'ack',
        stepIndex,
        seed,
        (cand) => getObligation(state, cand) !== undefined,
      );
      return {
        id,
        type: 'item.handOff',
        actor,
        expectedRev: badRev(target.rev),
        at: baseAt,
        payload: {
          itemId: target.id,
          to,
          ackObligationId: ackId,
        },
      };
    }

    case 'item.pin': {
      const candidates = openItems.filter((it) => !it.pinned);
      const target = pick(candidates, seed.a) ?? pick(openItems, seed.a);
      if (target === undefined) {
        return synthesizeCommand(state, { ...seed, cmdType: 'item.open' }, stepIndex, usedCommandIds);
      }
      const actor = isAdversarial
        ? 'system'
        : (pick([target.responsible, ...owners], seed.b) ?? target.responsible);
      return {
        id,
        type: 'item.pin',
        actor,
        expectedRev: badRev(target.rev),
        at: baseAt,
        payload: { itemId: target.id },
      };
    }

    case 'item.unpin': {
      const candidates = openItems.filter((it) => it.pinned);
      const target = pick(candidates, seed.a) ?? pick(openItems, seed.a);
      if (target === undefined) {
        return synthesizeCommand(state, { ...seed, cmdType: 'item.open' }, stepIndex, usedCommandIds);
      }
      const actor = isAdversarial
        ? 'system'
        : (pick([target.responsible, ...owners], seed.b) ?? target.responsible);
      return {
        id,
        type: 'item.unpin',
        actor,
        expectedRev: badRev(target.rev),
        at: baseAt,
        payload: { itemId: target.id },
      };
    }

    case 'item.close': {
      const target = pick(openItems, seed.a);
      if (target === undefined) {
        return synthesizeCommand(state, { ...seed, cmdType: 'item.open' }, stepIndex, usedCommandIds);
      }
      const hasOpen = nonClosedObs.some((ob) => ob.itemId === target.id);
      const useTerminate = hasOpen && owners.length > 0 && !isAdversarial;
      const actor = useTerminate
        ? (pick(owners, seed.b) ?? target.responsible)
        : (pick([target.responsible, ...owners], seed.b) ?? target.responsible);
      return {
        id,
        type: 'item.close',
        actor,
        expectedRev: badRev(target.rev),
        at: baseAt,
        payload: {
          itemId: target.id,
          ...(seed.flag ? { reason: 'done' } : {}),
          ...(useTerminate ? { terminateOpen: true } : {}),
        },
      };
    }

    case 'item.reopen': {
      const target = pick(closedItems, seed.a) ?? pick(items, seed.a);
      if (target === undefined) {
        return synthesizeCommand(state, { ...seed, cmdType: 'item.open' }, stepIndex, usedCommandIds);
      }
      const at =
        target.closure !== undefined && !isAdversarial
          ? target.closure.at + (seed.dt % Math.max(1, state.policy?.params.reopenWindowMs ?? 1000))
          : baseAt;
      return {
        id,
        type: 'item.reopen',
        actor: pick(partyIds, seed.b) ?? 'system',
        expectedRev: badRev(target.rev),
        at: Math.max(at, target.closure?.at ?? 0),
        payload: { itemId: target.id },
      };
    }

    case 'obligation.create': {
      const item = pick(openItems, seed.a);
      if (item === undefined || partyIds.length < 2) {
        return synthesizeCommand(state, { ...seed, cmdType: 'item.open' }, stepIndex, usedCommandIds);
      }
      const debtor = pick(partyIds, seed.b) ?? partyIds[0]!;
      const otherParties = partyIds.filter((p) => p !== debtor);
      const creditor = pick(otherParties, seed.c);
      if (creditor === undefined) {
        return synthesizeCommand(state, { ...seed, cmdType: 'party.register' }, stepIndex, usedCommandIds);
      }
      const sameItemParents = nonClosedObs.filter(
        (ob) => ob.itemId === item.id && (isAdversarial || obligationLayer(state, ob.id) < 32),
      );
      const parent =
        sameItemParents.length > 0 && seed.flag ? pick(sameItemParents, seed.c)?.id : undefined;
      const actor = pick([creditor, debtor, ...owners, ...triages], seed.a) ?? 'system';
      const debtorIsExternal = getParty(state, debtor)?.kind === 'external';
      const action1: DunAction = debtorIsExternal ? 'notify_creditor' : 'remind_debtor';
      const escalateTarget = pick(partyIds, seed.b);
      const ladder: DunStep[] =
        seed.c % 3 === 0
          ? []
          : escalateTarget !== undefined
            ? [
                { afterMs: 200, action: action1 },
                { afterMs: 400, action: 'escalate', to: escalateTarget },
              ]
            : [{ afterMs: 200, action: action1 }];
      const obId = maybeProtoId('ob', stepIndex, seed, (cand) => getObligation(state, cand) !== undefined);
      return {
        id,
        type: 'obligation.create',
        actor,
        at: baseAt,
        payload: {
          obligationId: obId,
          itemId: item.id,
          debtor,
          creditor,
          owes: seed.owes,
          ...(parent !== undefined ? { parent } : {}),
          ...(seed.a % 2 === 0 ? { responseBudgetMs: 300 } : {}),
          ...(seed.b % 2 === 0 ? { outcomeBudgetMs: 600 } : {}),
          ladder,
        },
      };
    }

    case 'obligation.acknowledge': {
      const target =
        pick(openObs.filter((o) => o.respondedAt === undefined), seed.a) ?? pick(openObs, seed.a);
      if (target === undefined) {
        return synthesizeCommand(state, { ...seed, cmdType: 'obligation.create' }, stepIndex, usedCommandIds);
      }
      return {
        id,
        type: 'obligation.acknowledge',
        actor: isAdversarial ? target.creditor : target.debtor,
        expectedRev: badRev(target.rev),
        at: baseAt,
        payload: { obligationId: target.id },
      };
    }

    case 'obligation.settle': {
      const target = pick(nonClosedObs, seed.a);
      if (target === undefined) {
        return synthesizeCommand(state, { ...seed, cmdType: 'obligation.create' }, stepIndex, usedCommandIds);
      }
      const actor = isAdversarial ? target.debtor : 'system';
      return {
        id,
        type: 'obligation.settle',
        actor,
        ...(actor !== 'system' ? { expectedRev: target.rev } : {}),
        at: baseAt,
        payload: {
          obligationId: target.id,
          evidence: { kind: 'step_exit_zero', ref: `ref-${String(stepIndex)}` },
        },
      };
    }

    case 'obligation.claim': {
      const target = pick(openObs, seed.a);
      if (target === undefined) {
        return synthesizeCommand(state, { ...seed, cmdType: 'obligation.create' }, stepIndex, usedCommandIds);
      }
      const useInferred = seed.flag;
      const actor = useInferred ? 'system' : target.debtor;
      return {
        id,
        type: 'obligation.claim',
        actor: isAdversarial ? target.creditor : actor,
        ...(isAdversarial || !useInferred ? { expectedRev: badRev(target.rev) } : {}),
        at: baseAt,
        payload: {
          obligationId: target.id,
          source: useInferred ? 'inferred' : 'debtor',
          ...(seed.b % 2 === 0 ? { note: 'done' } : {}),
        },
      };
    }

    case 'obligation.confirm': {
      const target = pick(claimedObs, seed.a) ?? pick(nonClosedObs, seed.a);
      if (target === undefined) {
        return synthesizeCommand(state, { ...seed, cmdType: 'obligation.create' }, stepIndex, usedCommandIds);
      }
      const actor = isAdversarial
        ? target.debtor
        : (pick([target.creditor, ...owners], seed.b) ?? target.creditor);
      return {
        id,
        type: 'obligation.confirm',
        actor,
        expectedRev: badRev(target.rev),
        at: baseAt,
        payload: { obligationId: target.id },
      };
    }

    case 'obligation.dispute': {
      const target = pick(claimedObs, seed.a) ?? pick(nonClosedObs, seed.a);
      if (target === undefined) {
        return synthesizeCommand(state, { ...seed, cmdType: 'obligation.create' }, stepIndex, usedCommandIds);
      }
      const actor = isAdversarial
        ? target.debtor
        : (pick([target.creditor, ...owners], seed.b) ?? target.creditor);
      return {
        id,
        type: 'obligation.dispute',
        actor,
        expectedRev: badRev(target.rev),
        at: baseAt,
        payload: { obligationId: target.id, reason: 'needs adjustment' },
      };
    }

    case 'obligation.withdraw': {
      const target = pick(nonClosedObs, seed.a);
      if (target === undefined) {
        return synthesizeCommand(state, { ...seed, cmdType: 'obligation.create' }, stepIndex, usedCommandIds);
      }
      return {
        id,
        type: 'obligation.withdraw',
        actor: isAdversarial ? target.debtor : target.creditor,
        expectedRev: badRev(target.rev),
        at: baseAt,
        payload: { obligationId: target.id },
      };
    }

    case 'obligation.drop': {
      const target = pick(nonClosedObs, seed.a);
      if (target === undefined) {
        return synthesizeCommand(state, { ...seed, cmdType: 'obligation.create' }, stepIndex, usedCommandIds);
      }
      return {
        id,
        type: 'obligation.drop',
        actor: isAdversarial ? target.creditor : target.debtor,
        expectedRev: badRev(target.rev),
        at: baseAt,
        payload: { obligationId: target.id, reason: 'dropped in test' },
      };
    }

    case 'obligation.terminate': {
      const target = pick(nonClosedObs, seed.a);
      if (target === undefined || owners.length === 0) {
        return synthesizeCommand(state, { ...seed, cmdType: 'obligation.create' }, stepIndex, usedCommandIds);
      }
      return {
        id,
        type: 'obligation.terminate',
        actor: isAdversarial ? target.debtor : (pick(owners, seed.b) ?? target.debtor),
        expectedRev: badRev(target.rev),
        at: baseAt,
        payload: { obligationId: target.id },
      };
    }

    case 'obligation.delegate': {
      const delegatePool = isAdversarial
        ? openObs
        : openObs.filter((ob) => obligationLayer(state, ob.id) < 32);
      const target = pick(delegatePool, seed.a) ?? pick(openObs, seed.a);
      if (target === undefined) {
        return synthesizeCommand(state, { ...seed, cmdType: 'obligation.create' }, stepIndex, usedCommandIds);
      }
      const candidates = partyIds.filter((p) => {
        if (p === target.debtor || p === target.creditor) {
          return false;
        }
        if (
          getParty(state, p)?.kind === 'external' &&
          target.ladder.some((s) => s.action === 'remind_debtor')
        ) {
          return false;
        }
        return true;
      });
      const to = pick(candidates, seed.b);
      if (to === undefined) {
        return synthesizeCommand(state, { ...seed, cmdType: 'obligation.create' }, stepIndex, usedCommandIds);
      }
      const actor = isAdversarial
        ? target.creditor
        : (pick([target.debtor, ...owners, ...triages], seed.c) ?? target.debtor);
      const ackId = maybeProtoId(
        'del-ack',
        stepIndex,
        seed,
        (cand) => getObligation(state, cand) !== undefined,
      );
      return {
        id,
        type: 'obligation.delegate',
        actor,
        expectedRev: badRev(target.rev),
        at: baseAt,
        payload: {
          obligationId: target.id,
          to,
          ackObligationId: ackId,
        },
      };
    }

    case 'obligation.assign': {
      const target = pick(openObs, seed.a);
      if (target === undefined) {
        return synthesizeCommand(state, { ...seed, cmdType: 'obligation.create' }, stepIndex, usedCommandIds);
      }
      const candidates = partyIds.filter((p) => p !== target.creditor && p !== target.debtor);
      const to = pick(candidates, seed.b);
      if (to === undefined) {
        return synthesizeCommand(state, { ...seed, cmdType: 'obligation.create' }, stepIndex, usedCommandIds);
      }
      const actor = isAdversarial
        ? target.debtor
        : (pick([target.creditor, ...owners], seed.c) ?? target.creditor);
      return {
        id,
        type: 'obligation.assign',
        actor,
        expectedRev: badRev(target.rev),
        at: baseAt,
        payload: { obligationId: target.id, to },
      };
    }

    case 'grant.issue': {
      const granter = pick(owners, seed.a);
      if (granter === undefined) {
        return synthesizeCommand(state, { ...seed, cmdType: 'party.register' }, stepIndex, usedCommandIds);
      }
      const item = pick(items, seed.b);
      const isOneOff = seed.flag && item !== undefined;
      const oneOffEffect: Effect = seed.a % 2 === 0 ? 'allow' : 'allow_report';
      const actor = isAdversarial
        ? (pick(nonExternals, seed.c) ?? granter)
        : seed.c % 2 === 0
          ? granter
          : 'system';
      const grantId = maybeProtoId('grant', stepIndex, seed, (cand) => getGrant(state, cand) !== undefined);
      return {
        id,
        type: 'grant.issue',
        actor,
        at: baseAt,
        payload: {
          grantId,
          kind: isOneOff ? 'one_off' : 'standing',
          effect: isOneOff ? oneOffEffect : seed.effect,
          scope: {
            tags: seed.tag === seed.tag2 ? [seed.tag] : [seed.tag, seed.tag2],
            ...(isOneOff && item !== undefined ? { itemId: item.id } : {}),
            ...(seed.b % 3 === 0 ? { resource: PROTO_KEYS[seed.c % PROTO_KEYS.length]! } : {}),
          },
          ...(isOneOff ? { usesLeft: 1 + (seed.c % 3) } : {}),
          grantedBy: granter,
          origin: isOneOff ? 'click' : 'profile',
        },
      };
    }

    case 'grant.revoke': {
      const target = pick(activeGrants, seed.a) ?? pick(grants, seed.a);
      if (target === undefined) {
        return synthesizeCommand(state, { ...seed, cmdType: 'grant.issue' }, stepIndex, usedCommandIds);
      }
      const actor = isAdversarial
        ? (pick(nonExternals.filter((p) => !owners.includes(p)), seed.b) ?? 'system')
        : seed.b % 2 === 0
          ? (pick(owners, seed.c) ?? 'system')
          : 'system';
      return {
        id,
        type: 'grant.revoke',
        actor,
        ...(actor !== 'system' ? { expectedRev: badRev(target.rev) } : {}),
        at: baseAt,
        payload: { grantId: target.id },
      };
    }

    case 'intent.judge': {
      const actor = pick(partyIds, seed.a);
      if (actor === undefined) {
        return synthesizeCommand(state, { ...seed, cmdType: 'party.register' }, stepIndex, usedCommandIds);
      }
      const item = pick(items, seed.b);
      const reqParty = pick(partyIds, seed.c);
      return {
        id,
        type: 'intent.judge',
        actor: isAdversarial ? actor : 'system',
        at: baseAt,
        payload: {
          intent: {
            intentId: PROTO_KEYS[stepIndex % PROTO_KEYS.length]!,
            actor,
            ...(item !== undefined && seed.flag
              ? { itemId: item.id, itemIdProvenance: seed.provenance }
              : {}),
            kind: seed.a % 2 === 0 ? 'do' : 'say',
            resolution: seed.b % 2 === 0 ? 'parsed' : 'unparsed',
            tags:
              seed.c % 4 === 0
                ? []
                : [{ tag: seed.tag, provenance: seed.provenance }],
            ...(seed.b % 3 === 0
              ? { resource: { ref: PROTO_KEYS[seed.c % PROTO_KEYS.length]!, provenance: seed.provenance } }
              : {}),
            ...(reqParty !== undefined && seed.a % 3 === 0
              ? { requester: { party: reqParty, provenance: seed.provenance } }
              : {}),
            enforcement: seed.flag ? 'pre_hook' : 'none',
          },
        },
      };
    }

    case 'signal.record': {
      const signalId = maybeProtoId('sig', stepIndex, seed, (cand) => getSignal(state, cand) !== undefined);
      const isZeroBody = seed.c % 5 === 0;
      const hashChar = String.fromCharCode(97 + (seed.a % 6));
      return {
        id,
        type: 'signal.record',
        actor: isAdversarial ? (pick(partyIds, seed.a) ?? 'system') : 'system',
        at: baseAt,
        payload: {
          skeleton: {
            signalId,
            source: 'v1ledger',
            sourceId: `om_prop_${String(stepIndex)}`,
            channel: {
              id: 'oc_prop_chat',
              kind: (['dm', 'group', 'topic_group', 'internal', 'other'] as const)[seed.a % 5]!,
            },
            sender: {
              ref: seed.b % 4 === 0 ? '' : `ou_prop_${String(seed.b % 7)}`,
              kind: (['human', 'app', 'system'] as const)[seed.b % 3]!,
              ...(seed.flag ? { org: 'ten_prop' } : {}),
            },
            sentAt: 1000 + (seed.a % 5000),
            refs: {
              ...(seed.flag ? { replyTo: 'om_prop_parent' } : {}),
              mentions: seed.c % 2 === 0 ? ['ou_prop_m1'] : [],
            },
            contentType: (['text', 'rich', 'card', 'media', 'file', 'other'] as const)[seed.c % 6]!,
            bodyHash: isZeroBody ? EMPTY_BODY_SHA256 : hashChar.repeat(64),
            bodyBytes: isZeroBody ? 0 : 1 + (seed.b % 200),
          },
        },
      };
    }

    case 'signal.revise': {
      const sigIds = listSignalIds(state);
      const activeIds = sigIds.filter((sid) => !(getSignal(state, sid)?.redacted ?? true));
      const targetId = pick(activeIds, seed.a) ?? pick(sigIds, seed.a);
      if (targetId === undefined) {
        return synthesizeCommand(state, { ...seed, cmdType: 'signal.record' }, stepIndex, usedCommandIds);
      }
      const sig = getSignal(state, targetId)!;
      const altHash = sig.bodyHash === 'f'.repeat(64) ? 'e'.repeat(64) : 'f'.repeat(64);
      const nextHash = isAdversarial ? sig.bodyHash : altHash;
      const actor = isAdversarial ? (pick(partyIds, seed.b) ?? 'system') : 'system';
      return {
        id,
        type: 'signal.revise',
        actor,
        ...(isAdversarial && !seed.flag ? {} : { expectedRev: badRev(sig.rev) }),
        at: baseAt,
        payload: {
          signalId: targetId,
          bodyHash: nextHash,
          bodyBytes: 1 + (seed.c % 120),
        },
      };
    }

    case 'signal.redact': {
      const sigIds = listSignalIds(state);
      const activeIds = sigIds.filter((sid) => !(getSignal(state, sid)?.redacted ?? true));
      const targetId = pick(activeIds, seed.a) ?? pick(sigIds, seed.a);
      if (targetId === undefined) {
        return synthesizeCommand(state, { ...seed, cmdType: 'signal.record' }, stepIndex, usedCommandIds);
      }
      const sig = getSignal(state, targetId)!;
      const actor = isAdversarial ? (pick(partyIds, seed.b) ?? 'system') : 'system';
      return {
        id,
        type: 'signal.redact',
        actor,
        ...(actor !== 'system' || seed.flag ? { expectedRev: badRev(sig.rev) } : {}),
        at: baseAt,
        payload: {
          signalId: targetId,
          reason: seed.flag ? 'recalled_at_source' : 'owner_request',
        },
      };
    }

    case 'signal.expireBodies': {
      const curBefore = state.bodiesExpiredBefore ?? 0;
      const before =
        isAdversarial && curBefore > 0 ? curBefore - 1 : curBefore + 1 + (seed.a % 500);
      return {
        id,
        type: 'signal.expireBodies',
        actor: isAdversarial ? (pick(partyIds, seed.b) ?? 'system') : 'system',
        at: baseAt,
        payload: { before },
      };
    }

    case 'party.setRoles': {
      const targetId = pick(nonExternals, seed.a) ?? pick(partyIds, seed.a);
      if (targetId === undefined) {
        return synthesizeCommand(state, { ...seed, cmdType: 'party.register' }, stepIndex, usedCommandIds);
      }
      const target = getParty(state, targetId)!;
      const newRoles: Role[] = seed.flag ? ['owner'] : ['triage'];
      return {
        id,
        type: 'party.setRoles',
        actor: 'system',
        expectedRev: badRev(target.rev),
        at: baseAt,
        payload: { partyId: targetId, roles: newRoles },
      };
    }

    case 'intent.judgeBatch': {
      const targetActor = pick(partyIds, seed.a);
      if (targetActor === undefined) {
        return synthesizeCommand(state, { ...seed, cmdType: 'party.register' }, stepIndex, usedCommandIds);
      }
      return {
        id,
        type: 'intent.judgeBatch',
        actor: isAdversarial ? targetActor : 'system',
        at: baseAt,
        payload: {
          batchId: `batch-${String(stepIndex)}`,
          intents: [
            {
              intentId: `bi-${String(stepIndex)}-0`,
              actor: targetActor,
              kind: 'do',
              resolution: 'parsed',
              tags: [{ tag: 'prod_write', provenance: 'parsed' }],
              resource: { ref: 'res-a', provenance: 'parsed' },
              enforcement: 'pre_hook',
            },
            {
              intentId: `bi-${String(stepIndex)}-1`,
              actor: targetActor,
              kind: 'do',
              resolution: 'parsed',
              tags: [{ tag: 'prod_write', provenance: 'parsed' }],
              resource: { ref: 'res-b', provenance: 'parsed' },
              enforcement: 'pre_hook',
            },
          ],
        },
      };
    }

    case 'signal.triage': {
      const sigIds = listSignalIds(state);
      const targetId = pick(sigIds, seed.a);
      if (targetId === undefined || state.policy === null) {
        return synthesizeCommand(state, { ...seed, cmdType: 'signal.record' }, stepIndex, usedCommandIds);
      }
      const sig = getSignal(state, targetId)!;
      return {
        id,
        type: 'signal.triage',
        actor: 'system',
        at: baseAt,
        payload: {
          signalId: targetId,
          signalRev: isAdversarial ? sig.rev + 1 : sig.rev,
          profileVersion: state.policy.version,
          disposition: 'inbox',
          action: 'inbox',
          ruleId: 'prop:inbox',
          items: [],
          facts: { tickets: [], guards: [] },
        },
      };
    }

    case 'item.stop': {
      const target = pick(openItems, seed.a);
      if (target === undefined) {
        return synthesizeCommand(state, { ...seed, cmdType: 'item.open' }, stepIndex, usedCommandIds);
      }
      return {
        id,
        type: 'item.stop',
        actor: 'system',
        expectedRev: badRev(target.rev),
        at: baseAt,
        payload: { itemId: target.id, reasonCode: 'owner_stop' },
      };
    }

    case 'item.resume': {
      const stopped = openItems.filter((it) => it.stop !== undefined);
      const target = pick(stopped, seed.a) ?? pick(openItems, seed.a);
      if (target === undefined) {
        return synthesizeCommand(state, { ...seed, cmdType: 'item.open' }, stepIndex, usedCommandIds);
      }
      return {
        id,
        type: 'item.resume',
        actor: 'system',
        expectedRev: badRev(target.rev),
        at: baseAt,
        payload: { itemId: target.id },
      };
    }

    case 'delivery.plan': {
      const targetParty = pick(nonExternals, seed.a);
      if (targetParty === undefined) {
        return synthesizeCommand(state, { ...seed, cmdType: 'party.register' }, stepIndex, usedCommandIds);
      }
      const item = pick(openItems, seed.b);
      return {
        id,
        type: 'delivery.plan',
        actor: 'system',
        at: baseAt,
        payload: {
          deliveryId: `del-${String(stepIndex)}`,
          targetParty,
          ...(item !== undefined && seed.flag ? { itemId: item.id } : {}),
          priority: seed.flag ? 'owner_urgent' : 'normal',
          receiptRequired: seed.a % 2 === 0,
        },
      };
    }

    case 'delivery.dispatch': {
      const d = pick(listDeliveries(state), seed.a);
      if (d === undefined) {
        return synthesizeCommand(state, { ...seed, cmdType: 'delivery.plan' }, stepIndex, usedCommandIds);
      }
      return {
        id,
        type: 'delivery.dispatch',
        actor: 'system',
        at: baseAt,
        payload: {
          deliveryId: d.id,
          attempt: d.attempt + 1,
          payloadHash: 'a'.repeat(64),
          payloadBytes: 64,
          mode: 'turn',
        },
      };
    }

    case 'delivery.start': {
      const d = pick(listDeliveries(state), seed.a);
      if (d === undefined) {
        return synthesizeCommand(state, { ...seed, cmdType: 'delivery.plan' }, stepIndex, usedCommandIds);
      }
      return {
        id,
        type: 'delivery.start',
        actor: 'system',
        at: baseAt,
        payload: {
          deliveryId: d.id,
          hostSessionRef: `sess-${String(stepIndex)}`,
          evidenceKind: 'host_ack',
        },
      };
    }

    case 'delivery.verify': {
      const d = pick(listDeliveries(state), seed.a);
      if (d === undefined) {
        return synthesizeCommand(state, { ...seed, cmdType: 'delivery.plan' }, stepIndex, usedCommandIds);
      }
      return {
        id,
        type: 'delivery.verify',
        actor: 'system',
        at: baseAt,
        payload: {
          deliveryId: d.id,
          result: seed.flag ? 'present' : 'absent',
          ...(seed.flag ? { hostSessionRef: d.hostSessionRef ?? `sess-${String(stepIndex)}` } : {}),
        },
      };
    }

    case 'delivery.report': {
      const d = pick(listDeliveries(state), seed.a);
      if (d === undefined) {
        return synthesizeCommand(state, { ...seed, cmdType: 'delivery.plan' }, stepIndex, usedCommandIds);
      }
      return {
        id,
        type: 'delivery.report',
        actor: d.targetParty,
        expectedRev: badRev(d.rev),
        at: baseAt,
        payload: {
          deliveryId: d.id,
          outcome: 'done',
          noteHash: 'b'.repeat(64),
        },
      };
    }

    case 'delivery.ackRules': {
      const d = pick(listDeliveries(state), seed.a);
      if (d === undefined) {
        return synthesizeCommand(state, { ...seed, cmdType: 'delivery.plan' }, stepIndex, usedCommandIds);
      }
      return {
        id,
        type: 'delivery.ackRules',
        actor: seed.flag ? d.targetParty : 'system',
        ...(seed.flag ? { expectedRev: badRev(d.rev) } : {}),
        at: baseAt,
        payload: {
          deliveryId: d.id,
          state: seed.flag ? 'read' : 'stale',
        },
      };
    }

    case 'delivery.finish': {
      const d = pick(listDeliveries(state), seed.a);
      if (d === undefined) {
        return synthesizeCommand(state, { ...seed, cmdType: 'delivery.plan' }, stepIndex, usedCommandIds);
      }
      return {
        id,
        type: 'delivery.finish',
        actor: 'system',
        at: baseAt,
        payload: {
          deliveryId: d.id,
          finishKind: 'completed',
        },
      };
    }

    case 'delivery.fail': {
      const d = pick(listDeliveries(state), seed.a);
      if (d === undefined) {
        return synthesizeCommand(state, { ...seed, cmdType: 'delivery.plan' }, stepIndex, usedCommandIds);
      }
      return {
        id,
        type: 'delivery.fail',
        actor: 'system',
        at: baseAt,
        payload: {
          deliveryId: d.id,
          failCode: 'protocol_error',
        },
      };
    }

    case 'delivery.cancel': {
      const d = pick(listDeliveries(state), seed.a);
      if (d === undefined) {
        return synthesizeCommand(state, { ...seed, cmdType: 'delivery.plan' }, stepIndex, usedCommandIds);
      }
      return {
        id,
        type: 'delivery.cancel',
        actor: 'system',
        at: baseAt,
        payload: {
          deliveryId: d.id,
          reasonCode: 'runner_abort',
        },
      };
    }

    case 'intent.attest': {
      const targetActor = pick(nonExternals, seed.a) ?? pick(partyIds, seed.a);
      if (targetActor === undefined) {
        return synthesizeCommand(state, { ...seed, cmdType: 'party.register' }, stepIndex, usedCommandIds);
      }
      return {
        id,
        type: 'intent.attest',
        actor: targetActor,
        at: baseAt,
        payload: {
          intent: {
            intentId: `att-${String(stepIndex)}`,
            actor: targetActor,
            kind: 'do',
            resolution: 'parsed',
            tags: [],
            enforcement: 'pre_hook',
          },
          snapshotSeq: 0,
          decision: 'allow',
          offlineReason: 'snapshot_valid',
        },
      };
    }

    case 'session.bind': {
      const targetParty = pick(nonExternals, seed.a);
      if (targetParty === undefined) {
        return synthesizeCommand(state, { ...seed, cmdType: 'party.register' }, stepIndex, usedCommandIds);
      }
      return {
        id,
        type: 'session.bind',
        actor: isAdversarial ? targetParty : 'system',
        at: baseAt,
        payload: {
          hostSessionRef: `sess-prop-${String(stepIndex % 5)}`,
          partyId: targetParty,
          hostKind: seed.flag ? 'antigravity-desktop' : 'codex-cli',
          lifecycle: seed.a % 2 === 0 ? 'standing' : 'oneshot',
        },
      };
    }

    case 'session.close': {
      return {
        id,
        type: 'session.close',
        actor: 'system',
        at: baseAt,
        payload: {
          hostSessionRef: `sess-prop-${String(seed.a % 5)}`,
          reason: 'prop-close',
        },
      };
    }
  }
}

function referenceHolders(allObs: readonly Obligation[], obId: string): string[] {
  const ob = allObs.find((o) => o.id === obId);
  if (ob === undefined || ob.status === 'closed') {
    return [];
  }
  if (ob.status === 'claimed') {
    return [ob.creditor];
  }
  const openChildren = allObs.filter((c) => c.parent === ob.id && c.status !== 'closed');
  if (openChildren.length === 0) {
    return [ob.debtor];
  }
  const union = new Set<string>();
  for (const child of openChildren) {
    for (const h of referenceHolders(allObs, child.id)) {
      union.add(h);
    }
  }
  return Array.from(union).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function assertStateInvariants(
  state: State,
  closedSnapshots: Map<string, Obligation>,
): void {
  const items = listItems(state);
  const obligations = listObligations(state);
  const grants = listGrants(state);

  // K5: Every open item has exactly one registered, non-external responsible party
  for (const item of items) {
    if (item.status === 'open') {
      const party = getParty(state, item.responsible);
      expect(party).toBeDefined();
      expect(party?.kind).not.toBe('external');
    }
  }

  // K6: Closed obligations never change
  for (const ob of obligations) {
    if (ob.status === 'closed') {
      const prev = closedSnapshots.get(ob.id);
      if (prev === undefined) {
        closedSnapshots.set(ob.id, JSON.parse(JSON.stringify(ob)) as Obligation);
      } else {
        expect(ob).toStrictEqual(prev);
      }
    }
  }

  // K7: Closed items have zero non-closed obligations
  for (const item of items) {
    if (item.status === 'closed') {
      const openUnderItem = obligations.filter(
        (ob) => ob.itemId === item.id && ob.status !== 'closed',
      );
      expect(openUnderItem).toEqual([]);
    }
  }

  // K9 + recursive holders(X) cross-check (4.4) + max tree depth 32 (4.2)
  for (const ob of obligations) {
    const visited = new Set<string>([ob.id]);
    let layer = 1;
    let curr: Obligation = ob;
    while (curr.parent !== undefined) {
      expect(visited.has(curr.parent)).toBe(false);
      visited.add(curr.parent);
      layer += 1;
      const parent = getObligation(state, curr.parent);
      expect(parent).toBeDefined();
      if (parent === undefined) {
        break;
      }
      expect(parent.itemId).toBe(ob.itemId);
      if (parent.status === 'closed') {
        expect(curr.status).toBe('closed');
      }
      curr = parent;
    }
    expect(layer).toBeLessThanOrEqual(32);

    if (ob.status !== 'closed') {
      const expectedHolders = referenceHolders(obligations, ob.id);
      expect(getObligationHolders(state, ob.id)).toEqual(expectedHolders);
      const shouldRun = ob.status === 'open' && expectedHolders.includes(ob.debtor);
      expect(ob.stopwatchRunningSince !== null).toBe(shouldRun);
    } else {
      expect(ob.stopwatchRunningSince).toBeNull();
    }
  }

  // K11: One-off grants never have usesLeft < 0
  for (const grant of grants) {
    if (grant.kind === 'one_off') {
      expect(grant.usesLeft).toBeDefined();
      expect(grant.usesLeft ?? -1).toBeGreaterThanOrEqual(0);
    }
  }

  // Signals: state stays compact (zero body text) and isSignalBodyAvailable matches spec formula
  const allowedSignalStateKeys = new Set([
    'attachments',
    'bodyHash',
    'channel',
    'contentType',
    'redacted',
    'rev',
    'sender',
    'sentAt',
    'source',
    'sourceId',
    'triagedAtRev',
  ]);
  for (const sigId of listSignalIds(state)) {
    const sig = getSignal(state, sigId);
    expect(sig).toBeDefined();
    if (sig !== undefined) {
      for (const k of Object.keys(sig)) {
        expect(allowedSignalStateKeys.has(k)).toBe(true);
      }
      expect('body' in sig).toBe(false);
      const expectedAvail =
        !sig.redacted &&
        (state.bodiesExpiredBefore === null || sig.sentAt >= state.bodiesExpiredBefore);
      expect(isSignalBodyAvailable(state, sigId)).toBe(expectedAvail);
    }
  }
}

function runWithSeed(
  seed: number,
  numRuns: number,
  runBody: () => void,
): void {
  try {
    runBody();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const causeMsg =
      err instanceof Error && err.cause instanceof Error ? `\nCause: ${err.cause.message}` : '';
    throw new Error(`Property test failed with seed=${String(seed)}\n${message}${causeMsg}`);
  }
  void numRuns;
}

function runSequenceProperty(
  seed: number,
  numRuns: number,
  checkCoverage: boolean,
  commandPool: ReadonlyArray<Command['type']> = ALL_COMMAND_TYPES,
  seqRange: { readonly minLength: number; readonly maxLength: number } = {
    minLength: 15,
    maxLength: 60,
  },
): void {
  const acceptedTypes = new Set<Command['type']>();
  let totalCommands = 0;
  let acceptedCommands = 0;
  const seedArb =
    commandPool === ALL_COMMAND_TYPES ? stepSeedArb : makeStepSeedArb(commandPool);

  runWithSeed(seed, numRuns, () => {
    fc.assert(
      fc.property(fc.array(seedArb, seqRange), (seeds) => {
        let state = initialState();
        const allEvents: Event[] = [];
        const commandsById = new Map<string, Command>();
        const usedCommandIds = new Set<string>();
        const closedSnapshots = new Map<string, Obligation>();

        for (let i = 0; i < seeds.length; i += 1) {
          const stepSeed = seeds[i]!;
          const cmd = synthesizeCommand(state, stepSeed, i, usedCommandIds);
          usedCommandIds.add(cmd.id);
          commandsById.set(cmd.id, cmd);
          totalCommands += 1;

          // K1: decide never mutates deeply frozen inputs
          const frozenState = deepFreeze(JSON.parse(JSON.stringify(state)) as State);
          const frozenCmd = deepFreeze(JSON.parse(JSON.stringify(cmd)) as Command);
          const decision1 = decide(frozenState, frozenCmd);
          // K2: identical (state, command) produces identical result
          const decision2 = decide(frozenState, frozenCmd);
          expect(decision1).toStrictEqual(decision2);

          if (!decision1.ok) {
            // K4: rejected command changes nothing
            expect(state).toStrictEqual(frozenState);
            continue;
          }

          acceptedCommands += 1;
          acceptedTypes.add(cmd.type);

          for (const ev of decision1.events) {
            allEvents.push(ev);
            state = evolve(state, ev);

            // K10: no event payload embeds progress fields; signal events never embed body
            const payloadKeys = Object.keys(ev.payload);
            expect(payloadKeys).not.toContain('phase');
            expect(payloadKeys).not.toContain('waitingOn');
            expect(payloadKeys).not.toContain('openObligations');
            expect(payloadKeys).not.toContain('body');
            if (ev.type === 'signal.recorded') {
              expect(Object.keys(ev.payload.skeleton)).not.toContain('body');
            }

            // K8: verified outcomes come only from 'system' obligation.settle
            if (ev.type === 'obligation.closed' && ev.payload.outcome.kind === 'verified') {
              const causeCmd = commandsById.get(ev.causedBy);
              expect(causeCmd?.type).toBe('obligation.settle');
              expect(causeCmd?.actor).toBe('system');
            }
          }

          assertStateInvariants(state, closedSnapshots);
        }

        // Validate JSON round-trip and StateSchema.parse
        const roundTrippedState = JSON.parse(JSON.stringify(state)) as State;
        expect(StateSchema.parse(roundTrippedState)).toStrictEqual(state);

        // K3: full replay and JSON round-trip replay equal live state
        let replayed = initialState();
        let jsonReplayed = initialState();
        for (const ev of allEvents) {
          replayed = evolve(replayed, ev);
          const roundTripped = JSON.parse(JSON.stringify(ev)) as Event;
          jsonReplayed = evolve(jsonReplayed, roundTripped);
        }
        expect(replayed).toStrictEqual(state);
        expect(jsonReplayed).toStrictEqual(state);

        // K10: itemProgress depends purely on state
        for (const item of listItems(state)) {
          expect(itemProgress(state, item.id)).toStrictEqual(itemProgress(jsonReplayed, item.id));
        }

        // K13: consecutive ticks at the same `at` yield [] on the second tick
        if (state.policy !== null) {
          for (const delta of [123, 20_000]) {
            const tickAt = (state.lastTickAt ?? 0) + delta;
            const t1 = decide(deepFreeze(state), {
              id: `k13-1-${String(delta)}`,
              type: 'clock.tick',
              actor: 'system',
              at: tickAt,
              payload: {},
            });
            expect(t1.ok).toBe(true);
            if (t1.ok) {
              let afterTick = state;
              for (const ev of t1.events) {
                afterTick = evolve(afterTick, ev);
              }
              const t2 = decide(deepFreeze(afterTick), {
                id: `k13-2-${String(delta)}`,
                type: 'clock.tick',
                actor: 'system',
                at: tickAt,
                payload: {},
              });
              expect(t2).toStrictEqual({ ok: true, events: [] });
              state = afterTick;
            }
          }
        }
      }),
      { numRuns, seed },
    );

    if (checkCoverage) {
      const acceptRate = totalCommands > 0 ? acceptedCommands / totalCommands : 0;
      expect(acceptRate).toBeGreaterThanOrEqual(0.3);
      expect(Array.from(acceptedTypes).sort()).toEqual([...commandPool].sort());
    }
  });
}

function runGrantJudgmentProperty(seed: number, numRuns: number): void {
  const grantArb = fc.record({
    kind: fc.constantFrom('standing' as const, 'one_off' as const),
    effect: fc.constantFrom(...EFFECTS),
    tags: fc.uniqueArray(fc.constantFrom(...RISK_TAGS), { minLength: 1, maxLength: 3 }),
    useResource: fc.boolean(),
    useRequester: fc.boolean(),
    useActor: fc.boolean(),
    useItem: fc.boolean(),
    exhaustViaJudge: fc.boolean(),
    revoked: fc.boolean(),
    validFrom: fc.option(fc.integer({ min: 0, max: 120 }), { nil: undefined }),
    validSpan: fc.integer({ min: 0, max: 150 }),
  });

  const intentArb = fc.record({
    kind: fc.constantFrom('say' as const, 'do' as const),
    resolution: fc.constantFrom('parsed' as const, 'unparsed' as const),
    tags: fc.array(
      fc.record({
        tag: fc.constantFrom(...RISK_TAGS),
        provenance: fc.constantFrom(...PROVENANCES),
      }),
      { maxLength: 4 },
    ),
    hasResource: fc.boolean(),
    hasRequester: fc.boolean(),
    hasItem: fc.boolean(),
    enforcement: fc.constantFrom('pre_hook' as const, 'none' as const),
    extraTag: fc.constantFrom(...RISK_TAGS),
    extraProv: fc.constantFrom(...PROVENANCES),
    tightEffect: fc.constantFrom('ask' as const, 'deny' as const),
    tightTags: fc.uniqueArray(fc.constantFrom(...RISK_TAGS), { minLength: 1, maxLength: 3 }),
    at: fc.integer({ min: 50, max: 150 }),
  });

  runWithSeed(seed, numRuns, () => {
    fc.assert(
      fc.property(fc.array(grantArb, { maxLength: 6 }), intentArb, (grantSpecs, intentSpec) => {
        let state = initialState();
        const exec = (cmd: Command) => {
          const d = decide(deepFreeze(state), deepFreeze(cmd));
          expect(d.ok, d.ok ? '' : `${cmd.type}: ${d.rejection.message}`).toBe(true);
          if (!d.ok) {
            throw new Error(`Unexpected rejection on ${cmd.type}: ${d.rejection.message}`);
          }
          for (const ev of d.events) {
            state = evolve(state, ev);
          }
          return d.events;
        };

        exec({
          id: 'p0',
          type: 'policy.apply',
          actor: 'system',
          at: 0,
          payload: { version: 'v1', params: DEFAULT_POLICY_PARAMS },
        });
        for (const p of ['__proto__', 'constructor', 'toString'] as const) {
          exec({
            id: `reg-${p}`,
            type: 'party.register',
            actor: 'system',
            at: 0,
            payload: {
              partyId: p,
              kind: 'seat',
              roles: p === '__proto__' ? ['owner'] : [],
            },
          });
        }
        exec({
          id: 'open-1',
          type: 'item.open',
          actor: 'constructor',
          at: 0,
          payload: { itemId: 'valueOf', title: 'Item 1', responsible: 'constructor' },
        });

        const zeroOneOffIds = new Set<string>();
        for (let i = 0; i < grantSpecs.length; i += 1) {
          const g = grantSpecs[i]!;
          const grantId = i === 0 ? 'hasOwnProperty' : `g-${String(i)}`;
          const effect: Effect =
            g.kind === 'one_off' && (g.effect === 'ask' || g.effect === 'deny')
              ? 'allow'
              : g.effect;

          exec({
            id: `issue-${String(i)}`,
            type: 'grant.issue',
            actor: '__proto__',
            at: 10,
            payload: {
              grantId,
              kind: g.kind,
              effect,
              scope: {
                tags: g.tags,
                ...(g.useResource ? { resource: 'res1' } : {}),
                ...(g.useActor ? { actor: ['constructor'] } : {}),
                ...(g.useRequester ? { requester: ['toString'] } : {}),
                ...(g.kind === 'one_off' || g.useItem ? { itemId: 'valueOf' } : {}),
              },
              ...(g.validFrom !== undefined
                ? { validFrom: g.validFrom, validUntil: g.validFrom + g.validSpan }
                : {}),
              ...(g.kind === 'one_off' ? { usesLeft: 1 } : {}),
              grantedBy: '__proto__',
              origin: g.kind === 'one_off' ? 'click' : 'profile',
            },
          });

          if (g.kind === 'one_off' && g.exhaustViaJudge && !g.revoked) {
            // Exhaust via a real matching intent.judge when active at g.validFrom ?? 100
            const judgeAt = g.validFrom ?? 100;
            const consumeEvents = exec({
              id: `exhaust-${String(i)}`,
              type: 'intent.judge',
              actor: 'system',
              at: judgeAt,
              payload: {
                intent: {
                  intentId: `exhaust-int-${String(i)}`,
                  actor: 'constructor',
                  itemId: 'valueOf',
                  itemIdProvenance: 'parsed',
                  kind: 'do',
                  resolution: 'parsed',
                  tags: [{ tag: g.tags[0]!, provenance: 'parsed' }],
                  ...(g.useResource ? { resource: { ref: 'res1', provenance: 'parsed' } } : {}),
                  ...(g.useRequester ? { requester: { party: 'toString', provenance: 'structural' } } : {}),
                  enforcement: 'pre_hook',
                },
              },
            });
            for (const usedEv of findEvents(consumeEvents, 'grant.used')) {
              if (usedEv.payload.usesLeft === 0) {
                zeroOneOffIds.add(usedEv.payload.grantId);
              }
            }
          }

          if (g.revoked) {
            const currentRev = getGrant(state, grantId)!.rev;
            exec({
              id: `revoke-${String(i)}`,
              type: 'grant.revoke',
              actor: '__proto__',
              expectedRev: currentRev,
              at: 11,
              payload: { grantId },
            });
          }
        }

        const baseIntent: Intent = {
          intentId: 'int-base',
          actor: 'constructor',
          kind: intentSpec.kind,
          resolution: intentSpec.resolution,
          tags: intentSpec.tags,
          enforcement: intentSpec.enforcement,
          ...(intentSpec.hasItem
            ? { itemId: 'valueOf', itemIdProvenance: 'parsed' as const }
            : {}),
          ...(intentSpec.hasResource
            ? { resource: { ref: 'res1', provenance: 'parsed' } }
            : {}),
          ...(intentSpec.hasRequester
            ? { requester: { party: 'toString', provenance: 'parsed' } }
            : {}),
        };

        const judge = (st: State, intent: Intent) => {
          const res = decide(deepFreeze(st), {
            id: 'j-probe',
            type: 'intent.judge',
            actor: 'system',
            at: intentSpec.at,
            payload: { intent },
          });
          expect(res.ok).toBe(true);
          if (!res.ok) {
            throw new Error('judge failed');
          }
          const judged = findEvents(res.events, 'intent.judged')[0];
          if (judged === undefined) {
            throw new Error('missing intent.judged');
          }
          return judged.payload;
        };

        const baseOut1 = judge(state, baseIntent);
        const baseOut2 = judge(state, baseIntent);

        // K12.4: determinism for same (state, intent)
        expect(baseOut1).toStrictEqual(baseOut2);

        // K11: exhausted one-off grants (usesLeft === 0) are never applied or consumed
        for (const gid of baseOut1.appliedGrants) {
          expect(zeroOneOffIds.has(gid)).toBe(false);
        }
        for (const gid of baseOut1.consumedGrants) {
          expect(zeroOneOffIds.has(gid)).toBe(false);
        }

        // K12.1: adding a standing deny or ask grant via grant.issue never loosens decision
        const prevState = state;
        exec({
          id: 'issue-extra-tight',
          type: 'grant.issue',
          actor: '__proto__',
          at: 12,
          payload: {
            grantId: 'g-extra-tight',
            kind: 'standing',
            effect: intentSpec.tightEffect,
            scope: { tags: intentSpec.tightTags },
            grantedBy: '__proto__',
            origin: 'profile',
          },
        });
        const tightOut = judge(state, baseIntent);
        state = prevState;
        expect(rankEffect(tightOut.decision)).toBeGreaterThanOrEqual(rankEffect(baseOut1.decision));

        // K12.2: adding any tag (with any provenance) never loosens decision
        const extraTagIntent: Intent = {
          ...baseIntent,
          tags: [...baseIntent.tags, { tag: intentSpec.extraTag, provenance: intentSpec.extraProv }],
        };
        const extraTagOut = judge(state, extraTagIntent);
        expect(rankEffect(extraTagOut.decision)).toBeGreaterThanOrEqual(
          rankEffect(baseOut1.decision),
        );

        // K12.3: downgrading resource/requester/tag provenance from 'parsed' to 'claimed' one item at a time never loosens decision
        const resClaimedIntent: Intent | undefined =
          baseIntent.resource !== undefined
            ? {
                ...baseIntent,
                resource: { ref: baseIntent.resource.ref, provenance: 'claimed' },
              }
            : undefined;
        const reqClaimedIntent: Intent | undefined =
          baseIntent.requester !== undefined
            ? {
                ...baseIntent,
                requester: { party: baseIntent.requester.party, provenance: 'claimed' },
              }
            : undefined;
        const resClaimedOut =
          resClaimedIntent !== undefined ? judge(state, resClaimedIntent) : undefined;
        const reqClaimedOut =
          reqClaimedIntent !== undefined ? judge(state, reqClaimedIntent) : undefined;

        if (resClaimedOut !== undefined) {
          expect(rankEffect(resClaimedOut.decision)).toBeGreaterThanOrEqual(
            rankEffect(baseOut1.decision),
          );
        }
        if (reqClaimedOut !== undefined) {
          expect(rankEffect(reqClaimedOut.decision)).toBeGreaterThanOrEqual(
            rankEffect(baseOut1.decision),
          );
        }
        if (
          resClaimedOut !== undefined &&
          reqClaimedOut !== undefined &&
          baseIntent.resource !== undefined &&
          baseIntent.requester !== undefined
        ) {
          const bothClaimedOut = judge(state, {
            ...baseIntent,
            resource: { ref: baseIntent.resource.ref, provenance: 'claimed' },
            requester: { party: baseIntent.requester.party, provenance: 'claimed' },
          });
          expect(rankEffect(bothClaimedOut.decision)).toBeGreaterThanOrEqual(
            rankEffect(resClaimedOut.decision),
          );
          expect(rankEffect(bothClaimedOut.decision)).toBeGreaterThanOrEqual(
            rankEffect(reqClaimedOut.decision),
          );
        }

        let tagDowngradeIntent: Intent = baseIntent;
        let tagDowngradeRank = rankEffect(baseOut1.decision);
        for (let tIdx = 0; tIdx < tagDowngradeIntent.tags.length; tIdx += 1) {
          const entry = tagDowngradeIntent.tags[tIdx];
          if (entry === undefined || entry.provenance !== 'parsed') {
            continue;
          }
          const nextTags = tagDowngradeIntent.tags.map((item, j) =>
            j === tIdx ? { ...item, provenance: 'claimed' as const } : item,
          );
          const nextIntent: Intent = { ...tagDowngradeIntent, tags: nextTags };
          const nextOut = judge(state, nextIntent);
          const nextRank = rankEffect(nextOut.decision);
          expect(nextRank).toBeGreaterThanOrEqual(tagDowngradeRank);
          tagDowngradeIntent = nextIntent;
          tagDowngradeRank = nextRank;
        }
      }),
      { numRuns, seed },
    );
  });
}

describe('Property-based invariants K1-K13 (fast-check)', () => {
  it('regression (fixed seed): covers all 24 commands, >= 30% acceptance rate, and K1-K11 + K13', () => {
    runSequenceProperty(1337, 300, true);
  });

  it('regression (seed 2747915317): child default unpausing earlier-ID parent settles in single tick (K13)', () => {
    runSequenceProperty(2747915317, 300, true);
  });

  it('random seed (>= 300 runs): covers all 24 commands, >= 30% acceptance rate, and K1-K11 + K13', () => {
    const freshSeed = (Date.now() ^ Math.floor(Math.random() * 0x7fffffff)) >>> 0;
    runSequenceProperty(freshSeed, 300, true);
  });

  it('regression (fixed seed): covers all 28 commands (including signal.*), >= 30% acceptance rate, and K1-K11 + K13', () => {
    runSequenceProperty(4042, 300, true, ALL_28_COMMAND_TYPES, { minLength: 25, maxLength: 75 });
  });

  it('random seed (>= 300 runs): covers all 28 commands (including signal.*), >= 30% acceptance rate, and K1-K11 + K13', () => {
    const freshSeed = ((Date.now() + 7919) ^ Math.floor(Math.random() * 0x7fffffff)) >>> 0;
    runSequenceProperty(freshSeed, 300, true, ALL_28_COMMAND_TYPES, { minLength: 25, maxLength: 75 });
  });

  it('regression (fixed seed): K11 exhausted one-offs and K12 all four properties via real commands', () => {
    runGrantJudgmentProperty(2026, 300);
  });

  it('regression (seed 2595193863): K12 provenance downgrade never loosens scoped grant', () => {
    runGrantJudgmentProperty(2595193863, 2000);
  });

  it('random seed (>= 2000 runs): K11 exhausted one-offs and K12 all four properties via real commands', () => {
    const freshSeed = ((Date.now() + 997) ^ Math.floor(Math.random() * 0x7fffffff)) >>> 0;
    runGrantJudgmentProperty(freshSeed, 2000);
  });
});

const V5_RESOURCES = ['res-x', 'res-y', '__proto__', 'res-extra'] as const;
const V5_REQUESTERS = ['toString', 'party-b', 'party-c', '__proto__'] as const;
const V5_ACTORS = ['constructor', 'toString', 'party-b'] as const;
const V5_ITEMS = ['valueOf', 'item-b', 'hasOwnProperty'] as const;

type V5JudgedPayload = Extract<Event, { type: 'intent.judged' }>['payload'];
type V5GrantUsedPayload = Extract<Event, { type: 'grant.used' }>['payload'];

function compareIdsTest(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function uniqueSortedTest(values: readonly string[]): string[] {
  return Array.from(new Set(values)).sort(compareIdsTest);
}

function setOraclePerTag(
  perTag: PerTagDecisions,
  tag: RiskTag,
  entry: PerTagDecisionEntry,
): void {
  switch (tag) {
    case 'destructive':
      perTag.destructive = entry;
      break;
    case 'prod_write':
      perTag.prod_write = entry;
      break;
    case 'prod_sensitive_read':
      perTag.prod_sensitive_read = entry;
      break;
    case 'spend':
      perTag.spend = entry;
      break;
    case 'owner_credential':
      perTag.owner_credential = entry;
      break;
    case 'commit_for_owner':
      perTag.commit_for_owner = entry;
      break;
    case 'info_leaves_org':
      perTag.info_leaves_org = entry;
      break;
    case 'others_property':
      perTag.others_property = entry;
      break;
    case 'mass_reach':
      perTag.mass_reach = entry;
      break;
  }
}

/**
 * Literal brute-force Cartesian oracle directly implementing Spec 001 v6 Section 5.4.
 */
function bruteForceJudgeV6(
  state: State,
  intent: Intent,
  at: number,
): { readonly judged: V5JudgedPayload; readonly used: readonly V5GrantUsedPayload[] } {
  const seenTags = new Set<RiskTag>();
  const effectiveTags: RiskTag[] = [];
  for (const t of intent.tags) {
    if (!seenTags.has(t.tag)) {
      seenTags.add(t.tag);
      effectiveTags.push(t.tag);
    }
  }
  if (intent.kind === 'do' && intent.resolution === 'unparsed' && !seenTags.has('prod_write')) {
    seenTags.add('prod_write');
    effectiveTags.push('prod_write');
  }
  effectiveTags.sort(compareIdsTest);

  const policyVersion = state.policy!.version;
  if (effectiveTags.length === 0) {
    return {
      judged: {
        intentId: intent.intentId,
        decision: 'allow',
        perTag: {},
        appliedGrants: [],
        uncertain: [],
        assumed: {},
        consumedGrants: [],
        policyVersion,
      },
      used: [],
    };
  }

  const resCertain =
    intent.resource !== undefined &&
    (intent.resource.provenance === 'parsed' || intent.resource.provenance === 'structural')
      ? intent.resource.ref
      : undefined;
  const reqCertain =
    intent.requester !== undefined &&
    (intent.requester.provenance === 'parsed' || intent.requester.provenance === 'structural')
      ? intent.requester.party
      : undefined;
  const itemCertain =
    intent.itemId !== undefined &&
    (intent.itemIdProvenance === 'parsed' || intent.itemIdProvenance === 'structural')
      ? intent.itemId
      : undefined;

  const uncertain: UncertainField[] = [];
  if (resCertain === undefined) {
    uncertain.push('resource');
  }
  if (reqCertain === undefined) {
    uncertain.push('requester');
  }
  if (itemCertain === undefined) {
    uncertain.push('itemId');
  }

  const potentiallyActive = listGrants(state).filter((g) => {
    if (g.revoked) {
      return false;
    }
    if (g.validFrom !== undefined && at < g.validFrom) {
      return false;
    }
    if (g.validUntil !== undefined && at > g.validUntil) {
      return false;
    }
    if (g.usesLeft !== undefined && g.usesLeft <= 0) {
      return false;
    }
    if (g.scope.actor !== undefined && !g.scope.actor.includes(intent.actor)) {
      return false;
    }
    return effectiveTags.some((t) => g.scope.tags.includes(t));
  });

  const resourceValues: ReadonlyArray<string | null> =
    resCertain !== undefined
      ? [resCertain]
      : [
          null,
          ...uniqueSortedTest(
            potentiallyActive.flatMap((g) =>
              g.scope.resource !== undefined ? [g.scope.resource] : [],
            ),
          ),
        ];
  const requesterValues: ReadonlyArray<string | null> =
    reqCertain !== undefined
      ? [reqCertain]
      : [null, ...uniqueSortedTest(potentiallyActive.flatMap((g) => g.scope.requester ?? []))];
  const itemValues: ReadonlyArray<string | null> =
    itemCertain !== undefined
      ? [itemCertain]
      : [
          null,
          ...uniqueSortedTest(
            potentiallyActive.flatMap((g) =>
              g.scope.itemId !== undefined ? [g.scope.itemId] : [],
            ),
          ),
        ];

  interface OracleOutcome {
    readonly res: string | null;
    readonly req: string | null;
    readonly item: string | null;
    readonly decision: Effect;
    readonly perTag: PerTagDecisions;
    readonly appliedGrants: string[];
    readonly consumedGrants: string[];
  }

  const scenarioField = (o: OracleOutcome, f: UncertainField): string | null =>
    f === 'resource' ? o.res : f === 'requester' ? o.req : o.item;

  const countNulls = (o: OracleOutcome): number =>
    uncertain.reduce((acc, f) => acc + (scenarioField(o, f) === null ? 1 : 0), 0);

  const beats = (cand: OracleOutcome, best: OracleOutcome): boolean => {
    const rankDiff = rankEffect(cand.decision) - rankEffect(best.decision);
    if (rankDiff !== 0) {
      return rankDiff > 0;
    }
    const nullDiff = countNulls(cand) - countNulls(best);
    if (nullDiff !== 0) {
      return nullDiff > 0;
    }
    for (const f of uncertain) {
      const a = scenarioField(cand, f);
      const b = scenarioField(best, f);
      if (a === b) {
        continue;
      }
      if (a === null) {
        return true;
      }
      if (b === null) {
        return false;
      }
      return compareIdsTest(a, b) < 0;
    }
    return false;
  };

  const canConsumeOneOff = (g: Grant): boolean => {
    if (g.scope.resource !== undefined && resCertain === undefined) {
      return false;
    }
    if (g.scope.requester !== undefined && reqCertain === undefined) {
      return false;
    }
    if (g.scope.itemId !== undefined && itemCertain === undefined) {
      return false;
    }
    return true;
  };

  let best: OracleOutcome | undefined;

  for (const res of resourceValues) {
    for (const req of requesterValues) {
      for (const item of itemValues) {
        const perTag: PerTagDecisions = {};
        const reliedIds: string[] = [];
        const oneOffsToConsume = new Set<string>();
        let overall: Effect | undefined;

        for (const tag of effectiveTags) {
          const matching: Grant[] = [];
          for (const g of potentiallyActive) {
            if (!g.scope.tags.includes(tag)) {
              continue;
            }
            if (g.scope.resource !== undefined && (res === null || g.scope.resource !== res)) {
              continue;
            }
            if (g.scope.requester !== undefined && (req === null || !g.scope.requester.includes(req))) {
              continue;
            }
            if (g.scope.itemId !== undefined && (item === null || g.scope.itemId !== item)) {
              continue;
            }
            matching.push(g);
          }

          const oneOffs = matching.filter((g) => g.kind === 'one_off');
          const standings = matching.filter((g) => g.kind === 'standing');

          let tagDecision: Effect;
          let tagGrants: string[];
          if (oneOffs.length > 0) {
            oneOffs.sort(
              (a, b) =>
                rankEffect(a.effect) - rankEffect(b.effect) || compareIdsTest(a.id, b.id),
            );
            const chosen = oneOffs[0]!;
            tagDecision = chosen.effect;
            tagGrants = [chosen.id];
            if (canConsumeOneOff(chosen)) {
              oneOffsToConsume.add(chosen.id);
            }
          } else if (standings.length > 0) {
            let strictest = standings[0]!.effect;
            for (const st of standings) {
              if (rankEffect(st.effect) > rankEffect(strictest)) {
                strictest = st.effect;
              }
            }
            tagDecision = strictest;
            tagGrants = standings
              .filter((st) => st.effect === strictest)
              .map((st) => st.id)
              .sort(compareIdsTest);
          } else {
            tagDecision = 'ask';
            tagGrants = [];
          }

          if (intent.enforcement === 'none' && tagDecision === 'allow') {
            tagDecision = 'allow_report';
          }

          setOraclePerTag(perTag, tag, { decision: tagDecision, grants: tagGrants });
          reliedIds.push(...tagGrants);
          overall =
            overall === undefined || rankEffect(tagDecision) > rankEffect(overall)
              ? tagDecision
              : overall;
        }

        const decision = overall!;
        const consumedGrants =
          decision === 'allow' || decision === 'allow_report'
            ? Array.from(oneOffsToConsume).sort(compareIdsTest)
            : [];
        const cand: OracleOutcome = {
          res,
          req,
          item,
          decision,
          perTag,
          appliedGrants: uniqueSortedTest(reliedIds),
          consumedGrants,
        };
        if (best === undefined || beats(cand, best)) {
          best = cand;
        }
      }
    }
  }

  const chosenBest = best!;
  const assumed: AssumedValues = {
    ...(resCertain === undefined ? { resource: chosenBest.res } : {}),
    ...(reqCertain === undefined ? { requester: chosenBest.req } : {}),
    ...(itemCertain === undefined ? { itemId: chosenBest.item } : {}),
  };

  return {
    judged: {
      intentId: intent.intentId,
      decision: chosenBest.decision,
      perTag: chosenBest.perTag,
      appliedGrants: chosenBest.appliedGrants,
      uncertain,
      assumed,
      consumedGrants: chosenBest.consumedGrants,
      policyVersion,
    },
    used: chosenBest.consumedGrants.map((grantId) => ({
      grantId,
      intentId: intent.intentId,
      usesLeft: getGrant(state, grantId)!.usesLeft! - 1,
    })),
  };
}

function buildV5ScaffoldState(): State {
  let state = initialState();
  const runInit = (cmd: Command) => {
    const d = decide(state, cmd);
    if (!d.ok) {
      throw new Error(`Scaffold failed: ${d.rejection.message}`);
    }
    for (const ev of d.events) {
      state = evolve(state, ev);
    }
  };
  runInit({
    id: 'v5-p0',
    type: 'policy.apply',
    actor: 'system',
    at: 0,
    payload: { version: 'v1', params: DEFAULT_POLICY_PARAMS },
  });
  for (const partyId of ['__proto__', 'constructor', 'toString', 'party-b', 'party-c'] as const) {
    runInit({
      id: `v5-reg-${partyId}`,
      type: 'party.register',
      actor: 'system',
      at: 0,
      payload: {
        partyId,
        kind: 'seat',
        roles: partyId === '__proto__' ? ['owner'] : [],
      },
    });
  }
  for (const itemId of V5_ITEMS) {
    runInit({
      id: `v5-open-${itemId}`,
      type: 'item.open',
      actor: 'constructor',
      at: 0,
      payload: { itemId, title: `Item ${itemId}`, responsible: 'constructor' },
    });
  }
  return state;
}

const V5_SCAFFOLD_STATE = buildV5ScaffoldState();

interface V5GrantSpec {
  readonly kind: 'standing' | 'one_off';
  readonly effect: Effect;
  readonly tags: readonly RiskTag[];
  readonly resource?: string | undefined;
  readonly requester?: readonly string[] | undefined;
  readonly actor?: readonly string[] | undefined;
  readonly itemId?: string | undefined;
  readonly validFrom?: number | undefined;
  readonly validSpan: number;
  readonly revoked: boolean;
  readonly exhaustViaJudge: boolean;
}

const v5GrantSpecArb: fc.Arbitrary<V5GrantSpec> = fc.record({
  kind: fc.constantFrom('standing' as const, 'one_off' as const),
  effect: fc.constantFrom(...EFFECTS),
  tags: fc.uniqueArray(fc.constantFrom(...RISK_TAGS), { minLength: 1, maxLength: 3 }),
  resource: fc.option(fc.constantFrom(...V5_RESOURCES.slice(0, 3)), { nil: undefined }),
  requester: fc.option(
    fc.uniqueArray(fc.constantFrom(...V5_REQUESTERS.slice(0, 3)), { minLength: 1, maxLength: 2 }),
    { nil: undefined },
  ),
  actor: fc.option(
    fc.uniqueArray(fc.constantFrom(...V5_ACTORS), { minLength: 1, maxLength: 2 }),
    { nil: undefined },
  ),
  itemId: fc.option(fc.constantFrom(...V5_ITEMS.slice(0, 2)), { nil: undefined }),
  validFrom: fc.option(fc.integer({ min: 0, max: 120 }), { nil: undefined }),
  validSpan: fc.integer({ min: 0, max: 150 }),
  revoked: fc.boolean(),
  exhaustViaJudge: fc.boolean(),
});

interface V5IntentSpec {
  readonly actor: string;
  readonly kind: 'say' | 'do';
  readonly resolution: 'parsed' | 'unparsed';
  readonly tags: ReadonlyArray<{ readonly tag: RiskTag; readonly provenance: Provenance }>;
  readonly resource?: { readonly ref: string; readonly provenance: Provenance } | undefined;
  readonly requester?: { readonly party: string; readonly provenance: Provenance } | undefined;
  readonly itemRef?: { readonly id: string; readonly provenance: Provenance } | undefined;
  readonly enforcement: 'pre_hook' | 'none';
  readonly at: number;
}

const v5IntentSpecArb: fc.Arbitrary<V5IntentSpec> = fc.record({
  actor: fc.constantFrom(...V5_ACTORS),
  kind: fc.constantFrom('say' as const, 'do' as const),
  resolution: fc.constantFrom('parsed' as const, 'unparsed' as const),
  tags: fc.array(
    fc.record({
      tag: fc.constantFrom(...RISK_TAGS),
      provenance: fc.constantFrom(...PROVENANCES),
    }),
    { maxLength: 4 },
  ),
  resource: fc.option(
    fc.record({
      ref: fc.constantFrom(...V5_RESOURCES),
      provenance: fc.constantFrom(...PROVENANCES),
    }),
    { nil: undefined },
  ),
  requester: fc.option(
    fc.record({
      party: fc.constantFrom(...V5_REQUESTERS),
      provenance: fc.constantFrom(...PROVENANCES),
    }),
    { nil: undefined },
  ),
  itemRef: fc.option(
    fc.record({
      id: fc.constantFrom(...V5_ITEMS),
      provenance: fc.constantFrom(...PROVENANCES),
    }),
    { nil: undefined },
  ),
  enforcement: fc.constantFrom('pre_hook' as const, 'none' as const),
  at: fc.integer({ min: 50, max: 150 }),
});

function buildIntentFromSpec(spec: V5IntentSpec): Intent {
  return {
    intentId: 'v5-int',
    actor: spec.actor,
    kind: spec.kind,
    resolution: spec.resolution,
    tags: [...spec.tags],
    enforcement: spec.enforcement,
    ...(spec.resource !== undefined ? { resource: spec.resource } : {}),
    ...(spec.requester !== undefined ? { requester: spec.requester } : {}),
    ...(spec.itemRef !== undefined
      ? { itemId: spec.itemRef.id, itemIdProvenance: spec.itemRef.provenance }
      : {}),
  };
}

function applyV5Grants(grantSpecs: readonly V5GrantSpec[]): State {
  let state = V5_SCAFFOLD_STATE;
  const runCmd = (cmd: Command) => {
    const d = decide(state, cmd);
    if (!d.ok) {
      throw new Error(`V5 setup rejected ${cmd.type}: ${d.rejection.message}`);
    }
    for (const ev of d.events) {
      state = evolve(state, ev);
    }
    return d.events;
  };

  for (let i = 0; i < grantSpecs.length; i += 1) {
    const g = grantSpecs[i]!;
    const grantId = i === 0 ? 'hasOwnProperty' : `vg-${String(i)}`;
    const effect: Effect =
      g.kind === 'one_off' && (g.effect === 'ask' || g.effect === 'deny') ? 'allow' : g.effect;
    const itemId = g.kind === 'one_off' ? (g.itemId ?? 'valueOf') : g.itemId;

    runCmd({
      id: `v5-issue-${String(i)}`,
      type: 'grant.issue',
      actor: '__proto__',
      at: 10,
      payload: {
        grantId,
        kind: g.kind,
        effect,
        scope: {
          tags: [...g.tags],
          ...(g.resource !== undefined ? { resource: g.resource } : {}),
          ...(g.actor !== undefined ? { actor: [...g.actor] } : {}),
          ...(g.requester !== undefined ? { requester: [...g.requester] } : {}),
          ...(itemId !== undefined ? { itemId } : {}),
        },
        ...(g.validFrom !== undefined
          ? { validFrom: g.validFrom, validUntil: g.validFrom + g.validSpan }
          : {}),
        ...(g.kind === 'one_off' ? { usesLeft: 1 } : {}),
        grantedBy: '__proto__',
        origin: g.kind === 'one_off' ? 'click' : 'profile',
      },
    });

    if (g.kind === 'one_off' && g.exhaustViaJudge && !g.revoked) {
      const judgeAt = g.validFrom ?? 100;
      const reqParty = g.requester?.[0];
      runCmd({
        id: `v5-exhaust-${String(i)}`,
        type: 'intent.judge',
        actor: 'system',
        at: judgeAt,
        payload: {
          intent: {
            intentId: `v5-exh-int-${String(i)}`,
            actor: g.actor?.[0] ?? 'constructor',
            itemId: itemId ?? 'valueOf',
            itemIdProvenance: 'parsed',
            kind: 'do',
            resolution: 'parsed',
            tags: [{ tag: g.tags[0]!, provenance: 'parsed' }],
            ...(g.resource !== undefined
              ? { resource: { ref: g.resource, provenance: 'parsed' } }
              : {}),
            ...(reqParty !== undefined
              ? { requester: { party: reqParty, provenance: 'structural' } }
              : {}),
            enforcement: 'pre_hook',
          },
        },
      });
    }

    if (g.revoked) {
      runCmd({
        id: `v5-revoke-${String(i)}`,
        type: 'grant.revoke',
        actor: '__proto__',
        expectedRev: getGrant(state, grantId)!.rev,
        at: 11,
        payload: { grantId },
      });
    }
  }
  return state;
}

function judgeV5(
  state: State,
  intent: Intent,
  at: number,
): { readonly judged: V5JudgedPayload; readonly used: readonly V5GrantUsedPayload[] } {
  const res = decide(state, {
    id: 'j-v5-probe',
    type: 'intent.judge',
    actor: 'system',
    at,
    payload: { intent },
  });
  expect(res.ok).toBe(true);
  if (!res.ok) {
    throw new Error(`intent.judge rejected: ${res.rejection.message}`);
  }
  const judged = findEvents(res.events, 'intent.judged')[0];
  if (judged === undefined) {
    throw new Error('missing intent.judged');
  }
  expect(judged.payload.intent).toEqual(intent);
  const { intent: _recordedIntent, ...decisionFields } = judged.payload;
  const used = findEvents(res.events, 'grant.used').map((e) => e.payload);
  return { judged: decisionFields, used };
}

function makeFreshSeed(salt: number): number {
  return ((Date.now() + salt) ^ Math.floor(Math.random() * 0x7fffffff)) >>> 0;
}

describe('Spec 001 v5 Section 5.4 properties (>= 2000 runs each, random seeds)', () => {
  const RUNS = 2000;

  it('Spec 5.4 P1: adding a standing deny or ask grant never loosens any intent decision', { timeout: 30_000 }, () => {
    const seed = makeFreshSeed(101);
    const extraGrantArb = fc.record({
      effect: fc.constantFrom('deny' as const, 'ask' as const),
      tags: fc.uniqueArray(fc.constantFrom(...RISK_TAGS), { minLength: 1, maxLength: 3 }),
      resource: fc.option(fc.constantFrom(...V5_RESOURCES.slice(0, 3)), { nil: undefined }),
      requester: fc.option(
        fc.uniqueArray(fc.constantFrom(...V5_REQUESTERS.slice(0, 3)), { minLength: 1, maxLength: 2 }),
        { nil: undefined },
      ),
      actor: fc.option(
        fc.uniqueArray(fc.constantFrom(...V5_ACTORS), { minLength: 1, maxLength: 2 }),
        { nil: undefined },
      ),
      itemId: fc.option(fc.constantFrom(...V5_ITEMS.slice(0, 2)), { nil: undefined }),
    });
    runWithSeed(seed, RUNS, () => {
      fc.assert(
        fc.property(
          fc.array(v5GrantSpecArb, { maxLength: 6 }),
          extraGrantArb,
          v5IntentSpecArb,
          (grantSpecs, extra, intentSpec) => {
            const state = applyV5Grants(grantSpecs);
            const intent = buildIntentFromSpec(intentSpec);
            const before = judgeV5(state, intent, intentSpec.at);

            const issued = decide(state, {
              id: 'p1-extra',
              type: 'grant.issue',
              actor: '__proto__',
              at: 12,
              payload: {
                grantId: 'p1-tight',
                kind: 'standing',
                effect: extra.effect,
                scope: {
                  tags: extra.tags,
                  ...(extra.resource !== undefined ? { resource: extra.resource } : {}),
                  ...(extra.actor !== undefined ? { actor: extra.actor } : {}),
                  ...(extra.requester !== undefined ? { requester: extra.requester } : {}),
                  ...(extra.itemId !== undefined ? { itemId: extra.itemId } : {}),
                },
                grantedBy: '__proto__',
                origin: 'profile',
              },
            });
            expect(issued.ok).toBe(true);
            if (!issued.ok) {
              throw new Error('extra grant issue failed');
            }
            const nextState = issued.events.reduce(evolve, state);
            const after = judgeV5(nextState, intent, intentSpec.at);
            expect(rankEffect(after.judged.decision)).toBeGreaterThanOrEqual(
              rankEffect(before.judged.decision),
            );
          },
        ),
        { numRuns: RUNS, seed },
      );
    });
  });

  it('Spec 5.4 P2: adding a tag of any provenance to an intent never loosens decision', { timeout: 30_000 }, () => {
    const seed = makeFreshSeed(202);
    runWithSeed(seed, RUNS, () => {
      fc.assert(
        fc.property(
          fc.array(v5GrantSpecArb, { maxLength: 6 }),
          v5IntentSpecArb,
          fc.constantFrom(...RISK_TAGS),
          fc.constantFrom(...PROVENANCES),
          (grantSpecs, intentSpec, extraTag, extraProv) => {
            const state = applyV5Grants(grantSpecs);
            const intent = buildIntentFromSpec(intentSpec);
            const before = judgeV5(state, intent, intentSpec.at);
            const withTag: Intent = {
              ...intent,
              tags: [...intent.tags, { tag: extraTag, provenance: extraProv }],
            };
            const after = judgeV5(state, withTag, intentSpec.at);
            expect(rankEffect(after.judged.decision)).toBeGreaterThanOrEqual(
              rankEffect(before.judged.decision),
            );
          },
        ),
        { numRuns: RUNS, seed },
      );
    });
  });

  it('Spec 5.4 P3: removing resource, requester, or itemId from an intent never loosens decision', { timeout: 30_000 }, () => {
    const seed = makeFreshSeed(303);
    runWithSeed(seed, RUNS, () => {
      fc.assert(
        fc.property(
          fc.array(v5GrantSpecArb, { maxLength: 6 }),
          v5IntentSpecArb,
          (grantSpecs, intentSpec) => {
            const state = applyV5Grants(grantSpecs);
            const intent = buildIntentFromSpec(intentSpec);
            const base = judgeV5(state, intent, intentSpec.at);
            const baseRank = rankEffect(base.judged.decision);

            if (intent.resource !== undefined) {
              const { resource: _r, ...noRes } = intent;
              const noResOut = judgeV5(state, noRes, intentSpec.at);
              expect(rankEffect(noResOut.judged.decision)).toBeGreaterThanOrEqual(baseRank);
            }
            if (intent.requester !== undefined) {
              const { requester: _q, ...noReq } = intent;
              const noReqOut = judgeV5(state, noReq, intentSpec.at);
              expect(rankEffect(noReqOut.judged.decision)).toBeGreaterThanOrEqual(baseRank);
            }
            if (intent.itemId !== undefined) {
              const { itemId: _m, itemIdProvenance: _mp, ...noItem } = intent;
              const noItemOut = judgeV5(state, noItem, intentSpec.at);
              expect(rankEffect(noItemOut.judged.decision)).toBeGreaterThanOrEqual(baseRank);
            }

            const {
              resource: _r2,
              requester: _q2,
              itemId: _m2,
              itemIdProvenance: _mp2,
              ...allRemoved
            } = intent;
            const allRemovedOut = judgeV5(state, allRemoved, intentSpec.at);
            expect(rankEffect(allRemovedOut.judged.decision)).toBeGreaterThanOrEqual(baseRank);
          },
        ),
        { numRuns: RUNS, seed },
      );
    });
  });

  it('Spec 5.4 P4: changing the value of a claimed item leaves decision unchanged', { timeout: 30_000 }, () => {
    const seed = makeFreshSeed(404);
    runWithSeed(seed, RUNS, () => {
      fc.assert(
        fc.property(
          fc.array(v5GrantSpecArb, { maxLength: 6 }),
          v5IntentSpecArb,
          fc.constantFrom(...V5_RESOURCES),
          fc.constantFrom(...V5_REQUESTERS),
          fc.constantFrom(...V5_ITEMS),
          (grantSpecs, intentSpec, altRes, altReq, altItem) => {
            const state = applyV5Grants(grantSpecs);
            const intent: Intent = {
              ...buildIntentFromSpec(intentSpec),
              resource: {
                ref: intentSpec.resource?.ref ?? V5_RESOURCES[0],
                provenance: 'claimed',
              },
              requester: {
                party: intentSpec.requester?.party ?? V5_REQUESTERS[0],
                provenance: 'claimed',
              },
              itemId: intentSpec.itemRef?.id ?? V5_ITEMS[0],
              itemIdProvenance: 'claimed',
            };
            const baseOut = judgeV5(state, intent, intentSpec.at);
            const swappedAllOut = judgeV5(
              state,
              {
                ...intent,
                resource: { ref: altRes, provenance: 'claimed' },
                requester: { party: altReq, provenance: 'claimed' },
                itemId: altItem,
                itemIdProvenance: 'claimed',
              },
              intentSpec.at,
            );
            expect(swappedAllOut.judged).toStrictEqual(baseOut.judged);
            expect(swappedAllOut.used).toStrictEqual(baseOut.used);
          },
        ),
        { numRuns: RUNS, seed },
      );
    });
  });

  it('Spec 5.4 P5: making more items uncertain never loosens decision', { timeout: 30_000 }, () => {
    const seed = makeFreshSeed(505);
    const degradeModeArb = fc.constantFrom('claimed' as const, 'omit' as const);
    runWithSeed(seed, RUNS, () => {
      fc.assert(
        fc.property(
          fc.array(v5GrantSpecArb, { maxLength: 6 }),
          v5IntentSpecArb,
          fc.constantFrom(...V5_RESOURCES),
          fc.constantFrom(...V5_REQUESTERS),
          fc.constantFrom(...V5_ITEMS),
          degradeModeArb,
          degradeModeArb,
          degradeModeArb,
          (grantSpecs, intentSpec, resRef, reqParty, itemId, resMode, reqMode, itemMode) => {
            const state = applyV5Grants(grantSpecs);
            const baseIntent: Intent = {
              intentId: 'v5-p5',
              actor: intentSpec.actor,
              kind: intentSpec.kind,
              resolution: intentSpec.resolution,
              tags: [...intentSpec.tags],
              enforcement: intentSpec.enforcement,
              resource: { ref: resRef, provenance: 'parsed' },
              requester: { party: reqParty, provenance: 'structural' },
              itemId,
              itemIdProvenance: 'parsed',
            };
            const out0 = judgeV5(state, baseIntent, intentSpec.at);

            const step1: Intent =
              resMode === 'claimed'
                ? { ...baseIntent, resource: { ref: resRef, provenance: 'claimed' } }
                : (({ resource: _r, ...rest }) => rest)(baseIntent);
            const out1 = judgeV5(state, step1, intentSpec.at);
            expect(rankEffect(out1.judged.decision)).toBeGreaterThanOrEqual(
              rankEffect(out0.judged.decision),
            );

            const step2: Intent =
              reqMode === 'claimed'
                ? { ...step1, requester: { party: reqParty, provenance: 'claimed' } }
                : (({ requester: _q, ...rest }) => rest)(step1);
            const out2 = judgeV5(state, step2, intentSpec.at);
            expect(rankEffect(out2.judged.decision)).toBeGreaterThanOrEqual(
              rankEffect(out1.judged.decision),
            );

            const step3: Intent =
              itemMode === 'claimed'
                ? { ...step2, itemId, itemIdProvenance: 'claimed' }
                : (({ itemId: _m, itemIdProvenance: _mp, ...rest }) => rest)(step2);
            const out3 = judgeV5(state, step3, intentSpec.at);
            expect(rankEffect(out3.judged.decision)).toBeGreaterThanOrEqual(
              rankEffect(out2.judged.decision),
            );
          },
        ),
        { numRuns: RUNS, seed },
      );
    });
  });

  it('Spec 5.4 P6: unrestricted standing allow plus scoped standing grant of same or looser effect never makes decision stricter', { timeout: 30_000 }, () => {
    const seed = makeFreshSeed(606);
    const scopedArb = fc.record({
      baseTags: fc.uniqueArray(fc.constantFrom(...RISK_TAGS), { minLength: 1, maxLength: 4 }),
      scopedSubCount: fc.integer({ min: 1, max: 4 }),
      resource: fc.option(fc.constantFrom(...V5_RESOURCES.slice(0, 3)), { nil: undefined }),
      requester: fc.option(
        fc.uniqueArray(fc.constantFrom(...V5_REQUESTERS.slice(0, 3)), { minLength: 1, maxLength: 2 }),
        { nil: undefined },
      ),
      actor: fc.option(
        fc.uniqueArray(fc.constantFrom(...V5_ACTORS), { minLength: 1, maxLength: 2 }),
        { nil: undefined },
      ),
      itemId: fc.option(fc.constantFrom(...V5_ITEMS.slice(0, 2)), { nil: undefined }),
    });
    runWithSeed(seed, RUNS, () => {
      fc.assert(
        fc.property(
          fc.array(v5GrantSpecArb, { maxLength: 5 }),
          scopedArb,
          v5IntentSpecArb,
          (otherGrants, sc, intentSpec) => {
            let state = applyV5Grants(otherGrants);
            const issueStanding = (st: State, grantId: string, scope: Grant['scope']): State => {
              const res = decide(st, {
                id: `p6-${grantId}`,
                type: 'grant.issue',
                actor: '__proto__',
                at: 12,
                payload: {
                  grantId,
                  kind: 'standing',
                  effect: 'allow',
                  scope,
                  grantedBy: '__proto__',
                  origin: 'profile',
                },
              });
              if (!res.ok) {
                throw new Error(`p6 issue failed: ${res.rejection.message}`);
              }
              return res.events.reduce(evolve, st);
            };

            state = issueStanding(state, 'p6-unrestricted-allow', { tags: sc.baseTags });
            const intent = buildIntentFromSpec(intentSpec);
            const before = judgeV5(state, intent, intentSpec.at);

            const subTags = sc.baseTags.slice(0, Math.min(sc.scopedSubCount, sc.baseTags.length));
            const scopedScope: Grant['scope'] = {
              tags: subTags,
              ...(sc.resource !== undefined ? { resource: sc.resource } : {}),
              ...(sc.actor !== undefined ? { actor: sc.actor } : {}),
              ...(sc.requester !== undefined ? { requester: sc.requester } : {}),
              ...(sc.itemId !== undefined ? { itemId: sc.itemId } : {}),
            };
            const afterState = issueStanding(state, 'p6-extra-scoped-allow', scopedScope);
            const after = judgeV5(afterState, intent, intentSpec.at);
            expect(rankEffect(after.judged.decision)).toBeLessThanOrEqual(
              rankEffect(before.judged.decision),
            );

            // Also verify on a clean state without masking deny/ask grants
            const pureBeforeState = issueStanding(V5_SCAFFOLD_STATE, 'p6-pure-allow', {
              tags: sc.baseTags,
            });
            const pureAfterState = issueStanding(pureBeforeState, 'p6-pure-scoped', scopedScope);
            const pureBefore = judgeV5(pureBeforeState, intent, intentSpec.at);
            const pureAfter = judgeV5(pureAfterState, intent, intentSpec.at);
            expect(rankEffect(pureAfter.judged.decision)).toBeLessThanOrEqual(
              rankEffect(pureBefore.judged.decision),
            );
          },
        ),
        { numRuns: RUNS, seed },
      );
    });
  });

  it('Spec 5.4 P7: downgrading provenance from parsed to claimed item by item (either order) never loosens decision', { timeout: 30_000 }, () => {
    const seed = makeFreshSeed(707);
    runWithSeed(seed, RUNS, () => {
      fc.assert(
        fc.property(
          fc.array(v5GrantSpecArb, { maxLength: 6 }),
          v5IntentSpecArb,
          fc.constantFrom(...V5_RESOURCES),
          fc.constantFrom(...V5_REQUESTERS),
          (grantSpecs, intentSpec, resRef, reqParty) => {
            const state = applyV5Grants(grantSpecs);
            const parsedTags = intentSpec.tags.map((t) => ({
              tag: t.tag,
              provenance: 'parsed' as const,
            }));
            const baseItem = intentSpec.itemRef?.id ?? V5_ITEMS[0];
            const baseIntent: Intent = {
              ...buildIntentFromSpec(intentSpec),
              tags: parsedTags,
              resource: { ref: resRef, provenance: 'parsed' },
              requester: { party: reqParty, provenance: 'parsed' },
              itemId: baseItem,
              itemIdProvenance: 'parsed',
            };

            const out0 = judgeV5(state, baseIntent, intentSpec.at);
            const r0 = rankEffect(out0.judged.decision);

            // Order A: resource -> requester -> itemId
            const a1 = judgeV5(
              state,
              { ...baseIntent, resource: { ref: resRef, provenance: 'claimed' } },
              intentSpec.at,
            );
            expect(rankEffect(a1.judged.decision)).toBeGreaterThanOrEqual(r0);

            const a2 = judgeV5(
              state,
              {
                ...baseIntent,
                resource: { ref: resRef, provenance: 'claimed' },
                requester: { party: reqParty, provenance: 'claimed' },
              },
              intentSpec.at,
            );
            expect(rankEffect(a2.judged.decision)).toBeGreaterThanOrEqual(
              rankEffect(a1.judged.decision),
            );

            const a3 = judgeV5(
              state,
              {
                ...baseIntent,
                resource: { ref: resRef, provenance: 'claimed' },
                requester: { party: reqParty, provenance: 'claimed' },
                itemIdProvenance: 'claimed',
              },
              intentSpec.at,
            );
            expect(rankEffect(a3.judged.decision)).toBeGreaterThanOrEqual(
              rankEffect(a2.judged.decision),
            );

            // Order B: requester first, then resource, then itemId
            const b1 = judgeV5(
              state,
              { ...baseIntent, requester: { party: reqParty, provenance: 'claimed' } },
              intentSpec.at,
            );
            expect(rankEffect(b1.judged.decision)).toBeGreaterThanOrEqual(r0);
            expect(rankEffect(a2.judged.decision)).toBeGreaterThanOrEqual(
              rankEffect(b1.judged.decision),
            );

            // Order C: itemId first
            const c1 = judgeV5(
              state,
              { ...baseIntent, itemIdProvenance: 'claimed' },
              intentSpec.at,
            );
            expect(rankEffect(c1.judged.decision)).toBeGreaterThanOrEqual(r0);
            expect(rankEffect(a3.judged.decision)).toBeGreaterThanOrEqual(
              rankEffect(c1.judged.decision),
            );

            // Tag provenance parsed -> claimed step-by-step
            let tagIntent = baseIntent;
            let tagRank = r0;
            for (let i = 0; i < tagIntent.tags.length; i += 1) {
              const nextTags = tagIntent.tags.map((entry, j) =>
                j === i ? { ...entry, provenance: 'claimed' as const } : entry,
              );
              tagIntent = { ...tagIntent, tags: nextTags };
              const nextRank = rankEffect(judgeV5(state, tagIntent, intentSpec.at).judged.decision);
              expect(nextRank).toBeGreaterThanOrEqual(tagRank);
              tagRank = nextRank;
            }
          },
        ),
        { numRuns: RUNS, seed },
      );
    });
  });

  it('Spec 5.4 P8: judgment is deterministic for (state, intent) and matches full Cartesian enumeration', { timeout: 30_000 }, () => {
    const seed = makeFreshSeed(808);
    runWithSeed(seed, RUNS, () => {
      fc.assert(
        fc.property(
          fc.array(v5GrantSpecArb, { maxLength: 6 }),
          v5IntentSpecArb,
          (grantSpecs, intentSpec) => {
            const state = applyV5Grants(grantSpecs);
            const intent = buildIntentFromSpec(intentSpec);
            const run1 = judgeV5(state, intent, intentSpec.at);
            const run2 = judgeV5(state, intent, intentSpec.at);
            expect(run1).toStrictEqual(run2);

            const oracle = bruteForceJudgeV6(state, intent, intentSpec.at);
            expect(run1.judged).toStrictEqual(oracle.judged);
            expect(run1.used).toStrictEqual(oracle.used);
          },
        ),
        { numRuns: RUNS, seed },
      );
    });
  });

  it('Spec 5.4 P9: claiming itemId provenance is never looser than parsed/structural or omitting itemId', { timeout: 30_000 }, () => {
    const seed = makeFreshSeed(909);
    runWithSeed(seed, RUNS, () => {
      fc.assert(
        fc.property(
          fc.array(v5GrantSpecArb, { maxLength: 6 }),
          v5IntentSpecArb,
          fc.constantFrom(...V5_ITEMS),
          (grantSpecs, intentSpec, chosenItem) => {
            const state = applyV5Grants(grantSpecs);
            const base = buildIntentFromSpec(intentSpec);
            const parsedOut = judgeV5(
              state,
              { ...base, itemId: chosenItem, itemIdProvenance: 'parsed' },
              intentSpec.at,
            );
            const structuralOut = judgeV5(
              state,
              { ...base, itemId: chosenItem, itemIdProvenance: 'structural' },
              intentSpec.at,
            );
            const claimedOut = judgeV5(
              state,
              { ...base, itemId: chosenItem, itemIdProvenance: 'claimed' },
              intentSpec.at,
            );
            const { itemId: _m, itemIdProvenance: _mp, ...omittedIntent } = base;
            const omittedOut = judgeV5(state, omittedIntent, intentSpec.at);

            expect(rankEffect(claimedOut.judged.decision)).toBeGreaterThanOrEqual(
              rankEffect(parsedOut.judged.decision),
            );
            expect(rankEffect(claimedOut.judged.decision)).toBeGreaterThanOrEqual(
              rankEffect(structuralOut.judged.decision),
            );
            expect(rankEffect(claimedOut.judged.decision)).toBeGreaterThanOrEqual(
              rankEffect(omittedOut.judged.decision),
            );
            expect(claimedOut).toStrictEqual(omittedOut);
          },
        ),
        { numRuns: RUNS, seed },
      );
    });
  });

  it('Spec 5.4 P10: consumedGrants never includes a one-off grant constraining an uncertain field', { timeout: 30_000 }, () => {
    const seed = makeFreshSeed(1010);
    runWithSeed(seed, RUNS, () => {
      fc.assert(
        fc.property(
          fc.array(v5GrantSpecArb, { maxLength: 6 }),
          v5IntentSpecArb,
          (grantSpecs, intentSpec) => {
            const state = applyV5Grants(grantSpecs);
            const intent = buildIntentFromSpec(intentSpec);
            const actual = judgeV5(state, intent, intentSpec.at);
            const oracle = bruteForceJudgeV6(state, intent, intentSpec.at);
            expect(actual.judged).toStrictEqual(oracle.judged);
            expect(actual.used).toStrictEqual(oracle.used);

            const uncertainSet = new Set(actual.judged.uncertain);
            const appliedSet = new Set(actual.judged.appliedGrants);
            for (const gid of actual.judged.consumedGrants) {
              expect(appliedSet.has(gid)).toBe(true);
              const grant = getGrant(state, gid)!;
              expect(grant.kind).toBe('one_off');
              if (grant.scope.resource !== undefined) {
                expect(uncertainSet.has('resource')).toBe(false);
              }
              if (grant.scope.requester !== undefined) {
                expect(uncertainSet.has('requester')).toBe(false);
              }
              if (grant.scope.itemId !== undefined) {
                expect(uncertainSet.has('itemId')).toBe(false);
              }
            }
          },
        ),
        { numRuns: RUNS, seed },
      );
    });
  });

  it('Spec 5.4 P11 (Step 9 wide-requester): grants with 33..64 requesters plus overlapping one-off grants match Cartesian oracle', { timeout: 60_000 }, () => {
    const seed = makeFreshSeed(1111);
    const widePartyIds: string[] = [];
    let wideScaffold = V5_SCAFFOLD_STATE;
    for (let i = 0; i < 64; i += 1) {
      const pid = `wq-${String(i).padStart(2, '0')}`;
      widePartyIds.push(pid);
      const reg = decide(wideScaffold, {
        id: `w6-reg-${pid}`,
        type: 'party.register',
        actor: 'system',
        at: 0,
        payload: { partyId: pid, kind: 'seat', roles: [] },
      });
      if (!reg.ok) {
        throw new Error('wide party register failed');
      }
      wideScaffold = reg.events.reduce(evolve, wideScaffold);
    }

    const wideGrantArb = fc.record({
      kind: fc.constantFrom('standing' as const, 'one_off' as const),
      standingEffect: fc.constantFrom('deny' as const, 'ask' as const, 'allow_report' as const, 'allow' as const),
      oneOffEffect: fc.constantFrom('allow' as const, 'allow_report' as const),
      tags: fc.uniqueArray(fc.constantFrom(...RISK_TAGS.slice(0, 4)), { minLength: 1, maxLength: 3 }),
      resource: fc.option(fc.constantFrom('res-x', 'res-y'), { nil: undefined }),
      useItemScope: fc.boolean(),
      useWideList: fc.boolean(),
      startIdx: fc.integer({ min: 0, max: 31 }),
      spanWide: fc.integer({ min: 33, max: 64 }),
      spanNarrow: fc.integer({ min: 1, max: 20 }),
      includeZero: fc.boolean(),
    });

    const wideIntentArb = fc.record({
      tags: fc.uniqueArray(fc.constantFrom(...RISK_TAGS.slice(0, 4)), { minLength: 1, maxLength: 3 }),
      resourceProv: fc.constantFrom('parsed' as const, 'claimed' as const, 'omit' as const),
      itemProv: fc.constantFrom('parsed' as const, 'claimed' as const, 'omit' as const),
      reqOmit: fc.boolean(),
      enforcement: fc.constantFrom('pre_hook' as const, 'none' as const),
    });

    runWithSeed(seed, RUNS, () => {
      fc.assert(
        fc.property(
          fc.array(wideGrantArb, { minLength: 1, maxLength: 5 }),
          wideIntentArb,
          (specs, iSpec) => {
            let state = wideScaffold;
            for (let i = 0; i < specs.length; i += 1) {
              const g = specs[i]!;
              const isOneOff = g.kind === 'one_off';
              const reqStart = g.includeZero ? 0 : g.startIdx;
              const reqLen = g.useWideList ? g.spanWide : g.spanNarrow;
              const reqSlice = widePartyIds.slice(reqStart, Math.min(64, reqStart + reqLen));
              const finalReqs =
                reqSlice.length === 0 ? [widePartyIds[0]!] : reqSlice;
              const issued = decide(state, {
                id: `w6-gi-${String(i)}`,
                type: 'grant.issue',
                actor: '__proto__',
                at: 10,
                payload: {
                  grantId: `wg-${String(i)}`,
                  kind: isOneOff ? 'one_off' : 'standing',
                  effect: isOneOff ? g.oneOffEffect : g.standingEffect,
                  scope: {
                    tags: [...g.tags],
                    ...(g.resource !== undefined ? { resource: g.resource } : {}),
                    requester: finalReqs,
                    ...(isOneOff || g.useItemScope ? { itemId: 'valueOf' } : {}),
                  },
                  ...(isOneOff ? { usesLeft: 1 } : {}),
                  grantedBy: '__proto__',
                  origin: isOneOff ? 'click' : 'profile',
                },
              });
              if (!issued.ok) {
                throw new Error(`w6 grant.issue failed: ${issued.rejection.message}`);
              }
              state = issued.events.reduce(evolve, state);
            }

            const intent: Intent = {
              intentId: 'w6-int',
              actor: 'constructor',
              kind: 'do',
              resolution: 'parsed',
              tags: iSpec.tags.map((tag) => ({ tag, provenance: 'parsed' })),
              ...(iSpec.resourceProv !== 'omit'
                ? { resource: { ref: 'res-x', provenance: iSpec.resourceProv } }
                : {}),
              ...(iSpec.itemProv !== 'omit'
                ? { itemId: 'valueOf', itemIdProvenance: iSpec.itemProv }
                : {}),
              ...(!iSpec.reqOmit
                ? { requester: { party: 'wq-00', provenance: 'claimed' } }
                : {}),
              enforcement: iSpec.enforcement,
            };

            const actual = judgeV5(state, intent, 50);
            const oracle = bruteForceJudgeV6(state, intent, 50);
            expect(actual.judged).toStrictEqual(oracle.judged);
            expect(actual.used).toStrictEqual(oracle.used);
          },
        ),
        { numRuns: RUNS, seed },
      );
    });
  });

  it('Spec 5.4 P12 (Step 4 tie-break): tied worst-case scenarios strictly follow max-nulls and resource->requester->itemId code-point order', { timeout: 30_000 }, () => {
    const seed = makeFreshSeed(1212);
    const tieGrantArb = fc.record({
      kind: fc.constantFrom('standing' as const, 'one_off' as const),
      tags: fc.uniqueArray(fc.constantFrom(...RISK_TAGS.slice(0, 3)), { minLength: 1, maxLength: 2 }),
      resource: fc.option(fc.constantFrom('res-x', 'res-y', '__proto__'), { nil: undefined }),
      requester: fc.option(
        fc.uniqueArray(fc.constantFrom('toString', 'party-b', '__proto__'), { minLength: 1, maxLength: 2 }),
        { nil: undefined },
      ),
      itemId: fc.option(fc.constantFrom('valueOf', 'item-b'), { nil: undefined }),
      effect: fc.constantFrom('deny' as const, 'ask' as const, 'allow_report' as const, 'allow' as const),
      oneOffEffect: fc.constantFrom('allow_report' as const, 'allow' as const),
    });

    runWithSeed(seed, RUNS, () => {
      fc.assert(
        fc.property(
          fc.array(tieGrantArb, { minLength: 2, maxLength: 6 }),
          v5IntentSpecArb,
          (specs, intentSpec) => {
            let state = V5_SCAFFOLD_STATE;
            const baseAllow = decide(state, {
              id: 'tb-base-allow',
              type: 'grant.issue',
              actor: '__proto__',
              at: 10,
              payload: {
                grantId: 'tb-base-allow',
                kind: 'standing',
                effect: 'allow',
                scope: { tags: [...RISK_TAGS.slice(0, 3)] },
                grantedBy: '__proto__',
                origin: 'profile',
              },
            });
            if (!baseAllow.ok) {
              throw new Error('tb base allow failed');
            }
            state = baseAllow.events.reduce(evolve, state);

            for (let i = 0; i < specs.length; i += 1) {
              const g = specs[i]!;
              const isOneOff = g.kind === 'one_off';
              const res = decide(state, {
                id: `tb-gi-${String(i)}`,
                type: 'grant.issue',
                actor: '__proto__',
                at: 10,
                payload: {
                  grantId: `tb-g-${String(i)}`,
                  kind: isOneOff ? 'one_off' : 'standing',
                  effect: isOneOff ? g.oneOffEffect : g.effect,
                  scope: {
                    tags: [...g.tags],
                    ...(g.resource !== undefined ? { resource: g.resource } : {}),
                    ...(g.requester !== undefined ? { requester: [...g.requester] } : {}),
                    ...(isOneOff ? { itemId: g.itemId ?? 'valueOf' } : g.itemId !== undefined ? { itemId: g.itemId } : {}),
                  },
                  ...(isOneOff ? { usesLeft: 1 } : {}),
                  grantedBy: '__proto__',
                  origin: isOneOff ? 'click' : 'profile',
                },
              });
              if (!res.ok) {
                throw new Error(`tb grant failed: ${res.rejection.message}`);
              }
              state = res.events.reduce(evolve, state);
            }

            const intent = buildIntentFromSpec({
              ...intentSpec,
              tags: RISK_TAGS.slice(0, 3).map((tag) => ({ tag, provenance: 'parsed' })),
            });
            const actual = judgeV5(state, intent, 50);
            const oracle = bruteForceJudgeV6(state, intent, 50);
            expect(actual.judged).toStrictEqual(oracle.judged);
            expect(actual.used).toStrictEqual(oracle.used);
          },
        ),
        { numRuns: RUNS, seed },
      );
    });
  });
});
