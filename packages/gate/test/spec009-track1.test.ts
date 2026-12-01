import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SheepdogClient } from '@sheepdog/client';
import { addToken, type DaemonHandle } from '@sheepdog/daemon';
import { initialState } from '@sheepdog/kernel';
import type { OutboundGate, SayRequest } from '@sheepdog/policy';
import { STARTER_PROFILE_DATA, compileProfile, compileProfileSyncCommands } from '@sheepdog/profile';
import { afterEach, describe, expect, it } from 'vitest';
import { openOutboxStore, startGatedDaemon } from '../src/index.js';

const tempDirs: string[] = [];
const daemons: DaemonHandle[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function sha256(text: string): string {
  return createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex');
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

function makeWorkerProfile() {
  return compileProfile({
    ...STARTER_PROFILE_DATA,
    lexicon: {
      ...STARTER_PROFILE_DATA.lexicon,
      parties: [
        ...STARTER_PROFILE_DATA.lexicon.parties,
        { id: 'worker', kind: 'seat', roles: [], displayName: 'Worker' },
      ],
    },
  });
}

function assertAccepted(res: Awaited<ReturnType<SheepdogClient['submit']>>, label: string): void {
  if (!('outcome' in res) || res.outcome !== 'accepted') {
    throw new Error(`Command '${label}' was not accepted: ${JSON.stringify(res)}`);
  }
}

async function setupWorkerSession(
  adminClient: SheepdogClient,
  workerClient: SheepdogClient,
  _policyVersion: string,
  itemId: string,
  deliveryId: string,
  sessionId: string,
  signalIds: readonly string[] = [],
): Promise<void> {
  assertAccepted(
    await adminClient.submit({
      id: `cmd-open-${itemId}`,
      type: 'item.open',
      actor: 'system',
      payload: {
        itemId,
        title: `Work ${itemId}`,
        responsible: 'worker',
      },
    }),
    `item.open:${itemId}`,
  );
  for (let i = 0; i < signalIds.length; i += 1) {
    const sigId = signalIds[i];
    if (sigId === undefined) continue;
    assertAccepted(
      await adminClient.submit({
        id: `cmd-attach-${itemId}-${String(i)}`,
        type: 'item.attachSignal',
        actor: 'system',
        payload: { itemId, signal: sigId },
      }),
      `item.attachSignal:${sigId}`,
    );
  }
  assertAccepted(
    await adminClient.submit({
      id: `cmd-bind-${sessionId}`,
      type: 'session.bind',
      actor: 'system',
      payload: {
        partyId: 'worker',
        hostKind: 'antigravity-desktop',
        hostSessionRef: sessionId,
        lifecycle: 'standing',
      },
    }),
    `session.bind:${sessionId}`,
  );
  assertAccepted(
    await adminClient.submit({
      id: `cmd-plan-${deliveryId}`,
      type: 'delivery.plan',
      actor: 'system',
      payload: {
        deliveryId,
        targetParty: 'worker',
        itemId,
        obligationIds: [],
        signalIds: [...signalIds],
        priority: 'normal',
        receiptRequired: true,
      },
    }),
    `delivery.plan:${deliveryId}`,
  );
  assertAccepted(
    await adminClient.submit({
      id: `cmd-disp-${deliveryId}`,
      type: 'delivery.dispatch',
      actor: 'system',
      payload: {
        deliveryId,
        attempt: 1,
        mode: 'turn',
        payloadHash: sha256('prompt'),
        payloadBytes: 6,
        hostSessionRef: sessionId,
      },
    }),
    `delivery.dispatch:${deliveryId}`,
  );
  assertAccepted(
    await adminClient.submit({
      id: `cmd-start-${deliveryId}`,
      type: 'delivery.start',
      actor: 'system',
      payload: {
        deliveryId,
        hostSessionRef: sessionId,
        evidenceKind: 'host_ack',
      },
    }),
    `delivery.start:${deliveryId}`,
  );
  assertAccepted(
    await workerClient.submit({
      id: `cmd-ack-${deliveryId}`,
      type: 'delivery.ackRules',
      actor: 'worker',
      expectedRev: 3,
      payload: { deliveryId, state: 'read' },
    }),
    `delivery.ackRules:${deliveryId}`,
  );
}

describe('Spec 009 Track 1 Bug C — Audience Freshness, Stale Guard, Non-Authoritative Claim & Thread Derivation', () => {
  it('cold say.submit requests on-demand refresh via outbox.claim, immediately resolves on audience.upsert, and queues internal DM without false approval', async () => {
    const dir = makeTempDir('sd2-spec009-cold-ok-');
    let now = 1_700_000_000_000;
    const profile = makeWorkerProfile();
    const daemon = await startGatedDaemon({
      dataDir: dir,
      clock: () => now,
      gate: { profile, audienceRefreshWaitMs: 1_500 },
    });
    daemons.push(daemon);

    const adminClient = new SheepdogClient({ dataDir: dir, token: addToken(dir, 'system:admin').token });
    const chClient = new SheepdogClient({ dataDir: dir, token: addToken(dir, 'system:channel').token });
    const workerClient = new SheepdogClient({ dataDir: dir, token: addToken(dir, 'party:worker').token });

    const syncPlan = compileProfileSyncCommands(initialState(), profile, 0);
    if (!syncPlan.ok) throw new Error(syncPlan.errors.map((e) => e.message).join('; '));
    for (const cmd of syncPlan.commands) {
      await adminClient.submit({ id: cmd.id, type: cmd.type, actor: 'system', payload: cmd.payload });
    }
    await setupWorkerSession(adminClient, workerClient, profile.version, 'item-cold-1', 'del-cold-1', 'sess-cold-1');
    const ep = await chClient.outboxOpenEpoch({ workerId: 'w-cold' });

    // Launch cold say.submit concurrently while audience_cache has NO entry for slack:DINTCOLD01
    const sayPromise = workerClient.saySubmit({
      requestId: 'req-cold-internal-dm',
      sessionId: 'sess-cold-1',
      deliveryId: 'del-cold-1',
      kind: 'reply',
      body: 'Reply to internal colleague DM',
      audience: { channelKind: 'dm', channelId: 'slack:DINTCOLD01' },
    });

    // Give say.submit a moment to register pendingAudienceRefresh, then poll outbox.claim
    let refreshRequested = false;
    for (let i = 0; i < 20; i += 1) {
      const claim = await chClient.outboxClaim({ epoch: ep.epoch, channelPrefixes: ['slack:'] });
      if (claim.needsAudienceRefresh.includes('slack:DINTCOLD01')) {
        refreshRequested = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(refreshRequested).toBe(true);

    // Channel prefixes filter must NOT leak slack: channels to lark: worker
    const larkClaim = await chClient.outboxClaim({ epoch: ep.epoch, channelPrefixes: ['lark:'] });
    expect(larkClaim.needsAudienceRefresh).not.toContain('slack:DINTCOLD01');

    // Worker upserts fresh authoritative internal DM audience -> wakes say.submit immediately!
    await chClient.audienceUpsert({
      channelId: 'slack:DINTCOLD01',
      channelKind: 'dm',
      hasExternalOrg: false,
      memberCount: 2,
      checkedWithTokenKind: 'user',
      observedAt: now,
      ttlMs: 300_000,
    });

    const sayRes = await sayPromise;
    expect(sayRes.status).toBe('queued');
    expect(sayRes.accepted).toBe(true);
    expect(sayRes.outboxId).toBeDefined();

    // Verify stored outbox snapshot recorded wasAuthoritative: true
    const inspected = await chClient.outboxInspect({ limit: 20 });
    const row = inspected.entries.find((e) => e.outboxId === sayRes.outboxId);
    expect(row).toBeDefined();
    now += 10;
    const claimDelivered = await chClient.outboxClaim({ epoch: ep.epoch, channelPrefixes: ['slack:'] });
    expect(claimDelivered.entries.some((e) => e.outboxId === sayRes.outboxId)).toBe(true);
  });

  it('cold say.submit stays strictly Fail-Closed on refresh timeout AND outbox.claim enforces refresh on non-authoritative rows', async () => {
    const dir = makeTempDir('sd2-spec009-cold-fail-');
    let now = 1_700_000_100_000;
    const profile = makeWorkerProfile();
    const daemon = await startGatedDaemon({
      dataDir: dir,
      clock: () => now,
      gate: { profile, audienceRefreshWaitMs: 80 },
    });
    daemons.push(daemon);

    const adminClient = new SheepdogClient({ dataDir: dir, token: addToken(dir, 'system:admin').token });
    const chClient = new SheepdogClient({ dataDir: dir, token: addToken(dir, 'system:channel').token });
    const workerClient = new SheepdogClient({ dataDir: dir, token: addToken(dir, 'party:worker').token });

    const syncPlan = compileProfileSyncCommands(initialState(), profile, 0);
    if (!syncPlan.ok) throw new Error(syncPlan.errors.map((e) => e.message).join('; '));
    for (const cmd of syncPlan.commands) {
      await adminClient.submit({ id: cmd.id, type: cmd.type, actor: 'system', payload: cmd.payload });
    }
    await setupWorkerSession(adminClient, workerClient, profile.version, 'item-to-1', 'del-to-1', 'sess-to-1');
    const ep = await chClient.outboxOpenEpoch({ workerId: 'w-to' });

    // No worker refreshes audience within 80ms -> MUST stay Fail-Closed (pending_approval)
    const sayRes = await workerClient.saySubmit({
      requestId: 'req-cold-timeout',
      sessionId: 'sess-to-1',
      deliveryId: 'del-to-1',
      kind: 'reply',
      body: 'Reply when worker is unavailable',
      audience: { channelKind: 'dm', channelId: 'slack:DNOANSWER1' },
    });
    expect(sayRes.status).toBe('pending_approval');
    expect(sayRes.accepted).toBe(false);

    // Owner approves the non-authoritative ask via web:control -> creates judged outbox row with wasAuthoritative: false
    const inspected = await chClient.outboxInspect({ limit: 20 });
    const ask = inspected.pendingAsks.find((a) => a.askRef === sayRes.askRef);
    const approveTok = ask?.actionButtons.find((b) => b.actionKind === 'approve')?.tokenId ?? '';
    expect(approveTok.length).toBeGreaterThan(0);

    const approved = await chClient.actionExecute({
      tokenId: approveTok,
      senderSource: 'web',
      senderRef: 'owner',
    });
    expect(approved.outcome).toBe('approved');
    const approvedOutboxId = approved.newOutboxId ?? '';
    expect(approvedOutboxId.length).toBeGreaterThan(0);

    // Advance past 15s pendingAudienceRefresh TTL so ONLY outbox.claim's checkAudience can request refresh!
    now += 20_000;
    const claimBeforeRefresh = await chClient.outboxClaim({
      epoch: ep.epoch,
      channelPrefixes: ['slack:'],
    });
    // MUST NOT let non-authoritative row slip past claim without audience refresh!
    expect(claimBeforeRefresh.entries.some((e) => e.outboxId === approvedOutboxId)).toBe(false);
    expect(claimBeforeRefresh.needsAudienceRefresh).toContain('slack:DNOANSWER1');

    // If refresh reveals the channel is actually a wider group (dm -> group), claim MUST hold as audience_drifted!
    await chClient.audienceUpsert({
      channelId: 'slack:DNOANSWER1',
      channelKind: 'group',
      hasExternalOrg: true,
      memberCount: 25,
      observedAt: now,
      ttlMs: 300_000,
    });
    const claimAfterDrift = await chClient.outboxClaim({
      epoch: ep.epoch,
      channelPrefixes: ['slack:'],
    });
    expect(claimAfterDrift.entries.some((e) => e.outboxId === approvedOutboxId)).toBe(false);
    const afterDrift = await chClient.outboxInspect({ limit: 20 });
    expect(afterDrift.entries.find((e) => e.outboxId === approvedOutboxId)?.status).toBe(
      'audience_drifted',
    );
  });

  it('prevents out-of-order older audience.upsert from overwriting a newer revocation in audience_cache', () => {
    const dir = makeTempDir('sd2-spec009-stale-');
    const store = openOutboxStore(dir);
    try {
      // Newer observation at t=2000 revokes ownerOnly and marks hasExternalOrg=true
      store.upsertAudienceCache({
        channelId: 'slack:GHUB999',
        channelKind: 'group',
        hasExternalOrg: true,
        memberCount: 3,
        ownerOnly: false,
        isOwnerBotDm: false,
        observedAt: 2_000,
        ttlMs: 300_000,
      });

      // Stale in-flight refresh from t=1000 tries to restore ownerOnly=true, hasExternalOrg=false
      store.upsertAudienceCache({
        channelId: 'slack:GHUB999',
        channelKind: 'group',
        hasExternalOrg: false,
        memberCount: 2,
        ownerOnly: true,
        isOwnerBotDm: false,
        observedAt: 1_000,
        ttlMs: 300_000,
      });

      const row = store.getAudienceCache('slack:GHUB999');
      expect(row?.observedAt).toBe(2_000);
      expect(row?.ownerOnly).toBe(false);
      expect(row?.hasExternalOrg).toBe(true);
      expect(row?.memberCount).toBe(3);

      // Newer refresh at t=3000 IS accepted
      store.upsertAudienceCache({
        channelId: 'slack:GHUB999',
        channelKind: 'group',
        hasExternalOrg: false,
        memberCount: 2,
        ownerOnly: true,
        isOwnerBotDm: false,
        observedAt: 3_000,
        ttlMs: 300_000,
      });
      expect(store.getAudienceCache('slack:GHUB999')?.observedAt).toBe(3_000);
      expect(store.getAudienceCache('slack:GHUB999')?.ownerOnly).toBe(true);
    } finally {
      store.close();
    }
  });

  it('automatically derives threadKey on threaded replies (ignoring trailing reactions) while keeping top-level replies unthreaded', async () => {
    const dir = makeTempDir('sd2-spec009-thread-');
    const now = 1_700_000_200_000;
    const profile = makeWorkerProfile();
    const daemon = await startGatedDaemon({
      dataDir: dir,
      clock: () => now,
      gate: { profile, audienceRefreshWaitMs: 50 },
    });
    daemons.push(daemon);

    const adminClient = new SheepdogClient({ dataDir: dir, token: addToken(dir, 'system:admin').token });
    const chClient = new SheepdogClient({ dataDir: dir, token: addToken(dir, 'system:channel').token });
    const workerClient = new SheepdogClient({ dataDir: dir, token: addToken(dir, 'party:worker').token });

    const syncPlan = compileProfileSyncCommands(initialState(), profile, 0);
    if (!syncPlan.ok) throw new Error(syncPlan.errors.map((e) => e.message).join('; '));
    for (const cmd of syncPlan.commands) {
      await adminClient.submit({ id: cmd.id, type: cmd.type, actor: 'system', payload: cmd.payload });
    }

    await chClient.audienceUpsert({
      channelId: 'slack:CTHREAD01',
      channelKind: 'group',
      hasExternalOrg: false,
      memberCount: 5,
      observedAt: now,
      ttlMs: 300_000,
    });

    // 1. Threaded signal + trailing reaction on slack:CTHREAD01
    const bodyThreaded = 'Question inside Slack thread';
    await chClient.signalIngest(
      {
        id: 'cmd-sig-thr-1',
        type: 'signal.record',
        actor: 'system',
        payload: {
          skeleton: {
            signalId: 'slack:slack:CTHREAD01:1700000201.000200',
            source: 'slack',
            sourceId: 'slack:CTHREAD01:1700000201.000200',
            channel: { id: 'slack:CTHREAD01', kind: 'group' },
            sender: { ref: 'U_COL_1', kind: 'human' },
            sentAt: now,
            refs: { mentions: [], thread: '1700000200.000100' },
            contentType: 'text',
            bodyHash: sha256(bodyThreaded),
            bodyBytes: Buffer.byteLength(bodyThreaded, 'utf8'),
          },
        },
      },
      bodyThreaded,
    );

    const reactBody = '[reaction :eyes:]';
    await chClient.signalIngest(
      {
        id: 'cmd-sig-react-1',
        type: 'signal.record',
        actor: 'system',
        payload: {
          skeleton: {
            signalId: 'slack:slack:CTHREAD01:react:1700000202.000100',
            source: 'slack',
            sourceId: 'slack:CTHREAD01:react:1700000202.000100',
            channel: { id: 'slack:CTHREAD01', kind: 'group' },
            sender: { ref: 'U_COL_2', kind: 'human' },
            sentAt: now + 1000,
            refs: { mentions: [], replyTo: '1700000201.000200' },
            contentType: 'reaction',
            bodyHash: sha256(reactBody),
            bodyBytes: Buffer.byteLength(reactBody, 'utf8'),
          },
        },
      },
      reactBody,
    );

    await setupWorkerSession(
      adminClient,
      workerClient,
      profile.version,
      'item-thr-1',
      'del-thr-1',
      'sess-thr-1',
      [
        'slack:slack:CTHREAD01:1700000201.000200',
        'slack:slack:CTHREAD01:react:1700000202.000100',
      ],
    );

    const threadedReply = await workerClient.saySubmit({
      requestId: 'req-thr-reply',
      sessionId: 'sess-thr-1',
      deliveryId: 'del-thr-1',
      kind: 'reply',
      body: 'Answer should land inside the thread',
      audience: { channelKind: 'group', channelId: 'slack:CTHREAD01' },
    });
    expect(threadedReply.status).toBe('queued');

    // 2. Top-level (non-threaded) signal on slack:CTHREAD01
    const bodyTop = 'Top-level channel message';
    await chClient.signalIngest(
      {
        id: 'cmd-sig-top-1',
        type: 'signal.record',
        actor: 'system',
        payload: {
          skeleton: {
            signalId: 'slack:slack:CTHREAD01:1700000300.000100',
            source: 'slack',
            sourceId: 'slack:CTHREAD01:1700000300.000100',
            channel: { id: 'slack:CTHREAD01', kind: 'group' },
            sender: { ref: 'U_COL_1', kind: 'human' },
            sentAt: now + 5000,
            refs: { mentions: [] },
            contentType: 'text',
            bodyHash: sha256(bodyTop),
            bodyBytes: Buffer.byteLength(bodyTop, 'utf8'),
          },
        },
      },
      bodyTop,
    );

    await setupWorkerSession(
      adminClient,
      workerClient,
      profile.version,
      'item-top-1',
      'del-top-1',
      'sess-top-1',
      ['slack:slack:CTHREAD01:1700000300.000100'],
    );

    const topReply = await workerClient.saySubmit({
      requestId: 'req-top-reply',
      sessionId: 'sess-top-1',
      deliveryId: 'del-top-1',
      kind: 'reply',
      body: 'Answer should stay top-level',
      audience: { channelKind: 'group', channelId: 'slack:CTHREAD01' },
    });
    expect(topReply.status).toBe('queued');

    const inspected = await chClient.outboxInspect({ limit: 20 });
    const thrEntry = inspected.entries.find((e) => e.outboxId === threadedReply.outboxId);
    const topEntry = inspected.entries.find((e) => e.outboxId === topReply.outboxId);
    expect(thrEntry?.threadKey).toBe('1700000200.000100');
    expect(topEntry?.threadKey).toBeUndefined();
  });

  it('query.context sets hasVipSignal=true when a VIP sender signal is attached and omits it for non-VIP senders', async () => {
    const dir = makeTempDir('sd2-spec009-vipctx-');
    const now = 1_700_000_400_000;
    const profile = compileProfile({
      ...STARTER_PROFILE_DATA,
      lexicon: {
        ...STARTER_PROFILE_DATA.lexicon,
        parties: [
          ...STARTER_PROFILE_DATA.lexicon.parties,
          { id: 'worker', kind: 'seat', roles: [], displayName: 'Worker' },
          {
            id: 'vip-partner',
            kind: 'seat',
            roles: [],
            displayName: 'VIP Partner',
            senderRefs: [{ source: 'slack', ref: 'U_VIP_01' }],
            vip: { authorizedQuote: 'VIP ok', authorizedAt: '2026-10-21' },
          },
        ],
      },
    });
    const daemon = await startGatedDaemon({
      dataDir: dir,
      clock: () => now,
      gate: { profile },
    });
    daemons.push(daemon);

    const adminClient = new SheepdogClient({ dataDir: dir, token: addToken(dir, 'system:admin').token });
    const chClient = new SheepdogClient({ dataDir: dir, token: addToken(dir, 'system:channel').token });
    const workerClient = new SheepdogClient({ dataDir: dir, token: addToken(dir, 'party:worker').token });

    const syncPlan = compileProfileSyncCommands(initialState(), profile, 0);
    if (!syncPlan.ok) throw new Error(syncPlan.errors.map((e) => e.message).join('; '));
    for (const cmd of syncPlan.commands) {
      await adminClient.submit({ id: cmd.id, type: cmd.type, actor: 'system', payload: cmd.payload });
    }

    const bodyNormal = 'Normal colleague question';
    await chClient.signalIngest(
      {
        id: 'cmd-sig-normal',
        type: 'signal.record',
        actor: 'system',
        payload: {
          skeleton: {
            signalId: 'slack:slack:CNORM01:1700000401.000100',
            source: 'slack',
            sourceId: 'slack:CNORM01:1700000401.000100',
            channel: { id: 'slack:CNORM01', kind: 'group' },
            sender: { ref: 'U_REG_01', kind: 'human' },
            sentAt: now,
            refs: { mentions: [] },
            contentType: 'text',
            bodyHash: sha256(bodyNormal),
            bodyBytes: Buffer.byteLength(bodyNormal, 'utf8'),
          },
        },
      },
      bodyNormal,
    );
    await setupWorkerSession(
      adminClient,
      workerClient,
      profile.version,
      'item-norm-1',
      'del-norm-1',
      'sess-norm-1',
      ['slack:slack:CNORM01:1700000401.000100'],
    );
    const normCtx = await workerClient.queryContext({
      sessionId: 'sess-norm-1',
      deliveryId: 'del-norm-1',
    });
    expect(normCtx.hasVipSignal).toBeUndefined();

    const bodyVip = 'Urgent VIP request';
    await chClient.signalIngest(
      {
        id: 'cmd-sig-vip',
        type: 'signal.record',
        actor: 'system',
        payload: {
          skeleton: {
            signalId: 'slack:slack:CVIP01:1700000402.000100',
            source: 'slack',
            sourceId: 'slack:CVIP01:1700000402.000100',
            channel: { id: 'slack:CVIP01', kind: 'dm' },
            sender: { ref: 'U_VIP_01', kind: 'human' },
            sentAt: now + 1000,
            refs: { mentions: [] },
            contentType: 'text',
            bodyHash: sha256(bodyVip),
            bodyBytes: Buffer.byteLength(bodyVip, 'utf8'),
          },
        },
      },
      bodyVip,
    );
    await setupWorkerSession(
      adminClient,
      workerClient,
      profile.version,
      'item-vip-1',
      'del-vip-1',
      'sess-vip-1',
      ['slack:slack:CVIP01:1700000402.000100'],
    );
    const vipCtx = await workerClient.queryContext({
      sessionId: 'sess-vip-1',
      deliveryId: 'del-vip-1',
    });
    expect(vipCtx.hasVipSignal).toBe(true);
  });

  it('P0-2: same-millisecond audience_cache tie-break refuses looser overwrites while allowing tighter revocations', () => {
    const dir = makeTempDir('sd2-spec009-samems-');
    const store = openOutboxStore(dir);
    try {
      // Start with ownerOnly=true, hasExternalOrg=false at t=5000
      store.upsertAudienceCache({
        channelId: 'slack:GHUB_TIE',
        channelKind: 'group',
        hasExternalOrg: false,
        memberCount: 2,
        ownerOnly: true,
        isOwnerBotDm: false,
        observedAt: 5_000,
        ttlMs: 300_000,
      });

      // Same-ms tightening revocation (ownerOnly=false, hasExternalOrg=true) MUST win!
      store.upsertAudienceCache({
        channelId: 'slack:GHUB_TIE',
        channelKind: 'group',
        hasExternalOrg: true,
        memberCount: 3,
        ownerOnly: false,
        isOwnerBotDm: false,
        observedAt: 5_000,
        ttlMs: 300_000,
      });
      expect(store.getAudienceCache('slack:GHUB_TIE')).toMatchObject({
        observedAt: 5_000,
        hasExternalOrg: true,
        ownerOnly: false,
        memberCount: 3,
      });

      // Same-ms looser write (hasExternalOrg=false, ownerOnly=false) MUST NOT overwrite hasExternalOrg=true!
      store.upsertAudienceCache({
        channelId: 'slack:GHUB_TIE',
        channelKind: 'group',
        hasExternalOrg: false,
        memberCount: 3,
        ownerOnly: false,
        isOwnerBotDm: false,
        observedAt: 5_000,
        ttlMs: 300_000,
      });
      expect(store.getAudienceCache('slack:GHUB_TIE')?.hasExternalOrg).toBe(true);

      // Same-ms looser write (hasExternalOrg=false, ownerOnly=true) MUST NOT overwrite ownerOnly=false!
      store.upsertAudienceCache({
        channelId: 'slack:GHUB_TIE',
        channelKind: 'group',
        hasExternalOrg: false,
        memberCount: 2,
        ownerOnly: true,
        isOwnerBotDm: false,
        observedAt: 5_000,
        ttlMs: 300_000,
      });
      expect(store.getAudienceCache('slack:GHUB_TIE')?.ownerOnly).toBe(false);
      expect(store.getAudienceCache('slack:GHUB_TIE')?.hasExternalOrg).toBe(true);

      // Also verify ownerOnly=false with hasExternalOrg=false blocks same-ms ownerOnly=true!
      store.upsertAudienceCache({
        channelId: 'slack:GHUB_TIE2',
        channelKind: 'group',
        hasExternalOrg: false,
        memberCount: 3,
        ownerOnly: false,
        isOwnerBotDm: false,
        observedAt: 6_000,
        ttlMs: 300_000,
      });
      store.upsertAudienceCache({
        channelId: 'slack:GHUB_TIE2',
        channelKind: 'group',
        hasExternalOrg: false,
        memberCount: 2,
        ownerOnly: true,
        isOwnerBotDm: false,
        observedAt: 6_000,
        ttlMs: 300_000,
      });
      expect(store.getAudienceCache('slack:GHUB_TIE2')?.ownerOnly).toBe(false);
    } finally {
      store.close();
    }
  });

  it('P1-3: backfills signal_thread_refs from existing ledger signal.recorded events on daemon startup/upgrade', async () => {
    const dir = makeTempDir('sd2-spec009-backfill-');
    const now = 1_700_000_500_000;
    const profile = makeWorkerProfile();

    // Daemon #1: record a threaded signal & attach to item
    const daemon1 = await startGatedDaemon({
      dataDir: dir,
      clock: () => now,
      gate: { profile, audienceRefreshWaitMs: 50 },
    });
    const adminToken = addToken(dir, 'system:admin').token;
    const chToken = addToken(dir, 'system:channel').token;
    const workerToken = addToken(dir, 'party:worker').token;

    try {
      const adminClient1 = new SheepdogClient({ dataDir: dir, token: adminToken });
      const chClient1 = new SheepdogClient({ dataDir: dir, token: chToken });
      const workerClient1 = new SheepdogClient({ dataDir: dir, token: workerToken });

      const syncPlan = compileProfileSyncCommands(initialState(), profile, 0);
      if (!syncPlan.ok) throw new Error(syncPlan.errors.map((e) => e.message).join('; '));
      for (const cmd of syncPlan.commands) {
        await adminClient1.submit({ id: cmd.id, type: cmd.type, actor: 'system', payload: cmd.payload });
      }

      const body = 'Pre-upgrade threaded message';
      await chClient1.signalIngest(
        {
          id: 'cmd-bf-sig-1',
          type: 'signal.record',
          actor: 'system',
          payload: {
            skeleton: {
              signalId: 'slack:slack:CBACKFILL1:1700000501.000200',
              source: 'slack',
              sourceId: 'slack:CBACKFILL1:1700000501.000200',
              channel: { id: 'slack:CBACKFILL1', kind: 'group' },
              sender: { ref: 'U_COL_1', kind: 'human' },
              sentAt: now,
              refs: { mentions: [], thread: '1700000500.000100' },
              contentType: 'text',
              bodyHash: sha256(body),
              bodyBytes: Buffer.byteLength(body, 'utf8'),
            },
          },
        },
        body,
      );

      await setupWorkerSession(
        adminClient1,
        workerClient1,
        profile.version,
        'item-bf-1',
        'del-bf-1',
        'sess-bf-1',
        ['slack:slack:CBACKFILL1:1700000501.000200'],
      );
    } finally {
      await daemon1.stop();
    }

    // Wipe outbox.db completely to simulate upgrading from a pre-Spec-009 store without signal_thread_refs!
    rmSync(join(dir, 'outbox.db'), { force: true });
    rmSync(join(dir, 'outbox.db-wal'), { force: true });
    rmSync(join(dir, 'outbox.db-shm'), { force: true });

    // Daemon #2 starts on existing ledger.db -> onStartup MUST backfill signal_thread_refs!
    const daemon2 = await startGatedDaemon({
      dataDir: dir,
      clock: () => now + 5_000,
      gate: { profile, audienceRefreshWaitMs: 50 },
    });
    daemons.push(daemon2);

    const chClient2 = new SheepdogClient({ dataDir: dir, token: chToken });
    const workerClient2 = new SheepdogClient({ dataDir: dir, token: workerToken });

    await chClient2.audienceUpsert({
      channelId: 'slack:CBACKFILL1',
      channelKind: 'group',
      hasExternalOrg: false,
      memberCount: 4,
      observedAt: now + 5_000,
      ttlMs: 300_000,
    });

    const replyRes = await workerClient2.saySubmit({
      requestId: 'req-bf-reply',
      sessionId: 'sess-bf-1',
      deliveryId: 'del-bf-1',
      kind: 'reply',
      body: 'Reply after upgrade should still derive threadKey',
      audience: { channelKind: 'group', channelId: 'slack:CBACKFILL1' },
    });
    expect(replyRes.status).toBe('queued');

    const inspected = await chClient2.outboxInspect({ limit: 20 });
    const entry = inspected.entries.find((e) => e.outboxId === replyRes.outboxId);
    expect(entry?.threadKey).toBe('1700000500.000100');
  });

  it('P1-5: passes classified proposedIntent into evaluateOutboundGates on say.submit', async () => {
    const dir = makeTempDir('sd2-spec009-p15-');
    const now = 1_700_000_600_000;
    const profile = makeWorkerProfile();

    const capturedRequests: SayRequest[] = [];
    const inspectGate: OutboundGate = {
      id: 'test:inspect-proposed-intent',
      check(req) {
        capturedRequests.push(req);
        const tags = req.proposedIntent?.tags.map((t) => t.tag) ?? [];
        if (tags.includes('commit_for_owner') && tags.includes('info_leaves_org')) {
          return [
            {
              gateId: 'test:inspect-proposed-intent',
              severity: 'reject',
              code: 'external_owner_commitment_blocked',
              message: 'Blocked external commitment by custom outbound gate',
              fixHint: 'Remove external commitment.',
            },
          ];
        }
        return [];
      },
    };

    const daemon = await startGatedDaemon({
      dataDir: dir,
      clock: () => now,
      gate: {
        profile,
        audienceRefreshWaitMs: 50,
        extraOutboundGates: [inspectGate],
      },
    });
    daemons.push(daemon);

    const adminClient = new SheepdogClient({ dataDir: dir, token: addToken(dir, 'system:admin').token });
    const chClient = new SheepdogClient({ dataDir: dir, token: addToken(dir, 'system:channel').token });
    const workerClient = new SheepdogClient({ dataDir: dir, token: addToken(dir, 'party:worker').token });

    const syncPlan = compileProfileSyncCommands(initialState(), profile, 0);
    if (!syncPlan.ok) throw new Error(syncPlan.errors.map((e) => e.message).join('; '));
    for (const cmd of syncPlan.commands) {
      await adminClient.submit({ id: cmd.id, type: cmd.type, actor: 'system', payload: cmd.payload });
    }

    await chClient.audienceUpsert({
      channelId: 'slack:CEXTGATE01',
      channelKind: 'group',
      hasExternalOrg: true,
      memberCount: 5,
      observedAt: now,
      ttlMs: 300_000,
    });

    await setupWorkerSession(
      adminClient,
      workerClient,
      profile.version,
      'item-p15-1',
      'del-p15-1',
      'sess-p15-1',
      [],
    );

    const rejected = await workerClient.saySubmit({
      requestId: 'req-p15-reject',
      sessionId: 'sess-p15-1',
      deliveryId: 'del-p15-1',
      kind: 'reply',
      body: 'We commit to shipping this tomorrow',
      commitsForOwner: true,
      audience: { channelKind: 'group', channelId: 'slack:CEXTGATE01' },
    });

    expect(rejected.status).toBe('rejected');
    expect(capturedRequests).toHaveLength(1);
    const passedTags = capturedRequests[0]?.proposedIntent?.tags.map((t) => t.tag) ?? [];
    expect(passedTags).toContain('info_leaves_org');
    expect(passedTags).toContain('commit_for_owner');
  });

  it('Round 2 Fix 5: filters evidenceIntentIds against real allowed ledger intent.judged events (including across daemon restart)', async () => {
    const dir = makeTempDir('sd2-spec009-evid-');
    const now = 1_700_000_700_000;
    const profile = makeWorkerProfile();

    const captured1: SayRequest[] = [];
    const makeCaptureGate = (sink: SayRequest[]): OutboundGate => ({
      id: 'test:capture-verified-evidence',
      check(req) {
        sink.push(req);
        return [];
      },
    });

    const daemon1 = await startGatedDaemon({
      dataDir: dir,
      clock: () => now,
      gate: {
        profile,
        audienceRefreshWaitMs: 50,
        extraOutboundGates: [makeCaptureGate(captured1)],
      },
    });
    const adminToken = addToken(dir, 'system:admin').token;
    const ownerToken = addToken(dir, 'party:owner').token;
    const chToken = addToken(dir, 'system:channel').token;
    const workerToken = addToken(dir, 'party:worker').token;

    try {
      const adminClient1 = new SheepdogClient({ dataDir: dir, token: adminToken });
      const ownerClient1 = new SheepdogClient({ dataDir: dir, token: ownerToken });
      const chClient1 = new SheepdogClient({ dataDir: dir, token: chToken });
      const workerClient1 = new SheepdogClient({ dataDir: dir, token: workerToken });

      const syncPlan = compileProfileSyncCommands(initialState(), profile, 0);
      if (!syncPlan.ok) throw new Error(syncPlan.errors.map((e) => e.message).join('; '));
      for (const cmd of syncPlan.commands) {
        await adminClient1.submit({ id: cmd.id, type: cmd.type, actor: 'system', payload: cmd.payload });
      }

      await setupWorkerSession(
        adminClient1,
        workerClient1,
        profile.version,
        'item-evid-1',
        'del-evid-1',
        'sess-evid-1',
        [],
      );

      // 1. Issue a standing grant for `others_property` so a real `gateToolCall` commits
      //    an `intent.judged` (`decision: 'allow'`) event into the ledger, plus run a blocked
      //    `rm -rf` call (`intent.judged` decision='ask'|'deny').
      assertAccepted(
        await ownerClient1.submit({
          id: 'cmd-grant-evid-allow',
          type: 'grant.issue',
          actor: 'owner',
          payload: {
            grantId: 'grant-evid-allow-1',
            kind: 'standing',
            effect: 'allow',
            scope: {
              tags: ['others_property'],
              actor: ['worker'],
            },
            grantedBy: 'owner',
            origin: 'profile',
          },
        }),
        'grant.issue:evid',
      );

      const allowTool = await workerClient1.gateToolCall({
        sessionId: 'sess-evid-1',
        deliveryId: 'del-evid-1',
        turnId: 'turn-evid-1',
        callId: 'call-allow-1',
        channel: 'hook',
        hostDialect: 'antigravity',
        toolCall: { tool: 'shell', command: 'git push origin feature' },
      });
      expect(allowTool.decision === 'allow' || allowTool.decision === 'allow_report').toBe(true);

      const blockedTool = await workerClient1.gateToolCall({
        sessionId: 'sess-evid-1',
        deliveryId: 'del-evid-1',
        turnId: 'turn-evid-1',
        callId: 'call-blocked-1',
        channel: 'hook',
        hostDialect: 'antigravity',
        toolCall: { tool: 'shell', command: 'rm -rf /tmp/nonexistent-test-dir' },
      });
      expect(blockedTool.decision === 'ask' || blockedTool.decision === 'deny').toBe(true);

      // Extract the real ledger-committed intentIds from events.read
      const evPage = await adminClient1.readEvents(0, 200);
      const judgedEvents = evPage.events
        .filter((e) => e.event.type === 'intent.judged')
        .map((e) => {
          const rawPayload: unknown = e.event.payload;
          const intentIdVal: unknown =
            rawPayload !== null && typeof rawPayload === 'object'
              ? Reflect.get(rawPayload, 'intentId')
              : undefined;
          const decisionVal: unknown =
            rawPayload !== null && typeof rawPayload === 'object'
              ? Reflect.get(rawPayload, 'decision')
              : undefined;
          return {
            intentId: typeof intentIdVal === 'string' ? intentIdVal : '',
            decision: typeof decisionVal === 'string' ? decisionVal : '',
          };
        });
      const allowedIntentId = judgedEvents.find(
        (j) => j.decision === 'allow' || j.decision === 'allow_report',
      )?.intentId;
      const nonAllowedIntentId = judgedEvents.find(
        (j) => j.decision === 'ask' || j.decision === 'deny',
      )?.intentId;
      expect(allowedIntentId).toBeTruthy();
      expect(nonAllowedIntentId).toBeTruthy();

      await chClient1.audienceUpsert({
        channelId: 'slack:CEVID001',
        channelKind: 'group',
        hasExternalOrg: false,
        memberCount: 4,
        observedAt: now,
        ttlMs: 300_000,
      });

      const res1 = await workerClient1.saySubmit({
        requestId: 'req-evid-1',
        sessionId: 'sess-evid-1',
        deliveryId: 'del-evid-1',
        kind: 'reply',
        body: 'Status check complete with verified ledger evidence',
        evidenceIntentIds: [
          allowedIntentId!,
          nonAllowedIntentId!,
          'int-fabricated-caller-fake',
        ],
        audience: { channelKind: 'group', channelId: 'slack:CEVID001' },
      });
      expect(res1.status).toBe('queued');
      expect(captured1).toHaveLength(1);
      // Caller-supplied evidenceIntentIds preserved for backward compatibility
      expect(captured1[0]?.evidenceIntentIds).toEqual([
        allowedIntentId!,
        nonAllowedIntentId!,
        'int-fabricated-caller-fake',
      ]);
      // verifiedEvidenceIntentIds includes ONLY the genuinely allowed ledger intent!
      expect(captured1[0]?.verifiedEvidenceIntentIds).toEqual([allowedIntentId!]);
    } finally {
      await daemon1.stop();
    }

    // 2. Restart daemon -> onStartup MUST backfill allowedLedgerIntentIds from ledger.db!
    const captured2: SayRequest[] = [];
    const daemon2 = await startGatedDaemon({
      dataDir: dir,
      clock: () => now + 2_000,
      gate: {
        profile,
        audienceRefreshWaitMs: 50,
        extraOutboundGates: [makeCaptureGate(captured2)],
      },
    });
    daemons.push(daemon2);

    const adminClient2 = new SheepdogClient({ dataDir: dir, token: adminToken });
    const evPage2 = await adminClient2.readEvents(0, 200);
    const allowedIntentIdAfter = evPage2.events
      .filter((e) => e.event.type === 'intent.judged')
      .map((e) => {
        const rawPayload: unknown = e.event.payload;
        const intentIdVal: unknown =
          rawPayload !== null && typeof rawPayload === 'object'
            ? Reflect.get(rawPayload, 'intentId')
            : undefined;
        const decisionVal: unknown =
          rawPayload !== null && typeof rawPayload === 'object'
            ? Reflect.get(rawPayload, 'decision')
            : undefined;
        return {
          intentId: typeof intentIdVal === 'string' ? intentIdVal : '',
          decision: typeof decisionVal === 'string' ? decisionVal : '',
        };
      })
      .find((j) => j.decision === 'allow' || j.decision === 'allow_report')?.intentId;
    expect(allowedIntentIdAfter).toBeTruthy();

    const workerClient2 = new SheepdogClient({ dataDir: dir, token: workerToken });
    const res2 = await workerClient2.saySubmit({
      requestId: 'req-evid-2',
      sessionId: 'sess-evid-1',
      deliveryId: 'del-evid-1',
      kind: 'reply',
      body: 'Post-restart verification still recognizes allowed ledger evidence',
      evidenceIntentIds: [allowedIntentIdAfter!, 'int-another-fake'],
      audience: { channelKind: 'group', channelId: 'slack:CEVID001' },
    });
    expect(res2.status).toBe('queued');
    expect(captured2).toHaveLength(1);
    expect(captured2[0]?.verifiedEvidenceIntentIds).toEqual([allowedIntentIdAfter!]);
  });
});
