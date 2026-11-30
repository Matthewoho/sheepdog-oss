import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SheepdogClient } from '@sheepdog/client';
import { addToken, type DaemonHandle } from '@sheepdog/daemon';
import { startGatedDaemon } from '@sheepdog/gate';
import { STARTER_PROFILE } from '@sheepdog/profile';
import type {
  ChannelMessageRef,
  ChannelPlugin,
  ChannelReactionOptions,
  OutboundMessage,
} from '../src/index.js';
import {
  ChannelInboundSpool,
  ChannelRegistry,
  OutboxDispatcher,
  toIntakeSourceRecord,
} from '../src/runtime/index.js';

const tempDirs: string[] = [];
const daemons: DaemonHandle[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function sha256(s: string): string {
  return createHash('sha256').update(Buffer.from(s, 'utf8')).digest('hex');
}

afterEach(async () => {
  while (daemons.length > 0) {
    const d = daemons.pop();
    if (d !== undefined) {
      await d.stop().catch(() => undefined);
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('Spec 008 Wave 0 Channel Runtime: shadowPlatforms, ReactionOp reactionId/identityMode & rootExternalId', () => {
  it('suppresses ONLY Lark outbox via shadowPlatforms while delivering Slack live in the same dispatcher', async () => {
    const dataDir = makeTempDir('sd2-w0-shadowplat-');
    const now = 1_765_200_000_000;
    const daemon = await startGatedDaemon({
      dataDir,
      tickIntervalMs: 0,
      queuePollIntervalMs: 0,
      clock: () => now,
      gate: {
        profile: STARTER_PROFILE,
        profileStateDir: dataDir,
        approvalChannelIds: ['web:control', 'slack:D0TESTDM01', 'lark:oc_test_owner_dm_01'],
      },
    });
    daemons.push(daemon);

    const chClient = new SheepdogClient({ dataDir, token: addToken(dataDir, 'system:channel').token });
    const orchClient = new SheepdogClient({ dataDir, token: addToken(dataDir, 'system:orchestrator').token });

    await chClient.audienceUpsert({
      channelId: 'slack:D0TESTDM01',
      channelKind: 'dm',
      hasExternalOrg: false,
      memberCount: 2,
      ownerOnly: true,
      isOwnerBotDm: true,
      checkedWithTokenKind: 'bot',
      observedAt: now,
      ttlMs: 3_600_000,
    });
    await chClient.audienceUpsert({
      channelId: 'lark:oc_test_owner_dm_01',
      channelKind: 'dm',
      hasExternalOrg: false,
      memberCount: 2,
      ownerOnly: true,
      isOwnerBotDm: true,
      checkedWithTokenKind: 'bot',
      observedAt: now,
      ttlMs: 3_600_000,
    });

    const slackSent: OutboundMessage[] = [];
    const larkSent: OutboundMessage[] = [];

    const slackPlugin: ChannelPlugin = {
      platform: 'slack',
      capabilities: {
        interactiveCards: true,
        inPlaceCardUpdate: true,
        threads: true,
        reactions: true,
        supportsEdit: true,
        supportsRedact: true,
        idempotencyWindowMs: 0,
        maxMessageChars: 4000,
        maxCallbackBytes: 2000,
      },
      probe: () => Promise.resolve({ ok: true, platform: 'slack', details: 'ok' }),
      send: (msg) => {
        slackSent.push(msg);
        return Promise.resolve({
          externalChannelId: msg.externalChannelId,
          externalMessageId: '1700000001.0001',
        });
      },
    };
    const larkPlugin: ChannelPlugin = {
      platform: 'lark',
      capabilities: {
        interactiveCards: true,
        inPlaceCardUpdate: true,
        threads: true,
        reactions: true,
        supportsEdit: true,
        supportsRedact: true,
        idempotencyWindowMs: 3_000_000,
        maxMessageChars: 4000,
        maxCallbackBytes: 2000,
      },
      probe: () => Promise.resolve({ ok: true, platform: 'lark', details: 'ok' }),
      send: (msg) => {
        larkSent.push(msg);
        return Promise.resolve({
          externalChannelId: msg.externalChannelId,
          externalMessageId: 'om_should_not_send',
        });
      },
    };

    const registry = new ChannelRegistry();
    registry.register(slackPlugin);
    registry.register(larkPlugin);

    await orchClient.noticeSubmit({
      mode: 'notice',
      outboxId: 'notice-slack-live',
      partyId: 'owner',
      channelId: 'slack:D0TESTDM01',
      title: 'Live Slack',
      body: 'Slack stays live',
    });
    await orchClient.noticeSubmit({
      mode: 'notice',
      outboxId: 'notice-lark-shadow',
      partyId: 'owner',
      channelId: 'lark:oc_test_owner_dm_01',
      title: 'Shadow Lark',
      body: 'Lark must be shadow suppressed',
    });

    const dispatcher = new OutboxDispatcher({
      workerId: 'test-shadow-plat',
      client: chClient,
      registry,
      shadowMode: false,
      shadowPlatforms: new Set(['lark']),
    });
    const processed = await dispatcher.runOnce();
    expect(processed).toBe(2);
    expect(slackSent).toHaveLength(1);
    expect(larkSent).toHaveLength(0);

    const inspect = await chClient.outboxInspect({ limit: 20 });
    expect(inspect.entries.find((e) => e.outboxId === 'notice-slack-live')?.status).toBe('sent');
    expect(inspect.entries.find((e) => e.outboxId === 'notice-lark-shadow')?.status).toBe(
      'shadow_suppressed',
    );
  });

  it('persists returned addReaction reactionId in outbox.external_message_id and passes identityMode + reactionId to addReaction/removeReaction', async () => {
    const dataDir = makeTempDir('sd2-w0-reactid-');
    const now = 1_765_210_000_000;
    const daemon = await startGatedDaemon({
      dataDir,
      tickIntervalMs: 0,
      queuePollIntervalMs: 0,
      clock: () => now,
      gate: {
        profile: STARTER_PROFILE,
        profileStateDir: dataDir,
      },
    });
    daemons.push(daemon);

    const chClient = new SheepdogClient({ dataDir, token: addToken(dataDir, 'system:channel').token });
    const orchClient = new SheepdogClient({ dataDir, token: addToken(dataDir, 'system:orchestrator').token });

    const bodyText = 'ping';
    await chClient.signalIngest(
      {
        id: 'ing-lark-r1',
        type: 'signal.record',
        actor: 'system',
        payload: {
          skeleton: {
            signalId: 'sig:lark:r1',
            source: 'lark',
            sourceId: 'lark:oc_test_grp_r1:om_test_r1',
            channel: { id: 'lark:oc_test_grp_r1', kind: 'group' },
            sender: { ref: 'ou_test_sender', kind: 'human' },
            sentAt: now,
            refs: { mentions: [] },
            contentType: 'text',
            bodyHash: sha256(bodyText),
            bodyBytes: Buffer.byteLength(bodyText),
          },
        },
      },
      bodyText,
    );

    const addCalls: Array<{
      readonly ref: ChannelMessageRef;
      readonly emoji: string;
      readonly options?: ChannelReactionOptions;
    }> = [];
    const removeCalls: Array<{
      readonly ref: ChannelMessageRef;
      readonly emoji: string;
      readonly reactionId?: string;
      readonly options?: ChannelReactionOptions;
    }> = [];

    const larkPlugin: ChannelPlugin = {
      platform: 'lark',
      capabilities: {
        interactiveCards: true,
        inPlaceCardUpdate: true,
        threads: true,
        reactions: true,
        supportsEdit: true,
        supportsRedact: true,
        idempotencyWindowMs: 3_000_000,
        maxMessageChars: 4000,
        maxCallbackBytes: 2000,
      },
      probe: () => Promise.resolve({ ok: true, platform: 'lark', details: 'ok' }),
      send: (msg) =>
        Promise.resolve({ externalChannelId: msg.externalChannelId, externalMessageId: 'om_1' }),
      addReaction: (ref, emoji, _signal, options) => {
        addCalls.push({ ref, emoji, ...(options !== undefined ? { options } : {}) });
        return Promise.resolve('ZCa_test_react_42');
      },
      removeReaction: (ref, emoji, _signal, reactionId, options) => {
        removeCalls.push({
          ref,
          emoji,
          ...(reactionId !== undefined ? { reactionId } : {}),
          ...(options !== undefined ? { options } : {}),
        });
        return Promise.resolve();
      },
    };

    const registry = new ChannelRegistry();
    registry.register(larkPlugin);
    const dispatcher = new OutboxDispatcher({
      workerId: 'test-react-worker',
      client: chClient,
      registry,
      shadowMode: false,
    });

    await orchClient.noticeSubmit({
      mode: 'reaction',
      outboxId: 'react:ack:sig:lark:r1',
      signalId: 'sig:lark:r1',
      action: 'add',
      emoji: 'Get',
      identityMode: 'user',
    });
    await dispatcher.runOnce();

    expect(addCalls).toHaveLength(1);
    expect(addCalls[0]?.ref.externalMessageId).toBe('om_test_r1');
    expect(addCalls[0]?.emoji).toBe('Get');
    expect(addCalls[0]?.options?.identityMode).toBe('user');

    const inspectAfterAdd = await chClient.outboxInspect({ limit: 20 });
    const addedRow = inspectAfterAdd.entries.find((e) => e.outboxId === 'react:ack:sig:lark:r1');
    expect(addedRow?.status).toBe('sent');
    expect(addedRow?.externalMessageId).toBe('reaction:ZCa_test_react_42');

    await orchClient.noticeSubmit({
      mode: 'reaction',
      outboxId: 'react:ack:rm:sig:lark:r1',
      signalId: 'sig:lark:r1',
      action: 'remove',
      emoji: 'Get',
      identityMode: 'user',
      reactionId: 'ZCa_test_react_42',
    });
    await dispatcher.runOnce();

    expect(removeCalls).toHaveLength(1);
    expect(removeCalls[0]?.reactionId).toBe('ZCa_test_react_42');
    expect(removeCalls[0]?.options?.identityMode).toBe('user');
  });

  it('preserves rootExternalId through ChannelInboundSpool into SignalSkeleton.refs.root', () => {
    const dir = makeTempDir('sd2-w0-root-');
    const spool = new ChannelInboundSpool({ dataDir: dir });
    try {
      spool.appendInbound({
        type: 'message_upsert',
        platform: 'lark',
        sourceId: 'om_reply_002',
        channelId: 'lark:oc_test_topic_01',
        channelKind: 'topic_group',
        senderRef: 'ou_test_user',
        senderKind: 'human',
        isSelfBot: false,
        sentAt: 1_765_220_000_000,
        body: 'reply inside topic',
        rootExternalId: 'om_root_001',
        replyToExternalId: 'om_parent_001',
      });
      const rows = spool.pollPending(10);
      expect(rows).toHaveLength(1);
      const parsed: unknown = JSON.parse(rows[0]!.payloadJson);
      expect(Reflect.get(parsed as object, 'rootExternalId')).toBe('om_root_001');

      const rec = toIntakeSourceRecord({
        type: 'message_upsert',
        platform: 'lark',
        sourceId: 'om_reply_002',
        channelId: 'lark:oc_test_topic_01',
        channelKind: 'topic_group',
        senderRef: 'ou_test_user',
        senderKind: 'human',
        isSelfBot: false,
        sentAt: 1_765_220_000_000,
        body: 'reply inside topic',
        rootExternalId: 'om_root_001',
        replyToExternalId: 'om_parent_001',
      });
      expect(rec?.kind).toBe('upsert');
      if (rec?.kind === 'upsert') {
        expect(rec.skeleton.refs.root).toBe('om_root_001');
        expect(rec.skeleton.refs.replyTo).toBe('om_parent_001');
      }
    } finally {
      spool.close();
    }
  });
});
