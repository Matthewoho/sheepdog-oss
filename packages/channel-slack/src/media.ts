import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';
import type { ChannelSignalAttachment } from '@sheepdog/channel';

export const MAX_SLACK_MEDIA_BYTES = 10 * 1024 * 1024; // 10 MiB
const MAX_MEDIA_REDIRECTS = 3;

export interface SlackDownloadableFile {
  readonly id: string;
  readonly name: string;
  readonly mimetype?: string;
  readonly urlPrivateDownload: string;
  readonly size?: number;
  readonly isExternal: boolean;
}

export interface DownloadSlackMediaOptions {
  readonly file: SlackDownloadableFile;
  readonly token: string;
  readonly mediaDir: string;
  readonly signalId: string;
  readonly maxBytes?: number;
  readonly requestTimeoutMs?: number;
  /** Optional host allowlist ONLY for local unit test fixtures (default: strictly `*.slack.com` / `slack.com`). */
  readonly allowedHosts?: readonly string[];
  readonly signal?: AbortSignal;
}

export type DownloadSlackMediaResult =
  | { readonly ok: true; readonly attachment: ChannelSignalAttachment }
  | { readonly ok: false; readonly reason: string };

function ensureDir0700(dirPath: string): void {
  mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  const st = statSync(dirPath);
  if ((st.mode & 0o777) !== 0o700) {
    chmodSync(dirPath, 0o700);
  }
}

function sanitizeSegment(raw: string, fallback: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9._-]/g, '_').replace(/^\.+/, '');
  if (cleaned.length === 0) return fallback;
  return cleaned.slice(0, 80);
}

function inferIsImage(mime: string | undefined, filename: string): boolean {
  const m = (mime ?? '').toLowerCase();
  if (m.startsWith('image/')) return true;
  const ext = extname(filename).toLowerCase();
  return ext === '.png' || ext === '.jpg' || ext === '.jpeg' || ext === '.gif' || ext === '.webp';
}

function isSafeExtension(ext: string): string {
  const clean = ext.toLowerCase().replace(/[^a-z0-9.]/g, '');
  if (/^\.[a-z0-9]{1,8}$/.test(clean) && clean !== '.html' && clean !== '.htm' && clean !== '.js') {
    return clean;
  }
  return '.bin';
}

/**
 * Validates Slack private media URLs strictly against SSRF and host-confusion attacks (Spec 007 §2 Wave 2a / T1 #2):
 * - Rejects non-HTTPS URLs (unless explicitly permitted via test-only `allowedHosts`).
 * - Rejects embedded userinfo (`user:pass@host`) and trailing-dot hostnames (`files.slack.com.`).
 * - Strictly requires exact `slack.com` or `.slack.com` suffix (rejects `slack.com.evil.com`, `evilslack.com`, IP literals).
 */
export function isSafeSlackMediaUrl(
  rawUrl: string,
  allowedHosts?: readonly string[],
): { readonly ok: true; readonly parsed: URL } | { readonly ok: false; readonly reason: string } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, reason: 'invalid_url' };
  }

  if (parsed.username.length > 0 || parsed.password.length > 0) {
    return { ok: false, reason: 'userinfo_forbidden' };
  }

  const host = parsed.hostname.toLowerCase();
  if (host.length === 0 || host.endsWith('.')) {
    return { ok: false, reason: 'invalid_hostname' };
  }

  if (allowedHosts !== undefined && allowedHosts.length > 0) {
    const normalizedAllowed = allowedHosts.map((h) => h.toLowerCase());
    if (
      (parsed.protocol === 'https:' || parsed.protocol === 'http:') &&
      normalizedAllowed.includes(host)
    ) {
      return { ok: true, parsed };
    }
    return { ok: false, reason: `host_not_allowed:${host}` };
  }

  if (parsed.protocol !== 'https:') {
    return { ok: false, reason: 'https_required' };
  }

  if (host === 'slack.com' || host.endsWith('.slack.com')) {
    return { ok: true, parsed };
  }

  return { ok: false, reason: `host_outside_slack_boundary:${host}` };
}

