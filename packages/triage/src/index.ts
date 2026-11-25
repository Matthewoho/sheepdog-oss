export { extractTickets, matchLiteral } from './matcher.js';
export {
  channelKey,
  createEmptyTriageIndex,
  evolveTriageIndex,
  rebuildTriageIndex,
  senderChannelKey,
  sourceMsgKey,
  threadKey,
  withOutboundMessageRef,
  type ChannelTailEntry,
  type LastClickRecord,
  type OutboundMsgRef,
  type SignalFacts,
  type TriageIndex,
} from './index-fold.js';
export {
  TRIAGE_INBOX_ITEM_ID,
  planSignalTriage,
  type PlanSignalTriageInput,
  type TriagePlan,
} from './planner.js';
