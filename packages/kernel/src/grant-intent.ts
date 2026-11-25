import {
  assertNever,
  checkActorExists,
  checkExpectedRev,
  checkPartyExists,
  compareIds,
  effectRank,
  hasRole,
  ok,
  reject,
  strictestEffect,
  uniqueSortedStrings,
} from './helpers.js';
import { getById, hasId, valuesOf } from './records.js';
import type {
  AssumedValues,
  Command,
  Decision,
  Effect,
  Event,
  Grant,
  Intent,
  IntentDenyReason,
  PerTagDecisionEntry,
  PerTagDecisions,
  PolicyState,
  RiskTag,
  State,
  UncertainField,
} from './schemas.js';

function cloneIntent(intent: Intent): Intent {
  return {
    intentId: intent.intentId,
    actor: intent.actor,
    ...(intent.itemId !== undefined ? { itemId: intent.itemId } : {}),
    ...(intent.itemIdProvenance !== undefined
      ? { itemIdProvenance: intent.itemIdProvenance }
      : {}),
    ...(intent.deliveryId !== undefined ? { deliveryId: intent.deliveryId } : {}),
    ...(intent.sessionRole !== undefined ? { sessionRole: intent.sessionRole } : {}),
    ...(intent.hardDeny !== undefined ? { hardDeny: intent.hardDeny } : {}),
    kind: intent.kind,
    resolution: intent.resolution,
    tags: intent.tags.map((t) => ({ tag: t.tag, provenance: t.provenance })),
    ...(intent.resource !== undefined
      ? { resource: { ref: intent.resource.ref, provenance: intent.resource.provenance } }
      : {}),
    ...(intent.requester !== undefined
      ? { requester: { party: intent.requester.party, provenance: intent.requester.provenance } }
      : {}),
    enforcement: intent.enforcement,
  };
}

function setPerTagEntry(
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
    default:
      assertNever(tag);
  }
}

export function handleGrantIssue(
  state: State,
  cmd: Extract<Command, { type: 'grant.issue' }>,
): Decision {
  const p = cmd.payload;

  const actorMissing = checkActorExists(state, cmd.actor);
  if (actorMissing !== null) {
    return { ok: false, rejection: actorMissing };
  }

  const grantedByMissing = checkPartyExists(state, p.grantedBy, 'grantedBy');
  if (grantedByMissing !== null) {
    return { ok: false, rejection: grantedByMissing };
  }

  for (const actorId of p.scope.actor ?? []) {
    const missing = checkPartyExists(state, actorId, 'scope.actor');
    if (missing !== null) {
      return { ok: false, rejection: missing };
    }
  }

  for (const reqId of p.scope.requester ?? []) {
    const missing = checkPartyExists(state, reqId, 'scope.requester');
    if (missing !== null) {
      return { ok: false, rejection: missing };
    }
  }

  if (p.scope.itemId !== undefined && !hasId(state.items, p.scope.itemId)) {
    return reject('not_found', `Scoped item '${p.scope.itemId}' does not exist`, {
      itemId: p.scope.itemId,
    });
  }

  if (!hasRole(state, p.grantedBy, 'owner')) {
    return reject('forbidden', `Granting party '${p.grantedBy}' does not have the 'owner' role`);
  }

  if (cmd.actor !== 'system' && cmd.actor !== p.grantedBy) {
    return reject(
      'forbidden',
      "Only 'system' or the granting owner themselves may issue this grant",
    );
  }

  if (hasId(state.grants, p.grantId)) {
    return reject('already_exists', `Grant '${p.grantId}' already exists`, {
      grantId: p.grantId,
    });
  }

  return ok([
    {
      type: 'grant.issued',
      v: 1,
      at: cmd.at,
      causedBy: cmd.id,
      actor: cmd.actor,
      payload: {
        grantId: p.grantId,
        kind: p.kind,
        effect: p.effect,
        scope: {
          tags: [...p.scope.tags],
          ...(p.scope.resource !== undefined ? { resource: p.scope.resource } : {}),
          ...(p.scope.actor !== undefined ? { actor: [...p.scope.actor] } : {}),
          ...(p.scope.requester !== undefined ? { requester: [...p.scope.requester] } : {}),
          ...(p.scope.itemId !== undefined ? { itemId: p.scope.itemId } : {}),
        },
        grantedBy: p.grantedBy,
        origin: p.origin,
        ...(p.validFrom !== undefined ? { validFrom: p.validFrom } : {}),
        ...(p.validUntil !== undefined ? { validUntil: p.validUntil } : {}),
        ...(p.usesLeft !== undefined ? { usesLeft: p.usesLeft } : {}),
      },
    },
  ]);
}

