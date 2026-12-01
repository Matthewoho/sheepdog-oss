import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Duplex } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { ChannelDeliveryError, type ChannelInboundEvent } from '@sheepdog/channel';
import { ChannelInboundSpool } from '@sheepdog/channel/runtime';
import {
  SLACK_CARD_COLOR_ASK,
  SLACK_CARD_COLOR_REPORT,
  SLACK_MAX_BLOCKS,
  buildSlackBlocks,
  buildSlackCardUpdateBlocks,
  clampSlackBlocksToLimit,
  createSlackChannelPlugin,
  downloadSlackMediaSafe,
  isSafeSlackMediaUrl,
  markdownToSlackMrkdwn,
  normalizeSlackEvent,
  renderJsonRenderSpecToSlack,
  sortSlackActionButtons,
} from '../src/index.js';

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

const cleanupDirs: string[] = [];
function makeTmp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  chmodSync(d, 0o700);
  cleanupDirs.push(d);
  return d;
}

afterEach(() => {
  while (cleanupDirs.length > 0) {
    const d = cleanupDirs.pop();
    if (d !== undefined) rmSync(d, { recursive: true, force: true });
  }
});

describe('Spec 007 Wave 2a/2b T1 Falsification & Slack Dual-Token Parity', () => {
  it('T1 #1: recovers 250-message paginated gap + old thread new reply + edited.ts with zero loss and zero dup', async () => {
    const dataDir = makeTmp('sd2-w2-gap-');
    const spool = new ChannelInboundSpool({ dataDir });

    // Build 250 history messages across 2 pages (200 + 50), plus an old thread root (ts=1700000100.000001) with a new reply!
    const allHistory: Array<Record<string, unknown>> = [];
    for (let i = 1; i <= 250; i += 1) {
      const ts = `1700001${String(i).padStart(3, '0')}.000001`;
      allHistory.push({
        ts,
        user: 'U_COL_1',
        text: `Gap message #${String(i)}`,
        ...(i === 5
          ? { edited: { user: 'U_COL_1', ts: '1700001999.000001' } }
          : {}),
      });
    }
    // Include an old thread parent that received a new reply after watermark!
    allHistory.push({
      ts: '1700000100.000001',
      user: 'U_COL_1',
      text: 'Old thread root',
      reply_count: 1,
      latest_reply: '1700001950.000001',
    });

    const threadReplies = [
      { ts: '1700000100.000001', thread_ts: '1700000100.000001', user: 'U_COL_1', text: 'Old thread root' },
      { ts: '1700001950.000001', thread_ts: '1700000100.000001', user: 'U_COL_2', text: 'New reply on old thread!' },
    ];

    let historyMetadataFlagSeen = false;
    let repliesMetadataFlagSeen = false;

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
          reply({ ok: true, user_id: 'U_BOT', bot_id: 'B_BOT', app_id: 'A_SELF', team_id: 'T_TEST' });
          return;
        }
        if (path === '/api/users.conversations') {
          reply({
            ok: true,
            channels: [{ id: 'CGAP001', is_private: false }],
            response_metadata: { next_cursor: '' },
          });
          return;
        }
        if (path === '/api/conversations.history') {
          if (form.get('include_all_metadata') === 'true') historyMetadataFlagSeen = true;
          const cursor = form.get('cursor') ?? '';
          if (cursor === '') {
            reply({
              ok: true,
              messages: allHistory.slice(0, 200),
              response_metadata: { next_cursor: 'page2' },
            });
          } else {
            reply({
              ok: true,
              messages: allHistory.slice(200),
              response_metadata: { next_cursor: '' },
            });
          }
          return;
        }
        if (path === '/api/conversations.replies') {
          if (form.get('include_all_metadata') === 'true') repliesMetadataFlagSeen = true;
          reply({
            ok: true,
            messages: threadReplies,
            response_metadata: { next_cursor: '' },
          });
          return;
        }
        reply({ ok: false, error: 'unknown' });
      })();
    });

    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    const port = (srv.address() as AddressInfo).port;

    try {
      const plugin = createSlackChannelPlugin({
        botToken: 'xoxb-gap-test',
        apiBaseUrl: `http://127.0.0.1:${String(port)}/api`,
      });
      await plugin.probe();

      const spooledEvents: ChannelInboundEvent[] = [];
      const sink = {
        onEvent(ev: ChannelInboundEvent) {
          const r = spool.appendInbound(ev);
          if (r.inserted) spooledEvents.push(ev);
          return Promise.resolve();
        },
        onCompetingConsumer: () => undefined,
      };

      const res = await plugin.catchUpSinceWatermark(sink, 1_700_001_000);
      expect(res.channelsScanned).toBe(1);
      expect(historyMetadataFlagSeen).toBe(true);
      expect(repliesMetadataFlagSeen).toBe(true);

      // 250 gap messages + 1 old root + 1 new reply on old thread + 1 edited.ts message_revise = 253 unique spooled!
      const upserts = spooledEvents.filter((e) => e.type === 'message_upsert');
      const revises = spooledEvents.filter((e) => e.type === 'message_revise');
      expect(upserts).toHaveLength(252);
      expect(revises).toHaveLength(1);
      expect(upserts.some((e) => e.type === 'message_upsert' && e.body === 'New reply on old thread!')).toBe(true);
      expect(upserts.some((e) => e.type === 'message_upsert' && e.body === 'Gap message #250')).toBe(true);

      // Re-running catch-up over the same overlapping window MUST yield ZERO duplicate spool entries!
      const beforeCount = spool.countPending();
      await plugin.catchUpSinceWatermark(sink, 1_700_001_000);
      expect(spool.countPending()).toBe(beforeCount);
    } finally {
      spool.close();
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });

  it('T1 #2: anti-SSRF media downloader rejects slack.com.evil.com, 302 login redirect (zero Auth leak), 200 HTML login page, is_external, and oversized stream; accepts valid PNG', async () => {
    // 1. Static host boundary validation
    expect(isSafeSlackMediaUrl('https://files.slack.com/files-pri/T1-F1/img.png').ok).toBe(true);
    expect(isSafeSlackMediaUrl('https://slack.com/files/a.png').ok).toBe(true);
    expect(isSafeSlackMediaUrl('https://slack.com.evil.com/files/a.png').ok).toBe(false);
    expect(isSafeSlackMediaUrl('https://user:pass@files.slack.com/a.png').ok).toBe(false);
    expect(isSafeSlackMediaUrl('https://files.slack.com./a.png').ok).toBe(false);
    expect(isSafeSlackMediaUrl('http://files.slack.com/a.png').ok).toBe(false);

    const mediaDir = makeTmp('sd2-w2-media-');
    let attackerReceivedAuth: string | undefined;

    // Attacker server outside allowlist
    const attackerSrv = createServer((req, res) => {
      attackerReceivedAuth = req.headers.authorization;
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<html><body>Slack Login</body></html>');
    });
    await new Promise<void>((r) => attackerSrv.listen(0, '127.0.0.1', () => r()));
    const attackerPort = (attackerSrv.address() as AddressInfo).port;

    // Genuine PNG header bytes (89 50 4E 47 0D 0A 1A 0A + dummy payload)
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);

    const slackMediaSrv = createServer((req, res) => {
      if (req.url === '/redirect-login') {
        res.writeHead(302, { Location: `http://localhost:${String(attackerPort)}/sso-login` });
        res.end();
        return;
      }
      if (req.url === '/html-200') {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
        res.end('<!DOCTYPE html><html><body>Sign in to Slack</body></html>');
        return;
      }
      if (req.url === '/oversized') {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
        res.end(Buffer.alloc(2048, 0x41));
        return;
      }
      if (req.url === '/good.png') {
        res.writeHead(200, { 'Content-Type': 'image/png' });
        res.end(pngBytes);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((r) => slackMediaSrv.listen(0, '127.0.0.1', () => r()));
    const slackPort = (slackMediaSrv.address() as AddressInfo).port;

    try {
      // A. Cross-domain 302 redirect (127.0.0.1 allowed, localhost NOT allowed) -> blocked & ZERO Authorization sent to attacker!
      const rRedir = await downloadSlackMediaSafe({
        file: {
          id: 'F_REDIR',
          name: 'shot.png',
          mimetype: 'image/png',
          urlPrivateDownload: `http://127.0.0.1:${String(slackPort)}/redirect-login`,
          isExternal: false,
        },
        token: 'xoxb-secret-token',
        mediaDir,
        signalId: 'slack:C1:1.1',
        allowedHosts: ['127.0.0.1'],
      });
      expect(rRedir.ok).toBe(false);
      if (!rRedir.ok) expect(rRedir.reason).toContain('cross_domain_redirect_blocked');
      expect(attackerReceivedAuth).toBeUndefined();

      // B. HTTP 200 HTML login page disguised as octet-stream -> rejected by magic-byte HTML check!
      const rHtml = await downloadSlackMediaSafe({
        file: {
          id: 'F_HTML',
          name: 'shot.png',
          mimetype: 'image/png',
          urlPrivateDownload: `http://127.0.0.1:${String(slackPort)}/html-200`,
          isExternal: false,
        },
        token: 'xoxb-secret-token',
        mediaDir,
        signalId: 'slack:C1:1.2',
        allowedHosts: ['127.0.0.1'],
      });
      expect(rHtml.ok).toBe(false);
      if (!rHtml.ok) expect(rHtml.reason).toContain('html_login_page_rejected');

      // C. External file -> rejected without network call!
      const rExt = await downloadSlackMediaSafe({
        file: {
          id: 'F_EXT',
          name: 'doc.pdf',
          urlPrivateDownload: `http://127.0.0.1:${String(slackPort)}/good.png`,
          isExternal: true,
        },
        token: 'xoxb-secret-token',
        mediaDir,
        signalId: 'slack:C1:1.3',
        allowedHosts: ['127.0.0.1'],
      });
      expect(rExt.ok).toBe(false);

      // D. Streaming size cap enforced!
      const rBig = await downloadSlackMediaSafe({
        file: {
          id: 'F_BIG',
          name: 'big.bin',
          urlPrivateDownload: `http://127.0.0.1:${String(slackPort)}/oversized`,
          isExternal: false,
        },
        token: 'xoxb-secret-token',
        mediaDir,
        signalId: 'slack:C1:1.4',
        maxBytes: 1024,
        allowedHosts: ['127.0.0.1'],
      });
      expect(rBig.ok).toBe(false);
      if (!rBig.ok) expect(rBig.reason).toContain('stream_exceeds_limit');

      // E. Genuine PNG succeeds and persists safely inside mediaDir with matching SHA-256!
      const rGood = await downloadSlackMediaSafe({
        file: {
          id: 'F_GOOD',
          name: 'screenshot.png',
          mimetype: 'image/png',
          urlPrivateDownload: `http://127.0.0.1:${String(slackPort)}/good.png`,
          isExternal: false,
        },
        token: 'xoxb-secret-token',
        mediaDir,
        signalId: 'slack:C1:1.5',
        allowedHosts: ['127.0.0.1'],
      });
      expect(rGood.ok).toBe(true);
      if (rGood.ok) {
        expect(rGood.attachment.mimeType).toBe('image/png');
        expect(rGood.attachment.localPath?.startsWith(mediaDir)).toBe(true);
        expect(existsSync(rGood.attachment.localPath ?? '')).toBe(true);
        expect(readFileSync(rGood.attachment.localPath ?? '')).toEqual(pngBytes);
      }
    } finally {
      await new Promise<void>((r) => attackerSrv.close(() => r()));
      await new Promise<void>((r) => slackMediaSrv.close(() => r()));
    }
  });

  it('T1 #3 & U-093/U-078/U-079/I-007-10: orange/blue cards, deterministic button order, 50-block cap, preserved update summary, reaction_added never executes actions', () => {
    // 1. Deterministic button order: approve leftmost -> options in order -> deny -> stop rightmost
    const sorted = sortSlackActionButtons([
      { tokenId: 't-stop', actionKind: 'stop', label: 'Stop' },
      { tokenId: 't-opt-b', actionKind: 'option', label: 'Option B', optionId: 'B' },
      { tokenId: 't-deny', actionKind: 'deny', label: 'Deny' },
      { tokenId: 't-opt-a', actionKind: 'option', label: 'Option A', optionId: 'A' },
      { tokenId: 't-approve', actionKind: 'approve', label: 'Approve' },
    ]);
    expect(sorted.map((b) => b.tokenId)).toEqual(['t-approve', 't-opt-b', 't-opt-a', 't-deny', 't-stop']);

    // 2. U-093: ask/approval_card gets orange `#f59e0b`; report gets blue `#3b82f6`
    const askCard = buildSlackBlocks({
      outboxId: 'ob-ask-1',
      kind: 'ask',
      channelId: 'slack:DOWNER1',
      externalChannelId: 'DOWNER1',
      idempotencyKey: 'ob-ask-1',
      summary: 'Restart staging gateway?',
      body: 'Option A: restart now\nOption B: wait',
      actionButtons: [
        { tokenId: 't-deny', actionKind: 'deny', label: 'Deny' },
        { tokenId: 't-ok', actionKind: 'approve', label: 'Approve' },
      ],
    });
    expect(askCard.color).toBe(SLACK_CARD_COLOR_ASK);
    expect(askCard.attachments?.[0]?.color).toBe('#f59e0b');

    const reportCard = buildSlackBlocks({
      outboxId: 'ob-rep-1',
      kind: 'report',
      channelId: 'slack:DOWNER1',
      externalChannelId: 'DOWNER1',
      idempotencyKey: 'ob-rep-1',
      body: 'Staging deployment healthy.',
    });
    expect(reportCard.color).toBe(SLACK_CARD_COLOR_REPORT);
    expect(reportCard.attachments?.[0]?.color).toBe('#3b82f6');

    // 3. 50-block cap enforced
    const manyBlocks = Array.from({ length: 75 }, (_, i) => ({
      type: 'section',
      text: { type: 'mrkdwn', text: `Row ${String(i)}` },
    }));
    const clamped = clampSlackBlocksToLimit(manyBlocks);
    expect(clamped).toHaveLength(SLACK_MAX_BLOCKS);

    // 4. U-079: chat.update preserves 1-line summary + target + Beijing time and strips buttons!
    const updated = buildSlackCardUpdateBlocks({
      statusLabel: 'Selected B',
      summary: 'Restart staging gateway?',
      targetChannelId: 'slack:CGROUP1',
      body: 'Option B chosen by owner',
      resolvedAt: Date.parse('2026-11-28T15:30:00+08:00'),
      resolved: true,
    });
    expect(updated.text).toContain('Restart staging gateway?');
    expect(updated.text).toContain('slack:CGROUP1');
    expect(updated.text).toContain('2026-11-28 15:30:00 CST');
    expect(updated.blocks.some((b) => b.type === 'actions')).toBe(false);

    // 5. I-007-10: reaction_added normalizes strictly to `reaction_added`, NEVER `action_callback`!
    const reactEv = normalizeSlackEvent(
      {
        type: 'reaction_added',
        user: 'U_OWNER',
        reaction: 'white_check_mark',
        item: { type: 'message', channel: 'DOWNER1', ts: '1700000100.000001' },
        event_ts: '1700000101.000001',
      },
      { selfUserId: 'U_BOT', ownerBotDmChannelId: 'slack:DOWNER1' },
    );
    expect(reactEv?.type).toBe('reaction_added');

    // 6. U-016 / U-023 / U-028: bot_message + attachments + <!channel> extracted; self outbox echo marked isSelfBot=true!
    const botAlert = normalizeSlackEvent(
      {
        type: 'message',
        subtype: 'bot_message',
        channel: 'CALERT1',
        bot_id: 'B_PROM',
        text: 'Alert <!channel>',
        attachments: [{ title: 'High Latency', text: 'p99 > 5s on gateway' }],
        ts: '1700000200.000001',
      },
      { selfBotId: 'B_SELF', selfAppId: 'A_SELF' },
    );
    expect(botAlert?.type).toBe('message_upsert');
    if (botAlert?.type === 'message_upsert') {
      expect(botAlert.senderKind).toBe('bot');
      expect(botAlert.isSelfBot).toBe(false);
      expect(botAlert.body).toContain('High Latency');
      expect(botAlert.body).toContain('p99 > 5s on gateway');
      expect(botAlert.mentions).toContain('<!channel>');
    }

    const userEcho = normalizeSlackEvent(
      {
        type: 'message',
        channel: 'CGROUP1',
        user: 'U_OWNER',
        app_id: 'A_SELF',
        text: 'Replied via xoxp-',
        ts: '1700000201.000001',
        metadata: {
          event_type: 'sheepdog_outbox',
          event_payload: { outbox_id: 'ob-sent-1', channel_id: 'CGROUP1' },
        },
      },
      { selfBotId: 'B_SELF', selfUserId: 'U_BOT', selfAppId: 'A_SELF', knownOutboundIds: new Set(['ob-sent-1']) },
    );
    expect(userEcho?.type).toBe('message_upsert');
    if (userEcho?.type === 'message_upsert') {
      expect(userEcho.isSelfBot).toBe(true);
    }
  });

  it('T1 #4, U-051 & 3s debounce: offline member_joined revokes Hub ownerOnly & blocks Hub sends; xoxp-/xoxb- auto routing; transient num_connections=2 survives debounce while persistent halts', async () => {
    let hubMembers = ['U_OWNER', 'U_BOT'];
    const authHeadersByCall: Array<{ readonly path: string; readonly auth: string }> = [];
    let helloSeq = [2, 1]; // first transient lid-wake (2 -> 1 survives!), then [2, 2] halts!
    let wsOpens = 0;
    const sockets: Duplex[] = [];

    const srv = createServer((req, res) => {
      void (async () => {
        const path = (req.url ?? '').split('?')[0] ?? '';
        const auth = req.headers.authorization ?? '';
        authHeadersByCall.push({ path, auth });
        const raw = await readRawBody(req);
        const form = new URLSearchParams(raw);
        const reply = (obj: Record<string, unknown>) => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(obj));
        };

        if (path === '/api/auth.test') {
          if (auth.includes('xoxp-')) {
            reply({ ok: true, user_id: 'U_OWNER', team_id: 'T_TEST' });
          } else {
            reply({ ok: true, user_id: 'U_BOT', bot_id: 'B_BOT', app_id: 'A_SELF', team_id: 'T_TEST' });
          }
          return;
        }
        if (path === '/api/conversations.open') {
          reply({ ok: true, channel: { id: 'DOWNERBOT1' } });
          return;
        }
        if (path === '/api/conversations.info') {
          const ch = form.get('channel') ?? '';
          if (ch === 'GHUB001') {
            reply({ ok: true, channel: { id: ch, is_private: true, is_ext_shared: false } });
            return;
          }
          if (ch === 'CNOBOT01') {
            if (auth.includes('xoxb-')) {
              reply({ ok: false, error: 'not_in_channel' });
            } else {
              reply({ ok: true, channel: { id: ch, is_private: false, num_members: 5 } });
            }
            return;
          }
          reply({ ok: true, channel: { id: ch, is_private: false, num_members: 3 } });
          return;
        }
        if (path === '/api/conversations.members') {
          reply({ ok: true, members: hubMembers, response_metadata: { next_cursor: '' } });
          return;
        }
        if (path === '/api/users.conversations') {
          reply({ ok: true, channels: [], response_metadata: { next_cursor: '' } });
          return;
        }
        if (path === '/api/chat.postMessage') {
          reply({ ok: true, channel: 'C1', ts: '1700000300.000001' });
          return;
        }
        if (path === '/api/apps.connections.open') {
          wsOpens += 1;
          const p = (srv.address() as AddressInfo).port;
          reply({ ok: true, url: `ws://127.0.0.1:${String(p)}/ws` });
          return;
        }
        reply({ ok: false, error: 'unknown' });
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
      const numConn = helloSeq.shift() ?? 1;
      socket.write(
        encodeWsFrame(0x1, Buffer.from(JSON.stringify({ type: 'hello', num_connections: numConn }), 'utf8')),
      );
    });

    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    const port = (srv.address() as AddressInfo).port;

    try {
      const revokedEvents: string[] = [];
      const plugin = createSlackChannelPlugin({
        botToken: 'xoxb-bot-token',
        userToken: 'xoxp-user-token',
        appToken: 'xapp-app-token',
        ownerUserId: 'U_OWNER',
        hubChannelId: 'slack:GHUB001',
        apiBaseUrl: `http://127.0.0.1:${String(port)}/api`,
        competingConsumerDebounceMs: 60,
        reconnectBaseDelayMs: 20,
        onHubOwnerOnlyRevoked: (ch, reason) => revokedEvents.push(`${ch}:${reason}`),
      });

      await plugin.probe();
      const dmFact = await plugin.resolveOwnerBotDm!();
      expect(dmFact?.channelId).toBe('slack:DOWNERBOT1');
      expect(dmFact?.ownerOnly).toBe(true);
      expect(dmFact?.isOwnerBotDm).toBe(true);

      // 1. Hub initially ownerOnly -> send succeeds
      const hubOk = await plugin.fetchAudience!('slack:GHUB001');
      expect(hubOk?.ownerOnly).toBe(true);
      expect(plugin.isHubMirroringHalted()).toBe(false);

      // 2. Offline third member joins Hub -> reconnect catchUp detects & revokes BOTH ownerOnly & mirroring!
      hubMembers = ['U_OWNER', 'U_BOT', 'U_INTRUDER'];
      await plugin.catchUpSinceWatermark(
        { onEvent: () => Promise.resolve(), onCompetingConsumer: () => undefined },
        1_700_000_000,
      );
      expect(plugin.isHubMirroringHalted()).toBe(true);
      expect(revokedEvents).toHaveLength(1);
      await expect(
        plugin.send({
          outboxId: 'ob-hub-blocked',
          kind: 'report',
          channelId: 'slack:GHUB001',
          externalChannelId: 'GHUB001',
          idempotencyKey: 'ob-hub-blocked',
          body: 'Should not mirror to compromised hub!',
        }),
      ).rejects.toSatisfy(
        (e: unknown) => e instanceof ChannelDeliveryError && e.message.includes('hub_owner_only_revoked'),
      );

      // 3. U-051 auto routing: colleague DM -> xoxp-, bot-absent group -> xoxp-, owner card -> xoxb-
      const noBotAud = await plugin.fetchAudience!('slack:CNOBOT01');
      expect(noBotAud?.checkedWithTokenKind).toBe('user');

      authHeadersByCall.length = 0;
      await plugin.send({
        outboxId: 'ob-dm-reply',
        kind: 'reply',
        identityMode: 'auto',
        channelId: 'slack:DCOLLEAGUE1',
        externalChannelId: 'DCOLLEAGUE1',
        idempotencyKey: 'ob-dm-reply',
        body: 'Reply in colleague DM',
      });
      expect(authHeadersByCall.find((c) => c.path === '/api/chat.postMessage')?.auth).toBe(
        'Bearer xoxp-user-token',
      );

      authHeadersByCall.length = 0;
      await plugin.send({
        outboxId: 'ob-nobot-reply',
        kind: 'reply',
        identityMode: 'auto',
        channelId: 'slack:CNOBOT01',
        externalChannelId: 'CNOBOT01',
        idempotencyKey: 'ob-nobot-reply',
        body: 'Reply where bot is absent',
      });
      expect(authHeadersByCall.find((c) => c.path === '/api/chat.postMessage')?.auth).toBe(
        'Bearer xoxp-user-token',
      );

      authHeadersByCall.length = 0;
      await plugin.send({
        outboxId: 'ob-owner-card',
        kind: 'approval_card',
        identityMode: 'auto',
        channelId: 'slack:DOWNERBOT1',
        externalChannelId: 'DOWNERBOT1',
        idempotencyKey: 'ob-owner-card',
        body: 'Owner approval card',
      });
      expect(authHeadersByCall.find((c) => c.path === '/api/chat.postMessage')?.auth).toBe(
        'Bearer xoxb-bot-token',
      );

      // 4. Debounce test: transient [2, 1] stays alive (0 competing halts), persistent [2, 2] halts!
      let competingHalts = 0;
      const ac1 = new AbortController();
      await plugin.startInbound!(
        {
          onEvent: () => Promise.resolve(),
          onCompetingConsumer: () => {
            competingHalts += 1;
          },
        },
        ac1.signal,
      );
      await new Promise((r) => setTimeout(r, 220));
      expect(wsOpens).toBe(2);
      expect(competingHalts).toBe(0);
      await plugin.stopInbound!();

      helloSeq = [2, 2];
      const opensBefore = wsOpens;
      const ac2 = new AbortController();
      await plugin.startInbound!(
        {
          onEvent: () => Promise.resolve(),
          onCompetingConsumer: () => {
            competingHalts += 1;
          },
        },
        ac2.signal,
      );
      await new Promise((r) => setTimeout(r, 250));
      expect(wsOpens).toBe(opensBefore + 2);
      expect(competingHalts).toBe(1);
      await plugin.stopInbound!();

      // 5. Claude P1-1 / I-007-4: When Slack conversations.info fails on the Hub channel, fetchAudience MUST fail closed
      //    (return ownerOnly=false + halt Hub mirroring) rather than returning null and leaving stale cache alive!
      const failSrv = createServer((_req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'ratelimited' }));
      });
      await new Promise<void>((r) => failSrv.listen(0, '127.0.0.1', r));
      try {
        const failPort = (failSrv.address() as AddressInfo).port;
        const failRevocations: string[] = [];
        const failPlugin = createSlackChannelPlugin({
          botToken: 'xoxb-bot-token',
          appToken: 'xapp-app-token',
          ownerUserId: 'U_OWNER',
          hubChannelId: 'slack:GHUBFAIL',
          apiBaseUrl: `http://127.0.0.1:${String(failPort)}/api`,
          onHubOwnerOnlyRevoked: (ch) => failRevocations.push(ch),
        });
        const failFact = await failPlugin.fetchAudience!('slack:GHUBFAIL');
        expect(failFact).not.toBeNull();
        expect(failFact?.ownerOnly).toBe(false);
        expect(failPlugin.isHubMirroringHalted()).toBe(true);
        expect(failRevocations).toContain('slack:GHUBFAIL');
      } finally {
        await new Promise<void>((r) => failSrv.close(() => r()));
      }
    } finally {
      for (const s of sockets) s.destroy();
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });

  it('json-render native Slack card: renders data_visualization + data_table via toCard/cardToSlackBlocks, enforces <=1 table & <=2 charts, blocks Button forgery & non-https URLs, and forces xoxb- top-level blocks', async () => {
    const validSpec = {
      root: 'card',
      elements: {
        card: {
          type: 'Card',
          props: { title: 'Daily Ops Flywheel', subtitle: '2026-11-29 · Asia/Shanghai' },
          children: ['kpis', 'chart1', 'chart2', 'tbl'],
        },
        kpis: { type: 'Fields', props: {}, children: ['f1', 'f2'] },
        f1: { type: 'Field', props: { label: 'Availability', value: '99.99% (Target >=99.9%) PASS' }, children: [] },
        f2: { type: 'Field', props: { label: '5xx Rate', value: '0.01% (Target <0.5%) PASS' }, children: [] },
        chart1: {
          type: 'Chart',
          props: {
            title: '14d Availability (%)',
            chart: {
              type: 'line',
              categories: ['11-27', '11-28', '11-29'],
              series: [{ name: 'Avail %', values: [99.97, 99.98, 99.99] }],
            },
          },
          children: [],
        },
        chart2: {
          type: 'Chart',
          props: {
            title: '14d Peak Resource (%)',
            chart: {
              type: 'line',
              categories: ['11-27', '11-28', '11-29'],
              series: [{ name: 'Peak %', values: [42, 45, 41] }],
            },
          },
          children: [],
        },
        tbl: {
          type: 'Table',
          props: {
            headers: ['Metric', 'Actual', 'Target', 'Status'],
            rows: [
              ['Availability', '99.99%', '>=99.9%', 'PASS'],
              ['5xx Rate', '0.01%', '<0.5%', 'PASS'],
            ],
          },
          children: [],
        },
      },
    };

    const rendered = renderJsonRenderSpecToSlack(validSpec);
    expect(rendered.tableCount).toBe(1);
    expect(rendered.chartCount).toBe(2);
    expect(rendered.imageCount).toBe(0);
    expect(rendered.blocks.some((b) => b.type === 'data_visualization')).toBe(true);
    expect(rendered.blocks.some((b) => b.type === 'data_table')).toBe(true);
    expect(rendered.fallbackText).toContain('Daily Ops Flywheel');

    // buildSlackBlocks emits top-level `blocks` (NO legacy attachments wrapper!) so Slack renders data_visualization/data_table
    const built = buildSlackBlocks({
      outboxId: 'ob-jr-1',
      kind: 'report',
      channelId: 'slack:C01234ABCD',
      externalChannelId: 'C01234ABCD',
      idempotencyKey: 'ob-jr-1',
      body: 'Fallback report text',
      cardSpec: validSpec,
    });
    expect(built.attachments).toBeUndefined();
    expect(built.blocks.some((b) => b.type === 'data_visualization')).toBe(true);
    expect(built.blocks.some((b) => b.type === 'data_table')).toBe(true);

    // Rejects >1 table
    expect(() =>
      renderJsonRenderSpecToSlack({
        root: 'c',
        elements: {
          c: { type: 'Card', props: { title: 'Too many tables' }, children: ['t1', 't2'] },
          t1: { type: 'Table', props: { headers: ['A'], rows: [['1']] }, children: [] },
          t2: { type: 'Table', props: { headers: ['B'], rows: [['2']] }, children: [] },
        },
      }),
    ).toThrow(/table limit/i);

    // Rejects >2 charts/images
    expect(() =>
      renderJsonRenderSpecToSlack({
        root: 'c',
        elements: {
          c: { type: 'Card', props: { title: 'Too many visuals' }, children: ['g1', 'g2', 'img1'] },
          g1: { type: 'Chart', props: { title: 'C1', chart: { type: 'bar', categories: ['A'], series: [{ name: 'S', values: [1] }] } }, children: [] },
          g2: { type: 'Chart', props: { title: 'C2', chart: { type: 'bar', categories: ['A'], series: [{ name: 'S', values: [2] }] } }, children: [] },
          img1: { type: 'Image', props: { url: 'https://example.com/a.png', alt: 'img' }, children: [] },
        },
      }),
    ).toThrow(/visual limit/i);

    // Rejects forged interactive Button inside agent cardSpec
    expect(() =>
      renderJsonRenderSpecToSlack({
        root: 'c',
        elements: {
          c: { type: 'Card', props: { title: 'Forged btn' }, children: ['a'] },
          a: { type: 'Actions', props: {}, children: ['b'] },
          b: { type: 'Button', props: { id: 'sd2_act:forged', label: 'Approve' }, children: [] },
        },
      }),
    ).toThrow(/Button is forbidden/i);

    // Rejects non-https URLs
    expect(() =>
      renderJsonRenderSpecToSlack({
        root: 'c',
        elements: {
          c: { type: 'Card', props: { title: 'Bad URL' }, children: ['img'] },
          img: { type: 'Image', props: { url: 'javascript:alert(1)', alt: 'xss' }, children: [] },
        },
      }),
    ).toThrow(/https:\/\//i);

    expect(() =>
      renderJsonRenderSpecToSlack({
        root: 'c',
        elements: {
          c: { type: 'Card', props: { title: 'Bad Card Image', imageUrl: 'http://insecure.example/a.png' }, children: [] },
        },
      }),
    ).toThrow(/https:\/\//i);

    // Block overflow (>50 blocks) MUST throw loudly instead of silently slicing off trailing blocks / data_table!
    const manyElements: Record<string, unknown> = {
      c: {
        type: 'Card',
        props: { title: 'Overflow Card' },
        children: Array.from({ length: 52 }, (_, i) => `t${String(i)}`),
      },
    };
    for (let i = 0; i < 52; i += 1) {
      manyElements[`t${String(i)}`] = {
        type: 'Text',
        props: { content: `Line ${String(i)}` },
        children: [],
      };
    }
    expect(() => renderJsonRenderSpecToSlack({ root: 'c', elements: manyElements })).toThrow(
      /exceed maxBlocks/i,
    );

    // Sending a reply with cardSpec ALWAYS forces botToken (xoxb-) and posts top-level blocks (no attachments)!
    let postedBodyRaw: unknown = null;
    let postedAuth = '';
    const srv = createServer((req, res) => {
      void (async () => {
        postedAuth = req.headers.authorization ?? '';
        req.setEncoding('utf8');
        let rawBody = '';
        for await (const c of req) {
          if (typeof c === 'string') rawBody += c;
        }
        postedBodyRaw = JSON.parse(rawBody);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, channel: 'C01234ABCD', ts: '1700009999.000001' }));
      })();
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    try {
      const addr = srv.address();
      const port = addr !== null && typeof addr === 'object' ? addr.port : 0;
      const plugin = createSlackChannelPlugin({
        botToken: 'xoxb-bot-token',
        userToken: 'xoxp-user-token',
        appToken: 'xapp-app-token',
        apiBaseUrl: `http://127.0.0.1:${String(port)}/api`,
      });
      await plugin.send({
        outboxId: 'ob-jr-send',
        kind: 'reply',
        identityMode: 'auto',
        channelId: 'slack:D0PEER123',
        externalChannelId: 'D0PEER123',
        idempotencyKey: 'ob-jr-send',
        body: 'Summary',
        cardSpec: validSpec,
      });
      expect(postedAuth).toBe('Bearer xoxb-bot-token');
      const postedObj =
        postedBodyRaw !== null && typeof postedBodyRaw === 'object' ? postedBodyRaw : {};
      expect(Array.isArray(Reflect.get(postedObj, 'blocks'))).toBe(true);
      expect(Reflect.get(postedObj, 'attachments')).toBeUndefined();

      // Attachment-backed approval cards MUST send empty top-level `text: ""` (preventing Slack duplicate rendering)
      // while preserving structured header + context (<#C...> pill) + divider + clean prose (no code box) + 3-tier buttons.
      const cleanCard = buildSlackBlocks({
        outboxId: 'ob-clean-appr',
        kind: 'approval_card',
        askKind: 'say_submit',
        partyId: 'triage',
        targetChannelId: 'slack:C01234ABCD',
        audienceLabel: 'Unverified audience',
        channelId: 'slack:DOWNER1',
        externalChannelId: 'DOWNER1',
        idempotencyKey: 'ob-clean-appr',
        title: 'Approval · Outbound (report)',
        summary: 'Daily status card for #ops',
        body: 'Ready to publish summary.',
        actionButtons: [
          { tokenId: 't-approve', actionKind: 'approve', label: 'Approve once' },
          { tokenId: 't-deny', actionKind: 'deny', label: 'Deny' },
          { tokenId: 't-stop', actionKind: 'stop', label: 'Stop item' },
        ],
      });
      expect(cleanCard.blocks.map((b) => b.type)).toEqual(['header', 'context', 'divider', 'section', 'actions']);
      const ctxStr = JSON.stringify(cleanCard.blocks[1]);
      expect(ctxStr).toContain('<#C01234ABCD>');
      const secStr = JSON.stringify(cleanCard.blocks[3]);
      expect(secStr).not.toContain('```');
      const actStr = JSON.stringify(cleanCard.blocks[4]);
      expect(actStr).toContain('"style":"primary"');
      expect(actStr).toContain('"style":"danger"');

      // tool_call approvals keep monospace code fencing for exact command readability
      const toolCard = buildSlackBlocks({
        outboxId: 'ob-tool-appr',
        kind: 'approval_card',
        askKind: 'tool_call',
        channelId: 'slack:DOWNER1',
        externalChannelId: 'DOWNER1',
        idempotencyKey: 'ob-tool-appr',
        title: 'Approval · Tool (shell)',
        body: 'gcloud run deploy svc',
      });
      expect(JSON.stringify(toolCard.blocks)).toContain('```');

      postedBodyRaw = null;
      await plugin.send({
        outboxId: 'ob-clean-appr',
        kind: 'approval_card',
        askKind: 'say_submit',
        channelId: 'slack:DOWNER1',
        externalChannelId: 'DOWNER1',
        idempotencyKey: 'ob-clean-appr',
        title: 'Approval · Outbound (report)',
        body: 'Clean body without duplication',
      });
      const apprObj =
        postedBodyRaw !== null && typeof postedBodyRaw === 'object' ? postedBodyRaw : {};
      expect(Reflect.get(apprObj, 'text')).toBe('');
      expect(Array.isArray(Reflect.get(apprObj, 'attachments'))).toBe(true);
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });

  it('treats channel_not_found / not_in_channel on bot ack reactions as graceful no-op instead of failed_permanent', async () => {
    const srv = createServer((req, res) => {
      req.resume();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'channel_not_found' }));
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    try {
      const addr = srv.address();
      const port = addr !== null && typeof addr === 'object' ? addr.port : 0;
      const plugin = createSlackChannelPlugin({
        botToken: 'xoxb-bot-token',
        apiBaseUrl: `http://127.0.0.1:${String(port)}/api`,
      });
      await expect(
        plugin.addReaction!({ externalChannelId: 'D0PERSONAL1', externalMessageId: '1700000000.000001' }, 'eyes'),
      ).resolves.toBeUndefined();
      await expect(
        plugin.removeReaction!({ externalChannelId: 'D0PERSONAL1', externalMessageId: '1700000000.000001' }, 'eyes'),
      ).resolves.toBeUndefined();
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });

  it('converts Markdown to Slack mrkdwn cleanly and avoids legacy attachments auto-collapse on multi-line approval cards', () => {
    const longMultiLineCard = buildSlackBlocks(
      {
        outboxId: 'ob_long_appr_1',
        kind: 'approval_card',
        channelId: 'slack:DOWNER1',
        externalChannelId: 'DOWNER1',
        idempotencyKey: 'ob_long_appr_1',
        title: '待确认代回',
        partyId: 'triage',
        targetChannelId: 'slack:D0COL0001',
        audienceLabel: '私聊 · 2 人',
        summary: '第一行摘要\n第二行摘要',
        body:
          '1. **采集边车已实查无过滤**：已核对 `svc-grpc`、`svc-http` 挂载配置。\n' +
          '2. **生产开关暂未修改**：待今晚 23:00 窗口上线稳态后再开。\n' +
          '3. **回滚方式**：改回 `false` 秒级生效。\n' +
          '4. **补充信息**：全部只读核对完成，零副作用。\n' +
          '5. **确认动作**：请直接点击下方按钮放行。',
        actionButtons: [
          { tokenId: 'act_ok', actionKind: 'approve', label: 'Approve once' },
          { tokenId: 'act_no', actionKind: 'deny', label: 'Deny' },
        ],
      },
      { targetChannelLabel: '私聊 · Alice' },
    );

    // Multi-line >4-line card MUST emit clean top-level blocks (no auto-collapsing legacy attachments!)
    expect(longMultiLineCard.attachments).toBeUndefined();
    const serialized = JSON.stringify(longMultiLineCard.blocks);
    expect(serialized).toContain('私聊 · Alice');
    expect(serialized).not.toContain('D0COL0001');
    // Standard Markdown **bold** converted to Slack *bold*, multi-line summary wrapped per line
    expect(serialized).toContain('*采集边车已实查无过滤*');
    expect(serialized).not.toContain('**采集边车已实查无过滤**');
    expect(serialized).toContain('*第一行摘要*\\n*第二行摘要*');
    // CJK-adjacent backticks padded cleanly so Slack parses code chips
    expect(serialized).toContain('`svc-grpc` 、 `svc-http`');
  });

  it('Goal 2: pads CJK bold boundaries in markdownToSlackMrkdwn, sets expand: true on primary section blocks, and renders en vs zh-CN labels', () => {
    expect(markdownToSlackMrkdwn('• **入口 QPS**：1m 峰 **12.1 QPS**（峰值）')).toBe(
      '• *入口 QPS* ：1m 峰 *12.1 QPS* （峰值）',
    );
    expect(markdownToSlackMrkdwn('**入口 QPS**: 12.1')).toBe('*入口 QPS* : 12.1');
    expect(markdownToSlackMrkdwn('**bold**: 12.1')).toBe('*bold*: 12.1');
    expect(markdownToSlackMrkdwn('**甲**、**乙**')).toBe('*甲* 、 *乙*');
    expect(markdownToSlackMrkdwn('这是**重点**内容')).toBe('这是 *重点* 内容');
    expect(markdownToSlackMrkdwn('`**不该变**` 与 **应该变**：1')).toBe(
      '`**不该变**` 与 *应该变* ：1',
    );
    expect(markdownToSlackMrkdwn('```\n**代码里**：不变\n```')).toBe('```\n**代码里**：不变\n```');

    const baseMsg = {
      outboxId: 'ob_i18n_slack_1',
      kind: 'approval_card' as const,
      channelId: 'slack:D0TESTDM01',
      externalChannelId: 'D0TESTDM01',
      idempotencyKey: 'ob_i18n_slack_1',
      title: 'Approval needed: Reply',
      partyId: 'worker-a',
      targetChannelId: 'slack:D0TESTCOL01',
      audienceLabel: 'DM · 2 members',
      summary: 'Summary line',
      body: 'Line 1\nLine 2\nLine 3\nLine 4\nLine 5',
      actionButtons: [
        { tokenId: 'act_1', actionKind: 'approve' as const, label: 'Approve once' },
        { tokenId: 'act_2', actionKind: 'deny' as const, label: 'Deny' },
      ],
    };

    const enPayload = buildSlackBlocks(baseMsg);
    expect(enPayload.attachments).toBeUndefined();
    const enSections = enPayload.blocks.filter((b) => Reflect.get(b, 'type') === 'section');
    expect(enSections.length).toBeGreaterThan(0);
    for (const sec of enSections) {
      expect(Reflect.get(sec, 'expand')).toBe(true);
    }
    const enJson = JSON.stringify(enPayload.blocks);
    expect(enJson).toContain('From *worker-a*');
    expect(enJson).toContain('To DM (`D0TESTCOL01`)');

    const zhPayload = buildSlackBlocks(
      { ...baseMsg, title: '待确认代回', audienceLabel: '私聊 · 2 人' },
      { locale: 'zh-CN' },
    );
    expect(zhPayload.attachments).toBeUndefined();
    const zhSections = zhPayload.blocks.filter((b) => Reflect.get(b, 'type') === 'section');
    expect(zhSections.length).toBeGreaterThan(0);
    for (const sec of zhSections) {
      expect(Reflect.get(sec, 'expand')).toBe(true);
    }
    const zhJson = JSON.stringify(zhPayload.blocks);
    expect(zhJson).toContain('来自 *worker-a*');
    expect(zhJson).toContain('发往 私聊 (`D0TESTCOL01`)');
    expect(zhJson).not.toContain('From *worker-a*');
  });
});
