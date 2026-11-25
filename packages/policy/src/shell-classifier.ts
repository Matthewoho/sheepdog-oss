import type { Intent, IntentResource, IntentTag, RiskTag } from '@sheepdog/kernel';
import type { CommandRule, CompiledProfile, InertProgramRule } from '@sheepdog/profile';
import {
  matchFlagName,
  parseCommandOptions,
  parseShellCommand,
  unwrapCommand,
  type ShellEnvAssignment,
  type ShellRedirection,
  type ShellWord,
  type UnwrapCommandResult,
} from '@sheepdog/shell';
import {
  isExemptDevicePath,
  isNetworkDevicePath,
  matchProtectedPaths,
  matchesSelfProtectionGlobOrDynamic,
  matchesSelfProtectionRoot,
  normalizeLexicalPath,
  resolveLexicalAgainstCwd,
  resolveTrustedWorkspaceRef,
} from './paths.js';
import type {
  ClassificationDiagnostic,
  ClassificationResult,
  IntentContext,
  UnparsedReason,
} from './types.js';

const TRUSTED_BIN_PREFIXES: readonly string[] = [
  '/bin/',
  '/usr/bin/',
  '/usr/local/bin/',
  '/opt/homebrew/bin/',
  '/sbin/',
  '/usr/sbin/',
];

const MAX_BATCH_INTENTS = 32;

function isTrustedProgramPath(rawProgram: string): boolean {
  return TRUSTED_BIN_PREFIXES.some(
    (prefix) => rawProgram.startsWith(prefix) && !rawProgram.slice(prefix.length).includes('/'),
  );
}

