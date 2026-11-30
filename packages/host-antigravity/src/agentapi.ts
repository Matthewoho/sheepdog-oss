import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createConnection } from 'node:net';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import {
  HostPluginError,
  type DispatchRequest,
  type HostCapabilities,
  type HostHealth,
  type HostPlugin,
  type Run,
  type RunAcceptedInfo,
  type RunFinishedInfo,
  type VerifyResult,
} from '@sheepdog/delivery';
import {
  verifyAntigravityMcpConfig,
  type AntigravityMcpProbeConfig,
} from './mcp-probe.js';
import {
  getAntigravityTranscriptCandidates,
  isAntigravityDeliveryEnvelope,
  verifyAntigravityTranscript,
} from './transcript.js';

export type AgentApiVerb = 'send-message' | 'new-conversation';

export interface AgentApiEnv {
  readonly ANTIGRAVITY_AGENTAPI_EXE: string;
  readonly ANTIGRAVITY_LS_ADDRESS: string;
  readonly ANTIGRAVITY_CSRF_TOKEN: string;
  readonly ANTIGRAVITY_APP_DATA_DIR: string;
  readonly ANTIGRAVITY_PROJECT_ID?: string;
  readonly ANTIGRAVITY_SOURCE_METADATA?: string;
}

export interface AntigravityDesktopHostOptions {
  readonly envCachePath: string;
  readonly discoverEnv?: () => Promise<AgentApiEnv>;
  readonly appDataDir?: string;
  readonly basePath?: string;
  readonly homeDir?: string;
  readonly timeoutMs?: number;
  readonly tcpProbeTimeoutMs?: number;
  readonly mcpProbe?: AntigravityMcpProbeConfig;
  readonly waitForTranscriptCompletion?: boolean;
  readonly transcriptPollIntervalMs?: number;
  readonly extraArgs?: readonly string[];
  readonly clock?: () => number;
}

export const DEFAULT_AGENTAPI_TIMEOUT_MS = 60_000;

export const ANTIGRAVITY_DESKTOP_CAPABILITIES: HostCapabilities = {
  steer: false,
  interrupt: 'none',
  ownsProcess: false,
  perSessionMcp: false,
  nativeApproval: false,
  sessionRefBeforeSend: false,
  hookFailureMode: 'closed',
  transcriptVerify: true,
};

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function readStrProp(obj: Record<string, unknown>, key: string): string | undefined {
  if (!Object.hasOwn(obj, key)) return undefined;
  const val = obj[key];
  return typeof val === 'string' && val.trim().length > 0 ? val.trim() : undefined;
}

/**
 * Constructs a child process environment FROM SCRATCH using a strict per-verb allowlist.
 *
 * CRITICAL (M15): NEVER inherits or spreads `process.env`, preventing cross-project environment
 * variable pollution (e.g. stray `ANTIGRAVITY_PROJECT_ID`, cloud credentials, or workspace vars)
 * from leaking into Antigravity `agentapi` invocations.
 */
export function buildAgentApiEnv(
  verb: AgentApiVerb,
  envData: AgentApiEnv,
  basePath: string,
  homeDir: string,
): Record<string, string> {
  const out: Record<string, string> = {
    PATH: basePath,
    HOME: homeDir,
    ANTIGRAVITY_AGENTAPI_EXE: envData.ANTIGRAVITY_AGENTAPI_EXE,
    ANTIGRAVITY_LS_ADDRESS: envData.ANTIGRAVITY_LS_ADDRESS,
    ANTIGRAVITY_CSRF_TOKEN: envData.ANTIGRAVITY_CSRF_TOKEN,
    ANTIGRAVITY_APP_DATA_DIR: envData.ANTIGRAVITY_APP_DATA_DIR,
  };
  if (verb === 'new-conversation') {
    if (
      envData.ANTIGRAVITY_PROJECT_ID !== undefined &&
      envData.ANTIGRAVITY_PROJECT_ID.trim().length > 0
    ) {
      out.ANTIGRAVITY_PROJECT_ID = envData.ANTIGRAVITY_PROJECT_ID;
    }
    if (
      envData.ANTIGRAVITY_SOURCE_METADATA !== undefined &&
      envData.ANTIGRAVITY_SOURCE_METADATA.trim().length > 0
    ) {
      out.ANTIGRAVITY_SOURCE_METADATA = envData.ANTIGRAVITY_SOURCE_METADATA;
    }
  }
  return out;
}

