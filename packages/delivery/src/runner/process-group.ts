import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { HostPluginError } from '../host-contract.js';

export interface RunPidRecord {
  readonly deliveryId: string;
  readonly pid: number;
  readonly pgid: number;
  readonly startedAt: number;
  readonly hostKind: string;
}

export function spawnInProcessGroup(
  command: string,
  args: readonly string[],
  options: Omit<SpawnOptions, 'detached'>,
): { readonly child: ChildProcess; readonly pid: number; readonly pgid: number } {
  const child = spawn(command, [...args], {
    ...options,
    detached: true,
  });
  // P1-2: Always attach a passive error sentinel before inspecting child.pid so a failed
  // spawn (e.g. non-existent cwd / ENOENT) can NEVER crash Node with `Unhandled 'error' event`.
  child.on('error', () => undefined);
  const pid = child.pid;
  if (pid === undefined) {
    throw new HostPluginError('unavailable', `Failed to obtain PID when spawning '${command}'`);
  }
  return { child, pid, pgid: pid };
}

export function isProcessGroupAlive(pgid: number): boolean {
  if (!Number.isSafeInteger(pgid) || pgid <= 1) {
    return false;
  }
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err: unknown) {
    if (err !== null && typeof err === 'object' && 'code' in err && err.code === 'EPERM') {
      return true;
    }
    return false;
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * Kills an entire detached process group (`-pgid`) with SIGTERM -> grace -> SIGKILL.
 * Prevents orphan grandchild processes on Antigravity CLI and Codex CLI (E4 / M11).
 */
export async function killProcessGroup(pgid: number, graceMs = 1500): Promise<void> {
  if (!Number.isSafeInteger(pgid) || pgid <= 1) {
    return;
  }
  try {
    process.kill(-pgid, 'SIGTERM');
  } catch (err: unknown) {
    if (err !== null && typeof err === 'object' && 'code' in err && err.code === 'ESRCH') {
      return;
    }
  }

  const deadline = Date.now() + Math.max(50, graceMs);
  while (Date.now() < deadline) {
    if (!isProcessGroupAlive(pgid)) {
      return;
    }
    await delay(50);
  }

  try {
    process.kill(-pgid, 'SIGKILL');
  } catch {
    // Process group already exited
  }
}

function getRunDir(dataDir: string): string {
  const runDir = join(resolve(dataDir), 'run');
  mkdirSync(runDir, { recursive: true, mode: 0o700 });
  return runDir;
}

function sanitizeDeliveryFilename(deliveryId: string): string {
  return deliveryId.replace(/[^A-Za-z0-9._-]/g, '_');
}

export function writeRunPidRecord(dataDir: string, record: RunPidRecord): string {
  const runDir = getRunDir(dataDir);
  const fileName = `${sanitizeDeliveryFilename(record.deliveryId)}.pid.json`;
  const target = join(runDir, fileName);
  const tmp = join(runDir, `.${fileName}.tmp.${String(process.pid)}.${randomUUID()}`);
  writeFileSync(tmp, `${JSON.stringify(record)}\n`, { encoding: 'utf8', mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, target);
  chmodSync(target, 0o600);
  return target;
}

export function removeRunPidRecord(dataDir: string, deliveryId: string): void {
  const runDir = join(resolve(dataDir), 'run');
  if (!existsSync(runDir)) {
    return;
  }
  const target = join(runDir, `${sanitizeDeliveryFilename(deliveryId)}.pid.json`);
  rmSync(target, { force: true });
}

export function listRunPidRecords(dataDir: string): RunPidRecord[] {
  const runDir = join(resolve(dataDir), 'run');
  if (!existsSync(runDir)) {
    return [];
  }
  const records: RunPidRecord[] = [];
  for (const entry of readdirSync(runDir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.pid.json') || entry.name.startsWith('.')) {
      continue;
    }
    try {
      const parsed: unknown = JSON.parse(readFileSync(join(runDir, entry.name), 'utf8'));
      if (
        parsed !== null &&
        typeof parsed === 'object' &&
        'deliveryId' in parsed &&
        typeof parsed.deliveryId === 'string' &&
        'pid' in parsed &&
        typeof parsed.pid === 'number' &&
        'pgid' in parsed &&
        typeof parsed.pgid === 'number' &&
        'startedAt' in parsed &&
        typeof parsed.startedAt === 'number' &&
        'hostKind' in parsed &&
        typeof parsed.hostKind === 'string'
      ) {
        records.push({
          deliveryId: parsed.deliveryId,
          pid: parsed.pid,
          pgid: parsed.pgid,
          startedAt: parsed.startedAt,
          hostKind: parsed.hostKind,
        });
      }
    } catch {
      // Ignore corrupt pid files
    }
  }
  return records;
}

export type ProcessIdentityVerifier = (record: RunPidRecord) => Promise<boolean>;

/**
 * Safely reconciles leftover `<dataDir>/run/*.pid.json` records across runner restarts.
 * NEVER blind-kills a recycled PID: requires `verifyIdentity(record)` to confirm
 * process start time & `SD2_DELIVERY_ID` before sending `-pgid` kill; unverified live
 * records are reported rather than killed.
 */
export async function reconcileOrphanRunPids(
  dataDir: string,
  verifyIdentity: ProcessIdentityVerifier,
  graceMs = 1000,
): Promise<{
  readonly killed: readonly string[];
  readonly skippedUnverified: readonly string[];
  readonly cleanedDead: readonly string[];
}> {
  const killed: string[] = [];
  const skippedUnverified: string[] = [];
  const cleanedDead: string[] = [];

  for (const rec of listRunPidRecords(dataDir)) {
    if (!isProcessGroupAlive(rec.pgid)) {
      removeRunPidRecord(dataDir, rec.deliveryId);
      cleanedDead.push(rec.deliveryId);
      continue;
    }
    const confirmed = await verifyIdentity(rec).catch(() => false);
    if (!confirmed) {
      skippedUnverified.push(rec.deliveryId);
      continue;
    }
    await killProcessGroup(rec.pgid, graceMs);
    removeRunPidRecord(dataDir, rec.deliveryId);
    killed.push(rec.deliveryId);
  }

  return { killed, skippedUnverified, cleanedDead };
}
