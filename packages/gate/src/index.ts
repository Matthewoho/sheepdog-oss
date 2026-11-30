import { startDaemon, type DaemonHandle, type DaemonOptions } from '@sheepdog/daemon';
import { createGateExtension, type GateExtensionOptions } from './gate-extension.js';

export interface GatedDaemonOptions extends DaemonOptions {
  readonly gate?: GateExtensionOptions;
}

/**
 * Starts `@sheepdog/daemon` wired with the `@sheepdog/gate` composition root.
 */
export async function startGatedDaemon(options: GatedDaemonOptions): Promise<DaemonHandle> {
  const gateExt = createGateExtension(options.gate);
  return startDaemon({
    ...options,
    rpcExtensions: [...(options.rpcExtensions ?? []), gateExt],
  });
}

export {
  GATE_RPC_METHODS,
  createGateExtension,
  type AuthoritativeChannelAudience,
  type GateExtensionOptions,
} from './gate-extension.js';
export {
  DEFAULT_MASS_REACH_THRESHOLD,
  EXTERNAL_CARD_SAFE_CHARS,
  LARK_IDEMPOTENCY_WINDOW_MS,
  WEB_IDEMPOTENCY_WINDOW_MS,
  checkAudienceTightening,
  getDefaultIdempotencyWindowMs,
  getGateMessages,
  isValidCanonicalChannelId,
  normalizeGateLocale,
  prepareApprovalDisplayText,
  sanitizeApprovalText,
  type AudienceSnapshot,
  type GateLocale,
  type GateLocalizedMessages,
  type LiveAudienceFact,
} from './approval-helpers.js';
export {
  OUTBOX_SCHEMA_VERSION,
  openOutboxStore,
  type ActionTokenRow,
  type AudienceCacheRow,
  type OutboxRow,
  type OutboxStore,
  type PendingAskRow,
  type PendingAskStatus,
  type StageOutboxInput,
} from './outbox-store.js';
export {
  POLICY_SNAPSHOT_FILENAME,
  getPolicySnapshotPath,
  isTighteningEvent,
  readPolicySnapshotFile,
  writePolicySnapshotAtomic,
} from './snapshot-writer.js';
