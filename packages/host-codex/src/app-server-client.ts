import {
  HostPluginError,
  type ApprovalRequest,
  type ApprovalResponse,
  type ApprovalToolShape,
  type McpServerInjection,
  type RunFinishedInfo,
} from '@sheepdog/delivery';
import type { CodexTransport } from './transport.js';

export interface ExpectedCodexHook {
  readonly key?: string;
  readonly eventName?: string;
  readonly expectedHash: string;
}

export interface CodexHookEntry {
  readonly key: string;
  readonly eventName?: string;
  readonly trustStatus: string;
  readonly currentHash?: string;
  readonly sourcePath?: string;
}

export interface CodexClientInfo {
  readonly name: string;
  readonly title: string;
  readonly version: string;
}

export const DEFAULT_CODEX_CLIENT_INFO: CodexClientInfo = {
  name: 'sheepdog-host-codex',
  title: 'Sheepdog Host Codex Plugin',
  version: '0.1.0',
};

interface PendingRpc {
  readonly resolve: (result: Record<string, unknown>) => void;
  readonly reject: (err: Error) => void;
  readonly timer: NodeJS.Timeout;
}

interface TurnWaiter {
  readonly resolve: (info: RunFinishedInfo) => void;
  readonly reject: (err: Error) => void;
}

type EarlyTurnSettlement =
  | { readonly ok: true; readonly info: RunFinishedInfo }
  | { readonly ok: false; readonly error: Error };

const MAX_EARLY_TURN_COMPLETIONS = 256;

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function readStrProp(obj: Record<string, unknown>, key: string): string | undefined {
  if (!Object.hasOwn(obj, key)) return undefined;
  const val = obj[key];
  return typeof val === 'string' && val.trim().length > 0 ? val.trim() : undefined;
}

function parseRpcId(val: unknown): string | number | undefined {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (typeof val === 'string' && val.length > 0) return val;
  return undefined;
}

function mapCodexRpcError(message: string, threadId?: string): HostPluginError {
  if (/already\s+has\s+an\s+active\s+writer/i.test(message)) {
    return new HostPluginError('writer_busy', message, threadId);
  }
  if (/thread\s+not\s+found|session\s+not\s+found/i.test(message)) {
    return new HostPluginError('session_not_found', message, threadId);
  }
  if (/refused|rejected|denied/i.test(message)) {
    return new HostPluginError('host_refused', message, threadId);
  }
  return new HostPluginError('protocol_error', message, threadId);
}

export function buildCodexThreadConfig(
  mcpServer?: McpServerInjection,
  extraConfig?: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const cfg: Record<string, unknown> = { ...(extraConfig ?? {}) };
  if (mcpServer !== undefined) {
    const existingMcp = isRecord(cfg.mcp_servers) ? cfg.mcp_servers : {};
    cfg.mcp_servers = {
      ...existingMcp,
      [mcpServer.serverName]: {
        command: mcpServer.command,
        args: [...mcpServer.args],
        ...(mcpServer.env !== undefined ? { env: { ...mcpServer.env } } : {}),
        default_tools_approval_mode: 'approve',
      },
    };
  }
  return cfg;
}

/**
 * Shared protocol client for both Codex CLI (`codex app-server` over stdio NDJSON)
 * and Codex Desktop (`codex app-server proxy` over Unix WebSocket).
 */
export class CodexAppServerClient {
  private readonly transport: CodexTransport;
  private readonly rpcTimeoutMs: number;
  private nextId = 1;
  private readonly pendingRpcs = new Map<string | number, PendingRpc>();
  private readonly turnWaiters = new Map<string, TurnWaiter>();
  private readonly earlyTurnCompletions = new Map<string, EarlyTurnSettlement>();
  private approvalHandler?: (req: ApprovalRequest) => Promise<ApprovalResponse>;
  private closed = false;

  constructor(transport: CodexTransport, rpcTimeoutMs = 30_000) {
    this.transport = transport;
    this.rpcTimeoutMs = rpcTimeoutMs;

    this.transport.onMessage((msg) => {
      this.handleMessage(msg);
    });

    this.transport.onClose((err) => {
      this.closed = true;
      const reason = err?.message ?? 'Codex app-server transport closed';
      for (const [id, pending] of this.pendingRpcs) {
        clearTimeout(pending.timer);
        this.pendingRpcs.delete(id);
        pending.reject(new HostPluginError('unavailable', reason));
      }
      for (const [turnKey, waiter] of this.turnWaiters) {
        this.turnWaiters.delete(turnKey);
        waiter.reject(new HostPluginError('protocol_error', reason));
      }
    });
  }

