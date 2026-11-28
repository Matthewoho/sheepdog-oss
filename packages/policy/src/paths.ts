import type { RiskTag } from '@sheepdog/kernel';
import type { ProtectedPathRule } from '@sheepdog/profile';

const EXEMPT_DEVICE_PATHS = new Set([
  '/dev/null',
  '/dev/stdin',
  '/dev/stdout',
  '/dev/stderr',
  '/dev/tty',
]);

export function isExemptDevicePath(rawPath: string): boolean {
  return EXEMPT_DEVICE_PATHS.has(rawPath);
}

export function isNetworkDevicePath(rawPath: string): boolean {
  return rawPath.startsWith('/dev/tcp/') || rawPath.startsWith('/dev/udp/');
}

/**
 * Pure lexical path normalization (resolves `.` and `..`, collapses repeated `/`,
 * preserves leading `~/` or `/` without touching the filesystem).
 */
export function normalizeLexicalPath(rawPath: string): string {
  const unified = rawPath.replace(/\\/g, '/');
  const isHome = unified === '~' || unified.startsWith('~/');
  const isAbs = unified.startsWith('/');
  const parts = unified.split('/');
  const stack: string[] = [];

  for (let i = 0; i < parts.length; i += 1) {
    const seg = parts[i];
    if (seg === undefined || seg === '' || seg === '.') {
      continue;
    }
    if (i === 0 && seg === '~') {
      stack.push('~');
      continue;
    }
    if (seg === '..') {
      const top = stack[stack.length - 1];
      if (top !== undefined && top !== '..' && top !== '~') {
        stack.pop();
      } else if (!isAbs && !isHome) {
        stack.push('..');
      }
      continue;
    }
    stack.push(seg);
  }

  if (isAbs) {
    return `/${stack.join('/')}`;
  }
  if (isHome) {
    return stack.length === 0 ? '~' : stack.join('/');
  }
  return stack.join('/');
}

/**
 * Normalizes home-like absolute paths (`/home/<name>/...` or macOS home dirs)
 * into a `~/...` alias in addition to the raw normalized path, so rules written as
 * `~/.ssh/*` catch both `~/.ssh/id_rsa` and `/home/alice/.ssh/id_rsa`.
 */
function expandPathCandidates(rawPath: string): readonly string[] {
  const norm = normalizeLexicalPath(rawPath);
  const candidates = [norm];
  const segments = norm.split('/').filter((s) => s.length > 0);
  if (
    norm.startsWith('/') &&
    segments.length >= 2 &&
    (segments[0] === 'Users' || segments[0] === 'home')
  ) {
    const rest = segments.slice(2).join('/');
    candidates.push(rest.length > 0 ? `~/${rest}` : '~');
  }
  return candidates;
}

function matchSegmentWildcard(patternSeg: string, valueSeg: string): boolean {
  if (patternSeg === '*') {
    return true;
  }
  if (!patternSeg.includes('*')) {
    return patternSeg === valueSeg;
  }
  // Linear wildcard matching within a single path segment (no regex / no backtracking explosion)
  const parts = patternSeg.split('*');
  let pos = 0;
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];
    if (part === undefined) continue;
    if (i === 0) {
      if (!valueSeg.startsWith(part)) return false;
      pos = part.length;
    } else if (i === parts.length - 1) {
      if (part.length > 0 && (!valueSeg.endsWith(part) || valueSeg.length - part.length < pos)) {
        return false;
      }
    } else if (part.length > 0) {
      const idx = valueSeg.indexOf(part, pos);
      if (idx === -1) return false;
      pos = idx + part.length;
    }
  }
  return true;
}

function matchPathPatternSegments(
  patSegs: readonly string[],
  valSegs: readonly string[],
): boolean {
  // Iterative DP over segment arrays (O(patSegs.length * valSegs.length), bounded & zero ReDoS)
  const m = patSegs.length;
  const n = valSegs.length;
  let prev = new Array<boolean>(n + 1).fill(false);
  prev[0] = true;

  for (let i = 1; i <= m; i += 1) {
    const p = patSegs[i - 1];
    const curr = new Array<boolean>(n + 1).fill(false);
    if (p === '**') {
      curr[0] = prev[0] === true;
      for (let j = 1; j <= n; j += 1) {
        curr[j] = prev[j] === true || curr[j - 1] === true;
      }
    } else if (p !== undefined) {
      for (let j = 1; j <= n; j += 1) {
        const v = valSegs[j - 1];
        if (v !== undefined && prev[j - 1] === true && matchSegmentWildcard(p, v)) {
          curr[j] = true;
        }
      }
    }
    prev = curr;
  }

  return prev[n] === true;
}

