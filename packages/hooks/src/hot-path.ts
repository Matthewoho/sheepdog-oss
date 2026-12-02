/**
 * Ultra-fast hook hot path.
 * STRICT STATIC IMPORT INVARIANT: ZERO static imports of `zod`, `yaml`, or any `@sheepdog/*` package.
 * Only uses Node built-ins (`node:fs`, `node:net`, `node:path`) and lazy-loads `./offline.js`
 * strictly when the daemon Unix socket cannot be reached (ENOENT / ECONNREFUSED).
 */
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { createConnection } from 'node:net';
import { dirname, join, resolve } from 'node:path';

export const MAX_HOOK_STDIN_BYTES = 262_144;
export const DEFAULT_HOOK_RPC_TIMEOUT_MS = 1500;

export type HookEventKind = 'pre_tool_use' | 'stop';
export type HookHostDialect = 'antigravity' | 'codex';

export type NormalizedHookToolCall =
  | { readonly tool: 'shell'; readonly command: string }
  | { readonly tool: 'file_write'; readonly path: string }
  | { readonly tool: 'file_read'; readonly path: string }
  | { readonly tool: 'http'; readonly method: string; readonly url: string }
  | {
      readonly tool: 'custom';
      readonly name: string;
      readonly server?: string;
      readonly args: unknown;
    };

export interface HookCliConfig {
  readonly eventKind: HookEventKind;
  readonly hostDialect?: HookHostDialect;
  readonly dataDir?: string;
  readonly partyId?: string;
  readonly deliveryId?: string;
  readonly sessionId?: string;
  readonly tokenFile?: string;
  readonly mcpServerName?: string;
  readonly rpcTimeoutMs: number;
  readonly extraProtectedRoots: readonly string[];
}

export interface HookExecutionResult {
  readonly exitCode: 0;
  readonly stdoutJson: string;
  readonly connectedToDaemon: boolean;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function readStrProp(obj: Record<string, unknown>, key: string): string | undefined {
  if (!Object.hasOwn(obj, key)) return undefined;
  const v = obj[key];
  return typeof v === 'string' && v.trim().length > 0 ? v : undefined;
}

function readNumProp(obj: Record<string, unknown>, key: string): number | undefined {
  if (!Object.hasOwn(obj, key)) return undefined;
  const v = obj[key];
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

function readBoolProp(obj: Record<string, unknown>, key: string): boolean | undefined {
  if (!Object.hasOwn(obj, key)) return undefined;
  const v = obj[key];
  return typeof v === 'boolean' ? v : undefined;
}

function safeRealpath(p: string): string {
  if (typeof realpathSync.native === 'function') {
    return realpathSync.native(p);
  }
  return realpathSync(p);
}

export function resolveRealPathOrAncestor(rawPath: string, cwd?: string): string {
  const abs =
    rawPath.startsWith('/') || cwd === undefined || cwd.length === 0
      ? resolve(rawPath)
      : resolve(cwd, rawPath);
  if (existsSync(abs)) {
    try {
      return safeRealpath(abs);
    } catch {
      return abs;
    }
  }
  const trailing: string[] = [];
  let cur = abs;
  while (true) {
    const parent = dirname(cur);
    if (parent === cur) {
      return abs;
    }
    const base = cur.slice(parent.length + (parent.endsWith('/') ? 0 : 1));
    trailing.unshift(base);
    cur = parent;
    if (existsSync(cur)) {
      try {
        return resolve(safeRealpath(cur), ...trailing);
      } catch {
        return abs;
      }
    }
  }
}

export function formatPreToolUseAllow(dialect: HookHostDialect): string {
  if (dialect === 'antigravity') {
    return JSON.stringify({ decision: 'allow' });
  }
  return '{}';
}

export function formatPreToolUseDeny(dialect: HookHostDialect, reason: string): string {
  if (dialect === 'antigravity') {
    return JSON.stringify({ decision: 'deny', reason });
  }
  return JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: reason,
    },
  });
}

