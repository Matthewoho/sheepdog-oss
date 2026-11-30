import { request as httpRequest } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import {
  startWebServer,
  type WebServerHandle,
  type WebWorkbenchBackend,
  type WebWorkbenchState,
} from '../src/index.js';

const servers: WebServerHandle[] = [];

afterEach(async () => {
  while (servers.length > 0) {
    const s = servers.pop();
    if (s !== undefined) {
      await s.stop();
    }
  }
});

function createMockBackend(): {
  readonly backend: WebWorkbenchBackend;
  readonly actionsCalled: string[];
  readonly messagesSent: string[];
} {
  const actionsCalled: string[] = [];
  const messagesSent: string[] = [];
  const state: WebWorkbenchState = {
    seq: 7,
    shadowMode: true,
    ownerPartyId: 'owner',
    daemonHealthy: true,
    items: [
      {
        id: 'item-1',
        title: 'Deploy staging',
        phase: 'active',
        stopped: false,
        openObligations: 1,
        updatedAt: 1700000000000,
      },
    ],
    pendingAsks: [
      {
        askRef: 'ask-1',
        askKind: 'say_submit',
        partyId: 'worker',
        itemId: 'item-1',
        status: 'open',
        truncatedForExternal: false,
        previewText: '<script>alert(1)</script> hello',
        fullText: '<script>alert(1)</script> hello',
        allowedTags: ['info_leaves_org'],
        targetChannelId: 'slack:C01234ABCD',
        resolutionSummary: null,
        resolvedBy: null,
        expiresAt: Date.now() + 60_000,
        createdAt: Date.now(),
        actionButtons: [
          { tokenId: 'act_0001', actionKind: 'approve', label: 'Approve once' },
          { tokenId: 'act_0002', actionKind: 'deny', label: 'Deny' },
        ],
      },
    ],
    outboxEntries: [],
    outboxCounts: { pending: 0, sent: 0, shadow_suppressed: 1 },
  };

  return {
    actionsCalled,
    messagesSent,
    backend: {
      getState: () => Promise.resolve(state),
      executeAction: (tokenId) => {
        actionsCalled.push(tokenId);
        return Promise.resolve({ ok: true, outcome: 'approved', summary: 'Approved once' });
      },
      resolveOutbox: () => Promise.resolve({ ok: true, status: 'sent' }),
      stopItem: () => Promise.resolve({ ok: true, summary: 'Stopped' }),
      sendOwnerMessage: (body) => {
        messagesSent.push(body);
        return Promise.resolve({ ok: true, sourceId: 'web_1' });
      },
    },
  };
}

