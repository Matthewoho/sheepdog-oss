import type {
  ShellEnvAssignment,
  ShellParseResult,
  ShellRedirection,
  ShellRedirectionOp,
  ShellSimpleCommand,
  ShellUnsafeReason,
  ShellWord,
} from './types.js';

const CONTROL_KEYWORDS = new Set([
  'if',
  'then',
  'elif',
  'else',
  'fi',
  'for',
  'while',
  'until',
  'do',
  'done',
  'case',
  'esac',
  '!',
  'time',
  '{',
  '}',
]);

const UNSAFE_BUILTINS = new Set(['alias', 'unalias', 'source', '.', 'exec', 'eval']);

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
  'RUBYOPT',
  'PERL5OPT',
  'GIT_SSH_COMMAND',
  'GIT_EXEC_PATH',
]);

const INTERPRETER_BASENAMES = new Set([
  'sh',
  'bash',
  'zsh',
  'dash',
  'ksh',
  'csh',
  'tcsh',
  'fish',
  'python',
  'python3',
  'node',
  'deno',
  'bun',
  'perl',
  'ruby',
  'php',
]);

const DIR_CHANGE_BUILTINS = new Set(['cd', 'pushd', 'popd']);

type Token =
  | { readonly kind: 'word'; readonly word: ShellWord }
  | { readonly kind: 'op'; readonly op: string }
  | {
      readonly kind: 'redir';
      readonly op: ShellRedirectionOp;
      readonly fd: number | null;
      readonly isWrite: boolean;
      readonly isFdDup: boolean;
      readonly isHeredoc: boolean;
    };

function isWhitespace(ch: string): boolean {
  return ch === ' ' || ch === '\t' || ch === '\r';
}

function isDigit(ch: string): boolean {
  return ch >= '0' && ch <= '9';
}

