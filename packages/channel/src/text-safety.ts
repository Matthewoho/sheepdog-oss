export const EXTERNAL_CARD_SAFE_CHARS = 2500;

/**
 * Escapes ASCII control chars (except \n, \t) and Unicode BiDi override/isolate controls
 * so approval cards rendered on Slack, Telegram, Lark, or Web cannot hide spoofed text.
 */
export function sanitizeCardText(raw: string): string {
  let out = '';
  for (const ch of raw) {
    const cp = ch.codePointAt(0);
    if (cp === undefined) continue;
    const isUnsafeControl =
      (cp <= 0x1f && cp !== 0x09 && cp !== 0x0a) || (cp >= 0x7f && cp <= 0x9f);
    const isBidi =
      cp === 0x061c ||
      cp === 0x200e ||
      cp === 0x200f ||
      (cp >= 0x202a && cp <= 0x202e) ||
      (cp >= 0x2066 && cp <= 0x2069);
    if (isUnsafeControl || isBidi) {
      out += `\\u${cp.toString(16).padStart(4, '0')}`;
    } else {
      out += ch;
    }
  }
  return out;
}

export function truncateCardText(
  raw: string,
  maxChars: number = EXTERNAL_CARD_SAFE_CHARS,
): { readonly text: string; readonly truncated: boolean } {
  const safe = sanitizeCardText(raw);
  if (safe.length <= maxChars) {
    return { text: safe, truncated: false };
  }
  return {
    text: `${safe.slice(0, maxChars)}... [truncated; review full text in Web workbench]`,
    truncated: true,
  };
}
