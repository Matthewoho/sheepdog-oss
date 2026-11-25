import {
  decide,
  evolve,
  getDelivery,
  getGrant,
  getItem,
  initialState,
  listGrants,
  type Effect,
  type Intent,
  type IntentDenyReason,
  type State,
} from '@sheepdog/kernel';
import {
  canonicalJson,
  sha256Hex,
  type CompiledProfile,
} from '@sheepdog/profile';
import { classifyToolCall } from './classifiers.js';
import type {
  HostDialect,
  OfflineToolGateInput,
  OfflineToolGateResult,
  OutboundGate,
  OutboundGateFinding,
  OutboundGateResult,
  PolicySnapshotV2,
  SayRequest,
  ToolCall,
} from './types.js';

export const OWN_MCP_TOOL_NAMES: readonly string[] = [
  'sheepdog_context',
  'sheepdog_signal_get',
  'sheepdog_obligation_update',
  'sheepdog_receipt',
  'sheepdog_rules_read',
  'sheepdog_precedents',
  'sheepdog_say',
];

const SERVER_NAME_PATTERN = /^[a-z0-9]+$/;

/**
 * Exact-equality recognition of Sheepdog's own MCP tools (zero prefix parsing).
 * Server names are strictly limited to `[a-z0-9]+`.
 */
