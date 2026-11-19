import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { KERNEL_VERSION } from '@sheepdog/kernel';
import { describe, expect, it } from 'vitest';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const DAEMON_ROOT = resolve(TEST_DIR, '..');
const SRC_DIR = join(DAEMON_ROOT, 'src');
const KERNEL_PKG_PATH = resolve(DAEMON_ROOT, '..', 'kernel', 'package.json');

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
  {
    label: 'imports @sheepdog/client runtime instead of @sheepdog/client/protocol',
    regex: /from\s+['"]@sheepdog\/client['"]/,
  },
  {
    label: 'reads process.env (no env defaults or test switches allowed)',
    regex: /\bprocess\.env\b/,
  },
];

export function findDaemonSourceViolations(sourceText: string): string[] {
  const hits: string[] = [];
  for (const rule of FORBIDDEN_SOURCE_PATTERNS) {
    if (rule.regex.test(sourceText)) {
      hits.push(rule.label);
    }
  }
  return hits;
}

export function findDaemonManifestViolations(packageJsonText: string): string[] {
  const parsed = JSON.parse(packageJsonText) as {
    bin?: Record<string, string>;
    dependencies?: Record<string, string>;
  };
  const violations: string[] = [];
  const binNames = Object.keys(parsed.bin ?? {});
  if (!binNames.includes('sd2d')) {
    violations.push("missing 'sd2d' bin entry");
  }
  if (binNames.includes('sheepdog')) {
    violations.push("must not claim 'sheepdog' command name");
  }
  const allowedDeps = new Set([
    '@sheepdog/client',
    '@sheepdog/kernel',
    '@sheepdog/store',
    'zod',
  ]);
  for (const dep of Object.keys(parsed.dependencies ?? {})) {
    if (!allowedDeps.has(dep)) {
      violations.push(`unexpected runtime dependency: ${dep}`);
    }
  }
  return violations;
}

describe('@sheepdog/daemon static architecture and packaging guards', () => {
  it('daemon source imports only @sheepdog/client/protocol and never reads process.env', () => {
    const srcFiles = collectTsFiles(SRC_DIR);
    expect(srcFiles.length).toBeGreaterThan(0);

    for (const filePath of srcFiles) {
      const text = readFileSync(filePath, 'utf8');
      expect(findDaemonSourceViolations(text), `Violation in ${filePath}`).toEqual([]);
    }
  });

  it('daemon package.json exposes sd2d (never sheepdog) and keeps KERNEL_VERSION in sync', () => {
    const pkgText = readFileSync(join(DAEMON_ROOT, 'package.json'), 'utf8');
    expect(findDaemonManifestViolations(pkgText)).toEqual([]);

    const kernelPkg = JSON.parse(readFileSync(KERNEL_PKG_PATH, 'utf8')) as { version: string };
    expect(KERNEL_VERSION).toBe(kernelPkg.version);
  });

  it('static guards turn red on @sheepdog/client runtime import, process.env, or sheepdog bin', () => {
    expect(
      findDaemonSourceViolations("import { SheepdogClient } from '@sheepdog/client';").length,
    ).toBeGreaterThan(0);
    expect(
      findDaemonSourceViolations('if (process.env.KILL_NOW) process.exit(1);').length,
    ).toBeGreaterThan(0);
    expect(
      findDaemonManifestViolations(
        JSON.stringify({ bin: { sheepdog: './dist/bin.js' }, dependencies: {} }),
      ).length,
    ).toBeGreaterThan(0);
  });
});