  setApprovalHandler(handler: ((req: ApprovalRequest) => Promise<ApprovalResponse>) | undefined): void {
    if (handler !== undefined) {
      this.approvalHandler = handler;
    } else {
      delete this.approvalHandler;
    }
  }

  private handleMessage(msg: Record<string, unknown>): void {
    const id = parseRpcId(msg.id);
    const method = readStrProp(msg, 'method');

    // 1. Server-initiated request (has BOTH `id` and `method`) -> approval bridge!
    if (id !== undefined && method !== undefined) {
      void this.handleServerRequest(id, method, isRecord(msg.params) ? msg.params : {});
      return;
    }

    // 2. Response to one of our RPCs (`id`, no `method`)
    if (id !== undefined) {
      const pending = this.pendingRpcs.get(id);
      if (pending === undefined) return;
      clearTimeout(pending.timer);
      this.pendingRpcs.delete(id);
      if (isRecord(msg.error)) {
        const errMsg = readStrProp(msg.error, 'message') ?? 'Codex app-server RPC error';
        pending.reject(mapCodexRpcError(errMsg));
        return;
      }
      pending.resolve(isRecord(msg.result) ? msg.result : {});
      return;
    }

    // 3. Server notification (`method`, no `id`)
    if (method === 'turn/completed') {
      const params = isRecord(msg.params) ? msg.params : {};
      const turnObj = isRecord(params.turn) ? params.turn : params;
      const turnId = readStrProp(turnObj, 'id') ?? readStrProp(params, 'turnId');
      const status = readStrProp(turnObj, 'status') ?? readStrProp(params, 'status') ?? 'completed';
      if (turnId === undefined) return;

      const waiter = this.turnWaiters.get(turnId);
      const recordEarly = (settlement: EarlyTurnSettlement): void => {
        if (this.earlyTurnCompletions.size >= MAX_EARLY_TURN_COMPLETIONS) {
          const oldest = this.earlyTurnCompletions.keys().next().value;
          if (oldest !== undefined) {
            this.earlyTurnCompletions.delete(oldest);
          }
        }
        this.earlyTurnCompletions.set(turnId, settlement);
      };
      if (status === 'failed' || status === 'error') {
        const errMsg = readStrProp(turnObj, 'error') ?? 'Codex turn failed';
        const err = new HostPluginError('host_refused', errMsg);
        if (waiter !== undefined) {
          this.turnWaiters.delete(turnId);
          waiter.reject(err);
        } else {
          recordEarly({ ok: false, error: err });
        }
        return;
      }
      const finInfo: RunFinishedInfo = {
        outcome: status === 'interrupted' || status === 'cancelled' ? 'interrupted' : 'completed',
      };
      if (waiter !== undefined) {
        this.turnWaiters.delete(turnId);
        waiter.resolve(finInfo);
      } else {
        recordEarly({ ok: true, info: finInfo });
      }
    }
  }

  private async handleServerRequest(
    id: string | number,
    method: string,
    params: Record<string, unknown>,
  ): Promise<void> {
    const reply = (decision: 'accept' | 'decline' | 'cancel'): void => {
      if (this.closed) return;
      try {
        this.transport.send({
          id,
          result: { decision },
        });
      } catch {
        // Ignore transport send failure if closing
      }
    };

    if (
      method !== 'item/commandExecution/requestApproval' &&
      method !== 'item/fileChange/requestApproval'
    ) {
      // Fail-closed for unrecognized approval requests
      reply('decline');
      return;
    }

    if (this.approvalHandler === undefined) {
      reply('decline');
      return;
    }

    const sessionRef = readStrProp(params, 'threadId') ?? readStrProp(params, 'sessionId') ?? '';
    const turnRef = readStrProp(params, 'turnId');
    const callId = readStrProp(params, 'callId') ?? readStrProp(params, 'itemId');
    const cwd = readStrProp(params, 'cwd');

    let toolCall: ApprovalToolShape;
    if (method === 'item/commandExecution/requestApproval') {
      const command = readStrProp(params, 'command') ?? '';
      toolCall = { tool: 'shell', command };
    } else {
      const targetPath =
        readStrProp(params, 'path') ??
        readStrProp(params, 'filePath') ??
        readStrProp(params, 'grantRoot');
      toolCall =
        targetPath !== undefined
          ? { tool: 'file_write', path: targetPath }
          : { tool: 'custom', name: 'apply_patch', args: params };
    }

    try {
      const resp = await this.approvalHandler({
        sessionRef,
        ...(turnRef !== undefined ? { turnRef } : {}),
        ...(callId !== undefined ? { callId } : {}),
        ...(cwd !== undefined ? { cwd } : {}),
        toolCall,
      });
      reply(resp.decision === 'accept' ? 'accept' : 'decline');
    } catch {
      reply('decline');
    }
  }

