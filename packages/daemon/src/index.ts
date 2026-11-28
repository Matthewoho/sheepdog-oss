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
  ORCHESTRATOR_INTERNAL_SOURCES,
  PLATFORM_SIGNAL_SOURCES,
  isCommandAuthorizedForPrincipal,
  isHostSystemPrincipal,
  isLambPartyId,
  isMethodAuthorizedForPrincipal,
  validateCommandPayloadForPrincipal,
  type PayloadAuthCheckResult,
} from './capabilities.js';
export {
  startDaemon,
  type DaemonBatchCommandInput,
  type DaemonBatchSubmitOutcome,
  type DaemonBatchVerifyResult,
  type DaemonExtensionContext,
  type DaemonExtensionRpcResponse,
  type DaemonHandle,
  type DaemonInternalSignalIngestInput,
  type DaemonOptions,
  type DaemonRpcExtension,
  type PersistenceHooks,
} from './daemon.js';
export { deepEqualUnknown } from './deep-equal.js';
export { createStderrLogger, type JsonLogger, type LogLevel } from './logger.js';
export {
  NON_PERSISTABLE_TOKEN_FILE_PRINCIPALS,
  RESERVED_INTERNAL_PRINCIPALS,
  addToken,
  authenticateToken,
  authenticateTokenEntry,
  collectStoredSecretsForRedaction,
  createEphemeralTokenRegistry,
  ensurePersistentPrincipalToken,
  getPrincipalTokenPath,
  getTokensDir,
  getTokensPath,
  isReservedInternalPrincipal,
  listPrincipals,
  principalToTokenFileName,
  readPrincipalTokenFile,
  readTokens,
  revokeTokens,
  writePrincipalTokenFile,
  type AuthenticatedPrincipal,
  type EphemeralPrincipalMeta,
  type EphemeralTokenRegistration,
  type EphemeralTokenRegistry,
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