export function matchPathPattern(pattern: string, rawPath: string): boolean {
  const normPattern = normalizeLexicalPath(pattern);
  const patSegs = normPattern.split('/').filter((s) => s.length > 0);
  const candidates = expandPathCandidates(rawPath);

  for (const cand of candidates) {
    const valSegs = cand.split('/').filter((s) => s.length > 0);
    if (matchPathPatternSegments(patSegs, valSegs)) {
      return true;
    }
    // Directory prefix match: if pattern ends with `/*`, also match nested paths underneath
    if (patSegs[patSegs.length - 1] === '*' && patSegs.length >= 2) {
      const prefixSegs = patSegs.slice(0, -1);
      if (valSegs.length > prefixSegs.length) {
        let allPrefixMatch = true;
        for (let k = 0; k < prefixSegs.length; k += 1) {
          const ps = prefixSegs[k];
          const vs = valSegs[k];
          if (ps === undefined || vs === undefined || !matchSegmentWildcard(ps, vs)) {
            allPrefixMatch = false;
            break;
          }
        }
        if (allPrefixMatch) {
          return true;
        }
      }
    }
  }
  return false;
}

export function matchProtectedPaths(
  rawPath: string,
  mode: 'read' | 'write',
  rules: readonly ProtectedPathRule[],
): readonly { readonly ruleId: string; readonly tags: readonly RiskTag[] }[] {
  if (rawPath.length === 0 || isExemptDevicePath(rawPath)) {
    return [];
  }
  const hits: { readonly ruleId: string; readonly tags: readonly RiskTag[] }[] = [];
  for (const rule of rules) {
    if (mode === 'read' && rule.appliesTo === 'write_only') {
      continue;
    }
    for (const pat of rule.pathPatterns) {
      if (matchPathPattern(pat, rawPath)) {
        hits.push({ ruleId: rule.id, tags: rule.tags });
        break;
      }
    }
  }
  return hits;
}

/**
 * Resolves a structural workspace resource ref ONLY if `cwd` is strictly contained
 * within one of `trustedWorkspaceRoots` (after lexical normalization).
 */
export function resolveTrustedWorkspaceRef(
  cwd: string | undefined,
  trustedRoots: readonly string[] | undefined,
): string | undefined {
  if (cwd === undefined || trustedRoots === undefined || trustedRoots.length === 0) {
    return undefined;
  }
  const normCwd = normalizeLexicalPath(cwd);
  for (const root of trustedRoots) {
    const normRoot = normalizeLexicalPath(root);
    if (normRoot.length === 0 || normRoot === '/') {
      continue;
    }
    if (normCwd === normRoot || normCwd.startsWith(`${normRoot}/`)) {
      return `workspace:${normRoot}`;
    }
  }
  return undefined;
}

/**
 * Resolves a lexical path against `cwd` when relative, preserving absolute and `~/` paths.
 */
export function resolveLexicalAgainstCwd(rawPath: string, cwd?: string): string {
  const unified = rawPath.replace(/\\/g, '/');
  if (unified.startsWith('/') || unified === '~' || unified.startsWith('~/')) {
    return normalizeLexicalPath(unified);
  }
  if (cwd !== undefined && cwd.length > 0) {
    return normalizeLexicalPath(`${cwd.replace(/\\/g, '/')}/${unified}`);
  }
  return normalizeLexicalPath(unified);
}

export interface SelfProtectionMatchOptions {
  readonly homeDir?: string;
  readonly caseInsensitive?: boolean;
}

function expandHomeVars(rawPath: string, homeDir?: string): string {
  const replacement = homeDir !== undefined && homeDir.trim().length > 0 ? homeDir.trim() : '~';
  return rawPath
    .replace(/^\$\{HOME\}(?=\/|$)/, replacement)
    .replace(/^\$HOME(?=\/|$)/, replacement);
}

function maybeFoldCase(value: string, caseInsensitive: boolean): string {
  return caseInsensitive ? value.toLowerCase() : value;
}

