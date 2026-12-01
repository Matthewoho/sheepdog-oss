import {
  SheepdogConnection,
  SheepdogRpcError,
  connectDaemon,
  connectSocket,
  prepareSubmittedCommand,
  type SubmittedCommandInput,
} from './connection.js';
import type {
  ActionExecuteParams,
  ActionExecuteResult,
  AudienceInvalidateResult,
  AudienceUpsertParams,
  AudienceUpsertResult,
  ControlSubmitParams,
  ControlSubmitResult,
  EventsReadResult,
  GateAckRulesParams,
  GateAckRulesResult,
  GateObligationUpdateParams,
  GateObligationUpdateResult,
  GateReceiptParams,
  GateReceiptResult,
  GateStopParams,
  GateStopResult,
  GateToolCallParams,
  GateToolCallResult,
  HealthResult,
  NoticeSubmitParams,
  NoticeSubmitResult,
  OutboxAckParams,
  OutboxAckResult,
  OutboxClaimParams,
  OutboxClaimResult,
  OutboxFailParams,
  OutboxFailResult,
  OutboxInspectParams,
  OutboxInspectResult,
  OutboxListResult,
  OutboxMarkShadowSuppressedParams,
  OutboxMarkShadowSuppressedResult,
  OutboxOpenEpochParams,
  OutboxOpenEpochResult,
  OutboxResolveAmbiguousParams,
  OutboxResolveAmbiguousResult,
  QueryContextParams,
  QueryContextResult,
  QueryDutyResult,
  QueryItemResult,
  QueryObligationResult,
  QuerySignalBodyParams,
  QuerySignalBodyResult,
  QueryStateResult,
  SaySubmitParams,
  SaySubmitResult,
  SignalBodyResult,
  SignalGetResult,
  SubmitResult,
  TokenMintEphemeralLambParams,
  TokenMintEphemeralLambResult,
  WebIssueBootstrapLinkParams,
  WebIssueBootstrapLinkResult,
  WebRedeemBootstrapCodeParams,
  WebRedeemBootstrapCodeResult,
  WebRegisterEndpointParams,
  WebRegisterEndpointResult,
} from './protocol.js';
import { enqueueCommandToDisk, type QueuedSubmitResult } from './queue-writer.js';

export interface UnknownSubmitResult {
  readonly unknown: true;
  readonly id: string;
}

export type ClientSubmitResult = SubmitResult | QueuedSubmitResult | UnknownSubmitResult;

export interface SheepdogClientOptions {
  readonly dataDir: string;
  readonly token: string;
  readonly clock?: () => number;
}

function getErrnoCode(err: unknown): string | undefined {
  if (err !== null && typeof err === 'object' && 'code' in err && typeof err.code === 'string') {
    return err.code;
  }
  return undefined;
}

function isSocketUnavailableError(err: unknown): boolean {
  const code = getErrnoCode(err);
  return (
    code === 'ENOENT' ||
    code === 'ECONNREFUSED' ||
    code === 'ECONNRESET' ||
    code === 'EPIPE' ||
    code === 'ENOTSOCK'
  );
}

/** Client for `@sheepdog/daemon` with automatic offline disk queue fallback. */
export class SheepdogClient {
  readonly dataDir: string;
  private readonly token: string;
  private readonly clock: () => number;

  constructor(options: SheepdogClientOptions) {
    if (typeof options.dataDir !== 'string' || options.dataDir.trim().length === 0) {
      throw new Error('dataDir is required and has no default');
    }
    if (typeof options.token !== 'string' || options.token.trim().length === 0) {
      throw new Error('token is required');
    }
    this.dataDir = options.dataDir;
    this.token = options.token;
    this.clock = options.clock ?? (() => Date.now());
  }

