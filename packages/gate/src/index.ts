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
  type GateExtensionOptions,
} from './gate-extension.js';
export {
  openOutboxStore,
  type OutboxRow,
  type OutboxStore,
  type StageOutboxInput,
} from './outbox-store.js';
export {
  POLICY_SNAPSHOT_FILENAME,
  getPolicySnapshotPath,
  isTighteningEvent,
  readPolicySnapshotFile,
  writePolicySnapshotAtomic,
} from './snapshot-writer.js';
