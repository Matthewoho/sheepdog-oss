import { createHash, createHmac } from 'node:crypto';
import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Duplex } from 'node:stream';
import { ChannelDeliveryError, type ChannelInboundEvent } from '@sheepdog/channel';
import { ChannelInboundSpool } from '@sheepdog/channel/runtime';
import { afterEach, describe, expect, it } from 'vitest';
import {
  SLACK_CAPABILITIES,
  buildSlackBlocks,
  createSlackChannelPlugin,
  handleSlackEventsApiRequest,
  normalizeSlackEvent,
  verifySlackSignature,
} from '../src/index.js';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function encodeWsFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.byteLength;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.from([0x80 | opcode, len]);
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

function attachWsFrameDecoder(
  socket: Duplex,
  onFrame: (opcode: number, payload: Buffer) => void,
): void {
  let buf = Buffer.alloc(0);
  socket.on('data', (chunk: Buffer) => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.byteLength >= 2) {
      const b0 = buf[0] ?? 0;
      const b1 = buf[1] ?? 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (buf.byteLength < 4) return;
        len = buf.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (buf.byteLength < 10) return;
        len = Number(buf.readBigUInt64BE(2));
        offset = 10;
      }
      const maskLen = masked ? 4 : 0;
      if (buf.byteLength < offset + maskLen + len) return;
      const payload = Buffer.alloc(len);
      if (masked) {
        const mask = buf.subarray(offset, offset + 4);
        offset += 4;
        for (let i = 0; i < len; i += 1) {
          payload[i] = (buf[offset + i] ?? 0) ^ (mask[i % 4] ?? 0);
        }
      } else {
        buf.copy(payload, 0, offset, offset + len);
      }
      buf = buf.subarray(offset + len);
      if (opcode === 0x9) {
        socket.write(encodeWsFrame(0xa, payload));
      } else if (opcode === 0x8) {
        socket.write(encodeWsFrame(0x8, Buffer.alloc(0)));
        socket.end();
      } else {
        onFrame(opcode, payload);
      }
    }
  });
}

async function waitUntil(pred: () => boolean | Promise<boolean>, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await pred()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`waitUntil timed out after ${String(timeoutMs)}ms`);
}

interface MockSlackState {
  postMessageCalls: Array<Record<string, unknown>>;
  updateCalls: Array<Record<string, unknown>>;
  ackedEnvelopes: string[];
  wsConnectionsOpenCount: number;
  failBlocksOnce: boolean;
  failNextPostWith500: boolean;
  helloNumConnections: number;
  sockets: Duplex[];
  sendToLatestWs: (obj: Record<string, unknown>) => void;
}

