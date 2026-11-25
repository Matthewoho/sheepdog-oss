export type ShellUnsafeReason =
  | 'unclosed_quote'
  | 'unclosed_group'
  | 'unclosed_heredoc'
  | 'command_substitution'
  | 'process_substitution'
  | 'dynamic_program'
  | 'dynamic_env_path'
  | 'unsafe_builtin'
  | 'function_definition'
  | 'unsupported_syntax'
  | 'ansi_c_quote_opaque';

export interface ShellWord {
  readonly value: string;
  readonly raw: string;
  readonly quoted: boolean;
  readonly hasDynamic: boolean;
  readonly hasGlob: boolean;
}

export type ShellRedirectionOp =
  | '<'
  | '>'
  | '>>'
  | '>|'
  | '<>'
  | '&>'
  | '&>>'
  | '<&'
  | '>&'
  | '<<'
  | '<<-'
  | '<<<';

export interface ShellRedirection {
  readonly op: ShellRedirectionOp;
  readonly fd: number | null;
  readonly target: string;
  readonly isFdDup: boolean;
  readonly hasDynamic: boolean;
  readonly isWrite: boolean;
  readonly isHeredoc: boolean;
}

export interface ShellEnvAssignment {
  readonly name: string;
  readonly value: string;
  readonly hasDynamic: boolean;
}

export interface ShellSimpleCommand {
  readonly envAssignments: readonly ShellEnvAssignment[];
  readonly words: readonly ShellWord[];
  readonly redirections: readonly ShellRedirection[];
  readonly pipeIndex: number;
  readonly pipelineLength: number;
  readonly inSubshell: boolean;
  readonly hasHeredocInput: boolean;
}

export interface ShellParseResult {
  readonly ok: boolean;
  readonly commands: readonly ShellSimpleCommand[];
  readonly unsafeReasons: readonly ShellUnsafeReason[];
  readonly hasDirectoryChange: boolean;
  readonly pipedToInterpreter: boolean;
}

export interface WrapperSpec {
  readonly program: string;
  readonly subcommand?: string;
  readonly knownBooleanFlags: readonly string[];
  readonly valueFlags: readonly string[];
  readonly positionalSkipCount?: number;
  readonly executesString?: boolean;
  readonly stringFlags?: readonly string[];
  readonly findExecFlags?: readonly string[];
  readonly acceptsEnvAssignments?: boolean;
  readonly preserveOuter?: boolean;
}

export type UnwrapCommandResult =
  | {
      readonly ok: true;
      readonly program: string;
      readonly rawProgram: string;
      readonly isPathQualified: boolean;
      readonly args: readonly ShellWord[];
      readonly wrappers: readonly string[];
      readonly envAssignments: readonly ShellEnvAssignment[];
      readonly redirections: readonly ShellRedirection[];
      readonly hasHeredocInput: boolean;
      readonly extractedInnerCommands: readonly UnwrapCommandResult[];
    }
  | {
      readonly ok: false;
      readonly reason:
        | 'unknown_wrapper_option'
        | 'dynamic_eval'
        | 'max_wrapper_depth'
        | 'dynamic_program'
        | 'empty_command';
      readonly detail: string;
      readonly wrappers: readonly string[];
      readonly envAssignments: readonly ShellEnvAssignment[];
      readonly redirections: readonly ShellRedirection[];
    };

export interface ParsedFlagOccurrence {
  readonly name: string;
  readonly value: string | undefined;
  readonly hasDynamicValue: boolean;
  readonly raw: string;
}

export interface ParsedCommandOptions {
  readonly flags: readonly ParsedFlagOccurrence[];
  readonly positionals: readonly ShellWord[];
  readonly afterDoubleDash: boolean;
}