  /**
   * Submits a command to the running daemon.
   * - If the daemon cannot be reached, drops before `hello` finishes, or replies `shutting_down`, writes to `<dataDir>/queue/`.
   * - If the connection drops while awaiting the `submit` reply after `hello`, returns `{ unknown: true, id }`.
   */
  async submit(
    commandOrRaw: SubmittedCommandInput | { readonly raw: string | Uint8Array },
  ): Promise<ClientSubmitResult> {
    const prepared = prepareSubmittedCommand(commandOrRaw);
    if (prepared.type === 'signal.record' || prepared.type === 'signal.revise') {
      throw new Error(`${prepared.type} carries body metadata and must use signalIngest, not submit`);
    }
    const enqueueLocally = (): QueuedSubmitResult =>
      enqueueCommandToDisk({
        dataDir: this.dataDir,
        token: this.token,
        commandId: prepared.id,
        rawCommandText: prepared.rawCommandText,
        queuedAt: this.clock(),
      });

    let connection: SheepdogConnection;
    try {
      connection = await connectSocket(this.dataDir);
    } catch (err) {
      if (isSocketUnavailableError(err)) {
        return enqueueLocally();
      }
      throw err;
    }

    try {
      try {
        await connection.hello(this.token);
      } catch (err) {
        if (err instanceof SheepdogRpcError && err.code !== 'shutting_down') {
          throw err;
        }
        return enqueueLocally();
      }

      try {
        return await connection.submit({ raw: prepared.rawCommandText });
      } catch (err) {
        if (err instanceof SheepdogRpcError) {
          if (err.code === 'shutting_down') {
            return enqueueLocally();
          }
          throw err;
        }
        return {
          unknown: true,
          id: prepared.id,
        };
      }
    } finally {
      await connection.close().catch(() => undefined);
    }
  }

  async connect(): Promise<{ readonly connection: SheepdogConnection; readonly principal: string }> {
    const { connection, principal } = await connectDaemon({
      dataDir: this.dataDir,
      token: this.token,
    });
    if (principal === null) {
      await connection.close();
      throw new Error('Unexpected missing principal after authentication');
    }
    return { connection, principal };
  }

  async health(): Promise<HealthResult> {
    const conn = await connectSocket(this.dataDir);
    try {
      return await conn.health();
    } finally {
      await conn.close().catch(() => undefined);
    }
  }

  async commandResult(id: string): Promise<SubmitResult> {
    const { connection } = await this.connect();
    try {
      return await connection.commandResult(id);
    } finally {
      await connection.close().catch(() => undefined);
    }
  }

  async readEvents(
    afterSeq: number,
    limit: number,
    waitMs?: number,
  ): Promise<EventsReadResult> {
    const { connection } = await this.connect();
    try {
      return await connection.readEvents(afterSeq, limit, waitMs);
    } finally {
      await connection.close().catch(() => undefined);
    }
  }

  async queryItem(id: string): Promise<QueryItemResult> {
    const { connection } = await this.connect();
    try {
      return await connection.queryItem(id);
    } finally {
      await connection.close().catch(() => undefined);
    }
  }

  async queryObligation(id: string): Promise<QueryObligationResult> {
    const { connection } = await this.connect();
    try {
      return await connection.queryObligation(id);
    } finally {
      await connection.close().catch(() => undefined);
    }
  }

  async queryState(): Promise<QueryStateResult> {
    const { connection } = await this.connect();
    try {
      return await connection.queryState();
    } finally {
      await connection.close().catch(() => undefined);
    }
  }

  /**
   * Ingests a `signal.record` or `signal.revise` command with optional plaintext body.
   * Never writes signal bodies to the offline `<dataDir>/queue/` directory.
   */
  async signalIngest(
    commandOrRaw: SubmittedCommandInput | { readonly raw: string | Uint8Array },
    body?: string,
  ): Promise<SubmitResult | UnknownSubmitResult> {
    const prepared = prepareSubmittedCommand(commandOrRaw);
    const { connection } = await this.connect();
    try {
      try {
        return await connection.signalIngest({ raw: prepared.rawCommandText }, body);
      } catch (err) {
        if (err instanceof SheepdogRpcError) {
          throw err;
        }
        return {
          unknown: true,
          id: prepared.id,
        };
      }
    } finally {
      await connection.close().catch(() => undefined);
    }
  }

  async signalGet(signalId: string): Promise<SignalGetResult> {
    const { connection } = await this.connect();
    try {
      return await connection.signalGet(signalId);
    } finally {
      await connection.close().catch(() => undefined);
    }
  }

  async signalBody(signalId: string, rev?: number): Promise<SignalBodyResult> {
    const { connection } = await this.connect();
    try {
      return await connection.signalBody(signalId, rev);
    } finally {
      await connection.close().catch(() => undefined);
    }
  }

