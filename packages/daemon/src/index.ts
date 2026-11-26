export { runCli } from './cli.js';
export {
  BodiesStoreAbortError,
  openBodiesReadOnly,
  openBodiesStore,
  type BodiesBusyRetryCallback,
  type BodiesStore,
  type OpenBodiesStoreOptions,
  type ReadOnlyBodiesReader,
  type ReadOnlyBodiesRow,
  type SignalBodyRowMeta,
  type StoredSignalBody,
} from './bodies-store.js';
export {
  isCommandAuthorizedForPrincipal,
  isMethodAuthorizedForPrincipal,
} from './capabilities.js';
export {
  startDaemon,
  type DaemonBatchCommandInput,
  type DaemonBatchSubmitOutcome,
  type DaemonBatchVerifyResult,
  type DaemonExtensionContext,
  type DaemonExtensionRpcResponse,
  type DaemonHandle,
  type DaemonOptions,
  type DaemonRpcExtension,
  type PersistenceHooks,
} from './daemon.js';
export { deepEqualUnknown } from './deep-equal.js';
export { createStderrLogger, type JsonLogger, type LogLevel } from './logger.js';
export {
  RESERVED_INTERNAL_PRINCIPALS,
  addToken,
  authenticateToken,
  authenticateTokenEntry,
  getTokensPath,
  isReservedInternalPrincipal,
  listPrincipals,
  readTokens,
  revokeTokens,
} from './tokens.js';
export {
  EXPECTED_SNAPSHOT_FINGERPRINT,
  verifyDataDir,
  type VerificationReport,
} from './verify.js';
export {
  WriterLockBusyError,
  acquireWriterLock,
  isProcessAlive,
  type AcquireWriterLockOptions,
  type WriterLockHandle,
} from './writer-lock.js';
