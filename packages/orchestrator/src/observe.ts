import type { OutboxInspectResult } from '@sheepdog/client';
import {
  listDeliveries,
  listItems,
  listObligations,
  listSessions,
  listSignals,
  type State,
} from '@sheepdog/kernel';
import type { LoopEngine } from '@sheepdog/loops';

export interface AutonomyUpgradeCandidate {
  readonly loopId: string;
  readonly currentAutonomy: 'shadow' | 'supervised' | 'autonomous';
  readonly recommendedAutonomy: 'supervised' | 'autonomous';
  readonly totalRuns: number;
  readonly positiveFeedbackCount: number;
  readonly adoptionRate: number;
}

export interface ObserveHealthIssue {
  readonly code: string;
  readonly severity: 'warn' | 'critical';
  readonly detail: string;
}

export interface ObserveReport {
  readonly generatedAt: number;
  readonly ok: boolean;
  readonly issues: readonly ObserveHealthIssue[];
  readonly metrics: {
    readonly openItems: number;
    readonly stoppedItems: number;
    readonly openObligations: number;
    readonly openSessions: number;
    readonly queuedDeliveries: number;
    readonly inFlightDeliveries: number;
    readonly ambiguousOutbox: number;
    readonly failedOutbox: number;
    readonly openAsks: number;
    readonly decisionAdoptionRate: number | null;
    readonly decisionClicksTotal: number;
    readonly decisionApprovals: number;
    readonly decisionDenials: number;
  };
  readonly autonomyCandidates: readonly AutonomyUpgradeCandidate[];
}

/**
 * Computes health diagnostics, click-based decision adoption rate, and loop autonomy upgrade
 * candidates from authoritative kernel state + outbox inspect + loop runs (`U-116` / `U-117`).
 */
export function computeObserveReport(input: {
  readonly state: State;
  readonly outboxInspect?: OutboxInspectResult;
  readonly loopEngine?: LoopEngine;
  readonly now: number;
  readonly staleDeliveryThresholdMs?: number;
}): ObserveReport {
  const { state, outboxInspect, loopEngine, now } = input;
  const staleThreshold = input.staleDeliveryThresholdMs ?? 15 * 60_000;
  const issues: ObserveHealthIssue[] = [];

  const items = listItems(state);
  const openItems = items.filter((i) => i.status === 'open').length;
  const stoppedItems = items.filter((i) => i.stop !== undefined).length;
  const obligations = listObligations(state);
  const openObligations = obligations.filter((o) => o.status !== 'closed').length;
  const openSessions = listSessions(state).filter((s) => s.status === 'open').length;

  const deliveries = listDeliveries(state);
  const queuedDeliveries = deliveries.filter((d) => d.status === 'queued').length;
  const inFlightDeliveries = deliveries.filter(
    (d) => d.status === 'dispatched' || d.status === 'started',
  );

  for (const d of inFlightDeliveries) {
    if (now - d.updatedAt >= staleThreshold) {
      issues.push({
        code: 'stale_delivery',
        severity: 'warn',
        detail: `Delivery '${d.id}' for '${d.targetParty}' has been '${d.status}' for ${String(Math.round((now - d.updatedAt) / 60_000))}m`,
      });
    }
  }

  const ambiguousOutbox = outboxInspect?.counts.ambiguous ?? 0;
  const failedOutbox = outboxInspect?.counts.failed_permanent ?? 0;
  const openAsks =
    outboxInspect?.pendingAsks.filter((a) => a.status === 'open').length ?? 0;

  if (ambiguousOutbox > 0) {
    issues.push({
      code: 'ambiguous_outbox',
      severity: 'critical',
      detail: `${String(ambiguousOutbox)} outbox entries are in 'ambiguous' state and require owner review`,
    });
  }
  if (failedOutbox > 0) {
    issues.push({
      code: 'failed_outbox',
      severity: 'warn',
      detail: `${String(failedOutbox)} outbox entries failed permanently`,
    });
  }

  // Click-based recommendation adoption rate (U-117)
  let decisionApprovals = 0;
  let decisionDenials = 0;
  for (const ask of outboxInspect?.pendingAsks ?? []) {
    if (ask.status === 'approved_completed' || ask.status === 'approved_ticket') {
      decisionApprovals += 1;
    } else if (ask.status === 'denied') {
      decisionDenials += 1;
    }
  }
  const clickSignals = listSignals(state).filter((s) => s.contentType === 'click').length;
  const totalResolvedDecisions = decisionApprovals + decisionDenials;
  const decisionAdoptionRate =
    totalResolvedDecisions > 0 ? decisionApprovals / totalResolvedDecisions : null;

  const autonomyCandidates: AutonomyUpgradeCandidate[] = [];
  if (loopEngine !== undefined) {
    for (const summary of loopEngine.listSummaries()) {
      if (!summary.hashApproved) {
        issues.push({
          code: 'loop_hash_unapproved',
          severity: 'warn',
          detail: `Loop '${summary.manifest.id}' paused pending hash approval (sd2 loop approve ${summary.manifest.id})`,
        });
      }
      if (summary.state.consecutiveErrors >= 3) {
        issues.push({
          code: 'loop_consecutive_errors',
          severity: 'warn',
          detail: `Loop '${summary.manifest.id}' failed ${String(summary.state.consecutiveErrors)} consecutive times: ${summary.state.lastError ?? 'unknown'}`,
        });
      }
      if (summary.state.autonomy !== 'autonomous') {
        const runs = loopEngine.store.listRuns(summary.manifest.id, 30);
        const rated = runs.filter((r) => r.humanFeedback !== null);
        const positive = rated.filter((r) => r.humanFeedback === 'promote' || r.humanFeedback === 'approved');
        if (rated.length >= 5) {
          const rate = positive.length / rated.length;
          if (rate >= 0.8) {
            autonomyCandidates.push({
              loopId: summary.manifest.id,
              currentAutonomy: summary.state.autonomy,
              recommendedAutonomy:
                summary.state.autonomy === 'shadow' ? 'supervised' : 'autonomous',
              totalRuns: rated.length,
              positiveFeedbackCount: positive.length,
              adoptionRate: rate,
            });
          }
        }
      }
    }
  }

  return {
    generatedAt: now,
    ok: issues.every((i) => i.severity !== 'critical'),
    issues,
    metrics: {
      openItems,
      stoppedItems,
      openObligations,
      openSessions,
      queuedDeliveries,
      inFlightDeliveries: inFlightDeliveries.length,
      ambiguousOutbox,
      failedOutbox,
      openAsks,
      decisionAdoptionRate,
      decisionClicksTotal: clickSignals,
      decisionApprovals,
      decisionDenials,
    },
    autonomyCandidates,
  };
}
