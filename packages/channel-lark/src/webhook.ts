import { createDecipheriv, createHash, timingSafeEqual } from 'node:crypto';

function getObj(v: unknown): object | null {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? v : null;
}

function getStr(o: object | null, k: string): string | undefined {
  if (o === null || !Object.hasOwn(o, k)) return undefined;
  const v: unknown = Reflect.get(o, k);
  return typeof v === 'string' ? v : undefined;
}

/**
 * Decrypts a Feishu/Lark encrypted webhook envelope (`{"encrypt": "<base64>"}`):
 * `key = SHA-256(encryptKey)`, `iv = raw[0..16]`, `ciphertext = raw[16..]`, AES-256-CBC + PKCS#7.
 */
export function decryptLarkWebhookPayload(encryptBase64: string, encryptKey: string): string {
  if (encryptKey.length === 0) {
    throw new Error('Lark encryptKey is required to decrypt webhook payload');
  }
  const raw = Buffer.from(encryptBase64, 'base64');
  if (raw.byteLength < 32 || (raw.byteLength - 16) % 16 !== 0) {
    throw new Error('Invalid Lark encrypted payload length');
  }
  const key = createHash('sha256').update(encryptKey, 'utf8').digest();
  const iv = raw.subarray(0, 16);
  const ciphertext = raw.subarray(16);
  const decipher = createDecipheriv('aes-256-cbc', key, iv);
  const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return decrypted.toString('utf8');
}

/** Constant-time verification of Lark webhook `token` / `header.token`. */
export function verifyLarkVerificationToken(
  actual: string | undefined,
  expected: string,
): boolean {
  if (actual === undefined || expected.length === 0) {
    return false;
  }
  const a = Buffer.from(actual, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) {
    return false;
  }
  return timingSafeEqual(a, b);
}

export type ParsedLarkWebhookResult =
  | { readonly ok: true; readonly kind: 'url_verification'; readonly challenge: string }
  | { readonly ok: true; readonly kind: 'event'; readonly payload: object }
  | { readonly ok: false; readonly reason: string };

/**
 * Decrypts (if `encrypt` is present), verifies verification token, and parses a Lark webhook body.
 */
export function parseLarkWebhookEvent(input: {
  readonly rawBody: string;
  readonly encryptKey?: string;
  readonly verificationToken?: string;
}): ParsedLarkWebhookResult {
  let outer: unknown;
  try {
    outer = JSON.parse(input.rawBody);
  } catch {
    return { ok: false, reason: 'invalid_json' };
  }
  const outerObj = getObj(outer);
  if (outerObj === null) {
    return { ok: false, reason: 'invalid_envelope' };
  }

  let bodyObj: object = outerObj;
  const encryptField = getStr(outerObj, 'encrypt');
  if (encryptField !== undefined) {
    if (input.encryptKey === undefined || input.encryptKey.length === 0) {
      return { ok: false, reason: 'missing_encrypt_key' };
    }
    try {
      const plaintext = decryptLarkWebhookPayload(encryptField, input.encryptKey);
      const inner: unknown = JSON.parse(plaintext);
      const innerObj = getObj(inner);
      if (innerObj === null) {
        return { ok: false, reason: 'decrypted_payload_not_object' };
      }
      bodyObj = innerObj;
    } catch {
      return { ok: false, reason: 'decrypt_failed' };
    }
  }

  if (input.verificationToken !== undefined && input.verificationToken.length > 0) {
    const headerObj = getObj(Reflect.get(bodyObj, 'header'));
    const actualToken = getStr(headerObj, 'token') ?? getStr(bodyObj, 'token');
    if (!verifyLarkVerificationToken(actualToken, input.verificationToken)) {
      return { ok: false, reason: 'verification_token_mismatch' };
    }
  }

  if (getStr(bodyObj, 'type') === 'url_verification') {
    const challenge = getStr(bodyObj, 'challenge');
    if (challenge === undefined) {
      return { ok: false, reason: 'missing_challenge' };
    }
    return { ok: true, kind: 'url_verification', challenge };
  }

  return { ok: true, kind: 'event', payload: bodyObj };
}
