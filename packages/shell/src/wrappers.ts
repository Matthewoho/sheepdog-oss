import type {
  ShellEnvAssignment,
  ShellSimpleCommand,
  ShellWord,
  UnwrapCommandResult,
  WrapperSpec,
} from './types.js';

export const DEFAULT_WRAPPER_SPECS: readonly WrapperSpec[] = [
  {
    program: 'sudo',
    knownBooleanFlags: ['-A', '-b', '-E', '-e', '-H', '-i', '-k', '-K', '-n', '-P', '-S', '-s', '-v'],
    valueFlags: ['-u', '-g', '-C', '-D', '-h', '-p', '-r', '-t', '-T', '-U', '--user', '--group', '--chdir'],
  },
  {
    program: 'env',
    knownBooleanFlags: ['-i', '-0', '--ignore-environment', '--null', '-v', '--debug'],
    valueFlags: ['-u', '--unset', '-C', '--chdir'],
    stringFlags: ['-S', '--split-string'],
    acceptsEnvAssignments: true,
  },
  {
    program: 'nohup',
    knownBooleanFlags: [],
    valueFlags: [],
  },
  {
    program: 'command',
    knownBooleanFlags: ['-p'],
    valueFlags: [],
  },
  {
    program: 'time',
    knownBooleanFlags: ['-p'],
    valueFlags: [],
  },
  {
    program: 'nice',
    knownBooleanFlags: [],
    valueFlags: ['-n', '--adjustment'],
  },
  {
    program: 'timeout',
    knownBooleanFlags: ['--preserve-status', '--foreground', '-v', '--verbose'],
    valueFlags: ['-k', '--kill-after', '-s', '--signal'],
    positionalSkipCount: 1, // duration
  },
  {
    program: 'stdbuf',
    knownBooleanFlags: [],
    valueFlags: ['-i', '-o', '-e', '--input', '--output', '--error'],
  },
  {
    program: 'xargs',
    knownBooleanFlags: ['-0', '--null', '-r', '--no-run-if-empty', '-t', '--verbose', '-p', '--interactive', '-x'],
    valueFlags: ['-I', '-J', '-L', '-l', '-n', '-P', '-s', '-d', '-E', '--replace', '--max-args', '--max-procs', '--delimiter'],
  },
  {
    program: 'watch',
    knownBooleanFlags: ['-b', '-c', '-d', '-e', '-g', '-t', '-x', '--exec'],
    valueFlags: ['-n', '--interval'],
    executesString: true,
  },
  {
    program: 'ssh',
    knownBooleanFlags: ['-4', '-6', '-A', '-a', '-C', '-f', '-g', '-k', '-M', '-N', '-n', '-q', '-s', '-T', '-t', '-V', '-v', '-X', '-x', '-Y', '-y'],
    valueFlags: ['-B', '-b', '-c', '-D', '-E', '-e', '-F', '-I', '-i', '-J', '-L', '-l', '-m', '-O', '-o', '-p', '-Q', '-R', '-S', '-W', '-w'],
    positionalSkipCount: 1, // destination host
    executesString: true,
  },
  {
    program: 'docker',
    subcommand: 'exec',
    knownBooleanFlags: ['-d', '--detach', '-i', '--interactive', '-t', '--tty', '--privileged', '-it', '-ti'],
    valueFlags: ['-e', '--env', '--env-file', '-u', '--user', '-w', '--workdir', '--detach-keys', '-H', '--host', '--context'],
    positionalSkipCount: 1, // container name
    preserveOuter: true,
  },
  {
    program: 'docker-compose',
    subcommand: 'exec',
    knownBooleanFlags: ['-d', '--detach', '-T', '--no-TTY', '--privileged', '-i', '-t', '-it', '-ti'],
    valueFlags: ['-e', '--env', '-u', '--user', '-w', '--workdir', '--index', '-f', '--file', '-p', '--project-name'],
    positionalSkipCount: 1, // service name
    preserveOuter: true,
  },
  {
    program: 'podman',
    subcommand: 'exec',
    knownBooleanFlags: ['-d', '--detach', '-i', '--interactive', '-t', '--tty', '--privileged', '-it', '-ti'],
    valueFlags: ['-e', '--env', '--env-file', '-u', '--user', '-w', '--workdir', '--detach-keys', '--connection'],
    positionalSkipCount: 1, // container name
    preserveOuter: true,
  },
  {
    program: 'nerdctl',
    subcommand: 'exec',
    knownBooleanFlags: ['-d', '--detach', '-i', '--interactive', '-t', '--tty', '--privileged', '-it', '-ti'],
    valueFlags: ['-e', '--env', '--env-file', '-u', '--user', '-w', '--workdir', '-n', '--namespace'],
    positionalSkipCount: 1, // container name
    preserveOuter: true,
  },
  {
    program: 'kubectl',
    subcommand: 'exec',
    knownBooleanFlags: ['-i', '--stdin', '-t', '--tty', '-q', '--quiet', '-it', '-ti'],
    valueFlags: ['-n', '--namespace', '-c', '--container', '--context', '--kubeconfig', '--pod-running-timeout'],
    positionalSkipCount: 1, // pod name
    preserveOuter: true,
  },
  {
    program: 'npx',
    knownBooleanFlags: ['-y', '--yes', '--no', '--no-install', '-q', '--quiet', '--offline', '--prefer-offline'],
    valueFlags: ['-p', '--package', '-c', '--call', '--workspace', '-w'],
    stringFlags: ['-c', '--call'],
  },
];