export function handleGrantRevoke(
  state: State,
  cmd: Extract<Command, { type: 'grant.revoke' }>,
): Decision {
  const actorMissing = checkActorExists(state, cmd.actor);
  if (actorMissing !== null) {
    return { ok: false, rejection: actorMissing };
  }

  const grant = getById(state.grants, cmd.payload.grantId);
  if (grant === undefined) {
    return reject('not_found', `Grant '${cmd.payload.grantId}' does not exist`);
  }

  if (cmd.actor !== 'system' && !hasRole(state, cmd.actor, 'owner')) {
    return reject('forbidden', "Only 'system' or an 'owner' may revoke grants");
  }

  const stale = checkExpectedRev(cmd.expectedRev, grant.rev, `Grant '${grant.id}'`);
  if (stale !== null) {
    return { ok: false, rejection: stale };
  }

  if (grant.revoked) {
    return reject('invalid_state', `Grant '${grant.id}' is already revoked`);
  }

  return ok([
    {
      type: 'grant.revoked',
      v: 1,
      at: cmd.at,
      causedBy: cmd.id,
      actor: cmd.actor,
      payload: { grantId: grant.id },
    },
  ]);
}

type IntentPayload = Extract<Command, { type: 'intent.judge' }>['payload']['intent'];

interface Scenario {
  readonly resource: string | null;
  readonly requester: string | null;
  readonly itemId: string | null;
}

interface IndexedGrant {
  readonly grant: Grant;
  readonly rank: number;
  readonly isOneOff: boolean;
  readonly tagMask: number;
  readonly resource: string | undefined;
  readonly itemId: string | undefined;
  readonly requesterSet: ReadonlySet<string> | undefined;
  readonly sortedRequesters: readonly string[] | undefined;
}

const INF_ONE_OFF_RANK = 99;
const ASK_RANK = 2;
const ALLOW_RANK = 0;
const ALLOW_REPORT_RANK = 1;
const WIDE_REQUESTER_THRESHOLD = 32;

function pairKey(a: string, b: string): string {
  return `${String(a.length)}:${a}:${b}`;
}

function tripleKey(a: string, b: string, c: string): string {
  return `${String(a.length)}:${a}:${String(b.length)}:${b}:${c}`;
}

function partKey(v: string | null): string {
  return v === null ? '0:' : `1:${String(v.length)}:${v}`;
}

function scenarioKey(s: Scenario): string {
  return `${partKey(s.resource)}|${partKey(s.requester)}|${partKey(s.itemId)}`;
}

function scenarioFieldValue(s: Scenario, field: UncertainField): string | null {
  switch (field) {
    case 'resource':
      return s.resource;
    case 'requester':
      return s.requester;
    case 'itemId':
      return s.itemId;
    default:
      return assertNever(field);
  }
}

function countScenarioNulls(s: Scenario, uncertain: readonly UncertainField[]): number {
  let nulls = 0;
  for (const field of uncertain) {
    if (scenarioFieldValue(s, field) === null) {
      nulls += 1;
    }
  }
  return nulls;
}

function compareScenarioLex(
  a: Scenario,
  b: Scenario,
  uncertain: readonly UncertainField[],
): number {
  for (const field of uncertain) {
    const va = scenarioFieldValue(a, field);
    const vb = scenarioFieldValue(b, field);
    if (va === vb) {
      continue;
    }
    if (va === null) {
      return -1;
    }
    if (vb === null) {
      return 1;
    }
    const cmp = compareIds(va, vb);
    if (cmp !== 0) {
      return cmp;
    }
  }
  return 0;
}

function isBetterScenario(
  cand: Scenario,
  candRank: number,
  best: Scenario,
  bestRank: number,
  uncertain: readonly UncertainField[],
): boolean {
  if (candRank !== bestRank) {
    return candRank > bestRank;
  }
  const candNulls = countScenarioNulls(cand, uncertain);
  const bestNulls = countScenarioNulls(best, uncertain);
  if (candNulls !== bestNulls) {
    return candNulls > bestNulls;
  }
  return compareScenarioLex(cand, best, uncertain) < 0;
}

function computeTagMask(grantTags: readonly RiskTag[], effectiveTags: readonly RiskTag[]): number {
  let mask = 0;
  for (let t = 0; t < effectiveTags.length; t += 1) {
    const tag = effectiveTags[t];
    if (tag !== undefined && grantTags.includes(tag)) {
      mask |= 1 << t;
    }
  }
  return mask;
}

function pushIndexed(map: Map<string, IndexedGrant[]>, key: string, ig: IndexedGrant): void {
  const existing = map.get(key);
  if (existing === undefined) {
    map.set(key, [ig]);
  } else {
    existing.push(ig);
  }
}

function doesGrantMatchScenario(grant: Grant, tag: RiskTag, at: number, actor: string, s: Scenario): boolean {
  if (grant.revoked) {
    return false;
  }
  if (grant.validFrom !== undefined && at < grant.validFrom) {
    return false;
  }
  if (grant.validUntil !== undefined && at > grant.validUntil) {
    return false;
  }
  if (grant.usesLeft !== undefined && grant.usesLeft <= 0) {
    return false;
  }
  if (!grant.scope.tags.includes(tag)) {
    return false;
  }
  if (grant.scope.actor !== undefined && !grant.scope.actor.includes(actor)) {
    return false;
  }
  if (grant.scope.resource !== undefined) {
    if (s.resource === null || s.resource !== grant.scope.resource) {
      return false;
    }
  }
  if (grant.scope.requester !== undefined) {
    if (s.requester === null || !grant.scope.requester.includes(s.requester)) {
      return false;
    }
  }
  if (grant.scope.itemId !== undefined) {
    if (s.itemId === null || s.itemId !== grant.scope.itemId) {
      return false;
    }
  }
  return true;
}

