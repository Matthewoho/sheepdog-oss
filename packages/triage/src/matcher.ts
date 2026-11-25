import type { TicketTemplate } from '@sheepdog/profile';

const MAX_SCAN_CHARS = 65_536;
const MAX_EXTRACTED_TICKETS = 64;

function isAsciiDigit(code: number): boolean {
  return code >= 48 && code <= 57;
}

function isAsciiLetter(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isAsciiAlphaNum(ch: string | undefined): boolean {
  if (ch === undefined || ch.length === 0) return false;
  const code = ch.charCodeAt(0);
  return isAsciiDigit(code) || isAsciiLetter(code) || ch === '_';
}

function isHexChar(ch: string | undefined): boolean {
  if (ch === undefined || ch.length === 0) return false;
  const code = ch.charCodeAt(0);
  return (
    isAsciiDigit(code) ||
    (code >= 65 && code <= 70) ||
    (code >= 97 && code <= 102)
  );
}

function isInCharset(ch: string | undefined, charset: TicketTemplate['charset']): boolean {
  if (ch === undefined || ch.length === 0) return false;
  const code = ch.charCodeAt(0);
  switch (charset) {
    case 'digits':
      return isAsciiDigit(code);
    case 'hex':
      return isHexChar(ch);
    case 'alnum':
      return isAsciiDigit(code) || isAsciiLetter(code);
  }
}

function isAsciiOnly(str: string): boolean {
  for (let i = 0; i < str.length; i += 1) {
    if (str.charCodeAt(i) > 0x7f) return false;
  }
  return true;
}

/**
 * Linear-time, zero-regex literal matcher:
 * - NFKC normalized + lowercased.
 * - Pure ASCII literals require non-alnum boundaries on both sides (so `api` never hits `openapi`).
 * - Non-ASCII / CJK literals match as normalized substrings.
 */
export function matchLiteral(rawText: string, rawLiteral: string): boolean {
  if (rawLiteral.length === 0 || rawText.length === 0) return false;
  const text = rawText.slice(0, MAX_SCAN_CHARS).normalize('NFKC').toLowerCase();
  const literal = rawLiteral.normalize('NFKC').toLowerCase();
  if (!isAsciiOnly(literal)) {
    return text.includes(literal);
  }

  let searchFrom = 0;
  while (searchFrom <= text.length - literal.length) {
    const idx = text.indexOf(literal, searchFrom);
    if (idx === -1) return false;
    const beforeOk = idx === 0 || !isAsciiAlphaNum(text[idx - 1]);
    const afterIdx = idx + literal.length;
    const afterOk = afterIdx >= text.length || !isAsciiAlphaNum(text[afterIdx]);
    if (beforeOk && afterOk) {
      return true;
    }
    searchFrom = idx + 1;
  }
  return false;
}

/**
 * Linear-time, zero-regex structured ticket extractor with strict left/right boundaries:
 * - Left boundary: char immediately before `prefix` must NOT be ASCII alphanumeric/underscore.
 * - Right boundary: char immediately after matched token (and optional `suffix`) must NOT
 *   belong to `charset` (or alphanumeric if suffix ends with alnum).
 */
export function extractTickets(
  rawText: string,
  templates: readonly TicketTemplate[],
): readonly string[] {
  if (rawText.length === 0 || templates.length === 0) {
    return [];
  }
  const text = rawText.slice(0, MAX_SCAN_CHARS);
  const textLower = text.toLowerCase();
  const found = new Set<string>();

  for (const tpl of templates) {
    const lead = `${tpl.prefix}${tpl.separator ?? ''}`;
    const leadCompare = tpl.caseInsensitive === true ? lead.toLowerCase() : lead;
    const haystack = tpl.caseInsensitive === true ? textLower : text;
    const suffix = tpl.suffix ?? '';
    const suffixCompare = tpl.caseInsensitive === true ? suffix.toLowerCase() : suffix;
    const leadStartsAlphaNum = isAsciiAlphaNum(lead[0]);

    let pos = 0;
    while (pos <= haystack.length - leadCompare.length) {
      const idx = haystack.indexOf(leadCompare, pos);
      if (idx === -1) break;
      pos = idx + 1;

      if (leadStartsAlphaNum && idx > 0 && isAsciiAlphaNum(text[idx - 1])) {
        continue;
      }

      const bodyStart = idx + leadCompare.length;
      let bodyEnd = bodyStart;
      while (bodyEnd < text.length && isInCharset(text[bodyEnd], tpl.charset)) {
        bodyEnd += 1;
      }
      const bodyLen = bodyEnd - bodyStart;
      if (bodyLen < tpl.minLength || bodyLen > tpl.maxLength) {
        continue;
      }

      let tokenEnd = bodyEnd;
      if (suffixCompare.length > 0) {
        if (!haystack.startsWith(suffixCompare, bodyEnd)) {
          continue;
        }
        tokenEnd = bodyEnd + suffixCompare.length;
        if (
          isAsciiAlphaNum(suffix[suffix.length - 1]) &&
          tokenEnd < text.length &&
          isAsciiAlphaNum(text[tokenEnd])
        ) {
          continue;
        }
      } else if (tokenEnd < text.length && isInCharset(text[tokenEnd], tpl.charset)) {
        continue;
      }

      const canonicalToken = `${lead}${text.slice(bodyStart, bodyEnd)}${suffix}`;
      found.add(canonicalToken);
      if (found.size >= MAX_EXTRACTED_TICKETS) {
        return Array.from(found).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      }
    }
  }

  return Array.from(found).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}