const INLINE_EVAL_PROGRAMS = new Map<string, readonly string[]>([
  ['sh', ['-c']],
  ['bash', ['-c']],
  ['zsh', ['-c']],
  ['dash', ['-c']],
  ['ksh', ['-c']],
  ['fish', ['-c']],
  ['python', ['-c']],
  ['python3', ['-c']],
  ['node', ['-e', '--eval', '-p', '--print']],
  ['deno', ['eval']],
  ['bun', ['-e', '--eval']],
  ['perl', ['-e', '-E']],
  ['ruby', ['-e']],
  ['php', ['-r']],
  ['vim', ['-c', '--cmd']],
  ['nvim', ['-c', '--cmd']],
]);

const DANGEROUS_ENV_VARS = new Set([
  'PATH',
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'DYLD_INSERT_LIBRARIES',
  'DYLD_LIBRARY_PATH',
  'DYLD_FRAMEWORK_PATH',
  'IFS',
  'BASH_ENV',
  'ENV',
  'NODE_OPTIONS',
  'PYTHONPATH',
]);

function basenameOf(raw: string): string {
  const idx = raw.lastIndexOf('/');
  return idx >= 0 ? raw.slice(idx + 1) : raw;
}

function parseEnvWord(word: ShellWord): ShellEnvAssignment | null {
  if (word.quoted) return null;
  const eqIdx = word.raw.indexOf('=');
  if (eqIdx <= 0) return null;
  const name = word.raw.slice(0, eqIdx);
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return null;
  const valEq = word.value.indexOf('=');
  return {
    name,
    value: valEq >= 0 ? word.value.slice(valEq + 1) : '',
    hasDynamic: word.hasDynamic,
  };
}

function findExecSubcommands(
  args: readonly ShellWord[],
): readonly (readonly ShellWord[])[] {
  const extracted: (readonly ShellWord[])[] = [];
  let i = 0;
  while (i < args.length) {
    const w = args[i];
    if (
      w !== undefined &&
      (w.value === '-exec' || w.value === '-execdir' || w.value === '-ok' || w.value === '-okdir')
    ) {
      const inner: ShellWord[] = [];
      i += 1;
      while (i < args.length) {
        const cur = args[i];
        if (cur === undefined) break;
        if (cur.value === ';' || cur.value === '+') {
          i += 1;
          break;
        }
        inner.push(cur);
        i += 1;
      }
      if (inner.length > 0) {
        extracted.push(inner);
      }
      continue;
    }
    i += 1;
  }
  return extracted;
}

function checkInlineEval(program: string, args: readonly ShellWord[]): string | null {
  const evalFlags = INLINE_EVAL_PROGRAMS.get(program);
  if (evalFlags === undefined) {
    return null;
  }
  for (const arg of args) {
    if (arg.value === '--') {
      break;
    }
    if (evalFlags.includes(arg.value)) {
      return `${program} ${arg.value}`;
    }
    // Merged short flags like `bash -lc "..."` or `sh -ec "..."`
    if (
      arg.value.startsWith('-') &&
      !arg.value.startsWith('--') &&
      arg.value.length > 2
    ) {
      for (const ef of evalFlags) {
        if (ef.startsWith('-') && ef.length === 2 && arg.value.slice(1).includes(ef[1] ?? '')) {
          return `${program} ${arg.value}`;
        }
      }
    }
    // Check `=`: e.g. `--eval=...`
    for (const ef of evalFlags) {
      if (ef.startsWith('--') && arg.value.startsWith(`${ef}=`)) {
        return `${program} ${ef}`;
      }
    }
  }
  return null;
}

