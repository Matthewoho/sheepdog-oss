import { createConnection, type Socket } from 'node:net';
import { join, resolve } from 'node:path';
import { NdjsonLineReader } from './ndjson.js';
import {
  ActionExecuteResultSchema,
  AudienceInvalidateResultSchema,
  AudienceUpsertResultSchema,
  ControlSubmitResultSchema,
  EventsReadResultSchema,
  GateAckRulesResultSchema,
  GateObligationUpdateResultSchema,
  GateReceiptResultSchema,
  GateStopResultSchema,
  GateToolCallResultSchema,
  HealthResultSchema,
  HelloResultSchema,
  IpcResponseSchema,
  NoticeSubmitResultSchema,
  OutboxAckResultSchema,
  OutboxClaimResultSchema,
  OutboxFailResultSchema,
  OutboxInspectResultSchema,
  OutboxListResultSchema,
  OutboxMarkShadowSuppressedResultSchema,
  OutboxOpenEpochResultSchema,
  OutboxResolveAmbiguousResultSchema,
  QueryContextResultSchema,
  QueryDutyResultSchema,
  QueryItemResultSchema,
  QueryObligationResultSchema,
  QuerySignalBodyResultSchema,
  QueryStateResultSchema,
  SaySubmitResultSchema,
  SignalBodyResultSchema,
  SignalGetResultSchema,
  SubmitResultSchema,
  SubmittedCommandEnvelopeSchema,
  TokenMintEphemeralLambResultSchema,
  WebIssueBootstrapLinkResultSchema,
  WebRedeemBootstrapCodeResultSchema,
  WebRegisterEndpointResultSchema,
  hasDuplicateJsonKeys,
  validateSocketPath,
  type ActionExecuteParams,
  type ActionExecuteResult,
  type AudienceInvalidateResult,
  type AudienceUpsertParams,
  type AudienceUpsertResult,
  type ControlSubmitParams,
  type ControlSubmitResult,
  type EventsReadResult,
  type GateAckRulesParams,
  type GateAckRulesResult,
  type GateObligationUpdateParams,
  type GateObligationUpdateResult,
  type GateReceiptParams,
  type GateReceiptResult,
  type GateStopParams,
  type GateStopResult,
  type GateToolCallParams,
  type GateToolCallResult,
  type HealthResult,
  type IpcErrorCode,
  type NoticeSubmitParams,
  type NoticeSubmitResult,
  type OutboxAckParams,
  type OutboxAckResult,
  type OutboxClaimParams,
  type OutboxClaimResult,
  type OutboxFailParams,
  type OutboxFailResult,
  type OutboxInspectParams,
  type OutboxInspectResult,
  type OutboxListResult,
  type OutboxMarkShadowSuppressedParams,
  type OutboxMarkShadowSuppressedResult,
  type OutboxOpenEpochParams,
  type OutboxOpenEpochResult,
  type OutboxResolveAmbiguousParams,
  type OutboxResolveAmbiguousResult,
  type QueryContextParams,
  type QueryContextResult,
  type QueryDutyResult,
  type QueryItemResult,
  type QueryObligationResult,
  type QuerySignalBodyParams,
  type QuerySignalBodyResult,
  type QueryStateResult,
  type SaySubmitParams,
  type SaySubmitResult,
  type SignalBodyResult,
  type SignalGetResult,
  type SubmitResult,
  type TokenMintEphemeralLambParams,
  type TokenMintEphemeralLambResult,
  type WebIssueBootstrapLinkParams,
  type WebIssueBootstrapLinkResult,
  type WebRedeemBootstrapCodeParams,
  type WebRedeemBootstrapCodeResult,
  type WebRegisterEndpointParams,
  type WebRegisterEndpointResult,
} from './protocol.js';

export interface SubmittedCommandInput {
  readonly id: string;
  readonly type: string;
  readonly actor: string;
  readonly expectedRev?: number;
  readonly payload: unknown;
}

export interface ConnectOptions {
  readonly dataDir: string;
  readonly token?: string;
}

/** Error returned by the daemon IPC layer (separate from kernel command `Rejection`). */
export class SheepdogRpcError extends Error {
  readonly code: IpcErrorCode;

  constructor(code: IpcErrorCode, message: string) {
    super(message);
    this.name = 'SheepdogRpcError';
    this.code = code;
  }
}

interface PendingRpc {
  readonly resolve: (result: unknown) => void;
  readonly reject: (err: Error) => void;
}

