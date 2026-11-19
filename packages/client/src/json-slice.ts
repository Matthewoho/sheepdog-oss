export type SliceResult =
  | { readonly ok: true; readonly rawCommandText: string }
  | { readonly ok: false; readonly reason: string };

interface JsonScanner {
  readonly text: string;
  pos: number;
}

function isJsonWhitespace(ch: string): boolean {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r';
}

function skipWhitespace(s: JsonScanner): void {
  while (s.pos < s.text.length && isJsonWhitespace(s.text.charAt(s.pos))) {
    s.pos += 1;
  }
}

function isHexDigit(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 70) ||
    (code >= 97 && code <= 102)
  );
}

function parseJsonString(s: JsonScanner): string | null {
  if (s.text.charAt(s.pos) !== '"') {
    return null;
  }
  const start = s.pos;
  s.pos += 1;
  while (s.pos < s.text.length) {
    const ch = s.text.charAt(s.pos);
    const code = ch.charCodeAt(0);
    if (ch === '"') {
      s.pos += 1;
      const literal = s.text.slice(start, s.pos);
      try {
        const parsed: unknown = JSON.parse(literal);
        return typeof parsed === 'string' ? parsed : null;
      } catch {
        return null;
      }
    }
    if (ch === '\\') {
      s.pos += 1;
      if (s.pos >= s.text.length) {
        return null;
      }
      const esc = s.text.charAt(s.pos);
      if (esc === 'u') {
        for (let i = 1; i <= 4; i += 1) {
          if (s.pos + i >= s.text.length || !isHexDigit(s.text.charAt(s.pos + i))) {
            return null;
          }
        }
        s.pos += 5;
      } else if ('"\\/bfnrt'.includes(esc)) {
        s.pos += 1;
      } else {
        return null;
      }
      continue;
    }
    if (code < 0x20) {
      return null;
    }
    s.pos += 1;
  }
  return null;
}

function skipJsonNumber(s: JsonScanner): boolean {
  const start = s.pos;
  if (s.text.charAt(s.pos) === '-') {
    s.pos += 1;
  }
  if (s.pos >= s.text.length) {
    return false;
  }
  const first = s.text.charAt(s.pos);
  if (first === '0') {
    s.pos += 1;
  } else if (first >= '1' && first <= '9') {
    s.pos += 1;
    while (s.pos < s.text.length && s.text.charAt(s.pos) >= '0' && s.text.charAt(s.pos) <= '9') {
      s.pos += 1;
    }
  } else {
    return false;
  }
  if (s.pos < s.text.length && s.text.charAt(s.pos) === '.') {
    s.pos += 1;
    if (s.pos >= s.text.length || s.text.charAt(s.pos) < '0' || s.text.charAt(s.pos) > '9') {
      return false;
    }
    while (s.pos < s.text.length && s.text.charAt(s.pos) >= '0' && s.text.charAt(s.pos) <= '9') {
      s.pos += 1;
    }
  }
  if (s.pos < s.text.length && (s.text.charAt(s.pos) === 'e' || s.text.charAt(s.pos) === 'E')) {
    s.pos += 1;
    if (s.pos < s.text.length && (s.text.charAt(s.pos) === '+' || s.text.charAt(s.pos) === '-')) {
      s.pos += 1;
    }
    if (s.pos >= s.text.length || s.text.charAt(s.pos) < '0' || s.text.charAt(s.pos) > '9') {
      return false;
    }
    while (s.pos < s.text.length && s.text.charAt(s.pos) >= '0' && s.text.charAt(s.pos) <= '9') {
      s.pos += 1;
    }
  }
  return s.pos > start;
}

function scanJsonValue(s: JsonScanner, checkDuplicateKeys: boolean): boolean {
  skipWhitespace(s);
  if (s.pos >= s.text.length) {
    return false;
  }
  const ch = s.text.charAt(s.pos);
  if (ch === '{') {
    s.pos += 1;
    skipWhitespace(s);
    if (s.text.charAt(s.pos) === '}') {
      s.pos += 1;
      return true;
    }
    const keys = checkDuplicateKeys ? new Set<string>() : null;
    while (true) {
      skipWhitespace(s);
      const key = parseJsonString(s);
      if (key === null) {
        return false;
      }
      if (keys !== null) {
        if (keys.has(key)) {
          return false;
        }
        keys.add(key);
      }
      skipWhitespace(s);
      if (s.text.charAt(s.pos) !== ':') {
        return false;
      }
      s.pos += 1;
      if (!scanJsonValue(s, checkDuplicateKeys)) {
        return false;
      }
      skipWhitespace(s);
      const sep = s.text.charAt(s.pos);
      if (sep === '}') {
        s.pos += 1;
        return true;
      }
      if (sep !== ',') {
        return false;
      }
      s.pos += 1;
    }
  }
  if (ch === '[') {
    s.pos += 1;
    skipWhitespace(s);
    if (s.text.charAt(s.pos) === ']') {
      s.pos += 1;
      return true;
    }
    while (true) {
      if (!scanJsonValue(s, checkDuplicateKeys)) {
        return false;
      }
      skipWhitespace(s);
      const sep = s.text.charAt(s.pos);
      if (sep === ']') {
        s.pos += 1;
        return true;
      }
      if (sep !== ',') {
        return false;
      }
      s.pos += 1;
    }
  }
  if (ch === '"') {
    return parseJsonString(s) !== null;
  }
  if (ch === 't' && s.text.startsWith('true', s.pos)) {
    s.pos += 4;
    return true;
  }
  if (ch === 'f' && s.text.startsWith('false', s.pos)) {
    s.pos += 5;
    return true;
  }
  if (ch === 'n' && s.text.startsWith('null', s.pos)) {
    s.pos += 4;
    return true;
  }
  return skipJsonNumber(s);
}

