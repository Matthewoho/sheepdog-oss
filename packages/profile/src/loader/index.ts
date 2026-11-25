import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { State } from '@sheepdog/kernel';
import { isMap, isPair, isSeq, parseDocument } from 'yaml';
import {
  assertNoForbiddenKeys,
  compileProfile,
  mergeProfileLayers,
  type CompiledProfile,
} from '../compile.js';
import { sha256Hex } from '../sha256.js';
import { dryRunProfileSync } from '../sync.js';

export const DEFAULT_MAX_FILE_BYTES = 1_048_576; // 1 MiB
export const DEFAULT_MAX_YAML_DEPTH = 32;

export interface ParseYamlOptions {
  readonly maxAliasCount?: number;
  readonly maxDepth?: number;
  readonly maxBytes?: number;
}

function assertYamlAstDepth(node: unknown, maxDepth: number, depth = 0): void {
  if (depth > maxDepth) {
    throw new Error(`YAML nesting depth exceeds maximum of ${String(maxDepth)}`);
  }
  if (isMap(node)) {
    for (const item of node.items) {
      if (isPair(item)) {
        assertYamlAstDepth(item.key, maxDepth, depth + 1);
        assertYamlAstDepth(item.value, maxDepth, depth + 1);
      }
    }
    return;
  }
  if (isSeq(node)) {
    for (const item of node.items) {
      assertYamlAstDepth(item, maxDepth, depth + 1);
    }
  }
}

function assertJsonValueDepth(value: unknown, maxDepth: number, depth = 0): void {
  if (depth > maxDepth) {
    throw new Error(`JSON nesting depth exceeds maximum of ${String(maxDepth)}`);
  }
  if (value === null || typeof value !== 'object') {
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      assertJsonValueDepth(item, maxDepth, depth + 1);
    }
    return;
  }
  for (const val of Object.values(value)) {
    assertJsonValueDepth(val, maxDepth, depth + 1);
  }
}

/**
 * Safely parses YAML with strict protections against duplicate keys, alias bombs,
 * size/depth exhaustion, and prototype-polluting keys (`__proto__`, `constructor`, `prototype`).
 */
export function parseProfileYaml(text: string, options?: ParseYamlOptions): unknown {
  const maxAliasCount = options?.maxAliasCount ?? 32;
  const maxDepth = options?.maxDepth ?? DEFAULT_MAX_YAML_DEPTH;
  const maxBytes = options?.maxBytes ?? DEFAULT_MAX_FILE_BYTES;

  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    throw new Error(`YAML input exceeds maximum size of ${String(maxBytes)} bytes`);
  }

  const doc = parseDocument(text, {
    uniqueKeys: true,
    strict: true,
  });

  if (doc.errors.length > 0) {
    const first = doc.errors[0];
    throw new Error(`YAML parse error: ${first?.message ?? 'invalid YAML'}`);
  }

  assertYamlAstDepth(doc.contents, maxDepth, 0);

  const raw: unknown = doc.toJS({ maxAliasCount });
  assertNoForbiddenKeys(raw, 'yaml');
  return raw;
}

function parseProfileText(filePath: string, text: string, maxDepth: number, maxBytes: number): unknown {
  if (filePath.endsWith('.json')) {
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new Error(`JSON file '${filePath}' exceeds maximum size of ${String(maxBytes)} bytes`);
    }
    const raw: unknown = JSON.parse(text);
    assertJsonValueDepth(raw, maxDepth, 0);
    assertNoForbiddenKeys(raw, filePath);
    return raw;
  }
  return parseProfileYaml(text, { maxDepth, maxBytes });
}

function isRealPathWithin(realRoot: string, realTarget: string): boolean {
  return realTarget === realRoot || realTarget.startsWith(`${realRoot}${sep}`);
}

function assertRealContained(realRoot: string, targetPath: string, label: string): string {
  const realTarget = realpathSync(targetPath);
  if (!isRealPathWithin(realRoot, realTarget)) {
    throw new Error(`Path or symlink escapes allowed profile root: '${label}'`);
  }
  return realTarget;
}

function resolveContainedPath(rootDir: string, realRoot: string, relOrChildPath: string): string {
  if (isAbsolute(relOrChildPath)) {
    throw new Error(`Absolute extends path is forbidden: '${relOrChildPath}'`);
  }
  const resolvedRoot = resolve(rootDir);
  const resolvedTarget = resolve(resolvedRoot, relOrChildPath);
  const rel = relative(resolvedRoot, resolvedTarget);
  if (rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(`Path escapes allowed profile root: '${relOrChildPath}'`);
  }
  return assertRealContained(realRoot, resolvedTarget, relOrChildPath);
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
  readonly maxFileBytes?: number;
  readonly maxYamlDepth?: number;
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
  try {
    const pointerPath = join(stateDir, 'last_good.json');
    if (!existsSync(pointerPath)) {
      return null;
    }
    const pointerRaw: unknown = JSON.parse(readFileSync(pointerPath, 'utf8'));
    if (
      typeof pointerRaw !== 'object' ||
      pointerRaw === null ||
      !('digest' in pointerRaw) ||
      typeof pointerRaw.digest !== 'string' ||
      !/^[0-9a-f]{64}$/.test(pointerRaw.digest)
    ) {
      return null;
    }
    const snapPath = join(stateDir, 'profiles', `${pointerRaw.digest}.json`);
    if (!existsSync(snapPath)) {
      return null;
    }
    const snapRaw: unknown = JSON.parse(readFileSync(snapPath, 'utf8'));
    return compileProfile(snapRaw);
  } catch {
    return null;
  }
}