function matchGlobPatternSegment(patSeg: string, valSeg: string): boolean {
  // Supports `*`, `?`, and `[...]` character classes in O(m * n) with zero regex backtracking
  const m = patSeg.length;
  const n = valSeg.length;
  const dp: boolean[][] = Array.from({ length: m + 1 }, () => new Array<boolean>(n + 1).fill(false));
  const row0 = dp[0];
  if (row0 !== undefined) row0[0] = true;

  let i = 0;
  let pi = 0;
  interface GlobToken {
    readonly kind: 'star' | 'qmark' | 'class' | 'lit';
    readonly ch?: string;
    readonly chars?: string;
    readonly negated?: boolean;
  }
  const tokens: GlobToken[] = [];
  while (i < m) {
    const ch = patSeg[i];
    if (ch === '*') {
      tokens.push({ kind: 'star' });
      i += 1;
    } else if (ch === '?') {
      tokens.push({ kind: 'qmark' });
      i += 1;
    } else if (ch === '[') {
      const closeIdx = patSeg.indexOf(']', i + 1);
      if (closeIdx > i + 1) {
        const inner = patSeg.slice(i + 1, closeIdx);
        const negated = inner.startsWith('!') || inner.startsWith('^');
        tokens.push({ kind: 'class', chars: negated ? inner.slice(1) : inner, negated });
        i = closeIdx + 1;
      } else {
        tokens.push({ kind: 'lit', ch });
        i += 1;
      }
    } else if (ch !== undefined) {
      tokens.push({ kind: 'lit', ch });
      i += 1;
    }
    pi += 1;
    if (pi > 256) break;
  }

  let prev = new Array<boolean>(n + 1).fill(false);
  prev[0] = true;
  for (const tok of tokens) {
    const curr = new Array<boolean>(n + 1).fill(false);
    if (tok.kind === 'star') {
      curr[0] = prev[0] === true;
      for (let j = 1; j <= n; j += 1) {
        curr[j] = prev[j] === true || curr[j - 1] === true;
      }
    } else {
      for (let j = 1; j <= n; j += 1) {
        if (prev[j - 1] !== true) continue;
        const vc = valSeg[j - 1];
        if (vc === undefined) continue;
        if (tok.kind === 'qmark') {
          curr[j] = true;
        } else if (tok.kind === 'lit') {
          curr[j] = tok.ch === vc;
        } else if (tok.kind === 'class' && tok.chars !== undefined) {
          let inClass = false;
          for (let ci = 0; ci < tok.chars.length; ci += 1) {
            const c0 = tok.chars[ci];
            const c1 = tok.chars[ci + 1];
            const c2 = tok.chars[ci + 2];
            if (c0 !== undefined && c1 === '-' && c2 !== undefined) {
              if (vc >= c0 && vc <= c2) inClass = true;
              ci += 2;
            } else if (c0 === vc) {
              inClass = true;
            }
          }
          curr[j] = tok.negated ? !inClass : inClass;
        }
      }
    }
    prev = curr;
  }
  return prev[n] === true;
}

function collectNormalizedRootCandidates(
  protectedRoots: readonly string[],
  homeDir: string | undefined,
  caseInsensitive: boolean,
): readonly string[] {
  const out = new Set<string>();
  for (const root of protectedRoots) {
    if (root.trim().length === 0) continue;
    const expanded = expandHomeVars(root, homeDir);
    const normRoot = normalizeLexicalPath(expanded);
    if (normRoot.length === 0 || normRoot === '/' || normRoot === '~') continue;
    for (const rc of expandPathCandidates(normRoot)) {
      out.add(maybeFoldCase(rc, caseInsensitive));
    }
    if (homeDir !== undefined && homeDir.trim().length > 0) {
      const normHome = normalizeLexicalPath(homeDir.trim());
      if (normRoot === normHome) continue;
      if (normRoot.startsWith(`${normHome}/`)) {
        out.add(maybeFoldCase(`~/${normRoot.slice(normHome.length + 1)}`, caseInsensitive));
      }
    }
  }
  return Array.from(out);
}

/**
 * Un-overridable self-protection check: returns true if `rawPath` (or any of its
 * home-expanded forms, optionally resolved against `cwd`) equals or sits beneath
 * any configured protected root directory/file.
 * Case-insensitive by default (`caseInsensitive !== false`) to prevent macOS/Windows case bypasses (P1-2).
 */
