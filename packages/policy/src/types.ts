import type {
  Grant,
  Intent,
  IntentRequester,
  ItemId,
  PartyId,
  Provenance,
  RiskTag,
  SignalChannelKind,
} from '@sheepdog/kernel';
import type { CompiledProfile } from '@sheepdog/profile';

export type ToolCall =
  | { readonly tool: 'shell'; readonly command: string }
  | { readonly tool: 'file_write'; readonly path: string }
  | { readonly tool: 'file_read'; readonly path: string }
  | { readonly tool: 'http'; readonly method: string; readonly url: string }
  | { readonly tool: 'custom'; readonly name: string; readonly args: unknown };

export interface IntentContext {
  readonly intentIdPrefix: string;
  readonly actor: PartyId;
  readonly enforcement: 'pre_hook' | 'none';
  readonly cwd?: string;
  readonly trustedWorkspaceRoots?: readonly string[];
  readonly itemId?: ItemId;
  readonly itemIdProvenance?: Provenance;
  readonly requester?: IntentRequester;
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
    | 'directory_change';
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
