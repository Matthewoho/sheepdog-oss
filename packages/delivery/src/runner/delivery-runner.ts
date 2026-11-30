import type { SheepdogClient } from '@sheepdog/client';
import {
  EventSchema,
  StateSchema,
  getDelivery,
  listDeliveries,
  type Delivery,
  type DeliveryFailCode,
  type DeliveryId,
  type Event,
  type State,
} from '@sheepdog/kernel';
import {
  formatDeliveryMarker,
  renderDeliveryPrompt,
  type DeliveryPromptInput,
  type RenderedDeliveryPrompt,
} from '../bytes.js';
import {
  HOST_ERROR_RECOVERY,
  HostPluginError,
  type ApprovalRequest,
  type ApprovalResponse,
  type DispatchRequest,
  type HostKind,
  type HostPlugin,
  type McpServerInjection,
  type Run,
} from '../host-contract.js';
import {
  findInheritableRulesAckDelivery,
  rebuildSessionIndexFromState,
} from '../session-index.js';
import { removeRunPidRecord, writeRunPidRecord } from './process-group.js';

export interface ActiveRunRecord {
  readonly deliveryId: DeliveryId;
  readonly partyId: string;
  readonly itemId?: string;
  readonly hostKind: HostKind;
  readonly hostSessionRef?: string;
  readonly run: Run;
  readonly controller: AbortController;
}

export interface DeliveryRunnerOptions {
  readonly client: SheepdogClient;
  readonly dataDir: string;
  readonly hosts: ReadonlyMap<HostKind, HostPlugin>;
  readonly partyTokenFiles?: ReadonlyMap<string, string>;
  readonly maxConcurrentNewSessionsPerParty?: number;
  readonly verifyTimeoutMs?: number;
  readonly autoStartEventWatcher?: boolean;
  readonly eventWatcherPollMs?: number;
  readonly clock?: () => number;
  readonly onHostQuarantined?: (hostKind: HostKind, reason: string) => void;
}

export interface DispatchDeliveryOptions {
  readonly hostKind: HostKind;
  readonly promptInput: DeliveryPromptInput;
  readonly hostSessionRef?: string;
  readonly mode?: 'turn' | 'steer';
  readonly cwd?: string;
  readonly model?: string;
  readonly title?: string;
  readonly mcpServer?: McpServerInjection;
}

export interface DispatchOutcome {
  readonly status:
    | 'started'
    | 'queued_wait_idle'
    | 'quarantined'
    | 'failed'
    | 'requeued_after_verify'
    | 'unverifiable_pending'
    | 'cancelled';
  readonly deliveryId: DeliveryId;
  readonly hostSessionRef?: string;
  readonly hostTurnRef?: string;
  readonly rendered?: RenderedDeliveryPrompt;
  readonly detail: string;
}

export class DeliveryRunner {
  private readonly client: SheepdogClient;
  private readonly dataDir: string;
  private readonly hosts: ReadonlyMap<HostKind, HostPlugin>;
  private readonly partyTokenFiles: ReadonlyMap<string, string>;
  private readonly maxConcurrentNewSessionsPerParty: number;
  private readonly verifyTimeoutMs: number;
  private readonly autoStartEventWatcher: boolean;
  private readonly eventWatcherPollMs: number;
  private readonly clock: () => number;
  private readonly onHostQuarantined?: (hostKind: HostKind, reason: string) => void;

  private readonly activeRuns = new Map<DeliveryId, ActiveRunRecord>();
  private readonly activeBySession = new Map<string, ActiveRunRecord>();
  private readonly quarantinedHosts = new Set<HostKind>();
  private readonly protocolErrorsByHost = new Map<HostKind, number>();
  private readonly unverifiableSince = new Map<DeliveryId, number>();
  private cmdCounter = 0;
  private watcherTimer: NodeJS.Timeout | undefined;
  private watcherSeq = 0;
  private watcherRunning = false;
  private watcherExplicit = false;

