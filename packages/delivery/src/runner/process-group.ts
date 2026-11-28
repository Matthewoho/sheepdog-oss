import type { ChildProcess, SpawnOptions } from 'node:child_process';
import {
  ProcessSpawnError,
  isProcessGroupAlive,
  killProcessGroup,
  listRunPidRecords,
  reconcileOrphanRunPids,
  removeRunPidRecord,
  spawnInProcessGroup as spawnInProcessGroupRaw,
  writeRunPidRecord,
  type ProcessIdentityVerifier,
  type RunPidRecord,
} from '@sheepdog/process-utils';
import { HostPluginError } from '../host-contract.js';

export {
  isProcessGroupAlive,
  killProcessGroup,
  listRunPidRecords,
  reconcileOrphanRunPids,
  removeRunPidRecord,
  writeRunPidRecord,
  type ProcessIdentityVerifier,
  type RunPidRecord,
};

export function spawnInProcessGroup(
  command: string,
  args: readonly string[],
  options: Omit<SpawnOptions, 'detached'>,
): { readonly child: ChildProcess; readonly pid: number; readonly pgid: number } {
  try {
    return spawnInProcessGroupRaw(command, args, options);
  } catch (err: unknown) {
    if (err instanceof ProcessSpawnError) {
      throw new HostPluginError('unavailable', err.message);
    }
    throw err;
  }
}
