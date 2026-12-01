import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SheepdogClient } from '@sheepdog/client';
import { addToken, type DaemonHandle } from '@sheepdog/daemon';
import { startGatedDaemon } from '@sheepdog/gate';
import {
  buildFullSkeleton,
  makeRecordCommandId,
  makeSignalId,
  prepareUpsertBody,
} from '@sheepdog/intake';
import { CommandSchema, SignalSkeletonSchema, initialState } from '@sheepdog/kernel';
import { STARTER_PROFILE, compileProfileSyncCommands } from '@sheepdog/profile';
import { afterEach, describe, expect, it } from 'vitest';
import type { ChannelInboundEvent, ChannelPlugin, OutboundMessage } from '../src/index.js';
import {
  ChannelInboundSpool,
  ChannelRegistry,
  OutboxDispatcher,
  buildSkeletonBaseFromUpsert,
  drainSpoolBatch,
} from '../src/runtime/index.js';

const tempDirs: string[] = [];
const daemons: DaemonHandle[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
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

describe('Spec 009 Track 1 Bug A — Signal Skeleton thread placement & strict schema contract', () => {
  const fixtures: ReadonlyArray<{
    readonly name: string;
    readonly event: Extract<ChannelInboundEvent, { type: 'message_upsert' }>;
    readonly expectedChannelKeys: readonly string[];
    readonly expectedThread?: string;
    readonly expectedRoot?: string;
    readonly expectedReplyTo?: string;
  }> = [
    {
      name: 'Slack group thread reply',
      event: {
        type: 'message_upsert',
        platform: 'slack',
        sourceId: '1700000101.000200',
        channelId: 'slack:C01234ABCD',
        channelKind: 'group',
        senderRef: 'U_COL_01',
        senderKind: 'human',
        isSelfBot: false,
        sentAt: 1_700_000_101_000,
        body: 'Follow-up inside Slack thread',
        mentions: ['U_BOT_01'],
        threadExternalId: '1700000100.000100',
      },
      expectedChannelKeys: ['id', 'kind'],
      expectedThread: '1700000100.000100',
    },
    {
      name: 'Slack DM thread reply with dmPeer',
      event: {
        type: 'message_upsert',
        platform: 'slack',
        sourceId: '1700000102.000300',
        channelId: 'slack:D01234ABCD',
        channelKind: 'dm',
        dmPeer: 'other',
        senderRef: 'U_COL_02',
        senderKind: 'human',
        isSelfBot: false,
        sentAt: 1_700_000_102_000,
        body: 'Threaded reply in colleague DM',
        threadExternalId: '1700000100.000050',
      },
      expectedChannelKeys: ['dmPeer', 'id', 'kind'],
      expectedThread: '1700000100.000050',
    },
    {
      name: 'Lark group message with thread, root, and replyTo',
      event: {
        type: 'message_upsert',
        platform: 'lark',
        sourceId: 'om_reply_0002',
        channelId: 'lark:oc_test_group_0001',
        channelKind: 'topic_group',
        senderRef: 'ou_col_01',
        senderKind: 'human',
        isSelfBot: false,
        sentAt: 1_700_000_103_000,
        body: 'Threaded reply in Lark topic group',
        contentType: 'rich',
        mentions: ['ou_bot_01'],
        threadExternalId: 'omt_thread_0001',
        rootExternalId: 'om_root_0001',
        replyToExternalId: 'om_parent_0001',
      },
      expectedChannelKeys: ['id', 'kind'],
      expectedThread: 'omt_thread_0001',
      expectedRoot: 'om_root_0001',
      expectedReplyTo: 'om_parent_0001',
    },
    {
      name: 'Telegram forum topic reply with threadExternalId and replyToExternalId',
      event: {
        type: 'message_upsert',
        platform: 'telegram',
        sourceId: '4202',
        channelId: 'telegram:-1001234567890',
        channelKind: 'group',
        senderRef: '99887766',
        senderKind: 'human',
        isSelfBot: false,
        sentAt: 1_700_000_104_000,
        body: 'Reply inside Telegram forum topic',
        threadExternalId: '77',
        replyToExternalId: '4200',
      },
      expectedChannelKeys: ['id', 'kind'],
      expectedThread: '77',
      expectedReplyTo: '4200',
    },
  ];

  it.each(fixtures)(
    'validates $name cleanly through buildSkeletonBaseFromUpsert -> buildFullSkeleton -> SignalSkeletonSchema & CommandSchema',
    ({ event, expectedChannelKeys, expectedThread, expectedRoot, expectedReplyTo }) => {
      const base = buildSkeletonBaseFromUpsert(event);
      const scopedSourceId = `${event.channelId}:${event.sourceId}`;
      const signalId = makeSignalId(event.platform, scopedSourceId);
      const prepared = prepareUpsertBody(signalId, base, event.body);
      const skeleton = buildFullSkeleton(signalId, base, prepared.bodyHash, prepared.bodyBytes);

      const parsedSkeleton = SignalSkeletonSchema.parse(skeleton);
      expect(Object.keys(parsedSkeleton.channel).sort()).toEqual([...expectedChannelKeys]);
      expect(Object.hasOwn(parsedSkeleton.channel, 'thread')).toBe(false);
      expect(parsedSkeleton.refs.thread).toBe(expectedThread);
      expect(parsedSkeleton.refs.root).toBe(expectedRoot);
      expect(parsedSkeleton.refs.replyTo).toBe(expectedReplyTo);

      const parsedCmd = CommandSchema.parse({
        id: makeRecordCommandId(signalId),
        type: 'signal.record',
        actor: 'system',
        at: event.sentAt,
        payload: { skeleton: parsedSkeleton },
      });
      expect(parsedCmd.type).toBe('signal.record');
    },
  );

  it('bounds and sanitizes attachments (>16, non-integer bytes, blank fields, >128 char names) so schema validation never fails', () => {
    const rawAttachments = Array.from({ length: 20 }, (_, i) => ({
      id: `att-${String(i).padStart(2, '0')}`,
      mimeType: 'image/png',
      bytes: i === 0 ? 123.75 : i * 100,
      name: i === 1 ? `${'a'.repeat(160)}.png` : `file_${String(i)}.png`,
      localPath: i === 2 ? '   ' : `/tmp/media/file_${String(i)}.png`,
    }));
    // Inject invalid entries that must be dropped before capping
    const pollutedAttachments = [
      { id: '   ', mimeType: 'image/png', bytes: 10 },
      { id: 'bad-mime', mimeType: '', bytes: 10 },
      { id: 'neg-bytes', mimeType: 'image/png', bytes: -5 },
      { id: 'nan-bytes', mimeType: 'image/png', bytes: Number.NaN },
      ...rawAttachments,
    ];

    const ev: Extract<ChannelInboundEvent, { type: 'message_upsert' }> = {
      type: 'message_upsert',
      platform: 'slack',
      sourceId: '1700000200.000100',
      channelId: 'slack:C01234ABCD',
      channelKind: 'group',
      senderRef: 'U_COL_01',
      senderKind: 'human',
      isSelfBot: false,
      sentAt: 1_700_000_200_000,
      body: 'Message with many attachments',
      threadExternalId: '1700000199.000100',
      attachments: pollutedAttachments,
    };

    const base = buildSkeletonBaseFromUpsert(ev);
    const signalId = makeSignalId(ev.platform, `${ev.channelId}:${ev.sourceId}`);
    const prepared = prepareUpsertBody(signalId, base, ev.body);
    const skeleton = buildFullSkeleton(signalId, base, prepared.bodyHash, prepared.bodyBytes);

    const parsed = SignalSkeletonSchema.parse(skeleton);
    expect(parsed.attachments).toHaveLength(16);
    expect(parsed.attachments?.[0]?.id).toBe('att-00');
    expect(parsed.attachments?.[0]?.bytes).toBe(123);
    expect(parsed.attachments?.[1]?.name?.length).toBe(128);
    expect(parsed.attachments?.[2]?.localPath).toBeUndefined();
  });

  it('drains threaded Slack/Lark/Telegram upserts into real gated daemon with zero dead-letters and triggers onChannelSeen', async () => {
    const dir = makeTempDir('sd2-spec009-bugA-');
    const daemon = await startGatedDaemon({ dataDir: dir, gate: { profile: STARTER_PROFILE } });
    daemons.push(daemon);

    const chToken = addToken(dir, 'system:channel').token;
    const client = new SheepdogClient({ dataDir: dir, token: chToken });
    const spool = new ChannelInboundSpool({ dataDir: dir });
    const seenChannels: string[] = [];
    const deadLetters: string[] = [];

    try {
      for (const f of fixtures) {
        spool.appendInbound(f.event);
      }
      // Self-bot message must NOT invoke onChannelSeen
      spool.appendInbound({
        type: 'message_upsert',
        platform: 'slack',
        sourceId: '1700000999.000001',
        channelId: 'slack:CSELF0001',
        channelKind: 'group',
        senderRef: 'U_SELF',
        senderKind: 'bot',
        isSelfBot: true,
        sentAt: 1_700_000_999_000,
        body: 'self echo',
      });

      const drained = await drainSpoolBatch({
        spool,
        client,
        onChannelSeen: (chId) => seenChannels.push(chId),
        onDeadLetter: (_id, reason) => deadLetters.push(reason),
      });

      expect(deadLetters).toEqual([]);
      expect(spool.countDeadLettered()).toBe(0);
      expect(spool.countPending()).toBe(0);
      expect(drained).toBe(fixtures.length + 1);
      expect(seenChannels).toEqual(fixtures.map((f) => f.event.channelId));
      expect(seenChannels).not.toContain('slack:CSELF0001');

      // Also verify message_redact(reason='source_deleted') maps cleanly to SignalRedactReasonSchema ('recalled_at_source')
      const firstFix = fixtures[0]!.event;
      spool.appendInbound({
        type: 'message_redact',
        platform: firstFix.platform,
        sourceId: firstFix.sourceId,
        channelId: firstFix.channelId,
        redactedAt: firstFix.sentAt + 10_000,
        reason: 'source_deleted',
      });
      const redactDrained = await drainSpoolBatch({
        spool,
        client,
        onDeadLetter: (_id, reason) => deadLetters.push(reason),
      });
      expect(redactDrained).toBe(1);
      expect(deadLetters).toEqual([]);
      expect(spool.countDeadLettered()).toBe(0);
    } finally {
      spool.close();
    }
  });

  it('forwards derived threadKey from gated say.submit through OutboxDispatcher into plugin.send(threadExternalId)', async () => {
    const dir = makeTempDir('sd2-spec009-thread-dispatch-');
    const now = 1_700_000_500_000;
    const daemon = await startGatedDaemon({
      dataDir: dir,
      clock: () => now,
      gate: { profile: STARTER_PROFILE, audienceRefreshWaitMs: 50 },
    });
    daemons.push(daemon);

    const adminClient = new SheepdogClient({ dataDir: dir, token: addToken(dir, 'system:admin').token });
    const chClient = new SheepdogClient({ dataDir: dir, token: addToken(dir, 'system:channel').token });
    const workerClient = new SheepdogClient({ dataDir: dir, token: addToken(dir, 'party:worker').token });

    await adminClient.submit({
      id: 'c-pol',
      type: 'policy.apply',
      actor: 'system',
      payload: {
        version: STARTER_PROFILE.version,
        params: STARTER_PROFILE.data.kernelParams,
      },
    });
    await adminClient.submit({
      id: 'c-p-w',
      type: 'party.register',
      actor: 'system',
      payload: { partyId: 'worker', kind: 'seat', roles: [] },
    });

    const spool = new ChannelInboundSpool({ dataDir: dir });
    try {
      spool.appendInbound({
        type: 'message_upsert',
        platform: 'slack',
        sourceId: '1700000501.000200',
        channelId: 'slack:C01234ABCD',
        channelKind: 'group',
        senderRef: 'U_COL_01',
        senderKind: 'human',
        isSelfBot: false,
        sentAt: now,
        body: 'Thread question',
        threadExternalId: '1700000500.000100',
      });
      await drainSpoolBatch({ spool, client: chClient });
    } finally {
      spool.close();
    }

    const sigId = makeSignalId('slack', 'slack:C01234ABCD:1700000501.000200');
    const openRes = await adminClient.submit({
      id: 'c-open',
      type: 'item.open',
      actor: 'system',
      payload: { itemId: 'item-td', title: 'Threaded item', responsible: 'worker' },
    });
    expect('outcome' in openRes && openRes.outcome).toBe('accepted');
    const attachRes = await adminClient.submit({
      id: 'c-attach',
      type: 'item.attachSignal',
      actor: 'system',
      payload: { itemId: 'item-td', signal: sigId },
    });
    expect('outcome' in attachRes && attachRes.outcome).toBe('accepted');
    const bindRes = await adminClient.submit({
      id: 'c-bind',
      type: 'session.bind',
      actor: 'system',
      payload: {
        partyId: 'worker',
        hostKind: 'antigravity-desktop',
        hostSessionRef: 'sess-td',
        lifecycle: 'standing',
      },
    });
    expect('outcome' in bindRes && bindRes.outcome).toBe('accepted');
    const planRes = await adminClient.submit({
      id: 'c-plan',
      type: 'delivery.plan',
      actor: 'system',
      payload: {
        deliveryId: 'del-td',
        targetParty: 'worker',
        itemId: 'item-td',
        obligationIds: [],
        signalIds: [sigId],
        priority: 'normal',
        receiptRequired: true,
      },
    });
    expect('outcome' in planRes && planRes.outcome).toBe('accepted');
    const dispRes = await adminClient.submit({
      id: 'c-disp',
      type: 'delivery.dispatch',
      actor: 'system',
      payload: {
        deliveryId: 'del-td',
        attempt: 1,
        mode: 'turn',
        payloadHash: 'a'.repeat(64),
        payloadBytes: 10,
        hostSessionRef: 'sess-td',
      },
    });
    expect('outcome' in dispRes && dispRes.outcome).toBe('accepted');
    const startRes = await adminClient.submit({
      id: 'c-start',
      type: 'delivery.start',
      actor: 'system',
      payload: {
        deliveryId: 'del-td',
        hostSessionRef: 'sess-td',
        evidenceKind: 'host_ack',
      },
    });
    expect('outcome' in startRes && startRes.outcome).toBe('accepted');
    const ackRes = await workerClient.submit({
      id: 'c-ack',
      type: 'delivery.ackRules',
      actor: 'worker',
      expectedRev: 3,
      payload: { deliveryId: 'del-td', state: 'read' },
    });
    expect('outcome' in ackRes && ackRes.outcome).toBe('accepted');

    await chClient.audienceUpsert({
      channelId: 'slack:C01234ABCD',
      channelKind: 'group',
      hasExternalOrg: false,
      memberCount: 4,
      observedAt: now,
      ttlMs: 300_000,
    });

    const sayRes = await workerClient.saySubmit({
      requestId: 'req-td-1',
      sessionId: 'sess-td',
      deliveryId: 'del-td',
      kind: 'reply',
      body: 'Reply routed into thread',
      audience: { channelKind: 'group', channelId: 'slack:C01234ABCD' },
    });
    expect(sayRes.status).toBe('queued');

    const sentMessages: OutboundMessage[] = [];
    const mockSlack: ChannelPlugin = {
      platform: 'slack',
      capabilities: {
        interactiveCards: true,
        inPlaceCardUpdate: true,
        threads: true,
        reactions: true,
        supportsEdit: true,
        supportsRedact: true,
        idempotencyWindowMs: 0,
        maxMessageChars: 3000,
        maxCallbackBytes: 2000,
      },
      probe: () => Promise.resolve({ ok: true, platform: 'slack', details: 'ok' }),
      send: (msg) => {
        sentMessages.push(msg);
        return Promise.resolve({
          externalChannelId: msg.externalChannelId,
          externalMessageId: '1700000505.000100',
          ...(msg.threadExternalId !== undefined ? { externalThreadId: msg.threadExternalId } : {}),
        });
      },
    };
    const registry = new ChannelRegistry();
    registry.register(mockSlack);
    const dispatcher = new OutboxDispatcher({
      workerId: 'w-td',
      client: chClient,
      registry,
      shadowMode: false,
    });

    const count = await dispatcher.runOnce();
    expect(count).toBe(1);
    expect(sentMessages).toHaveLength(1);
    expect(sentMessages[0]?.threadExternalId).toBe('1700000500.000100');
  });

  it('Round 2 Fix 3: durably reconciles out-of-order revise/redact across 5+ drains before upsert and enforces monotonic edit ordering', async () => {
    const dir = makeTempDir('sd2-spec009-ooo-');
    let now = 1_700_000_600_000;
    const daemon = await startGatedDaemon({
      dataDir: dir,
      clock: () => now,
      gate: { profile: STARTER_PROFILE },
    });
    daemons.push(daemon);

    const chToken = addToken(dir, 'system:channel').token;
    const adminToken = addToken(dir, 'system:admin').token;
    const chClient = new SheepdogClient({ dataDir: dir, token: chToken });
    const adminClient = new SheepdogClient({ dataDir: dir, token: adminToken });
    const spool = new ChannelInboundSpool({ dataDir: dir });

    try {
      // 1. Out-of-order revise & redact arrive BEFORE their parent upserts and are drained 5 times (>30s)!
      spool.appendInbound(
        {
          type: 'message_revise',
          platform: 'slack',
          sourceId: '1700000601.000100',
          channelId: 'slack:COOO01',
          channelKind: 'group',
          senderRef: 'U_COL_1',
          isSelfBot: false,
          revisedAt: now + 500,
          body: 'Edited body arriving far ahead of upsert',
        },
        now,
      );
      spool.appendInbound(
        {
          type: 'message_redact',
          platform: 'lark',
          sourceId: 'om_ooo_redact_1',
          channelId: 'lark:oc_ooo_01',
          redactedAt: now + 600,
          reason: 'recalled_at_source',
        },
        now,
      );

      for (let i = 0; i < 5; i += 1) {
        now += 15_000;
        await drainSpoolBatch({ spool, client: chClient, now: () => now });
      }
      expect(spool.countPending()).toBe(0);

      // Now parent upserts arrive MUCH later (>75s and 5 drains later!)
      spool.appendInbound(
        {
          type: 'message_upsert',
          platform: 'slack',
          sourceId: '1700000601.000100',
          channelId: 'slack:COOO01',
          channelKind: 'group',
          senderRef: 'U_COL_1',
          senderKind: 'human',
          isSelfBot: false,
          sentAt: 1_700_000_600_000,
          body: 'Original stale body arriving late',
        },
        now + 1000,
      );
      spool.appendInbound(
        {
          type: 'message_upsert',
          platform: 'lark',
          sourceId: 'om_ooo_redact_1',
          channelId: 'lark:oc_ooo_01',
          channelKind: 'group',
          senderRef: 'ou_col_1',
          senderKind: 'human',
          isSelfBot: false,
          sentAt: 1_700_000_600_000,
          body: 'Message that was already recalled',
        },
        now + 1000,
      );

      await drainSpoolBatch({ spool, client: chClient, now: () => now + 2000 });
      expect(spool.countPending()).toBe(0);

      // Ledger MUST have applied the durable edited body and the durable redaction!
      const sigRevId = makeSignalId('slack', 'slack:COOO01:1700000601.000100');
      const sigRev = await chClient.signalGet(sigRevId);
      expect(sigRev.signal.rev).toBe(2);
      const revBody = await adminClient.signalBody(sigRevId);
      expect(revBody.body).toBe('Edited body arriving far ahead of upsert');

      const sigRedId = makeSignalId('lark', 'lark:oc_ooo_01:om_ooo_redact_1');
      const sigRed = await chClient.signalGet(sigRedId);
      expect(sigRed.signal.redacted).toBe(true);

      // 2. Monotonic edit ordering: newer revise (revisedAt=2000) followed by older revise (revisedAt=1000)
      //    MUST NOT overwrite the newer ledger body with the older body!
      spool.appendInbound(
        {
          type: 'message_upsert',
          platform: 'slack',
          sourceId: '1700000700.000100',
          channelId: 'slack:COOO01',
          channelKind: 'group',
          senderRef: 'U_COL_1',
          senderKind: 'human',
          isSelfBot: false,
          sentAt: 500,
          body: 'Version 0 initial',
        },
        now + 3000,
      );
      spool.appendInbound(
        {
          type: 'message_revise',
          platform: 'slack',
          sourceId: '1700000700.000100',
          channelId: 'slack:COOO01',
          channelKind: 'group',
          senderRef: 'U_COL_1',
          isSelfBot: false,
          revisedAt: 2000,
          body: 'Version 2 newest',
        },
        now + 3100,
      );
      spool.appendInbound(
        {
          type: 'message_revise',
          platform: 'slack',
          sourceId: '1700000700.000100',
          channelId: 'slack:COOO01',
          channelKind: 'group',
          senderRef: 'U_COL_1',
          isSelfBot: false,
          revisedAt: 1000,
          body: 'Version 1 stale older edit',
        },
        now + 3200,
      );

      await drainSpoolBatch({ spool, client: chClient, now: () => now + 3500 });
      expect(spool.countPending()).toBe(0);

      const sigMonoId = makeSignalId('slack', 'slack:COOO01:1700000700.000100');
      const monoBody = await adminClient.signalBody(sigMonoId);
      expect(monoBody.body).toBe('Version 2 newest');
    } finally {
      spool.close();
    }
  });

  it('Round 2 Fix 1.3: ChannelRegistry.refreshAudience invalidates stale audience_cache via audience.invalidate when plugin returns null', async () => {
    const dir = makeTempDir('sd2-spec009-inval-');
    const now = Date.now();
    const daemon = await startGatedDaemon({
      dataDir: dir,
      clock: () => now,
      gate: { profile: STARTER_PROFILE, audienceRefreshWaitMs: 0 },
    });
    daemons.push(daemon);

    const adminClient = new SheepdogClient({ dataDir: dir, token: addToken(dir, 'system:admin').token });
    const chClient = new SheepdogClient({ dataDir: dir, token: addToken(dir, 'system:channel').token });
    const workerClient = new SheepdogClient({ dataDir: dir, token: addToken(dir, 'party:triage').token });

    const syncPlan = compileProfileSyncCommands(initialState(), STARTER_PROFILE, 0);
    if (!syncPlan.ok) throw new Error(syncPlan.errors.map((e) => e.message).join('; '));
    for (const cmd of syncPlan.commands) {
      await adminClient.submit({ id: cmd.id, type: cmd.type, actor: 'system', payload: cmd.payload });
    }

    // Seed an active internal audience cache entry (valid for 5 minutes)
    await chClient.audienceUpsert({
      channelId: 'slack:GPRIVINV1',
      channelKind: 'group',
      hasExternalOrg: false,
      memberCount: 3,
      observedAt: now - 1000,
      ttlMs: 300_000,
    });

    // Register mock plugin whose fetchAudience returns null (e.g. conversations.members failed/truncated)
    const registry = new ChannelRegistry();
    registry.register({
      platform: 'slack',
      capabilities: {
        interactiveCards: true,
        inPlaceCardUpdate: true,
        threads: true,
        reactions: true,
        supportsEdit: true,
        supportsRedact: true,
        idempotencyWindowMs: 0,
        maxMessageChars: 3000,
        maxCallbackBytes: 2000,
      },
      probe: () => Promise.resolve({ ok: true, platform: 'slack', details: 'ok' }),
      send: () => Promise.resolve({ externalChannelId: 'GPRIVINV1', externalMessageId: '1.1' }),
      fetchAudience: () => Promise.resolve(null),
    });

    // refreshAudience gets null -> MUST immediately invalidate stale audience_cache!
    const refreshed = await registry.refreshAudience('slack:GPRIVINV1', chClient);
    expect(refreshed).toBeNull();

    // Verify subsequent say.submit fails closed (pending_approval) instead of trusting the stale internal row!
    await adminClient.submit({
      id: 'c-inv-item',
      type: 'item.open',
      actor: 'system',
      payload: { itemId: 'item-inv', title: 'Invalidation test', responsible: 'triage' },
    });
    await adminClient.submit({
      id: 'c-inv-bind',
      type: 'session.bind',
      actor: 'system',
      payload: {
        partyId: 'triage',
        hostKind: 'antigravity-desktop',
        hostSessionRef: 'sess-inv',
        lifecycle: 'standing',
      },
    });
    await adminClient.submit({
      id: 'c-inv-plan',
      type: 'delivery.plan',
      actor: 'system',
      payload: {
        deliveryId: 'del-inv',
        targetParty: 'triage',
        itemId: 'item-inv',
        obligationIds: [],
        signalIds: [],
        priority: 'normal',
        receiptRequired: false,
      },
    });
    await adminClient.submit({
      id: 'c-inv-disp',
      type: 'delivery.dispatch',
      actor: 'system',
      payload: {
        deliveryId: 'del-inv',
        attempt: 1,
        mode: 'turn',
        payloadHash: 'a'.repeat(64),
        payloadBytes: 10,
        hostSessionRef: 'sess-inv',
      },
    });
    await adminClient.submit({
      id: 'c-inv-start',
      type: 'delivery.start',
      actor: 'system',
      payload: {
        deliveryId: 'del-inv',
        hostSessionRef: 'sess-inv',
        evidenceKind: 'host_ack',
      },
    });
    await workerClient.submit({
      id: 'c-inv-ack',
      type: 'delivery.ackRules',
      actor: 'triage',
      expectedRev: 3,
      payload: { deliveryId: 'del-inv', state: 'read' },
    });

    const sayRes = await workerClient.saySubmit({
      requestId: 'req-inv-1',
      sessionId: 'sess-inv',
      deliveryId: 'del-inv',
      kind: 'reply',
      body: 'Should fail closed after cache invalidation',
      audience: { channelKind: 'group', channelId: 'slack:GPRIVINV1' },
    });
    expect(sayRes.status).toBe('pending_approval');
  });
});