export function formatStopAllow(): string {
  return '{}';
}

export function formatStopBlock(dialect: HookHostDialect, reason: string): string {
  if (dialect === 'antigravity') {
    return JSON.stringify({ decision: 'continue', reason });
  }
  return JSON.stringify({ decision: 'block', reason });
}

function readEnvStr(
  env: Readonly<Record<string, string | undefined>>,
  key: string,
): string | undefined {
  if (!Object.hasOwn(env, key)) return undefined;
  const val = env[key];
  return typeof val === 'string' && val.trim().length > 0 ? val.trim() : undefined;
}

function detectDialect(
  explicit: HookHostDialect | undefined,
  envDialect: string | undefined,
  payload: Record<string, unknown>,
): HookHostDialect {
  if (explicit !== undefined) return explicit;
  if (envDialect === 'antigravity' || envDialect === 'codex') return envDialect;
  if (
    Object.hasOwn(payload, 'toolCall') ||
    Object.hasOwn(payload, 'conversationId') ||
    Object.hasOwn(payload, 'executionNum')
  ) {
    return 'antigravity';
  }
  return 'codex';
}

function extractApplyPatchPaths(rawArgs: unknown): readonly string[] {
  const texts: string[] = [];
  if (typeof rawArgs === 'string') {
    texts.push(rawArgs);
  } else if (isRecord(rawArgs)) {
    for (const key of ['patch', 'input', 'Patch', 'command', 'CommandLine', 'diff']) {
      const val = readStrProp(rawArgs, key);
      if (val !== undefined) {
        texts.push(val);
      }
    }
  }
  if (texts.length === 0) return [];
  const paths: string[] = [];
  for (const text of texts) {
    for (const line of text.split('\n')) {
      const m = /^\*\*\*\s+(?:(?:Update|Add|Delete)\s+File|Move\s+to):\s*(.+)$/i.exec(line.trim());
      if (m !== null && m[1] !== undefined && m[1].trim().length > 0) {
        paths.push(m[1].trim());
      }
    }
  }
  return paths;
}

function normalizeToolCallFromInput(
  toolName: string,
  rawArgs: unknown,
  hostServer?: string,
): { readonly toolCall: NormalizedHookToolCall; readonly filePaths: readonly string[] } {
  const argsObj = isRecord(rawArgs) ? rawArgs : {};
  const lower = toolName.toLowerCase();

  if (
    lower === 'run_command' ||
    lower === 'bash' ||
    lower === 'shell' ||
    lower === 'exec_command' ||
    lower === 'command_execution'
  ) {
    const command =
      readStrProp(argsObj, 'CommandLine') ??
      readStrProp(argsObj, 'command') ??
      readStrProp(argsObj, 'cmd') ??
      (typeof rawArgs === 'string' ? rawArgs : '');
    return {
      toolCall: { tool: 'shell', command },
      filePaths: [],
    };
  }

  if (
    lower === 'write_file' ||
    lower === 'edit_file' ||
    lower === 'write_to_file' ||
    lower === 'replace_file_content' ||
    lower === 'multi_replace_file_content' ||
    lower === 'write' ||
    lower === 'edit' ||
    lower === 'file_write' ||
    lower === 'apply_patch'
  ) {
    const path =
      readStrProp(argsObj, 'Path') ??
      readStrProp(argsObj, 'TargetFile') ??
      readStrProp(argsObj, 'path') ??
      readStrProp(argsObj, 'file_path') ??
      readStrProp(argsObj, 'filePath') ??
      '';
    if (lower === 'apply_patch') {
      const patchPaths = extractApplyPatchPaths(rawArgs);
      const combined = Array.from(
        new Set([...(path.length > 0 ? [path] : []), ...patchPaths]),
      );
      if (combined.length === 1 && combined[0] !== undefined && patchPaths.length <= 1) {
        return {
          toolCall: { tool: 'file_write', path: combined[0] },
          filePaths: combined,
        };
      }
      return {
        toolCall: { tool: 'custom', name: toolName, args: rawArgs },
        filePaths: combined,
      };
    }
    if (path.length > 0) {
      return {
        toolCall: { tool: 'file_write', path },
        filePaths: [path],
      };
    }
  }

  if (
    lower === 'read_file' ||
    lower === 'view_file' ||
    lower === 'read' ||
    lower === 'file_read'
  ) {
    const path =
      readStrProp(argsObj, 'Path') ??
      readStrProp(argsObj, 'AbsolutePath') ??
      readStrProp(argsObj, 'path') ??
      readStrProp(argsObj, 'file_path') ??
      readStrProp(argsObj, 'filePath') ??
      '';
    if (path.length > 0) {
      return {
        toolCall: { tool: 'file_read', path },
        filePaths: [path],
      };
    }
  }

  // SECURITY: `server` MUST come ONLY from host-provided top-level metadata (`hostServer`),
  // NEVER from model-controlled `rawArgs` (prevents spoofing own MCP tools via args.server!).
  return {
    toolCall: {
      tool: 'custom',
      name: toolName,
      ...(hostServer !== undefined ? { server: hostServer } : {}),
      args: rawArgs,
    },
    filePaths: [],
  };
}

