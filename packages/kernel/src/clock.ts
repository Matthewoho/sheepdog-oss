import { compareIds, ok, reject } from './helpers.js';
import { buildObligationCloseCascade } from './obligation.js';
import { getById, keysOf } from './records.js';
import type { Command, Decision, Event, PolicyState, State } from './schemas.js';
import { evolve, getOpenObligationIdsForItem } from './state.js';

function dunTarget(
  action: 'remind_debtor' | 'notify_creditor' | 'escalate',
  debtor: string,
  creditor: string,
  to: string | undefined,
): string {
  switch (action) {
    case 'remind_debtor':
      return debtor;
    case 'notify_creditor':
      return creditor;
    case 'escalate':
      if (to === undefined) {
        throw new Error("DunStep 'escalate' missing 'to'");
      }
      return to;
  }
}

function obligationIdOf(ev: Event): string {
  switch (ev.type) {
    case 'obligation.responseOverdue':
    case 'obligation.dunned':
    case 'obligation.closed':
      return ev.payload.obligationId;
    default:
      throw new Error(`Unexpected clock obligation event '${ev.type}'`);
  }
}

export function handleClockTick(
  state: State,
  policy: PolicyState,
  cmd: Extract<Command, { type: 'clock.tick' }>,
): Decision {
  if (cmd.actor !== 'system') {
    return reject('forbidden', "Only 'system' may send clock.tick");
  }

  if (state.lastTickAt !== null && cmd.at < state.lastTickAt) {
    return reject(
      'invalid_state',
      `clock.tick timestamp ${String(cmd.at)} is earlier than lastTickAt ${String(state.lastTickAt)}`,
      { at: cmd.at, lastTickAt: state.lastTickAt },
    );
  }

  const prefixEvents: Event[] = [];
  let stateAfterPrefix = state;
  if (stateAfterPrefix.lastTickAt !== cmd.at) {
    const tickedEvent: Event = {
      type: 'clock.ticked',
      v: 1,
      at: cmd.at,
      causedBy: cmd.id,
      actor: cmd.actor,
      payload: {},
    };
    prefixEvents.push(tickedEvent);
    stateAfterPrefix = evolve(stateAfterPrefix, tickedEvent);
  }

  const rawObEvents: Event[] = [];
  let working = stateAfterPrefix;

  const emitObEvent = (event: Event): void => {
    rawObEvents.push(event);
    working = evolve(working, event);
  };

  // Iterate until fixed point so unpausing an ancestor (e.g. a claimed child
  // defaulting) evaluates all newly active obligation timers at the same `cmd.at`.
  const sortedObIds = keysOf(working.obligations).sort(compareIds);
  let progressed = true;
  while (progressed) {
    progressed = false;
    for (const obId of sortedObIds) {
      const ob = getById(working.obligations, obId);
      if (ob === undefined || ob.status === 'closed') {
        continue;
      }

      if (ob.status === 'claimed') {
        if (ob.claimedAt !== undefined && ob.claimedAt + ob.claimWindowMs <= cmd.at) {
          const cascadeEvents = buildObligationCloseCascade(
            working,
            ob.id,
            { kind: 'defaulted' },
            cmd.at,
            cmd.id,
            cmd.actor,
            new Set(),
          );
          for (const ev of cascadeEvents) {
            emitObEvent(ev);
            progressed = true;
          }
        }
        continue;
      }

      if (ob.stopwatchRunningSince === null) {
        continue;
      }

      const activeElapsed = ob.elapsedActiveMs + Math.max(0, cmd.at - ob.stopwatchRunningSince);

      if (
        ob.respondedAt === undefined &&
        !ob.responseOverdue &&
        ob.responseBudgetMs !== undefined &&
        activeElapsed >= ob.responseBudgetMs
      ) {
        emitObEvent({
          type: 'obligation.responseOverdue',
          v: 1,
          at: cmd.at,
          causedBy: cmd.id,
          actor: cmd.actor,
          payload: { obligationId: ob.id },
        });
      }

      const obAfterResponse = getById(working.obligations, ob.id);
      if (obAfterResponse === undefined || obAfterResponse.status !== 'open') {
        continue;
      }

      if (obAfterResponse.outcomeBudgetMs !== undefined && activeElapsed >= obAfterResponse.outcomeBudgetMs) {
        if (obAfterResponse.ladder.length === 0) {
          const cascadeEvents = buildObligationCloseCascade(
            working,
            obAfterResponse.id,
            { kind: 'expired' },
            cmd.at,
            cmd.id,
            cmd.actor,
            new Set(),
          );
          for (const ev of cascadeEvents) {
            emitObEvent(ev);
            progressed = true;
          }
          continue;
        }

        if (
          obAfterResponse.dunnedSteps >= obAfterResponse.ladder.length &&
          obAfterResponse.lastDunnedAt !== undefined &&
          cmd.at > obAfterResponse.lastDunnedAt
        ) {
          const cascadeEvents = buildObligationCloseCascade(
            working,
            obAfterResponse.id,
            { kind: 'expired' },
            cmd.at,
            cmd.id,
            cmd.actor,
            new Set(),
          );
          for (const ev of cascadeEvents) {
            emitObEvent(ev);
            progressed = true;
          }
          continue;
        }

        const overdueMs = activeElapsed - obAfterResponse.outcomeBudgetMs;
        for (let stepIdx = obAfterResponse.dunnedSteps; stepIdx < obAfterResponse.ladder.length; stepIdx += 1) {
          const step = obAfterResponse.ladder[stepIdx];
          if (step === undefined || overdueMs < step.afterMs) {
            break;
          }
          emitObEvent({
            type: 'obligation.dunned',
            v: 1,
            at: cmd.at,
            causedBy: cmd.id,
            actor: cmd.actor,
            payload: {
              obligationId: obAfterResponse.id,
              step: stepIdx,
              action: step.action,
              target: dunTarget(step.action, obAfterResponse.debtor, obAfterResponse.creditor, step.to),
            },
          });
        }
      }
    }
  }

  const sortedObEvents = [...rawObEvents].sort((a, b) =>
    compareIds(obligationIdOf(a), obligationIdOf(b)),
  );
  if (sortedObEvents.length > 0) {
    working = stateAfterPrefix;
    for (const ev of sortedObEvents) {
      working = evolve(working, ev);
    }
  }

  const itemEvents: Event[] = [];
  const sortedItemIds = keysOf(working.items).sort(compareIds);
  for (const itemId of sortedItemIds) {
    const item = getById(working.items, itemId);
    if (item === undefined || item.status !== 'open' || item.pinned) {
      continue;
    }

    if (getOpenObligationIdsForItem(working, item.id).length > 0) {
      continue;
    }

    if (item.lastActivityAt + policy.params.archiveAfterMs <= cmd.at) {
      const closeEv: Event = {
        type: 'item.closed',
        v: 1,
        at: cmd.at,
        causedBy: cmd.id,
        actor: cmd.actor,
        payload: {
          itemId: item.id,
          kind: 'auto',
        },
      };
      itemEvents.push(closeEv);
      working = evolve(working, closeEv);
    }
  }

  return ok([...prefixEvents, ...sortedObEvents, ...itemEvents]);
}
