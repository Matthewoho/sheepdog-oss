import { randomBytes, timingSafeEqual } from 'node:crypto';
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import {
  normalizeSheepdogLocale,
  parseCanonicalChannelId,
  type SheepdogLocale,
} from '@sheepdog/channel';
import { APP_CSS, APP_JS, INDEX_HTML } from './assets.js';
import type { WebWorkbenchBackend } from './types.js';

const MAX_JSON_BODY_BYTES = 64 * 1024;
const MAX_SSE_CLIENTS = 16;
const DEFAULT_REDEEM_TTL_MS = 5 * 60_000;
const SSE_HEARTBEAT_MS = 15_000;

const CSP_HEADER =
  "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

export interface WebServerOptions {
  /** Strictly must be `'127.0.0.1'` (default). Any non-loopback host throws immediately. */
  readonly host?: string;
  readonly port?: number;
  readonly backend: WebWorkbenchBackend;
  readonly redeemTtlMs?: number;
  readonly locale?: SheepdogLocale;
}

export interface WebServerHandle {
  readonly host: '127.0.0.1';
  readonly port: number;
  readonly baseUrl: string;
  readonly bootstrapUrl: string;
  readonly sessionToken: string;
  mintRedeemCode(): string;
  notifyChange(kind?: string): void;
  stop(): Promise<void>;
}

function safeEqualString(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.byteLength !== bufB.byteLength) {
    return false;
  }
  return timingSafeEqual(bufA, bufB);
}

function setSecurityHeaders(res: ServerResponse): void {
  res.setHeader('Content-Security-Policy', CSP_HEADER);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cache-Control', 'no-store');
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  setSecurityHeaders(res);
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(body));
}

function isAllowedHostHeader(hostHeader: string | undefined, boundPort: number): boolean {
  if (hostHeader === undefined) {
    return false;
  }
  const normalized = hostHeader.trim().toLowerCase();
  return (
    normalized === `127.0.0.1:${String(boundPort)}` ||
    normalized === `localhost:${String(boundPort)}`
  );
}

function readJsonBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolveBody, rejectBody) => {
    const contentType = req.headers['content-type'] ?? '';
    if (!contentType.toLowerCase().startsWith('application/json')) {
      rejectBody(Object.assign(new Error('Content-Type must be application/json'), { statusCode: 415 }));
      return;
    }
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.byteLength;
      if (total > MAX_JSON_BODY_BYTES) {
        req.destroy();
        rejectBody(Object.assign(new Error('Request body too large'), { statusCode: 413 }));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolveBody(raw.length > 0 ? JSON.parse(raw) : {});
      } catch {
        rejectBody(Object.assign(new Error('Invalid JSON body'), { statusCode: 400 }));
      }
    });
    req.on('error', (err) => rejectBody(err));
  });
}

function getHttpStatusCode(err: unknown): number {
  if (err !== null && typeof err === 'object' && Object.hasOwn(err, 'statusCode')) {
    const sc: unknown = Reflect.get(err, 'statusCode');
    if (typeof sc === 'number') return sc;
  }
  return 500;
}

/**
 * Starts the strictly loopback-only (`127.0.0.1`) `@sheepdog/channel-web` HTTP + SSE workbench.
 * Enforces:
 * - Hardcoded `127.0.0.1` binding (no unsafe non-loopback switch)
 * - Strict `Host` header check on EVERY request (blocks DNS rebinding)
 * - Zero cookies; one-time `#code` redemption -> `sessionStorage` Bearer token
 * - Strict `Content-Type: application/json` on all POST endpoints
 * - Strict CSP (`default-src 'none'`, external `/app.js` & `/app.css`)
 */