/**
 * Loads `profile.yaml` (or `.json`), resolves `extends` and `profile.d/*.yaml|*.json`
 * with strict lexical + realpath symlink containment and bounded size/depth checks,
 * compiles + validates + optionally dry-runs against `currentState`, writes immutable
 * `profiles/<digest>.json` + atomic `last_good.json`, and falls back to `last_good` on error
 * with per-bad-digest alert deduplication (U-047). Never throws on corrupt `last_good.json`.
 */
export function loadProfileWithLastGood(options: LoadProfileOptions): LoadProfileResult {
  const resolvedProfileFile = resolve(options.profileFile);
  const profileDir = dirname(resolvedProfileFile);
  const extendsRoot = resolve(options.allowedExtendsRoot ?? profileDir);
  const profileDDir = resolve(options.profileDDir ?? join(profileDir, 'profile.d'));
  const maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  const maxYamlDepth = options.maxYamlDepth ?? DEFAULT_MAX_YAML_DEPTH;

  // Hash raw source files to deduplicate bad-file notifications
  const rawParts: string[] = [];
  const collectText = (fp: string): string => {
    const st = statSync(fp);
    if (!st.isFile()) {
      throw new Error(`Profile source is not a regular file: '${fp}'`);
    }
    if (st.size > maxFileBytes) {
      throw new Error(`Profile file '${fp}' exceeds maximum size of ${String(maxFileBytes)} bytes`);
    }
    const content = readFileSync(fp, 'utf8');
    rawParts.push(`${fp}\0${content}`);
    return content;
  };

  try {
    const realExtendsRoot = realpathSync(extendsRoot);
    const realProfileDir = realpathSync(profileDir);

    // Ensure profileFile itself does not escape extendsRoot via symlink when allowedExtendsRoot is specified
    const realMainFile =
      options.allowedExtendsRoot !== undefined
        ? assertRealContained(realExtendsRoot, resolvedProfileFile, options.profileFile)
        : assertRealContained(realProfileDir, resolvedProfileFile, options.profileFile);

    const mainText = collectText(realMainFile);
    const mainRaw = parseProfileText(realMainFile, mainText, maxYamlDepth, maxFileBytes);

    const layers: unknown[] = [];

    // Resolve optional `extends` relative to extendsRoot (single-level pack inheritance, symlink-checked)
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
        const extPath = resolveContainedPath(extendsRoot, realExtendsRoot, extEntry);
        const extText = collectText(extPath);
        layers.push(parseProfileText(extPath, extText, maxYamlDepth, maxFileBytes));
      }
    }

    // Collect `profile.d/*.yaml` / `*.yml` / `*.json` in deterministic sorted order with strict symlink containment
    if (existsSync(profileDDir)) {
      const lstatDir = lstatSync(profileDDir);
      const profileDAnchor = options.profileDDir === undefined ? realProfileDir : realExtendsRoot;
      const realProfileDDir = assertRealContained(profileDAnchor, profileDDir, 'profile.d');
      if (lstatDir.isSymbolicLink() && !isRealPathWithin(profileDAnchor, realProfileDDir)) {
        throw new Error("Symlink 'profile.d' escapes allowed profile root");
      }

      const files = readdirSync(realProfileDDir)
        .filter((f) => f.endsWith('.yaml') || f.endsWith('.yml') || f.endsWith('.json'))
        .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      for (const fname of files) {
        const candidatePath = join(realProfileDDir, fname);
        const realEntryPath = assertRealContained(realProfileDDir, candidatePath, `profile.d/${fname}`);
        const txt = collectText(realEntryPath);
        layers.push(parseProfileText(realEntryPath, txt, maxYamlDepth, maxFileBytes));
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
  try {
    if (!/^[0-9a-f]{64}$/.test(digest)) {
      return null;
    }
    const snapPath = join(stateDir, 'profiles', `${digest}.json`);
    if (!existsSync(snapPath)) {
      return null;
    }
    const raw: unknown = JSON.parse(readFileSync(snapPath, 'utf8'));
    return compileProfile(raw);
  } catch {
    return null;
  }
}