function parseAgentApiEnv(raw: unknown): AgentApiEnv | null {
  if (!isRecord(raw)) return null;
  const exe = readStrProp(raw, 'ANTIGRAVITY_AGENTAPI_EXE');
  const addr = readStrProp(raw, 'ANTIGRAVITY_LS_ADDRESS');
  const csrf = readStrProp(raw, 'ANTIGRAVITY_CSRF_TOKEN');
  const appDir = readStrProp(raw, 'ANTIGRAVITY_APP_DATA_DIR');
  if (exe === undefined || addr === undefined || csrf === undefined || appDir === undefined) {
    return null;
  }
  const projectId = readStrProp(raw, 'ANTIGRAVITY_PROJECT_ID');
  const sourceMeta = readStrProp(raw, 'ANTIGRAVITY_SOURCE_METADATA');
  return {
    ANTIGRAVITY_AGENTAPI_EXE: exe,
    ANTIGRAVITY_LS_ADDRESS: addr,
    ANTIGRAVITY_CSRF_TOKEN: csrf,
    ANTIGRAVITY_APP_DATA_DIR: appDir,
    ...(projectId !== undefined ? { ANTIGRAVITY_PROJECT_ID: projectId } : {}),
    ...(sourceMeta !== undefined ? { ANTIGRAVITY_SOURCE_METADATA: sourceMeta } : {}),
  };
}

export function readAgentApiEnvCache(cachePath: string): AgentApiEnv | null {
  const abs = resolve(cachePath);
  if (!existsSync(abs)) return null;
  try {
    const lst = lstatSync(abs);
    if (lst.isSymbolicLink() || !lst.isFile()) return null;
    if (typeof process.getuid === 'function' && lst.uid !== process.getuid()) return null;
    if ((lst.mode & 0o077) !== 0) return null;
    const parsed: unknown = JSON.parse(readFileSync(abs, 'utf8'));
    return parseAgentApiEnv(parsed);
  } catch {
    return null;
  }
}

