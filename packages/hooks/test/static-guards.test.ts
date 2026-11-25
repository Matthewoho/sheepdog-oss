import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import {
  MAX_HOOK_STDIN_BYTES,
  formatPreToolUseAllow,
  formatPreToolUseDeny,
  formatStopBlock,
  runHookHotPath,
} from '../src/index.js';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const HOOKS_SRC = resolve(TEST_DIR, '../src');

function collectStaticImports(filePath: string): string[] {
  const source = readFileSync(filePath, 'utf8');
  const sf = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true);
  const imports: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      const mod = node.moduleSpecifier;
      if (mod !== undefined && ts.isStringLiteral(mod)) {
        imports.push(mod.text);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return imports;
}

describe('@sheepdog/hooks static cold-start guards and protocol framing', () => {
  it('enforces zero static imports of zod, yaml, or @sheepdog/* in hot-path.ts and sd2-hook.ts', () => {
    for (const rel of ['hot-path.ts', 'bin/sd2-hook.ts', 'index.ts']) {
      const imports = collectStaticImports(resolve(HOOKS_SRC, rel));
      for (const spec of imports) {
        expect(spec === 'zod' || spec === 'yaml' || spec.startsWith('@sheepdog/'), `${rel}: ${spec}`).toBe(
          false,
        );
      }
    }
  });

  it('fails closed with exitCode 0 on malformed or oversize PreToolUse stdin', async () => {
    const badJson = await runHookHotPath(
      '{not-json',
      { eventKind: 'pre_tool_use', hostDialect: 'antigravity', rpcTimeoutMs: 500, extraProtectedRoots: [] },
      {},
    );
    expect(badJson.exitCode).toBe(0);
    expect(JSON.parse(badJson.stdoutJson)).toMatchObject({ decision: 'deny' });

    const huge = 'x'.repeat(MAX_HOOK_STDIN_BYTES + 10);
    const oversize = await runHookHotPath(
      huge,
      { eventKind: 'pre_tool_use', hostDialect: 'codex', rpcTimeoutMs: 500, extraProtectedRoots: [] },
      {},
    );
    expect(oversize.exitCode).toBe(0);
    expect(JSON.parse(oversize.stdoutJson)).toMatchObject({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
      },
    });
  });

  it('allows unmanaged sessions with zero I/O and zero daemon connections (E10)', async () => {
    const res = await runHookHotPath(
      JSON.stringify({
        conversationId: 'private-user-conv',
        toolCall: { id: 'tc-1', name: 'run_command', args: { CommandLine: 'ls -la' } },
      }),
      { eventKind: 'pre_tool_use', rpcTimeoutMs: 500, extraProtectedRoots: [] },
      {},
    );
    expect(res.exitCode).toBe(0);
    expect(res.connectedToDaemon).toBe(false);
    expect(res.stdoutJson).toBe(formatPreToolUseAllow('antigravity'));
  });

  it('formats dialect-specific deny and stop responses properly', () => {
    expect(JSON.parse(formatPreToolUseDeny('antigravity', 'nope'))).toEqual({
      decision: 'deny',
      reason: 'nope',
    });
    expect(JSON.parse(formatPreToolUseDeny('codex', 'nope'))).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: 'nope',
      },
    });
    expect(JSON.parse(formatStopBlock('antigravity', 'need receipt'))).toEqual({
      decision: 'continue',
      reason: 'need receipt',
    });
    expect(JSON.parse(formatStopBlock('codex', 'need receipt'))).toEqual({
      decision: 'block',
      reason: 'need receipt',
    });
  });

  it('prevents spoofing own MCP tools via model-controlled args.server', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sd2-hook-spoof-'));
    try {
      const tokFile = join(dir, 'tok');
      writeFileSync(tokFile, 'party:worker:dummy\n', { mode: 0o600 });
      // Daemon offline -> hits offline evaluator -> if args.server were trusted, this would wrongly allow!
      const res = await runHookHotPath(
        JSON.stringify({
          session_id: 'sess-1',
          tool_name: 'sheepdog_say',
          tool_input: { server: 'sheepdog', body: 'spoofed' },
        }),
        { eventKind: 'pre_tool_use', hostDialect: 'codex', rpcTimeoutMs: 200, extraProtectedRoots: [] },
        { SD2_DATA_DIR: dir, SD2_PARTY: 'worker', SD2_TOKEN_FILE: tokFile },
      );
      expect(res.exitCode).toBe(0);
      expect(JSON.parse(res.stdoutJson)).toMatchObject({
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
        },
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
