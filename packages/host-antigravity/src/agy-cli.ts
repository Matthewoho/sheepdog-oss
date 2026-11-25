import { accessSync, constants } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  HostPluginError,
  type DispatchRequest,
  type HostCapabilities,
  type HostHealth,
  type HostPlugin,
  type McpServerInjection,
  type Run,
  type RunAcceptedInfo,
  type RunFinishedInfo,
  type VerifyResult,
} from '@sheepdog/delivery';
import { killProcessGroup, spawnInProcessGroup } from '@sheepdog/delivery/runner';
import {
  verifyAntigravityMcpConfig,
  type AntigravityMcpProbeConfig,
} from './mcp-probe.js';
import { verifyAntigravityTranscript } from './transcript.js';

export type AntigravityCliMode = 'acp' | 'print';

export interface AntigravityCliHostOptions {
  readonly agyBinary: string;
  readonly cliMode?: AntigravityCliMode;
  readonly cliAppDataDir?: string;
  readonly basePath?: string;
  readonly homeDir?: string;
  readonly extraEnv?: Readonly<Record<string, string>>;
  readonly extraArgs?: readonly string[];
  readonly mcpProbe?: AntigravityMcpProbeConfig;
  readonly rpcTimeoutMs?: number;
  readonly turnTimeoutMs?: number;
  readonly killGraceMs?: number;
  readonly closeProcessOnIdle?: boolean;
  readonly clock?: () => number;
}

export const ANTIGRAVITY_CLI_ACP_CAPABILITIES: HostCapabilities = {
  steer: true,
  interrupt: 'process_group',
  ownsProcess: true,
  perSessionMcp: true,
  nativeApproval: false,
  sessionRefBeforeSend: true,
  hookFailureMode: 'closed',
  transcriptVerify: true,
};

