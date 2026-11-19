import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const CLIENT_ROOT = resolve(TEST_DIR, '..');
const SRC_DIR = join(CLIENT_ROOT, 'src');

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

const FORBIDDEN_IMPORTS: ReadonlyArray<{ label: string; regex: RegExp }> = [
  { label: 'workspace @sheepdog/* import', regex: /from\s+['"]@sheepdog\/[^'"]+['"]/ },
  { label: 'dynamic @sheepdog/* import', regex: /import\s*\(\s*['"]@sheepdog\/[^'"]+['"]\s*\)/ },
  { label: 'sqlite import', regex: /['"]node:sqlite['"]/ },
];

export function findClientSourceViolations(sourceText: string): string[] {
  const hits: string[] = [];
  for (const rule of FORBIDDEN_IMPORTS) {
    if (rule.regex.test(sourceText)) {
      hits.push(rule.label);
    }
  }
  return hits;
}

export function findClientDependencyViolations(packageJsonText: string): string[] {
  const parsed = JSON.parse(packageJsonText) as {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
    peerDependencies?: Record<string, string>;
  };
  const violations: string[] = [];
  for (const dep of Object.keys(parsed.dependencies ?? {})) {
    if (dep !== 'zod') {
      violations.push(`forbidden runtime dependency: ${dep}`);
    }
  }
  for (const dep of Object.keys(parsed.devDependencies ?? {})) {
    if (dep.startsWith('@sheepdog/')) {
      violations.push(`forbidden workspace devDependency: ${dep}`);
    }
  }
  for (const peer of Object.keys(parsed.peerDependencies ?? {})) {
    if (peer.startsWith('@sheepdog/')) {
      violations.push(`forbidden workspace peerDependency: ${peer}`);
    }
  }
  return violations;
}

describe('@sheepdog/client dependency direction static guards', () => {
  it('client source does not import @sheepdog/* or node:sqlite', () => {
    const srcFiles = collectTsFiles(SRC_DIR);
    expect(srcFiles.length).toBeGreaterThan(0);

    for (const filePath of srcFiles) {
      const text = readFileSync(filePath, 'utf8');
      expect(findClientSourceViolations(text), `Violation in ${filePath}`).toEqual([]);
    }
  });

  it('client package.json depends only on zod and never on kernel, store, or daemon', () => {
    const pkgText = readFileSync(join(CLIENT_ROOT, 'package.json'), 'utf8');
    expect(findClientDependencyViolations(pkgText)).toEqual([]);
  });

  it('static guards turn red on forbidden imports or workspace dependencies', () => {
    expect(
      findClientSourceViolations("import { openStore } from '@sheepdog/store';").length,
    ).toBeGreaterThan(0);
    expect(
      findClientSourceViolations("import { decide } from '@sheepdog/kernel';").length,
    ).toBeGreaterThan(0);
    expect(
      findClientSourceViolations("import { DatabaseSync } from 'node:sqlite';").length,
    ).toBeGreaterThan(0);

    const badPkg = JSON.stringify({
      name: '@sheepdog/client',
      dependencies: { zod: '^3.24.0', '@sheepdog/store': 'workspace:*' },
    });
    expect(findClientDependencyViolations(badPkg).length).toBeGreaterThan(0);
  });
});