async function startMockSlackServer(): Promise<{
  readonly baseUrl: string;
  readonly state: MockSlackState;
  readonly close: () => Promise<void>;
}> {
  const state: MockSlackState = {
    postMessageCalls: [],
    updateCalls: [],
    ackedEnvelopes: [],
    wsConnectionsOpenCount: 0,
    failBlocksOnce: false,
    failNextPostWith500: false,
    helloNumConnections: 1,
    sockets: [],
    sendToLatestWs(obj: Record<string, unknown>) {
      const sock = state.sockets[state.sockets.length - 1];
      if (sock === undefined || sock.destroyed) throw new Error('No active mock Slack WS client');
      sock.write(encodeWsFrame(0x1, Buffer.from(JSON.stringify(obj), 'utf8')));
    },
  };

  let port = 0;
  let tsCounter = 100;

  const readRawBody = (req: IncomingMessage): Promise<string> =>
    new Promise((resolveBody) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => resolveBody(Buffer.concat(chunks).toString('utf8')));
    });

  const parseJsonBody = (raw: string): Record<string, unknown> => {
    try {
      const parsed: unknown = JSON.parse(raw);
      return parsed !== null && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  };

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      const urlPath = (req.url ?? '').split('?')[0] ?? '';
      const contentType = (req.headers['content-type'] ?? '').toLowerCase();
      const rawBody = await readRawBody(req);
      const body = parseJsonBody(rawBody);
      const reply = (status: number, obj: Record<string, unknown>): void => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(obj));
      };

      if (urlPath === '/api/auth.test') {
        reply(200, { ok: true, user_id: 'U_SELF_BOT', bot_id: 'B_SELF_BOT', team_id: 'T_E2E_TEAM' });
        return;
      }
      if (urlPath === '/api/apps.connections.open') {
        state.wsConnectionsOpenCount += 1;
        reply(200, { ok: true, url: `ws://127.0.0.1:${String(port)}/socket-mode` });
        return;
      }
      if (urlPath === '/api/chat.postMessage') {
        state.postMessageCalls.push(body);
        if (state.failNextPostWith500) {
          state.failNextPostWith500 = false;
          reply(500, { ok: false, error: 'internal_error' });
          return;
        }
        if (state.failBlocksOnce && (body.blocks !== undefined || body.attachments !== undefined)) {
          state.failBlocksOnce = false;
          reply(200, { ok: false, error: 'invalid_blocks' });
          return;
        }
        tsCounter += 1;
        reply(200, {
          ok: true,
          channel: typeof body.channel === 'string' ? body.channel : 'C12345',
          ts: `1700000000.${String(tsCounter).padStart(6, '0')}`,
        });
        return;
      }
      if (urlPath === '/api/chat.update') {
        state.updateCalls.push(body);
        reply(200, { ok: true, channel: body.channel, ts: body.ts });
        return;
      }
      if (urlPath === '/api/conversations.info') {
        // Real slack.com ignores JSON bodies on conversations.info and requires form-urlencoded or query params!
        if (!contentType.startsWith('application/x-www-form-urlencoded')) {
          reply(200, { ok: false, error: 'channel_not_found' });
          return;
        }
        const form = new URLSearchParams(rawBody);
        const ch = form.get('channel') ?? '';
        if (ch === 'CEXT001') {
          reply(200, {
            ok: true,
            channel: { id: ch, is_ext_shared: true, num_members: 18 },
          });
          return;
        }
        if (ch === 'GPENDING1') {
          reply(200, {
            ok: true,
            channel: { id: ch, is_pending_ext_shared: true, num_members: 4 },
          });
          return;
        }
        if (ch === 'GMPIM01') {
          reply(200, {
            ok: true,
            channel: { id: ch, is_mpim: true, is_ext_shared: false },
          });
          return;
        }
        if (ch === 'DINTERNAL1') {
          reply(200, {
            ok: true,
            channel: { id: ch, is_im: true, user: 'U_OWNER_1' },
          });
          return;
        }
        if (ch === 'DEXTUSER1') {
          reply(200, {
            ok: true,
            channel: { id: ch, is_im: true, user: 'U_STRANGER' },
          });
          return;
        }
        reply(200, { ok: true, channel: { id: ch, is_ext_shared: false, num_members: 3 } });
        return;
      }
      if (urlPath === '/api/conversations.members') {
        if (!contentType.startsWith('application/x-www-form-urlencoded')) {
          reply(200, { ok: false, error: 'channel_not_found' });
          return;
        }
        const form = new URLSearchParams(rawBody);
        if (!form.get('channel')) {
          reply(200, { ok: false, error: 'channel_not_found' });
          return;
        }
        reply(200, { ok: true, members: ['U1', 'U2', 'U3', 'U4'] });
        return;
      }
      if (urlPath === '/api/users.info') {
        const form = new URLSearchParams(rawBody);
        const u = form.get('user') ?? '';
        if (u === 'U_OWNER_1') {
          reply(200, { ok: true, user: { id: u, team_id: 'T_E2E_TEAM', is_stranger: false } });
          return;
        }
        reply(200, { ok: true, user: { id: u, team_id: 'T_EXTERNAL', is_stranger: true } });
        return;
      }
      reply(404, { ok: false, error: 'unknown_method' });
    })();
  });

  server.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key'];
    if (typeof key !== 'string') {
      socket.destroy();
      return;
    }
    const accept = createHash('sha1').update(`${key}${WS_GUID}`).digest('base64');
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    state.sockets.push(socket);
    attachWsFrameDecoder(socket, (_opcode, payload) => {
      try {
        const msg = JSON.parse(payload.toString('utf8')) as { envelope_id?: string };
        if (typeof msg.envelope_id === 'string') {
          state.ackedEnvelopes.push(msg.envelope_id);
        }
      } catch {
        // ignore
      }
    });
    // Send hello frame immediately!
    socket.write(
      encodeWsFrame(
        0x1,
        Buffer.from(
          JSON.stringify({
            type: 'hello',
            num_connections: state.helloNumConnections,
          }),
          'utf8',
        ),
      ),
    );
  });

  await new Promise<void>((resolveListen) => {
    server.listen(0, '127.0.0.1', () => {
      port = (server.address() as AddressInfo).port;
      resolveListen();
    });
  });

  return {
    baseUrl: `http://127.0.0.1:${String(port)}/api`,
    state,
    close: async () => {
      for (const s of state.sockets) {
        s.destroy();
      }
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

const cleanupDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  chmodSync(dir, 0o700);
  cleanupDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (cleanupDirs.length > 0) {
    const d = cleanupDirs.pop();
    if (d !== undefined) rmSync(d, { recursive: true, force: true });
  }
});

