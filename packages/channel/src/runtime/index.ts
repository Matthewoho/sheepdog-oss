export {
  ActionCallbackRouter,
  OutboxDispatcher,
  type OutboxDispatcherOptions,
} from './dispatcher.js';
export { ChannelRegistry } from './registry.js';
export { SecretRedactor } from './secret-redactor.js';
export { ShadowModeBlockedError, createShadowBlockedPlugin } from './shadow-transport.js';
export {
  ChannelInboundSpool,
  DEFAULT_MAX_SPOOL_ENTRIES,
  SpoolLockBusyError,
  SpoolOverflowError,
  buildSkeletonBaseFromUpsert,
  drainSpoolBatch,
  toIntakeSourceRecord,
  type ChannelInboundSpoolOptions,
  type SpooledEventRow,
} from './spool.js';