function collectEffectiveTags(intent: IntentPayload): RiskTag[] {
  const seen = new Set<RiskTag>();
  const tags: RiskTag[] = [];
  for (const entry of intent.tags) {
    if (!seen.has(entry.tag)) {
      seen.add(entry.tag);
      tags.push(entry.tag);
    }
  }
  if (intent.kind === 'do' && intent.resolution === 'unparsed' && !seen.has('prod_write')) {
    seen.add('prod_write');
    tags.push('prod_write');
  }
  return tags.sort(compareIds);
}

function isOneOffConsumable(
  grant: Grant,
  resourceCertain: string | undefined,
  requesterCertain: string | undefined,
  itemCertain: string | undefined,
): boolean {
  if (grant.scope.resource !== undefined && resourceCertain === undefined) {
    return false;
  }
  if (grant.scope.requester !== undefined && requesterCertain === undefined) {
    return false;
  }
  if (grant.scope.itemId !== undefined && itemCertain === undefined) {
    return false;
  }
  return true;
}

interface OneOffBlockerIndex {
  readonly unrestrictedAnyMask: number;
  readonly unrestrictedAllowMask: number;
  readonly byRequesterMask: ReadonlyMap<string, number>;
}

interface ScenarioEvaluator {
  readonly eligible: readonly IndexedGrant[];
  readonly evaluateRank: (s: Scenario) => number;
  readonly collectCandidates: (
    s0: Scenario,
    resourceCertain: string | undefined,
    requesterCertain: string | undefined,
    itemCertain: string | undefined,
  ) => Scenario[];
}