function asError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}

export function prepareSubmittedCommand(
  commandOrRaw: SubmittedCommandInput | { readonly raw: string | Uint8Array },
): { readonly id: string; readonly type: string; readonly rawCommandText: string } {
  let rawCommandText: string;
  if ('raw' in commandOrRaw) {
    rawCommandText =
      typeof commandOrRaw.raw === 'string'
        ? commandOrRaw.raw
        : Buffer.from(commandOrRaw.raw).toString('utf8');
    if (hasDuplicateJsonKeys(rawCommandText)) {
      throw new Error('Command JSON is invalid or contains duplicate object keys');
    }
  } else {
    rawCommandText = JSON.stringify(commandOrRaw);
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawCommandText);
  } catch (err) {
    throw new Error(`Invalid command JSON: ${asError(err).message}`);
  }

  const envelope = SubmittedCommandEnvelopeSchema.safeParse(parsedJson);
  if (!envelope.success) {
    throw new Error(
      `Invalid submitted command envelope: ${envelope.error.issues[0]?.message ?? 'invalid'}`,
    );
  }

  return {
    id: envelope.data.id,
    type: envelope.data.type,
    rawCommandText,
  };
}

/** Persistent NDJSON-over-Unix-socket connection supporting pipelined requests. */
export class SheepdogConnection {
  private readonly socket: Socket;
  private readonly reader = new NdjsonLineReader();
  private readonly pending = new Map<string, PendingRpc>();
  private nextReqNum = 1;
  private closed = false;
  private closeError: Error | null = null;
  private readonly closedWaiters: Array<() => void> = [];

  constructor(socket: Socket) {
    this.socket = socket;
    socket.setNoDelay(true);

    socket.on('data', (chunk: Buffer) => {
      let lines: string[];
      try {
        lines = this.reader.push(chunk);
      } catch (err) {
        this.failAll(asError(err));
        this.socket.destroy();
        return;
      }

      for (const line of lines) {
        if (line.trim().length === 0) {
          continue;
        }
        let parsedJson: unknown;
        try {
          parsedJson = JSON.parse(line);
        } catch (err) {
          this.failAll(new Error(`Malformed JSON response from daemon: ${asError(err).message}`));
          this.socket.destroy();
          return;
        }
        const parsedResp = IpcResponseSchema.safeParse(parsedJson);
        if (!parsedResp.success) {
          this.failAll(new Error('Invalid IPC response shape from daemon'));
          this.socket.destroy();
          return;
        }
        const resp = parsedResp.data;
        const waiter = this.pending.get(resp.id);
        if (waiter === undefined) {
          continue;
        }
        this.pending.delete(resp.id);
        if (resp.ok) {
          waiter.resolve(resp.result);
        } else {
          waiter.reject(new SheepdogRpcError(resp.error.code, resp.error.message));
        }
      }
    });

    socket.on('error', (err: Error) => {
      this.failAll(err);
    });

    socket.on('close', () => {
      this.closed = true;
      this.failAll(this.closeError ?? new Error('Unix socket connection closed'));
      while (this.closedWaiters.length > 0) {
        const resolve = this.closedWaiters.pop();
        resolve?.();
      }
    });
  }

  private failAll(err: Error): void {
    if (this.closeError === null) {
      this.closeError = err;
    }
    for (const [id, waiter] of this.pending.entries()) {
      this.pending.delete(id);
      waiter.reject(err);
    }
  }

  private nextId(): string {
    const id = `req-${String(this.nextReqNum)}`;
    this.nextReqNum += 1;
    return id;
  }

  private sendRawLine(reqId: string, line: string): Promise<unknown> {
    if (this.closed || this.socket.destroyed || this.socket.writableEnded) {
      return Promise.reject(this.closeError ?? new Error('Connection is closed'));
    }
    return new Promise((resolve, reject) => {
      this.pending.set(reqId, { resolve, reject });
      this.socket.write(line, (writeErr) => {
        if (writeErr !== undefined && writeErr !== null) {
          const waiter = this.pending.get(reqId);
          if (waiter !== undefined) {
            this.pending.delete(reqId);
            waiter.reject(writeErr);
          }
        }
      });
    });
  }

