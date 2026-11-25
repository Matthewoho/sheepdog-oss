import type { DeliveryId, PartyId } from '@sheepdog/kernel';

export type HostKind =
  | 'antigravity-desktop'
  | 'antigravity-cli'
  | 'codex-cli'
  | 'codex-desktop';

export type HostDialect = 'antigravity' | 'codex';

export interface HostCapabilities {
  readonly steer: boolean;
  readonly interrupt: 'none' | 'soft' | 'process_group';
  readonly ownsProcess: boolean;
  readonly perSessionMcp: boolean;
  readonly nativeApproval: boolean;
  readonly sessionRefBeforeSend: boolean;
  readonly hookFailureMode: 'closed' | 'open';
  readonly transcriptVerify: boolean;
}

export type HostErrorCode =
  | 'unavailable'
  | 'timeout_ambiguous'
  | 'writer_busy'
  | 'session_not_found'
  | 'hook_untrusted'
  | 'host_refused'
  | 'protocol_error'
  | 'aborted';

export type HostRecoveryAction =
  | 'backoff_retry_same_attempt'
  | 'verify_transcript_first'
  | 'keep_queued_wait_idle'
  | 'start_fresh_session'
  | 'quarantine_host_alert_owner'
  | 'fail_no_retry'
  | 'fail_attempt_backoff_then_quarantine'
  | 'cancel_delivery';

export const HOST_ERROR_RECOVERY: Readonly<Record<HostErrorCode, HostRecoveryAction>> = {
  unavailable: 'backoff_retry_same_attempt',
  timeout_ambiguous: 'verify_transcript_first',
  writer_busy: 'keep_queued_wait_idle',
  session_not_found: 'start_fresh_session',
  hook_untrusted: 'quarantine_host_alert_owner',
  host_refused: 'fail_no_retry',
  protocol_error: 'fail_attempt_backoff_then_quarantine',
  aborted: 'cancel_delivery',
};

export class HostPluginError extends Error {
  readonly code: HostErrorCode;
  readonly sessionRef?: string;

  constructor(code: HostErrorCode, message: string, sessionRef?: string) {
    super(message);
    this.name = 'HostPluginError';
    this.code = code;
    if (sessionRef !== undefined) {
      this.sessionRef = sessionRef;
    }
  }
}

export interface HostHealth {
  readonly ok: boolean;
  readonly errorCode?: HostErrorCode;
  readonly detail: string;
  readonly checkedAt: number;
}

export type ApprovalToolShape =
  | { readonly tool: 'shell'; readonly command: string }
  | { readonly tool: 'file_write'; readonly path: string }
  | { readonly tool: 'file_read'; readonly path: string }
  | {
      readonly tool: 'custom';
      readonly name: string;
      readonly server?: string;
      readonly args: unknown;
    };

export interface ApprovalRequest {
  readonly sessionRef: string;
  readonly turnRef?: string;
  readonly callId?: string;
  readonly cwd?: string;
  readonly toolCall: ApprovalToolShape;
}

export interface ApprovalResponse {
  readonly decision: 'accept' | 'decline' | 'cancel';
  readonly reason: string;
}

export interface McpServerInjection {
  readonly serverName: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
}

export interface DispatchRequest {
  readonly deliveryId: DeliveryId;
  readonly partyId: PartyId;
  readonly prompt: string;
  readonly marker: string;
  readonly title?: string;
  readonly cwd?: string;
  readonly model?: string;
  readonly hostSessionRef?: string;
  readonly mode: 'turn' | 'steer';
  readonly managedEnv: Readonly<Record<string, string>>;
  readonly mcpServer?: McpServerInjection;
  readonly onApprovalRequest?: (req: ApprovalRequest) => Promise<ApprovalResponse>;
}

export interface RunAcceptedInfo {
  readonly hostSessionRef: string;
  readonly hostTurnRef?: string;
  readonly pgid?: number;
}

export interface RunFinishedInfo {
  readonly outcome: 'completed' | 'superseded' | 'interrupted';
}

export interface Run {
  readonly accepted: Promise<RunAcceptedInfo>;
  readonly finished: Promise<RunFinishedInfo>;
  steer?(req: DispatchRequest): Promise<Run>;
  cancel(opts: { readonly hard: boolean }): Promise<void>;
}

export type VerifyResult = 'present' | 'absent' | 'unknowable';

export interface HostPlugin {
  readonly kind: HostKind;
  readonly dialect: HostDialect;
  readonly capabilities: HostCapabilities;
  probe(): Promise<HostHealth>;
  /**
   * Optional pre-dispatch writability/session acquisition check (e.g., Codex Desktop `thread/resume`
   * detecting `already has an active writer` BEFORE incrementing delivery attempt).
   */
  prepareSession?(hostSessionRef?: string): Promise<void>;
  dispatch(req: DispatchRequest, signal: AbortSignal): Promise<Run>;
  verify(sessionRef: string, marker: string): Promise<VerifyResult>;
}