function buildScenarioEvaluator(
  allGrantValues: readonly Grant[],
  effectiveTags: readonly RiskTag[],
  at: number,
  intent: IntentPayload,
  resourceCertain: string | undefined,
  requesterCertain: string | undefined,
  itemCertain: string | undefined,
): ScenarioEvaluator {
  const tagCount = effectiveTags.length;
  const downgradeAllow = intent.enforcement === 'none';

  const baseOneOffRank: number[] = [];
  const baseStandingRank: number[] = [];
  for (let t = 0; t < tagCount; t += 1) {
    baseOneOffRank.push(INF_ONE_OFF_RANK);
    baseStandingRank.push(-1);
  }

  const byR = new Map<string, IndexedGrant[]>();
  const byQ = new Map<string, IndexedGrant[]>();
  const byM = new Map<string, IndexedGrant[]>();
  const byRQ = new Map<string, IndexedGrant[]>();
  const byRM = new Map<string, IndexedGrant[]>();
  const byQM = new Map<string, IndexedGrant[]>();
  const byRQM = new Map<string, IndexedGrant[]>();
  const wide00: IndexedGrant[] = [];
  const wideByR = new Map<string, IndexedGrant[]>();
  const wideByM = new Map<string, IndexedGrant[]>();
  const wideByRM = new Map<string, IndexedGrant[]>();
  const oneOffUnconstrainedItem: IndexedGrant[] = [];
  const oneOffByItem = new Map<string, IndexedGrant[]>();
  const eligible: IndexedGrant[] = [];

  for (const grant of allGrantValues) {
    if (grant.revoked) {
      continue;
    }
    if (grant.validFrom !== undefined && at < grant.validFrom) {
      continue;
    }
    if (grant.validUntil !== undefined && at > grant.validUntil) {
      continue;
    }
    if (grant.usesLeft !== undefined && grant.usesLeft <= 0) {
      continue;
    }
    if (grant.scope.actor !== undefined && !grant.scope.actor.includes(intent.actor)) {
      continue;
    }
    if (
      resourceCertain !== undefined &&
      grant.scope.resource !== undefined &&
      grant.scope.resource !== resourceCertain
    ) {
      continue;
    }
    if (
      requesterCertain !== undefined &&
      grant.scope.requester !== undefined &&
      !grant.scope.requester.includes(requesterCertain)
    ) {
      continue;
    }
    if (
      itemCertain !== undefined &&
      grant.scope.itemId !== undefined &&
      grant.scope.itemId !== itemCertain
    ) {
      continue;
    }

    const tagMask = computeTagMask(grant.scope.tags, effectiveTags);
    if (tagMask === 0) {
      continue;
    }

    const sortedRequesters =
      grant.scope.requester !== undefined ? uniqueSortedStrings(grant.scope.requester) : undefined;
    const requesterSet = sortedRequesters !== undefined ? new Set(sortedRequesters) : undefined;

    const ig: IndexedGrant = {
      grant,
      rank: effectRank(grant.effect),
      isOneOff: grant.kind === 'one_off',
      tagMask,
      resource: grant.scope.resource,
      itemId: grant.scope.itemId,
      requesterSet,
      sortedRequesters,
    };
    eligible.push(ig);
    if (ig.isOneOff) {
      if (ig.itemId === undefined) {
        oneOffUnconstrainedItem.push(ig);
      } else {
        pushIndexed(oneOffByItem, ig.itemId, ig);
      }
    }

    const r = ig.resource;
    const m = ig.itemId;
    if (sortedRequesters === undefined) {
      if (r === undefined && m === undefined) {
        for (let t = 0; t < tagCount; t += 1) {
          if ((tagMask & (1 << t)) === 0) {
            continue;
          }
          if (ig.isOneOff) {
            const cur = baseOneOffRank[t] ?? INF_ONE_OFF_RANK;
            if (ig.rank < cur) {
              baseOneOffRank[t] = ig.rank;
            }
          } else {
            const cur = baseStandingRank[t] ?? -1;
            if (ig.rank > cur) {
              baseStandingRank[t] = ig.rank;
            }
          }
        }
      } else if (r !== undefined && m === undefined) {
        pushIndexed(byR, r, ig);
      } else if (r === undefined && m !== undefined) {
        pushIndexed(byM, m, ig);
      } else if (r !== undefined && m !== undefined) {
        pushIndexed(byRM, pairKey(r, m), ig);
      }
    } else if (sortedRequesters.length <= WIDE_REQUESTER_THRESHOLD) {
      for (const q of sortedRequesters) {
        if (r === undefined && m === undefined) {
          pushIndexed(byQ, q, ig);
        } else if (r !== undefined && m === undefined) {
          pushIndexed(byRQ, pairKey(r, q), ig);
        } else if (r === undefined && m !== undefined) {
          pushIndexed(byQM, pairKey(q, m), ig);
        } else if (r !== undefined && m !== undefined) {
          pushIndexed(byRQM, tripleKey(r, q, m), ig);
        }
      }
    } else if (r === undefined && m === undefined) {
      wide00.push(ig);
    } else if (r !== undefined && m === undefined) {
      pushIndexed(wideByR, r, ig);
    } else if (r === undefined && m !== undefined) {
      pushIndexed(wideByM, m, ig);
    } else if (r !== undefined && m !== undefined) {
      pushIndexed(wideByRM, pairKey(r, m), ig);
    }
  }

  const scratchOneOff = new Array<number>(tagCount);
  const scratchStanding = new Array<number>(tagCount);

  const applyGrantToScratch = (ig: IndexedGrant): void => {
    for (let t = 0; t < tagCount; t += 1) {
      if ((ig.tagMask & (1 << t)) === 0) {
        continue;
      }
      if (ig.isOneOff) {
        const cur = scratchOneOff[t] ?? INF_ONE_OFF_RANK;
        if (ig.rank < cur) {
          scratchOneOff[t] = ig.rank;
        }
      } else {
        const cur = scratchStanding[t] ?? -1;
        if (ig.rank > cur) {
          scratchStanding[t] = ig.rank;
        }
      }
    }
  };

  const accumulateBucket = (bucket: readonly IndexedGrant[] | undefined): void => {
    if (bucket === undefined) {
      return;
    }
    for (let i = 0; i < bucket.length; i += 1) {
      const ig = bucket[i];
      if (ig !== undefined) {
        applyGrantToScratch(ig);
      }
    }
  };

  const accumulateWideBucket = (
    bucket: readonly IndexedGrant[] | undefined,
    requester: string,
  ): void => {
    if (bucket === undefined) {
      return;
    }
    for (let i = 0; i < bucket.length; i += 1) {
      const ig = bucket[i];
      if (ig !== undefined && (ig.requesterSet === undefined || ig.requesterSet.has(requester))) {
        applyGrantToScratch(ig);
      }
    }
  };

  const evaluateRank = (s: Scenario): number => {
    for (let t = 0; t < tagCount; t += 1) {
      scratchOneOff[t] = baseOneOffRank[t] ?? INF_ONE_OFF_RANK;
      scratchStanding[t] = baseStandingRank[t] ?? -1;
    }

    if (s.resource !== null) {
      accumulateBucket(byR.get(s.resource));
    }
    if (s.requester !== null) {
      accumulateBucket(byQ.get(s.requester));
    }
    if (s.itemId !== null) {
      accumulateBucket(byM.get(s.itemId));
    }
    if (s.resource !== null && s.requester !== null) {
      accumulateBucket(byRQ.get(pairKey(s.resource, s.requester)));
    }
    if (s.resource !== null && s.itemId !== null) {
      accumulateBucket(byRM.get(pairKey(s.resource, s.itemId)));
    }
    if (s.requester !== null && s.itemId !== null) {
      accumulateBucket(byQM.get(pairKey(s.requester, s.itemId)));
    }
    if (s.resource !== null && s.requester !== null && s.itemId !== null) {
      accumulateBucket(byRQM.get(tripleKey(s.resource, s.requester, s.itemId)));
    }
    if (s.requester !== null) {
      accumulateWideBucket(wide00, s.requester);
      if (s.resource !== null) {
        accumulateWideBucket(wideByR.get(s.resource), s.requester);
      }
      if (s.itemId !== null) {
        accumulateWideBucket(wideByM.get(s.itemId), s.requester);
      }
      if (s.resource !== null && s.itemId !== null) {
        accumulateWideBucket(wideByRM.get(pairKey(s.resource, s.itemId)), s.requester);
      }
    }

    let maxRank = -1;
    for (let t = 0; t < tagCount; t += 1) {
      const oo = scratchOneOff[t] ?? INF_ONE_OFF_RANK;
      const st = scratchStanding[t] ?? -1;
      let rank = oo < INF_ONE_OFF_RANK ? oo : st >= 0 ? st : ASK_RANK;
      if (downgradeAllow && rank === ALLOW_RANK) {
        rank = ALLOW_REPORT_RANK;
      }
      if (rank > maxRank) {
        maxRank = rank;
      }
    }
    return maxRank;
  };

  const blockerCache = new Map<string, OneOffBlockerIndex>();

  const getBlockerIndex = (r: string | null, m: string | null): OneOffBlockerIndex => {
    const cacheKey = `${partKey(r)}|${partKey(m)}`;
    const cached = blockerCache.get(cacheKey);
    if (cached !== undefined) {
      return cached;
    }

    let unrestrictedAnyMask = 0;
    let unrestrictedAllowMask = 0;
    const byRequesterMask = new Map<string, number>();

    const ingestOneOffList = (list: readonly IndexedGrant[] | undefined): void => {
      if (list === undefined) {
        return;
      }
      for (let i = 0; i < list.length; i += 1) {
        const o = list[i];
        if (o === undefined || (o.resource !== undefined && o.resource !== r)) {
          continue;
        }
        const allowShift = o.rank === ALLOW_RANK ? o.tagMask << 16 : 0;
        if (o.sortedRequesters === undefined) {
          unrestrictedAnyMask |= o.tagMask;
          if (o.rank === ALLOW_RANK) {
            unrestrictedAllowMask |= o.tagMask;
          }
        } else {
          const combined = o.tagMask | allowShift;
          for (let j = 0; j < o.sortedRequesters.length; j += 1) {
            const q = o.sortedRequesters[j];
            if (q !== undefined) {
              byRequesterMask.set(q, (byRequesterMask.get(q) ?? 0) | combined);
            }
          }
        }
      }
    };

    ingestOneOffList(oneOffUnconstrainedItem);
    if (m !== null) {
      ingestOneOffList(oneOffByItem.get(m));
    }

    const built: OneOffBlockerIndex = {
      unrestrictedAnyMask,
      unrestrictedAllowMask,
      byRequesterMask,
    };
    blockerCache.set(cacheKey, built);
    return built;
  };

  const collectCandidates = (
    s0: Scenario,
    resCertain: string | undefined,
    reqCertain: string | undefined,
    itCertain: string | undefined,
  ): Scenario[] => {
    const candidates: Scenario[] = [];
    const seenKeys = new Set<string>();
    const addCandidate = (s: Scenario): void => {
      const key = scenarioKey(s);
      if (!seenKeys.has(key)) {
        seenKeys.add(key);
        candidates.push(s);
      }
    };

    addCandidate(s0);

    const hasAnyOneOff = oneOffUnconstrainedItem.length > 0 || oneOffByItem.size > 0;

    for (const ig of eligible) {
      const r = resCertain !== undefined ? resCertain : (ig.resource ?? null);
      const m = itCertain !== undefined ? itCertain : (ig.itemId ?? null);

      if (reqCertain !== undefined) {
        addCandidate({ resource: r, requester: reqCertain, itemId: m });
        continue;
      }
      if (ig.sortedRequesters === undefined) {
        addCandidate({ resource: r, requester: null, itemId: m });
        continue;
      }
      if (ig.sortedRequesters.length <= WIDE_REQUESTER_THRESHOLD) {
        for (const q of ig.sortedRequesters) {
          addCandidate({ resource: r, requester: q, itemId: m });
        }
        continue;
      }

      const firstReq = ig.sortedRequesters[0];
      if (firstReq !== undefined) {
        addCandidate({ resource: r, requester: firstReq, itemId: m });
      }
      if (!hasAnyOneOff) {
        continue;
      }

      const blocker = getBlockerIndex(r, m);
      let needNoOneOff = ig.tagMask & ~blocker.unrestrictedAnyMask;
      let needNoAllow = ig.tagMask & ~blocker.unrestrictedAllowMask;
      if ((needNoOneOff | needNoAllow) === 0) {
        continue;
      }

      for (const q of ig.sortedRequesters) {
        const qBits = blocker.byRequesterMask.get(q) ?? 0;
        const hitNoOneOff = needNoOneOff & ~(qBits & 0xffff);
        const hitNoAllow = needNoAllow & ~((qBits >>> 16) & 0xffff);
        if (hitNoOneOff !== 0 || hitNoAllow !== 0) {
          addCandidate({ resource: r, requester: q, itemId: m });
          needNoOneOff &= ~hitNoOneOff;
          needNoAllow &= ~hitNoAllow;
          if (needNoOneOff === 0 && needNoAllow === 0) {
            break;
          }
        }
      }
    }

    return candidates;
  };

  return { eligible, evaluateRank, collectCandidates };
}