  private call(
    method: string,
    params: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<unknown> {
    const reqId = this.nextId();
    const line = `${JSON.stringify({ id: reqId, method, params })}\n`;
    const basePromise = this.sendRawLine(reqId, line);
    if (timeoutMs === undefined) {
      return basePromise;
    }
    return new Promise((resolveCall, rejectCall) => {
      const timer = setTimeout(() => {
        const waiter = this.pending.get(reqId);
        if (waiter !== undefined) {
          this.pending.delete(reqId);
          rejectCall(new Error(`IPC method '${method}' timed out after ${String(timeoutMs)}ms`));
        }
      }, timeoutMs);
      basePromise.then(
        (val) => {
          clearTimeout(timer);
          resolveCall(val);
        },
        (err: unknown) => {
          clearTimeout(timer);
          rejectCall(asError(err));
        },
      );
    });
  }

  /** Sends an unauthenticated or raw line (useful for testing protocol validation). */
  sendArbitraryLine(lineWithoutNewline: string): void {
    this.socket.write(`${lineWithoutNewline}\n`);
  }

  async hello(token: string): Promise<{ readonly principal: string }> {
    const raw = await this.call('hello', { token });
    return HelloResultSchema.parse(raw);
  }

  async health(): Promise<HealthResult> {
    const raw = await this.call('health', {});
    return HealthResultSchema.parse(raw);
  }

  async submit(
    commandOrRaw: SubmittedCommandInput | { readonly raw: string | Uint8Array },
  ): Promise<SubmitResult> {
    const prepared = prepareSubmittedCommand(commandOrRaw);
    const reqId = this.nextId();
    const line = `{"id":${JSON.stringify(reqId)},"method":"submit","params":{"command":${prepared.rawCommandText}}}\n`;
    const raw = await this.sendRawLine(reqId, line);
    return SubmitResultSchema.parse(raw);
  }

  async commandResult(id: string): Promise<SubmitResult> {
    const raw = await this.call('command.result', { id });
    return SubmitResultSchema.parse(raw);
  }

  async readEvents(
    afterSeq: number,
    limit: number,
    waitMs?: number,
  ): Promise<EventsReadResult> {
    const params: Record<string, unknown> = { afterSeq, limit };
    if (waitMs !== undefined) {
      params.waitMs = waitMs;
    }
    const raw = await this.call('events.read', params);
    return EventsReadResultSchema.parse(raw);
  }

  async queryItem(id: string): Promise<QueryItemResult> {
    const raw = await this.call('query.item', { id });
    return QueryItemResultSchema.parse(raw);
  }

  async queryObligation(id: string): Promise<QueryObligationResult> {
    const raw = await this.call('query.obligation', { id });
    return QueryObligationResultSchema.parse(raw);
  }

  async queryState(): Promise<QueryStateResult> {
    const raw = await this.call('query.state', {});
    return QueryStateResultSchema.parse(raw);
  }

  async signalIngest(
    commandOrRaw: SubmittedCommandInput | { readonly raw: string | Uint8Array },
    body?: string,
  ): Promise<SubmitResult> {
    const prepared = prepareSubmittedCommand(commandOrRaw);
    const reqId = this.nextId();
    const line =
      body === undefined
        ? `{"id":${JSON.stringify(reqId)},"method":"signal.ingest","params":{"command":${prepared.rawCommandText}}}\n`
        : `{"id":${JSON.stringify(reqId)},"method":"signal.ingest","params":{"command":${prepared.rawCommandText},"body":${JSON.stringify(body)}}}\n`;
    const raw = await this.sendRawLine(reqId, line);
    return SubmitResultSchema.parse(raw);
  }

  async signalGet(signalId: string): Promise<SignalGetResult> {
    const raw = await this.call('signal.get', { signalId });
    return SignalGetResultSchema.parse(raw);
  }

  async signalBody(signalId: string, rev?: number): Promise<SignalBodyResult> {
    const params: Record<string, unknown> = { signalId };
    if (rev !== undefined) {
      params.rev = rev;
    }
    const raw = await this.call('signal.body', params);
    return SignalBodyResultSchema.parse(raw);
  }

  async gateToolCall(params: GateToolCallParams, timeoutMs?: number): Promise<GateToolCallResult> {
    const raw = await this.call('gate.toolCall', { ...params }, timeoutMs);
    return GateToolCallResultSchema.parse(raw);
  }

  async gateStop(params: GateStopParams, timeoutMs?: number): Promise<GateStopResult> {
    const raw = await this.call('gate.stop', { ...params }, timeoutMs);
    return GateStopResultSchema.parse(raw);
  }

  async gateReceipt(params: GateReceiptParams, timeoutMs?: number): Promise<GateReceiptResult> {
    const raw = await this.call('gate.receipt', { ...params }, timeoutMs);
    return GateReceiptResultSchema.parse(raw);
  }

  async gateAckRules(
    params: GateAckRulesParams,
    timeoutMs?: number,
  ): Promise<GateAckRulesResult> {
    const raw = await this.call('gate.ackRules', { ...params }, timeoutMs);
    return GateAckRulesResultSchema.parse(raw);
  }

  async gateObligationUpdate(
    params: GateObligationUpdateParams,
    timeoutMs?: number,
  ): Promise<GateObligationUpdateResult> {
    const raw = await this.call('gate.obligationUpdate', { ...params }, timeoutMs);
    return GateObligationUpdateResultSchema.parse(raw);
  }

  async saySubmit(params: SaySubmitParams, timeoutMs?: number): Promise<SaySubmitResult> {
    const raw = await this.call('say.submit', { ...params }, timeoutMs);
    return SaySubmitResultSchema.parse(raw);
  }

  async queryContext(params: QueryContextParams = {}, timeoutMs?: number): Promise<QueryContextResult> {
    const raw = await this.call('query.context', { ...params }, timeoutMs);
    return QueryContextResultSchema.parse(raw);
  }

  async querySignalBody(
    params: QuerySignalBodyParams,
    timeoutMs?: number,
  ): Promise<QuerySignalBodyResult> {
    const raw = await this.call('query.signalBody', { ...params }, timeoutMs);
    return QuerySignalBodyResultSchema.parse(raw);
  }

  async outboxList(limit?: number, timeoutMs?: number): Promise<OutboxListResult> {
    const params: Record<string, unknown> = {};
    if (limit !== undefined) {
      params.limit = limit;
    }
    const raw = await this.call('outbox.list', params, timeoutMs);
    return OutboxListResultSchema.parse(raw);
  }

  async outboxOpenEpoch(
    params: OutboxOpenEpochParams,
    timeoutMs?: number,
  ): Promise<OutboxOpenEpochResult> {
    const raw = await this.call('outbox.openEpoch', { ...params }, timeoutMs);
    return OutboxOpenEpochResultSchema.parse(raw);
  }

  async outboxClaim(
    params: OutboxClaimParams,
    timeoutMs?: number,
  ): Promise<OutboxClaimResult> {
    const raw = await this.call('outbox.claim', { ...params }, timeoutMs);
    return OutboxClaimResultSchema.parse(raw);
  }

  async outboxAck(params: OutboxAckParams, timeoutMs?: number): Promise<OutboxAckResult> {
    const raw = await this.call('outbox.ack', { ...params }, timeoutMs);
    return OutboxAckResultSchema.parse(raw);
  }

  async outboxFail(params: OutboxFailParams, timeoutMs?: number): Promise<OutboxFailResult> {
    const raw = await this.call('outbox.fail', { ...params }, timeoutMs);
    return OutboxFailResultSchema.parse(raw);
  }

  async outboxMarkShadowSuppressed(
    params: OutboxMarkShadowSuppressedParams,
    timeoutMs?: number,
  ): Promise<OutboxMarkShadowSuppressedResult> {
    const raw = await this.call('outbox.markShadowSuppressed', { ...params }, timeoutMs);
    return OutboxMarkShadowSuppressedResultSchema.parse(raw);
  }

  async outboxResolveAmbiguous(
    params: OutboxResolveAmbiguousParams,
    timeoutMs?: number,
  ): Promise<OutboxResolveAmbiguousResult> {
    const raw = await this.call('outbox.resolveAmbiguous', { ...params }, timeoutMs);
    return OutboxResolveAmbiguousResultSchema.parse(raw);
  }

  async outboxInspect(
    params: OutboxInspectParams = {},
    timeoutMs?: number,
  ): Promise<OutboxInspectResult> {
    const raw = await this.call('outbox.inspect', { ...params }, timeoutMs);
    return OutboxInspectResultSchema.parse(raw);
  }

  async audienceUpsert(
    params: AudienceUpsertParams,
    timeoutMs?: number,
  ): Promise<AudienceUpsertResult> {
    const raw = await this.call('audience.upsert', { ...params }, timeoutMs);
    return AudienceUpsertResultSchema.parse(raw);
  }

  async audienceInvalidate(
    channelId: string,
    observedAt?: number,
    timeoutMs?: number,
  ): Promise<AudienceInvalidateResult> {
    const raw = await this.call(
      'audience.invalidate',
      {
        channelId,
        ...(observedAt !== undefined ? { observedAt } : {}),
      },
      timeoutMs,
    );
    return AudienceInvalidateResultSchema.parse(raw);
  }

  async actionExecute(
    params: ActionExecuteParams,
    timeoutMs?: number,
  ): Promise<ActionExecuteResult> {
    const raw = await this.call('action.execute', { ...params }, timeoutMs);
    return ActionExecuteResultSchema.parse(raw);
  }

  async noticeSubmit(
    params: NoticeSubmitParams,
    timeoutMs?: number,
  ): Promise<NoticeSubmitResult> {
    const raw = await this.call('notice.submit', { ...params }, timeoutMs);
    return NoticeSubmitResultSchema.parse(raw);
  }

  async controlSubmit(
    params: ControlSubmitParams,
    timeoutMs?: number,
  ): Promise<ControlSubmitResult> {
    const raw = await this.call('control.submit', { ...params }, timeoutMs);
    return ControlSubmitResultSchema.parse(raw);
  }

  async queryDuty(timeoutMs?: number): Promise<QueryDutyResult> {
    const raw = await this.call('query.duty', {}, timeoutMs);
    return QueryDutyResultSchema.parse(raw);
  }

  async mintEphemeralLamb(
    params: TokenMintEphemeralLambParams,
    timeoutMs?: number,
  ): Promise<TokenMintEphemeralLambResult> {
    const raw = await this.call('token.mintEphemeralLamb', { ...params }, timeoutMs);
    return TokenMintEphemeralLambResultSchema.parse(raw);
  }

  async webRegisterEndpoint(
    params: WebRegisterEndpointParams,
    timeoutMs?: number,
  ): Promise<WebRegisterEndpointResult> {
    const raw = await this.call('web.registerEndpoint', { ...params }, timeoutMs);
    return WebRegisterEndpointResultSchema.parse(raw);
  }

  async webIssueBootstrapLink(
    params: WebIssueBootstrapLinkParams = {},
    timeoutMs?: number,
  ): Promise<WebIssueBootstrapLinkResult> {
    const raw = await this.call('web.issueBootstrapLink', { ...params }, timeoutMs);
    return WebIssueBootstrapLinkResultSchema.parse(raw);
  }

  async webRedeemBootstrapCode(
    params: WebRedeemBootstrapCodeParams,
    timeoutMs?: number,
  ): Promise<WebRedeemBootstrapCodeResult> {
    const raw = await this.call('web.redeemBootstrapCode', { ...params }, timeoutMs);
    return WebRedeemBootstrapCodeResultSchema.parse(raw);
  }

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    await new Promise<void>((resolve) => {
      this.closedWaiters.push(resolve);
      this.socket.end(() => {
        if (!this.closed) {
          this.socket.destroy();
        }
      });
    });
  }
}