/**
 * Checks whether the LAST user-role entry in an Antigravity/JSONL transcript contains `marker`.
 * Strictly inspects ONLY user-role entries (`USER_INPUT` / `role === 'user'`), never assistant replies (M8).
 */
export function lastUserTranscriptEntryContainsMarker(
  transcriptPath: string | undefined,
  marker: string | undefined,
): boolean | undefined {
  if (
    transcriptPath === undefined ||
    marker === undefined ||
    marker.length === 0 ||
    !existsSync(transcriptPath)
  ) {
    return undefined;
  }
  try {
    const raw = readFileSync(transcriptPath, 'utf8');
    const lines = raw.split('\n');
    let lastUserText: string | undefined;
    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed.length === 0) continue;
      let obj: unknown;
      try {
        obj = JSON.parse(trimmed);
      } catch {
        continue;
      }
      if (!isRecord(obj)) continue;
      const type = readStrProp(obj, 'type');
      const role = readStrProp(obj, 'role');
      const isUser =
        type === 'USER_INPUT' ||
        type === 'user_message' ||
        type === 'userMessage' ||
        role === 'user';
      if (!isUser) continue;
      const content = obj.content ?? obj.text ?? obj.message;
      if (typeof content === 'string') {
        lastUserText = content;
      } else if (content !== undefined) {
        lastUserText = JSON.stringify(content);
      }
    }
    if (lastUserText === undefined) {
      return false;
    }
    return lastUserText.includes(marker);
  } catch {
    return undefined;
  }
}

type DaemonRpcOutcome =
  | { readonly kind: 'ok'; readonly result: Record<string, unknown> }
  | { readonly kind: 'offline'; readonly code: string }
  | { readonly kind: 'timeout_or_error'; readonly message: string };

function isOfflineConnectError(err: unknown): string | null {
  if (err !== null && typeof err === 'object' && 'code' in err && typeof err.code === 'string') {
    if (
      err.code === 'ENOENT' ||
      err.code === 'ECONNREFUSED' ||
      err.code === 'ENOTSOCK'
    ) {
      return err.code;
    }
  }
  return null;
}

