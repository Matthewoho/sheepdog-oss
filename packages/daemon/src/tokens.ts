import { randomBytes, randomInt, randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import {
  PrincipalSchema,
  TokensFileSchema,
  constantTimeTokenMatchesEntry,
  findTokenEntryForToken,
  hashToken,
  type HashedTokenEntry,
  type TokenEntry,
  type TokensFile,
} from '@sheepdog/client/protocol';
import { isProcessAlive } from './writer-lock.js';

export const RESERVED_INTERNAL_PRINCIPALS: ReadonlySet<string> = new Set([
  'system:gate',
  'system:daemon',
]);

/** Principals whose plaintext bearer token must NEVER be persisted into `<dataDir>/tokens/`. */
export const NON_PERSISTABLE_TOKEN_FILE_PRINCIPALS: ReadonlySet<string> = new Set([
  'system:admin',
  'party:owner',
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

export function getTokensDir(dataDir: string): string {
  if (typeof dataDir !== 'string' || dataDir.trim().length === 0) {
    throw new Error('dataDir is required and has no default');
  }
  return join(resolve(dataDir), 'tokens');
}

/** Maps a validated principal (e.g. `system:cli`, `system:host-antigravity`) to a safe `.token` filename. */
export function principalToTokenFileName(principal: string): string {
  const valid = PrincipalSchema.parse(principal);
  const safe = valid.replace(/:/g, '_');
  if (!/^[A-Za-z0-9_.-]{1,120}$/.test(safe) || safe.includes('..')) {
    throw new Error(`Principal '${principal}' cannot be mapped to a safe token filename`);
  }
  return `${safe}.token`;
}

export function getPrincipalTokenPath(dataDir: string, principal: string): string {
  return join(getTokensDir(dataDir), principalToTokenFileName(principal));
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

/**
 * Generates a random 256-bit credential for `principal`, stores ONLY its SHA-256 `tokenHash`
 * in `tokens.json` (zero plaintext in `tokens.json`, Spec 007 P0-A), and returns the raw token once.
 */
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
    const entry: HashedTokenEntry = {
      tokenHash: hashToken(token),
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

/** Writes a principal's plaintext token atomically into `<dataDir>/tokens/<safePrincipal>.token` (0600). */
export function writePrincipalTokenFile(
  dataDir: string,
  principal: string,
  token: string,
): string {
  const validPrincipal = PrincipalSchema.parse(principal);
  if (NON_PERSISTABLE_TOKEN_FILE_PRINCIPALS.has(validPrincipal)) {
    throw new Error(
      `Principal '${validPrincipal}' must never be persisted to a plaintext token file`,
    );
  }
  const tokensDir = getTokensDir(dataDir);
  ensureDir0700(tokensDir);
  const filePath = getPrincipalTokenPath(dataDir, validPrincipal);
  const tempPath = join(tokensDir, `.tmp.${String(process.pid)}.${randomUUID()}`);
  try {
    writeFileSync(tempPath, `${token.trim()}\n`, {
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
    renameSync(tempPath, filePath);
    chmodSync(filePath, 0o600);
  } catch (err) {
    try {
      unlinkSync(tempPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
  return filePath;
}

/** Reads `<dataDir>/tokens/<safePrincipal>.token` when present, else null. */
export function readPrincipalTokenFile(dataDir: string, principal: string): string | null {
  const filePath = getPrincipalTokenPath(dataDir, principal);
  if (!existsSync(filePath)) {
    return null;
  }
  const raw = readFileSync(filePath, 'utf8').trim();
  return raw.length > 0 ? raw : null;
}

/**
 * Idempotently ensures a persistent short-lived principal (e.g. `system:cli`, `system:host-*`)
 * has a `0600` token file under `<dataDir>/tokens/` whose SHA-256 hash matches `tokens.json`.
 */
export function ensurePersistentPrincipalToken(
  dataDir: string,
  principal: string,
  capabilities?: readonly string[],
): { readonly token: string; readonly tokenPath: string; readonly created: boolean } {
  const validPrincipal = PrincipalSchema.parse(principal);
  if (NON_PERSISTABLE_TOKEN_FILE_PRINCIPALS.has(validPrincipal)) {
    throw new Error(
      `Principal '${validPrincipal}' must never be persisted as a token file`,
    );
  }
  const existingFileToken = readPrincipalTokenFile(dataDir, validPrincipal);
  if (existingFileToken !== null) {
    const entries = readTokens(dataDir);
    const matched = findTokenEntryForToken(entries, existingFileToken);
    if (matched !== null && matched.principal === validPrincipal) {
      return {
        token: existingFileToken,
        tokenPath: getPrincipalTokenPath(dataDir, validPrincipal),
        created: false,
      };
    }
  }
  revokeTokens(dataDir, validPrincipal);
  const minted = addToken(dataDir, validPrincipal, capabilities);
  const tokenPath = writePrincipalTokenFile(dataDir, validPrincipal, minted.token);
  return {
    token: minted.token,
    tokenPath,
    created: true,
  };
}

/** Lists plaintext token values present in legacy `tokens.json` or `<dataDir>/tokens/*.token` for log redaction only. */
export function collectStoredSecretsForRedaction(dataDir: string): string[] {
  const secrets = new Set<string>();
  try {
    for (const entry of readTokens(dataDir)) {
      if ('token' in entry) {
        secrets.add(entry.token);
      }
    }
  } catch {
    // ignore unreadable tokens.json
  }
  try {
    const tokensDir = getTokensDir(dataDir);
    if (existsSync(tokensDir)) {
      for (const entry of readdirSync(tokensDir, { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.endsWith('.token')) continue;
        try {
          const val = readFileSync(join(tokensDir, entry.name), 'utf8').trim();
          if (val.length > 0) {
            secrets.add(val);
          }
        } catch {
          // ignore unreadable token file
        }
      }
    }
  } catch {
    // ignore unreadable tokens dir
  }
  return Array.from(secrets);
}

/** Lists principals stored in `tokens.json` without exposing any credential bytes. */
export function listPrincipals(dataDir: string): string[] {
  return readTokens(dataDir).map((entry) => entry.principal);
}

/** Revokes all credentials belonging to `principal` (removing both `tokens.json` entries and any `<dataDir>/tokens/*.token` file). */
export function revokeTokens(dataDir: string, principal: string): number {
  const validPrincipal = PrincipalSchema.parse(principal);
  const removed = withTokensLock(dataDir, () => {
    const existing = readTokens(dataDir);
    const kept: TokenEntry[] = [];
    let count = 0;

    for (const entry of existing) {
      if (entry.principal === validPrincipal) {
        count += 1;
      } else {
        kept.push(entry);
      }
    }

    if (count > 0) {
      writeTokensAtomic(dataDir, kept);
    }
    return count;
  });

  try {
    const filePath = getPrincipalTokenPath(dataDir, validPrincipal);
    if (existsSync(filePath)) {
      unlinkSync(filePath);
    }
  } catch {
    // ignore missing or non-mappable token file
  }
  return removed;
}

export interface AuthenticatedPrincipal {
  readonly principal: string;
  readonly capabilities?: readonly string[];
  readonly parentPartyId?: string;
  readonly ephemeral?: boolean;
}

/** Authenticates a bearer credential live against `<dataDir>/tokens.json` and returns its entry (rejecting reserved internal principals). */
export function authenticateTokenEntry(
  dataDir: string,
  candidateToken: string,
): AuthenticatedPrincipal | null {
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

// --- In-memory ephemeral token registry (Spec 007 P0-A: rotated per-boot tokens & lamb_* tokens) ---

export interface EphemeralTokenRegistration {
  readonly token: string;
  readonly principal: string;
  readonly capabilities?: readonly string[];
  readonly expiresAt?: number | null;
  readonly parentPartyId?: string;
}

export interface EphemeralPrincipalMeta {
  readonly principal: string;
  readonly parentPartyId?: string;
  readonly expiresAt: number | null;
}

interface StoredEphemeralEntry {
  readonly entry: HashedTokenEntry;
  readonly rawSecretForRedaction: string;
  readonly expiresAt: number | null;
  readonly parentPartyId?: string;
}

export interface EphemeralTokenRegistry {
  register(reg: EphemeralTokenRegistration): void;
  mintEphemeralLamb(
    parentPartyId: string,
    ttlMs: number,
    now: number,
  ): {
    readonly token: string;
    readonly partyId: string;
    readonly principal: string;
    readonly parentPartyId: string;
    readonly expiresAt: number;
  };
  authenticate(candidateToken: string, now: number): AuthenticatedPrincipal | null;
  getMetaByPrincipal(principal: string, now: number): EphemeralPrincipalMeta | null;
  listActiveTokenEntries(now: number): readonly HashedTokenEntry[];
  revokeByPrincipal(principal: string): number;
  getSecretsForRedaction(): readonly string[];
  clear(): void;
}

const DEFAULT_LAMB_TTL_MS = 30 * 60_000;
const MAX_LAMB_TTL_MS = 2 * 60 * 60_000;

export function createEphemeralTokenRegistry(): EphemeralTokenRegistry {
  const entries: StoredEphemeralEntry[] = [];

  const pruneExpired = (now: number): void => {
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const e = entries[i];
      if (e !== undefined && e.expiresAt !== null && e.expiresAt <= now) {
        entries.splice(i, 1);
      }
    }
  };

  return {
    register(reg: EphemeralTokenRegistration): void {
      const validPrincipal = PrincipalSchema.parse(reg.principal);
      if (isReservedInternalPrincipal(validPrincipal)) {
        throw new Error(`Principal '${validPrincipal}' is reserved for internal daemon use`);
      }
      if (typeof reg.token !== 'string' || reg.token.trim().length === 0) {
        throw new Error('Ephemeral token must be non-empty');
      }
      const normalizedCaps =
        reg.capabilities !== undefined
          ? Array.from(new Set(reg.capabilities.map((c) => c.trim()).filter((c) => c.length > 0)))
          : undefined;
      entries.push({
        entry: {
          tokenHash: hashToken(reg.token),
          principal: validPrincipal,
          ...(normalizedCaps !== undefined ? { capabilities: normalizedCaps } : {}),
        },
        rawSecretForRedaction: reg.token,
        expiresAt: reg.expiresAt ?? null,
        ...(reg.parentPartyId !== undefined ? { parentPartyId: reg.parentPartyId } : {}),
      });
    },

    mintEphemeralLamb(parentPartyId: string, ttlMs: number, now: number) {
      const trimmedParent = parentPartyId.trim();
      if (trimmedParent.length === 0 || trimmedParent === 'system' || trimmedParent.startsWith('lamb_')) {
        throw new Error(`Invalid parentPartyId '${parentPartyId}' for ephemeral lamb token`);
      }
      const clampedTtl = Math.min(
        Math.max(1000, Number.isSafeInteger(ttlMs) ? ttlMs : DEFAULT_LAMB_TTL_MS),
        MAX_LAMB_TTL_MS,
      );
      const partyId = `lamb_${randomBytes(12).toString('hex')}`;
      const principal = `party:${partyId}`;
      const token = randomBytes(32).toString('hex');
      const expiresAt = now + clampedTtl;
      pruneExpired(now);
      entries.push({
        entry: {
          tokenHash: hashToken(token),
          principal,
        },
        rawSecretForRedaction: token,
        expiresAt,
        parentPartyId: trimmedParent,
      });
      return {
        token,
        partyId,
        principal,
        parentPartyId: trimmedParent,
        expiresAt,
      };
    },

    authenticate(candidateToken: string, now: number): AuthenticatedPrincipal | null {
      pruneExpired(now);
      let matched: StoredEphemeralEntry | null = null;
      for (const item of entries) {
        if (constantTimeTokenMatchesEntry(candidateToken, item.entry) && matched === null) {
          matched = item;
        }
      }
      if (matched === null || isReservedInternalPrincipal(matched.entry.principal)) {
        return null;
      }
      return {
        principal: matched.entry.principal,
        ...(matched.entry.capabilities !== undefined
          ? { capabilities: matched.entry.capabilities }
          : {}),
        ...(matched.parentPartyId !== undefined ? { parentPartyId: matched.parentPartyId } : {}),
        ephemeral: true,
      };
    },

    getMetaByPrincipal(principal: string, now: number): EphemeralPrincipalMeta | null {
      pruneExpired(now);
      for (const item of entries) {
        if (item.entry.principal === principal) {
          return {
            principal: item.entry.principal,
            ...(item.parentPartyId !== undefined ? { parentPartyId: item.parentPartyId } : {}),
            expiresAt: item.expiresAt,
          };
        }
      }
      return null;
    },

    listActiveTokenEntries(now: number): readonly HashedTokenEntry[] {
      pruneExpired(now);
      return entries.map((e) => e.entry);
    },

    revokeByPrincipal(principal: string): number {
      let removed = 0;
      for (let i = entries.length - 1; i >= 0; i -= 1) {
        if (entries[i]?.entry.principal === principal) {
          entries.splice(i, 1);
          removed += 1;
        }
      }
      return removed;
    },

    getSecretsForRedaction(): readonly string[] {
      return entries.map((e) => e.rawSecretForRedaction);
    },

    clear(): void {
      entries.length = 0;
    },
  };
}