interface SingleIntentEvaluation {
  readonly decision: Effect;
  readonly perTag: PerTagDecisions;
  readonly appliedGrants: readonly string[];
  readonly uncertain: readonly UncertainField[];
  readonly assumed: AssumedValues;
  readonly candidateConsumedOneOffs: readonly string[];
  readonly denyReason?: IntentDenyReason;
}

function checkIntentHardDeny(
  state: State,
  policy: PolicyState,
  intent: Intent,
): IntentDenyReason | undefined {
  if (intent.hardDeny === 'self_protection') {
    return 'self_protection';
  }

  const delivery =
    intent.deliveryId !== undefined ? getById(state.deliveries, intent.deliveryId) : undefined;

  const effectiveItemId = intent.itemId ?? delivery?.itemId;
  if (effectiveItemId !== undefined) {
    const item = getById(state.items, effectiveItemId);
    if (item !== undefined && item.stop !== undefined) {
      return 'item_stopped';
    }
  }

  if (delivery !== undefined && delivery.status === 'cancelled') {
    return 'delivery_cancelled';
  }

  const effectiveTags = collectEffectiveTags(intent);
  const requiresGate = intent.kind === 'say' || effectiveTags.length > 0;

  if (intent.sessionRole === 'lamb' && requiresGate) {
    return 'lamb_forbidden';
  }

  if (delivery !== undefined && requiresGate && delivery.rulesAckVersion !== policy.version) {
    return 'rules_not_read';
  }

  return undefined;
}

