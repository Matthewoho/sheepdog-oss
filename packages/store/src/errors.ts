export type StoreErrorCode =
  | 'missing_data_dir'
  | 'not_found'
  | 'format_version_mismatch'
  | 'unsupported_event_version'
  | 'corrupt_record'
  | 'invariant_violation'
  | 'read_only'
  | 'sqlite_error';

/** Base error thrown by `@sheepdog/store` operations. */
export class StoreError extends Error {
  readonly code: StoreErrorCode;

  constructor(code: StoreErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'StoreError';
    this.code = code;
  }
}

/** Raised when caller omits or passes a blank `dataDir`. */
export class MissingDataDirError extends StoreError {
  constructor(message = 'dataDir is required and has no default') {
    super('missing_data_dir', message);
    this.name = 'MissingDataDirError';
  }
}

/** Raised when an existing ledger has an unknown or missing `meta.format_version`. */
export class FormatVersionMismatchError extends StoreError {
  readonly foundVersion: number | null;
  readonly expectedVersion: number;

  constructor(foundVersion: number | null, expectedVersion: number, detail?: string) {
    const foundLabel = foundVersion === null ? 'missing' : String(foundVersion);
    const suffix = detail !== undefined ? ` (${detail})` : '';
    super(
      'format_version_mismatch',
      `Unsupported ledger format version: expected ${String(expectedVersion)}, got ${foundLabel}${suffix}`,
    );
    this.name = 'FormatVersionMismatchError';
    this.foundVersion = foundVersion;
    this.expectedVersion = expectedVersion;
  }
}

/** Raised when an event carries an unsupported `v` version, identifying its `seq`. */
export class UnsupportedEventVersionError extends StoreError {
  readonly seq: number;
  readonly eventVersion: number;

  constructor(seq: number, eventVersion: number) {
    super(
      'unsupported_event_version',
      `Unsupported event version v=${String(eventVersion)} at seq ${String(seq)}`,
    );
    this.name = 'UnsupportedEventVersionError';
    this.seq = seq;
    this.eventVersion = eventVersion;
  }
}

/** Raised when a persisted event row fails structural or envelope parsing. */
export class CorruptEventError extends StoreError {
  readonly seq: number;

  constructor(seq: number, message: string) {
    super('corrupt_record', `Corrupt event at seq ${String(seq)}: ${message}`);
    this.name = 'CorruptEventError';
    this.seq = seq;
  }
}
