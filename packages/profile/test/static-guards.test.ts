import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const PACKAGES_ROOT = resolve(TEST_DIR, '../..');

function collectTsFiles(dir: string, skipDirs: readonly string[] = []): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (skipDirs.includes(entry.name)) continue;
      files.push(...collectTsFiles(fullPath, skipDirs));
    } else if (entry.isFile() && entry.name.endsWith('.ts')) {
      files.push(fullPath);
    }
  }
  return files;
}

export function findPurityViolations(sourceText: string, fileName = 'file.ts'): string[] {
  const sf = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.Latest, true);
  const violations: string[] = [];

  function visit(node: ts.Node): void {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      const mod = node.moduleSpecifier;
      if (mod !== undefined && ts.isStringLiteral(mod) && mod.text.startsWith('node:')) {
        violations.push(`imports ${mod.text} in pure core`);
      }
    }
    if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length > 0
    ) {
      const arg = node.arguments[0];
      if (arg !== undefined && ts.isStringLiteral(arg) && arg.text.startsWith('node:')) {
        violations.push(`dynamically imports ${arg.text} in pure core`);
      }
    }
    if (
      ts.isPropertyAccessExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'z' &&
      node.name.text === 'record'
    ) {
      violations.push('uses z.record');
    }
    if (
      ts.isPropertyAccessExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'process' &&
      node.name.text === 'env'
    ) {
      violations.push('reads process.env in pure core');
    }
    if (
      ts.isPropertyAccessExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'Date' &&
      node.name.text === 'now'
    ) {
      violations.push('calls Date.now in pure core');
    }
    if (
      ts.isPropertyAccessExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'Math' &&
      node.name.text === 'random'
    ) {
      violations.push('calls Math.random in pure core');
    }
    if (ts.isAsExpression(node)) {
      const typeText = node.type.getText(sf).trim();
      if (typeText !== 'const') {
        violations.push(`uses type assertion 'as ${typeText}'`);
      }
    }
    if (ts.isTypeAssertionExpression(node)) {
      violations.push(`uses angle-bracket type assertion '<${node.type.getText(sf).trim()}>'`);
    }
    ts.forEachChild(node, visit);
  }

  visit(sf);
  return violations;
}

describe('Spec 004 pure core static guards (shell, profile, policy, triage)', () => {
  it('enforces zero z.record, zero node:*, zero ambient clock/env/random, and zero non-const type assertions across pure core sources', () => {
    const targets: readonly { pkg: string; skipDirs?: readonly string[] }[] = [
      { pkg: 'shell' },
      { pkg: 'profile', skipDirs: ['loader'] },
      { pkg: 'policy' },
      { pkg: 'triage' },
    ];

    for (const target of targets) {
      const srcDir = join(PACKAGES_ROOT, target.pkg, 'src');
      const files = collectTsFiles(srcDir, target.skipDirs ?? []);
      expect(files.length, `No source files in ${target.pkg}`).toBeGreaterThan(0);
      for (const fp of files) {
        const text = readFileSync(fp, 'utf8');
        expect(findPurityViolations(text, fp), `Violation in ${fp}`).toEqual([]);
      }
    }
  });

  it('catches real violations via TypeScript AST while ignoring prose comments', () => {
    expect(findPurityViolations('// treat command as dynamic_eval\nexport const x = [1] as const;')).toEqual([]);
    expect(findPurityViolations("import { readFileSync } from 'node:fs';")).toEqual([
      'imports node:fs in pure core',
    ]);
    expect(findPurityViolations('const s = z.record(z.string());')).toEqual(['uses z.record']);
    expect(findPurityViolations('const x = (1 as unknown) as string;')).toEqual([
      "uses type assertion 'as string'",
      "uses type assertion 'as unknown'",
    ]);
    expect(findPurityViolations('const t = Date.now(); const r = Math.random();')).toEqual([
      'calls Date.now in pure core',
      'calls Math.random in pure core',
    ]);
  });
});
