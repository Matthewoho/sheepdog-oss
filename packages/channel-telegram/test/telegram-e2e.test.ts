import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ChannelDeliveryError, type ChannelInboundEvent } from '@sheepdog/channel';
import { ChannelInboundSpool, SecretRedactor } from '@sheepdog/channel/runtime';
import { afterEach, describe, expect, it } from 'vitest';
import {
  TELEGRAM_ALLOWED_UPDATES,
  TELEGRAM_CAPABILITIES,
  TELEGRAM_MAX_CALLBACK_BYTES,
  createTelegramChannelPlugin,
  normalizeTelegramUpdate,
  normalizeTelegramUpdates,
} from '../src/index.js';

async function waitUntil(pred: () => boolean | Promise<boolean>, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await pred()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`waitUntil timed out after ${String(timeoutMs)}ms`);
}

interface MockTelegramState {
  webhookUrl: string;
  conflictOnGetUpdates: boolean;
  conflict409SentCount: number;
  updatesQueue: Array<Record<string, unknown>>;
  getUpdatesRequests: Array<Record<string, unknown>>;
  sendMessageRequests: Array<Record<string, unknown>>;
  editRequests: Array<Record<string, unknown>>;
  answeredCallbackIds: string[];
  returnNotModifiedOnEdit: boolean;
  return500OnSend: boolean;
}