/** Returns true if `jsonText` is invalid JSON or contains duplicate keys in any object. */
export function hasDuplicateJsonKeys(jsonText: string): boolean {
  const scanner: JsonScanner = { text: jsonText, pos: 0 };
  if (!scanJsonValue(scanner, true)) {
    return true;
  }
  skipWhitespace(scanner);
  return scanner.pos !== jsonText.length;
}

/**
 * Extracts the exact `params.command` JSON substring from a raw NDJSON submit line
 * without re-serializing, and rejects duplicate keys anywhere in the envelope or command.
 */
export function extractRawCommandSlice(lineText: string): SliceResult {
  const s: JsonScanner = { text: lineText, pos: 0 };
  skipWhitespace(s);
  if (s.text.charAt(s.pos) !== '{') {
    return { ok: false, reason: 'Request line must be a JSON object' };
  }
  s.pos += 1;
  skipWhitespace(s);
  if (s.text.charAt(s.pos) === '}') {
    return { ok: false, reason: 'Request object cannot be empty' };
  }

  let rawCommandText: string | null = null;
  const topKeys = new Set<string>();

  while (true) {
    skipWhitespace(s);
    const topKey = parseJsonString(s);
    if (topKey === null) {
      return { ok: false, reason: 'Invalid JSON object key in request' };
    }
    if (topKeys.has(topKey)) {
      return { ok: false, reason: `Duplicate JSON key '${topKey}' in request` };
    }
    topKeys.add(topKey);
    skipWhitespace(s);
    if (s.text.charAt(s.pos) !== ':') {
      return { ok: false, reason: "Expected ':' after request key" };
    }
    s.pos += 1;
    skipWhitespace(s);

    if (topKey === 'params') {
      if (s.text.charAt(s.pos) !== '{') {
        return { ok: false, reason: "Expected 'params' to be a JSON object" };
      }
      s.pos += 1;
      skipWhitespace(s);
      if (s.text.charAt(s.pos) === '}') {
        s.pos += 1;
      } else {
        const paramKeys = new Set<string>();
        while (true) {
          skipWhitespace(s);
          const paramKey = parseJsonString(s);
          if (paramKey === null) {
            return { ok: false, reason: 'Invalid JSON key in params' };
          }
          if (paramKeys.has(paramKey)) {
            return { ok: false, reason: `Duplicate JSON key '${paramKey}' in params` };
          }
          paramKeys.add(paramKey);
          skipWhitespace(s);
          if (s.text.charAt(s.pos) !== ':') {
            return { ok: false, reason: "Expected ':' after param key" };
          }
          s.pos += 1;
          skipWhitespace(s);
          const valStart = s.pos;
          if (!scanJsonValue(s, true)) {
            return {
              ok: false,
              reason: `Invalid JSON or duplicate object keys inside params.${paramKey}`,
            };
          }
          const valEnd = s.pos;
          if (paramKey === 'command') {
            rawCommandText = s.text.slice(valStart, valEnd);
          }
          skipWhitespace(s);
          const pSep = s.text.charAt(s.pos);
          if (pSep === '}') {
            s.pos += 1;
            break;
          }
          if (pSep !== ',') {
            return { ok: false, reason: "Expected ',' or '}' in params" };
          }
          s.pos += 1;
        }
      }
    } else if (!scanJsonValue(s, true)) {
      return { ok: false, reason: `Invalid JSON value for '${topKey}'` };
    }

    skipWhitespace(s);
    const sep = s.text.charAt(s.pos);
    if (sep === '}') {
      s.pos += 1;
      break;
    }
    if (sep !== ',') {
      return { ok: false, reason: "Expected ',' or '}' in request object" };
    }
    s.pos += 1;
  }

  skipWhitespace(s);
  if (s.pos !== s.text.length) {
    return { ok: false, reason: 'Trailing tokens after request JSON object' };
  }

  if (rawCommandText === null) {
    return { ok: false, reason: 'Missing params.command' };
  }
  return { ok: true, rawCommandText };
}