function looksLikeHtmlLoginPage(contentType: string, buf: Buffer): boolean {
  const ct = contentType.toLowerCase();
  if (ct.includes('text/html') || ct.includes('application/xhtml+xml')) {
    return true;
  }
  const head = buf.subarray(0, 512).toString('utf8').trimStart().toLowerCase();
  if (
    head.startsWith('<!doctype html') ||
    head.startsWith('<html') ||
    head.startsWith('<head') ||
    head.startsWith('<body') ||
    head.startsWith('<!--')
  ) {
    return true;
  }
  return false;
}

function matchesExpectedImageMagic(buf: Buffer): boolean {
  if (buf.byteLength < 4) return false;
  // PNG: 89 50 4E 47
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return true;
  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return true;
  // GIF: 47 49 46 38
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) return true;
  // WEBP: RIFF....WEBP
  if (
    buf.byteLength >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return true;
  }
  // BMP: 42 4D
  if (buf[0] === 0x42 && buf[1] === 0x4d) return true;
  // ISO BMFF / HEIC / AVIF: ....ftyp
  if (buf.byteLength >= 8 && buf.subarray(4, 8).toString('ascii') === 'ftyp') return true;
  return false;
}

/**
 * Post-ACK async anti-SSRF media downloader (Spec 007 §2 Wave 2a / U-010 / T1 #2).
 * Never throws; returns `{ ok: false, reason }` on any boundary violation, oversized stream, or HTML login spoof.
 */
