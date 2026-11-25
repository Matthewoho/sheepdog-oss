#!/usr/bin/env node
/**
 * `sd2-hook` CLI entry point.
 * Zero static imports of `zod`, `yaml`, or `@sheepdog/*` for minimal cold-start latency.
 */
import * as nodeModule from 'node:module';
import {
  DEFAULT_HOOK_RPC_TIMEOUT_MS,
  MAX_HOOK_STDIN_BYTES,
  formatPreToolUseDeny,
  formatStopAllow,
  runHookHotPath,
  type HookCliConfig,
  type HookEventKind,
  type HookHostDialect,
} from '../hot-path.js';

if (typeof nodeModule.enableCompileCache === 'function') {
  try {
    nodeModule.enableCompileCache();
  } catch {
    // ignore compile cache unavailability
  }
}

function parseCliArgs(argv: readonly string[]): HookCliConfig {
  let eventKind: HookEventKind = 'pre_tool_use';
  let hostDialect: HookHostDialect | undefined;
  let dataDir: string | undefined;
  let partyId: string | undefined;
  let deliveryId: string | undefined;
  let sessionId: string | undefined;
  let tokenFile: string | undefined;
  let mcpServerName: string | undefined;
  let rpcTimeoutMs = DEFAULT_HOOK_RPC_TIMEOUT_MS;
  const extraProtectedRoots: string[] = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined) continue;
    if (arg === 'pre-tool-use' || arg === 'pre_tool_use') {
      eventKind = 'pre_tool_use';
    } else if (arg === 'stop') {
      eventKind = 'stop';
    } else if (arg === '--host' && i + 1 < argv.length) {
      const next = argv[i + 1];
      if (next === 'antigravity' || next === 'codex') {
        hostDialect = next;
      }
      i += 1;
    } else if (arg === '--data-dir' && i + 1 < argv.length) {
      dataDir = argv[i + 1];
      i += 1;
    } else if (arg === '--party' && i + 1 < argv.length) {
      partyId = argv[i + 1];
      i += 1;
    } else if (arg === '--delivery-id' && i + 1 < argv.length) {
      deliveryId = argv[i + 1];
      i += 1;
    } else if (arg === '--session-id' && i + 1 < argv.length) {
      sessionId = argv[i + 1];
      i += 1;
    } else if (arg === '--token-file' && i + 1 < argv.length) {
      tokenFile = argv[i + 1];
      i += 1;
    } else if (arg === '--mcp-server' && i + 1 < argv.length) {
      mcpServerName = argv[i + 1];
      i += 1;
    } else if (arg === '--timeout-ms' && i + 1 < argv.length) {
      const parsed = Number(argv[i + 1]);
      if (Number.isSafeInteger(parsed) && parsed > 0) {
        rpcTimeoutMs = parsed;
      }
      i += 1;
    } else if (arg === '--protect-root' && i + 1 < argv.length) {
      const next = argv[i + 1];
      if (next !== undefined && next.length > 0) {
        extraProtectedRoots.push(next);
      }
      i += 1;
    }
  }

  return {
    eventKind,
    ...(hostDialect !== undefined ? { hostDialect } : {}),
    ...(dataDir !== undefined ? { dataDir } : {}),
    ...(partyId !== undefined ? { partyId } : {}),
    ...(deliveryId !== undefined ? { deliveryId } : {}),
    ...(sessionId !== undefined ? { sessionId } : {}),
    ...(tokenFile !== undefined ? { tokenFile } : {}),
    ...(mcpServerName !== undefined ? { mcpServerName } : {}),
    rpcTimeoutMs,
    extraProtectedRoots,
  };
}

function readBoundedStdin(maxBytes: number): Promise<string> {
  return new Promise((resolveRead) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let truncated = false;
    process.stdin.on('data', (chunk: Buffer) => {
      if (truncated) return;
      total += chunk.byteLength;
      if (total > maxBytes + 1) {
        truncated = true;
        chunks.push(chunk.subarray(0, Math.max(0, maxBytes + 1 - (total - chunk.byteLength))));
        return;
      }
      chunks.push(chunk);
    });
    process.stdin.once('end', () => {
      resolveRead(Buffer.concat(chunks).toString('utf8'));
    });
    process.stdin.once('error', () => {
      resolveRead('');
    });
  });
}

async function main(): Promise<void> {
  const config = parseCliArgs(process.argv.slice(2));
  try {
    const rawStdin = await readBoundedStdin(MAX_HOOK_STDIN_BYTES);
    const result = await runHookHotPath(rawStdin, config, process.env);
    process.stdout.write(`${result.stdoutJson}\n`);
    process.exitCode = result.exitCode;
  } catch (err: unknown) {
    const fallbackDialect: HookHostDialect = config.hostDialect ?? 'codex';
    const out =
      config.eventKind === 'stop'
        ? formatStopAllow()
        : formatPreToolUseDeny(
            fallbackDialect,
            `Unexpected hook error: ${err instanceof Error ? err.message : String(err)}`,
          );
    process.stdout.write(`${out}\n`);
    process.exitCode = 0;
  }
}

void main();