  async gateToolCall(params: GateToolCallParams, timeoutMs?: number): Promise<GateToolCallResult> {
    const { connection } = await this.connect();
    try {
      return await connection.gateToolCall(params, timeoutMs);
    } finally {
      await connection.close().catch(() => undefined);
    }
  }

  async gateStop(params: GateStopParams, timeoutMs?: number): Promise<GateStopResult> {
    const { connection } = await this.connect();
    try {
      return await connection.gateStop(params, timeoutMs);
    } finally {
      await connection.close().catch(() => undefined);
    }
  }

  async gateReceipt(params: GateReceiptParams, timeoutMs?: number): Promise<GateReceiptResult> {
    const { connection } = await this.connect();
    try {
      return await connection.gateReceipt(params, timeoutMs);
    } finally {
      await connection.close().catch(() => undefined);
    }
  }

  async gateAckRules(
    params: GateAckRulesParams,
    timeoutMs?: number,
  ): Promise<GateAckRulesResult> {
    const { connection } = await this.connect();
    try {
      return await connection.gateAckRules(params, timeoutMs);
    } finally {
      await connection.close().catch(() => undefined);
    }
  }

  async gateObligationUpdate(
    params: GateObligationUpdateParams,
    timeoutMs?: number,
  ): Promise<GateObligationUpdateResult> {
    const { connection } = await this.connect();
    try {
      return await connection.gateObligationUpdate(params, timeoutMs);
    } finally {
      await connection.close().catch(() => undefined);
    }
  }

  async saySubmit(params: SaySubmitParams, timeoutMs?: number): Promise<SaySubmitResult> {
    const { connection } = await this.connect();
    try {
      return await connection.saySubmit(params, timeoutMs);
    } finally {
      await connection.close().catch(() => undefined);
    }
  }

  async queryContext(
    params: QueryContextParams = {},
    timeoutMs?: number,
  ): Promise<QueryContextResult> {
    const { connection } = await this.connect();
    try {
      return await connection.queryContext(params, timeoutMs);
    } finally {
      await connection.close().catch(() => undefined);
    }
  }

  async querySignalBody(
    params: QuerySignalBodyParams,
    timeoutMs?: number,
  ): Promise<QuerySignalBodyResult> {
    const { connection } = await this.connect();
    try {
      return await connection.querySignalBody(params, timeoutMs);
    } finally {
      await connection.close().catch(() => undefined);
    }
  }

  async outboxList(limit?: number, timeoutMs?: number): Promise<OutboxListResult> {
    const { connection } = await this.connect();
    try {
      return await connection.outboxList(limit, timeoutMs);
    } finally {
      await connection.close().catch(() => undefined);
    }
  }

  async outboxOpenEpoch(
    params: OutboxOpenEpochParams,
    timeoutMs?: number,
  ): Promise<OutboxOpenEpochResult> {
    const { connection } = await this.connect();
    try {
      return await connection.outboxOpenEpoch(params, timeoutMs);
    } finally {
      await connection.close().catch(() => undefined);
    }
  }

  async outboxClaim(
    params: OutboxClaimParams,
    timeoutMs?: number,
  ): Promise<OutboxClaimResult> {
    const { connection } = await this.connect();
    try {
      return await connection.outboxClaim(params, timeoutMs);
    } finally {
      await connection.close().catch(() => undefined);
    }
  }

  async outboxAck(params: OutboxAckParams, timeoutMs?: number): Promise<OutboxAckResult> {
    const { connection } = await this.connect();
    try {
      return await connection.outboxAck(params, timeoutMs);
    } finally {
      await connection.close().catch(() => undefined);
    }
  }

  async outboxFail(params: OutboxFailParams, timeoutMs?: number): Promise<OutboxFailResult> {
    const { connection } = await this.connect();
    try {
      return await connection.outboxFail(params, timeoutMs);
    } finally {
      await connection.close().catch(() => undefined);
    }
  }

  async outboxMarkShadowSuppressed(
    params: OutboxMarkShadowSuppressedParams,
    timeoutMs?: number,
  ): Promise<OutboxMarkShadowSuppressedResult> {
    const { connection } = await this.connect();
    try {
      return await connection.outboxMarkShadowSuppressed(params, timeoutMs);
    } finally {
      await connection.close().catch(() => undefined);
    }
  }

