import { accessSync, constants, existsSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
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
import { killProcessGroup, spawnInProcessGroup } from '@sheepdog/delivery/runner';
import {
  CodexAppServerClient,
  DEFAULT_CODEX_CLIENT_INFO,
  buildCodexThreadConfig,
  type CodexClientInfo,
  type ExpectedCodexHook,
} from './app-server-client.js';
import { verifyCodexRolloutInDirs } from './rollout.js';
import { StdioNdjsonTransport } from './transport.js';

export type CodexCliMode = 'app-server' | 'exec';

export interface CodexMcpProbeConfig {
  readonly configTomlPath: string;
  readonly serverName?: string;
  readonly expectedBinaryPath: string;
}

export interface CodexCliHostOptions {
  readonly codexBinary: string;
  readonly cliMode?: CodexCliMode;
  readonly sessionsDir?: string;
  readonly archivedSessionsDir?: string;
  readonly expectedHooks?: readonly ExpectedCodexHook[];
  readonly mcpProbe?: CodexMcpProbeConfig;
  readonly clientInfo?: CodexClientInfo;
  readonly basePath?: string;
  readonly homeDir?: string;
  readonly extraEnv?: Readonly<Record<string, string>>;
  readonly extraArgs?: readonly string[];
  readonly rpcTimeoutMs?: number;
  readonly killGraceMs?: number;
  readonly closeProcessOnIdle?: boolean;
  readonly clock?: () => number;
}

export const CODEX_CLI_APP_SERVER_CAPABILITIES: HostCapabilities = {
  steer: true,
  interrupt: 'process_group',
  ownsProcess: true,
  perSessionMcp: true,
  nativeApproval: true,
  sessionRefBeforeSend: true,
  hookFailureMode: 'open',
  transcriptVerify: true,
};

export const CODEX_CLI_EXEC_CAPABILITIES: HostCapabilities = {
  steer: false,
  interrupt: 'process_group',
  ownsProcess: true,
  perSessionMcp: false,
  nativeApproval: false,
  sessionRefBeforeSend: false,
  hookFailureMode: 'open',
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

function safeRealpath(p: string): string {
  const abs = resolve(p);
  if (!existsSync(abs)) return abs;
  try {
    return typeof realpathSync.native === 'function' ? realpathSync.native(abs) : realpathSync(abs);
  } catch {
    return abs;
  }
}

export function verifyCodexMcpConfigFile(config: CodexMcpProbeConfig): {
  readonly ok: boolean;
  readonly detail: string;
} {
  const serverName = config.serverName ?? 'sheepdog';
  if (!/^[a-z0-9]+$/.test(serverName)) {
    return { ok: false, detail: `Invalid MCP server name '${serverName}'` };
  }
  const absPath = resolve(config.configTomlPath);
  if (!existsSync(absPath)) {
    return { ok: false, detail: `Codex config.toml not found at '${absPath}'` };
  }
  const text = readFileSync(absPath, 'utf8');
  const expectedAbs = resolve(config.expectedBinaryPath);
  if (!existsSync(expectedAbs)) {
    return {
      ok: false,
      detail: `Expected MCP binary does not exist at '${expectedAbs}'`,
    };
  }
  const expectedReal = safeRealpath(expectedAbs);
  const sectionRe = new RegExp(
    `\\[mcp_servers\\.${serverName}\\]([\\s\\S]*?)(?=\\n\\[|$)`,
  );
  const match = sectionRe.exec(text);
  if (match === null) {
    return { ok: false, detail: `MCP server '${serverName}' not found in '${absPath}'` };
  }
  const collideRe = new RegExp(`\\[mcp_servers\\.${serverName}_[A-Za-z0-9_-]+\\]`);
  if (collideRe.test(text)) {
    return {
      ok: false,
      detail: `Conflicting MCP server sharing reserved prefix '${serverName}_' found in '${absPath}'`,
    };
  }
  const sectionBody = match[1] ?? '';
  // Parse non-comment TOML key/value lines (`command = "..."` and `args = [...]`) to prevent comment spoofing.
  const extractedPaths: string[] = [];
  for (const rawLine of sectionBody.split('\n')) {
    const uncommented = rawLine.replace(/#.*$/, '').trim();
    if (uncommented.length === 0) continue;
    const cmdMatch = /^command\s*=\s*["']([^"']+)["']/.exec(uncommented);
    if (cmdMatch?.[1] !== undefined) {
      extractedPaths.push(cmdMatch[1]);
    }
    const argsMatch = /^args\s*=\s*\[([\s\S]*)\]/.exec(uncommented);
    if (argsMatch?.[1] !== undefined) {
      const strRe = /["']([^"']+)["']/g;
      let m = strRe.exec(argsMatch[1]);
      while (m !== null) {
        if (m[1] !== undefined) extractedPaths.push(m[1]);
        m = strRe.exec(argsMatch[1]);
      }
    }
  }
  const matchesExpected = extractedPaths.some((p) => safeRealpath(p) === expectedReal);
  if (!matchesExpected) {
    return {
      ok: false,
      detail: `MCP server '${serverName}' in '${absPath}' does not reference expected binary '${expectedReal}'`,
    };
  }
  return { ok: true, detail: `Codex MCP server '${serverName}' verified` };
}

function buildHookTrustInlineArg(expectedHooks: readonly ExpectedCodexHook[]): readonly string[] {
  const keyed = expectedHooks.filter((h) => h.key !== undefined);
  if (keyed.length === 0) return [];
  const entries = keyed.map(
    (h) => `${JSON.stringify(h.key)}={trusted_hash=${JSON.stringify(h.expectedHash)}}`,
  );
  return ['-c', `hooks.state={${entries.join(',')}}`];
}

function buildCodexChildEnv(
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

export class CodexCliHost implements HostPlugin {
  readonly kind = 'codex-cli' as const;
  readonly dialect = 'codex' as const;
  readonly capabilities: HostCapabilities;

  private readonly codexBinary: string;
  private readonly cliMode: CodexCliMode;
  private readonly sessionsDir: string;
  private readonly archivedSessionsDir: string;
  private readonly expectedHooks: readonly ExpectedCodexHook[];
  private readonly mcpProbe?: CodexMcpProbeConfig;
  private readonly clientInfo: CodexClientInfo;
  private readonly basePath: string;
  private readonly homeDir: string;
  private readonly extraEnv: Readonly<Record<string, string>>;
  private readonly extraArgs: readonly string[];
  private readonly rpcTimeoutMs: number;
  private readonly killGraceMs: number;
  private readonly closeProcessOnIdle: boolean;
  private readonly clock: () => number;
  private readonly activePgids = new Set<number>();

  constructor(options: CodexCliHostOptions) {
    this.codexBinary = options.codexBinary;
    this.cliMode = options.cliMode ?? 'app-server';
    this.capabilities =
      this.cliMode === 'app-server'
        ? CODEX_CLI_APP_SERVER_CAPABILITIES
        : CODEX_CLI_EXEC_CAPABILITIES;
    this.homeDir = options.homeDir ?? homedir();
    this.sessionsDir =
      options.sessionsDir !== undefined
        ? resolve(options.sessionsDir)
        : join(this.homeDir, '.codex', 'sessions');
    this.archivedSessionsDir =
      options.archivedSessionsDir !== undefined
        ? resolve(options.archivedSessionsDir)
        : join(this.homeDir, '.codex', 'archived_sessions');
    this.expectedHooks = options.expectedHooks ?? [];
    if (options.mcpProbe !== undefined) {
      this.mcpProbe = options.mcpProbe;
    }
    this.clientInfo = options.clientInfo ?? DEFAULT_CODEX_CLIENT_INFO;
    this.basePath = options.basePath ?? process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin';
    this.extraEnv = options.extraEnv ?? {};
    this.extraArgs = options.extraArgs ?? [];
    this.rpcTimeoutMs = options.rpcTimeoutMs ?? 30_000;
    this.killGraceMs = options.killGraceMs ?? 1500;
    this.closeProcessOnIdle = options.closeProcessOnIdle ?? true;
    this.clock = options.clock ?? (() => Date.now());
  }

  private async verifyHooksViaAppServer(cwd?: string): Promise<void> {
    if (this.expectedHooks.length === 0) {
      throw new HostPluginError(
        'hook_untrusted',
        'Codex CLI requires non-empty expectedHooks for hook trust verification (fail-closed)',
      );
    }
    const args = [
      'app-server',
      ...buildHookTrustInlineArg(this.expectedHooks),
      ...this.extraArgs,
    ];
    const childEnv = buildCodexChildEnv(this.basePath, this.homeDir, this.extraEnv, {});
    let pgid: number | undefined;
    let client: CodexAppServerClient | undefined;
    try {
      const spawned = spawnInProcessGroup(this.codexBinary, args, {
        ...(cwd !== undefined ? { cwd } : {}),
        env: childEnv,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      pgid = spawned.pgid;
      const transport = new StdioNdjsonTransport(spawned.child);
      client = new CodexAppServerClient(transport, Math.min(this.rpcTimeoutMs, 10_000));
      await client.initialize(this.clientInfo);
      await client.verifyHookTrust(this.expectedHooks);
    } finally {
      if (client !== undefined) {
        await client.close();
      }
      if (pgid !== undefined) {
        await killProcessGroup(pgid, 500);
      }
    }
  }

  async probe(): Promise<HostHealth> {
    const checkedAt = this.clock();
    try {
      accessSync(this.codexBinary, constants.X_OK);
    } catch {
      return {
        ok: false,
        errorCode: 'unavailable',
        detail: `codex binary is not executable: '${this.codexBinary}'`,
        checkedAt,
      };
    }

    if (this.mcpProbe !== undefined) {
      const mcpRes = verifyCodexMcpConfigFile(this.mcpProbe);
      if (!mcpRes.ok) {
        return {
          ok: false,
          errorCode: 'unavailable',
          detail: mcpRes.detail,
          checkedAt,
        };
      }
    }

    // P1-3 (fail-closed): Codex hookFailureMode is 'open', so hook trust verification is MANDATORY
    // for both `app-server` and `exec` modes. Never report healthy without verifying `hooks/list`!
    try {
      await this.verifyHooksViaAppServer();
    } catch (err: unknown) {
      return {
        ok: false,
        errorCode: err instanceof HostPluginError ? err.code : 'unavailable',
        detail: err instanceof Error ? err.message : String(err),
        checkedAt,
      };
    }

    return {
      ok: true,
      detail: `Codex CLI (${this.cliMode}) healthy`,
      checkedAt,
    };
  }

  async dispatch(req: DispatchRequest, signal: AbortSignal): Promise<Run> {
    if (this.cliMode === 'exec') {
      return await this.dispatchExec(req, signal);
    }
    return await this.dispatchAppServer(req, signal);
  }

  verify(sessionRef: string, marker: string): Promise<VerifyResult> {
    return Promise.resolve(
      verifyCodexRolloutInDirs([this.sessionsDir, this.archivedSessionsDir], sessionRef, marker),
    );
  }

  async dispose(): Promise<void> {
    const pgids = Array.from(this.activePgids);
    this.activePgids.clear();
    for (const pgid of pgids) {
      await killProcessGroup(pgid, this.killGraceMs);
    }
  }

  private async dispatchAppServer(req: DispatchRequest, signal: AbortSignal): Promise<Run> {
    if (signal.aborted) {
      throw new HostPluginError('aborted', 'Codex CLI app-server dispatch aborted before spawn');
    }

    const args = [
      'app-server',
      ...buildHookTrustInlineArg(this.expectedHooks),
      ...this.extraArgs,
    ];
    const childEnv = buildCodexChildEnv(this.basePath, this.homeDir, this.extraEnv, req.managedEnv);
    const { child, pgid } = spawnInProcessGroup(this.codexBinary, args, {
      ...(req.cwd !== undefined ? { cwd: req.cwd } : {}),
      env: childEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.activePgids.add(pgid);

    const transport = new StdioNdjsonTransport(child);
    const client = new CodexAppServerClient(transport, this.rpcTimeoutMs);
    if (req.onApprovalRequest !== undefined) {
      client.setApprovalHandler(req.onApprovalRequest);
    }

    const cleanupProcess = async (cancelled = false): Promise<void> => {
      this.activePgids.delete(pgid);
      await client.close({ cancelled });
      await killProcessGroup(pgid, this.killGraceMs);
    };

    let activeThreadId: string | undefined = req.hostSessionRef;
    let activeTurnId: string | undefined;

    const cancelRun = async (opts: { readonly hard: boolean }): Promise<void> => {
      if (activeThreadId !== undefined && activeTurnId !== undefined) {
        const interruptPromise = client.interruptTurn(activeThreadId, activeTurnId).catch(() => undefined);
        if (opts.hard) {
          // P2-3: Never let a wedged app-server delay hard process-group kill for 30s
          await Promise.race([interruptPromise, new Promise<void>((r) => setTimeout(r, 250))]);
        } else {
          await interruptPromise;
        }
      }
      if (opts.hard) {
        await cleanupProcess(true);
      }
    };

    const onAbort = (): void => {
      void cancelRun({ hard: true });
    };
    signal.addEventListener('abort', onAbort, { once: true });

    try {
      await client.initialize(this.clientInfo);
      // Defense-in-depth hook trust verification BEFORE any thread/turn starts (E8 / M16)
      await client.verifyHookTrust(this.expectedHooks);

      const threadConfig = buildCodexThreadConfig(req.mcpServer);
      if (req.hostSessionRef !== undefined) {
        const resumed = await client.resumeThread({
          threadId: req.hostSessionRef,
          approvalPolicy: 'on-request',
          sandbox: 'workspace-write',
          ...(Object.keys(threadConfig).length > 0 ? { config: threadConfig } : {}),
        });
        activeThreadId = resumed.threadId;
      } else {
        const started = await client.startThread({
          cwd: req.cwd ?? process.cwd(),
          approvalPolicy: 'on-request',
          sandbox: 'workspace-write',
          ...(Object.keys(threadConfig).length > 0 ? { config: threadConfig } : {}),
        });
        activeThreadId = started.threadId;
      }

      const startedTurn = await client.startTurn(activeThreadId, req.prompt);
      activeTurnId = startedTurn.turnId;

      const acceptedInfo: RunAcceptedInfo = {
        hostSessionRef: activeThreadId,
        hostTurnRef: activeTurnId,
        pgid,
      };

      const finished = startedTurn.finished.finally(async () => {
        signal.removeEventListener('abort', onAbort);
        if (this.closeProcessOnIdle) {
          this.activePgids.delete(pgid);
          await client.close();
          await killProcessGroup(pgid, Math.min(this.killGraceMs, 500));
        }
      });
      finished.catch(() => undefined);

      const resolvedThreadId = activeThreadId;
      const resolvedTurnId = activeTurnId;

      return {
        accepted: Promise.resolve(acceptedInfo),
        finished,
        steer: async (nextReq: DispatchRequest): Promise<Run> => {
          const steered = await client.steerTurn(resolvedThreadId, resolvedTurnId, nextReq.prompt);
          return {
            accepted: Promise.resolve({
              hostSessionRef: resolvedThreadId,
              hostTurnRef: steered.turnId,
              pgid,
            }),
            finished,
            cancel: async (opts: { readonly hard: boolean }): Promise<void> => {
              signal.removeEventListener('abort', onAbort);
              await cancelRun(opts);
            },
          };
        },
        cancel: async (opts: { readonly hard: boolean }): Promise<void> => {
          signal.removeEventListener('abort', onAbort);
          await cancelRun(opts);
        },
      };
    } catch (err: unknown) {
      signal.removeEventListener('abort', onAbort);
      await cleanupProcess();
      throw err;
    }
  }

  /**
   * Batch mode (`codex exec --json`).
   * CRITICAL (2026-11-16 live test §C): MUST pass `stdio: ['ignore', 'pipe', 'pipe']`
   * (equivalent to `</dev/null`), otherwise `codex exec` hangs waiting for additional stdin!
   */
  private async dispatchExec(req: DispatchRequest, signal: AbortSignal): Promise<Run> {
    if (signal.aborted) {
      throw new HostPluginError('aborted', 'Codex CLI exec dispatch aborted before spawn');
    }
    // Fail-closed hook trust verification BEFORE launching `codex exec` (even on direct dispatch)
    await this.verifyHooksViaAppServer(req.cwd);
    if (signal.aborted) {
      throw new HostPluginError('aborted', 'Codex CLI exec dispatch aborted after hook verification');
    }

    const hookTrustArgs = buildHookTrustInlineArg(this.expectedHooks);
    const args =
      req.hostSessionRef !== undefined
        ? ['exec', 'resume', ...hookTrustArgs, '--json', '--skip-git-repo-check', ...this.extraArgs, req.hostSessionRef, req.prompt]
        : ['exec', ...hookTrustArgs, '--json', '--skip-git-repo-check', '-s', 'workspace-write', ...this.extraArgs, req.prompt];

    const childEnv = buildCodexChildEnv(this.basePath, this.homeDir, this.extraEnv, req.managedEnv);
    const { child, pgid } = spawnInProcessGroup(this.codexBinary, args, {
      ...(req.cwd !== undefined ? { cwd: req.cwd } : {}),
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    this.activePgids.add(pgid);

    let acceptedSettled = false;
    let finishedSettled = false;
    let cancelled = false;
    let knownThreadId = req.hostSessionRef;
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

    const acceptOnce = (threadId: string): void => {
      if (acceptedSettled) return;
      acceptedSettled = true;
      knownThreadId = threadId;
      resolveAccepted({ hostSessionRef: threadId, pgid });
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
      const evType = readStrProp(parsed, 'type');
      if (evType === 'thread.started') {
        const tid = readStrProp(parsed, 'thread_id') ?? knownThreadId;
        if (tid !== undefined) acceptOnce(tid);
        return;
      }
      // Ignore noisy non-fatal config warning items (2026-11-16 live test §C)
      if (evType === 'item.completed' && isRecord(parsed.item) && parsed.item.type === 'error') {
        return;
      }
      if (evType === 'turn.completed') {
        if (knownThreadId !== undefined) acceptOnce(knownThreadId);
        finishOnce({ outcome: 'completed' });
        return;
      }
      if (evType === 'turn.failed') {
        const errObj = isRecord(parsed.error) ? parsed.error : {};
        const errMsg = readStrProp(errObj, 'message') ?? 'codex exec turn failed';
        failFinishedOnce(new HostPluginError('host_refused', errMsg, knownThreadId));
      }
    };

    child.stdout?.on('data', (chunk: Buffer) => {
      buf += chunk.toString('utf8');
      while (true) {
        const nl = buf.indexOf('\n');
        if (nl < 0) break;
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line.length > 0) handleLine(line);
      }
    });

    child.stderr?.on('data', (chunk: Buffer) => stderrChunks.push(chunk));

    const cancelRun = async (opts: { readonly hard: boolean }): Promise<void> => {
      cancelled = true;
      this.activePgids.delete(pgid);
      if (opts.hard) {
        await killProcessGroup(pgid, this.killGraceMs);
      } else {
        try {
          child.kill('SIGINT');
        } catch {
          // ignore
        }
      }
      failAcceptedOnce(new HostPluginError('aborted', 'codex exec cancelled', knownThreadId));
      finishOnce({ outcome: 'interrupted' });
    };

    const onAbort = (): void => {
      void cancelRun({ hard: true });
    };
    signal.addEventListener('abort', onAbort, { once: true });

    child.once('error', (err) => {
      signal.removeEventListener('abort', onAbort);
      this.activePgids.delete(pgid);
      const hostErr = new HostPluginError('unavailable', `codex exec spawn error: ${err.message}`);
      failAcceptedOnce(hostErr);
      failFinishedOnce(hostErr);
    });

    child.once('close', (code) => {
      signal.removeEventListener('abort', onAbort);
      this.activePgids.delete(pgid);
      void killProcessGroup(pgid, Math.min(this.killGraceMs, 300));
      if (buf.trim().length > 0) {
        handleLine(buf.trim());
        buf = '';
      }
      const stderr = Buffer.concat(stderrChunks).toString('utf8').trim();
      if (cancelled) {
        failAcceptedOnce(new HostPluginError('aborted', 'codex exec cancelled', knownThreadId));
        finishOnce({ outcome: 'interrupted' });
        return;
      }
      if (!acceptedSettled) {
        const err = new HostPluginError(
          'protocol_error',
          `codex exec exited (${String(code)}) before emitting thread.started${stderr.length > 0 ? `: ${stderr}` : ''}`,
          knownThreadId,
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
              `codex exec exited with code ${String(code)}${stderr.length > 0 ? `: ${stderr}` : ''}`,
              knownThreadId,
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