  constructor(options: DeliveryRunnerOptions) {
    this.client = options.client;
    this.dataDir = options.dataDir;
    this.hosts = options.hosts;
    this.partyTokenFiles = options.partyTokenFiles ?? new Map();
    this.maxConcurrentNewSessionsPerParty = options.maxConcurrentNewSessionsPerParty ?? 1;
    this.verifyTimeoutMs = options.verifyTimeoutMs ?? 300_000;
    this.autoStartEventWatcher = options.autoStartEventWatcher ?? true;
    this.eventWatcherPollMs = options.eventWatcherPollMs ?? 150;
    this.clock = options.clock ?? (() => Date.now());
    if (options.onHostQuarantined !== undefined) {
      this.onHostQuarantined = options.onHostQuarantined;
    }
  }

  private nextCmdId(prefix: string, deliveryId: string): string {
    this.cmdCounter += 1;
    return `runner:${prefix}:${deliveryId}:${String(this.clock())}:${String(this.cmdCounter)}`;
  }

  isHostQuarantined(hostKind: HostKind): boolean {
    return this.quarantinedHosts.has(hostKind);
  }

  getActiveRun(deliveryId: DeliveryId): ActiveRunRecord | undefined {
    return this.activeRuns.get(deliveryId);
  }

  private quarantineHost(hostKind: HostKind, reason: string): void {
    this.quarantinedHosts.add(hostKind);
    this.onHostQuarantined?.(hostKind, reason);
  }

  private async fetchKernelState(): Promise<State> {
    const res = await this.client.queryState();
    return StateSchema.parse(res.state);
  }

  private async submitSystemCommand(
    id: string,
    type: string,
    payload: Record<string, unknown>,
  ): Promise<void> {
    const res = await this.client.submit({
      id,
      type,
      actor: 'system',
      payload,
    });
    if ('outcome' in res && res.outcome === 'rejected') {
      throw new Error(
        `Kernel rejected ${type} (${id}): ${res.rejection.code}: ${res.rejection.message}`,
      );
    }
  }

  /**
   * Reconciles a `dispatched` delivery after timeout or runner restart by calling `host.verify`
   * against user-role transcript entries before deciding `present` -> `started` or `absent` -> `queued`.
   */
  async verifyDispatchedDelivery(
    delivery: Delivery,
    hostKind: HostKind,
    knownSessionRef?: string,
  ): Promise<'present' | 'absent' | 'unverifiable_pending' | 'failed_unverifiable'> {
    const host = this.hosts.get(hostKind);
    if (host === undefined) {
      throw new Error(`Unknown hostKind '${hostKind}'`);
    }
    const sessionRef = knownSessionRef ?? delivery.hostSessionRef;
    const marker = formatDeliveryMarker(delivery.id);
    const result =
      sessionRef !== undefined ? await host.verify(sessionRef, marker) : 'unknowable';

    if (result === 'present' && sessionRef !== undefined) {
      this.unverifiableSince.delete(delivery.id);
      await this.submitSystemCommand(this.nextCmdId('verify-present', delivery.id), 'delivery.verify', {
        deliveryId: delivery.id,
        result: 'present',
        hostSessionRef: sessionRef,
      });
      return 'present';
    }

    if (result === 'absent') {
      this.unverifiableSince.delete(delivery.id);
      await this.submitSystemCommand(this.nextCmdId('verify-absent', delivery.id), 'delivery.verify', {
        deliveryId: delivery.id,
        result: 'absent',
      });
      return 'absent';
    }

    const now = this.clock();
    const firstSeen = this.unverifiableSince.get(delivery.id) ?? now;
    this.unverifiableSince.set(delivery.id, firstSeen);
    if (now - firstSeen >= this.verifyTimeoutMs) {
      this.unverifiableSince.delete(delivery.id);
      await this.submitSystemCommand(this.nextCmdId('fail-unverif', delivery.id), 'delivery.fail', {
        deliveryId: delivery.id,
        failCode: 'unverifiable',
      });
      return 'failed_unverifiable';
    }
    return 'unverifiable_pending';
  }

  /**
   * Scans all `dispatched` deliveries on startup/reconciliation and runs transcript verification.
   */
  async recoverDispatchedDeliveries(
    resolveHostKind: (delivery: Delivery) => HostKind,
  ): Promise<ReadonlyArray<{ readonly deliveryId: DeliveryId; readonly outcome: string }>> {
    const state = await this.fetchKernelState();
    const results: Array<{ readonly deliveryId: DeliveryId; readonly outcome: string }> = [];
    for (const d of listDeliveries(state)) {
      if (d.status !== 'dispatched') {
        continue;
      }
      const hostKind = resolveHostKind(d);
      const outcome = await this.verifyDispatchedDelivery(d, hostKind);
      results.push({ deliveryId: d.id, outcome });
    }
    return results;
  }

