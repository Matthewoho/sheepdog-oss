import { chmodSync, existsSync, mkdirSync, statSync } from 'node:fs';
import type { SQLOutputValue } from 'node:sqlite';

export type SQLRow = Record<string, SQLOutputValue>;

function readCol(row: SQLRow, name: string): SQLOutputValue | undefined {
  return Object.hasOwn(row, name) ? row[name] : undefined;
}

export function readRequiredIntCol(row: SQLRow, name: string, context: string): number {
  const val = readCol(row, name);
  if (typeof val !== 'number' || !Number.isSafeInteger(val)) {
    throw new Error(`Expected integer column '${name}' in ${context}`);
  }
  return val;
}

export function readRequiredStrCol(row: SQLRow, name: string, context: string): string {
  const val = readCol(row, name);
  if (typeof val !== 'string') {
    throw new Error(`Expected string column '${name}' in ${context}`);
  }
  return val;
}

export function ensureDir0700(dirPath: string): void {
  mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  const stats = statSync(dirPath);
  if (!stats.isDirectory()) {
    throw new Error(`Path '${dirPath}' exists and is not a directory`);
  }
  if ((stats.mode & 0o777) !== 0o700) {
    chmodSync(dirPath, 0o700);
  }
}

export function ensureFile0600IfExists(filePath: string): void {
  if (!existsSync(filePath)) {
    return;
  }
  const stats = statSync(filePath);
  if (stats.isFile() && (stats.mode & 0o777) !== 0o600) {
    chmodSync(filePath, 0o600);
  }
}
