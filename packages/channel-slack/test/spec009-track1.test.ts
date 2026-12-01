import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import type { ChannelInboundEvent } from '@sheepdog/channel';
import { describe, expect, it } from 'vitest';
import { createSlackChannelPlugin } from '../src/index.js';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function encodeWsFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.byteLength;
  if (len < 126) {
    return Buffer.concat([Buffer.from([0x80 | opcode, len]), payload]);
  }
  const hdr = Buffer.alloc(4);
  hdr[0] = 0x80 | opcode;
  hdr[1] = 126;
  hdr.writeUInt16BE(len, 2);
  return Buffer.concat([hdr, payload]);
}

function readRawBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolveBody, rejectBody) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => resolveBody(Buffer.concat(chunks).toString('utf8')));
    req.on('error', rejectBody);
  });
}

async function waitUntil(pred: () => boolean | Promise<boolean>, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await pred()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`waitUntil timed out after ${String(timeoutMs)}ms`);
}

describe('Spec 009 Track 1 Bug B — Slack DM peerIsInternal, selfTeamId, is_member, cold-start token & watermark', () => {
  it('classifies internal colleague DMs as non-external, fails closed for external/restricted/cross-team/unknown peers, and verifies team_id on probe', async () => {
    const postAuthHeaders: Array<{ readonly channel: string; readonly auth: string }> = [];
    let userTokenTeamId = 'T_TEAM_A';

    const srv = createServer((req, res) => {
      void (async () => {
        const path = (req.url ?? '').split('?')[0] ?? '';
        const auth = req.headers.authorization ?? '';
        const raw = await readRawBody(req);
        const form = new URLSearchParams(raw);
        const reply = (obj: Record<string, unknown>) => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(obj));
        };

        if (path === '/api/auth.test') {
          if (auth === 'Bearer xoxp-user-1') {
            reply({ ok: true, user_id: 'U_OWNER', team_id: userTokenTeamId });
          } else {
            reply({ ok: true, user_id: 'U_BOT', bot_id: 'B_BOT', app_id: 'A_APP', team_id: 'T_TEAM_A' });
          }
          return;
        }

        if (path === '/api/conversations.info') {
          const ch = form.get('channel') ?? '';
          // Personal colleague DMs are invisible to botToken and require userToken fallback
          if (ch.startsWith('D')) {
            if (auth !== 'Bearer xoxp-user-1') {
              reply({ ok: false, error: 'channel_not_found' });
              return;
            }
            const peerByDm: Record<string, string> = {
              DINTCOL01: 'U_INT_COL',
              DSTRANG01: 'U_STRANGER',
              DRESTRI01: 'U_RESTRICTED',
              DULTRAR01: 'U_ULTRA',
              DXTEAM001: 'U_OTHER_TEAM',
              DFAILUI01: 'U_API_ERR',
            };
            const peer = peerByDm[ch];
            if (peer !== undefined) {
              reply({ ok: true, channel: { id: ch, is_im: true, user: peer } });
              return;
            }
          }
          // Public channels succeed with botToken even when is_member is false!
          if (ch === 'CPUBABSENT1') {
            reply({
              ok: true,
              channel: { id: ch, is_im: false, is_private: false, is_member: false, num_members: 12 },
            });
            return;
          }
          if (ch === 'CPUBMEMBR1') {
            reply({
              ok: true,
              channel: { id: ch, is_im: false, is_private: false, is_member: true, num_members: 8 },
            });
            return;
          }
          reply({ ok: false, error: 'channel_not_found' });
          return;
        }

        if (path === '/api/users.info') {
          const u = form.get('user') ?? '';
          if (u === 'U_INT_COL') {
            // Simulate botToken lacking users:read, falling back to userToken!
            if (auth !== 'Bearer xoxp-user-1') {
              reply({ ok: false, error: 'missing_scope' });
              return;
            }
            reply({
              ok: true,
              user: {
                id: u,
                team_id: 'T_TEAM_A',
                name: 'colleague_a',
                is_stranger: false,
                is_restricted: false,
                is_ultra_restricted: false,
                profile: { display_name: 'Colleague A' },
              },
            });
            return;
          }
          if (u === 'U_STRANGER') {
            reply({ ok: true, user: { id: u, team_id: 'T_TEAM_A', is_stranger: true } });
            return;
          }
          if (u === 'U_RESTRICTED') {
            reply({ ok: true, user: { id: u, team_id: 'T_TEAM_A', is_restricted: true } });
            return;
          }
          if (u === 'U_ULTRA') {
            reply({ ok: true, user: { id: u, team_id: 'T_TEAM_A', is_ultra_restricted: true } });
            return;
          }
          if (u === 'U_OTHER_TEAM') {
            reply({
              ok: true,
              user: {
                id: u,
                team_id: 'T_EXTERNAL_ORG',
                is_stranger: false,
                is_restricted: false,
                is_ultra_restricted: false,
              },
            });
            return;
          }
          reply({ ok: false, error: 'user_not_found' });
          return;
        }

        if (path === '/api/chat.postMessage') {
          const body = JSON.parse(raw) as { channel?: string };
          postAuthHeaders.push({ channel: body.channel ?? '', auth });
          reply({ ok: true, channel: body.channel ?? 'C0', ts: '1700000500.000001' });
          return;
        }

        reply({ ok: false, error: 'unknown' });
      })();
    });

    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    const port = (srv.address() as AddressInfo).port;
    const apiBaseUrl = `http://127.0.0.1:${String(port)}/api`;

    try {
      // 1. Cross-team userToken mismatch must fail probe()
      userTokenTeamId = 'T_WRONG_TEAM';
      const mismatchPlugin = createSlackChannelPlugin({
        botToken: 'xoxb-bot-1',
        userToken: 'xoxp-user-1',
        apiBaseUrl,
      });
      const badProbe = await mismatchPlugin.probe();
      expect(badProbe.ok).toBe(false);
      expect(badProbe.details).toContain('team_id');

      // 2. Matching team_id passes probe() and classifies DMs accurately
      userTokenTeamId = 'T_TEAM_A';
      const plugin = createSlackChannelPlugin({
        botToken: 'xoxb-bot-1',
        userToken: 'xoxp-user-1',
        ownerUserId: 'U_OWNER',
        apiBaseUrl,
      });
      expect((await plugin.probe()).ok).toBe(true);

      // Internal colleague DM (not pre-listed in internalUserIds, resolved via users.info userToken fallback!)
      const internalDm = await plugin.fetchAudience!('slack:DINTCOL01');
      expect(internalDm).toMatchObject({
        channelId: 'slack:DINTCOL01',
        channelKind: 'dm',
        hasExternalOrg: false,
        memberCount: 2,
        checkedWithTokenKind: 'user',
      });

      // External / stranger / restricted / ultra-restricted / cross-team / API-error DMs MUST stay Fail-Closed
      for (const extCh of [
        'slack:DSTRANG01',
        'slack:DRESTRI01',
        'slack:DULTRAR01',
        'slack:DXTEAM001',
        'slack:DFAILUI01',
      ]) {
        const fact = await plugin.fetchAudience!(extCh);
        expect(fact, extCh).toMatchObject({
          channelId: extCh,
          channelKind: 'dm',
          hasExternalOrg: true,
          checkedWithTokenKind: 'user',
        });
      }

      // 3. Cold-start send() to public channel where botToken conversations.info returns is_member=false -> uses userToken!
      postAuthHeaders.length = 0;
      await plugin.send({
        outboxId: 'ob-cold-absent',
        kind: 'reply',
        identityMode: 'auto',
        channelId: 'slack:CPUBABSENT1',
        externalChannelId: 'CPUBABSENT1',
        idempotencyKey: 'ob-cold-absent',
        body: 'Reply to public channel where bot is absent',
      });
      expect(postAuthHeaders).toEqual([
        { channel: 'CPUBABSENT1', auth: 'Bearer xoxp-user-1' },
      ]);

      // 4. Cold-start send() to public channel where botToken conversations.info returns is_member=true -> uses botToken!
      postAuthHeaders.length = 0;
      await plugin.send({
        outboxId: 'ob-cold-member',
        kind: 'reply',
        identityMode: 'auto',
        channelId: 'slack:CPUBMEMBR1',
        externalChannelId: 'CPUBMEMBR1',
        idempotencyKey: 'ob-cold-member',
        body: 'Reply to public channel where bot is a member',
      });
      expect(postAuthHeaders).toEqual([
        { channel: 'CPUBMEMBR1', auth: 'Bearer xoxb-bot-1' },
      ]);
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });

  it('advances watermark ONLY after sink.onEvent commits and runs startup catch-up when a persisted watermark exists', async () => {
    const sockets: Duplex[] = [];
    let port = 0;
    let catchUpHistoryCalls = 0;

    const srv = createServer((req, res) => {
      const path = (req.url ?? '').split('?')[0] ?? '';
      const reply = (obj: Record<string, unknown>) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(obj));
      };
      if (path === '/api/auth.test') {
        reply({ ok: true, user_id: 'U_BOT', bot_id: 'B_BOT', team_id: 'T_TEAM_A' });
        return;
      }
      if (path === '/api/apps.connections.open') {
        reply({ ok: true, url: `ws://127.0.0.1:${String(port)}/ws` });
        return;
      }
      if (path === '/api/users.conversations') {
        reply({
          ok: true,
          channels: [{ id: 'CWATER01', is_private: false }],
          response_metadata: { next_cursor: '' },
        });
        return;
      }
      if (path === '/api/conversations.history') {
        catchUpHistoryCalls += 1;
        reply({
          ok: true,
          messages: [
            { ts: '1700000150.000001', user: 'U_COL_1', text: 'Missed while offline' },
          ],
          response_metadata: { next_cursor: '' },
        });
        return;
      }
      if (path === '/api/conversations.replies') {
        reply({
          ok: true,
          messages: [],
          response_metadata: { next_cursor: '' },
        });
        return;
      }
      reply({ ok: false, error: 'unknown' });
    });

    srv.on('upgrade', (req, socket) => {
      const key = req.headers['sec-websocket-key'];
      if (typeof key !== 'string') {
        socket.destroy();
        return;
      }
      const accept = createHash('sha1').update(`${key}${WS_GUID}`).digest('base64');
      socket.write(
        `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
      sockets.push(socket);
      socket.write(
        encodeWsFrame(0x1, Buffer.from(JSON.stringify({ type: 'hello', num_connections: 1 }), 'utf8')),
      );
    });

    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => {
      port = (srv.address() as AddressInfo).port;
      r();
    }));

    try {
      const watermarks: string[] = [];
      const spooled: ChannelInboundEvent[] = [];
      let failOnce = true;

      const plugin = createSlackChannelPlugin({
        botToken: 'xoxb-wm-1',
        appToken: 'xapp-wm-1',
        apiBaseUrl: `http://127.0.0.1:${String(port)}/api`,
        reconnectBaseDelayMs: 25,
        getWatermark: () => '1700000100.000001',
        setWatermark: (ts) => watermarks.push(ts),
      });

      const ac = new AbortController();
      await plugin.startInbound!(
        {
          onEvent(ev) {
            if (ev.type === 'message_upsert' && ev.sourceId === '1700000200.000001' && failOnce) {
              failOnce = false;
              return Promise.reject(new Error('spool_commit_failed'));
            }
            spooled.push(ev);
            return Promise.resolve();
          },
          onCompetingConsumer: () => undefined,
        },
        ac.signal,
      );

      // 1. Persisted watermark triggers startup catch-up on first hello_ok
      await waitUntil(() => catchUpHistoryCalls >= 1 && spooled.some((e) => e.type === 'message_upsert' && e.body === 'Missed while offline'));
      expect(watermarks).toContain('1700000150.000001');

      // 2. Live event that fails sink.onEvent MUST NOT advance watermark
      const ws1 = sockets[sockets.length - 1]!;
      ws1.write(
        encodeWsFrame(
          0x1,
          Buffer.from(
            JSON.stringify({
              envelope_id: 'env-fail',
              type: 'events_api',
              payload: {
                event: {
                  type: 'message',
                  channel: 'CWATER01',
                  user: 'U_COL_1',
                  text: 'Will fail spool once',
                  ts: '1700000200.000001',
                },
              },
            }),
            'utf8',
          ),
        ),
      );

      // Wait for reconnect after spool failure
      await waitUntil(() => sockets.length >= 2);
      expect(watermarks).not.toContain('1700000200.000001');

      // 3. Redelivered event that succeeds sink.onEvent DOES advance watermark
      const ws2 = sockets[sockets.length - 1]!;
      ws2.write(
        encodeWsFrame(
          0x1,
          Buffer.from(
            JSON.stringify({
              envelope_id: 'env-ok',
              type: 'events_api',
              payload: {
                event: {
                  type: 'message',
                  channel: 'CWATER01',
                  user: 'U_COL_1',
                  text: 'Will fail spool once',
                  ts: '1700000200.000001',
                },
              },
            }),
            'utf8',
          ),
        ),
      );
      await waitUntil(() => watermarks.includes('1700000200.000001'));
      expect(watermarks[watermarks.length - 1]).toBe('1700000200.000001');

      // 4. P1-2: Live message_revise failing sink.onEvent MUST NOT advance watermark; succeeding retry DOES!
      let failReviseOnce = true;
      const origOnEvent = spooled;
      expect(origOnEvent.length).toBeGreaterThan(0);
      await plugin.stopInbound!();

      const watermarksRevise: string[] = [];
      const pluginRev = createSlackChannelPlugin({
        botToken: 'xoxb-wm-rev-1',
        appToken: 'xapp-wm-rev-1',
        apiBaseUrl: `http://127.0.0.1:${String(port)}/api`,
        reconnectBaseDelayMs: 25,
        setWatermark: (ts) => watermarksRevise.push(ts),
      });
      const acRev = new AbortController();
      await pluginRev.startInbound!(
        {
          onEvent(ev) {
            if (ev.type === 'message_revise' && failReviseOnce) {
              failReviseOnce = false;
              return Promise.reject(new Error('revise_spool_failed'));
            }
            return Promise.resolve();
          },
          onCompetingConsumer: () => undefined,
        },
        acRev.signal,
      );
      const sockCountBefore = sockets.length;
      const wsRev1 = sockets[sockets.length - 1]!;
      wsRev1.write(
        encodeWsFrame(
          0x1,
          Buffer.from(
            JSON.stringify({
              envelope_id: 'env-rev-fail',
              type: 'events_api',
              payload: {
                event: {
                  type: 'message',
                  subtype: 'message_changed',
                  channel: 'CWATER01',
                  ts: '1700000300.000001',
                  message: { user: 'U_COL_1', text: 'Edited body', ts: '1700000200.000001' },
                  previous_message: { user: 'U_COL_1', text: 'Old body', ts: '1700000200.000001' },
                },
              },
            }),
            'utf8',
          ),
        ),
      );
      await waitUntil(() => sockets.length > sockCountBefore);
      expect(watermarksRevise).not.toContain('1700000300.000001');

      const wsRev2 = sockets[sockets.length - 1]!;
      wsRev2.write(
        encodeWsFrame(
          0x1,
          Buffer.from(
            JSON.stringify({
              envelope_id: 'env-rev-ok',
              type: 'events_api',
              payload: {
                event: {
                  type: 'message',
                  subtype: 'message_changed',
                  channel: 'CWATER01',
                  ts: '1700000300.000001',
                  message: { user: 'U_COL_1', text: 'Edited body', ts: '1700000200.000001' },
                  previous_message: { user: 'U_COL_1', text: 'Old body', ts: '1700000200.000001' },
                },
              },
            }),
            'utf8',
          ),
        ),
      );
      await waitUntil(() => watermarksRevise.includes('1700000300.000001'));
      await pluginRev.stopInbound!();
    } finally {
      for (const s of sockets) s.destroy();
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });

  it('P0-1: requires positive team_id proof, TTL-revalidates internalUserIds/demoted peers, disables rejected userToken, and fails closed on private channel member errors', async () => {
    let demoted = false;
    let userTokenTeam = 'T_WRONG_ORG';
    const seenAuthHeaders: Array<{ path: string; auth: string }> = [];

    const srv = createServer((req, res) => {
      void (async () => {
        const path = (req.url ?? '').split('?')[0] ?? '';
        const auth = String(req.headers.authorization ?? '');
        const raw = await readRawBody(req);
        const form = new URLSearchParams(raw);
        seenAuthHeaders.push({ path, auth });
        const reply = (obj: Record<string, unknown>) => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(obj));
        };

        if (path === '/api/auth.test') {
          if (auth === 'Bearer xoxp-rejected-1') {
            reply({ ok: true, user_id: 'U_OWNER', team_id: userTokenTeam });
            return;
          }
          reply({ ok: true, user_id: 'U_BOT', bot_id: 'B_BOT', team_id: 'T_TEAM_A' });
          return;
        }
        if (path === '/api/conversations.info') {
          const ch = form.get('channel') ?? '';
          if (ch === 'DMNOTEAM1') {
            reply({ ok: true, channel: { id: ch, is_im: true, user: 'U_NO_TEAM' } });
            return;
          }
          if (ch === 'DMDEMOTE1') {
            reply({ ok: true, channel: { id: ch, is_im: true, user: 'U_DEMOTE' } });
            return;
          }
          if (ch === 'GPRIVFAIL1') {
            reply({
              ok: true,
              channel: { id: ch, is_private: true, is_ext_shared: false, num_members: 3 },
            });
            return;
          }
          if (ch === 'DMUSERONLY1') {
            if (auth === 'Bearer xoxb-bot-p0') {
              reply({ ok: false, error: 'channel_not_found' });
              return;
            }
            reply({ ok: true, channel: { id: ch, is_im: true, user: 'U_DEMOTE' } });
            return;
          }
          reply({ ok: true, channel: { id: ch, is_private: false, num_members: 3, is_member: true } });
          return;
        }
        if (path === '/api/conversations.members') {
          reply({ ok: false, error: 'missing_scope' });
          return;
        }
        if (path === '/api/users.info') {
          const u = form.get('user') ?? '';
          if (u === 'U_NO_TEAM') {
            // Missing team_id MUST fail closed!
            reply({ ok: true, user: { id: u, is_stranger: false, is_restricted: false } });
            return;
          }
          if (u === 'U_DEMOTE') {
            reply({
              ok: true,
              user: {
                id: u,
                team_id: 'T_TEAM_A',
                is_stranger: false,
                is_restricted: demoted,
              },
            });
            return;
          }
          reply({ ok: false, error: 'user_not_found' });
          return;
        }
        if (path === '/api/chat.postMessage') {
          reply({ ok: true, channel: 'CTEST0001', ts: '1700000900.000001' });
          return;
        }
        reply({ ok: false, error: 'unknown' });
      })();
    });

    const port = await new Promise<number>((resolvePort) => {
      srv.listen(0, '127.0.0.1', () => resolvePort((srv.address() as AddressInfo).port));
    });

    try {
      // 1. Before probe() (selfTeamId === undefined): DM peer MUST fail closed even if listed in internalUserIds!
      const unprobed = createSlackChannelPlugin({
        botToken: 'xoxb-bot-p0',
        apiBaseUrl: `http://127.0.0.1:${String(port)}/api`,
        internalUserIds: ['U_DEMOTE'],
        userInfoCacheTtlMs: 25,
      });
      const beforeProbe = await unprobed.fetchAudience!('slack:DMDEMOTE1');
      expect(beforeProbe?.hasExternalOrg).toBe(true);

      // 2. After probe(): U_NO_TEAM (missing team_id) fails closed; U_DEMOTE starts internal then flips external after TTL!
      expect((await unprobed.probe()).ok).toBe(true);
      const noTeamFact = await unprobed.fetchAudience!('slack:DMNOTEAM1');
      expect(noTeamFact?.hasExternalOrg).toBe(true);

      const initialColleague = await unprobed.fetchAudience!('slack:DMDEMOTE1');
      expect(initialColleague?.hasExternalOrg).toBe(false);

      demoted = true;
      await new Promise((r) => setTimeout(r, 40));
      const demotedColleague = await unprobed.fetchAudience!('slack:DMDEMOTE1');
      expect(demotedColleague?.hasExternalOrg).toBe(true);

      // 3. Private channel with failing conversations.members MUST return null (NOT fall through to num_members)!
      const privFail = await unprobed.fetchAudience!('slack:GPRIVFAIL1');
      expect(privFail).toBeNull();

      // 4. Rejected cross-team userToken MUST NEVER be used by fetchAudience or send!
      const badUserPlugin = createSlackChannelPlugin({
        botToken: 'xoxb-bot-p0',
        userToken: 'xoxp-rejected-1',
        apiBaseUrl: `http://127.0.0.1:${String(port)}/api`,
      });
      const probeRes = await badUserPlugin.probe();
      expect(probeRes.ok).toBe(false);
      seenAuthHeaders.length = 0;

      // fetchAudience must NOT fall back to rejected userToken
      expect(await badUserPlugin.fetchAudience!('slack:DMUSERONLY1')).toBeNull();
      // explicit identityMode='user' must fail with auth_paused
      await expect(
        badUserPlugin.send({
          outboxId: 'ob-rej-user',
          kind: 'reply',
          channelId: 'slack:CTEST0001',
          externalChannelId: 'CTEST0001',
          idempotencyKey: 'ob-rej-user',
          identityMode: 'user',
          body: 'Should fail',
        }),
      ).rejects.toThrow(/rejected by probe/i);
      // auto mode falls back cleanly to botToken and NEVER sends rejected userToken
      await badUserPlugin.send({
        outboxId: 'ob-rej-auto',
        kind: 'reply',
        channelId: 'slack:CTEST0001',
        externalChannelId: 'CTEST0001',
        idempotencyKey: 'ob-rej-auto',
        identityMode: 'auto',
        body: 'Bot fallback',
      });
      expect(seenAuthHeaders.some((h) => h.auth === 'Bearer xoxp-rejected-1')).toBe(false);

      // 5. Once userToken matches team_id, a fresh valid probe clears rejection
      userTokenTeam = 'T_TEAM_A';
      expect((await badUserPlugin.probe()).ok).toBe(true);

      // 6. Round 2 Fix 1.1: fetchAudience MUST bypass the 6-hour userInfoCache so a colleague
      // downgraded to guest is caught IMMEDIATELY on the next audience refresh without waiting 6h!
      demoted = false;
      const longCachePlugin = createSlackChannelPlugin({
        botToken: 'xoxb-bot-p0',
        apiBaseUrl: `http://127.0.0.1:${String(port)}/api`,
        userInfoCacheTtlMs: 6 * 3_600_000,
      });
      expect((await longCachePlugin.probe()).ok).toBe(true);
      expect((await longCachePlugin.fetchAudience!('slack:DMDEMOTE1'))?.hasExternalOrg).toBe(false);
      // Immediately demote without waiting for the 6h userInfoCache TTL
      demoted = true;
      expect((await longCachePlugin.fetchAudience!('slack:DMDEMOTE1'))?.hasExternalOrg).toBe(true);
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });

  it('Round 2 Fix 1.2: probe() fails closed and rejects userToken when team_id is omitted from auth.test', async () => {
    const seenAuth: string[] = [];
    const srv = createServer((req, res) => {
      void (async () => {
        const path = (req.url ?? '').split('?')[0] ?? '';
        const auth = String(req.headers.authorization ?? '');
        seenAuth.push(`${path}:${auth}`);
        await readRawBody(req);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (path === '/api/auth.test') {
          // Neither bot nor user returns team_id!
          res.end(JSON.stringify({ ok: true, user_id: auth.includes('xoxp-') ? 'U_OWNER' : 'U_BOT', bot_id: 'B_BOT' }));
          return;
        }
        if (path === '/api/conversations.info') {
          if (auth.includes('xoxb-')) {
            res.end(JSON.stringify({ ok: false, error: 'channel_not_found' }));
            return;
          }
          res.end(JSON.stringify({ ok: true, channel: { id: 'DMDUAL01', is_im: true, user: 'U_OWNER' } }));
          return;
        }
        res.end(JSON.stringify({ ok: false, error: 'unknown' }));
      })();
    });

    const port = await new Promise<number>((resolvePort) => {
      srv.listen(0, '127.0.0.1', () => resolvePort((srv.address() as AddressInfo).port));
    });

    try {
      const plugin = createSlackChannelPlugin({
        botToken: 'xoxb-dual-missing',
        userToken: 'xoxp-dual-missing',
        apiBaseUrl: `http://127.0.0.1:${String(port)}/api`,
      });
      const probeRes = await plugin.probe();
      expect(probeRes.ok).toBe(false);
      expect(probeRes.details).toContain('team_id');

      seenAuth.length = 0;
      expect(await plugin.fetchAudience!('slack:DMDUAL01')).toBeNull();
      expect(seenAuth.some((s) => s.includes('xoxp-dual-missing'))).toBe(false);
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });

  it('P0-2: fails closed on truncated 20-page conversations.members and prevents slow earlier hub refresh from clearing a newer revocation', async () => {
    let hubCallIdx = 0;
    let releaseSlowHub!: () => void;
    const slowHubGate = new Promise<void>((r) => {
      releaseSlowHub = r;
    });

    const srv = createServer((req, res) => {
      void (async () => {
        const path = (req.url ?? '').split('?')[0] ?? '';
        const raw = await readRawBody(req);
        const form = new URLSearchParams(raw);
        const reply = (obj: Record<string, unknown>) => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(obj));
        };

        if (path === '/api/auth.test') {
          reply({ ok: true, user_id: 'U_BOT', bot_id: 'B_BOT', team_id: 'T_TEAM_A' });
          return;
        }
        if (path === '/api/conversations.info') {
          const ch = form.get('channel') ?? '';
          reply({
            ok: true,
            channel: { id: ch, is_private: true, is_ext_shared: false, num_members: 2 },
          });
          return;
        }
        if (path === '/api/conversations.members') {
          const ch = form.get('channel') ?? '';
          if (ch === 'GTRUNC201') {
            // Always return a non-empty next_cursor -> exceeds 20-page ceiling!
            reply({
              ok: true,
              members: ['U_OWNER', 'U_BOT'],
              response_metadata: { next_cursor: 'cursor_more' },
            });
            return;
          }
          if (ch === 'GHUBRACE1') {
            hubCallIdx += 1;
            const callNum = hubCallIdx;
            if (callNum === 1) {
              // Slow earlier request sees safe members [U_OWNER, U_BOT]
              await slowHubGate;
              reply({
                ok: true,
                members: ['U_OWNER', 'U_BOT'],
                response_metadata: { next_cursor: '' },
              });
              return;
            }
            // Faster newer request sees an intruder!
            reply({
              ok: true,
              members: ['U_OWNER', 'U_BOT', 'U_INTRUDER'],
              response_metadata: { next_cursor: '' },
            });
            return;
          }
          reply({ ok: true, members: ['U_OWNER', 'U_BOT'], response_metadata: { next_cursor: '' } });
          return;
        }
        reply({ ok: false, error: 'unknown' });
      })();
    });

    const port = await new Promise<number>((resolvePort) => {
      srv.listen(0, '127.0.0.1', () => resolvePort((srv.address() as AddressInfo).port));
    });

    try {
      const plugin = createSlackChannelPlugin({
        botToken: 'xoxb-hub-p02',
        ownerUserId: 'U_OWNER',
        hubChannelId: 'slack:GHUBRACE1',
        apiBaseUrl: `http://127.0.0.1:${String(port)}/api`,
      });
      expect((await plugin.probe()).ok).toBe(true);

      // 1. Truncated 20-page private channel fails closed (returns null)
      const truncFact = await plugin.fetchAudience!('slack:GTRUNC201');
      expect(truncFact).toBeNull();

      // 2. Race: slow earlier safe refresh starts BEFORE fast revocation
      const slowSafePromise = plugin.fetchAudience!('slack:GHUBRACE1');
      await new Promise((r) => setTimeout(r, 15));
      const fastRevoke = await plugin.fetchAudience!('slack:GHUBRACE1');
      expect(fastRevoke?.ownerOnly).toBe(false);
      expect(plugin.isHubMirroringHalted()).toBe(true);

      // Now let the slower earlier safe request finish
      releaseSlowHub();
      const slowSafe = await slowSafePromise;
      expect(slowSafe).not.toBeNull();
      // observedAt captured at START of request -> strictly earlier than fastRevoke!
      expect(slowSafe!.observedAt).toBeLessThan(fastRevoke!.observedAt);
      // MUST NOT un-halt the revoked Hub!
      expect(plugin.isHubMirroringHalted()).toBe(true);
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });

  it('P1-2 & Round 2 Fix 2: failed catch-up pins persisted floor across live events on other channels until full sweep recovers', async () => {
    let failSecondChannel = true;
    const seenHistoryOldestByChannel: Array<{ ch: string; oldest: string }> = [];
    const sockets: Duplex[] = [];
    let port = 0;

    const srv = createServer((req, res) => {
      void (async () => {
        const path = (req.url ?? '').split('?')[0] ?? '';
        const raw = await readRawBody(req);
        const form = new URLSearchParams(raw);
        const reply = (obj: Record<string, unknown>) => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(obj));
        };

        if (path === '/api/auth.test') {
          reply({ ok: true, user_id: 'U_BOT', bot_id: 'B_BOT', team_id: 'T_TEAM_A' });
          return;
        }
        if (path === '/api/apps.connections.open') {
          reply({ ok: true, url: `ws://127.0.0.1:${String(port)}/ws` });
          return;
        }
        if (path === '/api/users.conversations') {
          reply({
            ok: true,
            channels: [
              { id: 'COK00001', is_private: false },
              { id: 'CFAIL002', is_private: false },
            ],
            response_metadata: { next_cursor: '' },
          });
          return;
        }
        if (path === '/api/conversations.history') {
          const ch = form.get('channel') ?? '';
          const oldest = form.get('oldest') ?? '';
          seenHistoryOldestByChannel.push({ ch, oldest });
          if (ch === 'COK00001') {
            reply({
              ok: true,
              messages: [{ user: 'U_COL_1', text: 'From ch1', ts: '1700000250.000100' }],
              response_metadata: { next_cursor: '' },
            });
            return;
          }
          if (ch === 'CFAIL002') {
            if (failSecondChannel) {
              reply({ ok: false, error: 'ratelimited' });
              return;
            }
            reply({
              ok: true,
              messages: [{ user: 'U_COL_2', text: 'Recovered from ch2', ts: '1700000240.000100' }],
              response_metadata: { next_cursor: '' },
            });
            return;
          }
        }
        reply({ ok: true });
      })();
    });

    srv.on('upgrade', (req, socket) => {
      const key = req.headers['sec-websocket-key'];
      if (typeof key !== 'string') {
        socket.destroy();
        return;
      }
      const accept = createHash('sha1').update(`${key}${WS_GUID}`).digest('base64');
      socket.write(
        `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
      sockets.push(socket);
      socket.write(
        encodeWsFrame(0x1, Buffer.from(JSON.stringify({ type: 'hello', num_connections: 1 }), 'utf8')),
      );
    });

    await new Promise<void>((r) =>
      srv.listen(0, '127.0.0.1', () => {
        port = (srv.address() as AddressInfo).port;
        r();
      }),
    );

    try {
      let persistedWatermark: string | null = '1700000100.000001';
      const watermarkWrites: string[] = [];
      const spooled: ChannelInboundEvent[] = [];

      const plugin = createSlackChannelPlugin({
        botToken: 'xoxb-cu-p12',
        appToken: 'xapp-cu-p12',
        apiBaseUrl: `http://127.0.0.1:${String(port)}/api`,
        catchUpOverlapSec: 180,
        getWatermark: () => persistedWatermark,
        setWatermark: (val) => {
          persistedWatermark = val;
          watermarkWrites.push(val);
        },
      });

      const sink = {
        onEvent: (ev: ChannelInboundEvent) => {
          spooled.push(ev);
          return Promise.resolve();
        },
        onCompetingConsumer: () => undefined,
      };

      // 1. Startup catch-up: COK00001 succeeds, CFAIL002 is rate-limited -> floor pinned at 1700000100.000001!
      const ac = new AbortController();
      await plugin.startInbound!(sink, ac.signal);
      await waitUntil(() =>
        seenHistoryOldestByChannel.some((x) => x.ch === 'CFAIL002'),
      );
      await waitUntil(() => watermarkWrites.length >= 1);
      expect(persistedWatermark).toContain('"failedCatchupFloorSec"');
      expect(persistedWatermark).not.toBe('1700000250.000100');

      // 2. Live Socket Mode event arrives on healthy channel COK00001 at ts=1700000500.000001!
      //    Persisted watermark MUST stay pinned at the pre-failure floor (NOT overwritten to 1700000500.000001)!
      const ws = sockets[sockets.length - 1]!;
      ws.write(
        encodeWsFrame(
          0x1,
          Buffer.from(
            JSON.stringify({
              envelope_id: 'env-live-ch1',
              type: 'events_api',
              payload: {
                event: {
                  type: 'message',
                  channel: 'COK00001',
                  user: 'U_COL_1',
                  text: 'Live event on ch1 while ch2 is degraded',
                  ts: '1700000500.000001',
                },
              },
            }),
            'utf8',
          ),
        ),
      );
      await waitUntil(() =>
        spooled.some(
          (e) => e.type === 'message_upsert' && e.body === 'Live event on ch1 while ch2 is degraded',
        ),
      );
      expect(persistedWatermark).toContain('"failedCatchupFloorSec"');
      expect(watermarkWrites).not.toContain('1700000500.000001');

      // 3. Recovery sweep (even when invoked with higher watermarkSec=1700000500):
      //    MUST start from floor (1700000100 - 180), recover CFAIL002, clear floor, and advance to 1700000500.000001!
      failSecondChannel = false;
      seenHistoryOldestByChannel.length = 0;
      await plugin.catchUpSinceWatermark(sink, 1700000500);

      const ch2Call = seenHistoryOldestByChannel.find((x) => x.ch === 'CFAIL002');
      expect(ch2Call).toBeDefined();
      expect(Number(ch2Call!.oldest)).toBeLessThanOrEqual(1700000100 - 180 + 1);
      expect(
        spooled.some((e) => e.type === 'message_upsert' && e.body === 'Recovered from ch2'),
      ).toBe(true);
      expect(persistedWatermark).toBe('1700000500.000001');

      await plugin.stopInbound!();
    } finally {
      for (const s of sockets) s.destroy();
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });
});
