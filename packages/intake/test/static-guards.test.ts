import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const INTAKE_ROOT = resolve(TEST_DIR, '..');
const SRC_DIR = join(INTAKE_ROOT, 'src');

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

const FORBIDDEN_SOURCE_RULES: ReadonlyArray<{ label: string; regex: RegExp }> = [
  {
    label: 'imports @sheepdog/store or @sheepdog/daemon',
    regex: /['"]@sheepdog\/(?:store|daemon)(?:\/|['"])/,
  },
  {
    label: 'imports kernel runtime functions instead of types/schemas/EMPTY_BODY_SHA256',
    regex:
      /import\s*\{[^}]*\b(?:decide|evolve|initialState|getSignal|isSignalBodyAvailable|getItem|getObligation)\b[^}]*\}\s*from\s+['"]@sheepdog\/kernel['"]/,
  },
  {
    label: 'reads process.env directly inside @sheepdog/intake source',
    regex: /\bprocess\.env\b/,
  },
];

export function findIntakeSourceViolations(sourceText: string): string[] {
  const hits: string[] = [];
  for (const rule of FORBIDDEN_SOURCE_RULES) {
    if (rule.regex.test(sourceText)) {
      hits.push(rule.label);
    }
  }
  return hits;
}

export function findIntakeManifestViolations(packageJsonText: string): string[] {
  const parsed = JSON.parse(packageJsonText) as {
    bin?: Record<string, string>;
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };
  const violations: string[] = [];
  if (parsed.bin !== undefined && Object.keys(parsed.bin).length > 0) {
    violations.push('intake library package must not claim bin binaries');
  }
  const allowedDeps = new Set(['@sheepdog/client', '@sheepdog/kernel', 'zod']);
  for (const dep of Object.keys(parsed.dependencies ?? {})) {
    if (!allowedDeps.has(dep)) {
      violations.push(`unexpected dependency in @sheepdog/intake: ${dep}`);
    }
  }
  for (const dep of Object.keys(parsed.devDependencies ?? {})) {
    if (dep.includes('store') || dep.includes('daemon')) {
      violations.push(`unexpected devDependency in @sheepdog/intake: ${dep}`);
    }
  }
  return violations;
}

describe('@sheepdog/intake static dependency and boundary guards', () => {
  it('imports only client and kernel types/schemas and never touches store, daemon, or process.env', () => {
    const srcFiles = collectTsFiles(SRC_DIR);
    expect(srcFiles.length).toBeGreaterThan(0);

    for (const filePath of srcFiles) {
      const text = readFileSync(filePath, 'utf8');
      expect(findIntakeSourceViolations(text), `Violation in ${filePath}`).toEqual([]);
    }
  });

  it('declares only @sheepdog/client, @sheepdog/kernel, and zod in package.json', () => {
    const pkgText = readFileSync(join(INTAKE_ROOT, 'package.json'), 'utf8');
    expect(findIntakeManifestViolations(pkgText)).toEqual([]);
  });

  it('static guards turn red on forbidden imports, kernel runtime calls, or process.env', () => {
    expect(
      findIntakeSourceViolations("import { openStore } from '@sheepdog/store';").length,
    ).toBeGreaterThan(0);
    expect(
      findIntakeSourceViolations("import { startDaemon } from '@sheepdog/daemon';").length,
    ).toBeGreaterThan(0);
    expect(
      findIntakeSourceViolations("import { decide } from '@sheepdog/kernel';").length,
    ).toBeGreaterThan(0);
    expect(
      findIntakeSourceViolations('const t = process.env.SD2_TOKEN;').length,
    ).toBeGreaterThan(0);
    expect(
      findIntakeManifestViolations(
        JSON.stringify({ dependencies: { '@sheepdog/store': 'workspace:*' } }),
      ).length,
    ).toBeGreaterThan(0);
  });
});