  async outboxResolveAmbiguous(
    params: OutboxResolveAmbiguousParams,
    timeoutMs?: number,
  ): Promise<OutboxResolveAmbiguousResult> {
    const { connection } = await this.connect();
    try {
      return await connection.outboxResolveAmbiguous(params, timeoutMs);
    } finally {
      await connection.close().catch(() => undefined);
    }
  }

  async outboxInspect(
    params: OutboxInspectParams = {},
    timeoutMs?: number,
  ): Promise<OutboxInspectResult> {
    const { connection } = await this.connect();
    try {
      return await connection.outboxInspect(params, timeoutMs);
    } finally {
      await connection.close().catch(() => undefined);
    }
  }

  async audienceUpsert(
    params: AudienceUpsertParams,
    timeoutMs?: number,
  ): Promise<AudienceUpsertResult> {
    const { connection } = await this.connect();
    try {
      return await connection.audienceUpsert(params, timeoutMs);
    } finally {
      await connection.close().catch(() => undefined);
    }
  }

  async audienceInvalidate(
    channelId: string,
    observedAt?: number,
    timeoutMs?: number,
  ): Promise<AudienceInvalidateResult> {
    const { connection } = await this.connect();
    try {
      return await connection.audienceInvalidate(channelId, observedAt, timeoutMs);
    } finally {
      await connection.close().catch(() => undefined);
    }
  }

  async actionExecute(
    params: ActionExecuteParams,
    timeoutMs?: number,
  ): Promise<ActionExecuteResult> {
    const { connection } = await this.connect();
    try {
      return await connection.actionExecute(params, timeoutMs);
    } finally {
      await connection.close().catch(() => undefined);
    }
  }

  async noticeSubmit(
    params: NoticeSubmitParams,
    timeoutMs?: number,
  ): Promise<NoticeSubmitResult> {
    const { connection } = await this.connect();
    try {
      return await connection.noticeSubmit(params, timeoutMs);
    } finally {
      await connection.close().catch(() => undefined);
    }
  }

  async controlSubmit(
    params: ControlSubmitParams,
    timeoutMs?: number,
  ): Promise<ControlSubmitResult> {
    const { connection } = await this.connect();
    try {
      return await connection.controlSubmit(params, timeoutMs);
    } finally {
      await connection.close().catch(() => undefined);
    }
  }

  async queryDuty(timeoutMs?: number): Promise<QueryDutyResult> {
    const { connection } = await this.connect();
    try {
      return await connection.queryDuty(timeoutMs);
    } finally {
      await connection.close().catch(() => undefined);
    }
  }

  async mintEphemeralLamb(
    params: TokenMintEphemeralLambParams,
    timeoutMs?: number,
  ): Promise<TokenMintEphemeralLambResult> {
    const { connection } = await this.connect();
    try {
      return await connection.mintEphemeralLamb(params, timeoutMs);
    } finally {
      await connection.close().catch(() => undefined);
    }
  }

  async webRegisterEndpoint(
    params: WebRegisterEndpointParams,
    timeoutMs?: number,
  ): Promise<WebRegisterEndpointResult> {
    const { connection } = await this.connect();
    try {
      return await connection.webRegisterEndpoint(params, timeoutMs);
    } finally {
      await connection.close().catch(() => undefined);
    }
  }

  async webIssueBootstrapLink(
    params: WebIssueBootstrapLinkParams = {},
    timeoutMs?: number,
  ): Promise<WebIssueBootstrapLinkResult> {
    const { connection } = await this.connect();
    try {
      return await connection.webIssueBootstrapLink(params, timeoutMs);
    } finally {
      await connection.close().catch(() => undefined);
    }
  }

  async webRedeemBootstrapCode(
    params: WebRedeemBootstrapCodeParams,
    timeoutMs?: number,
  ): Promise<WebRedeemBootstrapCodeResult> {
    const { connection } = await this.connect();
    try {
      return await connection.webRedeemBootstrapCode(params, timeoutMs);
    } finally {
      await connection.close().catch(() => undefined);
    }
  }
}