describe('Spec 006 Wave 2 C7: @sheepdog/channel-slack E2E', () => {
  it('enforces raw-byte HMAC-SHA256 verification and rejects NaN, stale, and whitespace-mutated payloads (M14)', async () => {
    const secret = 'slack-signing-secret-test-999';
    const nowSec = 1_750_000_000;
    // Deliberately non-canonical whitespace JSON so re-serialized JSON.stringify fails HMAC!
    const rawBody = Buffer.from('{  "type": "url_verification",   "challenge": "chal_xyz" }', 'utf8');
    const sign = (ts: string, bodyBuf: Buffer): string =>
      `v0=${createHmac('sha256', secret).update(`v0:${ts}:`).update(bodyBuf).digest('hex')}`;

    const validSig = sign(String(nowSec), rawBody);
    expect(
      verifySlackSignature({
        signingSecret: secret,
        timestampHeader: String(nowSec),
        signatureHeader: validSig,
        rawBody,
        nowSec,
      }).ok,
    ).toBe(true);

    // Tampered single whitespace byte MUST fail
    const reserialized = Buffer.from(JSON.stringify(JSON.parse(rawBody.toString('utf8'))), 'utf8');
    expect(
      verifySlackSignature({
        signingSecret: secret,
        timestampHeader: String(nowSec),
        signatureHeader: validSig,
        rawBody: reserialized,
        nowSec,
      }).ok,
    ).toBe(false);

    // NaN / non-numeric timestamp MUST be rejected even with matching HMAC!
    const nanTs = 'NaN';
    expect(
      verifySlackSignature({
        signingSecret: secret,
        timestampHeader: nanTs,
        signatureHeader: sign(nanTs, rawBody),
        rawBody,
        nowSec,
      }).ok,
    ).toBe(false);

    // Stale (> 300s) replay timestamp MUST be rejected!
    const staleTs = String(nowSec - 301);
    expect(
      verifySlackSignature({
        signingSecret: secret,
        timestampHeader: staleTs,
        signatureHeader: sign(staleTs, rawBody),
        rawBody,
        nowSec,
      }).ok,
    ).toBe(false);

    // Events API handler returns url_verification challenge when valid
    const res = await handleSlackEventsApiRequest({
      signingSecret: secret,
      timestampHeader: String(nowSec),
      signatureHeader: validSig,
      rawBody,
      nowSec,
      sink: {
        onEvent: () => Promise.resolve(),
        onCompetingConsumer: () => undefined,
      },
    });
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ challenge: 'chal_xyz' });
  });

  it('filters nested message_changed self-loops & link unfurls, and handles message_deleted redact', () => {
    // Own chat.update triggers message_changed with nested bot_id -> MUST drop (prevent self-loop!)
    expect(
      normalizeSlackEvent(
        {
          type: 'message',
          subtype: 'message_changed',
          channel: 'C12345',
          message: { bot_id: 'B_SELF_BOT', text: 'Updated card', ts: '1700000001.000001' },
          previous_message: { bot_id: 'B_SELF_BOT', text: 'Old card', ts: '1700000001.000001' },
        },
        { selfBotId: 'B_SELF_BOT', selfUserId: 'U_SELF_BOT' },
      ),
    ).toBeNull();

    // Link unfurl (text identical to previous_message.text) -> MUST ignore!
    expect(
      normalizeSlackEvent(
        {
          type: 'message',
          subtype: 'message_changed',
          channel: 'C12345',
          message: { user: 'U_HUMAN', text: 'https://example.com', ts: '1700000002.000001' },
          previous_message: { user: 'U_HUMAN', text: 'https://example.com', ts: '1700000002.000001' },
        },
        { selfBotId: 'B_SELF_BOT' },
      ),
    ).toBeNull();

    // Real human edit -> message_revise with sourceId = message.ts
    const revised = normalizeSlackEvent(
      {
        type: 'message',
        subtype: 'message_changed',
        channel: 'C12345',
        message: { user: 'U_HUMAN', text: 'Edited text', ts: '1700000002.000001' },
        previous_message: { user: 'U_HUMAN', text: 'Original text', ts: '1700000002.000001' },
      },
      { selfBotId: 'B_SELF_BOT' },
    );
    expect(revised?.type).toBe('message_revise');
    if (revised?.type === 'message_revise') {
      expect(revised.sourceId).toBe('1700000002.000001');
      expect(revised.body).toBe('Edited text');
    }

    // message_deleted -> message_redact
    const deleted = normalizeSlackEvent({
      type: 'message',
      subtype: 'message_deleted',
      channel: 'C12345',
      deleted_ts: '1700000002.000001',
    });
    expect(deleted?.type).toBe('message_redact');
  });

  it('proves Socket Mode Spool-Before-ACK (crash leaves envelope un-ACKed, M15), competing-consumer halt, Block Kit fallback, audience classification, and non-blocking ambiguous FIFO (M7)', async () => {
    const mock = await startMockSlackServer();
    const dataDir = makeTmp('sd2-slack-e2e-');
    const spool = new ChannelInboundSpool({ dataDir });
    const plugin = createSlackChannelPlugin({
      botToken: 'xoxb-test-token-1234567890',
      appToken: 'xapp-1-test-app-token-1234567890',
      apiBaseUrl: mock.baseUrl,
      internalUserIds: ['U_OWNER_1'],
      reconnectBaseDelayMs: 50,
      competingConsumerDebounceMs: 0,
    });

    try {
      const probe = await plugin.probe();
      expect(probe.ok).toBe(true);
      expect(probe.selfBotId).toBe('B_SELF_BOT');

      // 1. Spool-Before-ACK crash test (M15): if sink.onEvent throws, Slack MUST NOT receive envelope ACK!
      const ac = new AbortController();
      let failFirstSpool = true;
      const receivedEvents: ChannelInboundEvent[] = [];
      let competingCount = 0;

      await plugin.startInbound!(
        {
          onEvent(ev) {
            if (failFirstSpool) {
              failFirstSpool = false;
              return Promise.reject(new Error('simulated_crash_before_spool_commit'));
            }
            spool.appendInbound(ev);
            receivedEvents.push(ev);
            return Promise.resolve();
          },
          onCompetingConsumer() {
            competingCount += 1;
          },
        },
        ac.signal,
      );

      // Push envelope #1 during simulated crash -> must NOT be ACKed!
      mock.state.sendToLatestWs({
        envelope_id: 'env_crash_1',
        type: 'events_api',
        payload: {
          event: {
            type: 'message',
            channel: 'C12345',
            user: 'U_HUMAN',
            text: 'Should survive crash',
            ts: '1700000010.000001',
          },
        },
      });
      // Wait for reconnect after spool crash
      await waitUntil(() => mock.state.wsConnectionsOpenCount >= 2);
      expect(mock.state.ackedEnvelopes).not.toContain('env_crash_1');

      // Redeliver envelope #1 after recovery -> MUST commit to spool FIRST and THEN ACK!
      mock.state.sendToLatestWs({
        envelope_id: 'env_ok_1',
        type: 'events_api',
        payload: {
          event: {
            type: 'message',
            channel: 'C12345',
            user: 'U_HUMAN',
            text: 'Should survive crash',
            ts: '1700000010.000001',
          },
        },
      });
      await waitUntil(() => mock.state.ackedEnvelopes.includes('env_ok_1'));
      expect(receivedEvents).toHaveLength(1);
      expect(spool.countPending()).toBe(1);

      // Interactive block_actions -> action_callback spooled & ACKed
      mock.state.sendToLatestWs({
        envelope_id: 'env_act_1',
        type: 'interactive',
        payload: {
          type: 'block_actions',
          user: { id: 'U_OWNER_1' },
          channel: { id: 'DINTERNAL1' },
          message: { ts: '1700000000.000101' },
          actions: [{ action_id: 'sd_act_0', value: 'act_0123456789abcdef0123456789abcdef', action_ts: '1700000020.000001' }],
        },
      });
      await waitUntil(() => mock.state.ackedEnvelopes.includes('env_act_1'));
      expect(receivedEvents.some((e) => e.type === 'action_callback')).toBe(true);
      await plugin.stopInbound!();

      // 2. Competing consumer halt: hello.num_connections = 2 -> calls onCompetingConsumer & NEVER reconnects!
      mock.state.helloNumConnections = 2;
      const openBefore = mock.state.wsConnectionsOpenCount;
      const ac2 = new AbortController();
      await plugin.startInbound!(
        {
          onEvent: () => Promise.resolve(),
          onCompetingConsumer() {
            competingCount += 1;
          },
        },
        ac2.signal,
      );
      await waitUntil(() => competingCount === 1);
      await new Promise((r) => setTimeout(r, 150));
      expect(mock.state.wsConnectionsOpenCount).toBe(openBefore + 1);
      await plugin.stopInbound!();

      // 3. Block Kit send + invalid_blocks plain-text fallback + chat.update
      mock.state.failBlocksOnce = true;
      const sent = await plugin.send({
        outboxId: 'ob_slack_1',
        kind: 'approval_card',
        channelId: 'slack:C12345',
        externalChannelId: 'C12345',
        idempotencyKey: 'ob_slack_1',
        title: 'Approval needed',
        body: 'Deploy preview',
        actionButtons: [{ tokenId: 'act_0123456789abcdef0123456789abcdef', actionKind: 'approve', label: 'Approve' }],
      });
      expect(sent.degradedToPlainText).toBe(true);
      expect(mock.state.postMessageCalls[0]?.reply_broadcast).toBe(false);
      expect(mock.state.postMessageCalls[0]?.metadata).toEqual({
        event_type: 'sheepdog_outbox',
        event_payload: { outbox_id: 'ob_slack_1', channel_id: 'C12345' },
      });

      await plugin.updateMessage!(
        { externalChannelId: sent.externalChannelId, externalMessageId: sent.externalMessageId },
        { statusLabel: 'Approved', body: 'Done', resolved: true },
      );
      expect(mock.state.updateCalls).toHaveLength(1);

      // HTTP 500 -> ambiguous (NEVER auto-fallback!)
      mock.state.failNextPostWith500 = true;
      await expect(
        plugin.send({
          outboxId: 'ob_slack_500',
          kind: 'reply',
          channelId: 'slack:C12345',
          externalChannelId: 'C12345',
          idempotencyKey: 'ob_slack_500',
          body: 'hello',
        }),
      ).rejects.toSatisfy((err: unknown) => err instanceof ChannelDeliveryError && err.errorKind === 'ambiguous');

      // 4. Audience classification (`is_ext_shared`, `is_pending_ext_shared`, `is_mpim`, `is_im`)
      const extCh = await plugin.fetchAudience!('slack:CEXT001');
      expect(extCh).toMatchObject({ channelKind: 'group', hasExternalOrg: true, memberCount: 18 });
      const pendCh = await plugin.fetchAudience!('slack:GPENDING1');
      expect(pendCh).toMatchObject({ channelKind: 'group', hasExternalOrg: true, memberCount: 4 });
      const mpimCh = await plugin.fetchAudience!('slack:GMPIM01');
      expect(mpimCh).toMatchObject({ channelKind: 'group', hasExternalOrg: false, memberCount: 4 });
      const intDm = await plugin.fetchAudience!('slack:DINTERNAL1');
      expect(intDm).toMatchObject({ channelKind: 'dm', hasExternalOrg: false, memberCount: 2 });
      const extDm = await plugin.fetchAudience!('slack:DEXTUSER1');
      expect(extDm).toMatchObject({ channelKind: 'dm', hasExternalOrg: true, memberCount: 2 });
      expect(SLACK_CAPABILITIES.idempotencyWindowMs).toBe(0);

      // P2-6: Non-approval Slack messages escape <!channel> / <!here> mrkdwn broadcasts
      const rendered = buildSlackBlocks({
        outboxId: 'ob_esc_1',
        kind: 'reply',
        channelId: 'slack:C12345',
        externalChannelId: 'C12345',
        idempotencyKey: 'ob_esc_1',
        body: 'Ping <!channel> & <!here>',
      });
      const section = rendered.blocks.find((b) => b.type === 'section') as
        | { text?: { text?: string } }
        | undefined;
      expect(section?.text?.text).toContain('&lt;!channel&gt; &amp; &lt;!here&gt;');
    } finally {
      spool.close();
      await mock.close();
    }
  });
});
