export { parseShellCommand } from './parser.js';
export { DEFAULT_WRAPPER_SPECS, unwrapCommand } from './wrappers.js';
export { matchFlagName, parseCommandOptions, type OptionParseConfig } from './options.js';
export type {
  ParsedCommandOptions,
  ParsedFlagOccurrence,
  ShellEnvAssignment,
  ShellParseResult,
  ShellRedirection,
  ShellRedirectionOp,
  ShellSimpleCommand,
  ShellUnsafeReason,
  ShellWord,
  UnwrapCommandResult,
  WrapperSpec,
} from './types.js';
