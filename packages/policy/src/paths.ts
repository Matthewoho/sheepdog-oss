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

/**
 * Un-overridable self-protection check: returns true if `rawPath` (or any of its
 * home-expanded forms, optionally resolved against `cwd`) equals or sits beneath
 * any configured protected root directory/file.
 */
export function matchesSelfProtectionRoot(
  rawPath: string,
  protectedRoots: readonly string[] | undefined,
  cwd?: string,
): boolean {
  if (rawPath.length === 0 || protectedRoots === undefined || protectedRoots.length === 0) {
    return false;
  }
  const resolved = resolveLexicalAgainstCwd(rawPath, cwd);
  const pathCands = expandPathCandidates(resolved);
  for (const root of protectedRoots) {
    if (root.trim().length === 0) {
      continue;
    }
    const normRoot = normalizeLexicalPath(root);
    if (normRoot.length === 0 || normRoot === '/' || normRoot === '~') {
      continue;
    }
    const rootCands = expandPathCandidates(normRoot);
    for (const pc of pathCands) {
      for (const rc of rootCands) {
        if (pc === rc || pc.startsWith(`${rc}/`)) {
          return true;
        }
      }
    }
  }
  return false;
}
