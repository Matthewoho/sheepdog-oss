import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { Cursor } from './types.js';

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return val !== null && typeof val === 'object' && !Array.isArray(val);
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

export function getDefaultCursorPath(dataDir: string, sourceName: string): string {
  const safeName = sourceName.replace(/[^a-zA-Z0-9._-]/g, '_');
  return join(resolve(dataDir), 'intake', `${safeName}.cursor.json`);
}

export function loadCursorFile(
  cursorPath: string,
  onCorrupt?: (reason: string) => void,
): Cursor | null {
  if (!existsSync(cursorPath)) {
    return null;
  }
  try {
    const raw = readFileSync(cursorPath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (!isPlainObject(parsed)) {
      onCorrupt?.('Cursor file root must be a JSON object');
      return null;
    }
    return parsed;
  } catch (err) {
    onCorrupt?.(err instanceof Error ? err.message : String(err));
    return null;
  }
}

export function saveCursorFile(cursorPath: string, cursor: Cursor): void {
  const dir = dirname(cursorPath);
  ensureDir0700(dir);
  const tmpPath = join(dir, `.cursor.tmp.${String(process.pid)}.${randomUUID()}`);
  const text = `${JSON.stringify(cursor)}\n`;

  try {
    const fd = openSync(tmpPath, 'w', 0o600);
    try {
      const buf = Buffer.from(text, 'utf8');
      let written = 0;
      while (written < buf.byteLength) {
        written += writeSync(fd, buf, written, buf.byteLength - written);
      }
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    chmodSync(tmpPath, 0o600);
    renameSync(tmpPath, cursorPath);
    chmodSync(cursorPath, 0o600);
  } catch (err) {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // ignore temp cleanup failure
    }
    throw err;
  }
}
