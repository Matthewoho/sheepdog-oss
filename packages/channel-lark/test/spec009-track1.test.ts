import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ChannelInboundEvent } from '@sheepdog/channel';
import { ChannelInboundSpool } from '@sheepdog/channel/runtime';
import { describe, expect, it } from 'vitest';
import {
  createLarkChannelPlugin,
  type LarkReactionRecord,
  type LarkUserMessage,
  type LarkUserTransport,
} from '../src/index.js';

async function waitUntil(pred: () => boolean, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`waitUntil timed out after ${String(timeoutMs)}ms`);
}

function createMockUserTransport(
  searchMessagesSince: LarkUserTransport['searchMessagesSince'],
): LarkUserTransport {
  return {
    searchMessagesSince,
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
  };
}

describe('Spec 009 Track 1 — Lark user-polling edit and recall parity (P1-1)', () => {
  it('emits message_redact on deleted=true and message_revise on updated=true with changed body', async () => {
    const baseMs = 1_750_000_000_000;
    let cycle = 0;

    const userTransport = createMockUserTransport(() => {
      cycle += 1;
      if (cycle === 1) {
        const msgs: LarkUserMessage[] = [
          {
            messageId: 'om_edit_msg_0001',
            chatId: 'oc_poll_group_0001',
            chatType: 'group',
            senderId: 'ou_colleague_0001',
            senderType: 'user',
            msgType: 'text',
            content: JSON.stringify({ text: 'Initial message text' }),
            createTime: new Date(baseMs + 1000).toISOString(),
            createTimeMs: baseMs + 1000,
            mentions: [],
          },
          {
            messageId: 'om_del_msg_0002',
            chatId: 'oc_poll_group_0001',
            chatType: 'group',
            senderId: 'ou_colleague_0001',
            senderType: 'user',
            msgType: 'text',
            content: JSON.stringify({ text: 'Soon to be recalled' }),
            createTime: new Date(baseMs + 2000).toISOString(),
            createTimeMs: baseMs + 2000,
            mentions: [],
          },
        ];
        return Promise.resolve({ messages: msgs, partial: false });
      }
      if (cycle === 2) {
        // First message edited with changed text; second message recalled (deleted=true)
        const msgs: LarkUserMessage[] = [
          {
            messageId: 'om_edit_msg_0001',
            chatId: 'oc_poll_group_0001',
            chatType: 'group',
            senderId: 'ou_colleague_0001',
            senderType: 'user',
            msgType: 'text',
            content: JSON.stringify({ text: 'Edited message text v2' }),
            createTime: new Date(baseMs + 1000).toISOString(),
            createTimeMs: baseMs + 1000,
            mentions: [],
            updated: true,
          },
          {
            messageId: 'om_del_msg_0002',
            chatId: 'oc_poll_group_0001',
            chatType: 'group',
            senderId: 'ou_colleague_0001',
            senderType: 'user',
            msgType: 'text',
            content: JSON.stringify({ text: '' }),
            createTime: new Date(baseMs + 2000).toISOString(),
            createTimeMs: baseMs + 2000,
            mentions: [],
            deleted: true,
          },
        ];
        return Promise.resolve({ messages: msgs, partial: false });
      }
      // Cycle 3+: same edited text & deleted flag -> MUST NOT emit duplicate revise or duplicate redact!
      const msgs: LarkUserMessage[] = [
        {
          messageId: 'om_edit_msg_0001',
          chatId: 'oc_poll_group_0001',
          chatType: 'group',
          senderId: 'ou_colleague_0001',
          senderType: 'user',
          msgType: 'text',
          content: JSON.stringify({ text: 'Edited message text v2' }),
          createTime: new Date(baseMs + 1000).toISOString(),
          createTimeMs: baseMs + 1000,
          mentions: [],
          updated: true,
        },
        {
          messageId: 'om_del_msg_0002',
          chatId: 'oc_poll_group_0001',
          chatType: 'group',
          senderId: 'ou_colleague_0001',
          senderType: 'user',
          msgType: 'text',
          content: JSON.stringify({ text: '' }),
          createTime: new Date(baseMs + 2000).toISOString(),
          createTimeMs: baseMs + 2000,
          mentions: [],
          deleted: true,
        },
      ];
      return Promise.resolve({ messages: msgs, partial: false });
    });

    const plugin = createLarkChannelPlugin({
      appId: 'cli_test_app_0001',
      appSecret: 'lark_fake_secret_0001',
      inboundMode: 'user_poll_shadow',
      userTransport,
      pollIntervalMs: 30,
      reactionPollIntervalMs: 60_000,
      getWatermark: () => new Date(baseMs).toISOString(),
    });

    const events: ChannelInboundEvent[] = [];
    const ac = new AbortController();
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

    try {
      await waitUntil(() => cycle >= 4);
      const upserts = events.filter((e) => e.type === 'message_upsert');
      const revises = events.filter((e) => e.type === 'message_revise');
      const redacts = events.filter((e) => e.type === 'message_redact');

      expect(upserts).toHaveLength(2);
      expect(revises).toHaveLength(1);
      expect(revises[0]).toMatchObject({
        type: 'message_revise',
        platform: 'lark',
        sourceId: 'om_edit_msg_0001',
        channelId: 'lark:oc_poll_group_0001',
        body: 'Edited message text v2',
      });
      expect(redacts).toHaveLength(1);
      expect(redacts[0]).toMatchObject({
        type: 'message_redact',
        platform: 'lark',
        sourceId: 'om_del_msg_0002',
        channelId: 'lark:oc_poll_group_0001',
        reason: 'recalled_at_source',
      });
    } finally {
      await plugin.stopInbound!();
    }
  });

  it('Round 2 Fix 4.1: post-restart polling emits message_revise for updated=true even with empty in-memory cache so pre-ingested signals update', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sd2-lark-restart-edit-'));
    const spool = new ChannelInboundSpool({ dataDir: dir });
    const baseMs = 1_750_000_100_000;
    let polls = 0;

    try {
      // Simulate message already ingested BEFORE restart
      spool.appendInbound(
        {
          type: 'message_upsert',
          platform: 'lark',
          sourceId: 'om_pre_restart_0001',
          channelId: 'lark:oc_restart_grp_0001',
          channelKind: 'group',
          senderRef: 'ou_colleague_0001',
          senderKind: 'human',
          isSelfBot: false,
          sentAt: baseMs + 1000,
          body: 'Original pre-restart text',
        },
        baseMs + 1000,
      );
      for (const row of spool.pollPending()) {
        spool.markIngested(row.spoolId, baseMs + 1100);
      }
      expect(spool.countPending()).toBe(0);

      // Fresh post-restart plugin instance (empty in-memory recentPolledMessages) polls updated=true!
      const userTransport = createMockUserTransport(() => {
        polls += 1;
        return Promise.resolve({
          messages: [
            {
              messageId: 'om_pre_restart_0001',
              chatId: 'oc_restart_grp_0001',
              chatType: 'group',
              senderId: 'ou_colleague_0001',
              senderType: 'user',
              msgType: 'text',
              content: JSON.stringify({ text: 'Edited during downtime v2' }),
              createTime: new Date(baseMs + 1000).toISOString(),
              createTimeMs: baseMs + 1000,
              updateTimeMs: baseMs + 5000,
              mentions: [],
              updated: true,
            },
          ],
          partial: false,
        });
      });

      const plugin = createLarkChannelPlugin({
        appId: 'cli_test_app_0001',
        appSecret: 'lark_fake_secret_0001',
        inboundMode: 'user_poll_shadow',
        userTransport,
        pollIntervalMs: 30,
        reactionPollIntervalMs: 60_000,
        getWatermark: () => new Date(baseMs).toISOString(),
      });

      const ac = new AbortController();
      await plugin.startInbound!(
        {
          onEvent(ev) {
            spool.appendInbound(ev, baseMs + 6000);
            return Promise.resolve();
          },
          onCompetingConsumer: () => undefined,
        },
        ac.signal,
      );

      try {
        await waitUntil(() => polls >= 2);
      } finally {
        await plugin.stopInbound!();
      }

      // Spool deduped the already-ingested message_upsert, while queueing the new message_revise!
      const pending = spool.pollPending();
      expect(pending).toHaveLength(1);
      expect(pending[0]?.eventType).toBe('message_revise');
      const payload: unknown = JSON.parse(pending[0]!.payloadJson);
      expect(payload).toMatchObject({
        type: 'message_revise',
        platform: 'lark',
        sourceId: 'om_pre_restart_0001',
        channelId: 'lark:oc_restart_grp_0001',
        revisedAt: baseMs + 5000,
        body: 'Edited during downtime v2',
      });
    } finally {
      spool.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