export async function downloadSlackMediaSafe(
  options: DownloadSlackMediaOptions,
): Promise<DownloadSlackMediaResult> {
  if (options.file.isExternal) {
    return { ok: false, reason: 'external_file_rejected' };
  }
  const maxBytes = options.maxBytes ?? MAX_SLACK_MEDIA_BYTES;
  if (options.file.size !== undefined && options.file.size > maxBytes) {
    return { ok: false, reason: `declared_size_exceeds_limit:${String(options.file.size)}` };
  }

  let currentUrl = options.file.urlPrivateDownload;
  const initialCheck = isSafeSlackMediaUrl(currentUrl, options.allowedHosts);
  if (!initialCheck.ok) {
    return { ok: false, reason: initialCheck.reason };
  }

  const timeoutMs = options.requestTimeoutMs ?? 15_000;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  const onParentAbort = (): void => ac.abort();
  if (options.signal !== undefined) {
    if (options.signal.aborted) {
      clearTimeout(timer);
      return { ok: false, reason: 'aborted' };
    }
    options.signal.addEventListener('abort', onParentAbort, { once: true });
  }

  try {
    let response: Response | null = null;
    for (let hop = 0; hop <= MAX_MEDIA_REDIRECTS; hop += 1) {
      const check = isSafeSlackMediaUrl(currentUrl, options.allowedHosts);
      if (!check.ok) {
        return { ok: false, reason: check.reason };
      }

      const res = await fetch(check.parsed.toString(), {
        method: 'GET',
        redirect: 'manual',
        headers: {
          Authorization: `Bearer ${options.token}`,
        },
        signal: ac.signal,
      });

      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get('location');
        // Cancel body stream on redirect response before continuing/rejecting
        await res.body?.cancel().catch(() => undefined);
        if (loc === null || loc.trim().length === 0) {
          return { ok: false, reason: `redirect_without_location:${String(res.status)}` };
        }
        let resolvedNext: string;
        try {
          resolvedNext = new URL(loc, check.parsed).toString();
        } catch {
          return { ok: false, reason: 'invalid_redirect_location' };
        }
        const nextCheck = isSafeSlackMediaUrl(resolvedNext, options.allowedHosts);
        if (!nextCheck.ok) {
          // NEVER forward Authorization across domains or follow off-Slack redirects!
          return { ok: false, reason: `cross_domain_redirect_blocked:${nextCheck.reason}` };
        }
        currentUrl = resolvedNext;
        continue;
      }

      response = res;
      break;
    }

    if (response === null) {
      return { ok: false, reason: 'too_many_redirects' };
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return { ok: false, reason: `http_${String(response.status)}` };
    }

    const contentLengthHeader = response.headers.get('content-length');
    if (contentLengthHeader !== null) {
      const declaredLen = Number(contentLengthHeader);
      if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
        await response.body?.cancel().catch(() => undefined);
        return { ok: false, reason: `content_length_exceeds_limit:${String(declaredLen)}` };
      }
    }

    const contentType = response.headers.get('content-type') ?? options.file.mimetype ?? '';
    if (contentType.toLowerCase().includes('text/html')) {
      await response.body?.cancel().catch(() => undefined);
      return { ok: false, reason: 'html_response_rejected' };
    }

    if (response.body === null) {
      return { ok: false, reason: 'empty_response_body' };
    }

    const reader = response.body.getReader();
    const chunks: Buffer[] = [];
    let totalBytes = 0;

    while (true) {
      const step = await reader.read();
      if (step.done) break;
      const chunkBuf = Buffer.from(
        step.value.buffer,
        step.value.byteOffset,
        step.value.byteLength,
      );
      totalBytes += chunkBuf.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return { ok: false, reason: `stream_exceeds_limit:${String(maxBytes)}` };
      }
      chunks.push(chunkBuf);
    }

    const fullBuf = Buffer.concat(chunks);
    if (fullBuf.byteLength === 0) {
      return { ok: false, reason: 'empty_file' };
    }

    if (looksLikeHtmlLoginPage(contentType, fullBuf)) {
      return { ok: false, reason: 'html_login_page_rejected' };
    }

    if (inferIsImage(contentType || options.file.mimetype, options.file.name) && !matchesExpectedImageMagic(fullBuf)) {
      return { ok: false, reason: 'invalid_image_magic_bytes' };
    }

    const resolvedRoot = resolve(options.mediaDir);
    ensureDir0700(resolvedRoot);
    const sigDir = join(resolvedRoot, sanitizeSegment(options.signalId, 'signal'));
    ensureDir0700(sigDir);

    const safeExt = isSafeExtension(extname(options.file.name));
    const safeFileName = `${sanitizeSegment(options.file.id, 'file')}${safeExt}`;
    const destPath = resolve(sigDir, safeFileName);
    if (!destPath.startsWith(`${resolvedRoot}/`)) {
      return { ok: false, reason: 'path_escape_rejected' };
    }

    const tmpPath = `${destPath}.tmp-${String(process.pid)}-${String(Date.now())}`;
    try {
      writeFileSync(tmpPath, fullBuf, { mode: 0o600 });
      chmodSync(tmpPath, 0o600);
      renameSync(tmpPath, destPath);
    } catch (writeErr) {
      try {
        unlinkSync(tmpPath);
      } catch {
        // ignore
      }
      return {
        ok: false,
        reason: `write_failed:${writeErr instanceof Error ? writeErr.message : String(writeErr)}`,
      };
    }

    createHash('sha256').update(fullBuf).digest('hex');
    const cleanMime = contentType.split(';')[0]?.trim() || options.file.mimetype || 'application/octet-stream';

    return {
      ok: true,
      attachment: {
        id: options.file.id,
        mimeType: cleanMime,
        bytes: fullBuf.byteLength,
        localPath: destPath,
        name: options.file.name,
      },
    };
  } catch (err) {
    return {
      ok: false,
      reason: `download_error:${err instanceof Error ? err.message : String(err)}`,
    };
  } finally {
    clearTimeout(timer);
    if (options.signal !== undefined) {
      options.signal.removeEventListener('abort', onParentAbort);
    }
  }
}