  async dispatchDelivery(options: DispatchDeliveryOptions): Promise<DispatchOutcome> {
    const { hostKind, promptInput } = options;
    const deliveryId = promptInput.deliveryId;
    const host = this.hosts.get(hostKind);
    if (host === undefined) {
      throw new Error(`Unknown hostKind '${hostKind}'`);
    }

    if (this.quarantinedHosts.has(hostKind)) {
      return {
        status: 'quarantined',
        deliveryId,
        detail: `Host '${hostKind}' is quarantined`,
      };
    }

    const health = await host.probe();
    if (!health.ok) {
      if (health.errorCode === 'hook_untrusted') {
        this.quarantineHost(hostKind, health.detail);
        return {
          status: 'quarantined',
          deliveryId,
          detail: health.detail,
        };
      }
      return {
        status: 'queued_wait_idle',
        deliveryId,
        detail: `Host probe failed (${health.errorCode ?? 'unavailable'}): ${health.detail}`,
      };
    }

    const state = await this.fetchKernelState();
    const delivery = getDelivery(state, deliveryId);
    if (delivery === undefined) {
      throw new Error(`Delivery '${deliveryId}' does not exist in kernel state`);
    }
    if (delivery.status !== 'queued') {
      throw new Error(`Delivery '${deliveryId}' must be 'queued' (got '${delivery.status}')`);
    }

    const mode = options.mode ?? 'turn';
    // Per-party new-session throttle (default 1)
    if (options.hostSessionRef === undefined) {
      let inFlightNewForParty = 0;
      for (const rec of this.activeRuns.values()) {
        if (rec.partyId === delivery.targetParty && rec.hostSessionRef === undefined) {
          inFlightNewForParty += 1;
        }
      }
      if (inFlightNewForParty >= this.maxConcurrentNewSessionsPerParty) {
        return {
          status: 'queued_wait_idle',
          deliveryId,
          detail: `Party '${delivery.targetParty}' reached maxConcurrentNewSessionsPerParty`,
        };
      }
    }

    // Pre-dispatch session writability / availability check (e.g. Codex Desktop `already has an active writer`
    // detected BEFORE delivery.dispatch so Delivery stays queued with attempt unchanged! P1-5)
    if (host.prepareSession !== undefined) {
      try {
        await host.prepareSession(options.hostSessionRef);
      } catch (err: unknown) {
        if (err instanceof HostPluginError) {
          const recovery = HOST_ERROR_RECOVERY[err.code];
          if (recovery === 'keep_queued_wait_idle' || recovery === 'backoff_retry_same_attempt') {
            return {
              status: 'queued_wait_idle',
              deliveryId,
              detail: err.message,
            };
          }
          if (recovery === 'quarantine_host_alert_owner') {
            this.quarantineHost(hostKind, err.message);
            return {
              status: 'quarantined',
              deliveryId,
              detail: err.message,
            };
          }
        }
        throw err;
      }
    }

    const rendered = renderDeliveryPrompt(promptInput);
    const nextAttempt = delivery.attempt + 1;

    // 1. Commit delivery.dispatch BEFORE invoking host!
    await this.submitSystemCommand(this.nextCmdId('dispatch', deliveryId), 'delivery.dispatch', {
      deliveryId,
      attempt: nextAttempt,
      payloadHash: rendered.sha256,
      payloadBytes: rendered.bytes,
      mode,
      ...(options.hostSessionRef !== undefined ? { hostSessionRef: options.hostSessionRef } : {}),
    });

    const controller = new AbortController();
    const tokenFile = this.partyTokenFiles.get(delivery.targetParty);
    const managedEnv: Record<string, string> = {
      SD2_DATA_DIR: this.dataDir,
      SD2_PARTY: delivery.targetParty,
      SD2_DELIVERY_ID: deliveryId,
      SD2_HOST_DIALECT: host.dialect,
      ...(tokenFile !== undefined ? { SD2_TOKEN_FILE: tokenFile } : {}),
      ...(options.hostSessionRef !== undefined ? { SD2_SESSION_ID: options.hostSessionRef } : {}),
    };

    const onApprovalRequest = async (req: ApprovalRequest): Promise<ApprovalResponse> => {
      try {
        const res = await this.client.gateToolCall({
          partyId: delivery.targetParty,
          sessionId: req.sessionRef,
          deliveryId,
          ...(req.turnRef !== undefined ? { turnId: req.turnRef } : {}),
          ...(req.callId !== undefined ? { callId: req.callId } : {}),
          channel: 'approval',
          hostDialect: host.dialect,
          toolCall: req.toolCall,
          ...(req.cwd !== undefined ? { cwd: req.cwd } : {}),
        });
        if (res.decision === 'allow' || res.decision === 'allow_report') {
          return { decision: 'accept', reason: res.reason };
        }
        return { decision: 'decline', reason: res.reason };
      } catch (err: unknown) {
        return {
          decision: 'decline',
          reason: `Approval gate error: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    };

    const dispatchReq: DispatchRequest = {
      deliveryId,
      partyId: delivery.targetParty,
      prompt: rendered.text,
      marker: rendered.marker,
      ...(options.title !== undefined ? { title: options.title } : {}),
      ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
      ...(options.model !== undefined ? { model: options.model } : {}),
      ...(options.hostSessionRef !== undefined ? { hostSessionRef: options.hostSessionRef } : {}),
      mode,
      managedEnv,
      ...(options.mcpServer !== undefined ? { mcpServer: options.mcpServer } : {}),
      onApprovalRequest,
    };

    // 2. Invoke host (steer existing active Run if mode === 'steer', else host.dispatch)
    let run: Run;
    try {
      const existingActive =
        mode === 'steer' && options.hostSessionRef !== undefined
          ? this.activeBySession.get(options.hostSessionRef)
          : undefined;
      if (existingActive !== undefined && existingActive.run.steer !== undefined) {
        run = await existingActive.run.steer(dispatchReq);
      } else {
        run = await host.dispatch(dispatchReq, controller.signal);
      }
    } catch (err: unknown) {
      return this.handlePostDispatchError(delivery, hostKind, options.hostSessionRef, err);
    }

    // P1-1: Attach a passive sentinel on `run.finished` BEFORE awaiting `run.accepted` so an
    // early exit rejecting both promises can NEVER escape as an unhandledRejection!
    run.finished.catch(() => undefined);

    // 3. Wait for `run.accepted`
    let accepted;
    try {
      accepted = await run.accepted;
    } catch (err: unknown) {
      return this.handlePostDispatchError(delivery, hostKind, options.hostSessionRef, err);
    }

    this.protocolErrorsByHost.set(hostKind, 0);

    if (accepted.pgid !== undefined) {
      writeRunPidRecord(this.dataDir, {
        deliveryId,
        pid: accepted.pgid,
        pgid: accepted.pgid,
        startedAt: this.clock(),
        hostKind,
      });
    }

    const activeRec: ActiveRunRecord = {
      deliveryId,
      partyId: delivery.targetParty,
      ...(delivery.itemId !== undefined ? { itemId: delivery.itemId } : {}),
      hostKind,
      hostSessionRef: accepted.hostSessionRef,
      run,
      controller,
    };
    this.activeRuns.set(deliveryId, activeRec);
    this.activeBySession.set(accepted.hostSessionRef, activeRec);

    // Capture pre-start sequence BEFORE submitting `delivery.start` so an `item.stop` landing
    // between `delivery.start` and watcher startup can NEVER be missed!
    const preStartRes = await this.client.queryState();
    const freshState = StateSchema.parse(preStartRes.state);
    const sessionIdx = rebuildSessionIndexFromState(freshState);
    const inheritFrom =
      freshState.policy !== null
        ? findInheritableRulesAckDelivery(
            sessionIdx,
            delivery.targetParty,
            accepted.hostSessionRef,
            freshState.policy.version,
          )
        : undefined;

    try {
      await this.submitSystemCommand(this.nextCmdId('start', deliveryId), 'delivery.start', {
        deliveryId,
        hostSessionRef: accepted.hostSessionRef,
        ...(accepted.hostTurnRef !== undefined ? { hostTurnRef: accepted.hostTurnRef } : {}),
        evidenceKind: 'host_ack',
        ...(inheritFrom !== undefined ? { inheritRulesAckFrom: inheritFrom } : {}),
      });
    } catch (err: unknown) {
      // P1-6: If `item.stop` or `delivery.cancel` raced between `delivery.dispatch` and `delivery.start`,
      // immediately abort + hard-cancel the live host Run and clean up activeRuns/PID records!
      controller.abort();
      await run.cancel({ hard: true }).catch(() => undefined);
      this.cleanupActiveRun(deliveryId, accepted.hostSessionRef);

      const postState = await this.fetchKernelState().catch(() => null);
      const postDel = postState !== null ? getDelivery(postState, deliveryId) : undefined;
      if (postDel?.status === 'cancelled') {
        return {
          status: 'cancelled',
          deliveryId,
          hostSessionRef: accepted.hostSessionRef,
          detail: 'Delivery was cancelled (item.stop race) before delivery.start committed; host run cancelled',
        };
      }
      throw err;
    }

    // Auto-start event watcher seeded from `preStartRes.seq` (BEFORE `delivery.start`) and run an
    // immediate poll so zero `item.stop` / `delivery.cancel` events can slip through the startup gap!
    if (this.autoStartEventWatcher && this.watcherTimer === undefined) {
      await this.startEventWatcherInternal(this.eventWatcherPollMs, false, preStartRes.seq);
    }

    // Attach background completion settlement
    void run.finished
      .then(async (fin) => {
        try {
          const curState = await this.fetchKernelState();
          const curDel = getDelivery(curState, deliveryId);
          if (curDel === undefined || (curDel.status !== 'started' && curDel.status !== 'dispatched')) {
            return;
          }
          let finishKind: 'completed' | 'superseded' | 'no_receipt' | 'interrupted' = fin.outcome;
          if (
            finishKind === 'completed' &&
            curDel.receiptRequired &&
            curDel.receipt === undefined
          ) {
            finishKind = 'no_receipt';
          }
          await this.submitSystemCommand(this.nextCmdId('finish', deliveryId), 'delivery.finish', {
            deliveryId,
            finishKind,
          });
        } catch {
          // Delivery may already have been cancelled/superseded atomically
        } finally {
          this.cleanupActiveRun(deliveryId, accepted.hostSessionRef);
        }
      })
      .catch(async (err: unknown) => {
        try {
          const curState = await this.fetchKernelState();
          const curDel = getDelivery(curState, deliveryId);
          if (curDel !== undefined && (curDel.status === 'started' || curDel.status === 'dispatched')) {
            const failCode: DeliveryFailCode =
              err instanceof HostPluginError && err.code === 'host_refused'
                ? 'host_refused'
                : 'protocol_error';
            await this.submitSystemCommand(this.nextCmdId('fail', deliveryId), 'delivery.fail', {
              deliveryId,
              failCode,
            });
          }
        } catch {
          // Ignore settlement errors after terminal transition
        } finally {
          this.cleanupActiveRun(deliveryId, accepted.hostSessionRef);
        }
      });

    return {
      status: 'started',
      deliveryId,
      hostSessionRef: accepted.hostSessionRef,
      ...(accepted.hostTurnRef !== undefined ? { hostTurnRef: accepted.hostTurnRef } : {}),
      rendered,
      detail: 'Delivery dispatched and started',
    };
  }

  private cleanupActiveRun(deliveryId: DeliveryId, sessionRef?: string): void {
    const rec = this.activeRuns.get(deliveryId);
    this.activeRuns.delete(deliveryId);
    if (sessionRef !== undefined && this.activeBySession.get(sessionRef) === rec) {
      this.activeBySession.delete(sessionRef);
    }
    removeRunPidRecord(this.dataDir, deliveryId);
    if (!this.watcherExplicit && this.activeRuns.size === 0 && this.watcherTimer !== undefined) {
      clearInterval(this.watcherTimer);
      this.watcherTimer = undefined;
    }
  }

  private async handlePostDispatchError(
    delivery: Delivery,
    hostKind: HostKind,
    sessionRef: string | undefined,
    err: unknown,
  ): Promise<DispatchOutcome> {
    const hostErr =
      err instanceof HostPluginError
        ? err
        : new HostPluginError('protocol_error', err instanceof Error ? err.message : String(err));
    const recovery = HOST_ERROR_RECOVERY[hostErr.code];

    if (recovery === 'keep_queued_wait_idle' || recovery === 'backoff_retry_same_attempt') {
      // P1-5: Host rejected before accepting (`writer_busy` / `unavailable`): transition `dispatched -> queued`
      // via `delivery.verify(absent)` instead of failing with `protocol_error`!
      const freshState = await this.fetchKernelState().catch(() => null);
      const curDel = freshState !== null ? getDelivery(freshState, delivery.id) : undefined;
      if (curDel?.status === 'dispatched') {
        await this.submitSystemCommand(
          this.nextCmdId('verify-absent-preaccept', delivery.id),
          'delivery.verify',
          {
            deliveryId: delivery.id,
            result: 'absent',
            revertAttempt: true,
          },
        );
      }
      return {
        status: 'queued_wait_idle',
        deliveryId: delivery.id,
        detail: hostErr.message,
      };
    }

    if (recovery === 'verify_transcript_first') {
      const freshState = await this.fetchKernelState();
      const latestDel = getDelivery(freshState, delivery.id) ?? delivery;
      const verified = await this.verifyDispatchedDelivery(
        latestDel,
        hostKind,
        hostErr.sessionRef ?? sessionRef,
      );
      if (verified === 'present') {
        const resolvedRef = hostErr.sessionRef ?? sessionRef;
        return {
          status: 'started',
          deliveryId: delivery.id,
          ...(resolvedRef !== undefined ? { hostSessionRef: resolvedRef } : {}),
          detail: 'Timeout resolved via transcript verification: present',
        };
      }
      if (verified === 'absent') {
        return {
          status: 'requeued_after_verify',
          deliveryId: delivery.id,
          detail: 'Timeout resolved via transcript verification: absent (requeued)',
        };
      }
      return {
        status: verified === 'failed_unverifiable' ? 'failed' : 'unverifiable_pending',
        deliveryId: delivery.id,
        detail: hostErr.message,
      };
    }

    if (recovery === 'quarantine_host_alert_owner') {
      this.quarantineHost(hostKind, hostErr.message);
      await this.submitSystemCommand(this.nextCmdId('fail-untrusted', delivery.id), 'delivery.fail', {
        deliveryId: delivery.id,
        failCode: 'hook_untrusted',
      });
      return { status: 'quarantined', deliveryId: delivery.id, detail: hostErr.message };
    }

    if (recovery === 'cancel_delivery') {
      await this.submitSystemCommand(this.nextCmdId('cancel-abort', delivery.id), 'delivery.cancel', {
        deliveryId: delivery.id,
        reasonCode: 'runner_abort',
      });
      return { status: 'cancelled', deliveryId: delivery.id, detail: hostErr.message };
    }

    if (recovery === 'fail_attempt_backoff_then_quarantine') {
      const count = (this.protocolErrorsByHost.get(hostKind) ?? 0) + 1;
      this.protocolErrorsByHost.set(hostKind, count);
      if (count >= 3) {
        this.quarantineHost(hostKind, `Repeated protocol errors (${String(count)}): ${hostErr.message}`);
      }
    }

    const failCode: DeliveryFailCode =
      hostErr.code === 'host_refused'
        ? 'host_refused'
        : hostErr.code === 'session_not_found'
          ? 'session_lost'
          : 'protocol_error';
    await this.submitSystemCommand(this.nextCmdId('fail', delivery.id), 'delivery.fail', {
      deliveryId: delivery.id,
      failCode,
    });
    return { status: 'failed', deliveryId: delivery.id, detail: hostErr.message };
  }

  /**
   * Cancels and hard-kills all active host runs belonging to `itemId` (used on `item.stop`).
   */
  async cancelRunsForItem(itemId: string, hard = true): Promise<number> {
    let count = 0;
    const targets: ActiveRunRecord[] = [];
    for (const rec of this.activeRuns.values()) {
      if (rec.itemId === itemId) {
        targets.push(rec);
      }
    }
    for (const rec of targets) {
      rec.controller.abort();
      await rec.run.cancel({ hard }).catch(() => undefined);
      this.cleanupActiveRun(rec.deliveryId, rec.hostSessionRef);
      count += 1;
    }
    return count;
  }

  async cancelRun(deliveryId: DeliveryId, hard = true): Promise<boolean> {
    const rec = this.activeRuns.get(deliveryId);
    if (rec === undefined) {
      return false;
    }
    rec.controller.abort();
    await rec.run.cancel({ hard }).catch(() => undefined);
    this.cleanupActiveRun(deliveryId, rec.hostSessionRef);
    return true;
  }

  /**
   * Settles a fire-and-forget (`!ownsProcess`, e.g. `antigravity-desktop`) active delivery
   * immediately once the session commits a valid receipt (`delivery.reported`), preventing
   * a finished turn from holding the session lock while waiting for transcript polling.
   */
  async finishActiveRunOnReceipt(deliveryId: DeliveryId): Promise<boolean> {
    const rec = this.activeRuns.get(deliveryId);
    const host = rec !== undefined ? this.hosts.get(rec.hostKind) : undefined;
    if (rec !== undefined && host !== undefined && host.capabilities.ownsProcess) {
      return false;
    }
    const curState = await this.fetchKernelState().catch(() => null);
    const curDel = curState !== null ? getDelivery(curState, deliveryId) : undefined;
    if (curDel === undefined || curDel.status !== 'started' || curDel.receipt === undefined) {
      return false;
    }
    await this.submitSystemCommand(this.nextCmdId('finish-receipt', deliveryId), 'delivery.finish', {
      deliveryId,
      finishKind: 'completed',
    }).catch(() => undefined);
    if (rec !== undefined) {
      rec.controller.abort();
      await rec.run.cancel({ hard: false }).catch(() => undefined);
      this.cleanupActiveRun(rec.deliveryId, rec.hostSessionRef);
    }
    return true;
  }

  /**
   * Handles a committed kernel event (cancels active host Runs immediately on `item.stopped`
   * or `delivery.cancelled` — P1-6; settles fire-and-forget hosts immediately on `delivery.reported`).
   */
  async handleCommittedEvent(event: Event): Promise<void> {
    if (event.type === 'item.stopped') {
      await this.cancelRunsForItem(event.payload.itemId, true);
    } else if (event.type === 'delivery.cancelled') {
      await this.cancelRun(event.payload.deliveryId, true);
    } else if (event.type === 'delivery.reported') {
      await this.finishActiveRunOnReceipt(event.payload.deliveryId);
    }
  }

  /**
   * Starts polling committed daemon events (`events.read`) to react promptly to `item.stopped`
   * and `delivery.cancelled` by cancelling running host process groups.
   */
  async startEventWatcher(pollIntervalMs = 150): Promise<void> {
    this.watcherExplicit = true;
    await this.startEventWatcherInternal(pollIntervalMs, true);
  }

  private async startEventWatcherInternal(
    pollIntervalMs: number,
    explicit: boolean,
    initialSeq?: number,
  ): Promise<void> {
    if (this.watcherTimer !== undefined) {
      if (explicit) {
        this.watcherExplicit = true;
      }
      return;
    }
    if (initialSeq !== undefined) {
      this.watcherSeq = initialSeq;
    } else {
      const init = await this.client.queryState();
      this.watcherSeq = init.seq;
    }
    const pollOnce = async (): Promise<void> => {
      if (this.watcherRunning) return;
      this.watcherRunning = true;
      try {
        const res = await this.client.readEvents(this.watcherSeq, 200);
        for (const entry of res.events) {
          this.watcherSeq = Math.max(this.watcherSeq, entry.seq);
          const parsed = EventSchema.safeParse(entry.event);
          if (parsed.success) {
            await this.handleCommittedEvent(parsed.data);
          }
        }
      } catch {
        // Ignore transient poll errors while daemon restarts
      } finally {
        this.watcherRunning = false;
      }
    };
    await pollOnce();
    this.watcherTimer = setInterval(() => {
      void pollOnce();
    }, Math.max(25, pollIntervalMs));
    this.watcherTimer.unref();
  }

  stopEventWatcher(): void {
    this.watcherExplicit = false;
    if (this.watcherTimer !== undefined) {
      clearInterval(this.watcherTimer);
      this.watcherTimer = undefined;
    }
  }
}