function callDaemonSingleRpc(
  dataDir: string,
  token: string,
  method: string,
  params: Record<string, unknown>,
  timeoutMs: number,
): Promise<DaemonRpcOutcome> {
  const sockPath = join(resolve(dataDir), 'sock');
  return new Promise((resolveCall) => {
    let settled = false;
    let connected = false;
    let helloDone = false;
    let buf = '';

    const finish = (outcome: DaemonRpcOutcome): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.removeAllListeners();
      socket.destroy();
      resolveCall(outcome);
    };

    const socket = createConnection(sockPath);
    const timer = setTimeout(() => {
      finish({
        kind: 'timeout_or_error',
        message: `Daemon RPC '${method}' timed out after ${String(timeoutMs)}ms`,
      });
    }, timeoutMs);

    socket.once('error', (err) => {
      if (!connected) {
        const offlineCode = isOfflineConnectError(err);
        if (offlineCode !== null) {
          finish({ kind: 'offline', code: offlineCode });
          return;
        }
      }
      finish({ kind: 'timeout_or_error', message: err.message });
    });

    socket.once('close', () => {
      if (!settled) {
        finish({ kind: 'timeout_or_error', message: 'Daemon socket closed before reply' });
      }
    });

    socket.once('connect', () => {
      connected = true;
      socket.setNoDelay(true);
      socket.write(`${JSON.stringify({ id: 'h-1', method: 'hello', params: { token } })}\n`);
    });

    socket.on('data', (chunk: Buffer) => {
      buf += chunk.toString('utf8');
      while (true) {
        const nl = buf.indexOf('\n');
        if (nl < 0) break;
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line.length === 0) continue;

        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch {
          finish({ kind: 'timeout_or_error', message: 'Malformed JSON from daemon' });
          return;
        }
        if (!isRecord(parsed) || typeof parsed.ok !== 'boolean') {
          finish({ kind: 'timeout_or_error', message: 'Invalid IPC frame from daemon' });
          return;
        }
        if (!helloDone) {
          if (!parsed.ok) {
            const errObj = isRecord(parsed.error) ? parsed.error : {};
            const errCode = readStrProp(errObj, 'code') ?? 'auth_error';
            if (errCode === 'shutting_down') {
              finish({ kind: 'offline', code: 'shutting_down' });
              return;
            }
            finish({
              kind: 'timeout_or_error',
              message: readStrProp(errObj, 'message') ?? 'Daemon hello failed',
            });
            return;
          }
          helloDone = true;
          socket.write(`${JSON.stringify({ id: 'r-1', method, params })}\n`);
          continue;
        }

        if (!parsed.ok) {
          const errObj = isRecord(parsed.error) ? parsed.error : {};
          finish({
            kind: 'timeout_or_error',
            message: readStrProp(errObj, 'message') ?? `Daemon rejected '${method}'`,
          });
          return;
        }
        if (!isRecord(parsed.result)) {
          finish({ kind: 'timeout_or_error', message: 'Missing result object from daemon' });
          return;
        }
        finish({ kind: 'ok', result: parsed.result });
        return;
      }
    });
  });
}

