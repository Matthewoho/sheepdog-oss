import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { join, posix, relative, resolve, sep } from 'node:path';
import { parse as parseYaml } from 'yaml';
import {
  LoopFrontmatterSchema,
  type LoadedLoopManifest,
  type LoopFrontmatter,
} from './schema.js';

const IGNORED_TREE_NAMES = new Set(['MEMORY.md', '.DS_Store', '__pycache__']);

function canonicalizeValue(val: unknown): unknown {
  if (Array.isArray(val)) {
    return val.map(canonicalizeValue);
  }
  if (val !== null && typeof val === 'object') {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(val).sort()) {
      const v: unknown = Reflect.get(val, k);
      if (v !== undefined) {
        out[k] = canonicalizeValue(v);
      }
    }
    return out;
  }
  return val;
}

export function parseLoopMarkdown(rawContent: string): {
  readonly frontmatter: LoopFrontmatter;
  readonly body: string;
} {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(rawContent);
  if (match === null) {
    throw new Error('LOOP.md must start with YAML frontmatter fenced by ---');
  }
  const yamlText = match[1] ?? '';
  const body = (match[2] ?? '').trim();
  const parsedYaml: unknown = parseYaml(yamlText);
  const frontmatter = LoopFrontmatterSchema.parse(parsedYaml);
  return { frontmatter, body };
}

function collectLoopFiles(
  rootReal: string,
  currentDir: string,
  out: string[],
  visitedDirs: Set<string> = new Set([rootReal]),
): void {
  const entries = readdirSync(currentDir, { withFileTypes: true }).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );
  for (const entry of entries) {
    if (IGNORED_TREE_NAMES.has(entry.name)) {
      continue;
    }
    if (entry.name.endsWith('.pyc')) {
      continue;
    }
    const fullPath = join(currentDir, entry.name);
    const lst = lstatSync(fullPath);
    if (lst.isSymbolicLink()) {
      const targetReal = realpathSync(fullPath);
      if (targetReal !== rootReal && !targetReal.startsWith(`${rootReal}${sep}`)) {
        throw new Error(`Loop directory contains escaping symlink: '${entry.name}'`);
      }
      if (lstatSync(targetReal).isDirectory()) {
        if (visitedDirs.has(targetReal)) {
          continue;
        }
        visitedDirs.add(targetReal);
        collectLoopFiles(rootReal, targetReal, out, visitedDirs);
      } else {
        out.push(fullPath);
      }
      continue;
    }
    if (lst.isDirectory()) {
      const dirReal = realpathSync(fullPath);
      if (visitedDirs.has(dirReal)) {
        continue;
      }
      visitedDirs.add(dirReal);
      collectLoopFiles(rootReal, fullPath, out, visitedDirs);
    } else if (lst.isFile()) {
      out.push(fullPath);
    }
  }
}

/**
 * Computes a deterministic SHA-256 digest over:
 * 1. Canonicalized LOOP.md frontmatter (including argv, inputs, secrets, cadence, autonomy).
 * 2. Every regular file in the loop directory tree (probe.py, imported helper modules, fixtures, LOOP.md),
 *    excluding only the auto-exported read-only `MEMORY.md`, `.DS_Store`, and `__pycache__`.
 * Modifying a single byte in ANY script, helper module, or frontmatter field changes this hash (I-007-11).
 */
export function computeLoopDirectorySha256(
  loopDir: string,
  frontmatter: LoopFrontmatter,
): string {
  const rootReal = realpathSync(resolve(loopDir));
  const files: string[] = [];
  collectLoopFiles(rootReal, rootReal, files);
  const sortedRelFiles = files
    .map((f) => ({
      abs: f,
      rel: relative(rootReal, f).split(sep).join(posix.sep),
    }))
    .sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));

  const hash = createHash('sha256');
  hash.update('sheepdog-loop-tree-v2\0');
  hash.update(JSON.stringify(canonicalizeValue(frontmatter)));
  hash.update('\0');
  for (const f of sortedRelFiles) {
    hash.update(f.rel);
    hash.update('\0');
    hash.update(readFileSync(f.abs));
    hash.update('\0');
  }
  return hash.digest('hex');
}

export function loadLoopManifestFromDir(loopDir: string): LoadedLoopManifest {
  const resolvedDir = resolve(loopDir);
  const manifestPath = join(resolvedDir, 'LOOP.md');
  if (!existsSync(manifestPath)) {
    throw new Error(`Missing LOOP.md in '${resolvedDir}'`);
  }
  const raw = readFileSync(manifestPath, 'utf8');
  const { frontmatter, body } = parseLoopMarkdown(raw);
  const dirSha256 = computeLoopDirectorySha256(resolvedDir, frontmatter);
  return {
    id: frontmatter.id,
    dirPath: resolvedDir,
    manifestPath,
    frontmatter,
    promptBody: body,
    dirSha256,
  };
}

export function discoverLoopManifests(loopsDir: string): {
  readonly manifests: readonly LoadedLoopManifest[];
  readonly errors: readonly { readonly dirName: string; readonly error: string }[];
} {
  const resolvedRoot = resolve(loopsDir);
  if (!existsSync(resolvedRoot)) {
    return { manifests: [], errors: [] };
  }
  const manifests: LoadedLoopManifest[] = [];
  const errors: { readonly dirName: string; readonly error: string }[] = [];
  const entries = readdirSync(resolvedRoot, { withFileTypes: true }).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) {
      continue;
    }
    const candidateDir = join(resolvedRoot, entry.name);
    if (!existsSync(join(candidateDir, 'LOOP.md'))) {
      continue;
    }
    try {
      const loaded = loadLoopManifestFromDir(candidateDir);
      if (loaded.id !== entry.name) {
        errors.push({
          dirName: entry.name,
          error: `Loop frontmatter id '${loaded.id}' does not match directory name '${entry.name}'`,
        });
        continue;
      }
      manifests.push(loaded);
    } catch (err) {
      errors.push({
        dirName: entry.name,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return { manifests, errors };
}