export async function startWebServer(options: WebServerOptions): Promise<WebServerHandle> {
  const requestedHost = options.host ?? '127.0.0.1';
  if (requestedHost !== '127.0.0.1') {
    throw new Error(
      `channel-web strictly binds to 127.0.0.1 only (refused '${requestedHost}' to preserve internal audience invariant)`,
    );
  }
  const requestedPort = options.port ?? 0;
  const redeemTtlMs = options.redeemTtlMs ?? DEFAULT_REDEEM_TTL_MS;
  const effectiveLocale = normalizeSheepdogLocale(options.locale);
  const sessionToken = randomBytes(32).toString('hex');
  const redeemCodes = new Map<string, number>();
  const sseClients = new Set<ServerResponse>();
  let boundPort = requestedPort;

  const mintRedeemCode = (): string => {
    const now = Date.now();
    for (const [k, exp] of redeemCodes.entries()) {
      if (exp <= now) redeemCodes.delete(k);
    }
    const code = randomBytes(24).toString('hex');
    redeemCodes.set(code, now + redeemTtlMs);
    return code;
  };

  const initialCode = mintRedeemCode();

  const isAuthorizedBearer = (req: IncomingMessage): boolean => {
    const auth = req.headers.authorization;
    if (typeof auth !== 'string' || !auth.startsWith('Bearer ')) {
      return false;
    }
    const candidate = auth.slice('Bearer '.length).trim();
    return safeEqualString(candidate, sessionToken);
  };

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    // Spec 006 §3.6 / M16: Reject DNS rebinding via strict Host header verification on EVERY request!
    if (!isAllowedHostHeader(req.headers.host, boundPort)) {
      sendJson(res, 403, { error: 'Forbidden Host header' });
      return;
    }

    const method = req.method ?? 'GET';
    const rawUrl = req.url ?? '/';
    const urlPath = rawUrl.split('?')[0] ?? '/';

    // Static workbench shell & assets (publicly loadable on loopback; auth happens via /api/auth/redeem)
    if (method === 'GET' && (urlPath === '/' || urlPath === '/index.html')) {
      setSecurityHeaders(res);
      res.statusCode = 200;
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end(INDEX_HTML);
      return;
    }
    if (method === 'GET' && urlPath === '/app.css') {
      setSecurityHeaders(res);
      res.statusCode = 200;
      res.setHeader('Content-Type', 'text/css; charset=utf-8');
      res.end(APP_CSS);
      return;
    }
    if (method === 'GET' && urlPath === '/app.js') {
      setSecurityHeaders(res);
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
      res.end(APP_JS);
      return;
    }
    if (method === 'GET' && urlPath === '/favicon.ico') {
      setSecurityHeaders(res);
      res.statusCode = 204;
      res.end();
      return;
    }

    // One-time redeem code exchange -> sessionStorage Bearer token (ZERO cookies!)
    if (method === 'POST' && urlPath === '/api/auth/redeem') {
      try {
        const body = await readJsonBody(req);
        const codeVal: unknown =
          body !== null && typeof body === 'object' && Object.hasOwn(body, 'code')
            ? Reflect.get(body, 'code')
            : undefined;
        if (typeof codeVal !== 'string' || codeVal.trim().length === 0) {
          sendJson(res, 400, { error: 'Missing redeem code' });
          return;
        }
        const now = Date.now();
        let matchedKey: string | null = null;
        for (const [k, exp] of redeemCodes.entries()) {
          if (exp <= now) {
            redeemCodes.delete(k);
            continue;
          }
          if (safeEqualString(codeVal, k) && matchedKey === null) {
            matchedKey = k;
          }
        }
        if (matchedKey !== null) {
          redeemCodes.delete(matchedKey);
          sendJson(res, 200, { token: sessionToken, locale: effectiveLocale });
          return;
        }
        if (options.backend.redeemBootstrapCode !== undefined) {
          const validFromDaemon = await options.backend.redeemBootstrapCode(codeVal);
          if (validFromDaemon) {
            sendJson(res, 200, { token: sessionToken, locale: effectiveLocale });
            return;
          }
        }
        sendJson(res, 401, { error: 'Invalid or expired redeem code' });
      } catch (err) {
        sendJson(res, getHttpStatusCode(err), {
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return;
    }

    // All remaining /api/* endpoints require Authorization: Bearer <sessionToken>
    if (!isAuthorizedBearer(req)) {
      sendJson(res, 401, { error: 'Unauthorized' });
      return;
    }

    if (method === 'GET' && urlPath === '/api/state') {
      try {
        const state = await options.backend.getState();
        sendJson(res, 200, {
          ...state,
          locale: state.locale ?? effectiveLocale,
        });
      } catch (err) {
        sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    if (method === 'GET' && urlPath === '/api/events') {
      if (sseClients.size >= MAX_SSE_CLIENTS) {
        sendJson(res, 429, { error: 'Too many SSE connections' });
        return;
      }
      setSecurityHeaders(res);
      res.statusCode = 200;
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Connection', 'keep-alive');
      res.write(`data: ${JSON.stringify({ kind: 'connected', at: Date.now() })}\n\n`);
      sseClients.add(res);
      req.on('close', () => {
        sseClients.delete(res);
      });
      return;
    }

    if (method === 'POST' && urlPath === '/api/action') {
      try {
        const body = await readJsonBody(req);
        const tokenId: unknown =
          body !== null && typeof body === 'object' && Object.hasOwn(body, 'tokenId')
            ? Reflect.get(body, 'tokenId')
            : undefined;
        if (typeof tokenId !== 'string' || tokenId.trim().length === 0) {
          sendJson(res, 400, { error: 'tokenId is required' });
          return;
        }
        const result = await options.backend.executeAction(tokenId);
        notifyChange('action');
        sendJson(res, 200, result);
      } catch (err) {
        sendJson(res, getHttpStatusCode(err), {
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return;
    }

    if (method === 'POST' && urlPath === '/api/outbox/resolve') {
      try {
        const body = await readJsonBody(req);
        const outboxId: unknown =
          body !== null && typeof body === 'object' ? Reflect.get(body, 'outboxId') : undefined;
        const resolution: unknown =
          body !== null && typeof body === 'object' ? Reflect.get(body, 'resolution') : undefined;
        const note: unknown =
          body !== null && typeof body === 'object' ? Reflect.get(body, 'note') : undefined;
        if (
          typeof outboxId !== 'string' ||
          (resolution !== 'confirm_sent' &&
            resolution !== 'abandon' &&
            resolution !== 'force_resend' &&
            resolution !== 'release_quarantine')
        ) {
          sendJson(res, 400, { error: 'Invalid outboxId or resolution' });
          return;
        }
        const result = await options.backend.resolveOutbox({
          outboxId,
          resolution,
          ...(typeof note === 'string' ? { note } : {}),
        });
        notifyChange('outbox');
        sendJson(res, 200, result);
      } catch (err) {
        sendJson(res, getHttpStatusCode(err), {
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return;
    }

    if (method === 'POST' && urlPath.startsWith('/api/items/') && urlPath.endsWith('/stop')) {
      try {
        await readJsonBody(req);
        const rawItemId = urlPath.slice('/api/items/'.length, -'/stop'.length);
        const itemId = decodeURIComponent(rawItemId);
        if (itemId.trim().length === 0) {
          sendJson(res, 400, { error: 'itemId is required' });
          return;
        }
        const result = await options.backend.stopItem(itemId);
        notifyChange('item');
        sendJson(res, 200, result);
      } catch (err) {
        sendJson(res, getHttpStatusCode(err), {
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return;
    }

    if (method === 'POST' && urlPath === '/api/message') {
      try {
        const bodyObj = await readJsonBody(req);
        const bodyText: unknown =
          bodyObj !== null && typeof bodyObj === 'object' ? Reflect.get(bodyObj, 'body') : undefined;
        const channelId: unknown =
          bodyObj !== null && typeof bodyObj === 'object'
            ? Reflect.get(bodyObj, 'channelId')
            : undefined;
        if (typeof bodyText !== 'string' || bodyText.trim().length === 0) {
          sendJson(res, 400, { error: 'Message body is required' });
          return;
        }
        const parsedTargetCh =
          typeof channelId === 'string' ? parseCanonicalChannelId(channelId) : null;
        if (
          channelId !== undefined &&
          (parsedTargetCh === null || parsedTargetCh.platform !== 'web')
        ) {
          sendJson(res, 400, { error: 'Invalid canonical web:* channelId' });
          return;
        }
        const targetCh = parsedTargetCh !== null ? parsedTargetCh.canonical : 'web:control';
        const result = await options.backend.sendOwnerMessage(bodyText, targetCh);
        notifyChange('message');
        sendJson(res, 200, result);
      } catch (err) {
        sendJson(res, getHttpStatusCode(err), {
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return;
    }

    sendJson(res, 404, { error: 'Not found' });
  };

  let eventSeq = 0;
  const notifyChange = (kind = 'state_changed'): void => {
    eventSeq += 1;
    const frame = `data: ${JSON.stringify({ seq: eventSeq, kind, at: Date.now() })}\n\n`;
    for (const client of sseClients) {
      try {
        client.write(frame);
      } catch {
        sseClients.delete(client);
      }
    }
  };

  const server: Server = createServer((req, res) => {
    void handleRequest(req, res).catch((err: unknown) => {
      if (!res.headersSent) {
        sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
      }
    });
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(requestedPort, '127.0.0.1', () => {
      server.removeListener('error', rejectListen);
      const addr = server.address();
      if (addr !== null && typeof addr === 'object') {
        boundPort = addr.port;
      }
      resolveListen();
    });
  });

  const heartbeat = setInterval(() => {
    for (const client of sseClients) {
      try {
        client.write(': ping\n\n');
      } catch {
        sseClients.delete(client);
      }
    }
  }, SSE_HEARTBEAT_MS);
  heartbeat.unref();

  const baseUrl = `http://127.0.0.1:${String(boundPort)}`;
  const bootstrapUrl = `${baseUrl}/#code=${initialCode}`;

  return {
    host: '127.0.0.1',
    port: boundPort,
    baseUrl,
    bootstrapUrl,
    sessionToken,
    mintRedeemCode,
    notifyChange,
    async stop(): Promise<void> {
      clearInterval(heartbeat);
      for (const client of sseClients) {
        try {
          client.end();
        } catch {
          // ignore close errors
        }
      }
      sseClients.clear();
      await new Promise<void>((resolveClose) => {
        server.close(() => resolveClose());
      });
    },
  };
}