function evaluateIntentWithHardGates(
  state: State,
  policy: PolicyState,
  allGrantValues: readonly Grant[],
  at: number,
  intent: Intent,
): SingleIntentEvaluation {
  const hardDenyReason = checkIntentHardDeny(state, policy, intent);
  if (hardDenyReason !== undefined) {
    const effectiveTags = collectEffectiveTags(intent);
    const perTag: PerTagDecisions = {};
    for (const tag of effectiveTags) {
      setPerTagEntry(perTag, tag, { decision: 'deny', grants: [] });
    }
    return {
      decision: 'deny',
      perTag,
      appliedGrants: [],
      uncertain: [],
      assumed: {},
      candidateConsumedOneOffs: [],
      denyReason: hardDenyReason,
    };
  }
  return evaluateSingleIntent(allGrantValues, at, intent);
}

function evaluateSingleIntent(
  allGrantValues: readonly Grant[],
  at: number,
  intent: Intent,
): SingleIntentEvaluation {
  const effectiveTags = collectEffectiveTags(intent);
  if (effectiveTags.length === 0) {
    return {
      decision: 'allow',
      perTag: {},
      appliedGrants: [],
      uncertain: [],
      assumed: {},
      candidateConsumedOneOffs: [],
    };
  }

  const resourceCertain =
    intent.resource !== undefined &&
    (intent.resource.provenance === 'parsed' || intent.resource.provenance === 'structural')
      ? intent.resource.ref
      : undefined;
  const requesterCertain =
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
  if (resourceCertain === undefined) {
    uncertain.push('resource');
  }
  if (requesterCertain === undefined) {
    uncertain.push('requester');
  }
  if (itemCertain === undefined) {
    uncertain.push('itemId');
  }

  const s0: Scenario = {
    resource: resourceCertain ?? null,
    requester: requesterCertain ?? null,
    itemId: itemCertain ?? null,
  };

  const evaluator = buildScenarioEvaluator(
    allGrantValues,
    effectiveTags,
    at,
    intent,
    resourceCertain,
    requesterCertain,
    itemCertain,
  );
  const candidates = evaluator.collectCandidates(s0, resourceCertain, requesterCertain, itemCertain);

  let bestScenario = s0;
  let bestRank = evaluator.evaluateRank(s0);
  for (let i = 1; i < candidates.length; i += 1) {
    const cand = candidates[i];
    if (cand === undefined) {
      continue;
    }
    const candRank = evaluator.evaluateRank(cand);
    if (isBetterScenario(cand, candRank, bestScenario, bestRank, uncertain)) {
      bestScenario = cand;
      bestRank = candRank;
    }
  }

  const perTag: PerTagDecisions = {};
  const allReliedGrantIds: string[] = [];
  const candidateConsumedOneOffs = new Set<string>();
  let overallDecision: Effect | undefined;

  for (const tag of effectiveTags) {
    const oneOffList: Grant[] = [];
    const standingList: Grant[] = [];
    for (const ig of evaluator.eligible) {
      if (!doesGrantMatchScenario(ig.grant, tag, at, intent.actor, bestScenario)) {
        continue;
      }
      if (ig.grant.kind === 'one_off') {
        oneOffList.push(ig.grant);
      } else {
        standingList.push(ig.grant);
      }
    }

    let tagDecision: Effect;
    let tagGrantIds: string[];

    if (oneOffList.length > 0) {
      oneOffList.sort((a, b) => {
        const rankDiff = effectRank(a.effect) - effectRank(b.effect);
        return rankDiff !== 0 ? rankDiff : compareIds(a.id, b.id);
      });
      const chosen = oneOffList[0];
      if (chosen === undefined) {
        throw new Error('Unexpected empty oneOffList array');
      }
      tagDecision = chosen.effect;
      tagGrantIds = [chosen.id];
      if (isOneOffConsumable(chosen, resourceCertain, requesterCertain, itemCertain)) {
        candidateConsumedOneOffs.add(chosen.id);
      }
    } else if (standingList.length > 0) {
      let strictest: Effect | undefined;
      for (const entry of standingList) {
        strictest =
          strictest === undefined ? entry.effect : strictestEffect(strictest, entry.effect);
      }
      if (strictest === undefined) {
        throw new Error('Unexpected empty standingList array');
      }
      tagDecision = strictest;
      tagGrantIds = standingList
        .filter((entry) => entry.effect === strictest)
        .map((entry) => entry.id)
        .sort(compareIds);
    } else {
      tagDecision = 'ask';
      tagGrantIds = [];
    }

    if (intent.enforcement === 'none' && tagDecision === 'allow') {
      tagDecision = 'allow_report';
    }

    setPerTagEntry(perTag, tag, {
      decision: tagDecision,
      grants: tagGrantIds,
    });
    allReliedGrantIds.push(...tagGrantIds);
    overallDecision =
      overallDecision === undefined ? tagDecision : strictestEffect(overallDecision, tagDecision);
  }

  if (overallDecision === undefined) {
    throw new Error('Unexpected missing overallDecision');
  }

  const assumed: AssumedValues = {
    ...(resourceCertain === undefined ? { resource: bestScenario.resource } : {}),
    ...(requesterCertain === undefined ? { requester: bestScenario.requester } : {}),
    ...(itemCertain === undefined ? { itemId: bestScenario.itemId } : {}),
  };

  return {
    decision: overallDecision,
    perTag,
    appliedGrants: uniqueSortedStrings(allReliedGrantIds),
    uncertain,
    assumed,
    candidateConsumedOneOffs: Array.from(candidateConsumedOneOffs).sort(compareIds),
  };
}

