import type { DeliveryId } from '@sheepdog/kernel';
import type { HostDialect } from './host-contract.js';

export const DEFAULT_MAX_STOP_BLOCKS = 2;

export interface StopGateInput {
  readonly isManagedMainSession: boolean;
  readonly stopped: boolean;
  readonly normalCompletion: boolean;
  readonly hostDialect: HostDialect;
  readonly activeDeliveryId?: DeliveryId;
  readonly activeDeliveryStarted: boolean;
  readonly receiptRequired: boolean;
  readonly hasReceipt: boolean;
  readonly deliveryTurnRef?: string;
  readonly currentTurnId?: string;
  readonly lastUserMessageContainsMarker?: boolean;
  readonly daemonBlockCount: number;
  readonly maxBlocks?: number;
  readonly executionNum?: number;
  readonly stopHookActive?: boolean;
}

export interface StopGateDecision {
  readonly action: 'allow' | 'block';
  readonly reason: string;
  readonly incrementBlockCount: boolean;
}

/**
 * Pure 6-condition Stop Hook decision matrix (Spec 005 §3.5 & Fable §4.3).
 * NEVER reads Antigravity's `continuationActive` (which is always false under `-p`).
 */
export function evaluateStopGate(input: StopGateInput): StopGateDecision {
  const maxBlocks = input.maxBlocks ?? DEFAULT_MAX_STOP_BLOCKS;

  // 1. Only managed primary sessions (never unmanaged, never lamb)
  if (!input.isManagedMainSession) {
    return {
      action: 'allow',
      reason: 'Not a managed primary session',
      incrementBlockCount: false,
    };
  }

  // 2. Stopped item or cancelled delivery MUST always allow exit immediately
  if (input.stopped) {
    return {
      action: 'allow',
      reason: 'Item stopped or delivery cancelled; allowing immediate exit',
      incrementBlockCount: false,
    };
  }

  // 3. Only normal completions (never interrupt / error termination)
  if (!input.normalCompletion) {
    return {
      action: 'allow',
      reason: 'Abnormal or interrupted turn termination',
      incrementBlockCount: false,
    };
  }

  // 4. Must have a started delivery requiring a receipt that has not yet been reported
  if (
    input.activeDeliveryId === undefined ||
    !input.activeDeliveryStarted ||
    !input.receiptRequired ||
    input.hasReceipt
  ) {
    return {
      action: 'allow',
      reason: 'No pending receipt required for active delivery',
      incrementBlockCount: false,
    };
  }

  // 5. Current turn MUST match this delivery's turn (if uncertain -> allow!)
  if (input.hostDialect === 'codex') {
    if (
      input.deliveryTurnRef === undefined ||
      input.currentTurnId === undefined ||
      input.deliveryTurnRef !== input.currentTurnId
    ) {
      return {
        action: 'allow',
        reason: 'Turn id does not match active delivery turn; allowing exit',
        incrementBlockCount: false,
      };
    }
  } else if (input.lastUserMessageContainsMarker !== true) {
    return {
      action: 'allow',
      reason: 'Last user transcript entry does not confirm active delivery marker; allowing exit',
      incrementBlockCount: false,
    };
  }

  // 6. Loop guard: daemon count < maxBlocks AND host secondary loop-guard checks
  if (input.daemonBlockCount >= maxBlocks) {
    return {
      action: 'allow',
      reason: `Stop block budget exhausted (${String(input.daemonBlockCount)}/${String(maxBlocks)}); allowing exit for no_receipt settlement`,
      incrementBlockCount: false,
    };
  }

  if (
    input.hostDialect === 'antigravity' &&
    input.executionNum !== undefined &&
    input.executionNum >= maxBlocks
  ) {
    return {
      action: 'allow',
      reason: `Antigravity executionNum (${String(input.executionNum)}) reached cap (${String(maxBlocks)})`,
      incrementBlockCount: false,
    };
  }

  if (
    input.hostDialect === 'codex' &&
    input.stopHookActive === true &&
    input.daemonBlockCount >= maxBlocks
  ) {
    return {
      action: 'allow',
      reason: 'Codex stop_hook_active with exhausted budget',
      incrementBlockCount: false,
    };
  }

  return {
    action: 'block',
    reason: `Missing required receipt for delivery '${input.activeDeliveryId}'. Call sheepdog_receipt before finishing this turn.`,
    incrementBlockCount: true,
  };
}
