import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import type { State } from '@sheepdog/kernel';
import { parseDocument } from 'yaml';
import {
  assertNoForbiddenKeys,
  compileProfile,
  mergeProfileLayers,
  type CompiledProfile,
} from '../compile.js';
import { sha256Hex } from '../sha256.js';
import { dryRunProfileSync } from '../sync.js';

export interface ParseYamlOptions {
  readonly maxAliasCount?: number;
}

/**
 * Safely parses YAML with strict protections against duplicate keys, alias bombs,
 * and prototype-polluting keys (`__proto__`, `constructor`, `prototype`).
 */
export function parseProfileYaml(text: string, options?: ParseYamlOptions): unknown {
  const maxAliasCount = options?.maxAliasCount ?? 32;
  const doc = parseDocument(text, {
    uniqueKeys: true,
    strict: true,
  });

  if (doc.errors.length > 0) {
    const first = doc.errors[0];
    throw new Error(`YAML parse error: ${first?.message ?? 'invalid YAML'}`);
  }

  const raw: unknown = doc.toJS({ maxAliasCount });
  assertNoForbiddenKeys(raw, 'yaml');
  return raw;
}

function parseProfileText(filePath: string, text: string): unknown {
  if (filePath.endsWith('.json')) {
    const raw: unknown = JSON.parse(text);
    assertNoForbiddenKeys(raw, filePath);
    return raw;
  }
  return parseProfileYaml(text);
}

function resolveContainedPath(rootDir: string, relOrChildPath: string): string {
  if (isAbsolute(relOrChildPath)) {
    throw new Error(`Absolute extends path is forbidden: '${relOrChildPath}'`);
  }
  const resolvedRoot = resolve(rootDir);
  const resolvedTarget = resolve(resolvedRoot, relOrChildPath);
  const rel = relative(resolvedRoot, resolvedTarget);
  if (rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(`Path escapes allowed profile root: '${relOrChildPath}'`);
  }
  return resolvedTarget;
}

