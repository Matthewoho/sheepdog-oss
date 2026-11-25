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
  type VerifyResult,
} from '@sheepdog/delivery';
import {
  CodexAppServerClient,
  DEFAULT_CODEX_CLIENT_INFO,
  buildCodexThreadConfig,
  type CodexClientInfo,
  type ExpectedCodexHook,
} from './app-server-client.js';
import { verifyCodexMcpConfigFile, type CodexMcpProbeConfig } from './codex-cli.js';
import { verifyCodexItemsList, verifyCodexRolloutInDirs } from './rollout.js';
import { UnixWebSocketTransport } from './transport.js';

export interface CodexDesktopHostOptions {
  readonly sockPath: string;
  /**
   * Spec 005 §5.2/§5.3 safety guard: Codex Desktop (`codex app-server proxy`) MUST be explicitly
   * opted in via `allowUnverifiedHost: true` until desktop UI visibility and per-thread hook
   * execution are verified end-to-end on a live host. Defaults to `false`.
   */
  readonly allowUnverifiedHost?: boolean;
  readonly expectedHooks?: readonly ExpectedCodexHook[];
  readonly mcpProbe?: CodexMcpProbeConfig;
  readonly sessionsDir?: string;
  readonly archivedSessionsDir?: string;
  readonly clientInfo?: CodexClientInfo;
  readonly connectTimeoutMs?: number;
  readonly rpcTimeoutMs?: number;
  readonly preparedSessionTtlMs?: number;
  readonly clock?: () => number;
}

export const CODEX_DESKTOP_CAPABILITIES: HostCapabilities = {
  steer: true,
  interrupt: 'soft',
  ownsProcess: false,
  perSessionMcp: true,
  nativeApproval: true,
  sessionRefBeforeSend: true,
  hookFailureMode: 'open',
  transcriptVerify: true,
};

interface PreparedSessionHandle {
  readonly client: CodexAppServerClient;
  readonly timer: NodeJS.Timeout;
}

export class CodexDesktopHost implements HostPlugin {
  readonly kind = 'codex-desktop' as const;
  readonly dialect = 'codex' as const;
  readonly capabilities: HostCapabilities = CODEX_DESKTOP_CAPABILITIES;

  private readonly sockPath: string;
  private readonly allowUnverifiedHost: boolean;
  private readonly expectedHooks: readonly ExpectedCodexHook[];
  private readonly mcpProbe?: CodexMcpProbeConfig;
  private readonly sessionsDir: string;
  private readonly archivedSessionsDir: string;
  private readonly clientInfo: CodexClientInfo;
  private readonly connectTimeoutMs: number;
  private readonly rpcTimeoutMs: number;
  private readonly preparedSessionTtlMs: number;
  private readonly clock: () => number;
  private readonly preparedSessions = new Map<string, PreparedSessionHandle>();
  private readonly liveClients = new Set<CodexAppServerClient>();

  constructor(options: CodexDesktopHostOptions) {
    this.sockPath = resolve(options.sockPath);
    this.allowUnverifiedHost = options.allowUnverifiedHost === true;
    this.expectedHooks = options.expectedHooks ?? [];
    if (options.mcpProbe !== undefined) {
      this.mcpProbe = options.mcpProbe;
    }
    const home = homedir();
    this.sessionsDir =
      options.sessionsDir !== undefined
        ? resolve(options.sessionsDir)
        : join(home, '.codex', 'sessions');
    this.archivedSessionsDir =
      options.archivedSessionsDir !== undefined
        ? resolve(options.archivedSessionsDir)
        : join(home, '.codex', 'archived_sessions');
    this.clientInfo = options.clientInfo ?? DEFAULT_CODEX_CLIENT_INFO;
    this.connectTimeoutMs = options.connectTimeoutMs ?? 5000;
    this.rpcTimeoutMs = options.rpcTimeoutMs ?? 30_000;
    this.preparedSessionTtlMs = options.preparedSessionTtlMs ?? 10_000;
    this.clock = options.clock ?? (() => Date.now());
  }