export function matchesSelfProtectionRoot(
  rawPath: string,
  protectedRoots: readonly string[] | undefined,
  cwd?: string,
  opts?: SelfProtectionMatchOptions,
): boolean {
  if (rawPath.length === 0 || protectedRoots === undefined || protectedRoots.length === 0) {
    return false;
  }
  const caseInsensitive = opts?.caseInsensitive ?? true;
  const expanded = expandHomeVars(rawPath, opts?.homeDir);
  const resolved = resolveLexicalAgainstCwd(expanded, cwd);
  const pathCands = expandPathCandidates(resolved).map((c) => maybeFoldCase(c, caseInsensitive));
  if (opts?.homeDir !== undefined && opts.homeDir.trim().length > 0) {
    const normHome = maybeFoldCase(normalizeLexicalPath(opts.homeDir.trim()), caseInsensitive);
    for (const pc of [...pathCands]) {
      if (pc.startsWith(`${normHome}/`)) {
        pathCands.push(`~/${pc.slice(normHome.length + 1)}`);
      }
    }
  }
  const rootCands = collectNormalizedRootCandidates(protectedRoots, opts?.homeDir, caseInsensitive);
  for (const pc of pathCands) {
    for (const rc of rootCands) {
      if (pc === rc || pc.startsWith(`${rc}/`)) {
        return true;
      }
      if (rc.includes('*') && matchPathPattern(rc, pc)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Detects shell path arguments using globs (`*`, `?`, `[...]`) or variable prefixes (`$VAR`, `${VAR}`)
 * that could resolve onto or underneath any configured protected root (P1-4).
 */
export function matchesSelfProtectionGlobOrDynamic(
  rawArg: string,
  protectedRoots: readonly string[] | undefined,
  cwd?: string,
  opts?: SelfProtectionMatchOptions,
): boolean {
  if (rawArg.length === 0 || protectedRoots === undefined || protectedRoots.length === 0) {
    return false;
  }
  const caseInsensitive = opts?.caseInsensitive ?? true;
  const expanded = expandHomeVars(rawArg, opts?.homeDir);

  // First try exact / $HOME-expanded match
  if (matchesSelfProtectionRoot(expanded, protectedRoots, cwd, opts)) {
    return true;
  }

  const hasGlob = /[*?[]/.test(expanded);
  const hasVar = expanded.includes('$');
  if (!hasGlob && !hasVar) {
    return false;
  }

  const rootCands = collectNormalizedRootCandidates(protectedRoots, opts?.homeDir, caseInsensitive);
  const resolved = resolveLexicalAgainstCwd(expanded, cwd);
  const argCands = expandPathCandidates(resolved).map((c) => maybeFoldCase(c, caseInsensitive));

  for (const argCand of argCands) {
    const argSegs = argCand.split('/').filter((s) => s.length > 0);
    if (argSegs.length === 0) continue;

    for (const rc of rootCands) {
      const rootSegs = rc.split('/').filter((s) => s.length > 0);
      if (rootSegs.length === 0) continue;

      // Case 1: Glob path matching prefix of a protected root or matching a path underneath a protected root
      // e.g. `/home/u/.sheep*/policy-snapshot.json` -> first 3 segs match `/home/u/.sheepdog`!
      // e.g. `/home/u/.sheep*` -> matches `/home/u/.sheepdog`!
      if (hasGlob) {
        const minLen = Math.min(argSegs.length, rootSegs.length);
        let allPrefixMatch = minLen > 0;
        for (let k = 0; k < minLen; k += 1) {
          const aSeg = argSegs[k];
          const rSeg = rootSegs[k];
          if (aSeg === undefined || rSeg === undefined) {
            allPrefixMatch = false;
            break;
          }
          if (aSeg === '**') {
            break;
          }
          if (!matchGlobPatternSegment(aSeg, rSeg)) {
            allPrefixMatch = false;
            break;
          }
        }
        // Only treat argSegs shorter than rootSegs as a hit if argSegs actually ends with a glob/wildcard
        // or targets a parent directory via glob (e.g. `cp *` isn't a hit unless glob matches rootSeg)
        if (allPrefixMatch) {
          if (argSegs.length >= rootSegs.length) {
            return true;
          }
          const lastArgSeg = argSegs[argSegs.length - 1];
          if (lastArgSeg !== undefined && /[*?[]/.test(lastArgSeg) && argSegs.length === rootSegs.length) {
            return true;
          }
          if (argSegs.includes('**')) {
            return true;
          }
        }
      }

      // Case 2: Dynamic variable prefix (`$DIR/.sheepdog/...`, `${X}/policy-snapshot.json`)
      // Check if any literal suffix after a `$`-containing segment matches the leaf/tail of a protected root
      if (hasVar) {
        const lastVarIdx = argSegs.reduce((acc, s, idx) => (s.includes('$') ? idx : acc), -1);
        const literalTail = argSegs.slice(lastVarIdx + 1);
        if (literalTail.length > 0) {
          const rootLeaf = rootSegs[rootSegs.length - 1];
          // Check if literalTail starts with or contains the protected root's leaf segment or tail segments
          for (let start = 0; start < rootSegs.length; start += 1) {
            const rootSuffix = rootSegs.slice(start);
            const cmpLen = Math.min(literalTail.length, rootSuffix.length);
            if (cmpLen === 0) continue;
            let suffixMatch = true;
            for (let k = 0; k < cmpLen; k += 1) {
              const ls = literalTail[k];
              const rs = rootSuffix[k];
              if (ls === undefined || rs === undefined || !matchGlobPatternSegment(ls, rs)) {
                suffixMatch = false;
                break;
              }
            }
            if (suffixMatch && (cmpLen === rootSuffix.length || rootSuffix[0] === rootLeaf)) {
              return true;
            }
          }
        }
      }
    }
  }

  return false;
}