function writeFileAtomic(targetPath: string, content: string): void {
  mkdirSync(dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.tmp.${String(process.pid)}.${String(Date.now())}`;
  writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600 });
  renameSync(tmpPath, targetPath);
}

export interface LoadProfileOptions {
  readonly profileFile: string;
  readonly stateDir: string;
  readonly profileDDir?: string;
  readonly allowedExtendsRoot?: string;
  readonly currentState?: State;
  readonly basisSeq?: number;
  readonly now?: number;
  readonly previouslyReportedBadDigests?: Set<string>;
}

export type LoadProfileResult =
  | {
      readonly ok: true;
      readonly profile: CompiledProfile;
      readonly usedLastGoodFallback: false;
      readonly snapshotPath: string;
    }
  | {
      readonly ok: true;
      readonly profile: CompiledProfile;
      readonly usedLastGoodFallback: true;
      readonly errorMessage: string;
      readonly badContentDigest: string;
      readonly shouldNotify: boolean;
    }
  | {
      readonly ok: false;
      readonly errorMessage: string;
      readonly badContentDigest: string;
      readonly shouldNotify: boolean;
    };

function readLastGoodProfile(stateDir: string): CompiledProfile | null {
  const pointerPath = join(stateDir, 'last_good.json');
  if (!existsSync(pointerPath)) {
    return null;
  }
  const pointerRaw: unknown = JSON.parse(readFileSync(pointerPath, 'utf8'));
  if (
    typeof pointerRaw !== 'object' ||
    pointerRaw === null ||
    !('digest' in pointerRaw) ||
    typeof pointerRaw.digest !== 'string'
  ) {
    return null;
  }
  const snapPath = join(stateDir, 'profiles', `${pointerRaw.digest}.json`);
  if (!existsSync(snapPath)) {
    return null;
  }
  const snapRaw: unknown = JSON.parse(readFileSync(snapPath, 'utf8'));
  return compileProfile(snapRaw);
}

/**
 * Loads `profile.yaml` (or `.json`), resolves `extends` and `profile.d/*.yaml|*.json`,
 * compiles + validates + optionally dry-runs against `currentState`, writes immutable
 * `profiles/<digest>.json` + atomic `last_good.json`, and falls back to `last_good` on error
 * with per-bad-digest alert deduplication (U-047).
 */
export function loadProfileWithLastGood(options: LoadProfileOptions): LoadProfileResult {
  const profileDir = dirname(resolve(options.profileFile));
  const extendsRoot = resolve(options.allowedExtendsRoot ?? profileDir);
  const profileDDir = options.profileDDir ?? join(profileDir, 'profile.d');

  // Hash raw source files to deduplicate bad-file notifications
  const rawParts: string[] = [];
  const collectText = (fp: string): string => {
    const content = readFileSync(fp, 'utf8');
    rawParts.push(`${fp}\0${content}`);
    return content;
  };

  try {
    const mainText = collectText(options.profileFile);
    const mainRaw = parseProfileText(options.profileFile, mainText);

    const layers: unknown[] = [];

    // Resolve optional `extends` relative to extendsRoot (single-level pack inheritance)
    if (
      typeof mainRaw === 'object' &&
      mainRaw !== null &&
      'extends' in mainRaw &&
      Array.isArray(mainRaw.extends)
    ) {
      for (const extEntry of mainRaw.extends) {
        if (typeof extEntry !== 'string') {
          throw new Error('extends entries must be string paths');
        }
        const extPath = resolveContainedPath(extendsRoot, extEntry);
        const extText = collectText(extPath);
        layers.push(parseProfileText(extPath, extText));
      }
    }

    // Collect `profile.d/*.yaml` / `*.yml` / `*.json` in deterministic sorted order
    if (existsSync(profileDDir)) {
      const files = readdirSync(profileDDir)
        .filter((f) => f.endsWith('.yaml') || f.endsWith('.yml') || f.endsWith('.json'))
        .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      for (const fname of files) {
        const fp = join(profileDDir, fname);
        const txt = collectText(fp);
        layers.push(parseProfileText(fp, txt));
      }
    }

    const merged = layers.length > 0 ? mergeProfileLayers(mainRaw, layers) : mainRaw;
    const compiled = compileProfile(merged);

    if (options.currentState !== undefined) {
      const dry = dryRunProfileSync(
        options.currentState,
        compiled,
        options.basisSeq ?? 0,
        options.now ?? Date.now(),
      );
      if (!dry.ok) {
        throw new Error(`Profile sync dry-run failed: ${dry.errors.join('; ')}`);
      }
    }

    const profilesDir = join(options.stateDir, 'profiles');
    mkdirSync(profilesDir, { recursive: true });
    const snapshotPath = join(profilesDir, `${compiled.digest}.json`);
    if (!existsSync(snapshotPath)) {
      writeFileAtomic(snapshotPath, JSON.stringify(compiled.data, null, 2));
    }
    writeFileAtomic(
      join(options.stateDir, 'last_good.json'),
      JSON.stringify({ version: compiled.version, digest: compiled.digest }),
    );

    return {
      ok: true,
      profile: compiled,
      usedLastGoodFallback: false,
      snapshotPath,
    };
  } catch (err: unknown) {
    const errorMessage = err instanceof Error ? err.message : String(err);
    const badContentDigest = sha256Hex(rawParts.join('\n---\n') || `${options.profileFile}\0${errorMessage}`);
    const alreadyReported = options.previouslyReportedBadDigests?.has(badContentDigest) === true;
    if (!alreadyReported) {
      options.previouslyReportedBadDigests?.add(badContentDigest);
    }

    const fallback = readLastGoodProfile(options.stateDir);
    if (fallback !== null) {
      return {
        ok: true,
        profile: fallback,
        usedLastGoodFallback: true,
        errorMessage,
        badContentDigest,
        shouldNotify: !alreadyReported,
      };
    }

    return {
      ok: false,
      errorMessage,
      badContentDigest,
      shouldNotify: !alreadyReported,
    };
  }
}

export function loadProfileSnapshotByDigest(
  stateDir: string,
  digest: string,
): CompiledProfile | null {
  if (!/^[0-9a-f]{64}$/.test(digest)) {
    return null;
  }
  const snapPath = join(stateDir, 'profiles', `${digest}.json`);
  if (!existsSync(snapPath)) {
    return null;
  }
  const raw: unknown = JSON.parse(readFileSync(snapPath, 'utf8'));
  return compileProfile(raw);
}