function unwrapWords(
  words: readonly ShellWord[],
  envAssignments: readonly ShellEnvAssignment[],
  redirections: ShellSimpleCommand['redirections'],
  hasHeredocInput: boolean,
  specs: readonly WrapperSpec[],
  wrappersAcc: readonly string[],
  depth: number,
  maxDepth: number,
): UnwrapCommandResult {
  if (depth > maxDepth) {
    return {
      ok: false,
      reason: 'max_wrapper_depth',
      detail: `Exceeded maximum wrapper depth of ${String(maxDepth)}`,
      wrappers: wrappersAcc,
      envAssignments,
      redirections,
    };
  }

  const head = words[0];
  if (head === undefined) {
    return {
      ok: false,
      reason: 'empty_command',
      detail: 'No program word found',
      wrappers: wrappersAcc,
      envAssignments,
      redirections,
    };
  }

  if (head.hasDynamic || (!head.quoted && head.hasGlob)) {
    return {
      ok: false,
      reason: 'dynamic_program',
      detail: `Dynamic program word '${head.raw}'`,
      wrappers: wrappersAcc,
      envAssignments,
      redirections,
    };
  }

  const rawProgram = head.value;
  const isPathQualified = rawProgram.includes('/');
  const program = basenameOf(rawProgram);
  const args = words.slice(1);

  // Check inline eval flags (sh -c, bash -lc, python -c, node -e, perl -e, etc.)
  const evalHit = checkInlineEval(program, args);
  if (evalHit !== null) {
    return {
      ok: false,
      reason: 'dynamic_eval',
      detail: `Dynamic evaluation via '${evalHit}'`,
      wrappers: [...wrappersAcc, program],
      envAssignments,
      redirections,
    };
  }

  // Special case: `find ... -exec <cmd> \;` — unwrap embedded commands and attach them
  if (program === 'find') {
    const innerLists = findExecSubcommands(args);
    const extractedInnerCommands = innerLists.map((innerWords) =>
      unwrapWords(
        innerWords,
        envAssignments,
        [],
        false,
        specs,
        [...wrappersAcc, 'find:-exec'],
        depth + 1,
        maxDepth,
      ),
    );
    return {
      ok: true,
      program,
      rawProgram,
      isPathQualified,
      args,
      wrappers: wrappersAcc,
      envAssignments,
      redirections,
      hasHeredocInput,
      extractedInnerCommands,
    };
  }

  // Match wrapper spec (supports flags appearing before subcommand, e.g. `kubectl -n prod exec pod -- cmd`)
  let subcommandIdx = -1;
  const spec = specs.find((s) => {
    if (s.program !== program) return false;
    if (s.subcommand === undefined) {
      return true;
    }
    let scan = 0;
    while (scan < args.length) {
      const tok = args[scan];
      if (tok === undefined || tok.value === '--') break;
      if (tok.value.startsWith('-') && tok.value.length > 1) {
        const eqPos = tok.value.indexOf('=');
        if (eqPos > 0 && s.valueFlags.includes(tok.value.slice(0, eqPos))) {
          scan += 1;
          continue;
        }
        if (s.valueFlags.includes(tok.value)) {
          scan += 2;
          continue;
        }
        if (!tok.value.startsWith('--') && tok.value.length > 2 && s.valueFlags.includes(tok.value.slice(0, 2))) {
          scan += 1;
          continue;
        }
        if (s.knownBooleanFlags.includes(tok.value)) {
          scan += 1;
          continue;
        }
        break;
      }
      if (tok.value === s.subcommand) {
        subcommandIdx = scan;
        return true;
      }
      break;
    }
    return false;
  });

  if (spec === undefined) {
    return {
      ok: true,
      program,
      rawProgram,
      isPathQualified,
      args,
      wrappers: wrappersAcc,
      envAssignments,
      redirections,
      hasHeredocInput,
      extractedInnerCommands: [],
    };
  }

  // `ssh` or `watch` without `--exec` executes a remote/string command — treat as dynamic_eval if command args exist
  let idx = spec.subcommand !== undefined ? subcommandIdx + 1 : 0;
  let skippedPositionals = 0;
  const targetSkip = spec.positionalSkipCount ?? 0;
  const collectedEnv: ShellEnvAssignment[] = [...envAssignments];
  let sawDoubleDash = false;
  let watchHasExecFlag = false;

  while (idx < args.length) {
    const cur = args[idx];
    if (cur === undefined) break;

    if (!sawDoubleDash && cur.value === '--') {
      sawDoubleDash = true;
      idx += 1;
      if (skippedPositionals >= targetSkip) {
        break;
      }
      continue;
    }

    if (!sawDoubleDash && cur.value.startsWith('-') && cur.value.length > 1) {
      // Check stringFlags (e.g. env -S, npx -c)
      if (spec.stringFlags !== undefined) {
        for (const sf of spec.stringFlags) {
          if (cur.value === sf || cur.value.startsWith(`${sf}=`)) {
            return {
              ok: false,
              reason: 'dynamic_eval',
              detail: `Wrapper '${spec.program}' executes string via '${cur.value}'`,
              wrappers: [...wrappersAcc, spec.program],
              envAssignments: collectedEnv,
              redirections,
            };
          }
        }
      }

      // Check `--flag=val` for known valueFlags
      const eqPos = cur.value.indexOf('=');
      if (eqPos > 0) {
        const flagName = cur.value.slice(0, eqPos);
        if (spec.valueFlags.includes(flagName)) {
          idx += 1;
          continue;
        }
      }

      if (spec.valueFlags.includes(cur.value)) {
        idx += 2;
        continue;
      }

      if (spec.knownBooleanFlags.includes(cur.value)) {
        if (spec.program === 'watch' && (cur.value === '-x' || cur.value === '--exec')) {
          watchHasExecFlag = true;
        }
        idx += 1;
        continue;
      }

      // Check merged short boolean flags (e.g. `-it`, `-En`) or short value flag attached (e.g. `-u0`)
      if (!cur.value.startsWith('--') && cur.value.length > 2) {
        const firstShort = cur.value.slice(0, 2);
        if (spec.valueFlags.includes(firstShort)) {
          idx += 1;
          continue;
        }
        let allBool = true;
        for (let k = 1; k < cur.value.length; k += 1) {
          const sf = `-${cur.value[k] ?? ''}`;
          if (!spec.knownBooleanFlags.includes(sf)) {
            allBool = false;
            break;
          }
        }
        if (allBool) {
          idx += 1;
          continue;
        }
      }

      // Unknown option on wrapper -> fail closed!
      return {
        ok: false,
        reason: 'unknown_wrapper_option',
        detail: `Unknown option '${cur.value}' on wrapper '${spec.program}'`,
        wrappers: [...wrappersAcc, spec.program],
        envAssignments: collectedEnv,
        redirections,
      };
    }

    if (spec.acceptsEnvAssignments === true) {
      const envAssign = parseEnvWord(cur);
      if (envAssign !== null) {
        collectedEnv.push(envAssign);
        if (DANGEROUS_ENV_VARS.has(envAssign.name)) {
          return {
            ok: false,
            reason: 'dynamic_eval',
            detail: `Dangerous environment override '${envAssign.name}' in env wrapper`,
            wrappers: [...wrappersAcc, spec.program],
            envAssignments: collectedEnv,
            redirections,
          };
        }
        idx += 1;
        continue;
      }
    }

    if (skippedPositionals < targetSkip) {
      skippedPositionals += 1;
      idx += 1;
      continue;
    }

    break;
  }

  // Remaining words are the inner command
  const remaining = args.slice(idx);

  // `ssh host "cmd"` or `watch "cmd"` (without -x/--exec) executes an arbitrary shell string!
  if (spec.executesString === true && !watchHasExecFlag) {
    if (remaining.length > 0 || spec.program === 'ssh') {
      return {
        ok: false,
        reason: 'dynamic_eval',
        detail: `Wrapper '${spec.program}' executes an opaque command string`,
        wrappers: [...wrappersAcc, spec.program],
        envAssignments: collectedEnv,
        redirections,
      };
    }
  }

  // `env` with no inner command just prints environment (benign command itself)
  if (remaining.length === 0) {
    return {
      ok: true,
      program,
      rawProgram,
      isPathQualified,
      args,
      wrappers: wrappersAcc,
      envAssignments: collectedEnv,
      redirections,
      hasHeredocInput,
      extractedInnerCommands: [],
    };
  }

  const label = spec.subcommand !== undefined ? `${spec.program}:${spec.subcommand}` : spec.program;
  if (spec.preserveOuter === true) {
    const innerRes = unwrapWords(
      remaining,
      collectedEnv,
      [],
      false,
      specs,
      [...wrappersAcc, label],
      depth + 1,
      maxDepth,
    );
    return {
      ok: true,
      program,
      rawProgram,
      isPathQualified,
      args: args.slice(0, idx),
      wrappers: wrappersAcc,
      envAssignments: collectedEnv,
      redirections,
      hasHeredocInput,
      extractedInnerCommands: [innerRes],
    };
  }

  return unwrapWords(
    remaining,
    collectedEnv,
    redirections,
    hasHeredocInput,
    specs,
    [...wrappersAcc, label],
    depth + 1,
    maxDepth,
  );
}

export function unwrapCommand(
  cmd: ShellSimpleCommand,
  customWrappers?: readonly WrapperSpec[],
  maxDepth = 8,
): UnwrapCommandResult {
  const specs =
    customWrappers !== undefined && customWrappers.length > 0
      ? [...customWrappers, ...DEFAULT_WRAPPER_SPECS]
      : DEFAULT_WRAPPER_SPECS;

  return unwrapWords(
    cmd.words,
    cmd.envAssignments,
    cmd.redirections,
    cmd.hasHeredocInput,
    specs,
    [],
    0,
    maxDepth,
  );
}