function compareStr(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function extractPathCandidatesFromArg(argValue: string): readonly string[] {
  const out: string[] = [argValue];
  // Handle curl `-F key=@/path`, `--data=@/path`, `--flag=/path`
  const atIdx = argValue.indexOf('@');
  if (atIdx >= 0 && atIdx + 1 < argValue.length) {
    out.push(argValue.slice(atIdx + 1));
  }
  const eqIdx = argValue.indexOf('=');
  if (eqIdx >= 0 && eqIdx + 1 < argValue.length) {
    const rhs = argValue.slice(eqIdx + 1);
    out.push(rhs);
    if (rhs.startsWith('@') && rhs.length > 1) {
      out.push(rhs.slice(1));
    }
  }
  return out;
}

function normalizeSqlSnippet(sql: string): string {
  return sql.replace(/\s+/g, ' ').trim().toUpperCase();
}

const SQL_FORBIDDEN_WRITE_OR_EXEC_TOKENS: readonly string[] = [
  'INTO',
  'INSERT',
  'UPDATE',
  'DELETE',
  'DROP',
  'ALTER',
  'CREATE',
  'TRUNCATE',
  'GRANT',
  'REVOKE',
  'COPY',
  'PROGRAM',
  'CALL',
  'EXEC',
  'EXECUTE',
  'DO',
  'SET',
  'LOCK',
  'VACUUM',
  'ANALYZE',
  'MERGE',
  'REPLACE',
  'LOAD',
  'OUTFILE',
  'DUMPFILE',
  'PG_READ_FILE',
  'PG_WRITE_FILE',
  'LO_IMPORT',
  'LO_EXPORT',
];

const SQL_SAFE_READONLY_FUNCTIONS = new Set([
  'COUNT',
  'SUM',
  'AVG',
  'MIN',
  'MAX',
  'COALESCE',
  'NULLIF',
  'LOWER',
  'UPPER',
  'LENGTH',
  'CHAR_LENGTH',
  'TRIM',
  'LTRIM',
  'RTRIM',
  'SUBSTRING',
  'SUBSTR',
  'ABS',
  'ROUND',
  'CEIL',
  'FLOOR',
  'CAST',
  'NOW',
  'CURRENT_TIMESTAMP',
  'CURRENT_DATE',
  'EXTRACT',
  'DATE_TRUNC',
  'EXISTS',
  'DISTINCT',
  'IN',
  'NOT',
  'AND',
  'OR',
  'VALUES',
  'CASE',
  'WHEN',
  'FILTER',
  'OVER',
]);

/**
 * Fail-closed read-only SQL allowlist: returns true ONLY for a single clean
 * SELECT / SHOW / DESCRIBE / DESC statement with zero comments, zero psql meta-commands (`\!`),
 * zero statement chaining (`;`), zero mutating / file-I/O / privilege keywords,
 * and ONLY allowlisted pure aggregate/scalar functions (rejects arbitrary/side-effecting calls like `pg_terminate_backend` or `nextval`).
 */
function isStrictlyReadOnlySql(sql: string): boolean {
  // Reject comments, psql meta-commands (\!), quoted/backtick/unicode identifiers (", `, U&),
  // dollar-quoting/identifiers ($), and any non-ASCII character (e.g., `drop_everything_é()`).
  if (
    sql.includes('/*') ||
    sql.includes('--') ||
    sql.includes('\\') ||
    sql.includes('"') ||
    sql.includes('`') ||
    sql.includes('$') ||
    /U&/i.test(sql) ||
    /[^\x20-\x7e\r\n\t]/.test(sql)
  ) {
    return false;
  }
  const trimmed = sql.trim();
  if (trimmed.length === 0) {
    return false;
  }
  const withoutTrailingSemi = trimmed.endsWith(';') ? trimmed.slice(0, -1).trim() : trimmed;
  if (withoutTrailingSemi.length === 0 || withoutTrailingSemi.includes(';')) {
    return false;
  }
  const upper = withoutTrailingSemi.replace(/\s+/g, ' ').toUpperCase();
  if (
    !upper.startsWith('SELECT ') &&
    !upper.startsWith('SHOW ') &&
    !upper.startsWith('DESCRIBE ') &&
    !upper.startsWith('DESC ')
  ) {
    return false;
  }
  if (upper.includes('FOR UPDATE') || upper.includes('FOR SHARE')) {
    return false;
  }
  const paddedTokens = ` ${upper.replace(/[^A-Z0-9_]+/g, ' ')} `;
  for (const forbidden of SQL_FORBIDDEN_WRITE_OR_EXEC_TOKENS) {
    if (paddedTokens.includes(` ${forbidden} `)) {
      return false;
    }
  }
  // Reject any function invocation `<ident>(` unless `<ident>` is in the pure read-only function allowlist
  const callRe = /\b([A-Z_][A-Z0-9_]*)\s*\(/g;
  for (const m of upper.matchAll(callRe)) {
    const fnName = m[1];
    if (fnName !== undefined && !SQL_SAFE_READONLY_FUNCTIONS.has(fnName)) {
      return false;
    }
  }
  return true;
}

function resolveResourceRef(rawRef: string, profile: CompiledProfile): string {
  const mapped = profile.resourceByAlias.get(rawRef.toLowerCase());
  return mapped !== undefined ? mapped.id : rawRef;
}

interface SubIntentDraft {
  readonly resolution: 'parsed' | 'unparsed';
  readonly unparsedReason?: UnparsedReason;
  readonly tags: Set<RiskTag>;
  readonly resource?: IntentResource;
}

const MANAGED_HOST_BINARIES = new Set(['codex', 'agy', 'antigravity', 'claude', 'agentapi']);
const SHELL_INTERPRETER_BINARIES = new Set([
  'sh',
  'bash',
  'zsh',
  'dash',
  'ksh',
  'fish',
  'python',
  'python3',
  'node',
  'perl',
  'ruby',
]);

function extractBaseBinaryName(raw: string): string {
  const norm = raw.replace(/\\/g, '/');
  const idx = norm.lastIndexOf('/');
  return (idx >= 0 ? norm.slice(idx + 1) : norm).toLowerCase();
}

function scanEnvArgv(args: readonly string[]): {
  readonly stripsSd2OrAllEnv: boolean;
  readonly invokesHostOrShell: boolean;
} {
  let strips = false;
  let invokes = false;
  let i = 0;
  let parsingFlags = true;

  while (i < args.length) {
    const tok = args[i];
    if (tok === undefined) break;

    if (parsingFlags) {
      if (tok === '--') {
        parsingFlags = false;
        i += 1;
        continue;
      }
      if (tok === '-i' || tok === '--ignore-environment' || tok === '-') {
        strips = true;
        i += 1;
        continue;
      }
      if (tok === '-u' || tok === '--unset') {
        const next = args[i + 1] ?? '';
        if (next.toUpperCase().startsWith('SD2_')) {
          strips = true;
        }
        i += 2;
        continue;
      }
      if (tok.startsWith('-u') && tok.length > 2) {
        const rest = tok.startsWith('-u=') ? tok.slice(3) : tok.slice(2);
        if (rest.toUpperCase().startsWith('SD2_')) {
          strips = true;
        }
        i += 1;
        continue;
      }
      if (tok.startsWith('--unset=')) {
        const rest = tok.slice('--unset='.length);
        if (rest.toUpperCase().startsWith('SD2_')) {
          strips = true;
        }
        i += 1;
        continue;
      }
      if (tok === '-S' || tok === '--split-string' || tok.startsWith('-S') || tok.startsWith('--split-string=')) {
        let splitVal = '';
        if (tok === '-S' || tok === '--split-string') {
          splitVal = args[i + 1] ?? '';
          i += 2;
        } else if (tok.startsWith('--split-string=')) {
          splitVal = tok.slice('--split-string='.length);
          i += 1;
        } else {
          splitVal = tok.slice(2);
          i += 1;
        }
        const innerTokens = splitVal.trim().split(/\s+/).filter((t) => t.length > 0);
        const sub = scanEnvArgv(innerTokens);
        if (sub.stripsSd2OrAllEnv) strips = true;
        if (sub.invokesHostOrShell) invokes = true;
        continue;
      }
      // Combined short flags like `-iuSD2_PARTY` or `-0i`
      if (tok.startsWith('-') && !tok.startsWith('--') && tok.length > 2) {
        for (let k = 1; k < tok.length; k += 1) {
          const fl = tok[k];
          if (fl === 'i') {
            strips = true;
          } else if (fl === 'u') {
            const after = tok.slice(k + 1);
            const targetVar = after.length > 0 ? (after.startsWith('=') ? after.slice(1) : after) : (args[i + 1] ?? '');
            if (targetVar.toUpperCase().startsWith('SD2_')) {
              strips = true;
            }
            if (after.length === 0) i += 1;
            break;
          } else if (fl === 'S') {
            const after = tok.slice(k + 1);
            const splitVal = after.length > 0 ? after : (args[i + 1] ?? '');
            const sub = scanEnvArgv(splitVal.trim().split(/\s+/).filter((t) => t.length > 0));
            if (sub.stripsSd2OrAllEnv) strips = true;
            if (sub.invokesHostOrShell) invokes = true;
            if (after.length === 0) i += 1;
            break;
          }
        }
        i += 1;
        continue;
      }
      if (tok.startsWith('-')) {
        i += 1;
        continue;
      }
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) {
        const eqIdx = tok.indexOf('=');
        const name = tok.slice(0, eqIdx);
        const val = tok.slice(eqIdx + 1);
        if (name.toUpperCase().startsWith('SD2_') && val.length === 0) {
          strips = true;
        }
        i += 1;
        continue;
      }
      parsingFlags = false;
    }

    const base = extractBaseBinaryName(tok);
    if (MANAGED_HOST_BINARIES.has(base) || SHELL_INTERPRETER_BINARIES.has(base)) {
      invokes = true;
    }
    i += 1;
  }

  return { stripsSd2OrAllEnv: strips, invokesHostOrShell: invokes };
}

function scanExecArgv(args: readonly string[]): {
  readonly clearsEnv: boolean;
  readonly invokesHostOrShell: boolean;
} {
  let clearsEnv = false;
  let invokes = false;
  let i = 0;
  let parsingFlags = true;

  while (i < args.length) {
    const tok = args[i];
    if (tok === undefined) break;
    if (parsingFlags) {
      if (tok === '--') {
        parsingFlags = false;
        i += 1;
        continue;
      }
      if (tok === '-c') {
        clearsEnv = true;
        i += 1;
        continue;
      }
      if (tok === '-a') {
        i += 2;
        continue;
      }
      if (tok.startsWith('-') && !tok.startsWith('--') && tok.length > 1) {
        if (tok.includes('c')) clearsEnv = true;
        i += 1;
        continue;
      }
      parsingFlags = false;
    }
    const base = extractBaseBinaryName(tok);
    if (MANAGED_HOST_BINARIES.has(base) || SHELL_INTERPRETER_BINARIES.has(base)) {
      invokes = true;
    }
    i += 1;
  }
  return { clearsEnv, invokesHostOrShell: invokes };
}

function isSd2EnvStripEscape(
  rawCommand: string,
  parsedCommands: readonly {
    readonly words: readonly ShellWord[];
    readonly envAssignments: readonly ShellEnvAssignment[];
  }[],
): boolean {
  const hasSd2Ref = /\bSD2_[A-Z0-9_]+\b/i.test(rawCommand);
  const hasSd2Mutation =
    /\bunset\b[^\n;|&]*\bSD2_/i.test(rawCommand) ||
    /\bexport\b[^\n;|&]*\s-[A-Za-z]*n\b[^\n;|&]*\bSD2_/i.test(rawCommand) ||
    /\b(?:declare|typeset)\b[^\n;|&]*\s\+[A-Za-z]*x\b[^\n;|&]*\bSD2_/i.test(rawCommand) ||
    /\benv\b[^\n;|&]*(?:-u\s*=?\s*["']?SD2_|-i\b|--ignore-environment\b|--unset(?:=|\s+)["']?SD2_)/i.test(
      rawCommand,
    ) ||
    /\bexec\b[^\n;|&]*\s-[A-Za-z]*c\b/i.test(rawCommand) ||
    /\bSD2_[A-Z0-9_]+=/i.test(rawCommand);
  const mentionsHost = /\b(?:codex|agy|antigravity|claude|agentapi)\b/i.test(rawCommand);

  // Class-level rule: ANY command that BOTH references `SD2_*` AND mentions a host binary
  // (e.g. `(export -n SD2_PARTY; codex)`, `declare +x SD2_PARTY; codex`, `SD2_PARTY=x codex`)
  // OR explicitly unsets/unexports/mutates `SD2_*` is hard-denied by self-protection!
  if (hasSd2Ref && mentionsHost) {
    return true;
  }
  if (hasSd2Mutation && (hasSd2Ref || mentionsHost)) {
    return true;
  }

  let sawStrip = false;
  let sawHostOrShell = false;
  for (const cmd of parsedCommands) {
    const firstWord = cmd.words[0]?.value ?? '';
    const bin = extractBaseBinaryName(firstWord);
    const rest = cmd.words.slice(1).map((w) => w.value);

    if (bin === 'unset') {
      if (rest.some((w) => w.toUpperCase().startsWith('SD2_'))) {
        sawStrip = true;
      }
    }
    if (bin === 'env') {
      const res = scanEnvArgv(rest);
      if (res.stripsSd2OrAllEnv) sawStrip = true;
      if (res.invokesHostOrShell) sawHostOrShell = true;
    }
    if (bin === 'exec') {
      const res = scanExecArgv(rest);
      if (res.clearsEnv) sawStrip = true;
      if (res.invokesHostOrShell) sawHostOrShell = true;
    }
    if (cmd.envAssignments.some((a) => a.name.toUpperCase().startsWith('SD2_') && a.value === '')) {
      sawStrip = true;
    }
    if (MANAGED_HOST_BINARIES.has(bin)) {
      sawHostOrShell = true;
    }
  }
  return sawStrip && (sawHostOrShell || hasSd2Ref);
}

function hitsSelfProtectionInShell(
  rawCommand: string,
  parsedCommands: readonly {
    readonly words: readonly ShellWord[];
    readonly envAssignments: readonly ShellEnvAssignment[];
    readonly redirections: readonly ShellRedirection[];
  }[],
  ctx: IntentContext,
  diagnostics: ClassificationDiagnostic[],
): boolean {
  let hit = false;
  if (isSd2EnvStripEscape(rawCommand, parsedCommands)) {
    diagnostics.push({
      code: 'env_escape_hit',
      message: 'Shell command attempts to strip SD2_* managed markers or spawn an unmanaged host',
    });
    hit = true;
  }

  const sp = ctx.selfProtection;
  const roots = sp?.protectedRoots;
  if (roots === undefined || roots.length === 0) {
    return hit;
  }
  const caseInsensitive = sp?.caseInsensitive ?? true;
  const spOpts = {
    ...(sp?.homeDir !== undefined ? { homeDir: sp.homeDir } : {}),
    caseInsensitive,
  };

  // Precompute protected root leaf basenames to detect relative hits after dynamic `cd`
  const protectedLeaves = new Set<string>([
    'policy-snapshot.json',
    'antigravity_env.json',
    'hooks.json',
    'mcp_config.json',
    'tokens.json',
    'ledger.db',
    'outbox.db',
    'bodies.db',
  ]);
  for (const r of roots) {
    const norm = normalizeLexicalPath(r);
    const segs = norm.split('/').filter((s) => s.length > 0);
    const leaf = segs[segs.length - 1];
    if (leaf !== undefined && leaf.length > 1) {
      protectedLeaves.add(caseInsensitive ? leaf.toLowerCase() : leaf);
    }
  }

  let effectiveCwd = ctx.cwd;
  let sawDynamicCd = false;

  const checkCandidate = (raw: string): boolean => {
    for (const cand of extractPathCandidatesFromArg(raw)) {
      if (matchesSelfProtectionRoot(cand, roots, effectiveCwd, spOpts)) {
        return true;
      }
      if (matchesSelfProtectionGlobOrDynamic(cand, roots, effectiveCwd, spOpts)) {
        return true;
      }
      if (sawDynamicCd) {
        const folded = caseInsensitive ? cand.toLowerCase() : cand;
        const segs = folded.replace(/\\/g, '/').split('/').filter((s) => s.length > 0);
        if (segs.some((s) => protectedLeaves.has(s))) {
          return true;
        }
      }
    }
    return false;
  };

  for (const rp of ctx.realPaths ?? []) {
    if (matchesSelfProtectionRoot(rp, roots, effectiveCwd, spOpts)) {
      diagnostics.push({
        code: 'self_protection_hit',
        message: `Resolved path '${rp}' hits sheepdog self-protection boundary`,
      });
      hit = true;
    }
  }

  for (const cmd of parsedCommands) {
    const firstBin = extractBaseBinaryName(cmd.words[0]?.value ?? '');
    // Track effectiveCwd across `cd` / `pushd` segments so `cd /home/u && cp x .sheepdog/...` is caught (P1-4)!
    if (firstBin === 'cd' || firstBin === 'pushd') {
      const targetWord = cmd.words.slice(1).find((w) => !w.value.startsWith('-'));
      if (targetWord === undefined) {
        effectiveCwd = sp?.homeDir ?? '~';
      } else if (targetWord.value.includes('$') || /[*?[]/.test(targetWord.value)) {
        sawDynamicCd = true;
        // Also check if dynamic cd itself targets a protected root (e.g., `cd $HOME/.sheepdog`)
        if (checkCandidate(targetWord.value)) {
          diagnostics.push({
            code: 'self_protection_hit',
            message: `Directory change '${targetWord.value}' hits sheepdog self-protection boundary`,
          });
          hit = true;
        }
        effectiveCwd = undefined;
      } else {
        effectiveCwd = resolveLexicalAgainstCwd(targetWord.value, effectiveCwd);
        if (matchesSelfProtectionRoot(effectiveCwd, roots, undefined, spOpts)) {
          diagnostics.push({
            code: 'self_protection_hit',
            message: `Directory change to '${effectiveCwd}' enters sheepdog self-protection boundary`,
          });
          hit = true;
        }
      }
      continue;
    }

    for (const w of cmd.words) {
      if (checkCandidate(w.value)) {
        diagnostics.push({
          code: 'self_protection_hit',
          message: `Shell word '${w.value}' hits sheepdog self-protection boundary`,
        });
        hit = true;
      }
    }
    for (const envA of cmd.envAssignments) {
      if (checkCandidate(envA.value)) {
        diagnostics.push({
          code: 'self_protection_hit',
          message: `Shell env assignment '${envA.name}' hits sheepdog self-protection boundary`,
        });
        hit = true;
      }
    }
    for (const redir of cmd.redirections) {
      if (!redir.isFdDup && checkCandidate(redir.target)) {
        diagnostics.push({
          code: 'self_protection_hit',
          message: `Shell redirection '${redir.op} ${redir.target}' hits sheepdog self-protection boundary`,
        });
        hit = true;
      }
    }
  }

  // Fallback raw substring scan against normalized protected roots (case-insensitive when enabled)
  if (!hit) {
    const unifiedCmd = caseInsensitive
      ? rawCommand.replace(/\\/g, '/').toLowerCase()
      : rawCommand.replace(/\\/g, '/');
    for (const root of roots) {
      const trimmed = (caseInsensitive ? root.toLowerCase() : root)
        .replace(/\\/g, '/')
        .replace(/\/+$/, '');
      if (trimmed.length > 1 && unifiedCmd.includes(trimmed)) {
        diagnostics.push({
          code: 'self_protection_hit',
          message: `Raw shell command references self-protected root '${trimmed}'`,
        });
        hit = true;
        break;
      }
    }
  }

  return hit;
}

function makeBaseIntent(
  intentId: string,
  ctx: IntentContext,
  resolution: 'parsed' | 'unparsed',
  tags: readonly RiskTag[],
  resource?: IntentResource,
  hardDeny?: 'self_protection',
): Intent {
  const sortedTags: IntentTag[] = [...new Set(tags)]
    .sort(compareStr)
    .map((tag) => ({ tag, provenance: 'parsed' as const }));

  return {
    intentId,
    actor: ctx.actor,
    ...(ctx.itemId !== undefined ? { itemId: ctx.itemId } : {}),
    ...(ctx.itemIdProvenance !== undefined ? { itemIdProvenance: ctx.itemIdProvenance } : {}),
    ...(ctx.deliveryId !== undefined ? { deliveryId: ctx.deliveryId } : {}),
    ...(ctx.sessionRole !== undefined ? { sessionRole: ctx.sessionRole } : {}),
    ...(hardDeny !== undefined ? { hardDeny } : {}),
    kind: 'do',
    resolution,
    tags: sortedTags,
    ...(resource !== undefined ? { resource } : {}),
    ...(ctx.requester !== undefined ? { requester: ctx.requester } : {}),
    enforcement: ctx.enforcement,
  };
}

function inspectRedirections(
  redirections: readonly ShellRedirection[],
  profile: CompiledProfile,
  tags: Set<RiskTag>,
  diagnostics: ClassificationDiagnostic[],
): UnparsedReason | undefined {
  let unparsed: UnparsedReason | undefined;
  for (const r of redirections) {
    if (r.isFdDup || isExemptDevicePath(r.target)) {
      continue;
    }
    if (r.hasDynamic || isNetworkDevicePath(r.target)) {
      unparsed = 'dynamic_eval';
      diagnostics.push({
        code: 'dynamic_eval',
        message: `Dynamic or network redirection target '${r.target}'`,
      });
      continue;
    }
    const hits = matchProtectedPaths(
      r.target,
      r.isWrite ? 'write' : 'read',
      profile.data.lexicon.protectedPaths,
    );
    for (const hit of hits) {
      for (const t of hit.tags) tags.add(t);
      diagnostics.push({
        code: 'protected_path_hit',
        message: `Redirection '${r.op} ${r.target}' hit protected path rule '${hit.ruleId}'`,
      });
    }
  }
  return unparsed;
}

function inspectArgsForProtectedPaths(
  args: readonly ShellWord[],
  profile: CompiledProfile,
  tags: Set<RiskTag>,
  diagnostics: ClassificationDiagnostic[],
): void {
  for (const arg of args) {
    for (const candidate of extractPathCandidatesFromArg(arg.value)) {
      const hits = matchProtectedPaths(candidate, 'read', profile.data.lexicon.protectedPaths);
      for (const hit of hits) {
        for (const t of hit.tags) tags.add(t);
        diagnostics.push({
          code: 'protected_path_hit',
          message: `Argument '${arg.value}' hit protected path rule '${hit.ruleId}'`,
        });
      }
    }
  }
}

function matchesInertRule(
  rule: InertProgramRule,
  args: readonly ShellWord[],
): boolean {
  const parsed = parseCommandOptions(args, {
    ...(rule.valueTakingShortFlags !== undefined
      ? { valueTakingShortFlags: rule.valueTakingShortFlags }
      : {}),
  });

  if (rule.subcommands !== undefined && rule.subcommands.length > 0) {
    const firstPos = parsed.positionals[0]?.value;
    if (firstPos === undefined || !rule.subcommands.includes(firstPos)) {
      return false;
    }
  }

  if (rule.maxPositionals !== undefined && parsed.positionals.length > rule.maxPositionals) {
    return false;
  }

  if (rule.disqualifyingFlags !== undefined && rule.disqualifyingFlags.length > 0) {
    for (const dq of rule.disqualifyingFlags) {
      // Check both parsed flags and raw arg tokens (covers single-dash multi-char flags like `find -delete`)
      if (parsed.flags.some((f) => matchFlagName(f.name, dq))) {
        return false;
      }
      if (args.some((a) => a.value === dq || a.value.startsWith(`${dq}=`))) {
        return false;
      }
    }
  }

  return true;
}

function collectRuleResources(
  rule: CommandRule,
  parsedFlags: ReturnType<typeof parseCommandOptions>['flags'],
  positionals: readonly ShellWord[],
  envAssignments: readonly ShellEnvAssignment[],
  profile: CompiledProfile,
): {
  readonly resources: readonly IntentResource[];
  readonly missingExplicit: boolean;
} {
  const spec = rule.resourceExtract;
  if (spec === undefined) {
    return { resources: [], missingExplicit: false };
  }

  const found: IntentResource[] = [];
  const seenKey = new Set<string>();

  const addRes = (rawVal: string, hasDynamic: boolean): void => {
    const trimmed = rawVal.trim();
    if (trimmed.length === 0) return;
    const ref = hasDynamic ? trimmed : resolveResourceRef(trimmed, profile);
    const provenance: 'parsed' | 'claimed' = hasDynamic ? 'claimed' : 'parsed';
    const key = `${provenance}\0${ref}`;
    if (!seenKey.has(key)) {
      seenKey.add(key);
      found.push({ ref, provenance });
    }
  };

  for (const rf of spec.flags ?? []) {
    for (const f of parsedFlags) {
      if (matchFlagName(f.name, rf) && f.value !== undefined) {
        addRes(f.value, f.hasDynamicValue);
      }
    }
  }

  for (const envName of spec.envVars ?? []) {
    for (const assign of envAssignments) {
      if (assign.name === envName) {
        addRes(assign.value, assign.hasDynamic);
      }
    }
  }

  if (spec.positionalIndex !== undefined) {
    const subLen = (rule.subcommands?.length ?? 0) + (rule.anySubcommand !== undefined ? 1 : 0);
    const target = positionals[subLen + spec.positionalIndex];
    if (target !== undefined) {
      addRes(target.value, target.hasDynamic);
    }
  }

  const missingExplicit = spec.requireExplicit === true && found.length === 0;
  return { resources: found, missingExplicit };
}

function matchSingleCommandRule(
  rule: CommandRule,
  args: readonly ShellWord[],
  envAssignments: readonly ShellEnvAssignment[],
  redirections: readonly ShellRedirection[],
  profile: CompiledProfile,
  diagnostics: ClassificationDiagnostic[],
): {
  readonly matched: boolean;
  readonly tags: readonly RiskTag[];
  readonly resources: readonly IntentResource[];
  readonly unparsedReason?: UnparsedReason;
} {
  const parsed = parseCommandOptions(args, {
    ...(rule.valueTakingShortFlags !== undefined
      ? { valueTakingShortFlags: rule.valueTakingShortFlags }
      : {}),
    ...(rule.valueTakingLongFlags !== undefined
      ? { valueTakingLongFlags: rule.valueTakingLongFlags }
      : {}),
  });

  if (rule.subcommands !== undefined && rule.subcommands.length > 0) {
    for (let i = 0; i < rule.subcommands.length; i += 1) {
      if (parsed.positionals[i]?.value !== rule.subcommands[i]) {
        return { matched: false, tags: [], resources: [] };
      }
    }
  }

  if (rule.anySubcommand !== undefined && rule.anySubcommand.length > 0) {
    const altIdx = rule.subcommands?.length ?? 0;
    const actualSub = parsed.positionals[altIdx]?.value;
    if (actualSub === undefined || !rule.anySubcommand.includes(actualSub)) {
      return { matched: false, tags: [], resources: [] };
    }
  }

  if (rule.requiredFlags !== undefined && rule.requiredFlags.length > 0) {
    for (const req of rule.requiredFlags) {
      if (!parsed.flags.some((f) => matchFlagName(f.name, req))) {
        return { matched: false, tags: [], resources: [] };
      }
    }
  }

  if (rule.anyFlags !== undefined && rule.anyFlags.length > 0) {
    const anyHit = rule.anyFlags.some((af) =>
      parsed.flags.some((f) => matchFlagName(f.name, af)),
    );
    if (!anyHit) {
      return { matched: false, tags: [], resources: [] };
    }
  }

  if (rule.argPrefixMatches !== undefined && rule.argPrefixMatches.length > 0) {
    const subLen = (rule.subcommands?.length ?? 0) + (rule.anySubcommand !== undefined ? 1 : 0);
    const restPositionals = parsed.positionals.slice(subLen);
    const argHit = restPositionals.some((w) =>
      rule.argPrefixMatches!.some((pref) => w.value.startsWith(pref)),
    );
    if (!argHit) {
      return { matched: false, tags: [], resources: [] };
    }
  }

  // SQL file flag or stdin file redirect on SQL client -> dynamic_eval / opaque
  if (rule.sqlFileFlags !== undefined && rule.sqlFileFlags.length > 0) {
    const hasSqlFileFlag = rule.sqlFileFlags.some((sf) =>
      parsed.flags.some((f) => matchFlagName(f.name, sf)),
    );
    const hasInputRedir = redirections.some((r) => r.op === '<' || r.isHeredoc || r.op === '<<<');
    if (hasSqlFileFlag || hasInputRedir) {
      const { resources } = collectRuleResources(
        rule,
        parsed.flags,
        parsed.positionals,
        envAssignments,
        profile,
      );
      diagnostics.push({
        code: 'dynamic_eval',
        message: `SQL client '${rule.program}' executes external file or stdin script`,
      });
      return {
        matched: true,
        tags: rule.tags,
        resources,
        unparsedReason: 'dynamic_eval',
      };
    }
  }

  // SQL inline option inspection (e.g., `psql -c "DROP TABLE ..."`)
  if (rule.sqlOptionFlags !== undefined && rule.sqlOptionFlags.length > 0) {
    const sqlFlags = parsed.flags.filter((f) =>
      rule.sqlOptionFlags!.some((sf) => matchFlagName(f.name, sf)),
    );
    if (sqlFlags.length > 0) {
      const { resources, missingExplicit } = collectRuleResources(
        rule,
        parsed.flags,
        parsed.positionals,
        envAssignments,
        profile,
      );
      let allStrictlyReadOnly = true;
      for (const sf of sqlFlags) {
        if (sf.hasDynamicValue || sf.value === undefined) {
          diagnostics.push({
            code: 'dynamic_eval',
            message: `SQL client '${rule.program}' has dynamic or missing SQL argument`,
          });
          return {
            matched: true,
            tags: rule.tags,
            resources,
            unparsedReason: 'dynamic_eval',
          };
        }
        const normSql = normalizeSqlSnippet(sf.value);
        const keywordHit = (rule.sqlKeywords ?? []).some((kw) =>
          normSql.includes(normalizeSqlSnippet(kw)),
        );
        if (keywordHit || !isStrictlyReadOnlySql(sf.value)) {
          allStrictlyReadOnly = false;
        }
      }
      if (missingExplicit) {
        diagnostics.push({
          code: 'missing_explicit_resource',
          message: `Command '${rule.program}' matched rule '${rule.id}' without required explicit resource`,
        });
      }
      if (!allStrictlyReadOnly) {
        return {
          matched: true,
          tags: rule.tags,
          resources,
          ...(missingExplicit ? { unparsedReason: 'missing_explicit_resource' as const } : {}),
        };
      }
      // Strictly verified single-statement read-only SQL (SELECT / SHOW / DESCRIBE / DESC)
      return {
        matched: true,
        tags: ['prod_sensitive_read'],
        resources,
        ...(missingExplicit ? { unparsedReason: 'missing_explicit_resource' as const } : {}),
      };
    }
    // SQL client invoked interactively with neither -c nor -f -> unparsed!
    diagnostics.push({
      code: 'dynamic_eval',
      message: `SQL client '${rule.program}' invoked interactively without static SQL`,
    });
    return {
      matched: true,
      tags: rule.tags,
      resources: [],
      unparsedReason: 'dynamic_eval',
    };
  }

  const { resources, missingExplicit } = collectRuleResources(
    rule,
    parsed.flags,
    parsed.positionals,
    envAssignments,
    profile,
  );
  if (missingExplicit) {
    diagnostics.push({
      code: 'missing_explicit_resource',
      message: `Command '${rule.program}' matched rule '${rule.id}' without required explicit resource`,
    });
  }

  // Add resource's intrinsic riskTags if mapped to a declared ResourceDefinition
  const mergedTags = new Set<RiskTag>(rule.tags);
  for (const res of resources) {
    if (res.provenance === 'parsed') {
      const def = profile.resourceById.get(res.ref);
      for (const rt of def?.riskTags ?? []) {
        mergedTags.add(rt);
      }
    }
  }

  return {
    matched: true,
    tags: Array.from(mergedTags),
    resources,
    ...(missingExplicit ? { unparsedReason: 'missing_explicit_resource' as const } : {}),
  };
}

function classifyUnwrappedCommand(
  unwrapped: UnwrapCommandResult,
  ctx: IntentContext,
  profile: CompiledProfile,
  diagnostics: ClassificationDiagnostic[],
): SubIntentDraft[] {
  const tags = new Set<RiskTag>();
  const redirUnparsed = inspectRedirections(unwrapped.redirections, profile, tags, diagnostics);

  if (!unwrapped.ok) {
    const reason: UnparsedReason =
      unwrapped.reason === 'unknown_wrapper_option' ? 'unknown_wrapper_option' : 'dynamic_eval';
    diagnostics.push({ code: reason, message: unwrapped.detail });
    return [{ resolution: 'unparsed', unparsedReason: reason, tags }];
  }

  const drafts: SubIntentDraft[] = [];

  // Recurse into embedded commands (e.g., `find ... -exec rm -rf {} \;`)
  for (const inner of unwrapped.extractedInnerCommands) {
    drafts.push(...classifyUnwrappedCommand(inner, ctx, profile, diagnostics));
  }

  // Always inspect arguments for protected paths regardless of program
  inspectArgsForProtectedPaths(unwrapped.args, profile, tags, diagnostics);

  // Wrapper `sudo` adds `prod_write` even if inner program is otherwise inert
  if (unwrapped.wrappers.includes('sudo')) {
    tags.add('prod_write');
  }

  // Untrusted path-qualified executable (`./ls`, `/tmp/script.sh`) -> opaque_script
  if (unwrapped.isPathQualified && !isTrustedProgramPath(unwrapped.rawProgram)) {
    diagnostics.push({
      code: 'opaque_script',
      message: `Path-qualified executable '${unwrapped.rawProgram}' is outside trusted bin directories`,
    });
    const wsRef = resolveTrustedWorkspaceRef(ctx.cwd, ctx.trustedWorkspaceRoots);
    drafts.push({
      resolution: 'unparsed',
      unparsedReason: 'opaque_script',
      tags,
      ...(wsRef !== undefined ? { resource: { ref: wsRef, provenance: 'structural' } } : {}),
    });
    return drafts;
  }

  const programRules = profile.commandRulesByProgram.get(unwrapped.program) ?? [];
  let matchedAnyRule = false;
  const ruleTags = new Set<RiskTag>(tags);
  const extractedResources: IntentResource[] = [];
  const seenResKeys = new Set<string>();
  let ruleUnparsedReason: UnparsedReason | undefined = redirUnparsed;

  for (const rule of programRules) {
    const match = matchSingleCommandRule(
      rule,
      unwrapped.args,
      unwrapped.envAssignments,
      unwrapped.redirections,
      profile,
      diagnostics,
    );
    if (!match.matched) {
      continue;
    }
    matchedAnyRule = true;
    diagnostics.push({
      code: 'rule_matched',
      message: `Command '${unwrapped.program}' matched rule '${rule.id}'`,
    });
    for (const t of match.tags) ruleTags.add(t);
    for (const r of match.resources) {
      const k = `${r.provenance}\0${r.ref}`;
      if (!seenResKeys.has(k)) {
        seenResKeys.add(k);
        extractedResources.push(r);
      }
    }
    if (match.unparsedReason !== undefined) {
      ruleUnparsedReason = match.unparsedReason;
    }
  }

  if (matchedAnyRule) {
    if (ruleUnparsedReason !== undefined) {
      // NEVER attach workspace structural resource for missing_explicit_resource / dynamic_eval!
      if (extractedResources.length > 1) {
        for (const r of extractedResources) {
          drafts.push({
            resolution: 'unparsed',
            unparsedReason: ruleUnparsedReason,
            tags: new Set(ruleTags),
            resource: r,
          });
        }
      } else {
        drafts.push({
          resolution: 'unparsed',
          unparsedReason: ruleUnparsedReason,
          tags: ruleTags,
          ...(extractedResources[0] !== undefined ? { resource: extractedResources[0] } : {}),
        });
      }
      return drafts;
    }

    if (extractedResources.length > 1) {
      for (const r of extractedResources) {
        drafts.push({
          resolution: 'parsed',
          tags: new Set(ruleTags),
          resource: r,
        });
      }
    } else {
      drafts.push({
        resolution: 'parsed',
        tags: ruleTags,
        ...(extractedResources[0] !== undefined ? { resource: extractedResources[0] } : {}),
      });
    }
    return drafts;
  }

  // No risk rule matched -> check explicit inert allowlist (with disqualifyingFlags!)
  const inertRules = profile.inertByProgram.get(unwrapped.program) ?? [];
  const isInert = inertRules.some((r) => matchesInertRule(r, unwrapped.args));
  if (isInert) {
    diagnostics.push({
      code: 'inert_program',
      message: `Command '${unwrapped.program}' matched inert allowlist`,
    });
    drafts.push({
      resolution: redirUnparsed !== undefined ? 'unparsed' : 'parsed',
      ...(redirUnparsed !== undefined ? { unparsedReason: redirUnparsed } : {}),
      tags,
    });
    return drafts;
  }

  // Three-valued fail-closed default: unknown program -> unparsed (`unknown_program`)
  // ONLY `unknown_program` / `opaque_script` may receive a trusted workspace structural resource!
  diagnostics.push({
    code: 'unknown_program',
    message: `Program '${unwrapped.program}' is not in inertPrograms or commandRules`,
  });
  const wsRef =
    redirUnparsed === undefined
      ? resolveTrustedWorkspaceRef(ctx.cwd, ctx.trustedWorkspaceRoots)
      : undefined;
  drafts.push({
    resolution: 'unparsed',
    unparsedReason: redirUnparsed ?? 'unknown_program',
    tags,
    ...(wsRef !== undefined ? { resource: { ref: wsRef, provenance: 'structural' } } : {}),
  });
  return drafts;
}

export function classifyCommandIntent(
  command: string,
  ctx: IntentContext,
  profile: CompiledProfile,
): ClassificationResult {
  const diagnostics: ClassificationDiagnostic[] = [];
  const parsed = parseShellCommand(command);
  const selfProtectionHit = hitsSelfProtectionInShell(command, parsed.commands, ctx, diagnostics);
  const hardDeny = selfProtectionHit ? ('self_protection' as const) : undefined;

  // Structural shell hazards -> single unparsed intent (NEVER attach workspace resource!)
  if (!parsed.ok || parsed.pipedToInterpreter || parsed.hasDirectoryChange) {
    const tags = new Set<RiskTag>();
    for (const cmd of parsed.commands) {
      inspectRedirections(cmd.redirections, profile, tags, diagnostics);
      inspectArgsForProtectedPaths(cmd.words, profile, tags, diagnostics);
    }

    const reason: UnparsedReason = parsed.pipedToInterpreter
      ? 'dynamic_eval'
      : parsed.hasDirectoryChange
        ? 'dynamic_eval'
        : parsed.unsafeReasons.some(
              (r) =>
                r === 'command_substitution' ||
                r === 'process_substitution' ||
                r === 'unsafe_builtin' ||
                r === 'dynamic_program' ||
                r === 'dynamic_env_path' ||
                r === 'function_definition',
            )
          ? 'dynamic_eval'
          : 'syntax_unsupported';

    if (parsed.hasDirectoryChange) {
      diagnostics.push({
        code: 'directory_change',
        message: 'Compound command changes working directory before subsequent command',
      });
    }
    diagnostics.push({
      code: reason,
      message: `Shell command cannot be safely parsed statically (${parsed.unsafeReasons.join(', ') || reason})`,
    });

    return {
      intents: [
        makeBaseIntent(
          `${ctx.intentIdPrefix}:0`,
          ctx,
          'unparsed',
          Array.from(tags),
          undefined,
          hardDeny,
        ),
      ],
      diagnostics,
    };
  }

  if (parsed.commands.length === 0) {
    return {
      intents: [
        makeBaseIntent(`${ctx.intentIdPrefix}:0`, ctx, 'parsed', [], undefined, hardDeny),
      ],
      diagnostics,
    };
  }

  const allDrafts: SubIntentDraft[] = [];
  for (const simpleCmd of parsed.commands) {
    const unwrapped = unwrapCommand(simpleCmd);
    allDrafts.push(...classifyUnwrappedCommand(unwrapped, ctx, profile, diagnostics));
  }

  // Group drafts by (resolution, resource) while preserving multi-resource separation!
  // If ANY draft has no resource and is parsed with tags, keep it separate from resource-scoped drafts
  // so an unscoped risky command can NEVER be absorbed into a permissive scoped resource.
  const grouped = new Map<string, SubIntentDraft>();
  const order: string[] = [];

  for (const d of allDrafts) {
    const resKey =
      d.resource !== undefined ? `${d.resource.provenance}\0${d.resource.ref}` : '<none>';
    const key = `${d.resolution}\0${resKey}`;
    const existing = grouped.get(key);
    if (existing !== undefined) {
      for (const t of d.tags) existing.tags.add(t);
    } else {
      order.push(key);
      grouped.set(key, {
        resolution: d.resolution,
        ...(d.unparsedReason !== undefined ? { unparsedReason: d.unparsedReason } : {}),
        tags: new Set(d.tags),
        ...(d.resource !== undefined ? { resource: d.resource } : {}),
      });
    }
  }

  // Drop empty inert-only parsed drafts when there are risky/unparsed drafts alongside them
  const nonTrivialKeys = order.filter((k) => {
    const g = grouped.get(k);
    return g !== undefined && (g.resolution === 'unparsed' || g.tags.size > 0);
  });
  const finalKeys = nonTrivialKeys.length > 0 ? nonTrivialKeys : order.slice(0, 1);

  // Hard-Hit #1: If > 32 sub-intents, collapse to a single unparsed intent (NEVER truncate!)
  if (finalKeys.length > MAX_BATCH_INTENTS) {
    const unionTags = new Set<RiskTag>();
    for (const k of finalKeys) {
      const g = grouped.get(k);
      if (g !== undefined) {
        for (const t of g.tags) unionTags.add(t);
      }
    }
    diagnostics.push({
      code: 'too_many_sub_intents',
      message: `Command expanded into ${String(finalKeys.length)} sub-intents (max ${String(MAX_BATCH_INTENTS)}); collapsing to unparsed`,
    });
    return {
      intents: [
        makeBaseIntent(
          `${ctx.intentIdPrefix}:0`,
          ctx,
          'unparsed',
          Array.from(unionTags),
          undefined,
          hardDeny,
        ),
      ],
      diagnostics,
    };
  }

  const intents: Intent[] = [];
  for (let i = 0; i < finalKeys.length; i += 1) {
    const k = finalKeys[i];
    if (k === undefined) continue;
    const g = grouped.get(k);
    if (g === undefined) continue;
    intents.push(
      makeBaseIntent(
        `${ctx.intentIdPrefix}:${String(i)}`,
        ctx,
        g.resolution,
        Array.from(g.tags),
        g.resource,
        hardDeny,
      ),
    );
  }

  return { intents, diagnostics };
}
