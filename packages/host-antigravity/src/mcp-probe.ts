import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';

export interface AntigravityMcpProbeConfig {
  readonly mcpConfigPath: string;
  readonly serverName?: string;
  readonly expectedBinaryPath: string;
}

export interface AntigravityMcpProbeResult {
  readonly ok: boolean;
  readonly detail: string;
}

const VALID_SERVER_NAME_RE = /^[a-z0-9]+$/;

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function safeRealpath(p: string): string {
  const abs = resolve(p);
  if (!existsSync(abs)) return abs;
  try {
    return typeof realpathSync.native === 'function' ? realpathSync.native(abs) : realpathSync(abs);
  } catch {
    return abs;
  }
}

/**
 * Verifies Antigravity's `mcp_config.json` before accepting deliveries (Spec 005 §5.1 / §3.1):
 * 1. Own MCP server name matches `[a-z0-9]+` (no underscores).
 * 2. Own server entry exists and actually launches `expectedBinaryPath` (either directly as `command`
 *    or as one of its `args` when run via `node`).
 * 3. No colliding `<serverName>_*` server name exists in `mcpServers` (prevents prefix spoofing).
 */
export function verifyAntigravityMcpConfig(
  config: AntigravityMcpProbeConfig,
): AntigravityMcpProbeResult {
  const serverName = config.serverName ?? 'sheepdog';
  if (!VALID_SERVER_NAME_RE.test(serverName)) {
    return {
      ok: false,
      detail: `Invalid MCP server name '${serverName}': must match /^[a-z0-9]+$/`,
    };
  }

  const configPath = resolve(config.mcpConfigPath);
  if (!existsSync(configPath)) {
    return {
      ok: false,
      detail: `Antigravity MCP config not found at '${configPath}'`,
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(configPath, 'utf8'));
  } catch (err: unknown) {
    return {
      ok: false,
      detail: `Failed to parse MCP config '${configPath}': ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  if (!isRecord(parsed) || !isRecord(parsed.mcpServers)) {
    return {
      ok: false,
      detail: `MCP config '${configPath}' is missing 'mcpServers' object`,
    };
  }

  const servers = parsed.mcpServers;
  const collidePrefix = `${serverName}_`;
  for (const key of Object.keys(servers)) {
    if (key.startsWith(collidePrefix)) {
      return {
        ok: false,
        detail: `Conflicting MCP server '${key}' shares reserved prefix '${collidePrefix}'`,
      };
    }
  }

  if (!Object.hasOwn(servers, serverName)) {
    return {
      ok: false,
      detail: `MCP server '${serverName}' is not registered in '${configPath}'`,
    };
  }

  const entry = servers[serverName];
  if (!isRecord(entry) || typeof entry.command !== 'string' || entry.command.trim().length === 0) {
    return {
      ok: false,
      detail: `MCP server '${serverName}' entry is missing a valid 'command'`,
    };
  }

  const expectedAbs = resolve(config.expectedBinaryPath);
  if (!existsSync(expectedAbs)) {
    return {
      ok: false,
      detail: `Expected MCP binary does not exist at '${expectedAbs}'`,
    };
  }
  const expectedReal = safeRealpath(expectedAbs);
  const candidates: string[] = [entry.command];
  if (Array.isArray(entry.args)) {
    for (const a of entry.args) {
      if (typeof a === 'string' && a.trim().length > 0) {
        candidates.push(a);
      }
    }
  }

  const matchesExpected = candidates.some((c) => safeRealpath(c) === expectedReal);
  if (!matchesExpected) {
    return {
      ok: false,
      detail: `MCP server '${serverName}' does not point to expected binary '${expectedReal}'`,
    };
  }

  return {
    ok: true,
    detail: `MCP server '${serverName}' verified against '${expectedReal}'`,
  };
}