function validateIntentReferences(state: State, intent: Intent): Decision | null {
  const intentActorMissing = checkPartyExists(state, intent.actor, 'intent.actor');
  if (intentActorMissing !== null) {
    return { ok: false, rejection: intentActorMissing };
  }

  if (intent.requester !== undefined) {
    const reqMissing = checkPartyExists(state, intent.requester.party, 'intent.requester');
    if (reqMissing !== null) {
      return { ok: false, rejection: reqMissing };
    }
  }

  if (intent.itemId !== undefined && !hasId(state.items, intent.itemId)) {
    return reject('not_found', `Intent item '${intent.itemId}' does not exist`, {
      itemId: intent.itemId,
    });
  }

  if (intent.deliveryId !== undefined) {
    const delivery = getById(state.deliveries, intent.deliveryId);
    if (delivery === undefined) {
      return reject('not_found', `Intent delivery '${intent.deliveryId}' does not exist`, {
        deliveryId: intent.deliveryId,
      });
    }
    if (delivery.targetParty !== intent.actor) {
      return reject(
        'forbidden',
        `Intent actor '${intent.actor}' does not match delivery '${intent.deliveryId}' targetParty '${delivery.targetParty}'`,
      );
    }
  }

  return null;
}

export function handleIntentJudge(
  state: State,
  policy: PolicyState,
  cmd: Extract<Command, { type: 'intent.judge' }>,
): Decision {
  const actorMissing = checkActorExists(state, cmd.actor);
  if (actorMissing !== null) {
    return { ok: false, rejection: actorMissing };
  }

  const intent = cmd.payload.intent;
  const refRejection = validateIntentReferences(state, intent);
  if (refRejection !== null) {
    return refRejection;
  }

  if (cmd.actor !== 'system') {
    return reject('forbidden', "Only 'system' may judge intents");
  }

  const allGrantValues = valuesOf(state.grants);
  const evalResult = evaluateIntentWithHardGates(state, policy, allGrantValues, cmd.at, intent);
  const shouldConsume =
    evalResult.decision === 'allow' || evalResult.decision === 'allow_report';
  const consumedGrants = shouldConsume ? [...evalResult.candidateConsumedOneOffs] : [];

  const events: Event[] = [
    {
      type: 'intent.judged',
      v: 1,
      at: cmd.at,
      causedBy: cmd.id,
      actor: cmd.actor,
      payload: {
        intentId: intent.intentId,
        intent: cloneIntent(intent),
        decision: evalResult.decision,
        perTag: evalResult.perTag,
        appliedGrants: [...evalResult.appliedGrants],
        uncertain: [...evalResult.uncertain],
        assumed: evalResult.assumed,
        consumedGrants,
        policyVersion: policy.version,
        ...(evalResult.denyReason !== undefined ? { denyReason: evalResult.denyReason } : {}),
      },
    },
  ];

  for (const grantId of consumedGrants) {
    const grant = getById(state.grants, grantId);
    if (grant === undefined || grant.usesLeft === undefined) {
      throw new Error(`Missing usesLeft on consumed one-off grant '${grantId}'`);
    }
    events.push({
      type: 'grant.used',
      v: 1,
      at: cmd.at,
      causedBy: cmd.id,
      actor: cmd.actor,
      payload: {
        grantId,
        intentId: intent.intentId,
        usesLeft: grant.usesLeft - 1,
      },
    });
  }

  return ok(events);
}

