import type {
  DeliveryId,
  Effect,
  Grant,
  Intent,
  IntentDenyReason,
  IntentRequester,
  ItemId,
  OfflineAttestReason,
  PartyId,
  Provenance,
  RiskTag,
  SessionRole,
  SignalChannelKind,
  State,
} from '@sheepdog/kernel';
import type { CompiledProfile } from '@sheepdog/profile';

export type HostDialect = 'antigravity' | 'codex';

export interface SelfProtectionConfig {
  readonly protectedRoots: readonly string[];
  readonly homeDir?: string;
  readonly caseInsensitive?: boolean;
  /** Defense-in-depth: loopback HTTP ports (e.g., local channel-web) blocked for managed-agent http tool calls. */
  readonly protectedLoopbackPorts?: readonly number[];
}

export type ToolCall =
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

export interface IntentContext {
  readonly intentIdPrefix: string;
  readonly actor: PartyId;
  readonly enforcement: 'pre_hook' | 'none';
  readonly cwd?: string;
  readonly trustedWorkspaceRoots?: readonly string[];
  readonly itemId?: ItemId;
  readonly itemIdProvenance?: Provenance;
  readonly deliveryId?: DeliveryId;
  readonly sessionRole?: SessionRole;
  readonly requester?: IntentRequester;
  readonly realPaths?: readonly string[];
  readonly selfProtection?: SelfProtectionConfig;
}

export type UnparsedReason =
  | 'dynamic_eval'
  | 'syntax_unsupported'
  | 'missing_explicit_resource'
  | 'unknown_program'
  | 'opaque_script'
  | 'too_many_sub_intents'
  | 'unknown_wrapper_option';

export interface ClassificationDiagnostic {
  readonly code:
    | UnparsedReason
    | 'protected_path_hit'
    | 'rule_matched'
    | 'inert_program'
    | 'directory_change'
    | 'self_protection_hit'
    | 'env_escape_hit';
  readonly message: string;
}

export interface ClassificationResult {
  readonly intents: readonly Intent[];
  readonly diagnostics: readonly ClassificationDiagnostic[];
}

export interface AudienceFacts {
  readonly channelKind: SignalChannelKind;
  readonly memberCount?: number;
  readonly hasExternalOrg?: boolean;
  readonly massReachThreshold?: number;
  /**
   * When `false`, audience facts come from an untrusted/self-reported caller (e.g., MCP `say.submit`
   * without verified channel metadata). Self-reported facts may ONLY add risk tags, NEVER omit them:
   * non-internal channels conservatively receive `info_leaves_org`, and non-DM/non-internal channels
   * conservatively receive `mass_reach`.
   */
  readonly authoritative?: boolean;
}

export interface MessageIntentInput {
  readonly intentId: string;
  readonly actor: PartyId;
  readonly enforcement: 'pre_hook' | 'none';
  readonly audience: AudienceFacts;
  readonly commitsForOwner?: boolean;
  readonly commitsForOwnerProvenance?: Provenance;
  readonly itemId?: ItemId;
  readonly itemIdProvenance?: Provenance;
  readonly deliveryId?: DeliveryId;
  readonly sessionRole?: SessionRole;
  readonly requester?: IntentRequester;
}

export interface IntentClassifier {
  readonly id: string;
  readonly handles: ToolCall['tool'];
  classify(
    call: ToolCall,
    ctx: IntentContext,
    profile: CompiledProfile,
  ): ClassificationResult;
}

export interface SayRequestOption {
  readonly id: string;
  readonly label: string;
  readonly isRejectOnly?: boolean;
}

export interface SayRequest {
  readonly kind: 'ask' | 'report' | 'reply';
  readonly actor: PartyId;
  readonly itemId?: ItemId;
  readonly summary?: string;
  readonly body: string;
  readonly options?: readonly SayRequestOption[];
  readonly proposedIntent?: Intent;
  readonly risk?: string;
  readonly rollback?: string;
  readonly floor?: string;
  readonly evidenceIntentIds?: readonly string[];
  /** Subset of `evidenceIntentIds` verified against real ledger `intent.judged` (`decision: 'allow'`) events. */
  readonly verifiedEvidenceIntentIds?: readonly string[];
}

export interface OutboundGateFinding {
  readonly gateId: string;
  readonly severity: 'reject' | 'warn';
  readonly code: string;
  readonly message: string;
  readonly fixHint: string;
}

export interface OutboundGate {
  readonly id: string;
  check(req: SayRequest, profile: CompiledProfile): readonly OutboundGateFinding[];
}

export interface PrecedentQuery {
  readonly tags?: readonly RiskTag[];
  readonly resources?: readonly string[];
  readonly parties?: readonly PartyId[];
}

export interface PolicySnapshot {
  readonly schemaVersion: 1;
  readonly profileVersion: string;
  readonly profileDigest: string;
  readonly capturedAt: number;
  readonly activeGrants: readonly Grant[];
}

export interface PolicySnapshotV2 {
  readonly schemaVersion: 2;
  readonly seq: number;
  readonly capturedAt: number;
  readonly ttlMs: number;
  readonly profileVersion: string;
  readonly profileDigest: string;
  readonly state: State;
  readonly sha256: string;
}

export interface OutboundGateResult {
  readonly ok: boolean;
  readonly findings: readonly OutboundGateFinding[];
}

export interface OfflineToolGateInput {
  readonly call: ToolCall;
  readonly ctx: IntentContext;
  readonly profile: CompiledProfile | null;
  readonly snapshot: PolicySnapshotV2 | null;
  readonly now: number;
  readonly hostDialect: HostDialect;
  readonly mcpServerName?: string;
}

export interface OfflineToolGateResult {
  readonly decision: 'allow' | 'allow_report' | 'deny';
  readonly reason: string;
  readonly denyReason?: IntentDenyReason;
  readonly offlineReason: OfflineAttestReason;
  readonly snapshotSeq: number;
  readonly intents: readonly Intent[];
  readonly ownMcpTool?: boolean;
  readonly exitPlanMode?: boolean;
  readonly rawEffect?: Effect;
}

export interface RenderProfileRulesOptions {
  readonly partyId?: string;
  readonly includeVip?: boolean;
}

export interface RenderedProfileRules {
  readonly policyVersion: string;
  readonly profileDigest: string;
  readonly fullRules: string;
  readonly compactRedlines: string;
}
