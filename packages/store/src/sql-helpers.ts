import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, statSync } from 'node:fs';
import type { SQLOutputValue } from 'node:sqlite';
import { StoreError } from './errors.js';

export type SQLRow = Record<string, SQLOutputValue>;

/** Computes lowercase hex SHA-256 of raw UTF-8 bytes or binary buffer. */
export function sha256Hex(data: Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex');
}

/** Reads an own column from a `node:sqlite` null-prototype row object safely. */
export function readCol(row: SQLRow, name: string): SQLOutputValue | undefined {
  if (!Object.hasOwn(row, name)) {
    return undefined;
  }
  return row[name];
}

export function readRequiredIntCol(row: SQLRow, name: string, context: string): number {
  const val = readCol(row, name);
  if (typeof val !== 'number' || !Number.isSafeInteger(val)) {
    throw new StoreError('corrupt_record', `Expected integer column '${name}' in ${context}`);
  }
  return val;
}

export function readNullableIntCol(row: SQLRow, name: string, context: string): number | null {
  const val = readCol(row, name);
  if (val === null) {
    return null;
  }
  if (typeof val !== 'number' || !Number.isSafeInteger(val)) {
    throw new StoreError(
      'corrupt_record',
      `Expected nullable integer column '${name}' in ${context}`,
    );
  }
  return val;
}

export function readRequiredStrCol(row: SQLRow, name: string, context: string): string {
  const val = readCol(row, name);
  if (typeof val !== 'string') {
    throw new StoreError('corrupt_record', `Expected string column '${name}' in ${context}`);
  }
  return val;
}

export function readNullableStrCol(row: SQLRow, name: string, context: string): string | null {
  const val = readCol(row, name);
  if (val === null) {
    return null;
  }
  if (typeof val !== 'string') {
    throw new StoreError(
      'corrupt_record',
      `Expected nullable string column '${name}' in ${context}`,
    );
  }
  return val;
}

/** Ensures directory exists with strict `0700` permissions. */
export function ensureDir0700(dirPath: string): void {
  mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  const stats = statSync(dirPath);
  if (!stats.isDirectory()) {
    throw new StoreError('invariant_violation', `Path '${dirPath}' exists and is not a directory`);
  }
  if ((stats.mode & 0o777) !== 0o700) {
    chmodSync(dirPath, 0o700);
  }
}

/** Ensures a file exists with `0600` permissions if present. */
export function ensureFile0600IfExists(filePath: string): void {
  if (!existsSync(filePath)) {
    return;
  }
  const stats = statSync(filePath);
  if (stats.isFile() && (stats.mode & 0o777) !== 0o600) {
    chmodSync(filePath, 0o600);
  }
}
