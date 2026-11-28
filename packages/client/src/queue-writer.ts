import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { QUEUE_FILE_VERSION, computeQueueHmac, hashToken } from './protocol.js';

export interface EnqueueCommandInput {
  readonly dataDir: string;
  readonly token: string;
  readonly commandId: string;
  readonly rawCommandText: string;
  readonly queuedAt: number;
}

export interface QueuedSubmitResult {
  readonly queued: true;
  readonly id: string;
}

function ensureDir0700(dirPath: string): void {
  mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  const stats = statSync(dirPath);
  if (!stats.isDirectory()) {
    throw new Error(`Path '${dirPath}' exists and is not a directory`);
  }
  if ((stats.mode & 0o777) !== 0o700) {
    chmodSync(dirPath, 0o700);
  }
}

/**
 * Atomically writes an authenticated command into `<dataDir>/queue/` without storing the token.
 */
export function enqueueCommandToDisk(input: EnqueueCommandInput): QueuedSubmitResult {
  const resolvedDataDir = resolve(input.dataDir);
  ensureDir0700(resolvedDataDir);
  const queueDir = join(resolvedDataDir, 'queue');
  ensureDir0700(queueDir);

  const rawBytes = Buffer.from(input.rawCommandText, 'utf8');
  const hmac = computeQueueHmac(input.token, rawBytes, input.queuedAt);
  const hmacHashed = computeQueueHmac(hashToken(input.token), rawBytes, input.queuedAt);
  const payload = JSON.stringify({
    v: QUEUE_FILE_VERSION,
    command: input.rawCommandText,
    queuedAt: input.queuedAt,
    hmac,
    hmacHashed,
  });

  const nonce = randomUUID();
  const tempPath = join(queueDir, `.tmp.${String(process.pid)}.${nonce}`);
  const finalName = `${String(input.queuedAt).padStart(16, '0')}-${nonce}.json`;
  const finalPath = join(queueDir, finalName);

  try {
    writeFileSync(tempPath, `${payload}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    chmodSync(tempPath, 0o600);
    const fd = openSync(tempPath, 'r');
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tempPath, finalPath);
    chmodSync(finalPath, 0o600);
  } catch (err) {
    try {
      unlinkSync(tempPath);
    } catch {
      // ignore temp cleanup errors
    }
    throw err;
  }

  return {
    queued: true,
    id: input.commandId,
  };
}