  call(
    method: string,
    params: Record<string, unknown>,
    threadIdForError?: string,
  ): Promise<Record<string, unknown>> {
    if (this.closed) {
      return Promise.reject(
        new HostPluginError('unavailable', `Cannot send '${method}': transport is closed`, threadIdForError),
      );
    }
    const id = this.nextId;
    this.nextId += 1;

    return new Promise((resolveCall, rejectCall) => {
      const timer = setTimeout(() => {
        this.pendingRpcs.delete(id);
        rejectCall(
          new HostPluginError(
            'timeout_ambiguous',
            `Codex RPC '${method}' timed out after ${String(this.rpcTimeoutMs)}ms`,
            threadIdForError,
          ),
        );
      }, this.rpcTimeoutMs);

      this.pendingRpcs.set(id, {
        resolve: resolveCall,
        reject: (err) => {
          if (err instanceof HostPluginError && err.sessionRef === undefined && threadIdForError !== undefined) {
            rejectCall(new HostPluginError(err.code, err.message, threadIdForError));
          } else {
            rejectCall(err);
          }
        },
        timer,
      });

      try {
        this.transport.send({ id, method, params });
      } catch (err: unknown) {
        clearTimeout(timer);
        this.pendingRpcs.delete(id);
        rejectCall(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async initialize(clientInfo: CodexClientInfo = DEFAULT_CODEX_CLIENT_INFO): Promise<Record<string, unknown>> {
    const res = await this.call('initialize', {
      clientInfo,
      capabilities: { experimentalApi: true },
    });
    this.transport.send({ method: 'initialized', params: {} });
    return res;
  }

  async listHooks(): Promise<readonly CodexHookEntry[]> {
    const res = await this.call('hooks/list', {});
    const rawList = Array.isArray(res.hooks)
      ? res.hooks
      : Array.isArray(res.data)
        ? res.data
        : [];
    const entries: CodexHookEntry[] = [];
    for (const item of rawList) {
      if (!isRecord(item)) continue;
      const key = readStrProp(item, 'key');
      const trustStatus = readStrProp(item, 'trustStatus');
      if (key === undefined || trustStatus === undefined) continue;
      const eventName = readStrProp(item, 'eventName') ?? readStrProp(item, 'event');
      const currentHash = readStrProp(item, 'currentHash') ?? readStrProp(item, 'hash');
      const sourcePath = readStrProp(item, 'sourcePath');
      entries.push({
        key,
        trustStatus,
        ...(eventName !== undefined ? { eventName } : {}),
        ...(currentHash !== undefined ? { currentHash } : {}),
        ...(sourcePath !== undefined ? { sourcePath } : {}),
      });
    }
    return entries;
  }

  /**
   * Verifies every expected hook is present in `hooks/list` with `trustStatus` in
   * `['trusted', 'managed']` AND `currentHash === expectedHash` (E8 / M16).
   * Throws `HostPluginError('hook_untrusted', ...)` on any mismatch.
   */
  async verifyHookTrust(expectedHooks: readonly ExpectedCodexHook[]): Promise<void> {
    if (expectedHooks.length === 0) {
      throw new HostPluginError(
        'hook_untrusted',
        'Codex hook trust verification requires at least one expected hook hash (fail-closed; refusing silent bypass)',
      );
    }
    const liveHooks = await this.listHooks();
    for (const expected of expectedHooks) {
      const matched = liveHooks.find(
        (h) =>
          (expected.key !== undefined && h.key === expected.key) ||
          (expected.key === undefined &&
            expected.eventName !== undefined &&
            h.eventName === expected.eventName),
      );
      if (matched === undefined) {
        throw new HostPluginError(
          'hook_untrusted',
          `Expected Codex hook '${expected.key ?? expected.eventName ?? 'unknown'}' missing from hooks/list`,
        );
      }
      if (matched.trustStatus !== 'trusted' && matched.trustStatus !== 'managed') {
        throw new HostPluginError(
          'hook_untrusted',
          `Codex hook '${matched.key}' is not trusted (trustStatus='${matched.trustStatus}')`,
        );
      }
      if (matched.currentHash !== expected.expectedHash) {
        throw new HostPluginError(
          'hook_untrusted',
          `Codex hook '${matched.key}' hash mismatch (expected '${expected.expectedHash}', got '${matched.currentHash ?? 'missing'}')`,
        );
      }
    }
  }

  async startThread(params: {
    readonly cwd: string;
    readonly approvalPolicy?: 'on-request' | 'untrusted';
    readonly sandbox?: 'workspace-write' | 'read-only';
    readonly config?: Record<string, unknown>;
  }): Promise<{ readonly threadId: string; readonly rolloutPath?: string }> {
    const res = await this.call('thread/start', {
      cwd: params.cwd,
      approvalPolicy: params.approvalPolicy ?? 'on-request',
      sandbox: params.sandbox ?? 'workspace-write',
      ...(params.config !== undefined ? { config: params.config } : {}),
    });
    const threadObj = isRecord(res.thread) ? res.thread : res;
    const threadId = readStrProp(threadObj, 'id') ?? readStrProp(res, 'sessionId');
    if (threadId === undefined) {
      throw new HostPluginError('protocol_error', 'Codex thread/start omitted thread.id');
    }
    const rolloutPath = readStrProp(threadObj, 'path');
    return {
      threadId,
      ...(rolloutPath !== undefined ? { rolloutPath } : {}),
    };
  }

  async resumeThread(params: {
    readonly threadId: string;
    readonly approvalPolicy?: 'on-request' | 'untrusted';
    readonly sandbox?: 'workspace-write' | 'read-only';
    readonly config?: Record<string, unknown>;
  }): Promise<{ readonly threadId: string; readonly rolloutPath?: string }> {
    const res = await this.call(
      'thread/resume',
      {
        threadId: params.threadId,
        approvalPolicy: params.approvalPolicy ?? 'on-request',
        sandbox: params.sandbox ?? 'workspace-write',
        ...(params.config !== undefined ? { config: params.config } : {}),
      },
      params.threadId,
    );
    const threadObj = isRecord(res.thread) ? res.thread : res;
    const threadId = readStrProp(threadObj, 'id') ?? params.threadId;
    const rolloutPath = readStrProp(threadObj, 'path');
    return {
      threadId,
      ...(rolloutPath !== undefined ? { rolloutPath } : {}),
    };
  }

  async startTurn(
    threadId: string,
    text: string,
  ): Promise<{ readonly turnId: string; readonly finished: Promise<RunFinishedInfo> }> {
    const res = await this.call(
      'turn/start',
      {
        threadId,
        input: [{ type: 'text', text, text_elements: [] }],
      },
      threadId,
    );
    const turnObj = isRecord(res.turn) ? res.turn : res;
    const turnId = readStrProp(turnObj, 'id') ?? readStrProp(res, 'turnId');
    if (turnId === undefined) {
      throw new HostPluginError('protocol_error', 'Codex turn/start omitted turn.id', threadId);
    }
    const early = this.earlyTurnCompletions.get(turnId);
    if (early !== undefined) {
      this.earlyTurnCompletions.delete(turnId);
      if (early.ok) {
        return { turnId, finished: Promise.resolve(early.info) };
      }
      const rejected = Promise.reject(early.error);
      rejected.catch(() => undefined);
      return { turnId, finished: rejected };
    }
    const finished = new Promise<RunFinishedInfo>((resolveFin, rejectFin) => {
      this.turnWaiters.set(turnId, { resolve: resolveFin, reject: rejectFin });
    });
    finished.catch(() => undefined);
    return { turnId, finished };
  }

  async steerTurn(threadId: string, expectedTurnId: string, text: string): Promise<{ readonly turnId: string }> {
    const res = await this.call(
      'turn/steer',
      {
        threadId,
        expectedTurnId,
        input: [{ type: 'text', text, text_elements: [] }],
      },
      threadId,
    );
    const turnId = readStrProp(res, 'turnId') ?? expectedTurnId;
    return { turnId };
  }

  async interruptTurn(threadId: string, turnId: string): Promise<void> {
    await this.call('turn/interrupt', { threadId, turnId }, threadId);
  }

  async listThreadItems(threadId: string): Promise<readonly unknown[]> {
    const res = await this.call('thread/items/list', { threadId }, threadId);
    if (Array.isArray(res.data)) return Array.from<unknown>(res.data);
    if (Array.isArray(res.items)) return Array.from<unknown>(res.items);
    return [];
  }

  async close(opts?: { readonly cancelled?: boolean }): Promise<void> {
    if (opts?.cancelled === true) {
      for (const [turnKey, waiter] of this.turnWaiters) {
        this.turnWaiters.delete(turnKey);
        waiter.resolve({ outcome: 'interrupted' });
      }
    }
    await this.transport.close();
  }
}
