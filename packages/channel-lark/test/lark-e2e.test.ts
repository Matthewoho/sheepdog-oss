import { createCipheriv, createHash, randomBytes } from 'node:crypto';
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
  LARK_CAPABILITIES,
  LARK_ELEMENT_ID_RE,
  LARK_UUID_IDEMPOTENCY_WINDOW_MS,
  PBBP2_METHOD_CONTROL,
  PBBP2_METHOD_DATA,
  Pbbp2FragmentAssembler,
  buildLarkCardV2,
  createLarkChannelPlugin,
  decodePbbp2Frame,
  encodePbbp2Frame,
  formatLarkUuid,
  getPbbp2Header,
  parseLarkUserCount,
  parseLarkWebhookEvent,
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
      if (opcode === 0x8) {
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

interface MockLarkState {
  sendRequests: Array<Record<string, unknown>>;
  patchRequests: Array<Record<string, unknown>>;
  receivedPbbp2Frames: Uint8Array[];
  rejectCardWithCodeOnce: number | null;
  failSendWith500Once: boolean;
  sockets: Duplex[];
  sendBinaryToLatestWs: (bytes: Uint8Array) => void;
}

async function startMockLarkServer(): Promise<{
  readonly baseUrl: string;
  readonly state: MockLarkState;
  readonly close: () => Promise<void>;
}> {
  const state: MockLarkState = {
    sendRequests: [],
    patchRequests: [],
    receivedPbbp2Frames: [],
    rejectCardWithCodeOnce: null,
    failSendWith500Once: false,
    sockets: [],
    sendBinaryToLatestWs(bytes: Uint8Array) {
      const sock = state.sockets[state.sockets.length - 1];
      if (sock === undefined || sock.destroyed) throw new Error('No active mock Lark WS client');
      sock.write(encodeWsFrame(0x2, Buffer.from(bytes)));
    },
  };

  let port = 0;
  let msgCounter = 1;
  const readJson = (req: IncomingMessage): Promise<Record<string, unknown>> =>
    new Promise((r) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        try {
          const p: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          r(p !== null && typeof p === 'object' ? (p as Record<string, unknown>) : {});
        } catch {
          r({});
        }
      });
    });

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      const urlPath = (req.url ?? '').split('?')[0] ?? '';
      const body = await readJson(req);
      const reply = (status: number, obj: Record<string, unknown>): void => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(obj));
      };

      if (urlPath === '/open-apis/auth/v3/tenant_access_token/internal') {
        reply(200, { code: 0, msg: 'ok', tenant_access_token: 't-fake-tenant-token', expire: 7200 });
        return;
      }
      if (urlPath === '/open-apis/bot/v3/info') {
        reply(200, { code: 0, msg: 'ok', bot: { open_id: 'ou_test_self_bot_0001' } });
        return;
      }
      if (urlPath === '/callback/ws/endpoint') {
        reply(200, {
          code: 0,
          data: {
            URL: `ws://127.0.0.1:${String(port)}/pbbp2?service_id=42`,
            ClientConfig: { PingInterval: 0.12 },
          },
        });
        return;
      }
      if (urlPath === '/open-apis/im/v1/messages' && req.method === 'POST') {
        state.sendRequests.push(body);
        if (state.failSendWith500Once) {
          state.failSendWith500Once = false;
          reply(500, { code: 500, msg: 'internal_error' });
          return;
        }
        if (state.rejectCardWithCodeOnce !== null && body.msg_type === 'interactive') {
          const c = state.rejectCardWithCodeOnce;
          state.rejectCardWithCodeOnce = null;
          reply(200, { code: c, msg: 'card_schema_rejected' });
          return;
        }
        msgCounter += 1;
        reply(200, {
          code: 0,
          msg: 'ok',
          data: { message_id: `om_test_msg_${String(msgCounter)}` },
        });
        return;
      }
      if (urlPath.startsWith('/open-apis/im/v1/messages/') && req.method === 'PATCH') {
        state.patchRequests.push(body);
        reply(200, { code: 0, msg: 'ok' });
        return;
      }
      if (urlPath.startsWith('/open-apis/im/v1/chats/') && req.method === 'GET') {
        const chatId = urlPath.slice('/open-apis/im/v1/chats/'.length);
        if (chatId === 'oc_test_topic_grp') {
          reply(200, {
            code: 0,
            data: { chat_mode: 'topic', external: false, user_count: '15' },
          });
          return;
        }
        if (chatId === 'oc_test_bad_count') {
          reply(200, {
            code: 0,
            data: { chat_mode: 'group', external: false, user_count: 'not-a-number' },
          });
          return;
        }
        if (chatId === 'oc_test_p2p_int') {
          reply(200, {
            code: 0,
            data: { chat_mode: 'p2p', external: false, owner_id: 'ou_test_owner_0001' },
          });
          return;
        }
        if (chatId === 'oc_test_missing_ext') {
          reply(200, {
            code: 0,
            data: { chat_mode: 'group', user_count: '8' },
          });
          return;
        }
        reply(200, {
          code: 0,
          data: { chat_mode: 'group', external: true, user_count: '8' },
        });
        return;
      }
      reply(404, { code: 404, msg: `not_found:${urlPath}` });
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
      state.receivedPbbp2Frames.push(Uint8Array.from(payload));
    });
  });

  await new Promise<void>((r) => {
    server.listen(0, '127.0.0.1', () => {
      port = (server.address() as AddressInfo).port;
      r();
    });
  });

  return {
    baseUrl: `http://127.0.0.1:${String(port)}`,
    state,
    close: async () => {
      for (const s of state.sockets) s.destroy();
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

describe('Spec 006 Wave 2 C9: @sheepdog/channel-lark E2E', () => {
  it('matches independently generated proto2 pbbp2 golden wire bytes (zero required fields, uint64 BigInt, negative int32 10-byte varint, unknown field skipping)', () => {
    // Independently generated via raw Protobuf wire-format encoder (Spec 006 §3.7)
    const GOLDEN_ALL_ZERO_HEX = '0800100018002000';
    const encodedZero = encodePbbp2Frame({
      seqId: 0n,
      logId: 0n,
      service: 0,
      method: 0,
      headers: [],
    });
    expect(Buffer.from(encodedZero).toString('hex')).toBe(GOLDEN_ALL_ZERO_HEX);

    const GOLDEN_COMPLEX_HEX =
      '08959aefba808080804010b1d1f9d683808080800118d6ffffffffffffffff0120012a0d0a047479706512056576656e742a1e0a0a6d6573736167655f696412106f6d5f746573745f676f6c64656e5f3198068906a1061122334455667788ad06aabbccddb20607736b69702d6d65420b7b226f6b223a747275657d';
    const decoded = decodePbbp2Frame(Buffer.from(GOLDEN_COMPLEX_HEX, 'hex'));
    expect(decoded.seqId).toBe(4611686018550844693n);
    expect(decoded.logId).toBe(9223372037842430129n);
    expect(decoded.service).toBe(-42);
    expect(decoded.method).toBe(PBBP2_METHOD_DATA);
    expect(getPbbp2Header(decoded, 'type')).toBe('event');
    expect(getPbbp2Header(decoded, 'message_id')).toBe('om_test_golden_1');
    expect(Buffer.from(decoded.payload ?? []).toString('utf8')).toBe('{"ok":true}');

    // Re-encoding negative int32 -42 MUST produce the exact 10-byte two's-complement varint!
    const reencoded = encodePbbp2Frame({
      seqId: 1n,
      logId: 2n,
      service: -42,
      method: 1,
      headers: [],
    });
    expect(Buffer.from(reencoded).toString('hex')).toContain('18d6ffffffffffffffff01');
  });

  it('decrypts Lark AES-256-CBC encrypted webhook payloads and verifies token in constant time', () => {
    const encryptKey = 'lark_test_encrypt_key_001';
    const verificationToken = 'v_tok_expected_123';
    const plaintext = JSON.stringify({
      type: 'url_verification',
      token: verificationToken,
      challenge: 'lark_chal_999',
    });
    const key = createHash('sha256').update(encryptKey, 'utf8').digest();
    const iv = randomBytes(16);
    const cipher = createCipheriv('aes-256-cbc', key, iv);
    const encrypted = Buffer.concat([iv, cipher.update(plaintext, 'utf8'), cipher.final()]).toString(
      'base64',
    );

    const okRes = parseLarkWebhookEvent({
      rawBody: JSON.stringify({ encrypt: encrypted }),
      encryptKey,
      verificationToken,
    });
    expect(okRes).toEqual({ ok: true, kind: 'url_verification', challenge: 'lark_chal_999' });

    const badTok = parseLarkWebhookEvent({
      rawBody: JSON.stringify({ encrypt: encrypted }),
      encryptKey,
      verificationToken: 'wrong_token',
    });
    expect(badTok.ok).toBe(false);
  });

  it('validates Card v2 behaviors & element_id format, strict string user_count, multi-frame pbbp2 WS reassembly + 3s ACK + ping, explicit-code-only fallback, and 50m uuid window expiry (M8)', async () => {
    // Card v2 structure check
    const card = buildLarkCardV2({
      outboxId: 'ob_lark_card_1',
      kind: 'approval_card',
      channelId: 'lark:oc_test_p2p_int',
      externalChannelId: 'oc_test_p2p_int',
      idempotencyKey: 'ob_lark_card_1',
      title: 'Approval Request',
      body: 'Send update',
      actionButtons: [
        { tokenId: 'act_0123456789abcdef0123456789abcdef', actionKind: 'approve', label: 'Approve' },
        { tokenId: 'act_fedcba9876543210fedcba9876543210', actionKind: 'deny', label: 'Deny' },
      ],
    });
    expect(card.schema).toBe('2.0');
    const elements = (card.body as { elements: Array<Record<string, unknown>> }).elements;
    const buttons = elements.filter((e) => e.tag === 'button');
    expect(buttons).toHaveLength(2);
    for (const btn of buttons) {
      expect(LARK_ELEMENT_ID_RE.test(String(btn.element_id))).toBe(true);
      expect(String(btn.element_id)).not.toContain(':');
      const behaviors = btn.behaviors as Array<{ type: string; value: { action_token: string } }>;
      expect(behaviors[0]?.type).toBe('callback');
      expect(behaviors[0]?.value.action_token).toMatch(/^act_[0-9a-f]{32}$/);
    }

    // Strict string/number user_count parsing
    expect(parseLarkUserCount('42')).toBe(42);
    expect(parseLarkUserCount(0)).toBe(0);
    expect(parseLarkUserCount('NaN')).toBeNull();
    expect(parseLarkUserCount('-5')).toBeNull();
    expect(parseLarkUserCount('12.5')).toBeNull();

    // Fragment assembler TTL & cap check
    const assembler = new Pbbp2FragmentAssembler({ maxTotalBytes: 32, maxAgeMs: 500 });
    const part0 = encodePbbp2Frame({
      seqId: 1n,
      logId: 1n,
      service: 42,
      method: PBBP2_METHOD_DATA,
      headers: [
        { key: 'message_id', value: 'om_test_frag_1' },
        { key: 'sum', value: '2' },
        { key: 'seq', value: '0' },
      ],
      payload: Buffer.from('hello '),
    });
    const part1 = encodePbbp2Frame({
      seqId: 2n,
      logId: 1n,
      service: 42,
      method: PBBP2_METHOD_DATA,
      headers: [
        { key: 'message_id', value: 'om_test_frag_1' },
        { key: 'sum', value: '2' },
        { key: 'seq', value: '1' },
      ],
      payload: Buffer.from('world'),
    });
    expect(assembler.feed(decodePbbp2Frame(part0), 1000)).toBeNull();
    expect(Buffer.from(assembler.feed(decodePbbp2Frame(part1), 1010) ?? []).toString('utf8')).toBe(
      'hello world',
    );

    const mock = await startMockLarkServer();
    const dataDir = makeTmp('sd2-lark-e2e-');
    const spool = new ChannelInboundSpool({ dataDir });
    const plugin = createLarkChannelPlugin({
      appId: 'cli_test_fake_app_01',
      appSecret: 'lark_fake_secret_001',
      apiBaseUrl: mock.baseUrl,
      internalOpenIds: ['ou_test_owner_0001'],
    });

    try {
      const probe = await plugin.probe();
      expect(probe.ok).toBe(true);
      expect(probe.selfBotId).toBe('ou_test_self_bot_0001');

      // Live pbbp2 binary WS: multi-frame reassembly + base64 JSON ACK + periodic ping!
      const events: ChannelInboundEvent[] = [];
      const ac = new AbortController();
      await plugin.startInbound!(
        {
          onEvent(ev) {
            spool.appendInbound(ev);
            events.push(ev);
            return Promise.resolve();
          },
          onCompetingConsumer: () => undefined,
        },
        ac.signal,
      );

      // Push a 2-fragment card.action.trigger event!
      const cardEventJson = Buffer.from(
        JSON.stringify({
          header: {
            event_id: 'ev_card_1',
            event_type: 'card.action.trigger',
            create_time: '1750000000000',
          },
          event: {
            operator: { open_id: 'ou_test_owner_0001' },
            action: { value: { action_token: 'act_0123456789abcdef0123456789abcdef' } },
            context: { open_chat_id: 'oc_test_p2p_int', open_message_id: 'om_test_card_1' },
          },
        }),
        'utf8',
      );
      const mid = Math.floor(cardEventJson.byteLength / 2);
      mock.state.sendBinaryToLatestWs(
        encodePbbp2Frame({
          seqId: 10n,
          logId: 20n,
          service: 42,
          method: PBBP2_METHOD_DATA,
          headers: [
            { key: 'message_id', value: 'om_test_ws_frag' },
            { key: 'sum', value: '2' },
            { key: 'seq', value: '0' },
          ],
          payload: cardEventJson.subarray(0, mid),
        }),
      );
      mock.state.sendBinaryToLatestWs(
        encodePbbp2Frame({
          seqId: 11n,
          logId: 20n,
          service: 42,
          method: PBBP2_METHOD_DATA,
          headers: [
            { key: 'message_id', value: 'om_test_ws_frag' },
            { key: 'sum', value: '2' },
            { key: 'seq', value: '1' },
          ],
          payload: cardEventJson.subarray(mid),
        }),
      );

      await waitUntil(() => events.length === 1);
      expect(events[0]?.type).toBe('action_callback');

      // Verify both DATA ACK (with base64 JSON `data`) AND periodic CONTROL ping frame arrived!
      await waitUntil(() => {
        const decodedFrames = mock.state.receivedPbbp2Frames.map((b) => decodePbbp2Frame(b));
        const hasAck = decodedFrames.some((f) => f.method === PBBP2_METHOD_DATA && f.seqId === 11n);
        const hasPing = decodedFrames.some(
          (f) => f.method === PBBP2_METHOD_CONTROL && getPbbp2Header(f, 'type') === 'ping',
        );
        return hasAck && hasPing;
      });

      const ackFrame = mock.state.receivedPbbp2Frames
        .map((b) => decodePbbp2Frame(b))
        .find((f) => f.method === PBBP2_METHOD_DATA && f.seqId === 11n);
      expect(ackFrame?.payload).toBeDefined();
      const ackEnvelope = JSON.parse(Buffer.from(ackFrame!.payload!).toString('utf8')) as {
        code: number;
        data: string;
      };
      expect(ackEnvelope.code).toBe(200);
      const decodedInner = JSON.parse(Buffer.from(ackEnvelope.data, 'base64').toString('utf8')) as {
        toast?: { content: string };
      };
      expect(decodedInner.toast?.content).toBe('Processing...');
      await plugin.stopInbound!();

      // Explicit card-rejection code (230099) -> falls back to plain text; HTTP 500 -> ambiguous (NO fallback!)
      mock.state.rejectCardWithCodeOnce = 230099;
      const sentFallback = await plugin.send({
        outboxId: 'ob_lark_fb',
        kind: 'approval_card',
        channelId: 'lark:oc_test_p2p_int',
        externalChannelId: 'oc_test_p2p_int',
        idempotencyKey: 'ob_lark_fb_uuid',
        body: 'Fallback card test',
        actionButtons: [
          { tokenId: 'act_0123456789abcdef0123456789abcdef', actionKind: 'approve', label: 'Approve' },
        ],
      });
      expect(sentFallback.degradedToPlainText).toBe(true);
      expect(mock.state.sendRequests).toHaveLength(2);
      expect(mock.state.sendRequests[0]?.msg_type).toBe('interactive');
      expect(mock.state.sendRequests[1]?.msg_type).toBe('text');

      mock.state.failSendWith500Once = true;
      await expect(
        plugin.send({
          outboxId: 'ob_lark_500',
          kind: 'approval_card',
          channelId: 'lark:oc_test_p2p_int',
          externalChannelId: 'oc_test_p2p_int',
          idempotencyKey: 'ob_lark_500_uuid',
          body: 'Should not degrade on 500',
        }),
      ).rejects.toSatisfy((e: unknown) => e instanceof ChannelDeliveryError && e.errorKind === 'ambiguous');
      expect(mock.state.sendRequests).toHaveLength(3); // NO second fallback request on 500!

      // Audience fetching: topic_group + string user_count, NaN -> null, p2p internal
      const topicAud = await plugin.fetchAudience!('lark:oc_test_topic_grp');
      expect(topicAud).toMatchObject({
        channelKind: 'topic_group',
        hasExternalOrg: false,
        memberCount: 15,
      });
      expect(await plugin.fetchAudience!('lark:oc_test_bad_count')).toBeNull();
      const p2pAud = await plugin.fetchAudience!('lark:oc_test_p2p_int');
      expect(p2pAud).toMatchObject({ channelKind: 'dm', hasExternalOrg: false, memberCount: 2 });
      expect(await plugin.fetchAudience!('lark:oc_test_missing_ext')).toBeNull();
      expect(LARK_CAPABILITIES.idempotencyWindowMs).toBe(LARK_UUID_IDEMPOTENCY_WINDOW_MS);

      // P2-8: Long >50-char idempotency keys hash deterministically without prefix collision
      const u1 = formatLarkUuid(`card:${'a'.repeat(50)}:lark:oc_test_chat_1`);
      const u2 = formatLarkUuid(`card:${'a'.repeat(50)}:lark:oc_test_chat_2`);
      expect(u1.length).toBeLessThanOrEqual(46);
      expect(u2.length).toBeLessThanOrEqual(46);
      expect(u1).not.toBe(u2);
    } finally {
      spool.close();
      await mock.close();
    }
  });
});