export async function runHookHotPath(
  rawStdin: string,
  config: HookCliConfig,
  env: Readonly<Record<string, string | undefined>>,
  clock: () => number = () => Date.now(),
): Promise<HookExecutionResult> {
  const envDataDir = readEnvStr(env, 'SD2_DATA_DIR');
  const envParty = readEnvStr(env, 'SD2_PARTY');
  const envDeliveryId = readEnvStr(env, 'SD2_DELIVERY_ID');
  const envSessionId = readEnvStr(env, 'SD2_SESSION_ID');
  const envTokenFile = readEnvStr(env, 'SD2_TOKEN_FILE');
  const envDialect = readEnvStr(env, 'SD2_HOST_DIALECT');
  const envMcpServer = readEnvStr(env, 'SD2_MCP_SERVER');

  const dataDir = config.dataDir ?? envDataDir;
  const partyId = config.partyId ?? envParty;
  const deliveryId = config.deliveryId ?? envDeliveryId;
  const tokenFile = config.tokenFile ?? envTokenFile;
  const mcpServerName = config.mcpServerName ?? envMcpServer ?? 'sheepdog';

  const fallbackDialect: HookHostDialect =
    config.hostDialect ?? (envDialect === 'antigravity' ? 'antigravity' : 'codex');

  // Step 0: Oversize or invalid JSON -> fail-closed DENY for PreToolUse, allow for Stop (exit 0!)
  if (Buffer.byteLength(rawStdin, 'utf8') > MAX_HOOK_STDIN_BYTES) {
    return {
      exitCode: 0,
      stdoutJson:
        config.eventKind === 'pre_tool_use'
          ? formatPreToolUseDeny(fallbackDialect, 'Hook stdin exceeded maximum size limit')
          : formatStopAllow(),
      connectedToDaemon: false,
    };
  }

  let parsedUnknown: unknown;
  try {
    parsedUnknown = JSON.parse(rawStdin);
  } catch {
    return {
      exitCode: 0,
      stdoutJson:
        config.eventKind === 'pre_tool_use'
          ? formatPreToolUseDeny(fallbackDialect, 'Invalid JSON on hook stdin')
          : formatStopAllow(),
      connectedToDaemon: false,
    };
  }
  if (!isRecord(parsedUnknown)) {
    return {
      exitCode: 0,
      stdoutJson:
        config.eventKind === 'pre_tool_use'
          ? formatPreToolUseDeny(fallbackDialect, 'Hook stdin must be a JSON object')
          : formatStopAllow(),
      connectedToDaemon: false,
    };
  }

  const payload = parsedUnknown;
  const dialect = detectDialect(config.hostDialect, envDialect, payload);

  // Step 1: Unmanaged session -> zero I/O, zero daemon connection, allow immediately (E10)!
  if (dataDir === undefined && partyId === undefined && deliveryId === undefined) {
    return {
      exitCode: 0,
      stdoutJson:
        config.eventKind === 'pre_tool_use' ? formatPreToolUseAllow(dialect) : formatStopAllow(),
      connectedToDaemon: false,
    };
  }

  // Host-global hook mode (e.g. Antigravity Desktop global hooks.json passing --data-dir + --token-file
  // without --party): routes to sd2d via session_id so sd2d enforces self_protection universally,
  // enforces full policy on bound Sheepdog sessions, and allows unbound personal windows!
  const isHostGlobalMode =
    dataDir !== undefined &&
    partyId === undefined &&
    deliveryId === undefined &&
    tokenFile !== undefined;

  if (!isHostGlobalMode && (dataDir === undefined || partyId === undefined)) {
    return {
      exitCode: 0,
      stdoutJson:
        config.eventKind === 'pre_tool_use'
          ? formatPreToolUseDeny(
              dialect,
              'Managed session missing SD2_DATA_DIR or SD2_PARTY configuration',
            )
          : formatStopAllow(),
      connectedToDaemon: false,
    };
  }

  // Read party token from file (never passed as raw token env var!)
  let token = '';
  if (tokenFile !== undefined && existsSync(tokenFile)) {
    try {
      token = readFileSync(tokenFile, 'utf8').trim();
    } catch {
      token = '';
    }
  }

  if (config.eventKind === 'stop') {
    if (token.length === 0) {
      return { exitCode: 0, stdoutJson: formatStopAllow(), connectedToDaemon: false };
    }
    const sessionId =
      readStrProp(payload, 'conversationId') ??
      readStrProp(payload, 'session_id') ??
      config.sessionId ??
      envSessionId;
    const turnId = readStrProp(payload, 'turn_id') ?? readStrProp(payload, 'turnId');
    const transcriptPath =
      readStrProp(payload, 'transcriptPath') ?? readStrProp(payload, 'transcript_path');
    const executionNum = readNumProp(payload, 'executionNum');
    const stopHookActive = readBoolProp(payload, 'stop_hook_active');
    const termReason = readStrProp(payload, 'terminationReason');
    const hasError = payload.error !== undefined && payload.error !== null && payload.error !== '';
    const normalCompletion =
      !hasError &&
      termReason !== 'cancelled' &&
      termReason !== 'interrupted' &&
      termReason !== 'error';

    // NOTE: Deliberately NEVER reads `continuationActive` (always false under `agy -p`, M10)!
    const marker = deliveryId !== undefined ? `[sd2:delivery=${deliveryId}]` : undefined;
    const lastUserHasMarker =
      dialect === 'antigravity'
        ? lastUserTranscriptEntryContainsMarker(transcriptPath, marker)
        : undefined;

    const rpcOutcome = await callDaemonSingleRpc(
      dataDir,
      token,
      'gate.stop',
      {
        ...(sessionId !== undefined ? { sessionId } : {}),
        ...(deliveryId !== undefined ? { deliveryId } : {}),
        ...(turnId !== undefined ? { turnId } : {}),
        hostDialect: dialect,
        normalCompletion,
        ...(executionNum !== undefined ? { executionNum } : {}),
        ...(stopHookActive !== undefined ? { stopHookActive } : {}),
        ...(lastUserHasMarker !== undefined
          ? { lastUserMessageContainsMarker: lastUserHasMarker }
          : {}),
      },
      config.rpcTimeoutMs,
    );

    if (rpcOutcome.kind !== 'ok') {
      // Stop hook is a quality gate, never blocks when daemon is unreachable/stalled
      return {
        exitCode: 0,
        stdoutJson: formatStopAllow(),
        connectedToDaemon: rpcOutcome.kind === 'timeout_or_error',
      };
    }

    const action = readStrProp(rpcOutcome.result, 'action');
    const reason = readStrProp(rpcOutcome.result, 'reason') ?? 'Missing required receipt';
    return {
      exitCode: 0,
      stdoutJson: action === 'block' ? formatStopBlock(dialect, reason) : formatStopAllow(),
      connectedToDaemon: true,
    };
  }

  // --- PreToolUse ---
  const sessionId =
    readStrProp(payload, 'conversationId') ??
    readStrProp(payload, 'session_id') ??
    config.sessionId ??
    envSessionId;
  const turnId = readStrProp(payload, 'turn_id') ?? readStrProp(payload, 'turnId');
  const cwd = readStrProp(payload, 'cwd');

  let rawToolName: string | undefined;
  let rawToolArgs: unknown;
  let callId: string | undefined;
  let hostServer: string | undefined;

  if (isRecord(payload.toolCall)) {
    rawToolName = readStrProp(payload.toolCall, 'name');
    rawToolArgs = payload.toolCall.args;
    callId = readStrProp(payload.toolCall, 'id');
    hostServer = readStrProp(payload.toolCall, 'server') ?? readStrProp(payload, 'server');
  } else {
    rawToolName = readStrProp(payload, 'tool_name');
    rawToolArgs = payload.tool_input;
    callId = readStrProp(payload, 'tool_use_id') ?? readStrProp(payload, 'call_id');
    hostServer = readStrProp(payload, 'mcp_server') ?? readStrProp(payload, 'server');
  }

  if (rawToolName === undefined) {
    return {
      exitCode: 0,
      stdoutJson: formatPreToolUseDeny(dialect, 'Missing tool name in PreToolUse payload'),
      connectedToDaemon: false,
    };
  }

  const { toolCall, filePaths } = normalizeToolCallFromInput(rawToolName, rawToolArgs, hostServer);
  const realPaths = filePaths.map((p) => resolveRealPathOrAncestor(p, cwd));

  if (token.length === 0) {
    if (isHostGlobalMode) {
      // Claude P1-2: Even when host token is missing/rotating, NEVER skip unconditional offline self_protection!
      const offlineMod = await import('./offline.js');
      const offlineRes = offlineMod.evaluatePreToolUseOffline({
        dataDir,
        token: '',
        ...(sessionId !== undefined ? { sessionId } : {}),
        ...(deliveryId !== undefined ? { deliveryId } : {}),
        hostDialect: dialect,
        toolCall,
        ...(cwd !== undefined ? { cwd } : {}),
        realPaths,
        mcpServerName,
        extraProtectedRoots: config.extraProtectedRoots,
        now: clock(),
      });
      return {
        exitCode: 0,
        stdoutJson:
          offlineRes.allow
            ? formatPreToolUseAllow(dialect)
            : formatPreToolUseDeny(dialect, offlineRes.reason),
        connectedToDaemon: false,
      };
    }
    return {
      exitCode: 0,
      stdoutJson: formatPreToolUseDeny(
        dialect,
        'Missing party token file (SD2_TOKEN_FILE) for managed PreToolUse hook',
      ),
      connectedToDaemon: false,
    };
  }

  const rpcOutcome = await callDaemonSingleRpc(
    dataDir,
    token,
    'gate.toolCall',
    {
      ...(sessionId !== undefined ? { sessionId } : {}),
      ...(deliveryId !== undefined ? { deliveryId } : {}),
      ...(turnId !== undefined ? { turnId } : {}),
      ...(callId !== undefined ? { callId } : {}),
      channel: 'hook',
      hostDialect: dialect,
      toolCall,
      ...(cwd !== undefined ? { cwd } : {}),
      ...(realPaths.length > 0 ? { realPaths } : {}),
      ...(config.extraProtectedRoots.length > 0
        ? { extraProtectedRoots: config.extraProtectedRoots.map((r) => resolve(r)) }
        : {}),
      mcpServerName,
    },
    config.rpcTimeoutMs,
  );

  if (rpcOutcome.kind === 'ok') {
    const decision = readStrProp(rpcOutcome.result, 'decision') ?? 'deny';
    const reason = readStrProp(rpcOutcome.result, 'reason') ?? 'Denied by sheepdog gate';
    const askRef = readStrProp(rpcOutcome.result, 'askRef');
    if (decision === 'allow' || decision === 'allow_report') {
      return {
        exitCode: 0,
        stdoutJson: formatPreToolUseAllow(dialect),
        connectedToDaemon: true,
      };
    }
    const fullReason =
      decision === 'ask' && askRef !== undefined ? `${reason} [askRef=${askRef}]` : reason;
    return {
      exitCode: 0,
      stdoutJson: formatPreToolUseDeny(dialect, fullReason),
      connectedToDaemon: true,
    };
  }

  // CRITICAL (E6 / M4): Connected-then-timeout MUST DENY and NEVER fall back to offline snapshot!
  if (rpcOutcome.kind === 'timeout_or_error') {
    return {
      exitCode: 0,
      stdoutJson: formatPreToolUseDeny(
        dialect,
        `Daemon connected but failed/timed out (${rpcOutcome.message}); retry after daemon responds`,
      ),
      connectedToDaemon: true,
    };
  }

  // Truly OFFLINE (ENOENT / ECONNREFUSED / shutting_down) -> lazy-load full offline evaluator!
  // Both per-party and host-global desktop hooks run full classifyToolCall self_protection (including shell!)
  // plus policy-snapshot.json gating for any bound session found in snapshot.state.
  const offlineMod = await import('./offline.js');
  const offlineRes = offlineMod.evaluatePreToolUseOffline({
    dataDir,
    ...(partyId !== undefined ? { partyId } : {}),
    token,
    ...(sessionId !== undefined ? { sessionId } : {}),
    ...(deliveryId !== undefined ? { deliveryId } : {}),
    hostDialect: dialect,
    toolCall,
    ...(cwd !== undefined ? { cwd } : {}),
    realPaths,
    mcpServerName,
    extraProtectedRoots: config.extraProtectedRoots,
    now: clock(),
  });

  return {
    exitCode: 0,
    stdoutJson:
      offlineRes.allow
        ? formatPreToolUseAllow(dialect)
        : formatPreToolUseDeny(dialect, offlineRes.reason),
    connectedToDaemon: false,
  };
}