function isIdentStart(ch: string): boolean {
  return (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_';
}

function isIdentChar(ch: string): boolean {
  return isIdentStart(ch) || isDigit(ch);
}

function addReason(set: Set<ShellUnsafeReason>, reason: ShellUnsafeReason): void {
  set.add(reason);
}

function decodeAnsiCQuote(rawInner: string, unsafe: Set<ShellUnsafeReason>): string {
  let out = '';
  let i = 0;
  while (i < rawInner.length) {
    const ch = rawInner[i];
    if (ch === undefined) {
      break;
    }
    if (ch !== '\\') {
      out += ch;
      i += 1;
      continue;
    }
    const next = rawInner[i + 1];
    if (next === undefined) {
      addReason(unsafe, 'ansi_c_quote_opaque');
      return out;
    }
    if (next === 'n') {
      out += '\n';
      i += 2;
    } else if (next === 't') {
      out += '\t';
      i += 2;
    } else if (next === 'r') {
      out += '\r';
      i += 2;
    } else if (next === '\\' || next === "'" || next === '"') {
      out += next;
      i += 2;
    } else if (next === 'x') {
      const hex = rawInner.slice(i + 2, i + 4);
      if (/^[0-9a-fA-F]{2}$/.test(hex)) {
        out += String.fromCharCode(Number.parseInt(hex, 16));
        i += 4;
      } else {
        addReason(unsafe, 'ansi_c_quote_opaque');
        return out;
      }
    } else {
      addReason(unsafe, 'ansi_c_quote_opaque');
      return out;
    }
  }
  return out;
}

function parseEnvAssignment(word: ShellWord): ShellEnvAssignment | null {
  if (word.quoted) {
    return null;
  }
  const eqIdx = word.raw.indexOf('=');
  if (eqIdx <= 0) {
    return null;
  }
  const name = word.raw.slice(0, eqIdx);
  if (!isIdentStart(name[0] ?? '')) {
    return null;
  }
  for (let i = 1; i < name.length; i += 1) {
    if (!isIdentChar(name[i] ?? '')) {
      return null;
    }
  }
  const valEqIdx = word.value.indexOf('=');
  const value = valEqIdx >= 0 ? word.value.slice(valEqIdx + 1) : '';
  return { name, value, hasDynamic: word.hasDynamic };
}

function basenameOfProgram(raw: string): string {
  const slashIdx = raw.lastIndexOf('/');
  return slashIdx >= 0 ? raw.slice(slashIdx + 1) : raw;
}

function matchRedirOp(
  input: string,
  pos: number,
): { readonly op: ShellRedirectionOp; readonly len: number } | null {
  const s3 = input.slice(pos, pos + 3);
  if (s3 === '<<<' || s3 === '<<-' || s3 === '&>>') {
    return { op: s3, len: 3 };
  }
  const s2 = input.slice(pos, pos + 2);
  if (
    s2 === '>>' ||
    s2 === '>|' ||
    s2 === '<>' ||
    s2 === '&>' ||
    s2 === '<&' ||
    s2 === '>&' ||
    s2 === '<<'
  ) {
    return { op: s2, len: 2 };
  }
  const s1 = input[pos];
  if (s1 === '>' || s1 === '<') {
    return { op: s1, len: 1 };
  }
  return null;
}

function isWriteRedirOp(op: ShellRedirectionOp): boolean {
  return (
    op === '>' ||
    op === '>>' ||
    op === '>|' ||
    op === '<>' ||
    op === '&>' ||
    op === '&>>' ||
    op === '>&'
  );
}

interface PendingHeredoc {
  readonly delimiter: string;
  readonly stripTabs: boolean;
  readonly quotedDelimiter: boolean;
  readonly redirIndex: number;
}

function collapseHeredocLineContinuations(lines: readonly string[]): string {
  const joined: string[] = [];
  let acc = '';
  for (let idx = 0; idx < lines.length; idx += 1) {
    const raw = lines[idx] ?? '';
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    // Count trailing backslashes: an odd count before newline is a bash line continuation
    let trailBs = 0;
    for (let k = line.length - 1; k >= 0 && line[k] === '\\'; k -= 1) {
      trailBs += 1;
    }
    if (trailBs % 2 === 1 && idx + 1 < lines.length) {
      acc += line.slice(0, -1);
    } else {
      joined.push(acc + line);
      acc = '';
    }
  }
  if (acc.length > 0) {
    joined.push(acc);
  }
  return joined.join('\n');
}

function hasUnquotedHeredocExpansion(body: string): boolean {
  let pos = 0;
  while (pos < body.length) {
    const ch = body[pos];
    if (ch === '\\') {
      const next = body[pos + 1];
      if (next === '$' || next === '`' || next === '\\') {
        pos += 2;
        continue;
      }
      pos += 1;
      continue;
    }
    if (ch === '`') {
      return true;
    }
    if (ch === '$' && (body[pos + 1] === '(' || body[pos + 1] === '{')) {
      return true;
    }
    pos += 1;
  }
  return false;
}

function tokenize(
  input: string,
  unsafe: Set<ShellUnsafeReason>,
): readonly Token[] {
  const tokens: Token[] = [];
  const pendingHeredocs: PendingHeredoc[] = [];
  let i = 0;
  const n = input.length;

  const consumePendingHeredocs = (): void => {
    while (pendingHeredocs.length > 0) {
      const hd = pendingHeredocs.shift();
      if (hd === undefined) {
        break;
      }
      let closed = false;
      const bodyLines: string[] = [];
      while (i < n) {
        const lineEnd = input.indexOf('\n', i);
        const rawLine = lineEnd === -1 ? input.slice(i) : input.slice(i, lineEnd);
        i = lineEnd === -1 ? n : lineEnd + 1;
        const candidate = hd.stripTabs ? rawLine.replace(/^\t+/, '') : rawLine;
        const trimmedCr = candidate.endsWith('\r') ? candidate.slice(0, -1) : candidate;
        if (trimmedCr === hd.delimiter) {
          closed = true;
          break;
        }
        if (!hd.quotedDelimiter) {
          bodyLines.push(candidate);
        }
      }
      if (!hd.quotedDelimiter && bodyLines.length > 0) {
        const normalizedBody = collapseHeredocLineContinuations(bodyLines);
        if (hasUnquotedHeredocExpansion(normalizedBody)) {
          addReason(unsafe, 'command_substitution');
        }
      }
      if (!closed) {
        addReason(unsafe, 'unclosed_heredoc');
      }
    }
  };

  while (i < n) {
    const ch = input[i];
    if (ch === undefined) {
      break;
    }

    if (isWhitespace(ch)) {
      i += 1;
      continue;
    }

    if (ch === '\n') {
      tokens.push({ kind: 'op', op: '\n' });
      i += 1;
      if (pendingHeredocs.length > 0) {
        consumePendingHeredocs();
      }
      continue;
    }

    // Comment at token boundary
    if (ch === '#') {
      while (i < n && input[i] !== '\n') {
        i += 1;
      }
      continue;
    }

    // Process substitution <( or >(
    if ((ch === '<' || ch === '>') && input[i + 1] === '(') {
      addReason(unsafe, 'process_substitution');
      i += 2;
      let depth = 1;
      while (i < n && depth > 0) {
        const c = input[i];
        if (c === '(') depth += 1;
        else if (c === ')') depth -= 1;
        i += 1;
      }
      if (depth > 0) {
        addReason(unsafe, 'unclosed_group');
      }
      continue;
    }

    // Optional leading fd digits before redirection (e.g., 2>&1, 2>/dev/null)
    if (isDigit(ch)) {
      let j = i;
      while (j < n && isDigit(input[j] ?? '')) {
        j += 1;
      }
      const redirAfterFd = matchRedirOp(input, j);
      if (redirAfterFd !== null) {
        const fd = Number.parseInt(input.slice(i, j), 10);
        const op = redirAfterFd.op;
        tokens.push({
          kind: 'redir',
          op,
          fd,
          isWrite: isWriteRedirOp(op),
          isFdDup: op === '<&' || op === '>&',
          isHeredoc: op === '<<' || op === '<<-',
        });
        i = j + redirAfterFd.len;
        continue;
      }
    }

    // Multi-char operators
    const two = input.slice(i, i + 2);
    if (two === '&&' || two === '||' || two === '|&' || two === ';;') {
      tokens.push({ kind: 'op', op: two });
      i += 2;
      continue;
    }

    // Redirection without leading fd
    const redirHere = matchRedirOp(input, i);
    if (redirHere !== null) {
      const op = redirHere.op;
      tokens.push({
        kind: 'redir',
        op,
        fd: null,
        isWrite: isWriteRedirOp(op),
        isFdDup: op === '<&' || op === '>&',
        isHeredoc: op === '<<' || op === '<<-',
      });
      i += redirHere.len;
      continue;
    }

    // Single-char operators
    if (ch === '|' || ch === ';' || ch === '&' || ch === '(' || ch === ')') {
      tokens.push({ kind: 'op', op: ch });
      i += 1;
      continue;
    }

    // Read a shell word (may combine unquoted, single-quoted, double-quoted, $'...' segments)
    const startIdx = i;
    let value = '';
    let quoted = false;
    let hasDynamic = false;
    let hasGlob = false;

    while (i < n) {
      const c = input[i];
      if (c === undefined) {
        break;
      }
      if (
        isWhitespace(c) ||
        c === '\n' ||
        c === '|' ||
        c === '&' ||
        c === ';' ||
        c === '<' ||
        c === '>' ||
        c === '(' ||
        c === ')'
      ) {
        break;
      }

      if (c === '\\') {
        const next = input[i + 1];
        if (next === undefined) {
          i += 1;
          break;
        }
        if (next === '\n') {
          // Line continuation
          i += 2;
          continue;
        }
        value += next;
        i += 2;
        continue;
      }

      if (c === "'") {
        quoted = true;
        i += 1;
        let closed = false;
        while (i < n) {
          const sc = input[i];
          i += 1;
          if (sc === "'") {
            closed = true;
            break;
          }
          value += sc ?? '';
        }
        if (!closed) {
          addReason(unsafe, 'unclosed_quote');
        }
        continue;
      }

      if (c === '"') {
        quoted = true;
        i += 1;
        let closed = false;
        while (i < n) {
          const dc = input[i];
          if (dc === undefined) {
            break;
          }
          if (dc === '"') {
            i += 1;
            closed = true;
            break;
          }
          if (dc === '\\') {
            const nxt = input[i + 1];
            if (nxt === '"' || nxt === '\\' || nxt === '$' || nxt === '`') {
              value += nxt;
              i += 2;
              continue;
            }
            if (nxt === '\n') {
              i += 2;
              continue;
            }
            value += dc;
            i += 1;
            continue;
          }
          if (dc === '$' && input[i + 1] === '(') {
            addReason(unsafe, 'command_substitution');
            hasDynamic = true;
            value += '$(';
            i += 2;
            continue;
          }
          if (dc === '`') {
            addReason(unsafe, 'command_substitution');
            hasDynamic = true;
            value += '`';
            i += 1;
            continue;
          }
          if (dc === '$') {
            hasDynamic = true;
            value += '$';
            i += 1;
            continue;
          }
          value += dc;
          i += 1;
        }
        if (!closed) {
          addReason(unsafe, 'unclosed_quote');
        }
        continue;
      }

      if (c === '$' && input[i + 1] === "'") {
        quoted = true;
        i += 2;
        let rawInner = '';
        let closed = false;
        while (i < n) {
          const ac = input[i];
          if (ac === undefined) {
            break;
          }
          if (ac === '\\' && i + 1 < n) {
            rawInner += ac + (input[i + 1] ?? '');
            i += 2;
            continue;
          }
          if (ac === "'") {
            i += 1;
            closed = true;
            break;
          }
          rawInner += ac;
          i += 1;
        }
        if (!closed) {
          addReason(unsafe, 'unclosed_quote');
        } else {
          value += decodeAnsiCQuote(rawInner, unsafe);
        }
        continue;
      }

      if (c === '$' && input[i + 1] === '(') {
        addReason(unsafe, 'command_substitution');
        hasDynamic = true;
        value += '$(';
        i += 2;
        continue;
      }

      if (c === '`') {
        addReason(unsafe, 'command_substitution');
        hasDynamic = true;
        value += '`';
        i += 1;
        continue;
      }

      if (c === '$') {
        hasDynamic = true;
        value += '$';
        i += 1;
        continue;
      }

      if (c === '*' || c === '?' || c === '[') {
        hasGlob = true;
      }
      value += c;
      i += 1;
    }

    const raw = input.slice(startIdx, i);
    const word: ShellWord = { value, raw, quoted, hasDynamic, hasGlob };

    const prevToken = tokens[tokens.length - 1];
    if (prevToken !== undefined && prevToken.kind === 'redir' && prevToken.isHeredoc) {
      pendingHeredocs.push({
        delimiter: word.value,
        stripTabs: prevToken.op === '<<-',
        quotedDelimiter: word.quoted || word.raw.includes('\\'),
        redirIndex: tokens.length - 1,
      });
    }

    tokens.push({ kind: 'word', word });
  }

  if (pendingHeredocs.length > 0) {
    addReason(unsafe, 'unclosed_heredoc');
  }

  return tokens;
}

export function parseShellCommand(input: string): ShellParseResult {
  const unsafe = new Set<ShellUnsafeReason>();
  const tokens = tokenize(input, unsafe);

  const commands: ShellSimpleCommand[] = [];
  let subshellDepth = 0;
  let braceDepth = 0;
  let hasDirectoryChange = false;
  let pipedToInterpreter = false;

  // Group tokens into pipelines separated by control operators (&&, ||, ;, &, \n, ;;)
  interface RawCmd {
    envAssignments: ShellEnvAssignment[];
    words: ShellWord[];
    redirections: ShellRedirection[];
    inSubshell: boolean;
    hasHeredocInput: boolean;
  }

  let currentPipeline: RawCmd[] = [];
  let currentCmd: RawCmd = {
    envAssignments: [],
    words: [],
    redirections: [],
    inSubshell: false,
    hasHeredocInput: false,
  };

  const flushCmdToPipeline = (): void => {
    if (
      currentCmd.words.length > 0 ||
      currentCmd.envAssignments.length > 0 ||
      currentCmd.redirections.length > 0
    ) {
      currentPipeline.push(currentCmd);
    }
    currentCmd = {
      envAssignments: [],
      words: [],
      redirections: [],
      inSubshell: subshellDepth > 0,
      hasHeredocInput: false,
    };
  };

  const flushPipeline = (): void => {
    flushCmdToPipeline();
    if (currentPipeline.length === 0) {
      return;
    }
    const len = currentPipeline.length;
    for (let idx = 0; idx < len; idx += 1) {
      const c = currentPipeline[idx];
      if (c === undefined) {
        continue;
      }
      commands.push({
        envAssignments: c.envAssignments,
        words: c.words,
        redirections: c.redirections,
        pipeIndex: idx,
        pipelineLength: len,
        inSubshell: c.inSubshell,
        hasHeredocInput: c.hasHeredocInput,
      });
      if (len >= 2 && idx > 0) {
        const firstWord = c.words[0];
        if (firstWord !== undefined) {
          const base = basenameOfProgram(firstWord.value);
          if (INTERPRETER_BASENAMES.has(base)) {
            pipedToInterpreter = true;
          }
        }
      }
    }
    currentPipeline = [];
  };

  let idx = 0;
  while (idx < tokens.length) {
    const tok = tokens[idx];
    if (tok === undefined) {
      break;
    }

    if (tok.kind === 'op') {
      if (tok.op === '|' || tok.op === '|&') {
        flushCmdToPipeline();
      } else if (tok.op === '(') {
        // Detect function definition `foo ()` when preceded by a single word
        const nextTok = tokens[idx + 1];
        if (
          currentCmd.words.length === 1 &&
          nextTok !== undefined &&
          nextTok.kind === 'op' &&
          nextTok.op === ')'
        ) {
          addReason(unsafe, 'function_definition');
          idx += 2;
          flushPipeline();
          continue;
        }
        flushPipeline();
        subshellDepth += 1;
        currentCmd.inSubshell = true;
      } else if (tok.op === ')') {
        flushPipeline();
        if (subshellDepth === 0) {
          addReason(unsafe, 'unclosed_group');
        } else {
          subshellDepth -= 1;
        }
        currentCmd.inSubshell = subshellDepth > 0;
      } else {
        // &&, ||, ;, &, \n, ;;
        flushPipeline();
      }
      idx += 1;
      continue;
    }

    if (tok.kind === 'redir') {
      const targetTok = tokens[idx + 1];
      let target = '';
      let targetDynamic = false;
      if (targetTok !== undefined && targetTok.kind === 'word') {
        target = targetTok.word.value;
        targetDynamic = targetTok.word.hasDynamic;
        idx += 2;
      } else {
        addReason(unsafe, 'unsupported_syntax');
        idx += 1;
      }
      const isFdDup = tok.isFdDup && (/^\d+$/.test(target) || target === '-');
      currentCmd.redirections.push({
        op: tok.op,
        fd: tok.fd,
        target,
        isFdDup,
        hasDynamic: targetDynamic,
        isWrite: tok.isWrite && !isFdDup,
        isHeredoc: tok.isHeredoc,
      });
      if (tok.isHeredoc || tok.op === '<<<') {
        currentCmd.hasHeredocInput = true;
      }
      continue;
    }

    // Word token
    const word = tok.word;
    const atCommandStart = currentCmd.words.length === 0 && currentCmd.envAssignments.length === 0;

    if (atCommandStart && !word.quoted) {
      if (word.value === 'function') {
        addReason(unsafe, 'function_definition');
        idx += 1;
        continue;
      }
      if (word.value === '{') {
        braceDepth += 1;
        idx += 1;
        continue;
      }
      if (word.value === '}') {
        if (braceDepth === 0) {
          addReason(unsafe, 'unclosed_group');
        } else {
          braceDepth -= 1;
        }
        idx += 1;
        continue;
      }
      if (word.value === 'case') {
        addReason(unsafe, 'unsupported_syntax');
        idx += 1;
        continue;
      }
      if (word.value === 'for') {
        // Skip `for VAR [in ...]` up to separator `;` or `\n` or `do`
        idx += 1;
        while (idx < tokens.length) {
          const t = tokens[idx];
          if (t === undefined) break;
          if (t.kind === 'op' && (t.op === ';' || t.op === '\n')) {
            idx += 1;
            break;
          }
          if (t.kind === 'word' && !t.word.quoted && t.word.value === 'do') {
            idx += 1;
            break;
          }
          idx += 1;
        }
        continue;
      }
      if (CONTROL_KEYWORDS.has(word.value)) {
        idx += 1;
        continue;
      }
    }

    if (currentCmd.words.length === 0) {
      const envAssign = parseEnvAssignment(word);
      if (envAssign !== null) {
        currentCmd.envAssignments.push(envAssign);
        if (DANGEROUS_ENV_VARS.has(envAssign.name)) {
          addReason(unsafe, 'dynamic_env_path');
        }
        idx += 1;
        continue;
      }
    }

    currentCmd.words.push(word);
    idx += 1;
  }

  flushPipeline();

  if (subshellDepth !== 0 || braceDepth !== 0) {
    addReason(unsafe, 'unclosed_group');
  }

  // Post-pass over extracted simple commands for semantic hazards
  let sawDirChange = false;
  for (let cIdx = 0; cIdx < commands.length; cIdx += 1) {
    const cmd = commands[cIdx];
    if (cmd === undefined) {
      continue;
    }
    const first = cmd.words[0];
    if (first === undefined) {
      continue;
    }
    if (first.hasDynamic || (!first.quoted && first.hasGlob)) {
      addReason(unsafe, 'dynamic_program');
    }
    if (UNSAFE_BUILTINS.has(first.value)) {
      addReason(unsafe, 'unsafe_builtin');
    }
    if (DIR_CHANGE_BUILTINS.has(first.value)) {
      sawDirChange = true;
    } else if (sawDirChange) {
      hasDirectoryChange = true;
    }
    // Check heredoc fed directly into an interpreter
    if (cmd.hasHeredocInput && INTERPRETER_BASENAMES.has(basenameOfProgram(first.value))) {
      pipedToInterpreter = true;
    }
  }

  return {
    ok: unsafe.size === 0,
    commands,
    unsafeReasons: Array.from(unsafe),
    hasDirectoryChange,
    pipedToInterpreter,
  };
}