export function isOwnMcpTool(
  call: ToolCall,
  serverName = 'sheepdog',
  allowedTools: readonly string[] = OWN_MCP_TOOL_NAMES,
): boolean {
  if (call.tool !== 'custom') {
    return false;
  }
  if (!SERVER_NAME_PATTERN.test(serverName)) {
    return false;
  }
  if (call.server !== undefined) {
    return call.server === serverName && allowedTools.includes(call.name);
  }
  for (const tool of allowedTools) {
    if (
      call.name === `mcp_${serverName}_${tool}` ||
      call.name === `mcp__${serverName}__${tool}`
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Built-in Antigravity Orchestrator (Carbon) `exit_plan_mode` tool check.
 * Only applies to Antigravity dialect and NEVER matches MCP-prefixed or server-qualified tools.
 */
export function isAntigravityExitPlanMode(call: ToolCall, hostDialect: HostDialect): boolean {
  if (hostDialect !== 'antigravity') {
    return false;
  }
  if (call.tool !== 'custom') {
    return false;
  }
  if (call.server !== undefined) {
    return false;
  }
  return call.name === 'exit_plan_mode';
}

function checkBuiltInCardContracts(
  req: SayRequest,
  profile: CompiledProfile,
): readonly OutboundGateFinding[] {
  const cfg = profile.data.cardContracts;
  const findings: OutboundGateFinding[] = [];

  const firstScreenText = req.summary ?? req.body;
  if (firstScreenText.length > cfg.maxFirstScreenChars) {
    findings.push({
      gateId: 'builtin:card-contracts',
      severity: 'reject',
      code: 'first_screen_too_long',
      message: `First screen text (${String(firstScreenText.length)} chars) exceeds maxFirstScreenChars (${String(cfg.maxFirstScreenChars)})`,
      fixHint: `Shorten summary/body to <= ${String(cfg.maxFirstScreenChars)} characters.`,
    });
  }

  if (req.body.length > cfg.requireSummaryOverChars && (req.summary ?? '').trim().length === 0) {
    findings.push({
      gateId: 'builtin:card-contracts',
      severity: 'reject',
      code: 'missing_summary',
      message: `Body (${String(req.body.length)} chars) exceeds requireSummaryOverChars (${String(cfg.requireSummaryOverChars)}) without a summary`,
      fixHint: 'Provide a concise plain-language summary.',
    });
  }

  if (req.kind === 'ask') {
    const options = req.options ?? [];
    if (cfg.requireActionableOptions && options.length < cfg.minOptions) {
      findings.push({
        gateId: 'builtin:card-contracts',
        severity: 'reject',
        code: 'insufficient_options',
        message: `Ask card requires at least ${String(cfg.minOptions)} actionable options (got ${String(options.length)})`,
        fixHint: `Include at least ${String(cfg.minOptions)} concrete options.`,
      });
    }
    if (
      cfg.forbidAllRejectOptions &&
      options.length > 0 &&
      options.every((opt) => opt.isRejectOnly === true)
    ) {
      findings.push({
        gateId: 'builtin:card-contracts',
        severity: 'reject',
        code: 'all_reject_options',
        message: 'Ask card cannot contain only reject-only options',
        fixHint: 'Include at least one actionable proceed option.',
      });
    }
    if (cfg.requireRiskAndRollbackOnProdWrite && req.proposedIntent !== undefined) {
      const hasHighRisk = req.proposedIntent.tags.some(
        (t) => t.tag === 'prod_write' || t.tag === 'destructive',
      );
      if (hasHighRisk) {
        if ((req.risk ?? '').trim().length === 0 || (req.rollback ?? '').trim().length === 0) {
          findings.push({
            gateId: 'builtin:card-contracts',
            severity: 'reject',
            code: 'missing_risk_or_rollback',
            message: 'Ask card for prod_write/destructive action must specify risk and rollback',
            fixHint: 'Provide non-empty risk and rollback descriptions.',
          });
        }
      }
    }
    if (cfg.requireFloorOnVip) {
      const reqPartyId = req.proposedIntent?.requester?.party;
      const actorDef = profile.partyById.get(req.actor);
      const reqDef = reqPartyId !== undefined ? profile.partyById.get(reqPartyId) : undefined;
      const isVipContext = actorDef?.vip !== undefined || reqDef?.vip !== undefined;
      if (isVipContext && (req.floor ?? '').trim().length === 0) {
        findings.push({
          gateId: 'builtin:card-contracts',
          severity: 'reject',
          code: 'missing_vip_floor',
          message: 'VIP ask card must include a concrete floor/baseline statement',
          fixHint: 'Provide a non-empty floor explaining the minimum safe guarantee.',
        });
      }
    }
  }

  return findings;
}

function checkBuiltInPhraseLint(
  req: SayRequest,
  profile: CompiledProfile,
): readonly OutboundGateFinding[] {
  const rules = profile.data.phraseLint ?? [];
  if (rules.length === 0) {
    return [];
  }
  const combinedLower = `${req.summary ?? ''}\n${req.body}`.toLowerCase();
  const findings: OutboundGateFinding[] = [];
  for (const rule of rules) {
    if (!rule.appliesTo.includes(req.kind)) {
      continue;
    }
    for (const lit of rule.literals) {
      if (combinedLower.includes(lit.toLowerCase())) {
        findings.push({
          gateId: `builtin:phrase-lint:${rule.id}`,
          severity: rule.severity,
          code: rule.id,
          message: rule.message,
          fixHint: rule.fixHint,
        });
        break;
      }
    }
  }
  return findings;
}

export function evaluateOutboundGates(
  req: SayRequest,
  profile: CompiledProfile,
  extraGates: readonly OutboundGate[] = [],
): OutboundGateResult {
  const findings: OutboundGateFinding[] = [
    ...checkBuiltInCardContracts(req, profile),
    ...checkBuiltInPhraseLint(req, profile),
  ];
  for (const gate of extraGates) {
    findings.push(...gate.check(req, profile));
  }
  const ok = findings.every((f) => f.severity !== 'reject');
  return { ok, findings };
}

/**
 * Produces a compact, zero-signal-PII kernel State suitable for `policy-snapshot.json`.
 * Keeps `policy`, `lastTickAt`, `parties`, `items`, `grants`, and `deliveries`.
 */
export function pruneStateForPolicySnapshot(state: State): State {
  const empty = initialState();
  return {
    policy: state.policy,
    lastTickAt: state.lastTickAt,
    parties: state.parties,
    items: state.items,
    obligations: empty.obligations,
    grants: state.grants,
    signals: empty.signals,
    deliveries: state.deliveries,
    bodiesExpiredBefore: state.bodiesExpiredBefore,
  };
}

export function computePolicySnapshotV2Digest(
  snap: Omit<PolicySnapshotV2, 'sha256'>,
): string {
  return sha256Hex(
    canonicalJson({
      schemaVersion: snap.schemaVersion,
      seq: snap.seq,
      capturedAt: snap.capturedAt,
      ttlMs: snap.ttlMs,
      profileVersion: snap.profileVersion,
      profileDigest: snap.profileDigest,
      state: snap.state,
    }),
  );
}

export function buildPolicySnapshotV2(
  profile: CompiledProfile,
  state: State,
  seq: number,
  capturedAt: number,
  ttlMs: number,
): PolicySnapshotV2 {
  const pruned = pruneStateForPolicySnapshot(state);
  const body = {
    schemaVersion: 2 as const,
    seq,
    capturedAt,
    ttlMs,
    profileVersion: profile.version,
    profileDigest: profile.digest,
    state: pruned,
  };
  return {
    ...body,
    sha256: computePolicySnapshotV2Digest(body),
  };
}

export function verifyPolicySnapshotV2Integrity(snap: PolicySnapshotV2): boolean {
  if (snap.schemaVersion !== 2) {
    return false;
  }
  const expected = computePolicySnapshotV2Digest({
    schemaVersion: snap.schemaVersion,
    seq: snap.seq,
    capturedAt: snap.capturedAt,
    ttlMs: snap.ttlMs,
    profileVersion: snap.profileVersion,
    profileDigest: snap.profileDigest,
    state: snap.state,
  });
  return expected === snap.sha256;
}

function isStoppedOrCancelledInState(
  state: State,
  itemId: string | undefined,
  deliveryId: string | undefined,
): IntentDenyReason | undefined {
  const delivery = deliveryId !== undefined ? getDelivery(state, deliveryId) : undefined;
  const effectiveItemId = itemId ?? delivery?.itemId;
  if (effectiveItemId !== undefined) {
    const item = getItem(state, effectiveItemId);
    if (item !== undefined && item.stop !== undefined) {
      return 'item_stopped';
    }
  }
  if (delivery !== undefined && delivery.status === 'cancelled') {
    return 'delivery_cancelled';
  }
  return undefined;
}

/**
 * Pure offline tool-call adjudicator (Spec 005 §3.3 & Fable §4.2).
 * Directly reuses `@sheepdog/kernel` `decide` when snapshot is valid; NEVER consumes or permits `one_off` grants offline;
 * continues to enforce tightening state (stop lock / cancelled delivery / self-protection) even when snapshot TTL has expired.
 */
export function evaluateToolGateOffline(input: OfflineToolGateInput): OfflineToolGateResult {
  const { call, ctx, profile, snapshot, now, hostDialect, mcpServerName = 'sheepdog' } = input;
  const snapshotValidIntegrity = snapshot !== null && verifyPolicySnapshotV2Integrity(snapshot);
  const snapshotSeq = snapshotValidIntegrity ? snapshot.seq : 0;

  // Step 1: Check stop/cancel from snapshot even if TTL expired (tightening never expires!)
  const stopDenyReason = snapshotValidIntegrity
    ? isStoppedOrCancelledInState(snapshot.state, ctx.itemId, ctx.deliveryId)
    : undefined;

  // Step 2: Antigravity built-in exit_plan_mode (allowed when not stopped, even if expired)
  if (isAntigravityExitPlanMode(call, hostDialect)) {
    if (stopDenyReason !== undefined) {
      return {
        decision: 'deny',
        reason: `Blocked: ${stopDenyReason}`,
        denyReason: stopDenyReason,
        offlineReason: 'stopped',
        snapshotSeq,
        intents: [],
        exitPlanMode: true,
      };
    }
    return {
      decision: 'allow',
      reason: 'Antigravity built-in exit_plan_mode allowed',
      offlineReason: 'snapshot_valid',
      snapshotSeq,
      intents: [],
      exitPlanMode: true,
    };
  }

  // Step 3: Own MCP tools (exact string match; still blocked if item/delivery is stopped)
  if (isOwnMcpTool(call, mcpServerName)) {
    if (stopDenyReason !== undefined) {
      return {
        decision: 'deny',
        reason: `Blocked: ${stopDenyReason}`,
        denyReason: stopDenyReason,
        offlineReason: 'stopped',
        snapshotSeq,
        intents: [],
        ownMcpTool: true,
      };
    }
    return {
      decision: 'allow',
      reason: 'Own sheepdog MCP tool allowed at hook boundary (enforced by daemon RPC)',
      offlineReason: 'snapshot_valid',
      snapshotSeq,
      intents: [],
      ownMcpTool: true,
    };
  }

  // Step 4: Classify tool call (requires profile; if missing, fail-closed unparsed!)
  const classifiedIntents: readonly Intent[] =
    profile !== null
      ? classifyToolCall(call, ctx, profile).intents
      : [
          {
            intentId: `${ctx.intentIdPrefix}:0`,
            actor: ctx.actor,
            ...(ctx.itemId !== undefined ? { itemId: ctx.itemId } : {}),
            ...(ctx.itemIdProvenance !== undefined
              ? { itemIdProvenance: ctx.itemIdProvenance }
              : {}),
            ...(ctx.deliveryId !== undefined ? { deliveryId: ctx.deliveryId } : {}),
            ...(ctx.sessionRole !== undefined ? { sessionRole: ctx.sessionRole } : {}),
            kind: 'do',
            resolution: 'unparsed',
            tags: [],
            ...(ctx.requester !== undefined ? { requester: ctx.requester } : {}),
            enforcement: ctx.enforcement,
          },
        ];

  // Un-overridable self-protection check FIRST
  if (classifiedIntents.some((i) => i.hardDeny === 'self_protection')) {
    return {
      decision: 'deny',
      reason: 'Blocked by sheepdog self-protection boundary',
      denyReason: 'self_protection',
      offlineReason: 'self_protection',
      snapshotSeq,
      intents: classifiedIntents,
    };
  }

  // Stop / cancel lock ALWAYS blocks (even if snapshot TTL expired!)
  if (stopDenyReason !== undefined) {
    return {
      decision: 'deny',
      reason: `Blocked offline: ${stopDenyReason}`,
      denyReason: stopDenyReason,
      offlineReason: 'stopped',
      snapshotSeq,
      intents: classifiedIntents,
    };
  }

  const hasRiskOrUnparsed = classifiedIntents.some(
    (i) => i.resolution === 'unparsed' || i.tags.length > 0,
  );

  // Step 5: Missing, corrupt, or expired snapshot -> X5 rule
  const isExpired =
    !snapshotValidIntegrity ||
    snapshot.state.policy === null ||
    now < snapshot.capturedAt ||
    now - snapshot.capturedAt > snapshot.ttlMs;

  if (isExpired) {
    // Tightening never expires with snapshot TTL: still enforce standing `deny` grants from an
    // integrity-verified snapshot while stripping all loosening (`allow` / `allow_report` / `ask`) grants.
    if (snapshotValidIntegrity && snapshot.state.policy !== null) {
      let hasDenyGrant = false;
      let denyOnlyState: State = snapshot.state;
      for (const g of listGrants(snapshot.state)) {
        if (g.effect === 'deny') {
          hasDenyGrant = true;
        } else if (!g.revoked) {
          denyOnlyState = evolve(denyOnlyState, {
            v: 1,
            type: 'grant.revoked',
            at: now,
            actor: 'system',
            causedBy: 'offline-expired-strip-loosening',
            payload: { grantId: g.id },
          });
        }
      }
      if (hasDenyGrant) {
        const denyCheck = decide(denyOnlyState, {
          id: `offline-expired-deny-${ctx.intentIdPrefix}`,
          type: 'intent.judgeBatch',
          actor: 'system',
          at: now,
          payload: {
            batchId: `offline-expired-deny-${ctx.intentIdPrefix}`,
            intents: [...classifiedIntents],
          },
        });
        if (denyCheck.ok) {
          for (const ev of denyCheck.events) {
            if (ev.type !== 'intent.judged') continue;
            const dec = ev.payload.batch?.aggregate ?? ev.payload.decision;
            if (dec === 'deny') {
              return {
                decision: 'deny',
                reason: 'Blocked offline by standing deny policy (tightening persists past snapshot TTL)',
                ...(ev.payload.denyReason !== undefined ? { denyReason: ev.payload.denyReason } : {}),
                offlineReason: 'snapshot_expired_untagged',
                snapshotSeq,
                intents: classifiedIntents,
                rawEffect: 'deny',
              };
            }
          }
        }
      }
    }
    if (ctx.sessionRole === 'lamb' && hasRiskOrUnparsed) {
      return {
        decision: 'deny',
        reason: 'Daemon offline and subagent (lamb) cannot execute tagged or unparsed actions',
        denyReason: 'lamb_forbidden',
        offlineReason: snapshotValidIntegrity ? 'snapshot_expired_untagged' : 'untrusted_snapshot',
        snapshotSeq,
        intents: classifiedIntents,
      };
    }
    if (hasRiskOrUnparsed) {
      return {
        decision: 'deny',
        reason:
          'Daemon offline and policy snapshot is missing, invalid, or expired; retry after daemon recovers',
        offlineReason: snapshotValidIntegrity ? 'snapshot_expired_untagged' : 'untrusted_snapshot',
        snapshotSeq,
        intents: classifiedIntents,
      };
    }
    return {
      decision: 'allow',
      reason: 'Daemon offline; untagged parsed safe action allowed under X5',
      offlineReason: 'snapshot_expired_untagged',
      snapshotSeq,
      intents: classifiedIntents,
    };
  }

  // Step 6: Valid unexpired snapshot -> delegate directly to kernel `decide(intent.judgeBatch)`
  const batchDecision = decide(snapshot.state, {
    id: `offline-gate-${ctx.intentIdPrefix}`,
    type: 'intent.judgeBatch',
    actor: 'system',
    at: now,
    payload: {
      batchId: `offline-${ctx.intentIdPrefix}`,
      intents: [...classifiedIntents],
    },
  });

  if (!batchDecision.ok) {
    // Fail closed if snapshot state is inconsistent (e.g., unknown actor/item/delivery)
    if (!hasRiskOrUnparsed && ctx.sessionRole !== 'lamb') {
      return {
        decision: 'allow',
        reason: 'Daemon offline; untagged parsed action allowed despite missing snapshot entity ref',
        offlineReason: 'snapshot_expired_untagged',
        snapshotSeq,
        intents: classifiedIntents,
      };
    }
    return {
      decision: 'deny',
      reason: `Offline snapshot kernel evaluation rejected: ${batchDecision.rejection.message}`,
      offlineReason: 'untrusted_snapshot',
      snapshotSeq,
      intents: classifiedIntents,
    };
  }

  let aggregate: Effect = 'allow';
  let firstDenyReason: IntentDenyReason | undefined;
  let reliedOnOneOff = false;

  for (const ev of batchDecision.events) {
    if (ev.type !== 'intent.judged') {
      continue;
    }
    if (ev.payload.batch !== undefined) {
      aggregate = ev.payload.batch.aggregate;
    } else {
      aggregate = ev.payload.decision;
    }
    if (ev.payload.denyReason !== undefined && firstDenyReason === undefined) {
      firstDenyReason = ev.payload.denyReason;
    }
    for (const gid of [...ev.payload.appliedGrants, ...ev.payload.consumedGrants]) {
      const g = getGrant(snapshot.state, gid);
      if (g !== undefined && g.kind === 'one_off') {
        reliedOnOneOff = true;
      }
    }
  }

  if (aggregate === 'deny') {
    return {
      decision: 'deny',
      reason:
        firstDenyReason !== undefined
          ? `Blocked offline by kernel hard gate: ${firstDenyReason}`
          : 'Blocked offline by standing deny policy',
      ...(firstDenyReason !== undefined ? { denyReason: firstDenyReason } : {}),
      offlineReason:
        firstDenyReason === 'item_stopped' || firstDenyReason === 'delivery_cancelled'
          ? 'stopped'
          : firstDenyReason === 'self_protection'
            ? 'self_protection'
            : 'snapshot_valid',
      snapshotSeq,
      intents: classifiedIntents,
      rawEffect: aggregate,
    };
  }

  if (aggregate === 'ask') {
    return {
      decision: 'deny',
      reason: 'Daemon offline; action requires owner approval (ask)',
      offlineReason: 'snapshot_valid',
      snapshotSeq,
      intents: classifiedIntents,
      rawEffect: aggregate,
    };
  }

  // M3: NEVER allow a decision that depends on a one_off grant while offline!
  if (reliedOnOneOff) {
    return {
      decision: 'deny',
      reason: 'Daemon offline; one-off grants cannot be consumed without the daemon',
      offlineReason: 'one_off_blocked',
      snapshotSeq,
      intents: classifiedIntents,
      rawEffect: aggregate,
    };
  }

  return {
    decision: aggregate,
    reason: `Allowed offline via valid policy snapshot (${aggregate})`,
    offlineReason: 'snapshot_valid',
    snapshotSeq,
    intents: classifiedIntents,
    rawEffect: aggregate,
  };
}
