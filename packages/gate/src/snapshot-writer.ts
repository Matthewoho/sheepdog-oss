import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { StateSchema, type Event, type State } from '@sheepdog/kernel';
import {
  buildPolicySnapshotV2,
  verifyPolicySnapshotV2Integrity,
  type PolicySnapshotV2,
} from '@sheepdog/policy';
import type { CompiledProfile } from '@sheepdog/profile';

export const POLICY_SNAPSHOT_FILENAME = 'policy-snapshot.json';

export function getPolicySnapshotPath(dataDir: string): string {
  return join(resolve(dataDir), POLICY_SNAPSHOT_FILENAME);
}

/**
 * Events that tighten security boundaries MUST flush `policy-snapshot.json` synchronously
 * before the daemon replies to the caller.
 */
export function isTighteningEvent(event: Event): boolean {
  if (
    event.type === 'item.stopped' ||
    event.type === 'delivery.cancelled' ||
    event.type === 'grant.revoked' ||
    event.type === 'policy.applied'
  ) {
    return true;
  }
  if (event.type === 'delivery.rulesAckUpdated' && event.payload.state === 'stale') {
    return true;
  }
  return false;
}

function ensureDir0700(dirPath: string): void {
  mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  const st = statSync(dirPath);
  if ((st.mode & 0o777) !== 0o700) {
    chmodSync(dirPath, 0o700);
  }
}

export function writePolicySnapshotAtomic(
  dataDir: string,
  profile: CompiledProfile,
  state: State,
  seq: number,
  capturedAt: number,
  ttlMs: number,
): PolicySnapshotV2 {
  const resolvedDir = resolve(dataDir);
  ensureDir0700(resolvedDir);
  const targetPath = getPolicySnapshotPath(resolvedDir);
  if (existsSync(targetPath)) {
    const lst = lstatSync(targetPath);
    if (lst.isSymbolicLink()) {
      throw new Error(`Refusing to overwrite symlink at '${targetPath}'`);
    }
  }

  const snapshot = buildPolicySnapshotV2(profile, state, seq, capturedAt, ttlMs);
  const tmpPath = join(
    resolvedDir,
    `.${POLICY_SNAPSHOT_FILENAME}.tmp.${String(process.pid)}.${randomUUID()}`,
  );

  try {
    writeFileSync(tmpPath, `${JSON.stringify(snapshot)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
      flag: 'wx',
    });
    chmodSync(tmpPath, 0o600);
    const fd = openSync(tmpPath, 'r');
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmpPath, targetPath);
    chmodSync(targetPath, 0o600);
    return snapshot;
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

export function removePolicySnapshotFile(dataDir: string): {
  readonly removed: boolean;
  readonly error?: string;
} {
  const targetPath = getPolicySnapshotPath(dataDir);
  try {
    if (existsSync(targetPath)) {
      unlinkSync(targetPath);
      return { removed: true };
    }
    return { removed: false };
  } catch (err: unknown) {
    return {
      removed: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Safe reader verifying: dataDir non-symlink/owner/not group-world-writable,
 * file regular (not symlink), owner uid match, 0600 permissions, valid schema, and embedded sha256.
 * Returns `null` on missing, symlink, uid/mode mismatch, corrupt JSON, or digest mismatch.
 */
export function readPolicySnapshotFile(dataDir: string): PolicySnapshotV2 | null {
  try {
    const resolvedDir = resolve(dataDir);
    if (!existsSync(resolvedDir)) {
      return null;
    }
    const dirLst = lstatSync(resolvedDir);
    if (dirLst.isSymbolicLink() || !dirLst.isDirectory()) {
      return null;
    }
    if (typeof process.getuid === 'function' && dirLst.uid !== process.getuid()) {
      return null;
    }
    if ((dirLst.mode & 0o022) !== 0) {
      return null;
    }

    const targetPath = getPolicySnapshotPath(resolvedDir);
    if (!existsSync(targetPath)) {
      return null;
    }
    const lst = lstatSync(targetPath);
    if (lst.isSymbolicLink() || !lst.isFile()) {
      return null;
    }
    if (typeof process.getuid === 'function' && lst.uid !== process.getuid()) {
      return null;
    }
    if ((lst.mode & 0o077) !== 0) {
      return null;
    }
    const raw: unknown = JSON.parse(readFileSync(targetPath, 'utf8'));
    if (raw === null || typeof raw !== 'object') {
      return null;
    }
    const schemaVersion: unknown = Reflect.get(raw, 'schemaVersion');
    const seq: unknown = Reflect.get(raw, 'seq');
    const capturedAt: unknown = Reflect.get(raw, 'capturedAt');
    const ttlMs: unknown = Reflect.get(raw, 'ttlMs');
    const profileVersion: unknown = Reflect.get(raw, 'profileVersion');
    const profileDigest: unknown = Reflect.get(raw, 'profileDigest');
    const rawState: unknown = Reflect.get(raw, 'state');
    const sha256: unknown = Reflect.get(raw, 'sha256');
    if (
      schemaVersion !== 2 ||
      typeof seq !== 'number' ||
      typeof capturedAt !== 'number' ||
      typeof ttlMs !== 'number' ||
      typeof profileVersion !== 'string' ||
      typeof profileDigest !== 'string' ||
      typeof sha256 !== 'string'
    ) {
      return null;
    }
    const parsedState = StateSchema.safeParse(rawState);
    if (!parsedState.success) {
      return null;
    }
    const snap: PolicySnapshotV2 = {
      schemaVersion: 2,
      seq,
      capturedAt,
      ttlMs,
      profileVersion,
      profileDigest,
      state: parsedState.data,
      sha256,
    };
    if (!verifyPolicySnapshotV2Integrity(snap)) {
      return null;
    }
    return snap;
  } catch {
    return null;
  }
}