export const ANTIGRAVITY_CLI_PRINT_CAPABILITIES: HostCapabilities = {
  steer: false,
  interrupt: 'process_group',
  ownsProcess: true,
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

function readNumProp(obj: Record<string, unknown>, key: string): number | undefined {
  if (!Object.hasOwn(obj, key)) return undefined;
  const val = obj[key];
  return typeof val === 'number' && Number.isFinite(val) ? val : undefined;
}

function buildCliChildEnv(
  basePath: string,
  homeDir: string,
  extraEnv: Readonly<Record<string, string>>,
  managedEnv: Readonly<Record<string, string>>,
): Record<string, string> {
  return {
    PATH: basePath,
    HOME: homeDir,
    ...extraEnv,
    ...managedEnv,
  };
}

function formatAcpMcpServers(mcpServer?: McpServerInjection): ReadonlyArray<Record<string, unknown>> {
  if (mcpServer === undefined) return [];
  const envList =
    mcpServer.env !== undefined
      ? Object.entries(mcpServer.env).map(([name, value]) => ({ name, value }))
      : [];
  return [
    {
      name: mcpServer.serverName,
      command: mcpServer.command,
      args: [...mcpServer.args],
      env: envList,
    },
  ];
}

interface PendingRpc {
  readonly resolve: (result: Record<string, unknown>) => void;
  readonly reject: (err: Error) => void;
  readonly timer: NodeJS.Timeout;
}

interface PendingPromptEntry {
  readonly id: number;
  readonly resolveFinished: (info: RunFinishedInfo) => void;
  readonly rejectFinished: (err: Error) => void;
  readonly timer: NodeJS.Timeout;
}

export class AntigravityCliHost implements HostPlugin {
  readonly kind = 'antigravity-cli' as const;
  readonly dialect = 'antigravity' as const;
  readonly capabilities: HostCapabilities;

  private readonly agyBinary: string;
  private readonly cliMode: AntigravityCliMode;
  private readonly cliAppDataDir: string;
  private readonly basePath: string;
  private readonly homeDir: string;
  private readonly extraEnv: Readonly<Record<string, string>>;
  private readonly extraArgs: readonly string[];
  private readonly mcpProbe?: AntigravityMcpProbeConfig;
  private readonly rpcTimeoutMs: number;
  private readonly turnTimeoutMs: number;
  private readonly killGraceMs: number;
  private readonly closeProcessOnIdle: boolean;
  private readonly clock: () => number;
  private readonly activePgids = new Set<number>();

  constructor(options: AntigravityCliHostOptions) {
    this.agyBinary = options.agyBinary;
    this.cliMode = options.cliMode ?? 'acp';
    this.capabilities =
      this.cliMode === 'acp'
        ? ANTIGRAVITY_CLI_ACP_CAPABILITIES
        : ANTIGRAVITY_CLI_PRINT_CAPABILITIES;
    this.homeDir = options.homeDir ?? homedir();
    this.cliAppDataDir =
      options.cliAppDataDir !== undefined
        ? resolve(options.cliAppDataDir)
        : join(this.homeDir, '.gemini', 'antigravity-cli');
    this.basePath = options.basePath ?? process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin';
    this.extraEnv = options.extraEnv ?? {};
    this.extraArgs = options.extraArgs ?? [];
    if (options.mcpProbe !== undefined) {
      this.mcpProbe = options.mcpProbe;
    }
    this.rpcTimeoutMs = options.rpcTimeoutMs ?? 30_000;
    this.turnTimeoutMs = options.turnTimeoutMs ?? 10 * 60_000;
    this.killGraceMs = options.killGraceMs ?? 1500;
    this.closeProcessOnIdle = options.closeProcessOnIdle ?? true;
    this.clock = options.clock ?? (() => Date.now());
  }

  probe(): Promise<HostHealth> {
    const checkedAt = this.clock();
    try {
      accessSync(this.agyBinary, constants.X_OK);
    } catch {
      return Promise.resolve({
        ok: false,
        errorCode: 'unavailable',
        detail: `agy binary is not executable: '${this.agyBinary}'`,
        checkedAt,
      });
    }

    if (this.mcpProbe !== undefined) {
      const mcpResult = verifyAntigravityMcpConfig(this.mcpProbe);
      if (!mcpResult.ok) {
        return Promise.resolve({
          ok: false,
          errorCode: 'unavailable',
          detail: mcpResult.detail,
          checkedAt,
        });
      }
    }

    return Promise.resolve({
      ok: true,
      detail: `Antigravity CLI (${this.cliMode}) executable verified at '${this.agyBinary}'`,
      checkedAt,
    });
  }

  async dispatch(req: DispatchRequest, signal: AbortSignal): Promise<Run> {
    if (this.cliMode === 'print') {
      return this.dispatchPrint(req, signal);
    }
    return await this.dispatchAcp(req, signal);
  }

  verify(sessionRef: string, marker: string): Promise<VerifyResult> {
    return Promise.resolve(verifyAntigravityTranscript(this.cliAppDataDir, sessionRef, marker));
  }

  async dispose(): Promise<void> {
    const pgids = Array.from(this.activePgids);
    this.activePgids.clear();
    for (const pgid of pgids) {
      await killProcessGroup(pgid, this.killGraceMs);
    }
  }

  private async dispatchAcp(req: DispatchRequest, signal: AbortSignal): Promise<Run> {
    if (signal.aborted) {
      throw new HostPluginError('aborted', 'Antigravity CLI ACP dispatch aborted before spawn');
    }

    const childEnv = buildCliChildEnv(this.basePath, this.homeDir, this.extraEnv, req.managedEnv);
    const { child, pgid } = spawnInProcessGroup(this.agyBinary, ['acp', ...this.extraArgs], {
      ...(req.cwd !== undefined ? { cwd: req.cwd } : {}),
      env: childEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.activePgids.add(pgid);

    let nextId = 1;
    let closed = false;
    let buf = '';
    const stderrChunks: Buffer[] = [];
    const pendingRpcs = new Map<number, PendingRpc>();
    const pendingPrompts: PendingPromptEntry[] = [];
    let sessionId = req.hostSessionRef;

    const sendFrame = (frame: Record<string, unknown>): void => {
      if (closed || child.stdin === null || child.stdin.destroyed) {
        throw new HostPluginError('protocol_error', 'agy acp stdin is closed');
      }
      child.stdin.write(`${JSON.stringify(frame)}\n`);
    };

    const callRpc = (
      method: string,
      params: Record<string, unknown>,
    ): Promise<Record<string, unknown>> => {
      const id = nextId;
      nextId += 1;
      return new Promise((resolveCall, rejectCall) => {
        const timer = setTimeout(() => {
          pendingRpcs.delete(id);
          rejectCall(
            new HostPluginError(
              'timeout_ambiguous',
              `agy acp RPC '${method}' timed out after ${String(this.rpcTimeoutMs)}ms`,
              sessionId,
            ),
          );
        }, this.rpcTimeoutMs);
        pendingRpcs.set(id, { resolve: resolveCall, reject: rejectCall, timer });
        try {
          sendFrame({ jsonrpc: '2.0', id, method, params });
        } catch (err: unknown) {
          clearTimeout(timer);
          pendingRpcs.delete(id);
          rejectCall(err instanceof Error ? err : new Error(String(err)));
        }
      });
    };

    let idleKillTimer: NodeJS.Timeout | undefined;

    const settleProcessClose = (errMessage: string): void => {
      if (idleKillTimer !== undefined) {
        clearTimeout(idleKillTimer);
        idleKillTimer = undefined;
      }
      if (closed) return;
      closed = true;
      this.activePgids.delete(pgid);
      void killProcessGroup(pgid, Math.min(this.killGraceMs, 300));
      for (const [id, pending] of pendingRpcs) {
        clearTimeout(pending.timer);
        pendingRpcs.delete(id);
        pending.reject(new HostPluginError('protocol_error', errMessage, sessionId));
      }
      while (pendingPrompts.length > 0) {
        const entry = pendingPrompts.shift();
        if (entry !== undefined) {
          clearTimeout(entry.timer);
          entry.rejectFinished(new HostPluginError('protocol_error', errMessage, sessionId));
        }
      }
    };

    const handleLine = (line: string): void => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        return;
      }
      if (!isRecord(parsed)) return;
      const id = readNumProp(parsed, 'id');
      const method = readStrProp(parsed, 'method');

      // P1-4: Agent-initiated JSON-RPC messages (have `method`) MUST NEVER be matched against
      // our outbound `pendingRpcs` / `pendingPrompts`! If it carries an `id`, reply immediately
      // with JSON-RPC error/decline per `nativeApproval: false` so the agent does not hang.
      if (method !== undefined) {
        if (id !== undefined || typeof parsed.id === 'string') {
          try {
            sendFrame({
              jsonrpc: '2.0',
              id: parsed.id,
              error: {
                code: -32601,
                message: `Host plugin does not support interactive agent request '${method}' (nativeApproval: false)`,
              },
            });
          } catch {
            // Ignore send failure if closing
          }
        }
        return;
      }

      if (id === undefined) {
        return;
      }

      // 1. Handshake / setup RPCs (`initialize`, `session/new`, `session/load`)
      const rpcPending = pendingRpcs.get(id);
      if (rpcPending !== undefined) {
        clearTimeout(rpcPending.timer);
        pendingRpcs.delete(id);
        if (isRecord(parsed.error)) {
          const msg = readStrProp(parsed.error, 'message') ?? 'agy acp RPC error';
          const code = /not\s*found/i.test(msg) ? 'session_not_found' : 'protocol_error';
          rpcPending.reject(new HostPluginError(code, msg, sessionId));
          return;
        }
        rpcPending.resolve(isRecord(parsed.result) ? parsed.result : {});
        return;
      }

      // 2. Pending `session/prompt` queue (Spec 005 §5.2 / E9 steer superseded semantics!)
      const idx = pendingPrompts.findIndex((p) => p.id === id);
      if (idx < 0) return;
      const [entry] = pendingPrompts.splice(idx, 1);
      if (entry === undefined) return;
      clearTimeout(entry.timer);

      if (isRecord(parsed.error)) {
        const msg = readStrProp(parsed.error, 'message') ?? 'agy acp session/prompt error';
        const code = /refused|denied/i.test(msg)
          ? 'host_refused'
          : /not\s*found/i.test(msg)
            ? 'session_not_found'
            : 'protocol_error';
        entry.rejectFinished(new HostPluginError(code, msg, sessionId));
      } else {
        const resObj = isRecord(parsed.result) ? parsed.result : {};
        const stopReason = readStrProp(resObj, 'stopReason');
        if (stopReason === 'cancelled') {
          entry.resolveFinished({ outcome: 'interrupted' });
        } else {
          // CRITICAL (E9 / 2026-11-16 live test §5.3): When prompt #2 is steered while prompt #1
          // is running, `agy acp` immediately resolves prompt #1 with `stopReason: "end_turn"`
          // while prompt #2 is still queued/running behind it. Report prompt #1 as `superseded`,
          // and ONLY report the final prompt (with no newer pending prompt) as `completed`!
          const hasNewerQueuedPrompt = pendingPrompts.some((p) => p.id > id);
          entry.resolveFinished({ outcome: hasNewerQueuedPrompt ? 'superseded' : 'completed' });
        }
      }

      if (this.closeProcessOnIdle && pendingPrompts.length === 0) {
        signal.removeEventListener('abort', onAbort);
        try {
          child.stdin?.end();
        } catch {
          // ignore close error
        }
        // P2-6: Give agy acp a brief graceful exit window after stdin EOF before sweeping `-pgid`
        idleKillTimer = setTimeout(() => {
          idleKillTimer = undefined;
          void killProcessGroup(pgid, Math.min(this.killGraceMs, 500));
        }, 250);
        idleKillTimer.unref();
      }
    };

    child.stdout?.on('data', (chunk: Buffer) => {
      buf += chunk.toString('utf8');
      while (true) {
        const nl = buf.indexOf('\n');
        if (nl < 0) break;
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line.length > 0) {
          handleLine(line);
        }
      }
    });

    child.stderr?.on('data', (chunk: Buffer) => stderrChunks.push(chunk));
    child.once('error', (err) => settleProcessClose(`agy acp spawn error: ${err.message}`));
    child.once('close', (code) => {
      const stderr = Buffer.concat(stderrChunks).toString('utf8').trim();
      settleProcessClose(
        `agy acp exited unexpectedly (code ${String(code)})${stderr.length > 0 ? `: ${stderr}` : ''}`,
      );
    });

    const cancelAll = async (opts: { readonly hard: boolean }): Promise<void> => {
      if (!closed && sessionId !== undefined) {
        try {
          sendFrame({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } });
        } catch {
          // Ignore cancel notification failure
        }
      }
      if (opts.hard) {
        this.activePgids.delete(pgid);
        while (pendingPrompts.length > 0) {
          const entry = pendingPrompts.shift();
          if (entry !== undefined) {
            clearTimeout(entry.timer);
            entry.resolveFinished({ outcome: 'interrupted' });
          }
        }
        await killProcessGroup(pgid, this.killGraceMs);
      }
    };

    const onAbort = (): void => {
      void cancelAll({ hard: true });
    };
    signal.addEventListener('abort', onAbort, { once: true });

    try {
      await callRpc('initialize', { protocolVersion: 1, clientCapabilities: {} });
      const mcpServers = formatAcpMcpServers(req.mcpServer);
      if (sessionId === undefined) {
        const sessionRes = await callRpc('session/new', {
          cwd: req.cwd ?? process.cwd(),
          mcpServers,
        });
        const createdId = readStrProp(sessionRes, 'sessionId');
        if (createdId === undefined) {
          throw new HostPluginError('protocol_error', 'agy acp session/new omitted sessionId');
        }
        sessionId = createdId;
      } else {
        await callRpc('session/load', {
          sessionId,
          cwd: req.cwd ?? process.cwd(),
          mcpServers,
        });
      }
    } catch (err: unknown) {
      signal.removeEventListener('abort', onAbort);
      await cancelAll({ hard: true });
      throw err;
    }

    const activeSessionId = sessionId;

    const enqueuePromptRun = (promptReq: DispatchRequest): Run => {
      const promptId = nextId;
      nextId += 1;

      let resolveFinished!: (info: RunFinishedInfo) => void;
      let rejectFinished!: (err: Error) => void;
      const finished = new Promise<RunFinishedInfo>((res, rej) => {
        resolveFinished = res;
        rejectFinished = rej;
      });
      finished.catch(() => undefined);

      const timer = setTimeout(() => {
        const pIdx = pendingPrompts.findIndex((p) => p.id === promptId);
        if (pIdx >= 0) {
          pendingPrompts.splice(pIdx, 1);
          rejectFinished(
            new HostPluginError(
              'timeout_ambiguous',
              `agy acp session/prompt timed out after ${String(this.turnTimeoutMs)}ms`,
              activeSessionId,
            ),
          );
          void cancelAll({ hard: true });
        }
      }, this.turnTimeoutMs);
      timer.unref();

      pendingPrompts.push({ id: promptId, resolveFinished, rejectFinished, timer });
      try {
        sendFrame({
          jsonrpc: '2.0',
          id: promptId,
          method: 'session/prompt',
          params: {
            sessionId: activeSessionId,
            prompt: [{ type: 'text', text: promptReq.prompt }],
          },
        });
      } catch (err: unknown) {
        clearTimeout(timer);
        const idx = pendingPrompts.findIndex((p) => p.id === promptId);
        if (idx >= 0) pendingPrompts.splice(idx, 1);
        rejectFinished(err instanceof Error ? err : new Error(String(err)));
      }

      const acceptedInfo: RunAcceptedInfo = {
        hostSessionRef: activeSessionId,
        hostTurnRef: String(promptId),
        pgid,
      };

      return {
        accepted: Promise.resolve(acceptedInfo),
        finished,
        steer: (nextReq: DispatchRequest): Promise<Run> => {
          return Promise.resolve(enqueuePromptRun(nextReq));
        },
        cancel: async (opts: { readonly hard: boolean }): Promise<void> => {
          signal.removeEventListener('abort', onAbort);
          await cancelAll(opts);
        },
      };
    };

    return enqueuePromptRun(req);
  }

  private dispatchPrint(req: DispatchRequest, signal: AbortSignal): Run {
    if (signal.aborted) {
      throw new HostPluginError('aborted', 'Antigravity CLI -p dispatch aborted before spawn');
    }

    const args = ['-p', req.prompt, '--output-format', 'stream-json'];
    if (req.hostSessionRef !== undefined) {
      args.push('--conversation', req.hostSessionRef);
    }
    if (req.model !== undefined && req.model.trim().length > 0) {
      args.push('--model', req.model);
    }
    args.push(...this.extraArgs);

    const childEnv = buildCliChildEnv(this.basePath, this.homeDir, this.extraEnv, req.managedEnv);
    const { child, pgid } = spawnInProcessGroup(this.agyBinary, args, {
      ...(req.cwd !== undefined ? { cwd: req.cwd } : {}),
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    this.activePgids.add(pgid);

    let acceptedSettled = false;
    let finishedSettled = false;
    let cancelled = false;
    let knownSessionRef = req.hostSessionRef;
    let buf = '';
    const stderrChunks: Buffer[] = [];

    let resolveAccepted!: (info: RunAcceptedInfo) => void;
    let rejectAccepted!: (err: Error) => void;
    const accepted = new Promise<RunAcceptedInfo>((res, rej) => {
      resolveAccepted = res;
      rejectAccepted = rej;
    });

    let resolveFinished!: (info: RunFinishedInfo) => void;
    let rejectFinished!: (err: Error) => void;
    const finished = new Promise<RunFinishedInfo>((res, rej) => {
      resolveFinished = res;
      rejectFinished = rej;
    });
    // P1-1: Attach passive rejection sentinel so failing before `accepted` never causes unhandledRejection!
    finished.catch(() => undefined);

    const acceptOnce = (sessionRef: string): void => {
      if (acceptedSettled) return;
      acceptedSettled = true;
      knownSessionRef = sessionRef;
      resolveAccepted({ hostSessionRef: sessionRef, pgid });
    };

    const failAcceptedOnce = (err: Error): void => {
      if (acceptedSettled) return;
      acceptedSettled = true;
      rejectAccepted(err);
    };

    const finishOnce = (info: RunFinishedInfo): void => {
      if (finishedSettled) return;
      finishedSettled = true;
      resolveFinished(info);
    };

    const failFinishedOnce = (err: Error): void => {
      if (finishedSettled) return;
      finishedSettled = true;
      rejectFinished(err);
    };

    const handleLine = (line: string): void => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        return;
      }
      if (!isRecord(parsed)) return;
      const event = readStrProp(parsed, 'event');
      const topConvId = readStrProp(parsed, 'conversation_id');
      if (event === 'init' && topConvId !== undefined) {
        acceptOnce(topConvId);
        return;
      }
      if (event === 'result') {
        const resObj = isRecord(parsed.result) ? parsed.result : parsed;
        const convId = readStrProp(resObj, 'conversation_id') ?? topConvId ?? knownSessionRef;
        if (convId !== undefined) {
          acceptOnce(convId);
        }
        const status = readStrProp(resObj, 'status');
        const finishedReason = readStrProp(resObj, 'finished_reason');
        const errText = readStrProp(resObj, 'error');
        if (status === 'SUCCESS') {
          finishOnce({ outcome: 'completed' });
        } else if (finishedReason === 'interrupted' || errText === 'interrupted' || cancelled) {
          finishOnce({ outcome: 'interrupted' });
        } else {
          failFinishedOnce(
            new HostPluginError(
              'host_refused',
              `agy -p returned status '${status ?? 'ERROR'}': ${errText ?? 'unknown error'}`,
              convId,
            ),
          );
        }
      }
    };

    child.stdout?.on('data', (chunk: Buffer) => {
      buf += chunk.toString('utf8');
      while (true) {
        const nl = buf.indexOf('\n');
        if (nl < 0) break;
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line.length > 0) {
          handleLine(line);
        }
      }
    });

    child.stderr?.on('data', (chunk: Buffer) => stderrChunks.push(chunk));

    const cancelRun = async (opts: { readonly hard: boolean }): Promise<void> => {
      cancelled = true;
      this.activePgids.delete(pgid);
      try {
        child.kill('SIGINT');
      } catch {
        // ignore if already exited
      }
      if (opts.hard) {
        await killProcessGroup(pgid, this.killGraceMs);
      }
      failAcceptedOnce(new HostPluginError('aborted', 'agy -p cancelled', knownSessionRef));
      finishOnce({ outcome: 'interrupted' });
    };

    const onAbort = (): void => {
      void cancelRun({ hard: true });
    };
    signal.addEventListener('abort', onAbort, { once: true });

    child.once('error', (err) => {
      signal.removeEventListener('abort', onAbort);
      this.activePgids.delete(pgid);
      const hostErr = new HostPluginError('unavailable', `agy -p spawn error: ${err.message}`);
      failAcceptedOnce(hostErr);
      failFinishedOnce(hostErr);
    });

    child.once('close', (code) => {
      signal.removeEventListener('abort', onAbort);
      this.activePgids.delete(pgid);
      // P2-5: Ensure any orphaned background grandchildren in `-pgid` cannot outlive `agy -p` exit
      void killProcessGroup(pgid, Math.min(this.killGraceMs, 300));
      if (buf.trim().length > 0) {
        handleLine(buf.trim());
        buf = '';
      }
      const stderr = Buffer.concat(stderrChunks).toString('utf8').trim();
      if (cancelled) {
        failAcceptedOnce(new HostPluginError('aborted', 'agy -p cancelled', knownSessionRef));
        finishOnce({ outcome: 'interrupted' });
        return;
      }
      if (!acceptedSettled) {
        const errCode = /not\s*found/i.test(stderr) ? 'session_not_found' : 'protocol_error';
        const err = new HostPluginError(
          errCode,
          `agy -p exited (${String(code)}) before emitting init conversation_id${stderr.length > 0 ? `: ${stderr}` : ''}`,
          knownSessionRef,
        );
        failAcceptedOnce(err);
        failFinishedOnce(err);
        return;
      }
      if (!finishedSettled) {
        if (code === 0) {
          finishOnce({ outcome: 'completed' });
        } else {
          failFinishedOnce(
            new HostPluginError(
              'protocol_error',
              `agy -p exited with code ${String(code)}${stderr.length > 0 ? `: ${stderr}` : ''}`,
              knownSessionRef,
            ),
          );
        }
      }
    });

    return {
      accepted,
      finished,
      cancel: async (opts: { readonly hard: boolean }): Promise<void> => {
        signal.removeEventListener('abort', onAbort);
        await cancelRun(opts);
      },
    };
  }
}