export function connectSocket(dataDir: string): Promise<SheepdogConnection> {
  if (typeof dataDir !== 'string' || dataDir.trim().length === 0) {
    return Promise.reject(new Error('dataDir is required and has no default'));
  }
  const sockPath = join(resolve(dataDir), 'sock');
  validateSocketPath(sockPath);

  return new Promise((resolveConn, rejectConn) => {
    const socket = createConnection(sockPath);
    let settled = false;

    const onError = (err: Error): void => {
      if (!settled) {
        settled = true;
        socket.removeAllListeners();
        socket.destroy();
        rejectConn(err);
      }
    };

    const onConnect = (): void => {
      if (!settled) {
        settled = true;
        socket.removeAllListeners('error');
        socket.removeAllListeners('connect');
        resolveConn(new SheepdogConnection(socket));
      }
    };

    socket.once('error', onError);
    socket.once('connect', onConnect);
  });
}

/** Opens a Unix socket connection and optionally runs `hello` authentication. */
export async function connectDaemon(options: ConnectOptions): Promise<{
  readonly connection: SheepdogConnection;
  readonly principal: string | null;
}> {
  const connection = await connectSocket(options.dataDir);
  if (options.token === undefined) {
    return { connection, principal: null };
  }
  try {
    const { principal } = await connection.hello(options.token);
    return { connection, principal };
  } catch (err) {
    await connection.close().catch(() => undefined);
    throw err;
  }
}