export function writeAgentApiEnvCache(cachePath: string, envData: AgentApiEnv): void {
  const abs = resolve(cachePath);
  const dir = dirname(abs);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = join(dir, `.antigravity_env.tmp.${String(process.pid)}.${randomUUID()}`);
  writeFileSync(tmp, `${JSON.stringify(envData, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, abs);
  chmodSync(abs, 0o600);
}

function parseHostPort(address: string): { readonly host: string; readonly port: number } | null {
  const cleaned = address.trim().replace(/^https?:\/\//i, '');
  if (cleaned.startsWith('[')) {
    const end = cleaned.indexOf(']:');
    if (end < 0) return null;
    const host = cleaned.slice(1, end);
    const port = Number.parseInt(cleaned.slice(end + 2), 10);
    if (!Number.isSafeInteger(port) || port <= 0 || port > 65535) return null;
    return { host, port };
  }
  const colon = cleaned.lastIndexOf(':');
  if (colon <= 0) return null;
  const host = cleaned.slice(0, colon);
  const port = Number.parseInt(cleaned.slice(colon + 1), 10);
  if (!Number.isSafeInteger(port) || port <= 0 || port > 65535) return null;
  return { host, port };
}

export function probeTcpAddress(address: string, timeoutMs = 1500): Promise<boolean> {
  const parsed = parseHostPort(address);
  if (parsed === null) {
    return Promise.resolve(false);
  }
  return new Promise((resolveProbe) => {
    let settled = false;
    const finish = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.removeAllListeners();
      socket.destroy();
      resolveProbe(ok);
    };
    const socket = createConnection({ host: parsed.host, port: parsed.port });
    const timer = setTimeout(() => finish(false), Math.max(50, timeoutMs));
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
}

function sanitizeErrorText(text: string, csrfToken: string): string {
  if (csrfToken.length === 0) return text;
  return text.split(csrfToken).join('[REDACTED_CSRF]');
}

function isRetryableAuthOrTransportError(text: string): boolean {
  return /PermissionDenied|CSRF|UNAVAILABLE|Unauthenticated/i.test(text);
}

interface ExecAgentApiResult {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly aborted: boolean;
}

function execAgentApi(
  exe: string,
  args: readonly string[],
  env: Record<string, string>,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<ExecAgentApiResult> {
  return new Promise((resolveExec) => {
    if (signal.aborted) {
      resolveExec({ exitCode: null, stdout: '', stderr: '', timedOut: false, aborted: true });
      return;
    }

    let settled = false;
    let timedOut = false;
    let aborted = false;
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];

    const child = spawn(exe, [...args], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const cleanup = (): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
    };

    const onAbort = (): void => {
      aborted = true;
      child.kill('SIGTERM');
      setTimeout(() => {
        if (!settled) child.kill('SIGKILL');
      }, 300);
    };

    signal.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
      setTimeout(() => {
        if (!settled) child.kill('SIGKILL');
      }, 300);
    }, Math.max(50, timeoutMs));

    child.stdout.on('data', (chunk: Buffer) => outChunks.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => errChunks.push(chunk));

    child.once('error', (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolveExec({
        exitCode: -1,
        stdout: Buffer.concat(outChunks).toString('utf8'),
        stderr: err.message,
        timedOut,
        aborted,
      });
    });

    child.once('close', (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolveExec({
        exitCode: code,
        stdout: Buffer.concat(outChunks).toString('utf8'),
        stderr: Buffer.concat(errChunks).toString('utf8'),
        timedOut,
        aborted,
      });
    });
  });
}

function extractAgentApiResult(
  parsed: Record<string, unknown>,
  fallbackSessionRef?: string,
): { readonly sessionRef?: string; readonly turnCompleted?: boolean } {
  const turnCompleted =
    parsed.turn_completed === true ||
    parsed.completed === true ||
    parsed.status === 'SUCCESS';
  if (fallbackSessionRef !== undefined) {
    // P2-1: For `send-message` (fallbackSessionRef already known), NEVER let a JSON message `id`
    // overwrite the caller's known conversation id!
    return { sessionRef: fallbackSessionRef, turnCompleted };
  }
  // Real Antigravity `language_server agentapi new-conversation` returns nested:
  // `{ "response": { "newConversation": { "conversationId": "<uuid>" } } }`
  let nestedCid: string | undefined;
  const respVal: unknown = Reflect.get(parsed, 'response');
  if (isRecord(respVal)) {
    const ncVal: unknown = Reflect.get(respVal, 'newConversation');
    if (isRecord(ncVal)) {
      nestedCid = readStrProp(ncVal, 'conversationId') ?? readStrProp(ncVal, 'conversation_id');
    }
  }
  const sessionRef =
    nestedCid ??
    readStrProp(parsed, 'conversation_id') ??
    readStrProp(parsed, 'conversationId') ??
    readStrProp(parsed, 'id');
  return {
    ...(sessionRef !== undefined ? { sessionRef } : {}),
    turnCompleted,
  };
}

function parseAgentApiStdout(
  stdout: string,
  fallbackSessionRef?: string,
): { readonly sessionRef?: string; readonly turnCompleted?: boolean } {
  const trimmed = stdout.trim();
  if (trimmed.length === 0) {
    return fallbackSessionRef !== undefined ? { sessionRef: fallbackSessionRef } : {};
  }
  // First try parsing a complete (possibly pretty-printed multi-line) JSON object starting at `{`,
  // matching real Antigravity `language_server agentapi` output!
  const firstBrace = trimmed.indexOf('{');
  if (firstBrace >= 0) {
    try {
      const parsed: unknown = JSON.parse(trimmed.slice(firstBrace));
      if (isRecord(parsed)) {
        return extractAgentApiResult(parsed, fallbackSessionRef);
      }
    } catch {
      // Fall through to NDJSON line scanning
    }
  }
  const lines = trimmed.split('\n').filter((l) => l.trim().length > 0);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]?.trim();
    if (line === undefined || line.length === 0) continue;
    try {
      const parsed: unknown = JSON.parse(line);
      if (isRecord(parsed)) {
        return extractAgentApiResult(parsed, fallbackSessionRef);
      }
    } catch {
      // Fallback to raw trimmed conversation id
    }
  }
  // P2-2: For `send-message`, NEVER let plain non-JSON stdout (e.g. "Message sent") overwrite
  // the known `fallbackSessionRef`. Only fall back to raw last line for `new-conversation`.
  if (fallbackSessionRef !== undefined) {
    return { sessionRef: fallbackSessionRef };
  }
  const lastLine = lines[lines.length - 1]?.trim();
  return {
    ...(lastLine !== undefined && lastLine.length > 0 ? { sessionRef: lastLine } : {}),
  };
}

function getTranscriptStatKey(appDataDir: string, conversationId: string): string | null {
  const candidates = getAntigravityTranscriptCandidates(appDataDir, conversationId);
  const target = candidates.find((p) => existsSync(p));
  if (target === undefined) return null;
  try {
    const st = statSync(target);
    return `${target}:${String(st.size)}:${String(st.mtimeMs)}`;
  } catch {
    return null;
  }
}

function hasPlannerDoneAfterMarker(
  appDataDir: string,
  conversationId: string,
  marker: string,
): boolean {
  const candidates = getAntigravityTranscriptCandidates(appDataDir, conversationId);
  const target = candidates.find((p) => existsSync(p));
  if (target === undefined) return false;
  try {
    const lines = readFileSync(target, 'utf8').split('\n');
    let sawDeliveryMarker = false;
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
      if (isAntigravityDeliveryEnvelope(obj, marker)) {
        sawDeliveryMarker = true;
        continue;
      }
      const entryType = readStrProp(obj, 'type');
      if (sawDeliveryMarker && entryType === 'PLANNER_RESPONSE') {
        const status = readStrProp(obj, 'status');
        const toolCalls: unknown = Reflect.get(obj, 'tool_calls');
        const hasPendingToolCalls = Array.isArray(toolCalls) && toolCalls.length > 0;
        // Intermediate tool-calling steps also emit `PLANNER_RESPONSE` with `status: "DONE"`
        // plus non-empty `tool_calls`. Only a terminal `PLANNER_RESPONSE` with NO `tool_calls`
        // (or `status === 'ERROR'`) indicates the turn has actually ended.
        if (status === 'ERROR' || (status === 'DONE' && !hasPendingToolCalls)) {
          return true;
        }
      }
    }
  } catch {
    return false;
  }
  return false;
}

export class AntigravityDesktopHost implements HostPlugin {
  readonly kind = 'antigravity-desktop' as const;
  readonly dialect = 'antigravity' as const;
  readonly capabilities: HostCapabilities = ANTIGRAVITY_DESKTOP_CAPABILITIES;

  private readonly envCachePath: string;
  private readonly discoverEnv?: () => Promise<AgentApiEnv>;
  private readonly explicitAppDataDir?: string;
  private readonly basePath: string;
  private readonly homeDir: string;
  readonly resolvedTimeoutMs: number;
  private readonly tcpProbeTimeoutMs: number;
  private readonly mcpProbe?: AntigravityMcpProbeConfig;
  private readonly waitForTranscriptCompletion: boolean;
  private readonly transcriptPollIntervalMs: number;
  private readonly extraArgs: readonly string[];
  private readonly clock: () => number;
  private lastKnownAppDataDir?: string;

  constructor(options: AntigravityDesktopHostOptions) {
    this.envCachePath = resolve(options.envCachePath);
    if (options.discoverEnv !== undefined) {
      this.discoverEnv = options.discoverEnv;
    }
    if (options.appDataDir !== undefined) {
      this.explicitAppDataDir = resolve(options.appDataDir);
      this.lastKnownAppDataDir = this.explicitAppDataDir;
    }
    this.basePath = options.basePath ?? '/usr/local/bin:/usr/bin:/bin';
    this.homeDir = options.homeDir ?? homedir();
    this.resolvedTimeoutMs = options.timeoutMs ?? DEFAULT_AGENTAPI_TIMEOUT_MS;
    this.tcpProbeTimeoutMs = options.tcpProbeTimeoutMs ?? 1500;
    if (options.mcpProbe !== undefined) {
      this.mcpProbe = options.mcpProbe;
    }
    this.waitForTranscriptCompletion = options.waitForTranscriptCompletion ?? true;
    this.transcriptPollIntervalMs = options.transcriptPollIntervalMs ?? 1000;
    this.extraArgs = options.extraArgs ?? [];
    this.clock = options.clock ?? (() => Date.now());
  }

  private invalidateEnvCache(): void {
    rmSync(this.envCachePath, { force: true });
  }

  async resolveLiveEnv(forceRefresh = false): Promise<AgentApiEnv> {
    if (!forceRefresh) {
      const cached = readAgentApiEnvCache(this.envCachePath);
      if (cached !== null) {
        const reachable = await probeTcpAddress(
          cached.ANTIGRAVITY_LS_ADDRESS,
          this.tcpProbeTimeoutMs,
        );
        if (reachable) {
          this.lastKnownAppDataDir = resolve(cached.ANTIGRAVITY_APP_DATA_DIR);
          return cached;
        }
        this.invalidateEnvCache();
      }
    } else {
      this.invalidateEnvCache();
    }

    if (this.discoverEnv === undefined) {
      throw new HostPluginError(
        'unavailable',
        'Antigravity desktop env cache missing or unreachable and no discoverEnv callback configured',
      );
    }

    const discovered = await this.discoverEnv();
    const reachable = await probeTcpAddress(
      discovered.ANTIGRAVITY_LS_ADDRESS,
      this.tcpProbeTimeoutMs,
    );
    if (!reachable) {
      throw new HostPluginError(
        'unavailable',
        `Antigravity language server TCP probe failed at '${discovered.ANTIGRAVITY_LS_ADDRESS}'`,
      );
    }

    writeAgentApiEnvCache(this.envCachePath, discovered);
    this.lastKnownAppDataDir = resolve(discovered.ANTIGRAVITY_APP_DATA_DIR);
    return discovered;
  }

  async probe(): Promise<HostHealth> {
    const checkedAt = this.clock();
    let liveEnv: AgentApiEnv;
    try {
      liveEnv = await this.resolveLiveEnv(false);
    } catch (err: unknown) {
      return {
        ok: false,
        errorCode: err instanceof HostPluginError ? err.code : 'unavailable',
        detail: err instanceof Error ? err.message : String(err),
        checkedAt,
      };
    }

    try {
      accessSync(liveEnv.ANTIGRAVITY_AGENTAPI_EXE, constants.X_OK);
    } catch {
      return {
        ok: false,
        errorCode: 'unavailable',
        detail: `agentapi binary is not executable: '${liveEnv.ANTIGRAVITY_AGENTAPI_EXE}'`,
        checkedAt,
      };
    }

    if (this.mcpProbe !== undefined) {
      const mcpResult = verifyAntigravityMcpConfig(this.mcpProbe);
      if (!mcpResult.ok) {
        return {
          ok: false,
          errorCode: 'unavailable',
          detail: mcpResult.detail,
          checkedAt,
        };
      }
    }

    return {
      ok: true,
      detail: `Antigravity desktop healthy (${liveEnv.ANTIGRAVITY_LS_ADDRESS})`,
      checkedAt,
    };
  }

  async dispatch(req: DispatchRequest, signal: AbortSignal): Promise<Run> {
    const verb: AgentApiVerb =
      req.hostSessionRef !== undefined ? 'send-message' : 'new-conversation';

    const buildArgs = (): string[] => {
      // Real Antigravity binary (`/Applications/Antigravity.app/.../language_server`) expects:
      //   language_server agentapi send-message <recipient_id> <content>
      //   language_server agentapi new-conversation [--model=...] [--title=...] -- <prompt>
      if (verb === 'send-message' && req.hostSessionRef !== undefined) {
        return [
          'agentapi',
          'send-message',
          ...this.extraArgs,
          req.hostSessionRef,
          req.prompt,
        ];
      }
      const args = ['agentapi', 'new-conversation'];
      if (req.model !== undefined && req.model.trim().length > 0) {
        args.push(`--model=${req.model}`);
      }
      if (req.title !== undefined && req.title.trim().length > 0) {
        args.push(`--title=${req.title}`);
      }
      args.push(...this.extraArgs, '--', req.prompt);
      return args;
    };

    let liveEnv = await this.resolveLiveEnv(false);
    const args = buildArgs();

    const invoke = async (envObj: AgentApiEnv): Promise<ExecAgentApiResult> => {
      const childEnv = buildAgentApiEnv(verb, envObj, this.basePath, this.homeDir);
      return execAgentApi(
        envObj.ANTIGRAVITY_AGENTAPI_EXE,
        args,
        childEnv,
        this.resolvedTimeoutMs,
        signal,
      );
    };

    let result = await invoke(liveEnv);

    // On PermissionDenied / CSRF / UNAVAILABLE: invalidate cache, rediscover ONCE, retry ONCE
    if (
      !result.aborted &&
      !result.timedOut &&
      result.exitCode !== 0 &&
      isRetryableAuthOrTransportError(`${result.stderr}\n${result.stdout}`)
    ) {
      this.invalidateEnvCache();
      liveEnv = await this.resolveLiveEnv(true);
      result = await invoke(liveEnv);
    }

    if (result.aborted) {
      throw new HostPluginError('aborted', 'agentapi dispatch aborted by runner', req.hostSessionRef);
    }
    if (result.timedOut) {
      throw new HostPluginError(
        'timeout_ambiguous',
        `agentapi '${verb}' timed out after ${String(this.resolvedTimeoutMs)}ms`,
        req.hostSessionRef,
      );
    }

    const combinedErr = sanitizeErrorText(
      `${result.stderr}\n${result.stdout}`.trim(),
      liveEnv.ANTIGRAVITY_CSRF_TOKEN,
    );

    if (result.exitCode !== 0) {
      if (isRetryableAuthOrTransportError(combinedErr)) {
        throw new HostPluginError('unavailable', `agentapi unavailable: ${combinedErr}`, req.hostSessionRef);
      }
      if (/not\s*found|invalid\s+conversation/i.test(combinedErr)) {
        throw new HostPluginError(
          'session_not_found',
          `agentapi session not found: ${combinedErr}`,
          req.hostSessionRef,
        );
      }
      if (/refused|denied/i.test(combinedErr)) {
        throw new HostPluginError('host_refused', `agentapi refused: ${combinedErr}`, req.hostSessionRef);
      }
      throw new HostPluginError(
        'protocol_error',
        `agentapi exited with code ${String(result.exitCode)}: ${combinedErr}`,
        req.hostSessionRef,
      );
    }

    const parsed = parseAgentApiStdout(result.stdout, req.hostSessionRef);
    if (parsed.sessionRef === undefined) {
      throw new HostPluginError(
        'protocol_error',
        'agentapi exited 0 without returning a conversation_id',
      );
    }

    const resolvedSessionRef = parsed.sessionRef;
    const acceptedInfo: RunAcceptedInfo = {
      hostSessionRef: resolvedSessionRef,
    };

    const appDataDir = this.explicitAppDataDir ?? resolve(liveEnv.ANTIGRAVITY_APP_DATA_DIR);
    let pollTimer: NodeJS.Timeout | undefined;
    let resolveFinished!: (info: RunFinishedInfo) => void;
    let finishedSettled = false;

    const onAbort = (): void => {
      finishOnce({ outcome: 'interrupted' });
    };

    const finishOnce = (info: RunFinishedInfo): void => {
      if (finishedSettled) return;
      finishedSettled = true;
      signal.removeEventListener('abort', onAbort);
      if (pollTimer !== undefined) {
        clearInterval(pollTimer);
        pollTimer = undefined;
      }
      resolveFinished(info);
    };

    const finished = new Promise<RunFinishedInfo>((res) => {
      resolveFinished = res;
    });
    finished.catch(() => undefined);

    if (!this.waitForTranscriptCompletion || parsed.turnCompleted === true) {
      finishOnce({ outcome: 'completed' });
    } else if (hasPlannerDoneAfterMarker(appDataDir, resolvedSessionRef, req.marker)) {
      finishOnce({ outcome: 'completed' });
    } else {
      let lastStatKey = getTranscriptStatKey(appDataDir, resolvedSessionRef);
      pollTimer = setInterval(() => {
        const nextStatKey = getTranscriptStatKey(appDataDir, resolvedSessionRef);
        if (nextStatKey === null || nextStatKey === lastStatKey) {
          return;
        }
        lastStatKey = nextStatKey;
        if (hasPlannerDoneAfterMarker(appDataDir, resolvedSessionRef, req.marker)) {
          finishOnce({ outcome: 'completed' });
        }
      }, Math.max(20, this.transcriptPollIntervalMs));
      pollTimer.unref();
      signal.addEventListener('abort', onAbort, { once: true });
    }

    return {
      accepted: Promise.resolve(acceptedInfo),
      finished,
      cancel: (): Promise<void> => {
        finishOnce({ outcome: 'interrupted' });
        return Promise.resolve();
      },
    };
  }

  verify(sessionRef: string, marker: string): Promise<VerifyResult> {
    let appDir = this.explicitAppDataDir ?? this.lastKnownAppDataDir;
    if (appDir === undefined) {
      const cached = readAgentApiEnvCache(this.envCachePath);
      if (cached !== null) {
        appDir = resolve(cached.ANTIGRAVITY_APP_DATA_DIR);
      }
    }
    if (appDir === undefined) {
      return Promise.resolve('unknowable');
    }
    return Promise.resolve(verifyAntigravityTranscript(appDir, sessionRef, marker));
  }
}
