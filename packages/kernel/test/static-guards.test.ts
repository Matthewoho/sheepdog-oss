import { readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const KERNEL_ROOT = resolve(TEST_DIR, '..');
const SRC_DIR = join(KERNEL_ROOT, 'src');

function collectTsFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectTsFiles(fullPath));
    } else if (entry.isFile() && entry.name.endsWith('.ts')) {
      files.push(fullPath);
    }
  }
  return files;
}

const FORBIDDEN_SOURCE_PATTERNS: ReadonlyArray<{ label: string; regex: RegExp }> = [
  { label: 'Date.now', regex: /\bDate\.now\b/ },
  { label: 'new Date', regex: /\bnew\s+Date\b/ },
  { label: 'Math.random', regex: /\bMath\.random\b/ },
  { label: 'process.', regex: /\bprocess\./ },
  { label: 'setTimeout', regex: /\bsetTimeout\b/ },
  { label: 'setInterval', regex: /\bsetInterval\b/ },
  { label: 'fetch', regex: /\bfetch\s*\(/ },
  { label: 'node: import', regex: /['"]node:[^'"]+['"]/ },
  { label: 'z.record', regex: /\bz\.record\s*\(/ },
];

const FORBIDDEN_TABLE_BYPASS_PATTERNS: ReadonlyArray<{ label: string; regex: RegExp }> = [
  {
    label: 'direct ID table bracket access',
    regex: /\b(?:parties|items|obligations|grants|signals)\s*\[/,
  },
  {
    label: 'direct buckets access outside records.ts',
    regex: /\.buckets\b/,
  },
  {
    label: 'computed object literal key outside records.ts',
    regex: /[{,]\s*\[[^\]]+\]\s*:/,
  },
];

export function findPurityViolations(sourceText: string): string[] {
  const hits: string[] = [];
  for (const rule of FORBIDDEN_SOURCE_PATTERNS) {
    if (rule.regex.test(sourceText)) {
      hits.push(rule.label);
    }
  }
  return hits;
}

export function findRecordAccessViolations(sourceText: string, fileName: string): string[] {
  if (fileName === 'records.ts') {
    return [];
  }
  const hits: string[] = [];
  for (const rule of FORBIDDEN_TABLE_BYPASS_PATTERNS) {
    if (rule.regex.test(sourceText)) {
      hits.push(rule.label);
    }
  }
  return hits;
}

export function findDependencyViolations(packageJsonText: string): string[] {
  const parsed = JSON.parse(packageJsonText) as {
    dependencies?: Record<string, string>;
    peerDependencies?: Record<string, string>;
  };
  const violations: string[] = [];
  const deps = Object.keys(parsed.dependencies ?? {});
  for (const dep of deps) {
    if (dep !== 'zod') {
      violations.push(`forbidden runtime dependency: ${dep}`);
    }
    if (dep.startsWith('@sheepdog/')) {
      violations.push(`forbidden workspace dependency: ${dep}`);
    }
  }
  const peers = Object.keys(parsed.peerDependencies ?? {});
  for (const peer of peers) {
    if (peer.startsWith('@sheepdog/')) {
      violations.push(`forbidden workspace peerDependency: ${peer}`);
    }
  }
  return violations;
}

describe('Section 7 and Section 1.9 static checks and negative self-tests', () => {
  it('kernel source contains no impurity, wall-clock, randomness, fetch, node:* imports, or z.record', () => {
    const srcFiles = collectTsFiles(SRC_DIR);
    expect(srcFiles.length).toBeGreaterThan(0);

    for (const filePath of srcFiles) {
      const text = readFileSync(filePath, 'utf8');
      expect(findPurityViolations(text), `Purity violation in ${filePath}`).toEqual([]);
      expect(
        findRecordAccessViolations(text, basename(filePath)),
        `Record-access violation in ${filePath}`,
      ).toEqual([]);
    }
  });

  it('purity and record-access guards fail (turn red) on forbidden patterns', () => {
    const offendingPuritySamples = [
      'const t = Date.now();',
      'const d = new Date();',
      'const r = Math.random();',
      'const e = process.env.NODE_ENV;',
      'setTimeout(() => {}, 10);',
      'setInterval(() => {}, 10);',
      'void fetch("https://example.invalid");',
      'import fs from "node:fs";',
      'const s = z.record(z.string(), z.unknown());',
    ];
    for (const sample of offendingPuritySamples) {
      expect(findPurityViolations(sample).length, `Expected violation for: ${sample}`).toBeGreaterThan(0);
    }

    const offendingBypassSamples = [
      'const p = state.parties[actor];',
      'const it = state.items[itemId];',
      'const ob = state.obligations[obId];',
      'const g = state.grants[grantId];',
      'const sig = state.signals[signalId];',
      'const b = state.items.buckets;',
      'const next = { ...x, [id]: val };',
    ];
    for (const sample of offendingBypassSamples) {
      expect(
        findRecordAccessViolations(sample, 'item.ts').length,
        `Expected record-access violation for: ${sample}`,
      ).toBeGreaterThan(0);
    }
  });

  it('kernel package.json depends only on zod and never on workspace packages', () => {
    const pkgText = readFileSync(join(KERNEL_ROOT, 'package.json'), 'utf8');
    expect(findDependencyViolations(pkgText)).toEqual([]);
  });

  it('dependency guard fails (turns red) when non-zod runtime or workspace dependencies exist', () => {
    const nonZodManifest = JSON.stringify({
      name: '@sheepdog/kernel',
      dependencies: { zod: '^3.24.0', lodash: '^4.17.21' },
    });
    const workspaceManifest = JSON.stringify({
      name: '@sheepdog/kernel',
      dependencies: { zod: '^3.24.0', '@sheepdog/other': 'workspace:*' },
    });
    expect(findDependencyViolations(nonZodManifest).length).toBeGreaterThan(0);
    expect(findDependencyViolations(workspaceManifest).length).toBeGreaterThan(0);
  });
});