export function handleIntentJudgeBatch(
  state: State,
  policy: PolicyState,
  cmd: Extract<Command, { type: 'intent.judgeBatch' }>,
): Decision {
  const actorMissing = checkActorExists(state, cmd.actor);
  if (actorMissing !== null) {
    return { ok: false, rejection: actorMissing };
  }

  const { batchId, intents } = cmd.payload;
  const first = intents[0];
  if (first === undefined) {
    return reject('invalid_payload', 'Batch must contain at least 1 intent');
  }

  const refRejection = validateIntentReferences(state, first);
  if (refRejection !== null) {
    return refRejection;
  }

  if (cmd.actor !== 'system') {
    return reject('forbidden', "Only 'system' may judge intents");
  }

  const allGrantValues = valuesOf(state.grants);
  const evaluations: SingleIntentEvaluation[] = [];
  let aggregateDecision: Effect = 'allow';
  for (const intent of intents) {
    const evalResult = evaluateIntentWithHardGates(state, policy, allGrantValues, cmd.at, intent);
    evaluations.push(evalResult);
    aggregateDecision = strictestEffect(aggregateDecision, evalResult.decision);
  }

  const shouldConsume = aggregateDecision === 'allow' || aggregateDecision === 'allow_report';
  const batchConsumedGrantToFirstIntent = new Map<string, string>();
  const events: Event[] = [];

  for (let i = 0; i < intents.length; i += 1) {
    const intent = intents[i];
    const evalResult = evaluations[i];
    if (intent === undefined || evalResult === undefined) {
      continue;
    }
    const intentConsumedGrants = shouldConsume ? [...evalResult.candidateConsumedOneOffs] : [];
    if (shouldConsume) {
      for (const grantId of intentConsumedGrants) {
        if (!batchConsumedGrantToFirstIntent.has(grantId)) {
          batchConsumedGrantToFirstIntent.set(grantId, intent.intentId);
        }
      }
    }
    events.push({
      type: 'intent.judged',
      v: 1,
      at: cmd.at,
      causedBy: cmd.id,
      actor: cmd.actor,
      payload: {
        intentId: intent.intentId,
        intent: cloneIntent(intent),
        batch: {
          id: batchId,
          index: i,
          size: intents.length,
          aggregate: aggregateDecision,
        },
        decision: evalResult.decision,
        perTag: evalResult.perTag,
        appliedGrants: [...evalResult.appliedGrants],
        uncertain: [...evalResult.uncertain],
        assumed: evalResult.assumed,
        consumedGrants: intentConsumedGrants,
        policyVersion: policy.version,
        ...(evalResult.denyReason !== undefined ? { denyReason: evalResult.denyReason } : {}),
      },
    });
  }

  const sortedBatchGrantIds = Array.from(batchConsumedGrantToFirstIntent.keys()).sort(compareIds);
  for (const grantId of sortedBatchGrantIds) {
    const grant = getById(state.grants, grantId);
    const firstIntentId = batchConsumedGrantToFirstIntent.get(grantId);
    if (grant === undefined || grant.usesLeft === undefined || firstIntentId === undefined) {
      throw new Error(`Missing usesLeft on consumed one-off grant '${grantId}'`);
    }
    events.push({
      type: 'grant.used',
      v: 1,
      at: cmd.at,
      causedBy: cmd.id,
      actor: cmd.actor,
      payload: {
        grantId,
        intentId: firstIntentId,
        usesLeft: grant.usesLeft - 1,
      },
    });
  }

  return ok(events);
}

export function handleIntentAttest(
  state: State,
  policy: PolicyState,
  cmd: Extract<Command, { type: 'intent.attest' }>,
): Decision {
  const actorMissing = checkActorExists(state, cmd.actor);
  if (actorMissing !== null) {
    return { ok: false, rejection: actorMissing };
  }

  const { intent, snapshotSeq, decision, offlineReason } = cmd.payload;
  if (cmd.actor === 'system' || cmd.actor !== intent.actor) {
    return reject(
      'forbidden',
      `Only party '${intent.actor}' may submit offline intent attestation for themselves`,
    );
  }

  const refRejection = validateIntentReferences(state, intent);
  if (refRejection !== null) {
    return refRejection;
  }

  return ok([
    {
      type: 'intent.attested',
      v: 1,
      at: cmd.at,
      causedBy: cmd.id,
      actor: cmd.actor,
      payload: {
        intentId: intent.intentId,
        intent: cloneIntent(intent),
        snapshotSeq,
        decision,
        offlineReason,
        policyVersion: policy.version,
      },
    },
  ]);
}
