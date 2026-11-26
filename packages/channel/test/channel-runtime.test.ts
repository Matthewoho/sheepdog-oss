import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SheepdogClient } from '@sheepdog/client';
import { addToken, type DaemonHandle } from '@sheepdog/daemon';
import { startGatedDaemon } from '@sheepdog/gate';
import { STARTER_PROFILE } from '@sheepdog/profile';
import {
  ChannelDeliveryError,
  formatCanonicalChannelId,
  isValidCanonicalChannelId,
  parseCanonicalChannelId,
  type ChannelPlugin,
  type OutboundMessage,
} from '../src/index.js';
import {
  ChannelInboundSpool,
  ChannelRegistry,
  OutboxDispatcher,
  SecretRedactor,
  SpoolLockBusyError,
  SpoolOverflowError,
  createShadowBlockedPlugin,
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

describe('@sheepdog/channel core & runtime', () => {
  it('validates canonical channelIds strictly and rejects spoofed names', () => {
    expect(isValidCanonicalChannelId('web:control')).toBe(true);
    expect(isValidCanonicalChannelId('slack:C01234ABCD')).toBe(true);
    expect(isValidCanonicalChannelId('telegram:-1001234567890')).toBe(true);
    expect(isValidCanonicalChannelId('lark:oc_test_1234567890abcdef')).toBe(true);

    // Reject @username, #channel, user IDs, lowercase Slack IDs, whitespace
    expect(isValidCanonicalChannelId('slack:#general')).toBe(false);
    expect(isValidCanonicalChannelId('slack:U01234ABCD')).toBe(false);
    expect(isValidCanonicalChannelId('slack:c01234abcd')).toBe(false);
    expect(isValidCanonicalChannelId('telegram:@someone')).toBe(false);
    expect(isValidCanonicalChannelId('lark:ou_test_1234567890abcdef')).toBe(false);
    expect(isValidCanonicalChannelId('web:control room')).toBe(false);

    expect(parseCanonicalChannelId('slack:C01234ABCD')?.externalId).toBe('C01234ABCD');
    expect(formatCanonicalChannelId('telegram', '-100999')).toBe('telegram:-100999');
  });

  it('redacts registered secrets and Telegram/Slack/Lark token shapes', () => {
    const redactor = new SecretRedactor(['super-secret-value-123']);
    const dirty =
      'fetch failed https://api.telegram.org/bot999999:AAFakeTokenValue1234567890/sendMessage xoxb-111-222-secret super-secret-value-123';
    const clean = redactor.redact(dirty);
    expect(clean).not.toContain('AAFakeTokenValue1234567890');
    expect(clean).not.toContain('xoxb-111-222-secret');
    expect(clean).not.toContain('super-secret-value-123');
    expect(clean).toContain('[REDACTED]');
  });

  it('enforces exclusive spool lock, maxPendingEntries cap, and cursor persistence', () => {
    const dir = makeTempDir('sd2-spool-');
    const spool = new ChannelInboundSpool({ dataDir: dir, maxPendingEntries: 2 });
    try {
      // Second live instance must be blocked by exclusive lock
      expect(() => new ChannelInboundSpool({ dataDir: dir })).toThrow(SpoolLockBusyError);

      const ev1 = {
        type: 'message_upsert' as const,
        platform: 'slack' as const,
        sourceId: '1700000001.000100',
        channelId: 'slack:C01234ABCD',
        channelKind: 'group' as const,
        senderRef: 'U111',
        senderKind: 'human' as const,
        isSelfBot: false,
        sentAt: 1700000001000,
        body: 'hello 1',
      };
      expect(spool.appendInbound(ev1).inserted).toBe(true);
      // Duplicate dedupKey is idempotent
      expect(spool.appendInbound(ev1).inserted).toBe(false);

      expect(
        spool.appendInbound({ ...ev1, sourceId: '1700000002.000100', body: 'hello 2' }).inserted,
      ).toBe(true);
      // Third entry exceeds cap=2
      expect(() =>
        spool.appendInbound({ ...ev1, sourceId: '1700000003.000100', body: 'hello 3' }),
      ).toThrow(SpoolOverflowError);

      spool.setCursor('telegram:offset', '42');
      expect(spool.getCursor('telegram:offset')).toBe('42');
    } finally {
      spool.close();
    }
  });

  it('enforces shadow suppression, unknown->ambiguous, 429 budget, epoch fencing, and non-blocking FIFO', async () => {
    const dir = makeTempDir('sd2-disp-');
    let now = 1_700_000_000_000;
    const daemon = await startGatedDaemon({
      dataDir: dir,
      clock: () => now,
      tickIntervalMs: 0,
      queuePollIntervalMs: 0,
      gate: {
        profile: STARTER_PROFILE,
        profileStateDir: dir,
      },
    });
    daemons.push(daemon);

    const adminTok = addToken(dir, 'system:admin').token;
    const chTok = addToken(dir, 'system:channel').token;
    const workerTok = addToken(dir, 'party:worker').token;
    const adminClient = new SheepdogClient({ dataDir: dir, token: adminTok });
    const chClient = new SheepdogClient({ dataDir: dir, token: chTok });
    const workerClient = new SheepdogClient({ dataDir: dir, token: workerTok });

    // Bootstrap policy, parties, standing allow for internal-like verified group (small non-external)
    for (const cmd of [
      {
        id: 'b1',
        type: 'policy.apply',
        actor: 'system',
        payload: { version: STARTER_PROFILE.version, params: STARTER_PROFILE.data.kernelParams },
      },
      { id: 'b2', type: 'party.register', actor: 'system', payload: { partyId: 'owner', kind: 'seat', roles: ['owner'] } },
      { id: 'b3', type: 'party.register', actor: 'system', payload: { partyId: 'worker', kind: 'seat', roles: [] } },
      { id: 'b4', type: 'item.open', actor: 'system', payload: { itemId: 'item-1', title: 'Test item', responsible: 'worker' } },
      {
        id: 'b5',
        type: 'delivery.plan',
        actor: 'system',
        payload: {
          deliveryId: 'del-1',
          targetParty: 'worker',
          itemId: 'item-1',
          priority: 'normal',
          receiptRequired: false,
        },
      },
      {
        id: 'b6',
        type: 'delivery.dispatch',
        actor: 'system',
        payload: {
          deliveryId: 'del-1',
          attempt: 1,
          payloadHash: 'a'.repeat(64),
          payloadBytes: 10,
          mode: 'turn',
          hostSessionRef: 'sess-1',
        },
      },
      {
        id: 'b7',
        type: 'delivery.start',
        actor: 'system',
        payload: {
          deliveryId: 'del-1',
          hostSessionRef: 'sess-1',
          evidenceKind: 'host_ack',
        },
      },
    ]) {
      const r = await adminClient.submit(cmd);
      expect('outcome' in r && r.outcome).toBe('accepted');
    }
    const ackDel = await workerClient.submit({
      id: 'b8-ack',
      type: 'delivery.ackRules',
      actor: 'worker',
      expectedRev: 3,
      payload: { deliveryId: 'del-1', state: 'read' },
    });
    expect('outcome' in ackDel && ackDel.outcome).toBe('accepted');

    // Register authoritative non-external small Slack & Lark channels
    await chClient.audienceUpsert({
      channelId: 'slack:C01234ABCD',
      channelKind: 'group',
      hasExternalOrg: false,
      memberCount: 3,
      observedAt: now,
      ttlMs: 3_600_000,
    });
    await chClient.audienceUpsert({
      channelId: 'lark:oc_test_1234567890abcdef',
      channelKind: 'group',
      hasExternalOrg: false,
      memberCount: 3,
      observedAt: now,
      ttlMs: 3_600_000,
    });

    // Enqueue 2 Slack messages and 1 Lark message
    const s1 = await workerClient.saySubmit({
      requestId: 'req-s1',
      deliveryId: 'del-1',
      kind: 'report',
      body: 'Slack msg 1',
      audience: { channelKind: 'group', channelId: 'slack:C01234ABCD' },
    });
    expect(s1.status).toBe('queued');
    const s2 = await workerClient.saySubmit({
      requestId: 'req-s2',
      deliveryId: 'del-1',
      kind: 'report',
      body: 'Slack msg 2',
      audience: { channelKind: 'group', channelId: 'slack:C01234ABCD' },
    });
    expect(s2.status).toBe('queued');

    // Shadow mode dispatcher: external sends must NEVER invoke network transport!
    const shadowReg = new ChannelRegistry();
    shadowReg.register(
      createShadowBlockedPlugin('slack', {
        interactiveCards: true,
        inPlaceCardUpdate: true,
        threads: true,
        reactions: true,
        supportsEdit: true,
        supportsRedact: true,
        idempotencyWindowMs: 0,
        maxMessageChars: 3000,
        maxCallbackBytes: 2000,
      }),
    );
    const shadowDisp = new OutboxDispatcher({
      workerId: 'w-shadow',
      client: chClient,
      registry: shadowReg,
      shadowMode: true,
    });
    const sentShadow1 = await shadowDisp.runOnce();
    const sentShadow2 = await shadowDisp.runOnce();
    expect(sentShadow1 + sentShadow2).toBe(2);
    const inspectAfterShadow = await chClient.outboxInspect();
    expect(inspectAfterShadow.counts.shadow_suppressed).toBe(2);

    // Live dispatcher: unknown thrown error -> ambiguous (NEVER retried!), AND s4 still delivers (ambiguous doesn't block FIFO!)
    const s3 = await workerClient.saySubmit({
      requestId: 'req-s3',
      deliveryId: 'del-1',
      kind: 'report',
      body: 'Slack unknown err',
      audience: { channelKind: 'group', channelId: 'slack:C01234ABCD' },
    });
    const s4 = await workerClient.saySubmit({
      requestId: 'req-s4',
      deliveryId: 'del-1',
      kind: 'report',
      body: 'Slack after ambiguous',
      audience: { channelKind: 'group', channelId: 'slack:C01234ABCD' },
    });
    expect(s3.status).toBe('queued');
    expect(s4.status).toBe('queued');

    const sentMsgs: OutboundMessage[] = [];
    let callCount = 0;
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
        callCount += 1;
        if (msg.body === 'Slack unknown err') {
          return Promise.reject(new Error('ETIMEDOUT socket hang up with xoxb-999-secret-leak'));
        }
        if (callCount === 2) {
          // Simulate 429 rate limit once on s4 — must NOT burn attempt budget!
          return Promise.reject(new ChannelDeliveryError('rate_limited', '429', 1));
        }
        sentMsgs.push(msg);
        return Promise.resolve({
          externalChannelId: msg.externalChannelId,
          externalMessageId: `ts_${String(callCount)}`,
        });
      },
    };
    const liveReg = new ChannelRegistry();
    liveReg.register(mockSlack);
    const liveDisp = new OutboxDispatcher({
      workerId: 'w-live',
      client: chClient,
      registry: liveReg,
      shadowMode: false,
    });
    await liveDisp.runOnce(); // s3 -> ambiguous (redacted!)
    await liveDisp.runOnce(); // s4 -> rate_limited (attempt stays 0, nextRetryAt = now+1)
    now += 10;
    await liveDisp.runOnce(); // s4 -> sent (even though s3 is ambiguous!)
    expect(sentMsgs.map((m) => m.body)).toEqual(['Slack after ambiguous']);

    const afterLive = await chClient.outboxInspect();
    const s3Row = afterLive.entries.find((e) => e.outboxId === s3.outboxId);
    expect(s3Row?.status).toBe('ambiguous');
    expect(s3Row?.lastError).not.toContain('xoxb-999-secret-leak');
    expect(s3Row?.lastError).toContain('[REDACTED]');

    // Lark epoch recovery inside 50m window vs past 50m window
    const l1 = await workerClient.saySubmit({
      requestId: 'req-l1',
      deliveryId: 'del-1',
      kind: 'report',
      body: 'Lark in-flight',
      audience: { channelKind: 'group', channelId: 'lark:oc_test_1234567890abcdef' },
    });
    expect(l1.status).toBe('queued');
    const ep1 = await chClient.outboxOpenEpoch({ workerId: 'w-lark-1' });
    const claimedL1 = await chClient.outboxClaim({ epoch: ep1.epoch, channelPrefixes: ['lark:'] });
    expect(claimedL1.entries.length).toBe(1);

    // Crash inside 50m window (+60s) -> recovered back to pending!
    now += 60_000;
    const ep2 = await chClient.outboxOpenEpoch({ workerId: 'w-lark-2' });
    expect(ep2.recoveredPending).toBe(1);
    const claimedL1Again = await chClient.outboxClaim({ epoch: ep2.epoch, channelPrefixes: ['lark:'] });
    expect(claimedL1Again.entries.length).toBe(1);

    // Crash PAST 50m window (+3_100_000ms) -> MUST transition to ambiguous (M8)!
    now += 3_100_000;
    const ep3 = await chClient.outboxOpenEpoch({ workerId: 'w-lark-3' });
    expect(ep3.transitionedAmbiguous).toBe(1);

    // Stale-epoch ack from ep2 accepted as factual evidence (ambiguous -> sent, P1-5)!
    const staleAck = await chClient.outboxAck({
      outboxId: l1.outboxId ?? '',
      epoch: ep2.epoch,
      externalChannelId: 'oc_test_1234567890abcdef',
      externalMessageId: 'om_test_stale_recovered',
    });
    expect(staleAck.staleEpochAccepted).toBe(true);
    expect(staleAck.status).toBe('sent');

    // Verify spool drain ingests signal into daemon
    const spool = new ChannelInboundSpool({ dataDir: dir });
    try {
      spool.appendInbound({
        type: 'message_upsert',
        platform: 'slack',
        sourceId: '1700000100.0001',
        channelId: 'slack:C01234ABCD',
        channelKind: 'group',
        senderRef: 'U_TEST_1',
        senderKind: 'human',
        isSelfBot: false,
        sentAt: now,
        body: 'Inbound from spool',
      });
      const drained = await drainSpoolBatch({ spool, client: chClient });
      expect(drained).toBe(1);
      expect(spool.countPending()).toBe(0);
    } finally {
      spool.close();
    }
  });

  it('P1-2: never drops unknown, rejected, transient-error, or unhandled spooled events', async () => {
    const dir = makeTempDir('sd2-spool-dur-');
    const spool = new ChannelInboundSpool({ dataDir: dir });
    try {
      spool.appendInbound({
        type: 'message_upsert',
        platform: 'slack',
        sourceId: '1700000201.0001',
        channelId: 'slack:C01234ABCD',
        channelKind: 'group',
        senderRef: 'U1',
        senderKind: 'human',
        isSelfBot: false,
        sentAt: 1700000201000,
        body: 'unknown outcome msg',
      });
      spool.appendInbound({
        type: 'message_upsert',
        platform: 'slack',
        sourceId: '1700000202.0001',
        channelId: 'slack:C01234ABCD',
        channelKind: 'group',
        senderRef: 'U1',
        senderKind: 'human',
        isSelfBot: false,
        sentAt: 1700000202000,
        body: 'rejected poison msg',
      });
      spool.appendInbound({
        type: 'message_redact',
        platform: 'slack',
        sourceId: '1700000203.0001',
        channelId: 'slack:C01234ABCD',
        redactedAt: 1700000203000,
        reason: 'source_deleted',
      });

      const deadLetters: string[] = [];
      let ingestCall = 0;
      const fakeClient = {
        signalIngest: () => {
          ingestCall += 1;
          if (ingestCall === 1) {
            return Promise.resolve({ unknown: true, id: 'cmd-1' });
          }
          return Promise.resolve({
            outcome: 'rejected',
            rejection: { code: 'invalid_payload', message: 'bad signal' },
            at: 1,
          });
        },
        signalGet: () => Promise.reject(Object.assign(new Error('socket ECONNRESET'), { code: 'ECONNRESET' })),
        submit: () => Promise.resolve({ outcome: 'accepted', events: [], at: 1 }),
      } as unknown as SheepdogClient;

      await expect(
        drainSpoolBatch({
          spool,
          client: fakeClient,
          onDeadLetter: (_id, reason) => deadLetters.push(reason),
        }),
      ).rejects.toThrow(/ECONNRESET/);

      // Event 1 ({unknown:true}) MUST remain pending; Event 2 (rejected) -> dead_letter; Event 3 (redact after ECONNRESET) MUST remain pending!
      expect(spool.countPending()).toBe(2);
      expect(spool.countDeadLettered()).toBe(1);
      expect(deadLetters[0]).toContain('invalid_payload');

      // Missing handler for action_callback MUST throw rather than silently marking ingested!
      const dir2 = makeTempDir('sd2-spool-cb-');
      const spool2 = new ChannelInboundSpool({ dataDir: dir2 });
      try {
        spool2.appendInbound({
          type: 'action_callback',
          platform: 'slack',
          callbackId: 'cb-1',
          tokenId: 'act_' + '0'.repeat(32),
          senderSource: 'slack',
          senderRef: 'U_OWNER',
          externalChannelId: 'D01234OWNER',
          externalMessageId: '1700000999.0001',
          clickedAt: 1700000999000,
        });
        await expect(drainSpoolBatch({ spool: spool2, client: fakeClient })).rejects.toThrow(
          /onActionCallback/,
        );
        expect(spool2.countPending()).toBe(1);
      } finally {
        spool2.close();
      }
    } finally {
      spool.close();
    }
  });

  it('Wave 2 P1-1 regression: scopes spool dedupKey and signalId by channelId so same native message IDs across chats never collide', async () => {
    const dir = makeTempDir('sd2-cross-chat-');
    const daemon = await startGatedDaemon({
      dataDir: dir,
      tickIntervalMs: 0,
      queuePollIntervalMs: 0,
      gate: { profile: STARTER_PROFILE, profileStateDir: dir },
    });
    daemons.push(daemon);

    const chTok = addToken(dir, 'system:channel').token;
    const chClient = new SheepdogClient({ dataDir: dir, token: chTok });
    const spool = new ChannelInboundSpool({ dataDir: dir });

    try {
      // Two different Telegram supergroups both emitting identical native sourceId '5'
      const tgA = spool.appendInbound({
        type: 'message_upsert',
        platform: 'telegram',
        sourceId: '5',
        channelId: 'telegram:-1001',
        channelKind: 'group',
        senderRef: '111',
        senderKind: 'human',
        isSelfBot: false,
        sentAt: 1750000001000,
        body: 'Message 5 in chat A',
      });
      const tgB = spool.appendInbound({
        type: 'message_upsert',
        platform: 'telegram',
        sourceId: '5',
        channelId: 'telegram:-1002',
        channelKind: 'group',
        senderRef: '222',
        senderKind: 'human',
        isSelfBot: false,
        sentAt: 1750000002000,
        body: 'Message 5 in chat B',
      });
      expect(tgA.inserted).toBe(true);
      expect(tgB.inserted).toBe(true);
      expect(tgA.dedupKey).not.toBe(tgB.dedupKey);

      // Two different Slack channels emitting identical ts
      const slA = spool.appendInbound({
        type: 'message_upsert',
        platform: 'slack',
        sourceId: '1750000005.000001',
        channelId: 'slack:CAAA001',
        channelKind: 'group',
        senderRef: 'U1',
        senderKind: 'human',
        isSelfBot: false,
        sentAt: 1750000005000,
        body: 'Slack A',
      });
      const slB = spool.appendInbound({
        type: 'message_upsert',
        platform: 'slack',
        sourceId: '1750000005.000001',
        channelId: 'slack:CBBB002',
        channelKind: 'group',
        senderRef: 'U2',
        senderKind: 'human',
        isSelfBot: false,
        sentAt: 1750000005000,
        body: 'Slack B',
      });
      expect(slA.inserted).toBe(true);
      expect(slB.inserted).toBe(true);
      expect(slA.dedupKey).not.toBe(slB.dedupKey);

      const drained = await drainSpoolBatch({ spool, client: chClient });
      expect(drained).toBe(4);
      expect(spool.countPending()).toBe(0);

      // Revising chat B's message '5' MUST NOT alter chat A's signal!
      spool.appendInbound({
        type: 'message_revise',
        platform: 'telegram',
        sourceId: '5',
        channelId: 'telegram:-1002',
        channelKind: 'group',
        senderRef: '222',
        isSelfBot: false,
        revisedAt: 1750000009000,
        body: 'Edited message 5 in chat B',
      });
      const drainedRev = await drainSpoolBatch({ spool, client: chClient });
      expect(drainedRev).toBe(1);

      const sigA = await chClient.signalGet('telegram:telegram:-1001:5');
      const sigB = await chClient.signalGet('telegram:telegram:-1002:5');
      expect(sigA.signal.rev).toBe(1);
      expect(sigB.signal.rev).toBe(2);
    } finally {
      spool.close();
    }
  });
});