  private assertUnverifiedOptIn(): void {
    if (!this.allowUnverifiedHost) {
      throw new HostPluginError(
        'unavailable',
        'codex-desktop requires explicit allowUnverifiedHost: true (Spec 005 §5.2/§5.3)',
      );
    }
  }

  private async openClient(): Promise<CodexAppServerClient> {
    const transport = await UnixWebSocketTransport.connect(this.sockPath, this.connectTimeoutMs);
    const client = new CodexAppServerClient(transport, this.rpcTimeoutMs);
    await client.initialize(this.clientInfo);
    return client;
  }

  async probe(): Promise<HostHealth> {
    const checkedAt = this.clock();
    if (!this.allowUnverifiedHost) {
      return {
        ok: false,
        errorCode: 'unavailable',
        detail: 'codex-desktop requires explicit allowUnverifiedHost: true (Spec 005 §5.2/§5.3)',
        checkedAt,
      };
    }

    if (this.expectedHooks.length === 0) {
      return {
        ok: false,
        errorCode: 'hook_untrusted',
        detail: 'codex-desktop requires non-empty expectedHooks for hook trust verification (fail-closed)',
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

    let client: CodexAppServerClient | undefined;
    try {
      client = await this.openClient();
      await client.verifyHookTrust(this.expectedHooks);
      return {
        ok: true,
        detail: `Codex Desktop proxy healthy at '${this.sockPath}'`,
        checkedAt,
      };
    } catch (err: unknown) {
      return {
        ok: false,
        errorCode: err instanceof HostPluginError ? err.code : 'unavailable',
        detail: err instanceof Error ? err.message : String(err),
        checkedAt,
      };
    } finally {
      if (client !== undefined) {
        await client.close();
      }
    }
  }

  /**
   * Acquires writability for an existing thread via `thread/resume` BEFORE `DeliveryRunner`
   * commits `delivery.dispatch` (E12 / M13). If the Codex Desktop daemon reports
   * `already has an active writer`, throws `HostPluginError('writer_busy')` so the Delivery
   * stays `queued` with `attempt` unchanged and zero new threads are created!
   */
  async prepareSession(hostSessionRef?: string): Promise<void> {
    this.assertUnverifiedOptIn();
    if (hostSessionRef === undefined) return;

    const existing = this.preparedSessions.get(hostSessionRef);
    if (existing !== undefined) {
      clearTimeout(existing.timer);
      this.preparedSessions.delete(hostSessionRef);
      await existing.client.close();
    }

    const client = await this.openClient();
    try {
      await client.verifyHookTrust(this.expectedHooks);
      await client.resumeThread({
        threadId: hostSessionRef,
        approvalPolicy: 'on-request',
        sandbox: 'workspace-write',
      });
      const timer = setTimeout(() => {
        const entry = this.preparedSessions.get(hostSessionRef);
        if (entry?.client === client) {
          this.preparedSessions.delete(hostSessionRef);
          void client.close();
        }
      }, this.preparedSessionTtlMs);
      timer.unref();
      this.preparedSessions.set(hostSessionRef, { client, timer });
    } catch (err: unknown) {
      await client.close();
      throw err;
    }
  }

  async dispatch(req: DispatchRequest, signal: AbortSignal): Promise<Run> {
    this.assertUnverifiedOptIn();
    if (signal.aborted) {
      throw new HostPluginError('aborted', 'Codex Desktop dispatch aborted before send');
    }

    let client: CodexAppServerClient;
    let alreadyResumed = false;

    if (req.hostSessionRef !== undefined) {
      const prepared = this.preparedSessions.get(req.hostSessionRef);
      if (prepared !== undefined) {
        clearTimeout(prepared.timer);
        this.preparedSessions.delete(req.hostSessionRef);
        client = prepared.client;
        alreadyResumed = true;
      } else {
        client = await this.openClient();
      }
    } else {
      client = await this.openClient();
    }

    this.liveClients.add(client);
    if (req.onApprovalRequest !== undefined) {
      client.setApprovalHandler(req.onApprovalRequest);
    }

    const closeClient = async (cancelled = false): Promise<void> => {
      this.liveClients.delete(client);
      await client.close({ cancelled });
    };

    let activeThreadId: string | undefined = req.hostSessionRef;
    let activeTurnId: string | undefined;

    const cancelRun = async (): Promise<void> => {
      if (activeThreadId !== undefined && activeTurnId !== undefined) {
        await Promise.race([
          client.interruptTurn(activeThreadId, activeTurnId).catch(() => undefined),
          new Promise<void>((r) => setTimeout(r, 250)),
        ]);
      }
      await closeClient(true);
    };

    const onAbort = (): void => {
      void cancelRun();
    };
    signal.addEventListener('abort', onAbort, { once: true });

    try {
      const threadConfig = buildCodexThreadConfig(req.mcpServer);
      if (!alreadyResumed) {
        await client.verifyHookTrust(this.expectedHooks);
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
      } else if (req.hostSessionRef !== undefined && Object.keys(threadConfig).length > 0) {
        const resumed = await client.resumeThread({
          threadId: req.hostSessionRef,
          approvalPolicy: 'on-request',
          sandbox: 'workspace-write',
          config: threadConfig,
        });
        activeThreadId = resumed.threadId;
      }

      if (activeThreadId === undefined) {
        throw new HostPluginError('protocol_error', 'Failed to resolve Codex Desktop threadId');
      }

      const startedTurn = await client.startTurn(activeThreadId, req.prompt);
      activeTurnId = startedTurn.turnId;

      const resolvedThreadId = activeThreadId;
      const resolvedTurnId = activeTurnId;

      const acceptedInfo: RunAcceptedInfo = {
        hostSessionRef: resolvedThreadId,
        hostTurnRef: resolvedTurnId,
      };

      const finished = startedTurn.finished.finally(async () => {
        signal.removeEventListener('abort', onAbort);
        await closeClient();
      });
      finished.catch(() => undefined);

      return {
        accepted: Promise.resolve(acceptedInfo),
        finished,
        steer: async (nextReq: DispatchRequest): Promise<Run> => {
          const steered = await client.steerTurn(resolvedThreadId, resolvedTurnId, nextReq.prompt);
          return {
            accepted: Promise.resolve({
              hostSessionRef: resolvedThreadId,
              hostTurnRef: steered.turnId,
            }),
            finished,
            cancel: async (): Promise<void> => {
              signal.removeEventListener('abort', onAbort);
              await cancelRun();
            },
          };
        },
        cancel: async (): Promise<void> => {
          signal.removeEventListener('abort', onAbort);
          await cancelRun();
        },
      };
    } catch (err: unknown) {
      signal.removeEventListener('abort', onAbort);
      await closeClient();
      throw err;
    }
  }

  async verify(sessionRef: string, marker: string): Promise<VerifyResult> {
    if (sessionRef.trim().length === 0 || marker.trim().length === 0) {
      return 'unknowable';
    }
    if (this.allowUnverifiedHost) {
      let client: CodexAppServerClient | undefined;
      try {
        client = await this.openClient();
        const items = await client.listThreadItems(sessionRef);
        return verifyCodexItemsList(items, marker);
      } catch {
        // Fallback to local rollout JSONL scan if proxy socket is unreachable
      } finally {
        if (client !== undefined) {
          await client.close();
        }
      }
    }
    return verifyCodexRolloutInDirs([this.sessionsDir, this.archivedSessionsDir], sessionRef, marker);
  }

  async dispose(): Promise<void> {
    for (const [key, entry] of this.preparedSessions) {
      clearTimeout(entry.timer);
      this.preparedSessions.delete(key);
      await entry.client.close();
    }
    const clients = Array.from(this.liveClients);
    this.liveClients.clear();
    for (const c of clients) {
      await c.close();
    }
  }
}
