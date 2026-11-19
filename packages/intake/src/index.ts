export {
  runIntakeCli,
  type AdapterFactory,
  type AdapterFactoryOptions,
  type SourceAdapterRegistry,
} from './cli.js';
export { getDefaultCursorPath, loadCursorFile, saveCursorFile } from './cursor-store.js';
export { runIntake, type RunIntakeOptions, type RunIntakeStats } from './follow.js';
export {
  buildFallbackGoneSkeleton,
  buildFullSkeleton,
  makeRecordCommandId,
  makeRedactCommandId,
  makeReviseCommandId,
  makeSignalId,
  prepareUpsertBody,
  sha256Hex,
  type PreparedSignalBody,
} from './ids-and-truncate.js';
export { createIntakeLogger, type IntakeLogLevel, type IntakeLogger } from './logger.js';
export {
  generateReconciliationReport,
  type GenerateReportOptions,
} from './report.js';
export {
  FatalSourceContractError,
  type Cursor,
  type IntakeBodyHashMismatch,
  type IntakeHooks,
  type IntakeReconciliationReport,
  type IntakeRedactMismatch,
  type SignalSkeletonBase,
  type SourceAdapter,
  type SourcePollResult,
  type SourceRecord,
  type SourceScanResult,
} from './types.js';