function rawHttpCall(opts: {
  readonly port: number;
  readonly path: string;
  readonly method?: string;
  readonly headers?: Record<string, string>;
  readonly body?: string;
}): Promise<{ readonly status: number; readonly headers: Record<string, string | string[] | undefined>; readonly body: string }> {
  return new Promise((resolveReq, rejectReq) => {
    const req = httpRequest(
      {
        hostname: '127.0.0.1',
        port: opts.port,
        path: opts.path,
        method: opts.method ?? 'GET',
        headers: opts.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          resolveReq({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', rejectReq);
    if (opts.body !== undefined) {
      req.write(opts.body);
    }
    req.end();
  });
}

describe('@sheepdog/channel-web security & workbench server', () => {
  it('refuses non-127.0.0.1 bind hosts (Spec 006 §3.6 / M16)', async () => {
    const { backend } = createMockBackend();
    await expect(startWebServer({ host: '0.0.0.0', backend })).rejects.toThrow(/127\.0\.0\.1/);
    await expect(startWebServer({ host: '::', backend })).rejects.toThrow(/127\.0\.0\.1/);
    await expect(startWebServer({ host: 'localhost', backend })).rejects.toThrow(/127\.0\.0\.1/);
  });

  it('blocks DNS rebinding via Host header, enforces zero cookies, strict CSP, one-time redeem, and JSON Content-Type', async () => {
    const { backend, actionsCalled, messagesSent } = createMockBackend();
    const srv = await startWebServer({ host: '127.0.0.1', port: 0, backend });
    servers.push(srv);

    // DNS rebinding Host header rejected on static & API paths (M16)
    const rebindRes = await rawHttpCall({
      port: srv.port,
      path: '/',
      headers: { Host: `evil.attacker:${String(srv.port)}` },
    });
    expect(rebindRes.status).toBe(403);

    // Valid loopback HTML response has strict CSP & zero Set-Cookie
    const htmlRes = await rawHttpCall({
      port: srv.port,
      path: '/',
      headers: { Host: `127.0.0.1:${String(srv.port)}` },
    });
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.headers['set-cookie']).toBeUndefined();
    expect(String(htmlRes.headers['content-security-policy'])).toContain("default-src 'none'");
    expect(String(htmlRes.headers['content-security-policy'])).toContain("frame-ancestors 'none'");
    expect(String(htmlRes.headers['content-security-policy'])).toContain("script-src 'self'");

    // Unauthenticated /api/state rejected
    const unauth = await fetch(`${srv.baseUrl}/api/state`);
    expect(unauth.status).toBe(401);

    // Non-JSON POST rejected with 415
    const code = srv.bootstrapUrl.split('#code=')[1] ?? '';
    expect(code.length).toBeGreaterThanOrEqual(32);
    const badCt = await fetch(`${srv.baseUrl}/api/auth/redeem`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: JSON.stringify({ code }),
    });
    expect(badCt.status).toBe(415);

    // One-time redeem succeeds once and returns Bearer token (ZERO Set-Cookie!)
    const redeem1 = await fetch(`${srv.baseUrl}/api/auth/redeem`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code }),
    });
    expect(redeem1.status).toBe(200);
    expect(redeem1.headers.get('set-cookie')).toBeNull();
    const redeemed = (await redeem1.json()) as { token: string };
    expect(redeemed.token).toBe(srv.sessionToken);

    // Reusing the same code fails with 401
    const redeem2 = await fetch(`${srv.baseUrl}/api/auth/redeem`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code }),
    });
    expect(redeem2.status).toBe(401);

    // Authenticated /api/state, /api/action, /api/message succeed
    const stRes = await fetch(`${srv.baseUrl}/api/state`, {
      headers: { Authorization: `Bearer ${redeemed.token}` },
    });
    expect(stRes.status).toBe(200);
    const stJson = (await stRes.json()) as WebWorkbenchState;
    expect(stJson.shadowMode).toBe(true);
    expect(stJson.pendingAsks.length).toBe(1);

    const actRes = await fetch(`${srv.baseUrl}/api/action`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${redeemed.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ tokenId: 'act_0001' }),
    });
    expect(actRes.status).toBe(200);
    expect(actionsCalled).toEqual(['act_0001']);

    const msgRes = await fetch(`${srv.baseUrl}/api/message`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${redeemed.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ body: 'hello from owner', channelId: 'web:control' }),
    });
    expect(msgRes.status).toBe(200);
    expect(messagesSent).toEqual(['hello from owner']);
    expect(stJson.locale).toBe('en');
  });

  it('exposes configured locale (zh-CN) on /api/auth/redeem and /api/state', async () => {
    const { backend } = createMockBackend();
    const srv = await startWebServer({ port: 0, backend, locale: 'zh-CN' });
    servers.push(srv);

    const code = srv.bootstrapUrl.split('#code=')[1] ?? '';
    const redeemRes = await fetch(`${srv.baseUrl}/api/auth/redeem`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code }),
    });
    expect(redeemRes.status).toBe(200);
    const redeemed = (await redeemRes.json()) as { token: string; locale: string };
    expect(redeemed.locale).toBe('zh-CN');

    const stRes = await fetch(`${srv.baseUrl}/api/state`, {
      headers: { Authorization: `Bearer ${redeemed.token}` },
    });
    expect(stRes.status).toBe(200);
    const stJson = (await stRes.json()) as WebWorkbenchState;
    expect(stJson.locale).toBe('zh-CN');
  });
});
