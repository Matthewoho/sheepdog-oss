export interface ManagedEnvContext {
  readonly isManaged: boolean;
  readonly dataDir?: string;
  readonly partyId?: string;
  readonly deliveryId?: string;
  readonly sessionId?: string;
  readonly tokenFile?: string;
  readonly hostDialect?: 'antigravity' | 'codex';
  readonly mcpServerName?: string;
}

function readNonEmpty(
  env: Readonly<Record<string, string | undefined>>,
  key: string,
): string | undefined {
  if (!Object.hasOwn(env, key)) {
    return undefined;
  }
  const val = env[key];
  if (typeof val !== 'string') {
    return undefined;
  }
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Pure parser for Sheepdog managed-session environment variables.
 * Accepts an explicit env dictionary so callers never mutate or read ambient `process.env` in library code.
 */
export function parseManagedEnv(
  env: Readonly<Record<string, string | undefined>>,
): ManagedEnvContext {
  const dataDir = readNonEmpty(env, 'SD2_DATA_DIR');
  const partyId = readNonEmpty(env, 'SD2_PARTY');
  const deliveryId = readNonEmpty(env, 'SD2_DELIVERY_ID');
  const sessionId = readNonEmpty(env, 'SD2_SESSION_ID');
  const tokenFile = readNonEmpty(env, 'SD2_TOKEN_FILE');
  const rawDialect = readNonEmpty(env, 'SD2_HOST_DIALECT');
  const hostDialect =
    rawDialect === 'antigravity' || rawDialect === 'codex' ? rawDialect : undefined;
  const mcpServerName = readNonEmpty(env, 'SD2_MCP_SERVER');

  const isManaged = dataDir !== undefined || partyId !== undefined || deliveryId !== undefined;

  return {
    isManaged,
    ...(dataDir !== undefined ? { dataDir } : {}),
    ...(partyId !== undefined ? { partyId } : {}),
    ...(deliveryId !== undefined ? { deliveryId } : {}),
    ...(sessionId !== undefined ? { sessionId } : {}),
    ...(tokenFile !== undefined ? { tokenFile } : {}),
    ...(hostDialect !== undefined ? { hostDialect } : {}),
    ...(mcpServerName !== undefined ? { mcpServerName } : {}),
  };
}