async function startMockTelegramServer(botToken: string): Promise<{
  readonly baseUrl: string;
  readonly state: MockTelegramState;
  readonly close: () => Promise<void>;
}> {
  const state: MockTelegramState = {
    webhookUrl: '',
    conflictOnGetUpdates: false,
    conflict409SentCount: 0,
    updatesQueue: [],
    getUpdatesRequests: [],
    sendMessageRequests: [],
    editRequests: [],
    answeredCallbackIds: [],
    returnNotModifiedOnEdit: false,
    return500OnSend: false,
  };

  let nextMsgId = 500;
  const readJson = (req: IncomingMessage): Promise<Record<string, unknown>> =>
    new Promise((res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        try {
          const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          res(parsed !== null && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {});
        } catch {
          res({});
        }
      });
    });

  const prefix = `/bot${botToken}/`;
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      const url = req.url ?? '';
      const reply = (status: number, obj: Record<string, unknown>): void => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(obj));
      };
      if (!url.startsWith(prefix)) {
        reply(401, { ok: false, description: 'Unauthorized' });
        return;
      }
      const method = url.slice(prefix.length).split('?')[0] ?? '';
      const body = await readJson(req);

      if (method === 'getMe') {
        reply(200, { ok: true, result: { id: 999001, is_bot: true, username: 'sd2_test_bot' } });
        return;
      }
      if (method === 'getWebhookInfo') {
        reply(200, { ok: true, result: { url: state.webhookUrl } });
        return;
      }
      if (method === 'getUpdates') {
        state.getUpdatesRequests.push(body);
        if (state.conflictOnGetUpdates) {
          state.conflict409SentCount += 1;
          reply(409, { ok: false, error_code: 409, description: 'Conflict: terminated by other getUpdates request' });
          return;
        }
        const offset = typeof body.offset === 'number' ? body.offset : 0;
        const batch = state.updatesQueue.filter(
          (u) => typeof u.update_id === 'number' && u.update_id >= offset,
        );
        reply(200, { ok: true, result: batch });
        return;
      }
      if (method === 'answerCallbackQuery') {
        if (typeof body.callback_query_id === 'string') {
          state.answeredCallbackIds.push(body.callback_query_id);
        }
        reply(200, { ok: true, result: true });
        return;
      }
      if (method === 'sendMessage') {
        state.sendMessageRequests.push(body);
        if (state.return500OnSend) {
          state.return500OnSend = false;
          reply(500, {
            ok: false,
            description: `Upstream error for https://api.telegram.org/bot${botToken}/sendMessage`,
          });
          return;
        }
        nextMsgId += 1;
        reply(200, {
          ok: true,
          result: {
            message_id: nextMsgId,
            chat: { id: Number(body.chat_id), type: 'private' },
          },
        });
        return;
      }
      if (method === 'editMessageText') {
        state.editRequests.push(body);
        if (state.returnNotModifiedOnEdit) {
          reply(400, { ok: false, error_code: 400, description: 'Bad Request: message is not modified' });
          return;
        }
        reply(200, { ok: true, result: { message_id: body.message_id } });
        return;
      }
      if (method === 'getChat') {
        const cid = String(body.chat_id);
        if (cid === '10001') {
          reply(200, { ok: true, result: { id: 10001, type: 'private' } });
          return;
        }
        if (cid === '20002') {
          reply(200, { ok: true, result: { id: 20002, type: 'private' } });
          return;
        }
        if (cid === '-100777888') {
          reply(200, { ok: true, result: { id: -100777888, type: 'supergroup', is_forum: true } });
          return;
        }
        reply(200, { ok: true, result: { id: Number(cid), type: 'group' } });
        return;
      }
      if (method === 'getChatMemberCount') {
        reply(200, { ok: true, result: 27 });
        return;
      }
      reply(404, { ok: false, description: `Unknown method ${method}` });
    })();
  });

  let port = 0;
  await new Promise<void>((r) => {
    server.listen(0, '127.0.0.1', () => {
      port = (server.address() as AddressInfo).port;
      r();
    });
  });

  return {
    baseUrl: `http://127.0.0.1:${String(port)}`,
    state,
    close: () => new Promise<void>((r) => server.close(() => r())),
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

describe('Spec 006 Wave 2 C8: @sheepdog/channel-telegram E2E', () => {
  it('enforces Spool-Before-Offset (M15b), active-webhook halt, and cross-chat message_id isolation (P1-1)', async () => {
    const botToken = '123456789:AAFakeSecretTelegramToken_9876543210';
    const mock = await startMockTelegramServer(botToken);
    const dataDir = makeTmp('sd2-tg-spool-');
    const offsetPath = join(dataDir, 'tg.offset');
    const spool = new ChannelInboundSpool({ dataDir });
    const plugin = createTelegramChannelPlugin({
      botToken,
      apiBaseUrl: mock.baseUrl,
      offsetFilePath: offsetPath,
      internalUserIds: ['10001'],
      pollTimeoutSec: 1,
    });

    try {
      expect(TELEGRAM_CAPABILITIES.supportsRedact).toBe(true);
      expect(TELEGRAM_ALLOWED_UPDATES).toContain('deleted_business_messages');
      expect(TELEGRAM_CAPABILITIES.idempotencyWindowMs).toBe(0);
      expect(TELEGRAM_CAPABILITIES.maxCallbackBytes).toBe(TELEGRAM_MAX_CALLBACK_BYTES);

      // Active webhook MUST be rejected immediately on probe & startInbound (competing consumer!)
      mock.state.webhookUrl = 'https://other-bot.example/webhook';
      const badProbe = await plugin.probe();
      expect(badProbe.ok).toBe(false);
      expect(badProbe.competingConsumerDetected).toBe(true);
      let webhookHaltCalled = false;
      await plugin.startInbound!(
        {
          onEvent: () => Promise.resolve(),
          onCompetingConsumer() {
            webhookHaltCalled = true;
          },
        },
        new AbortController().signal,
      );
      expect(webhookHaltCalled).toBe(true);
      expect(mock.state.getUpdatesRequests).toHaveLength(0);

      // Clear webhook -> Spool-Before-Offset crash test (M15b)
      mock.state.webhookUrl = '';
      mock.state.updatesQueue.push(
        {
          update_id: 700,
          message: {
            message_id: 11,
            chat: { id: 10001, type: 'private' },
            from: { id: 10001, is_bot: false },
            date: 1750000000,
            text: 'Check status',
          },
        },
        {
          update_id: 701,
          callback_query: {
            id: 'cbq_1',
            from: { id: 10001, is_bot: false },
            data: 'act_0123456789abcdef0123456789abcdef',
            message: { message_id: 501, chat: { id: 10001, type: 'private' } },
          },
        },
      );

      let failOnce = true;
      const events: ChannelInboundEvent[] = [];
      const ac = new AbortController();
      await plugin.startInbound!(
        {
          onEvent(ev) {
            if (failOnce) {
              failOnce = false;
              return Promise.reject(new Error('simulated_crash_before_offset_persist'));
            }
            spool.appendInbound(ev);
            events.push(ev);
            return Promise.resolve();
          },
          onCompetingConsumer: () => undefined,
        },
        ac.signal,
      );

      await waitUntil(
        () => events.length === 2 && existsSync(offsetPath) && readFileSync(offsetPath, 'utf8').trim() === '702',
      );
      expect(events[0]?.type).toBe('message_upsert');
      expect(events[1]?.type).toBe('action_callback');
      expect(readFileSync(offsetPath, 'utf8').trim()).toBe('702');
      expect(mock.state.answeredCallbackIds).toContain('cbq_1');
      expect(mock.state.getUpdatesRequests[0]?.allowed_updates).toContain('chat_member');
      await plugin.stopInbound!();

      // P1-1 regression: two different supergroups with identical message_id=5 MUST yield distinct sourceIds and spool rows!
      const chatAMsg = normalizeTelegramUpdate(
        {
          update_id: 901,
          message: {
            message_id: 5,
            chat: { id: -1001, type: 'supergroup' },
            from: { id: 101, is_bot: false },
            date: 1750000001,
            text: 'Group A msg 5',
          },
        },
        undefined,
      );
      const chatBMsg = normalizeTelegramUpdate(
        {
          update_id: 902,
          message: {
            message_id: 5,
            chat: { id: -1002, type: 'supergroup' },
            from: { id: 202, is_bot: false },
            date: 1750000002,
            text: 'Group B msg 5',
          },
        },
        undefined,
      );
      expect(chatAMsg.event?.type).toBe('message_upsert');
      expect(chatBMsg.event?.type).toBe('message_upsert');
      if (chatAMsg.event?.type === 'message_upsert' && chatBMsg.event?.type === 'message_upsert') {
        expect(chatAMsg.event.sourceId).toBe('-1001:5');
        expect(chatBMsg.event.sourceId).toBe('-1002:5');
      }
      const spA = spool.appendInbound(chatAMsg.event!);
      const spB = spool.appendInbound(chatBMsg.event!);
      expect(spA.inserted).toBe(true);
      expect(spB.inserted).toBe(true);
      expect(spA.dedupKey).not.toBe(spB.dedupKey);
    } finally {
      spool.close();
      await mock.close();
    }
  });

  it('halts immediately on HTTP 409 Conflict with zero retries', async () => {
    const botToken = '123456789:AAFakeSecretTelegramToken_409Conflict';
    const mock = await startMockTelegramServer(botToken);
    mock.state.conflictOnGetUpdates = true;
    const plugin = createTelegramChannelPlugin({
      botToken,
      apiBaseUrl: mock.baseUrl,
      pollTimeoutSec: 1,
    });

    try {
      let conflictDetected = 0;
      await plugin.startInbound!(
        {
          onEvent: () => Promise.resolve(),
          onCompetingConsumer() {
            conflictDetected += 1;
          },
        },
        new AbortController().signal,
      );
      await waitUntil(() => conflictDetected === 1);
      await new Promise((r) => setTimeout(r, 250));
      expect(mock.state.conflict409SentCount).toBe(1);
      expect(mock.state.getUpdatesRequests).toHaveLength(1);
      await plugin.stopInbound!();
    } finally {
      await mock.close();
    }
  });

  it('guards 64B callback_data, tolerates not-modified edits, scrubs bot tokens from errors, classifies audience, and refuses migrate_to_chat_id auto-follow', async () => {
    const botToken = '123456789:AAFakeSecretTelegramToken_SendAudit01';
    const mock = await startMockTelegramServer(botToken);
    const redactor = new SecretRedactor();
    const plugin = createTelegramChannelPlugin({
      botToken,
      apiBaseUrl: mock.baseUrl,
      redactor,
      internalUserIds: ['10001'],
    });

    try {
      // callback_data > 64 bytes MUST throw permanent error; 36-byte act_<32hex> succeeds!
      await expect(
        plugin.send({
          outboxId: 'ob_tg_big',
          kind: 'approval_card',
          channelId: 'telegram:10001',
          externalChannelId: '10001',
          idempotencyKey: 'ob_tg_big',
          body: 'Approve?',
          actionButtons: [{ tokenId: 'x'.repeat(65), actionKind: 'approve', label: 'Too long' }],
        }),
      ).rejects.toSatisfy((e: unknown) => e instanceof ChannelDeliveryError && e.errorKind === 'permanent');

      const sent = await plugin.send({
        outboxId: 'ob_tg_ok',
        kind: 'approval_card',
        channelId: 'telegram:10001',
        externalChannelId: '10001',
        idempotencyKey: 'ob_tg_ok',
        body: 'Approve?',
        actionButtons: [
          { tokenId: 'act_0123456789abcdef0123456789abcdef', actionKind: 'approve', label: 'Approve' },
        ],
      });
      expect(sent.externalMessageId).toBe('501');

      // editMessageText tolerates "message is not modified" as success!
      mock.state.returnNotModifiedOnEdit = true;
      await expect(
        plugin.updateMessage!(
          { externalChannelId: '10001', externalMessageId: '501' },
          { statusLabel: 'Approved', body: 'Already updated', resolved: true },
        ),
      ).resolves.toBeUndefined();

      // SecretRedactor scrubs botToken from ALL thrown errors!
      mock.state.return500OnSend = true;
      let caughtErrMsg = '';
      try {
        await plugin.send({
          outboxId: 'ob_tg_500',
          kind: 'reply',
          channelId: 'telegram:10001',
          externalChannelId: '10001',
          idempotencyKey: 'ob_tg_500',
          body: 'hi',
        });
      } catch (err) {
        caughtErrMsg = err instanceof Error ? err.message : String(err);
      }
      expect(caughtErrMsg.length).toBeGreaterThan(0);
      expect(caughtErrMsg).not.toContain(botToken);
      expect(caughtErrMsg).not.toContain('AAFakeSecretTelegramToken');

      // Audience classification: non-private ALWAYS hasExternalOrg=true; private checks internalUserIds
      const intDm = await plugin.fetchAudience!('telegram:10001');
      expect(intDm).toMatchObject({ channelKind: 'dm', hasExternalOrg: false, memberCount: 2 });
      const extDm = await plugin.fetchAudience!('telegram:20002');
      expect(extDm).toMatchObject({ channelKind: 'dm', hasExternalOrg: true, memberCount: 2 });
      const forumGrp = await plugin.fetchAudience!('telegram:-100777888');
      expect(forumGrp).toMatchObject({
        channelKind: 'topic_group',
        hasExternalOrg: true,
        memberCount: 27,
      });

      // migrate_to_chat_id MUST NOT auto-follow to the new chat; emits audience_changed on old chat!
      const mig = normalizeTelegramUpdate(
        {
          update_id: 900,
          message: {
            message_id: 1,
            chat: { id: -12345, type: 'group' },
            migrate_to_chat_id: -100999999,
          },
        },
        undefined,
      );
      expect(mig.event).toMatchObject({
        type: 'audience_changed',
        channelId: 'telegram:-12345',
      });

      // P1-1: Attachment-only threaded media message (photo/document without text/caption) is preserved with '[attachment]'!
      const photoThread = normalizeTelegramUpdate(
        {
          update_id: 901,
          message: {
            message_id: 42,
            message_thread_id: 777,
            date: 1700000123,
            from: { id: 10001, is_bot: false },
            chat: { id: -100777888, type: 'supergroup', is_forum: true },
            photo: [{ file_id: 'AgACAgIAAxkBAAIB', width: 800, height: 600 }],
          },
        },
        undefined,
      );
      expect(photoThread.event).toMatchObject({
        type: 'message_upsert',
        platform: 'telegram',
        channelId: 'telegram:-100777888',
        channelKind: 'topic_group',
        body: '[attachment]',
        contentType: 'media',
        threadExternalId: '777',
      });

      const docThread = normalizeTelegramUpdate(
        {
          update_id: 902,
          message: {
            message_id: 43,
            message_thread_id: 777,
            date: 1700000124,
            from: { id: 10001, is_bot: false },
            chat: { id: -100777888, type: 'supergroup', is_forum: true },
            document: { file_id: 'BQACAgIAAxkBAAIC', file_name: 'report.pdf' },
          },
        },
        undefined,
      );
      expect(docThread.event).toMatchObject({
        type: 'message_upsert',
        body: '[attachment]',
        contentType: 'media',
        threadExternalId: '777',
      });

      // Round 2 Fix 4.2: deleted_business_messages produces message_redact per deleted message_id
      const bizDel = normalizeTelegramUpdates(
        {
          update_id: 903,
          deleted_business_messages: {
            business_connection_id: 'bc_001',
            chat: { id: 10001, type: 'private' },
            message_ids: [88, 89],
          },
        },
        undefined,
        1_750_000_000_000,
      );
      expect(bizDel.events).toEqual([
        {
          type: 'message_redact',
          platform: 'telegram',
          sourceId: '10001:88',
          channelId: 'telegram:10001',
          redactedAt: 1_750_000_000_000,
          reason: 'recalled_at_source',
        },
        {
          type: 'message_redact',
          platform: 'telegram',
          sourceId: '10001:89',
          channelId: 'telegram:10001',
          redactedAt: 1_750_000_000_000,
          reason: 'recalled_at_source',
        },
      ]);
    } finally {
      await mock.close();
    }
  });
});
