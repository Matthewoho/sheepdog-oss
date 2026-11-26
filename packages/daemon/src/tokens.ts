import { randomBytes, randomInt, randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import {
  PrincipalSchema,
  TokensFileSchema,
  findTokenEntryForToken,
  type TokenEntry,
  type TokensFile,
} from '@sheepdog/client/protocol';
import { isProcessAlive } from './writer-lock.js';

export const RESERVED_INTERNAL_PRINCIPALS: ReadonlySet<string> = new Set([
  'system:gate',
  'system:daemon',
]);

export function isReservedInternalPrincipal(principal: string): boolean {
  return RESERVED_INTERNAL_PRINCIPALS.has(principal);
}

const SHARED_SLEEP_ARRAY = new Int32Array(new SharedArrayBuffer(4));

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

export function getTokensPath(dataDir: string): string {
  if (typeof dataDir !== 'string' || dataDir.trim().length === 0) {
    throw new Error('dataDir is required and has no default');
  }
  return join(resolve(dataDir), 'tokens.json');
}

/** Reads `<dataDir>/tokens.json`; returns empty list when absent. */
export function readTokens(dataDir: string): TokensFile {
  const tokensPath = getTokensPath(dataDir);
  if (!existsSync(tokensPath)) {
    return [];
  }
  const raw: unknown = JSON.parse(readFileSync(tokensPath, 'utf8'));
  return TokensFileSchema.parse(raw);
}

function isEexistError(err: unknown): boolean {
  return err !== null && typeof err === 'object' && 'code' in err && err.code === 'EEXIST';
}

function tryCleanupStaleTokenLock(lockPath: string): boolean {
  try {
    const raw = readFileSync(lockPath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (
      parsed !== null &&
      typeof parsed === 'object' &&
      'pid' in parsed &&
      typeof parsed.pid === 'number' &&
      !isProcessAlive(parsed.pid)
    ) {
      unlinkSync(lockPath);
      return true;
    }
  } catch {
    try {
      const st = statSync(lockPath);
      if (st.size === 0 && Date.now() - st.mtimeMs > 10_000) {
        unlinkSync(lockPath);
        return true;
      }
    } catch {
      // lock vanished cleanly
    }
  }
  return false;
}

function withTokensLock<T>(dataDir: string, fn: () => T): T {
  const resolvedDir = resolve(dataDir);
  ensureDir0700(resolvedDir);
  const lockPath = join(resolvedDir, '.tokens.lock');
  const deadline = performance.now() + 5000;

  while (true) {
    try {
      const fd = openSync(lockPath, 'wx', 0o600);
      try {
        writeFileSync(fd, JSON.stringify({ pid: process.pid }), 'utf8');
      } finally {
        closeSync(fd);
      }
      break;
    } catch (err) {
      if (!isEexistError(err)) {
        throw err;
      }
      if (tryCleanupStaleTokenLock(lockPath)) {
        continue;
      }
      if (performance.now() >= deadline) {
        throw new Error(`Timed out waiting for token lock at '${lockPath}'`);
      }
      Atomics.wait(SHARED_SLEEP_ARRAY, 0, 0, randomInt(5, 16));
    }
  }

  try {
    return fn();
  } finally {
    try {
      unlinkSync(lockPath);
    } catch {
      // ignore lock cleanup error
    }
  }
}

function writeTokensAtomic(dataDir: string, entries: readonly TokenEntry[]): void {
  const resolvedDir = resolve(dataDir);
  ensureDir0700(resolvedDir);
  const tokensPath = join(resolvedDir, 'tokens.json');
  const tempPath = join(resolvedDir, `.tokens.json.tmp.${String(process.pid)}.${randomUUID()}`);

  try {
    writeFileSync(tempPath, `${JSON.stringify(entries, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
      flag: 'wx',
    });
    chmodSync(tempPath, 0o600);
    const fd = openSync(tempPath, 'r');
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tempPath, tokensPath);
    chmodSync(tokensPath, 0o600);
  } catch (err) {
    try {
      unlinkSync(tempPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

/** Generates a random credential for `principal`, stores it in `tokens.json`, and returns it once. */
export function addToken(
  dataDir: string,
  principal: string,
  capabilities?: readonly string[],
): { readonly token: string; readonly principal: string; readonly capabilities?: readonly string[] } {
  const validPrincipal = PrincipalSchema.parse(principal);
  if (isReservedInternalPrincipal(validPrincipal)) {
    throw new Error(
      `Principal '${validPrincipal}' is reserved for internal daemon use and cannot be issued in tokens.json`,
    );
  }
  const normalizedCaps =
    capabilities !== undefined
      ? Array.from(new Set(capabilities.map((c) => c.trim()).filter((c) => c.length > 0)))
      : undefined;
  return withTokensLock(dataDir, () => {
    const existing = readTokens(dataDir);
    const token = randomBytes(32).toString('hex');
    const entry: TokenEntry = {
      token,
      principal: validPrincipal,
      ...(normalizedCaps !== undefined ? { capabilities: normalizedCaps } : {}),
    };
    const next: TokenEntry[] = [...existing, entry];
    writeTokensAtomic(dataDir, next);
    return {
      token,
      principal: validPrincipal,
      ...(normalizedCaps !== undefined ? { capabilities: normalizedCaps } : {}),
    };
  });
}

/** Lists principals stored in `tokens.json` without exposing any credential bytes. */
export function listPrincipals(dataDir: string): string[] {
  return readTokens(dataDir).map((entry) => entry.principal);
}

/** Revokes all credentials belonging to `principal`. */
export function revokeTokens(dataDir: string, principal: string): number {
  const validPrincipal = PrincipalSchema.parse(principal);
  return withTokensLock(dataDir, () => {
    const existing = readTokens(dataDir);
    const kept: TokenEntry[] = [];
    let removed = 0;

    for (const entry of existing) {
      if (entry.principal === validPrincipal) {
        removed += 1;
      } else {
        kept.push(entry);
      }
    }

    if (removed > 0) {
      writeTokensAtomic(dataDir, kept);
    }
    return removed;
  });
}

/** Authenticates a bearer credential live against `<dataDir>/tokens.json` and returns its entry (rejecting reserved internal principals). */
export function authenticateTokenEntry(
  dataDir: string,
  candidateToken: string,
): { readonly principal: string; readonly capabilities?: readonly string[] } | null {
  try {
    const entries = readTokens(dataDir);
    const matched = findTokenEntryForToken(entries, candidateToken);
    if (matched === null || isReservedInternalPrincipal(matched.principal)) {
      return null;
    }
    return {
      principal: matched.principal,
      ...(matched.capabilities !== undefined ? { capabilities: matched.capabilities } : {}),
    };
  } catch {
    return null;
  }
}

/** Authenticates a bearer credential live against `<dataDir>/tokens.json`. */
export function authenticateToken(dataDir: string, candidateToken: string): string | null {
  return authenticateTokenEntry(dataDir, candidateToken)?.principal ?? null;
}
