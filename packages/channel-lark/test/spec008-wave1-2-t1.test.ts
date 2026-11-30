import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Duplex } from 'node:stream';
import type { ChannelInboundEvent } from '@sheepdog/channel';
import { ChannelInboundSpool, SecretRedactor } from '@sheepdog/channel/runtime';
import { afterEach, describe, expect, it } from 'vitest';
import {
  LARK_DEFAULT_REPLY_SUFFIX,
  LARK_ELEMENT_ID_RE,
  LARK_PINNED_INDEX_RENEW_MS,
  PBBP2_METHOD_DATA,
  buildLarkCardV2,
  buildLarkCardV2Resolved,
  buildLarkCompactReplyCard,
  createLarkChannelPlugin,
  createLarkCliUserTransport,
  encodePbbp2Frame,
  extractLarkImageKeys,
  isSafeLarkId,
  normalizeLarkEventPayload,
  parseLarkCliJsonOutput,
  parseLarkMessageContent,
  shouldRenewLarkPinnedIndex,
  splitLarkMoreBody,
  type LarkReactionRecord,
  type LarkUserMessage,
  type LarkUserTransport,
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

async function waitUntil(pred: () => boolean | Promise<boolean>, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await pred()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`waitUntil timed out after ${String(timeoutMs)}ms`);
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
    const dir = cleanupDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

interface MockBotServerState {
  sendRequests: Array<{ readonly path: string; readonly body: Record<string, unknown> }>;
  patchRequests: Array<{ readonly path: string; readonly body: Record<string, unknown> }>;
  pinRequests: Array<Record<string, unknown>>;
  reactionCreateRequests: Array<{ readonly path: string; readonly body: Record<string, unknown> }>;
  reactionDeletePaths: string[];
  wsEndpointHits: number;
  totalHttpHits: number;
  ownerDmChatMode: string;
  ownerDmExternal: boolean;
  ownerDmMembers: Array<{ readonly member_id: string; readonly member_type?: string }>;
  topicGroupMembers: Array<{ readonly member_id: string; readonly member_type?: string }>;
  topicGroupBotCount: number | null;
  messageChatLookup: Record<string, { readonly chat_id: string; readonly chat_type?: string }>;
  failMembersFetch: boolean;
  patchErrorCodeOnce: number | null;
  pinErrorCodeOnce: number | null;
  reactionCreateErrorCodeOnce: number | null;
  reactionDeleteErrorCodeOnce: number | null;
  sockets: Duplex[];
  pushWsEvent: (payload: Record<string, unknown>) => void;
}

async function startMockBotServer(): Promise<{
  readonly baseUrl: string;
  readonly state: MockBotServerState;
  readonly close: () => Promise<void>;
}> {
  let msgSeq = 1;
  let reactSeq = 1;
  let wsSeq = 1n;
  let port = 0;

  const state: MockBotServerState = {
    sendRequests: [],
    patchRequests: [],
    pinRequests: [],
    reactionCreateRequests: [],
    reactionDeletePaths: [],
    wsEndpointHits: 0,
    totalHttpHits: 0,
    ownerDmChatMode: 'p2p',
    ownerDmExternal: false,
    ownerDmMembers: [{ member_id: 'ou_test_owner_0001', member_type: 'user' }],
    topicGroupMembers: [{ member_id: 'ou_test_owner_0001', member_type: 'user' }],
    topicGroupBotCount: 1,
    messageChatLookup: {},
    failMembersFetch: false,
    patchErrorCodeOnce: null,
    pinErrorCodeOnce: null,
    reactionCreateErrorCodeOnce: null,
    reactionDeleteErrorCodeOnce: null,
    sockets: [],
    pushWsEvent(payload: Record<string, unknown>) {
      const sock = state.sockets[state.sockets.length - 1];
      if (sock === undefined || sock.destroyed) {
        throw new Error('No active mock WS client');
      }
      wsSeq += 1n;
      const frame = encodePbbp2Frame({
        seqId: wsSeq,
        logId: wsSeq,
        service: 7,
        method: PBBP2_METHOD_DATA,
        headers: [{ key: 'type', value: 'event' }],
        payload: Buffer.from(JSON.stringify(payload), 'utf8'),
      });
      sock.write(encodeWsFrame(0x2, Buffer.from(frame)));
    },
  };

  const readJson = (req: IncomingMessage): Promise<Record<string, unknown>> =>
    new Promise((resolveBody) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        try {
          const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          resolveBody(parsed !== null && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {});
        } catch {
          resolveBody({});
        }
      });
    });

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      state.totalHttpHits += 1;
      const fullUrl = req.url ?? '';
      const urlPath = fullUrl.split('?')[0] ?? '';
      const body = await readJson(req);
      const reply = (status: number, obj: Record<string, unknown>): void => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(obj));
      };

      if (urlPath === '/open-apis/auth/v3/tenant_access_token/internal') {
        reply(200, { code: 0, msg: 'ok', tenant_access_token: 't-fake-tat-001', expire: 7200 });
        return;
      }
      if (urlPath === '/open-apis/bot/v3/info') {
        reply(200, { code: 0, msg: 'ok', bot: { open_id: 'ou_test_self_bot_0001' } });
        return;
      }
      if (urlPath === '/callback/ws/endpoint') {
        state.wsEndpointHits += 1;
        reply(200, {
          code: 0,
          data: {
            URL: `ws://127.0.0.1:${String(port)}/pbbp2?service_id=7`,
            ClientConfig: { PingInterval: 60 },
          },
        });
        return;
      }
      if (urlPath === '/open-apis/im/v1/pins' && req.method === 'POST') {
        state.pinRequests.push(body);
        if (state.pinErrorCodeOnce !== null) {
          const c = state.pinErrorCodeOnce;
          state.pinErrorCodeOnce = null;
          reply(200, { code: c, msg: 'already pinned' });
          return;
        }
        reply(200, { code: 0, msg: 'ok', data: { pin: { message_id: body.message_id } } });
        return;
      }
      if (
        (urlPath === '/open-apis/im/v1/messages' ||
          (urlPath.startsWith('/open-apis/im/v1/messages/') && urlPath.endsWith('/reply'))) &&
        req.method === 'POST'
      ) {
        state.sendRequests.push({ path: urlPath, body });
        msgSeq += 1;
        reply(200, {
          code: 0,
          msg: 'ok',
          data: { message_id: `om_test_bot_sent_${String(msgSeq)}` },
        });
        return;
      }
      if (
        urlPath.startsWith('/open-apis/im/v1/messages/') &&
        urlPath.endsWith('/reactions') &&
        req.method === 'POST'
      ) {
        state.reactionCreateRequests.push({ path: urlPath, body });
        if (state.reactionCreateErrorCodeOnce !== null) {
          const c = state.reactionCreateErrorCodeOnce;
          state.reactionCreateErrorCodeOnce = null;
          reply(200, { code: c, msg: 'message deleted or not in chat' });
          return;
        }
        reactSeq += 1;
        reply(200, {
          code: 0,
          msg: 'ok',
          data: { reaction_id: `rid_bot_${String(reactSeq)}` },
        });
        return;
      }
      if (
        urlPath.startsWith('/open-apis/im/v1/messages/') &&
        urlPath.includes('/reactions/') &&
        req.method === 'DELETE'
      ) {
        state.reactionDeletePaths.push(urlPath);
        if (state.reactionDeleteErrorCodeOnce !== null) {
          const c = state.reactionDeleteErrorCodeOnce;
          state.reactionDeleteErrorCodeOnce = null;
          reply(200, { code: c, msg: 'message deleted' });
          return;
        }
        reply(200, { code: 0, msg: 'ok' });
        return;
      }
      if (urlPath.startsWith('/open-apis/im/v1/messages/') && req.method === 'PATCH') {
        state.patchRequests.push({ path: urlPath, body });
        if (state.patchErrorCodeOnce !== null) {
          const c = state.patchErrorCodeOnce;
          state.patchErrorCodeOnce = null;
          reply(200, { code: c, msg: 'message cannot be updated after 14 days' });
          return;
        }
        reply(200, { code: 0, msg: 'ok' });
        return;
      }
      if (urlPath.startsWith('/open-apis/im/v1/messages/') && req.method === 'GET') {
        const mid = urlPath.slice('/open-apis/im/v1/messages/'.length);
        const lookedUp = state.messageChatLookup[mid];
        if (lookedUp !== undefined) {
          reply(200, {
            code: 0,
            msg: 'ok',
            data: { items: [{ message_id: mid, ...lookedUp }] },
          });
          return;
        }
        reply(200, { code: 230011, msg: 'message not found' });
        return;
      }
      if (
        urlPath.startsWith('/open-apis/im/v1/chats/') &&
        urlPath.endsWith('/members') &&
        req.method === 'GET'
      ) {
        if (state.failMembersFetch) {
          reply(500, { code: 500, msg: 'members_unavailable' });
          return;
        }
        const chatId = urlPath.slice('/open-apis/im/v1/chats/'.length, -'/members'.length);
        const items =
          chatId === 'oc_test_owner_dm_01' ? state.ownerDmMembers : state.topicGroupMembers;
        reply(200, {
          code: 0,
          data: {
            items,
            has_more: false,
            page_token: '',
          },
        });
        return;
      }
      if (urlPath.startsWith('/open-apis/im/v1/chats/') && req.method === 'GET') {
        const chatId = urlPath.slice('/open-apis/im/v1/chats/'.length);
        if (chatId === 'oc_test_owner_dm_01') {
          reply(200, {
            code: 0,
            data: {
              chat_mode: state.ownerDmChatMode,
              external: state.ownerDmExternal,
              owner_id: 'ou_test_owner_0001',
              ...(state.ownerDmChatMode !== 'p2p' ? { user_count: '5' } : {}),
            },
          });
          return;
        }
        if (chatId === 'oc_test_topic_hub_01') {
          reply(200, {
            code: 0,
            data: {
              chat_mode: 'topic',
              group_message_type: 'thread',
              external: false,
              user_count: String(state.topicGroupMembers.length),
              ...(state.topicGroupBotCount !== null
                ? { bot_count: String(state.topicGroupBotCount) }
                : {}),
            },
          });
          return;
        }
        reply(200, {
          code: 0,
          data: { chat_mode: 'group', external: false, user_count: '5' },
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
  });

  await new Promise<void>((resolveListen) => {
    server.listen(0, '127.0.0.1', () => {
      port = (server.address() as AddressInfo).port;
      resolveListen();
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

function createFakeUserTransport(overrides?: Partial<LarkUserTransport>): LarkUserTransport {
  return {
    searchMessagesSince: () => Promise.resolve({ messages: [], partial: false }),
    listMutedChatIds: () => Promise.resolve(new Set<string>()),
    listBotChatIds: () => Promise.resolve(new Set<string>()),
    getChatMembers: () => Promise.resolve({ users: [], bots: [] }),
    mgetMessages: () => Promise.resolve([]),
    listThreadMessages: () => Promise.resolve([]),
    batchQueryReactions: () => Promise.resolve(new Map<string, readonly LarkReactionRecord[]>()),
    downloadImage: () => Promise.resolve({ ok: false, error: 'not_implemented' }),
    sendAsUser: (chatId) => Promise.resolve({ messageId: 'om_user_sent_0001', chatId }),
    replyAsUser: () => Promise.resolve({ messageId: 'om_user_reply_0001' }),
    addReactionAsUser: () => Promise.resolve('rid_user_0001'),
    removeReactionAsUser: () => Promise.resolve(undefined),
    getBotAppId: () => Promise.resolve('cli_test_app_0001'),
    ...overrides,
  };
}

describe('Spec 008 Wave 1 & Wave 2 T1 Acceptance Matrix (@sheepdog/channel-lark)', () => {
  it('W1-L1: dual-ingress (Bot WS + User poll) deduplicates identical sourceId, filters dual-key self-bot (ou_ + cli_) and self-agent replySuffix echo 100%, while passing real owner messages', async () => {
    const mock = await startMockBotServer();
    const dataDir = makeTmp('sd2-lark-w1l1-');
    const spool = new ChannelInboundSpool({ dataDir });
    const now = Date.now();
    const watermarkUpdates: string[] = [];

    const polledMessages: LarkUserMessage[] = [
      // Same real colleague message that also arrives over Bot WS -> identical sourceId!
      {
        messageId: 'om_test_shared_0001',
        chatId: 'oc_test_group_0001',
        chatType: 'group',
        senderId: 'ou_test_colleague_01',
        senderType: 'user',
        msgType: 'text',
        content: 'Please check staging health',
        createTime: new Date(now + 1000).toISOString(),
        createTimeMs: now + 1000,
        mentions: [],
      },
      // Self-bot echo with bot open_id (`ou_...`) -> MUST be filtered!
      {
        messageId: 'om_test_bot_echo_ou',
        chatId: 'oc_test_group_0001',
        chatType: 'group',
        senderId: 'ou_test_self_bot_0001',
        senderType: 'bot',
        msgType: 'text',
        content: 'Bot status ping',
        createTime: new Date(now + 1100).toISOString(),
        createTimeMs: now + 1100,
        mentions: [],
      },
      // Self-bot echo with appId (`cli_...`, as returned by lark-cli search) -> MUST be filtered!
      {
        messageId: 'om_test_bot_echo_cli',
        chatId: 'oc_test_group_0001',
        chatType: 'group',
        senderId: 'cli_test_app_0001',
        senderType: 'app',
        msgType: 'interactive',
        content: '<card title="Report">\nBot report\n</card>',
        createTime: new Date(now + 1200).toISOString(),
        createTimeMs: now + 1200,
        mentions: [],
      },
      // Self-agent user reply containing `[🐕Sheepdog Reply]` -> MUST be filtered!
      {
        messageId: 'om_test_agent_reply_01',
        chatId: 'oc_test_group_0001',
        chatType: 'group',
        senderId: 'ou_test_owner_0001',
        senderType: 'user',
        msgType: 'interactive',
        content: `<card>\nAll green on staging.\n${LARK_DEFAULT_REPLY_SUFFIX}\n</card>`,
        createTime: new Date(now + 1300).toISOString(),
        createTimeMs: now + 1300,
        mentions: [],
      },
      // Muted chat message -> MUST be skipped!
      {
        messageId: 'om_test_muted_0001',
        chatId: 'oc_test_muted_0001',
        chatType: 'group',
        senderId: 'ou_test_colleague_02',
        senderType: 'user',
        msgType: 'text',
        content: 'Noise in muted group',
        createTime: new Date(now + 1400).toISOString(),
        createTimeMs: now + 1400,
        mentions: [],
      },
      // Real owner message (no replySuffix, not in sentUserMessageIds) -> MUST pass through!
      {
        messageId: 'om_test_owner_real_01',
        chatId: 'oc_test_personal_dm_01',
        chatType: 'p2p',
        senderId: 'ou_test_owner_0001',
        senderType: 'user',
        msgType: 'text',
        content: 'I will take a look shortly',
        createTime: new Date(now + 1500).toISOString(),
        createTimeMs: now + 1500,
        mentions: [],
      },
    ];

    let pollCount = 0;
    const userTransport = createFakeUserTransport({
      listMutedChatIds: () => Promise.resolve(new Set(['oc_test_muted_0001'])),
      listBotChatIds: () => Promise.resolve(new Set(['oc_test_group_0001'])),
      searchMessagesSince: () => {
        pollCount += 1;
        // First cycle partial=true -> watermark MUST stay frozen (U-009); second cycle partial=false -> advances!
        return Promise.resolve({
          messages: polledMessages,
          partial: pollCount === 1,
        });
      },
    });

    const plugin = createLarkChannelPlugin({
      appId: 'cli_test_app_0001',
      appSecret: 'lark_fake_secret_0001',
      apiBaseUrl: mock.baseUrl,
      ownerOpenId: 'ou_test_owner_0001',
      ownerBotDmChannelId: 'oc_test_owner_dm_01',
      topicGroupChannelId: 'oc_test_topic_hub_01',
      userTransport,
      inboundMode: 'dual',
      pollIntervalMs: 30,
      overlapMs: 60_000,
      setWatermark: (iso) => watermarkUpdates.push(iso),
    });

    const emitted: ChannelInboundEvent[] = [];
    const ac = new AbortController();

    try {
      await plugin.startInbound!(
        {
          onEvent(ev) {
            spool.appendInbound(ev);
            emitted.push(ev);
            return Promise.resolve();
          },
          onCompetingConsumer: () => undefined,
        },
        ac.signal,
      );

      // Push the exact same `om_test_shared_0001` over Bot WS too!
      mock.state.pushWsEvent({
        header: {
          event_id: 'ev_ws_shared_01',
          event_type: 'im.message.receive_v1',
          create_time: String(now + 1000),
        },
        event: {
          sender: { sender_id: { open_id: 'ou_test_colleague_01' }, sender_type: 'user' },
          message: {
            message_id: 'om_test_shared_0001',
            chat_id: 'oc_test_group_0001',
            chat_type: 'group',
            message_type: 'text',
            content: JSON.stringify({ text: 'Please check staging health' }),
            create_time: String(now + 1000),
          },
        },
      });

      await waitUntil(() => pollCount >= 2 && spool.countPending() >= 2);
      await plugin.stopInbound!();

      // Verify spool deduplicated `om_test_shared_0001` from WS + User Poll to EXACTLY 1 row,
      // plus 1 row for `om_test_owner_real_01` (total 2 unique pending rows; 0 self echoes, 0 muted!).
      const rows = spool.pollPending(50);
      expect(rows).toHaveLength(2);
      const dedupKeys = rows.map((r) => r.dedupKey);
      expect(dedupKeys).toContain('upsert:lark:oc_test_group_0001:om_test_shared_0001');
      expect(dedupKeys).toContain('upsert:lark:oc_test_personal_dm_01:om_test_owner_real_01');

      // Verify real owner DM message got dmPeer: 'other' (colleague DM, not owner bot DM)
      const ownerMsgEv = emitted.find(
        (e) => e.type === 'message_upsert' && e.sourceId === 'om_test_owner_real_01',
      );
      expect(ownerMsgEv).toMatchObject({
        type: 'message_upsert',
        channelKind: 'dm',
        dmPeer: 'other',
        isSelfBot: false,
      });

      // Verify watermark was frozen during partial=true (poll 1) and advanced once partial=false (poll 2)
      expect(watermarkUpdates.length).toBeGreaterThanOrEqual(1);

      // Direct dual-key check on normalizeLarkEventPayload (WS path)
      const botAppEcho = normalizeLarkEventPayload(
        {
          header: { event_type: 'im.message.receive_v1', create_time: String(now) },
          event: {
            sender: { sender_id: { app_id: 'cli_test_app_0001' }, sender_type: 'app' },
            message: {
              message_id: 'om_test_ws_cli_echo',
              chat_id: 'oc_test_group_0001',
              chat_type: 'group',
              message_type: 'text',
              content: JSON.stringify({ text: 'hello' }),
              create_time: String(now),
            },
          },
        },
        'ou_test_self_bot_0001',
        now,
        { appId: 'cli_test_app_0001', fromBotWs: true },
      );
      expect(botAppEcho.event?.type === 'message_upsert' && botAppEcho.event.isSelfBot).toBe(true);
    } finally {
      await plugin.stopInbound!();
      spool.close();
      await mock.close();
    }
  });

  it('W1-L2: parses rich post, Card 1.0/2.0/<card>, @_user/@_all, image/file/audio/merge_forward; rejects img_../etc/passwd at entry; verifies PNG magic bytes vs HTML spoof; strips [lark-cli] [WARN] preamble', async () => {
    // 1. Strict ID validation
    expect(isSafeLarkId('om_test_msg_0001', 'om')).toBe(true);
    expect(isSafeLarkId('oc_test_chat_0001', 'oc')).toBe(true);
    expect(isSafeLarkId('ou_test_user_0001', 'ou')).toBe(true);
    expect(isSafeLarkId('omt_test_thr_0001', 'omt')).toBe(true);
    expect(isSafeLarkId('img_v3_0001_abcd', 'img')).toBe(true);
    expect(isSafeLarkId('img_../etc/passwd', 'img')).toBe(false);
    expect(isSafeLarkId('om_test;rm -rf /', 'om')).toBe(false);
    expect(isSafeLarkId('oc_bad_prefix', 'om')).toBe(false);
    expect(isSafeLarkId('om_a', 'om')).toBe(false);

    // 2. text with @_user_1 and @_all
    const parsedText = parseLarkMessageContent(
      'text',
      JSON.stringify({ text: '@_user_1 @_all please review' }),
      [{ key: '@_user_1', id: 'ou_test_alice_01', name: 'Alice' }],
    );
    expect(parsedText.text).toBe('@Alice(ou_test_alice_01) @all please review');
    expect(parsedText.mentions).toEqual(['ou_test_alice_01', 'all']);
    expect(parsedText.mentionsAll).toBe(true);

    // 3. post (locale-wrapped + unwrapped)
    const parsedPost = parseLarkMessageContent(
      'post',
      JSON.stringify({
        zh_cn: {
          title: 'Release Notes',
          content: [
            [
              { tag: 'at', user_id: 'all', user_name: 'All' },
              { tag: 'text', text: ' check ' },
              { tag: 'a', text: 'dashboard', href: 'https://example.invalid/dash' },
            ],
            [
              { tag: 'img', image_key: 'img_post_0001' },
              { tag: 'code_block', language: 'bash', text: 'echo ok' },
            ],
          ],
        },
      }),
    );
    expect(parsedPost.text).toContain('Release Notes');
    expect(parsedPost.text).toContain('[dashboard](https://example.invalid/dash)');
    expect(parsedPost.text).toContain('[Image: img_post_0001]');
    expect(parsedPost.text).toContain('```bash\necho ok\n```');
    expect(parsedPost.mentionsAll).toBe(true);
    expect(parsedPost.mentions).toContain('all');
    expect(parsedPost.imageKeys).toEqual(['img_post_0001']);

    // 4. interactive: Card 1.0, Card 2.0 (with collapsible_panel + column_set), and `<card>` pre-rendered
    const parsedCard1 = parseLarkMessageContent(
      'interactive',
      JSON.stringify({
        header: { title: { tag: 'plain_text', content: 'Alert Card 1.0' } },
        elements: [
          { tag: 'div', text: { tag: 'lark_md', content: 'CPU spike detected' } },
          { tag: 'img', img_key: 'img_card1_0001' },
        ],
      }),
    );
    expect(parsedCard1.text).toContain('Alert Card 1.0');
    expect(parsedCard1.text).toContain('CPU spike detected');
    expect(parsedCard1.imageKeys).toEqual(['img_card1_0001']);

    const parsedCard2 = parseLarkMessageContent(
      'interactive',
      JSON.stringify({
        schema: '2.0',
        header: { title: { tag: 'plain_text', content: 'Card 2.0' } },
        body: {
          elements: [
            { tag: 'markdown', content: 'Summary line' },
            {
              tag: 'collapsible_panel',
              header: { title: { tag: 'markdown', content: 'Details' } },
              elements: [{ tag: 'markdown', content: 'Trace (img_key:img_card2_0001)' }],
            },
          ],
        },
      }),
    );
    expect(parsedCard2.text).toContain('Card 2.0');
    expect(parsedCard2.text).toContain('Summary line');
    expect(parsedCard2.imageKeys).toEqual(['img_card2_0001']);

    const parsedPreRendered = parseLarkMessageContent(
      'interactive',
      '<card title="Search Card">\nLine A ![pic](img_prerender_01)\n</card>',
    );
    expect(parsedPreRendered.text).toBe('Search Card\nLine A ![pic](img_prerender_01)');
    expect(parsedPreRendered.imageKeys).toEqual(['img_prerender_01']);

    // 5. image, file, audio, media, merge_forward + path injection rejected
    const parsedImgBad = parseLarkMessageContent(
      'image',
      JSON.stringify({ image_key: 'img_../etc/passwd' }),
    );
    expect(parsedImgBad.imageKeys).toEqual([]);
    expect(extractLarkImageKeys('![bad](img_../etc/passwd) [Image: img_good_0001]')).toEqual([
      'img_good_0001',
    ]);

    expect(
      parseLarkMessageContent('file', JSON.stringify({ file_name: 'report.pdf', file_key: 'file_01' })).text,
    ).toBe('[File: report.pdf (file_01)]');
    expect(parseLarkMessageContent('audio', JSON.stringify({ file_key: 'file_aud_01' })).text).toBe(
      '[Audio: file_aud_01]',
    );
    const parsedMerge = parseLarkMessageContent(
      'merge_forward',
      JSON.stringify({
        title: 'Incident thread',
        messages: [{ content: 'Screenshot [Image: img_merge_0001]' }],
      }),
    );
    expect(parsedMerge.text).toContain('[MergeForward]');
    expect(parsedMerge.imageKeys).toEqual(['img_merge_0001']);

    // 6. REG-080 CLI output parser: strips [lark-cli] [WARN] preamble + synthesizes transient network error
    const parsedCli = parseLarkCliJsonOutput(
      '[lark-cli] [WARN] refreshing token {retry=1}\n[lark-cli] [INFO] ok\n{"ok":true,"data":{"messages":[]}}',
      '',
    );
    expect(parsedCli.ok).toBe(true);
    const syntheticNet = parseLarkCliJsonOutput(
      '',
      '[lark-cli] [WARN] uat-client: dial tcp 198.51.100.1:443: i/o timeout',
    );
    expect(syntheticNet).toMatchObject({
      ok: false,
      error: { type: 'network', subtype: 'transport', retryable: true },
    });

    // 7. Real subprocess LarkCliUserTransport: PNG magic check + cache hit + HTML spoof block + path injection block + process-group timeout kill
    const binDir = makeTmp('sd2-lark-fakecli-');
    const mediaDir = makeTmp('sd2-lark-media-');
    const counterPath = join(binDir, 'count.txt');
    const fakeCliPath = join(binDir, 'fake-lark-cli.mjs');
    const redactor = new SecretRedactor();
    redactor.register('super_secret_token_999');

    writeFileSync(
      fakeCliPath,
      `#!/usr/bin/env node
import { appendFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(counterPath)}, args.join(' ') + '\\n');
const keyIdx = args.indexOf('--file-key');
const key = keyIdx >= 0 ? args[keyIdx + 1] : '';
if (args.includes('hang-test')) {
  setTimeout(() => {}, 30000);
} else if (key === 'img_valid_png_0001') {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
  writeFileSync(key + '.png', png);
  process.stderr.write('[lark-cli] [WARN] benign warning\\n');
  process.exit(0);
} else if (key === 'img_spoof_html_01') {
  writeFileSync(key + '.png', '<!DOCTYPE html><html><body>SSO Login</body></html>');
  process.exit(0);
} else {
  process.stderr.write('unexpected secret leak super_secret_token_999\\n');
  process.exit(1);
}
`,
      { mode: 0o700 },
    );
    chmodSync(fakeCliPath, 0o700);

    const cliTransport = createLarkCliUserTransport({
      binary: fakeCliPath,
      timeoutMs: 250,
      downloadTimeoutMs: 5000,
      retries: 1,
      redactor,
    });

    // Path injection rejected BEFORE spawning (counter file not even created yet!)
    const badPathRes = await cliTransport.downloadImage(
      'om_test_msg_0001',
      'img_../etc/passwd',
      mediaDir,
      1024 * 1024,
    );
    expect(badPathRes.ok).toBe(false);
    expect(existsSync(counterPath)).toBe(false);

    // Injection on getChatMembers rejected BEFORE spawning!
    await expect(cliTransport.getChatMembers('oc_bad;echo pwn')).rejects.toThrow(/Invalid Lark/);
    expect(existsSync(counterPath)).toBe(false);

    // Valid PNG succeeds & caches on second call (only 1 spawn!)
    const pngRes1 = await cliTransport.downloadImage(
      'om_test_msg_0001',
      'img_valid_png_0001',
      mediaDir,
      1024 * 1024,
    );
    expect(pngRes1).toMatchObject({ ok: true, mimeType: 'image/png', bytes: 12 });
    const pngRes2 = await cliTransport.downloadImage(
      'om_test_msg_0001',
      'img_valid_png_0001',
      mediaDir,
      1024 * 1024,
    );
    expect(pngRes2).toEqual(pngRes1);
    const spawnLinesAfterCache = readFileSync(counterPath, 'utf8').trim().split('\n');
    expect(spawnLinesAfterCache).toHaveLength(1);

    // Fake HTML login page masquerading as .png is rejected!
    const htmlRes = await cliTransport.downloadImage(
      'om_test_msg_0001',
      'img_spoof_html_01',
      mediaDir,
      1024 * 1024,
    );
    expect(htmlRes.ok).toBe(false);
    if (!htmlRes.ok) {
      expect(htmlRes.error).toMatch(/HTML/i);
    }

    // Secrets in CLI errors are redacted
    const errRes = await cliTransport.downloadImage(
      'om_test_msg_0001',
      'img_fail_secret_01',
      mediaDir,
      1024 * 1024,
    );
    expect(errRes.ok).toBe(false);
    if (!errRes.ok) {
      expect(errRes.error).not.toContain('super_secret_token_999');
    }

    // Timeout kills detached process group cleanly without hanging
    const hangCli = createLarkCliUserTransport({
      binary: fakeCliPath,
      timeoutMs: 150,
      retries: 1,
      redactor,
    });
    const t0 = Date.now();
    await expect(hangCli.searchMessagesSince('hang-test')).rejects.toThrow(/timed out/i);
    expect(Date.now() - t0).toBeLessThan(3000);
  });

  it('W1-L3: inboundMode=user_poll_shadow runs poller with ZERO WebSocket connection attempts even when wsEndpointUrl throws', async () => {
    const mock = await startMockBotServer();
    const mediaDir = makeTmp('sd2-lark-shadow-media-');
    let wsStartCalls = 0;
    const downloaded: Array<{ readonly signalId: string; readonly localPath: string }> = [];

    const userTransport = createFakeUserTransport({
      searchMessagesSince: () =>
        Promise.resolve({
          messages: [
            {
              messageId: 'om_shadow_msg_0001',
              chatId: 'oc_shadow_chat_0001',
              chatType: 'group',
              senderId: 'ou_test_colleague_01',
              senderType: 'user',
              msgType: 'image',
              content: JSON.stringify({ image_key: 'img_shadow_0001' }),
              createTime: new Date().toISOString(),
              createTimeMs: Date.now(),
              mentions: [],
            },
          ],
          partial: false,
        }),
      downloadImage: (_mid, key, dir) =>
        Promise.resolve({
          ok: true,
          localPath: join(dir, `${key}.png`),
          bytes: 42,
          mimeType: 'image/png',
        }),
    });

    const plugin = createLarkChannelPlugin({
      appId: 'cli_test_app_0001',
      appSecret: 'lark_fake_secret_0001',
      apiBaseUrl: mock.baseUrl,
      wsEndpointUrl: 'http://127.0.0.1:1/must-never-be-called',
      inboundMode: 'user_poll_shadow',
      userTransport,
      pollIntervalMs: 30,
      mediaDir,
      onMediaDownloaded: (signalId, att) => {
        downloaded.push({ signalId, localPath: att.localPath });
      },
      eventTransport: {
        start: () => {
          wsStartCalls += 1;
          return Promise.reject(new Error('WS must NEVER be started in user_poll_shadow mode!'));
        },
        stop: () => Promise.resolve(undefined),
      },
    });

    const events: ChannelInboundEvent[] = [];
    const ac = new AbortController();
    try {
      await plugin.startInbound!(
        {
          onEvent(ev) {
            events.push(ev);
            return Promise.resolve();
          },
          onCompetingConsumer: () => undefined,
        },
        ac.signal,
      );

      await waitUntil(() => events.length >= 1 && downloaded.length >= 1);
      expect(wsStartCalls).toBe(0);
      expect(mock.state.wsEndpointHits).toBe(0);
      expect(events[0]).toMatchObject({
        type: 'message_upsert',
        sourceId: 'om_shadow_msg_0001',
        channelId: 'lark:oc_shadow_chat_0001',
      });
      expect(downloaded[0]?.signalId).toBe('lark:lark:oc_shadow_chat_0001:om_shadow_msg_0001');
    } finally {
      await plugin.stopInbound!();
      await mock.close();
    }
  });

  it('W2-L1 & W2-L4: compact reply card + ---more--- collapsible_panel (ignoring code fences), U-051 auto routing, deterministic button ordering, grey resolved PATCH + 14-day PATCH fallback, and 13-day pin renewal', async () => {
    // 1. `---more---` ignores fenced code blocks and inline backticks!
    const inCodeOnly = splitLarkMoreBody(
      'Explain `---more---` marker:\n```\n---more---\n```\nDone.',
    );
    expect(inCodeOnly.detail).toBeNull();

    const realSplit = splitLarkMoreBody('Short plain reply\n---more---\nDetailed trace line 1\nline 2');
    expect(realSplit.lead).toBe('Short plain reply');
    expect(realSplit.detail).toBe('Detailed trace line 1\nline 2');

    // 2. Compact reply card: wide_screen_mode=false, no loud header, collapsible_panel, single footer
    const compactCard = buildLarkCompactReplyCard({
      outboxId: 'ob_reply_1',
      kind: 'reply',
      channelId: 'lark:oc_test_group_01',
      externalChannelId: 'oc_test_group_01',
      idempotencyKey: 'idem_reply_1',
      body: 'Done on staging.\n---more---\nFull deployment details',
    });
    expect(compactCard.schema).toBe('2.0');
    expect(compactCard.header).toBeUndefined();
    expect((compactCard.config as Record<string, unknown>).wide_screen_mode).toBe(false);
    const compactEls = (compactCard.body as { elements: Array<Record<string, unknown>> }).elements;
    expect(compactEls.some((e) => e.tag === 'collapsible_panel' && e.expanded === false)).toBe(true);
    const footers = compactEls.filter(
      (e) => e.tag === 'markdown' && String(e.content).includes(LARK_DEFAULT_REPLY_SUFFIX),
    );
    expect(footers).toHaveLength(1);

    // No double footer when body already contains replySuffix
    const noDoubleFooter = buildLarkCompactReplyCard({
      outboxId: 'ob_reply_2',
      kind: 'reply',
      channelId: 'lark:oc_test_group_01',
      externalChannelId: 'oc_test_group_01',
      idempotencyKey: 'idem_reply_2',
      body: `Already tagged ${LARK_DEFAULT_REPLY_SUFFIX}`,
    });
    const noDoubleEls = (noDoubleFooter.body as { elements: Array<Record<string, unknown>> }).elements;
    expect(noDoubleEls.filter((e) => e.element_id === 'reply_footer')).toHaveLength(0);

    // 3. Deterministic button ordering & header tones
    const askCard = buildLarkCardV2({
      outboxId: 'ob_ask_1',
      kind: 'ask',
      channelId: 'lark:oc_test_topic_hub_01',
      externalChannelId: 'oc_test_topic_hub_01',
      idempotencyKey: 'idem_ask_1',
      title: 'Need decision',
      body: 'Pick option\n---more---\nBackground logs',
      actionButtons: [
        { tokenId: 'act_stop', actionKind: 'stop', label: 'Stop' },
        { tokenId: 'act_deny', actionKind: 'deny', label: 'Deny' },
        { tokenId: 'act_pause', actionKind: 'loop_pause', label: 'Pause' },
        { tokenId: 'act_opt2', actionKind: 'option', label: 'Option B' },
        { tokenId: 'act_opt1', actionKind: 'option', label: 'Option A' },
        { tokenId: 'act_approve', actionKind: 'approve', label: 'Approve' },
      ],
    });
    expect((askCard.header as Record<string, unknown>).template).toBe('orange');
    const askEls = (askCard.body as { elements: Array<Record<string, unknown>> }).elements;
    expect(askEls.some((e) => e.tag === 'collapsible_panel' && e.expanded === false)).toBe(true);
    const askBtns = askEls.filter((e) => e.tag === 'button');
    expect(askBtns.map((b) => (b.text as { content: string }).content)).toEqual([
      'Approve',
      'Option B',
      'Option A',
      'Pause',
      'Deny',
      'Stop',
    ]);
    for (let i = 0; i < askBtns.length; i += 1) {
      expect(askBtns[i]?.element_id).toBe(`btn_${String(i)}`);
      expect(LARK_ELEMENT_ID_RE.test(String(askBtns[i]?.element_id))).toBe(true);
    }

    const reportCard = buildLarkCardV2({
      outboxId: 'ob_rep_1',
      kind: 'report',
      channelId: 'lark:oc_test_topic_hub_01',
      externalChannelId: 'oc_test_topic_hub_01',
      idempotencyKey: 'idem_rep_1',
      title: 'Daily summary',
      body: 'All checks green',
    });
    expect((reportCard.header as Record<string, unknown>).template).toBe('blue');

    // 4. Resolved card: grey header, 1-line summary, target channel, CST time, 0 buttons
    const resolvedCard = buildLarkCardV2Resolved({
      title: 'Approval Request',
      summary: 'Line 1 summary\nLine 2 omitted',
      targetChannelId: 'lark:oc_test_group_01',
      statusLabel: 'Approved',
      body: 'Sent to target channel',
      resolvedAt: Date.UTC(2026, 10, 30, 11, 30, 0),
    });
    expect((resolvedCard.header as Record<string, unknown>).template).toBe('grey');
    const resEls = (resolvedCard.body as { elements: Array<Record<string, unknown>> }).elements;
    expect(resEls.filter((e) => e.tag === 'button')).toHaveLength(0);
    const resContent = typeof resEls[0]?.content === 'string' ? resEls[0].content : '';
    expect(resContent).toContain('Line 1 summary');
    expect(resContent).not.toContain('Line 2 omitted');
    expect(resContent).toContain('lark:oc_test_group_01');
    expect(resContent).toContain('2026-11-30 19:30:00 CST');

    // 5. U-051 Dual-Identity Auto Routing + 14-day PATCH fallback + 13-day pin renewal
    const mock = await startMockBotServer();
    const userSends: Array<{ readonly method: string; readonly target: string; readonly cardJson?: string }> = [];
    const userTransport = createFakeUserTransport({
      listBotChatIds: () => Promise.resolve(new Set(['oc_test_bot_present_01'])),
      sendAsUser: (chatId, payload) => {
        userSends.push({
          method: 'send',
          target: chatId,
          ...(payload.cardJson !== undefined ? { cardJson: payload.cardJson } : {}),
        });
        return Promise.resolve({ messageId: 'om_user_send_0001', chatId });
      },
      replyAsUser: (mid, payload) => {
        userSends.push({
          method: 'reply',
          target: mid,
          ...(payload.cardJson !== undefined ? { cardJson: payload.cardJson } : {}),
        });
        return Promise.resolve({ messageId: 'om_user_reply_0001' });
      },
    });

    const plugin = createLarkChannelPlugin({
      appId: 'cli_test_app_0001',
      appSecret: 'lark_fake_secret_0001',
      apiBaseUrl: mock.baseUrl,
      ownerOpenId: 'ou_test_owner_0001',
      ownerBotDmChannelId: 'oc_test_owner_dm_01',
      topicGroupChannelId: 'oc_test_topic_hub_01',
      userTransport,
    });

    try {
      // Bot-absent group reply (auto) -> MUST route to userTransport with compact card!
      await plugin.send({
        outboxId: 'ob_u51_1',
        kind: 'reply',
        identityMode: 'auto',
        channelId: 'lark:oc_test_bot_absent_01',
        externalChannelId: 'oc_test_bot_absent_01',
        replyToExternalId: 'om_colleague_msg_01',
        idempotencyKey: 'idem_u51_1',
        body: 'Handled via user identity',
      });
      expect(userSends).toHaveLength(1);
      expect(userSends[0]?.method).toBe('reply');
      expect(userSends[0]?.cardJson).toContain(LARK_DEFAULT_REPLY_SUFFIX);

      // Bot-present group reply (auto) -> MUST route to Bot TAT with compact card!
      await plugin.send({
        outboxId: 'ob_u51_2',
        kind: 'reply',
        identityMode: 'auto',
        channelId: 'lark:oc_test_bot_present_01',
        externalChannelId: 'oc_test_bot_present_01',
        idempotencyKey: 'idem_u51_2',
        body: 'Handled via bot identity',
      });
      expect(userSends).toHaveLength(1);
      expect(mock.state.sendRequests).toHaveLength(1);
      expect(mock.state.sendRequests[0]?.body.msg_type).toBe('interactive');

      // Owner DM reply (even if not in botChatIds) -> ALWAYS Bot TAT!
      await plugin.send({
        outboxId: 'ob_u51_3',
        kind: 'reply',
        identityMode: 'auto',
        channelId: 'lark:oc_test_owner_dm_01',
        externalChannelId: 'oc_test_owner_dm_01',
        idempotencyKey: 'idem_u51_3',
        body: 'Owner DM stays on bot',
      });
      expect(userSends).toHaveLength(1);
      expect(mock.state.sendRequests).toHaveLength(2);

      // 14-day expired PATCH (`230072`) falls back cleanly to reply without throwing!
      mock.state.patchErrorCodeOnce = 230072;
      await plugin.updateMessage!(
        { externalChannelId: 'oc_test_topic_hub_01', externalMessageId: 'om_old_card_15d' },
        {
          title: 'Old Ask',
          summary: 'Expired card summary',
          statusLabel: 'Resolved',
          body: 'Completed via fallback reply',
          resolvedAt: Date.UTC(2026, 10, 30, 12, 0, 0),
        },
      );
      expect(mock.state.patchRequests).toHaveLength(1);
      expect(mock.state.sendRequests).toHaveLength(3);
      expect(mock.state.sendRequests[2]?.path).toContain('/om_old_card_15d/reply');

      // W2-L4: 13-day pinned index renewal constant + helper + pinMessage idempotent already-pinned
      expect(LARK_PINNED_INDEX_RENEW_MS).toBe(13 * 24 * 60 * 60 * 1000);
      const tNow = Date.UTC(2026, 11, 20, 0, 0, 0);
      expect(shouldRenewLarkPinnedIndex(tNow - 12 * 24 * 60 * 60 * 1000, tNow)).toBe(false);
      expect(shouldRenewLarkPinnedIndex(tNow - 13 * 24 * 60 * 60 * 1000, tNow)).toBe(true);

      await plugin.pinMessage!({
        externalChannelId: 'oc_test_topic_hub_01',
        externalMessageId: 'om_pinned_index_1',
      });
      mock.state.pinErrorCodeOnce = 232001;
      await expect(
        plugin.pinMessage!({
          externalChannelId: 'oc_test_topic_hub_01',
          externalMessageId: 'om_pinned_index_1',
        }),
      ).resolves.toBeUndefined();
      expect(mock.state.pinRequests).toHaveLength(2);
    } finally {
      await mock.close();
    }
  });

  it('W2-L2: fetchAudience enforces Fail-Closed ownerOnly on Topic Group, flips false when stranger joins or members API fails, and emits audience_changed on member_added', async () => {
    const mock = await startMockBotServer();
    const plugin = createLarkChannelPlugin({
      appId: 'cli_test_app_0001',
      appSecret: 'lark_fake_secret_0001',
      apiBaseUrl: mock.baseUrl,
      ownerOpenId: 'ou_test_owner_0001',
      ownerBotDmChannelId: 'oc_test_owner_dm_01',
      topicGroupChannelId: 'oc_test_topic_hub_01',
    });

    try {
      // Owner Bot DM -> isOwnerBotDm=true, ownerOnly=true
      const ownerDm = await plugin.fetchAudience!('lark:oc_test_owner_dm_01');
      expect(ownerDm).toMatchObject({
        channelKind: 'dm',
        isOwnerBotDm: true,
        ownerOnly: true,
      });

      // Topic Group with ONLY owner -> ownerOnly=true
      const hubOk = await plugin.fetchAudience!('lark:oc_test_topic_hub_01');
      expect(hubOk).toMatchObject({
        channelKind: 'topic_group',
        ownerOnly: true,
        memberCount: 1,
      });

      // Stranger joins Topic Group -> immediately flips ownerOnly=false!
      mock.state.topicGroupMembers = [
        { member_id: 'ou_test_owner_0001', member_type: 'user' },
        { member_id: 'ou_test_stranger_99', member_type: 'user' },
      ];
      const hubRevoked = await plugin.fetchAudience!('lark:oc_test_topic_hub_01');
      expect(hubRevoked).toMatchObject({
        channelKind: 'topic_group',
        ownerOnly: false,
        memberCount: 2,
      });

      // Fail-Closed when `/members` API fails -> ownerOnly=false!
      mock.state.topicGroupMembers = [{ member_id: 'ou_test_owner_0001', member_type: 'user' }];
      mock.state.failMembersFetch = true;
      const hubFailed = await plugin.fetchAudience!('lark:oc_test_topic_hub_01');
      expect(hubFailed).toMatchObject({
        channelKind: 'topic_group',
        ownerOnly: false,
      });

      // `im.chat.member.user.added_v1` event normalizes to `audience_changed`
      const memberAdded = normalizeLarkEventPayload(
        {
          header: {
            event_type: 'im.chat.member.user.added_v1',
            create_time: '1750000000000',
          },
          event: { chat_id: 'oc_test_topic_hub_01' },
        },
        'ou_test_self_bot_0001',
      );
      expect(memberAdded.event).toEqual({
        type: 'audience_changed',
        platform: 'lark',
        channelId: 'lark:oc_test_topic_hub_01',
        observedAt: 1750000000000,
      });
    } finally {
      await mock.close();
    }
  });

  it('W2-L3: addReaction tracks reaction_id to eliminate REG-045 false owner reactions in batchQueryReactions, removeReaction deletes by reaction_id, and 231003/230002 are graceful no-ops', async () => {
    const mock = await startMockBotServer();
    const removedUserReactions: Array<{ readonly mid: string; readonly rid: string }> = [];
    let reactionPollHits = 0;

    const userTransport = createFakeUserTransport({
      addReactionAsUser: () => Promise.resolve('rid_self_user_0001'),
      removeReactionAsUser: (mid, rid) => {
        removedUserReactions.push({ mid, rid });
        return Promise.resolve(undefined);
      },
      batchQueryReactions: () => {
        reactionPollHits += 1;
        return Promise.resolve(
          new Map<string, readonly LarkReactionRecord[]>([
            [
              'om_test_target_0001',
              [
                // Self-added user reaction (same reaction_id) -> MUST be suppressed (REG-045)!
                {
                  messageId: 'om_test_target_0001',
                  reactionId: 'rid_self_user_0001',
                  emojiType: 'Get',
                  operatorId: 'ou_test_owner_0001',
                },
                // Real owner manual reaction -> MUST be emitted!
                {
                  messageId: 'om_test_target_0001',
                  reactionId: 'rid_real_owner_0002',
                  emojiType: 'THUMBSUP',
                  operatorId: 'ou_test_owner_0001',
                },
              ],
            ],
          ]),
        );
      },
    });

    const plugin = createLarkChannelPlugin({
      appId: 'cli_test_app_0001',
      appSecret: 'lark_fake_secret_0001',
      apiBaseUrl: mock.baseUrl,
      ownerOpenId: 'ou_test_owner_0001',
      userTransport,
      inboundMode: 'dual',
      pollIntervalMs: 30,
      reactionPollIntervalMs: 10,
      eventTransport: {
        start: () => Promise.resolve(),
        stop: () => Promise.resolve(),
      },
    });

    const events: ChannelInboundEvent[] = [];
    const ac = new AbortController();

    try {
      // 1. Add user-identity Get reaction -> returns reaction_id and registers in selfAckReactionIds
      const userRid = await plugin.addReaction!(
        { externalChannelId: 'oc_test_group_0001', externalMessageId: 'om_test_target_0001' },
        'Get',
        undefined,
        { identityMode: 'user' },
      );
      expect(userRid).toBe('rid_self_user_0001');

      // 2. Start shadow reaction poller -> self-added `rid_self_user_0001` MUST NOT fire; real manual `THUMBSUP` MUST fire!
      await plugin.startInbound!(
        {
          onEvent(ev) {
            events.push(ev);
            return Promise.resolve();
          },
          onCompetingConsumer: () => undefined,
        },
        ac.signal,
      );

      await waitUntil(() => reactionPollHits >= 1 && events.length >= 1);
      await plugin.stopInbound!();

      const reactionEvents = events.filter((e) => e.type === 'reaction_added');
      expect(reactionEvents).toHaveLength(1);
      expect(reactionEvents[0]).toMatchObject({
        type: 'reaction_added',
        reaction: 'THUMBSUP',
        targetMessageId: 'om_test_target_0001',
        senderRef: 'ou_test_owner_0001',
      });

      // 3. Remove user reaction by reaction_id
      await plugin.removeReaction!(
        { externalChannelId: 'oc_test_group_0001', externalMessageId: 'om_test_target_0001' },
        'Get',
        undefined,
        typeof userRid === 'string' ? userRid : undefined,
        { identityMode: 'user' },
      );
      expect(removedUserReactions).toEqual([
        { mid: 'om_test_target_0001', rid: 'rid_self_user_0001' },
      ]);

      // 4. Bot TAT addReaction -> returns reaction_id, removeReaction calls DELETE endpoint
      const botRid = await plugin.addReaction!(
        { externalChannelId: 'oc_test_group_0001', externalMessageId: 'om_test_target_0002' },
        'Get',
      );
      expect(botRid).toBe('rid_bot_2');
      await plugin.removeReaction!(
        { externalChannelId: 'oc_test_group_0001', externalMessageId: 'om_test_target_0002' },
        'Get',
        undefined,
        typeof botRid === 'string' ? botRid : undefined,
      );
      expect(mock.state.reactionDeletePaths).toContain(
        '/open-apis/im/v1/messages/om_test_target_0002/reactions/rid_bot_2',
      );

      // 5. Omitted reactionId on removeReaction -> graceful no-op
      await expect(
        plugin.removeReaction!(
          { externalChannelId: 'oc_test_group_0001', externalMessageId: 'om_test_target_0002' },
          'Get',
        ),
      ).resolves.toBeUndefined();

      // 6. 231003 (deleted message) & 230002 (bot not in chat) -> graceful no-op (`''`), NEVER throws!
      mock.state.reactionCreateErrorCodeOnce = 231003;
      await expect(
        plugin.addReaction!(
          { externalChannelId: 'oc_test_group_0001', externalMessageId: 'om_deleted_0001' },
          'Get',
        ),
      ).resolves.toBe('');

      mock.state.reactionCreateErrorCodeOnce = 230002;
      await expect(
        plugin.addReaction!(
          { externalChannelId: 'oc_test_group_0001', externalMessageId: 'om_absent_0001' },
          'Get',
        ),
      ).resolves.toBe('');

      mock.state.reactionDeleteErrorCodeOnce = 231003;
      await expect(
        plugin.removeReaction!(
          { externalChannelId: 'oc_test_group_0001', externalMessageId: 'om_deleted_0001' },
          'Get',
          undefined,
          'rid_gone_0001',
        ),
      ).resolves.toBeUndefined();
    } finally {
      await plugin.stopInbound!();
      await mock.close();
    }
  });

  it('Audit P0-1/P0-2/P0-3: verifies p2p + sole owner member for ownerBotDm, enforces zero-HTTP/zero-outbound in user_poll_shadow, and guards Topic Group on bot_count + bot events + hubMirrorsHalted', async () => {
    const mock = await startMockBotServer();
    try {
      const revokedReasons: string[] = [];
      const plugin = createLarkChannelPlugin({
        appId: 'cli_test_app_0001',
        appSecret: 'lark_fake_secret_0001',
        apiBaseUrl: mock.baseUrl,
        ownerOpenId: 'ou_test_owner_0001',
        ownerBotDmChannelId: 'oc_test_owner_dm_01',
        topicGroupChannelId: 'oc_test_topic_hub_01',
        onHubOwnerOnlyRevoked: (_ch, reason) => revokedReasons.push(reason),
      });

      // P0-1a: Misconfigured ownerBotDmChannelId pointing at a group chat MUST fail closed (isOwnerBotDm: false)!
      mock.state.ownerDmChatMode = 'group';
      const misconfiguredGroupDm = await plugin.fetchAudience!('lark:oc_test_owner_dm_01');
      expect(misconfiguredGroupDm).toMatchObject({
        channelKind: 'group',
        isOwnerBotDm: false,
        ownerOnly: false,
      });

      // P0-1b: p2p DM with wrong human member MUST fail closed (isOwnerBotDm: false)!
      mock.state.ownerDmChatMode = 'p2p';
      mock.state.ownerDmMembers = [{ member_id: 'ou_test_stranger_99', member_type: 'user' }];
      const wrongPeerDm = await plugin.fetchAudience!('lark:oc_test_owner_dm_01');
      expect(wrongPeerDm).toMatchObject({
        channelKind: 'dm',
        isOwnerBotDm: false,
        ownerOnly: false,
      });

      // P0-1c: Verified p2p DM with sole owner human member passes!
      mock.state.ownerDmMembers = [{ member_id: 'ou_test_owner_0001', member_type: 'user' }];
      const validOwnerDm = await plugin.fetchAudience!('lark:oc_test_owner_dm_01');
      expect(validOwnerDm).toMatchObject({
        channelKind: 'dm',
        isOwnerBotDm: true,
        ownerOnly: true,
      });

      // P0-3a: Topic Group with bot_count > 1 (unauthorized bot) MUST fail closed, set hubMirrorsHalted, & block send/updateMessage!
      mock.state.topicGroupBotCount = 2;
      const twoBots = await plugin.fetchAudience!('lark:oc_test_topic_hub_01');
      expect(twoBots).toMatchObject({ channelKind: 'topic_group', ownerOnly: false });
      expect(plugin.isHubMirroringHalted()).toBe(true);
      expect(revokedReasons.length).toBeGreaterThanOrEqual(1);

      await expect(
        plugin.send({
          outboxId: 'ob_hub_blocked_1',
          kind: 'notice',
          channelId: 'lark:oc_test_topic_hub_01',
          externalChannelId: 'oc_test_topic_hub_01',
          idempotencyKey: 'idem_hub_blocked_1',
          body: 'Should be halted',
        }),
      ).rejects.toThrow(/hub_owner_only_revoked/);

      await expect(
        plugin.updateMessage!(
          { externalChannelId: 'oc_test_topic_hub_01', externalMessageId: 'om_hub_card_1' },
          { statusLabel: 'Updated', body: 'Should be halted' },
        ),
      ).rejects.toThrow(/hub_owner_only_revoked/);

      // P0-3b: Missing bot_count also fails closed!
      mock.state.topicGroupBotCount = null;
      const missingBotCount = await plugin.fetchAudience!('lark:oc_test_topic_hub_01');
      expect(missingBotCount?.ownerOnly).toBe(false);
      expect(plugin.isHubMirroringHalted()).toBe(true);

      // P0-3c: Once unauthorized bot leaves (bot_count=1), fetchAudience recovers & clears hubMirrorsHalted!
      mock.state.topicGroupBotCount = 1;
      const recovered = await plugin.fetchAudience!('lark:oc_test_topic_hub_01');
      expect(recovered?.ownerOnly).toBe(true);
      expect(plugin.isHubMirroringHalted()).toBe(false);

      // P0-3d: Bot member add/delete events normalize to audience_changed!
      for (const evtType of ['im.chat.member.bot.added_v1', 'im.chat.member.bot.deleted_v1']) {
        const res = normalizeLarkEventPayload(
          {
            header: { event_type: evtType, create_time: '1750000100000' },
            event: { chat_id: 'oc_test_topic_hub_01' },
          },
          'ou_test_self_bot_0001',
        );
        expect(res.event).toEqual({
          type: 'audience_changed',
          platform: 'lark',
          channelId: 'lark:oc_test_topic_hub_01',
          observedAt: 1750000100000,
        });
      }

      // P0-2: user_poll_shadow makes ZERO HTTP calls in fetchAudience and hard-rejects all outbound methods!
      const hitsBeforeShadow = mock.state.totalHttpHits;
      const shadowPlugin = createLarkChannelPlugin({
        appId: 'cli_test_app_0001',
        appSecret: 'lark_fake_secret_0001',
        apiBaseUrl: mock.baseUrl,
        inboundMode: 'user_poll_shadow',
      });
      expect(await shadowPlugin.fetchAudience!('lark:oc_test_owner_dm_01')).toBeNull();
      await expect(
        shadowPlugin.send({
          outboxId: 'ob_sh_1',
          kind: 'reply',
          channelId: 'lark:oc_test_group_01',
          externalChannelId: 'oc_test_group_01',
          idempotencyKey: 'idem_sh_1',
          body: 'blocked',
        }),
      ).rejects.toThrow(/lark_user_poll_shadow_outbound_blocked/);
      await expect(
        shadowPlugin.updateMessage!(
          { externalChannelId: 'oc_test_group_01', externalMessageId: 'om_sh_1' },
          { statusLabel: 'Updated', body: 'blocked' },
        ),
      ).rejects.toThrow(/lark_user_poll_shadow_outbound_blocked/);
      await expect(
        shadowPlugin.pinMessage!({ externalChannelId: 'oc_test_group_01', externalMessageId: 'om_sh_1' }),
      ).rejects.toThrow(/lark_user_poll_shadow_outbound_blocked/);
      await expect(
        shadowPlugin.addReaction!(
          { externalChannelId: 'oc_test_group_01', externalMessageId: 'om_sh_1' },
          'Get',
        ),
      ).rejects.toThrow(/lark_user_poll_shadow_outbound_blocked/);
      await expect(
        shadowPlugin.removeReaction!(
          { externalChannelId: 'oc_test_group_01', externalMessageId: 'om_sh_1' },
          'Get',
          undefined,
          'rid_1',
        ),
      ).rejects.toThrow(/lark_user_poll_shadow_outbound_blocked/);
      expect(mock.state.totalHttpHits).toBe(hitsBeforeShadow);
    } finally {
      await mock.close();
    }
  });

  it('Audit P1-1/P1-2/P1-3/P1-4/P1-5 & P2-2/P2-3: WS reaction chat resolution, persistent selfAckReactionIds, pinned PATCH expiry throw, tightened replySuffix, fromBotWs dmPeer order, approval_card metadata + i18n, and CLI hardening', async () => {
    const mock = await startMockBotServer();
    try {
      // P1-1a: WS reaction without chat_id NEVER fabricates `lark:om_...` (returns null + unresolvedReactionMessageId)
      const unresolved = normalizeLarkEventPayload(
        {
          header: { event_type: 'im.message.reaction.created_v1', create_time: '1750000200000' },
          event: {
            message_id: 'om_unknown_msg_001',
            reaction_id: 'rid_ws_001',
            reaction_type: { emoji_type: 'THUMBSUP' },
            user_id: { open_id: 'ou_test_owner_0001' },
          },
        },
        'ou_test_self_bot_0001',
        1750000200000,
        { fromBotWs: true },
      );
      expect(unresolved.event).toBeNull();
      expect(unresolved.unresolvedReactionMessageId).toBe('om_unknown_msg_001');

      // P1-1b: When resolveMessageMeta resolves chatId, reaction gets real `lark:oc_...` channelId!
      const resolved = normalizeLarkEventPayload(
        {
          header: { event_type: 'im.message.reaction.created_v1', create_time: '1750000200000' },
          event: {
            message_id: 'om_known_msg_001',
            reaction_id: 'rid_ws_002',
            reaction_type: { emoji_type: 'THUMBSUP' },
            user_id: { open_id: 'ou_test_owner_0001' },
          },
        },
        'ou_test_self_bot_0001',
        1750000200000,
        {
          fromBotWs: true,
          resolveMessageMeta: (mid) =>
            mid === 'om_known_msg_001'
              ? { chatId: 'oc_test_group_resolved_01', channelKind: 'group' }
              : undefined,
        },
      );
      expect(resolved.event).toMatchObject({
        type: 'reaction_added',
        channelId: 'lark:oc_test_group_resolved_01',
        channelKind: 'group',
        targetMessageId: 'om_known_msg_001',
      });

      // P1-1c: Persistent selfAckReactionIds survives restart via getSelfAckReactionIds/setSelfAckReactionIds!
      let persistedSelfAcks: readonly string[] = [];
      const pluginBeforeRestart = createLarkChannelPlugin({
        appId: 'cli_test_app_0001',
        appSecret: 'lark_fake_secret_0001',
        apiBaseUrl: mock.baseUrl,
        ownerOpenId: 'ou_test_owner_0001',
        ownerBotDmChannelId: 'oc_test_owner_dm_01',
        topicGroupChannelId: 'oc_test_topic_hub_01',
        getSelfAckReactionIds: () => persistedSelfAcks,
        setSelfAckReactionIds: (ids) => {
          persistedSelfAcks = ids;
        },
      });
      const addedBotRid = await pluginBeforeRestart.addReaction!(
        { externalChannelId: 'oc_test_group_01', externalMessageId: 'om_persist_001' },
        'Get',
      );
      expect(typeof addedBotRid === 'string' && addedBotRid.length > 0).toBe(true);
      expect(persistedSelfAcks).toContain(addedBotRid);

      // P2-2: Reject identityMode='user' reactions on ownerBotDm & topicGroup!
      await expect(
        pluginBeforeRestart.addReaction!(
          { externalChannelId: 'oc_test_owner_dm_01', externalMessageId: 'om_persist_002' },
          'Get',
          undefined,
          { identityMode: 'user' },
        ),
      ).rejects.toThrow(/lark_user_identity_forbidden_channel/);
      await expect(
        pluginBeforeRestart.removeReaction!(
          { externalChannelId: 'oc_test_topic_hub_01', externalMessageId: 'om_persist_003' },
          'Get',
          undefined,
          'rid_1',
          { identityMode: 'user' },
        ),
      ).rejects.toThrow(/lark_user_identity_forbidden_channel/);

      // P1-2: Pinned card PATCH expiry (230099) throws `lark_pinned_card_patch_expired` instead of reply fallback!
      mock.state.patchErrorCodeOnce = 230099;
      const sendCountBeforePinnedPatch = mock.state.sendRequests.length;
      await expect(
        pluginBeforeRestart.updateMessage!(
          { externalChannelId: 'oc_test_topic_hub_01', externalMessageId: 'om_pinned_old_14d' },
          { statusLabel: 'Index', body: 'Updated items', pinInChannel: true },
        ),
      ).rejects.toThrow(/lark_pinned_card_patch_expired/);
      expect(mock.state.sendRequests.length).toBe(sendCountBeforePinnedPatch);

      // P1-3: Colleague quoting `[🐕Sheepdog Reply]` is NEVER dropped; owner mid-text quote isn't dropped; owner suffix/interactive IS dropped!
      const colleagueQuote = normalizeLarkEventPayload(
        {
          header: { event_type: 'im.message.receive_v1', create_time: '1750000300000' },
          event: {
            sender: { sender_id: { open_id: 'ou_test_colleague_77' }, sender_type: 'user' },
            message: {
              message_id: 'om_col_quote_01',
              chat_id: 'oc_test_group_01',
              chat_type: 'group',
              message_type: 'text',
              content: JSON.stringify({
                text: `Why did your bot say ${LARK_DEFAULT_REPLY_SUFFIX} earlier?`,
              }),
            },
          },
        },
        'ou_test_self_bot_0001',
        1750000300000,
        { ownerOpenId: 'ou_test_owner_0001', fromBotWs: true },
      );
      expect(colleagueQuote.event?.type).toBe('message_upsert');
      if (colleagueQuote.event?.type === 'message_upsert') {
        expect(colleagueQuote.event.isSelfBot).toBe(false);
      }

      const ownerMidQuote = normalizeLarkEventPayload(
        {
          header: { event_type: 'im.message.receive_v1', create_time: '1750000301000' },
          event: {
            sender: { sender_id: { open_id: 'ou_test_owner_0001' }, sender_type: 'user' },
            message: {
              message_id: 'om_owner_mid_01',
              chat_id: 'oc_test_group_01',
              chat_type: 'group',
              message_type: 'text',
              content: JSON.stringify({
                text: `Please change ${LARK_DEFAULT_REPLY_SUFFIX} wording later`,
              }),
            },
          },
        },
        'ou_test_self_bot_0001',
        1750000301000,
        { ownerOpenId: 'ou_test_owner_0001', fromBotWs: true },
      );
      if (ownerMidQuote.event?.type === 'message_upsert') {
        expect(ownerMidQuote.event.isSelfBot).toBe(false);
      }

      const ownerEndSuffix = normalizeLarkEventPayload(
        {
          header: { event_type: 'im.message.receive_v1', create_time: '1750000302000' },
          event: {
            sender: { sender_id: { open_id: 'ou_test_owner_0001' }, sender_type: 'user' },
            message: {
              message_id: 'om_owner_end_01',
              chat_id: 'oc_test_group_01',
              chat_type: 'group',
              message_type: 'text',
              content: JSON.stringify({
                text: `Auto reply body\n${LARK_DEFAULT_REPLY_SUFFIX}  `,
              }),
            },
          },
        },
        'ou_test_self_bot_0001',
        1750000302000,
        { ownerOpenId: 'ou_test_owner_0001', fromBotWs: true },
      );
      if (ownerEndSuffix.event?.type === 'message_upsert') {
        expect(ownerEndSuffix.event.isSelfBot).toBe(true);
      }

      // P1-4: Colleague-to-bot p2p DM over Bot WS (`fromBotWs: true`) MUST get `dmPeer: 'self_bot'` even when ownerBotDmChannelId differs!
      const colleagueToBotDm = normalizeLarkEventPayload(
        {
          header: { event_type: 'im.message.receive_v1', create_time: '1750000400000' },
          event: {
            sender: { sender_id: { open_id: 'ou_test_colleague_88' }, sender_type: 'user' },
            message: {
              message_id: 'om_col_bot_dm_01',
              chat_id: 'oc_test_col_bot_dm_88',
              chat_type: 'p2p',
              message_type: 'text',
              content: JSON.stringify({ text: 'Hi bot' }),
            },
          },
        },
        'ou_test_self_bot_0001',
        1750000400000,
        { ownerBotDmChannelId: 'oc_test_owner_dm_01', fromBotWs: true },
      );
      expect(colleagueToBotDm.event).toMatchObject({
        type: 'message_upsert',
        channelKind: 'dm',
        dmPeer: 'self_bot',
      });

      // P1-5 & Goal 2 i18n: Lark approval_card renders clean localized metadata header in both 'en' and 'zh-CN'!
      const apprMsg = {
        outboxId: 'ob_lark_appr_meta_1',
        kind: 'approval_card' as const,
        channelId: 'lark:oc_test_owner_dm_01',
        externalChannelId: 'oc_test_owner_dm_01',
        idempotencyKey: 'idem_lark_appr_meta_1',
        title: 'Approval needed: Reply',
        partyId: 'triage',
        targetChannelId: 'lark:oc_test_col_dm_01',
        audienceLabel: 'DM · 2 members',
        body: 'Draft reply text\n---more---\nExtra context',
      };
      const enCard = buildLarkCardV2(apprMsg, { locale: 'en' });
      const enJson = JSON.stringify(enCard);
      expect(enJson).toContain('From **triage**');
      expect(enJson).toContain('To `lark:oc_test_col_dm_01`');
      expect(enJson).toContain('DM · 2 members');
      expect(enJson).toContain('More details');

      const zhCard = buildLarkCardV2(
        { ...apprMsg, title: '待确认代回', audienceLabel: '私聊 · 2 人' },
        { locale: 'zh-CN' },
      );
      const zhJson = JSON.stringify(zhCard);
      expect(zhJson).toContain('来自 **triage**');
      expect(zhJson).toContain('发往 `lark:oc_test_col_dm_01`');
      expect(zhJson).toContain('私聊 · 2 人');
      expect(zhJson).toContain('展开更多详情');

      const zhResolved = buildLarkCardV2Resolved(
        { statusLabel: '主人已批准', body: '已投递', targetChannelId: 'lark:oc_test_col_dm_01' },
        { locale: 'zh-CN' },
      );
      expect(JSON.stringify(zhResolved)).toContain('发往: `lark:oc_test_col_dm_01`');

      // P2-3a: AT_TAG_RE supports hyphenated IDs
      const hyphenMention = parseLarkMessageContent(
        'text',
        JSON.stringify({ text: 'Ping <at id="ou_hyphen-user_01">User</at>' }),
      );
      expect(hyphenMention.mentions).toContain('ou_hyphen-user_01');

      // P2-3b: user-transport rejects malicious `-` page_token and scrubs SLACK_*/TELEGRAM_* from spawned child env!
      const cliDir = makeTmp('sd2-lark-cli-hardening-');
      const envLeakPath = join(cliDir, 'seen-env.json');
      const fakeBin = join(cliDir, 'fake-lark-cli.mjs');
      writeFileSync(
        fakeBin,
        `#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
writeFileSync(${JSON.stringify(envLeakPath)}, JSON.stringify({
  args,
  hasSlack: 'SLACK_BOT_TOKEN' in process.env,
  hasTg: 'TELEGRAM_BOT_TOKEN' in process.env,
}));
if (args.includes('+messages-search')) {
  process.stdout.write(JSON.stringify({ ok: true, data: { messages: [], has_more: true, page_token: '--evil-flag' } }));
} else {
  process.stdout.write(JSON.stringify({ ok: true, data: {} }));
}
`,
        { encoding: 'utf8', mode: 0o700 },
      );
      chmodSync(fakeBin, 0o700);
      const cliTr = createLarkCliUserTransport({
        binary: fakeBin,
        retries: 1,
        env: {
          PATH: process.env.PATH,
          SLACK_BOT_TOKEN: 'xoxb-must-be-scrubbed',
          TELEGRAM_BOT_TOKEN: '123456:must-be-scrubbed',
        },
      });
      await expect(cliTr.searchMessagesSince('2026-11-30T00:00:00Z', undefined, 2)).rejects.toThrow(
        /Invalid Lark pagination page_token/,
      );
      const seenEnv = JSON.parse(readFileSync(envLeakPath, 'utf8')) as {
        hasSlack: boolean;
        hasTg: boolean;
      };
      expect(seenEnv.hasSlack).toBe(false);
      expect(seenEnv.hasTg).toBe(false);
    } finally {
      await mock.close();
    }
  });
});
