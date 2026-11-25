export {
  isExemptDevicePath,
  isNetworkDevicePath,
  matchPathPattern,
  matchProtectedPaths,
  normalizeLexicalPath,
  resolveTrustedWorkspaceRef,
} from './paths.js';
export { classifyCommandIntent } from './shell-classifier.js';
export {
  buildPolicySnapshot,
  classifyFileAccessIntent,
  classifyMessageIntent,
  classifyToolCall,
  matchPrecedents,
} from './classifiers.js';
export type {
  AudienceFacts,
  ClassificationDiagnostic,
  ClassificationResult,
  IntentClassifier,
  IntentContext,
  MessageIntentInput,
  OutboundGate,
  OutboundGateFinding,
  PolicySnapshot,
  PrecedentQuery,
  SayRequest,
  SayRequestOption,
  ToolCall,
  UnparsedReason,
} from './types.js';
