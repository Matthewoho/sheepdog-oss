import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SheepdogClient } from '@sheepdog/client';
import { addToken, type DaemonHandle } from '@sheepdog/daemon';
import { initialState } from '@sheepdog/kernel';
import { STARTER_PROFILE_DATA, compileProfile, compileProfileSyncCommands } from '@sheepdog/profile';
import { startGatedDaemon } from '../src/index.js';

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

function makeMultiPlatformProfile() {
  return compileProfile({
    ...STARTER_PROFILE_DATA,
    lexicon: {
      ...STARTER_PROFILE_DATA.lexicon,
      parties: [
        {
          id: 'owner',
          kind: 'seat',
          roles: ['owner'],
          displayName: 'Owner',
          senderRefs: [
            { source: 'slack', ref: 'U_TEST_OWNER' },
            { source: 'lark', ref: 'ou_test_owner_0001' },
          ],
        },
        {
          id: 'triage',
          kind: 'seat',
          roles: ['triage'],
          displayName: 'Triage',
        },
        {
          id: 'worker',
          kind: 'seat',
          roles: [],
          displayName: 'Worker',
          senderRefs: [
            { source: 'slack', ref: 'U_TEST_PEER' },
            { source: 'lark', ref: 'ou_test_peer_0001' },
          ],
        },
      ],
    },
  });
}

async function setupActiveWorkerDelivery(
  adminClient: SheepdogClient,
  workerClient: SheepdogClient,
  suffix: string,
): Promise<{ readonly sessionId: string; readonly deliveryId: string; readonly itemId: string }> {
  const sessionId = `sess-w0-${suffix}`;
  const itemId = `item-w0-${suffix}`;
  const deliveryId = `del-w0-${suffix}`;

  await adminClient.submit({
    id: `bind-${suffix}`,
    type: 'session.bind',
    actor: 'system',
    payload: {
      hostSessionRef: sessionId,
      partyId: 'worker',
      hostKind: 'antigravity-desktop',
      lifecycle: 'standing',
    },
  });
  await adminClient.submit({
    id: `open-${suffix}`,
    type: 'item.open',
    actor: 'system',
    payload: { itemId, title: `Wave0 Test ${suffix}`, responsible: 'worker' },
  });
  await adminClient.submit({
    id: `plan-${suffix}`,
    type: 'delivery.plan',
    actor: 'system',
    payload: {
      deliveryId,
      targetParty: 'worker',
      itemId,
      obligationIds: [],
      signalIds: [],
      priority: 'normal',
      receiptRequired: false,
    },
  });
  await adminClient.submit({
    id: `disp-${suffix}`,
    type: 'delivery.dispatch',
    actor: 'system',
    payload: {
      deliveryId,
      attempt: 1,
      payloadHash: 'a'.repeat(64),
      payloadBytes: 12,
      mode: 'turn',
      hostSessionRef: sessionId,
    },
  });
  await adminClient.submit({
    id: `start-${suffix}`,
    type: 'delivery.start',
    actor: 'system',
    payload: {
      deliveryId,
      hostSessionRef: sessionId,
      evidenceKind: 'host_ack',
    },
  });
  await workerClient.submit({
    id: `ack-${suffix}`,
    type: 'delivery.ackRules',
    actor: 'worker',
    expectedRev: 3,
    payload: { deliveryId, state: 'read' },
  });
  return { sessionId, deliveryId, itemId };
}

describe('Spec 008 Wave 0 Gate Invariants (I-008-1, I-008-2, I-008-9 / W0-L1 & W0-L2)', () => {
  it('W0-L1: hard-rejects identity=user on Lark Owner Bot DM, verified ownerOnly Lark Topic Group, AND Slack Owner DM simultaneously', async () => {
    const dataDir = makeTempDir('sd2-w0-l1-');
    const now = 1_765_000_000_000;
    const profile = makeMultiPlatformProfile();

    const daemon = await startGatedDaemon({
      dataDir,
      tickIntervalMs: 0,
      queuePollIntervalMs: 0,
      clock: () => now,
      gate: {
        profile,
        profileStateDir: dataDir,
        approvalChannelIds: ['web:control', 'lark:oc_test_topic_hub_01'],
      },
    });
    daemons.push(daemon);

    const adminClient = new SheepdogClient({ dataDir, token: addToken(dataDir, 'system:admin').token });
    const chClient = new SheepdogClient({ dataDir, token: addToken(dataDir, 'system:channel').token });
    const orchClient = new SheepdogClient({ dataDir, token: addToken(dataDir, 'system:orchestrator').token });
    const workerClient = new SheepdogClient({ dataDir, token: addToken(dataDir, 'party:worker').token });

    const plan = compileProfileSyncCommands(initialState(), profile, 0);
    expect(plan.ok).toBe(true);
    if (plan.ok) {
      for (const cmd of plan.commands) {
        await adminClient.submit({ id: cmd.id, type: cmd.type, actor: 'system', payload: cmd.payload });
      }
    }

    const { sessionId, deliveryId } = await setupActiveWorkerDelivery(adminClient, workerClient, 'l1');

    // Pin BOTH Slack AND Lark Owner Bot DMs + verify Lark Topic Group Hub!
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
      observedAt: now + 100,
      ttlMs: 3_600_000,
    });
    await chClient.audienceUpsert({
      channelId: 'lark:oc_test_topic_hub_01',
      channelKind: 'topic_group',
      hasExternalOrg: false,
      memberCount: 2,
      ownerOnly: true,
      isOwnerBotDm: false,
      checkedWithTokenKind: 'bot',
      observedAt: now + 200,
      ttlMs: 3_600_000,
    });
    await chClient.audienceUpsert({
      channelId: 'lark:oc_test_colleague_dm',
      channelKind: 'dm',
      hasExternalOrg: false,
      memberCount: 2,
      ownerOnly: false,
      isOwnerBotDm: false,
      checkedWithTokenKind: 'bot',
      observedAt: now + 300,
      ttlMs: 3_600_000,
    });

    const duty = await orchClient.queryDuty();
    expect(duty.ownerBotDmChannelIds).toContain('slack:D0TESTDM01');
    expect(duty.ownerBotDmChannelIds).toContain('lark:oc_test_owner_dm_01');
    expect(duty.verifiedOwnerOnlyHubIds).toContain('lark:oc_test_topic_hub_01');

    // 1. Lark Owner Bot DM -> HARD REJECT identity='user'
    const onLarkOwnerDm = await workerClient.saySubmit({
      requestId: 'req-w0-l1-lark-dm',
      sessionId,
      deliveryId,
      kind: 'reply',
      identity: 'user',
      body: 'Attempt user identity on Lark owner DM',
      audience: { channelKind: 'dm', channelId: 'lark:oc_test_owner_dm_01' },
    });
    expect(onLarkOwnerDm.status).toBe('denied');
    expect(onLarkOwnerDm.reason).toBe('user_identity_forbidden_channel');

    // 2. Verified ownerOnly Lark Topic Group Hub -> HARD REJECT identity='user'
    const onLarkHub = await workerClient.saySubmit({
      requestId: 'req-w0-l1-lark-hub',
      sessionId,
      deliveryId,
      kind: 'reply',
      identity: 'user',
      body: 'Attempt user identity on Lark topic group hub',
      audience: { channelKind: 'topic_group', channelId: 'lark:oc_test_topic_hub_01' },
    });
    expect(onLarkHub.status).toBe('denied');
    expect(onLarkHub.reason).toBe('user_identity_forbidden_channel');

    // 3. Earlier Slack Owner Bot DM MUST remain protected even after Lark DM was pinned later!
    const onSlackOwnerDm = await workerClient.saySubmit({
      requestId: 'req-w0-l1-slack-dm',
      sessionId,
      deliveryId,
      kind: 'reply',
      identity: 'user',
      body: 'Attempt user identity on Slack owner DM',
      audience: { channelKind: 'dm', channelId: 'slack:D0TESTDM01' },
    });
    expect(onSlackOwnerDm.status).toBe('denied');
    expect(onSlackOwnerDm.reason).toBe('user_identity_forbidden_channel');

    // 4. Ordinary Lark colleague DM is NOT forbidden for identity='user'
    const onColleagueDm = await workerClient.saySubmit({
      requestId: 'req-w0-l1-colleague-dm',
      sessionId,
      deliveryId,
      kind: 'reply',
      identity: 'user',
      body: 'Replying to colleague DM as user',
      audience: { channelKind: 'dm', channelId: 'lark:oc_test_colleague_dm' },
    });
    expect(onColleagueDm.reason).not.toBe('user_identity_forbidden_channel');
    expect(onColleagueDm.status).toBe('queued');
  });

  it('W0-L2: fails closed on unverified Lark groups as approval/notice surfaces and dynamically revokes open approve tokens + alerts ALL owner DMs on Lark Topic Group drift', async () => {
    const dataDir = makeTempDir('sd2-w0-l2-');
    let now = 1_765_100_000_000;
    const profile = makeMultiPlatformProfile();

    const daemon = await startGatedDaemon({
      dataDir,
      tickIntervalMs: 0,
      queuePollIntervalMs: 0,
      clock: () => now,
      gate: {
        profile,
        profileStateDir: dataDir,
        approvalChannelIds: [
          'web:control',
          'lark:oc_test_unverified_grp',
          'lark:oc_test_topic_hub_02',
        ],
      },
    });
    daemons.push(daemon);

    const adminClient = new SheepdogClient({ dataDir, token: addToken(dataDir, 'system:admin').token });
    const chClient = new SheepdogClient({ dataDir, token: addToken(dataDir, 'system:channel').token });
    const orchClient = new SheepdogClient({ dataDir, token: addToken(dataDir, 'system:orchestrator').token });
    const workerClient = new SheepdogClient({ dataDir, token: addToken(dataDir, 'party:worker').token });

    const plan = compileProfileSyncCommands(initialState(), profile, 0);
    expect(plan.ok).toBe(true);
    if (plan.ok) {
      for (const cmd of plan.commands) {
        await adminClient.submit({ id: cmd.id, type: cmd.type, actor: 'system', payload: cmd.payload });
      }
    }

    const { sessionId, deliveryId } = await setupActiveWorkerDelivery(adminClient, workerClient, 'l2');

    // Pin BOTH Slack and Lark owner Bot DMs so both receive Hub Security Alerts upon revocation
    await chClient.audienceUpsert({
      channelId: 'slack:D0TESTDM02',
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
      channelId: 'lark:oc_test_owner_dm_02',
      channelKind: 'dm',
      hasExternalOrg: false,
      memberCount: 2,
      ownerOnly: true,
      isOwnerBotDm: true,
      checkedWithTokenKind: 'bot',
      observedAt: now,
      ttlMs: 3_600_000,
    });

    // 1. Uncached Lark group (even if listed in approvalChannelIds!) MUST FAIL CLOSED on notice.submit!
    await expect(
      orchClient.noticeSubmit({
        mode: 'notice',
        partyId: 'system',
        channelId: 'lark:oc_test_unverified_grp',
        title: 'Should Fail Closed',
        body: 'Unverified Lark group must never accept notices or approval buttons',
      }),
    ).rejects.toMatchObject({ code: 'forbidden_method' });

    // 2. Explicitly cached non-ownerOnly Lark group MUST ALSO FAIL CLOSED!
    await chClient.audienceUpsert({
      channelId: 'lark:oc_test_unverified_grp',
      channelKind: 'group',
      hasExternalOrg: false,
      memberCount: 6,
      ownerOnly: false,
      isOwnerBotDm: false,
      checkedWithTokenKind: 'bot',
      observedAt: now,
      ttlMs: 3_600_000,
    });
    await expect(
      orchClient.noticeSubmit({
        mode: 'notice',
        partyId: 'system',
        channelId: 'lark:oc_test_unverified_grp',
        title: 'Still Forbidden',
        body: 'Non-ownerOnly group must fail closed',
      }),
    ).rejects.toMatchObject({ code: 'forbidden_method' });

    // 3. Verify Lark Topic Group Hub as ownerOnly=true -> eligible for approval cards!
    await chClient.audienceUpsert({
      channelId: 'lark:oc_test_topic_hub_02',
      channelKind: 'topic_group',
      hasExternalOrg: false,
      memberCount: 2,
      ownerOnly: true,
      isOwnerBotDm: false,
      checkedWithTokenKind: 'bot',
      observedAt: now,
      ttlMs: 600_000,
    });

    const askRes = await workerClient.saySubmit({
      requestId: 'req-w0-l2-ext',
      sessionId,
      deliveryId,
      kind: 'reply',
      body: 'Replying to external Lark group requiring owner approval',
      audience: {
        channelId: 'lark:oc_test_external_grp',
        channelKind: 'group',
        hasExternalOrg: true,
        memberCount: 8,
      },
    });
    expect(askRes.status).toBe('pending_approval');

    const inspectBefore = await chClient.outboxInspect({ limit: 50 });
    // Unverified Lark group MUST NOT receive an approval card!
    expect(
      inspectBefore.entries.some(
        (e) => e.kind === 'approval_card' && e.channelId === 'lark:oc_test_unverified_grp',
      ),
    ).toBe(false);
    // Verified Lark Topic Group Hub MUST receive an approval card!
    const larkHubCard = inspectBefore.entries.find(
      (e) => e.kind === 'approval_card' && e.channelId === 'lark:oc_test_topic_hub_02',
    );
    expect(larkHubCard).toBeDefined();
    const larkHubApproveBtn = larkHubCard!.actionButtons?.find((b) => b.actionKind === 'approve');
    expect(larkHubApproveBtn?.tokenId).toBeDefined();

    // 4. Stranger joins Lark Topic Group -> audience.upsert(ownerOnly: false) MUST immediately
    // invalidate open approve buttons AND stage Hub Security Alerts to ALL pinned owner Bot DMs!
    now += 1_000;
    await chClient.audienceUpsert({
      channelId: 'lark:oc_test_topic_hub_02',
      channelKind: 'topic_group',
      hasExternalOrg: false,
      memberCount: 3,
      ownerOnly: false,
      isOwnerBotDm: false,
      checkedWithTokenKind: 'bot',
      observedAt: now,
      ttlMs: 600_000,
    });

    const dutyAfter = await orchClient.queryDuty();
    expect(dutyAfter.verifiedOwnerOnlyHubIds).not.toContain('lark:oc_test_topic_hub_02');

    // Clicking pre-existing Lark Hub approve button MUST fail!
    const clickRes = await chClient.actionExecute({
      tokenId: larkHubApproveBtn!.tokenId!,
      senderSource: 'lark',
      senderRef: 'ou_test_owner_0001',
      externalChannelId: 'oc_test_topic_hub_02',
      externalMessageId: 'om_test_card_001',
    });
    expect(clickRes.outcome).not.toBe('approved');
    expect(clickRes.outcome).not.toBe('approved_ticket');

    // Security Alert MUST be staged for web:control AND BOTH pinned owner Bot DMs (Slack + Lark)!
    const inspectAfter = await chClient.outboxInspect({ limit: 100 });
    for (const expectedTarget of ['web:control', 'slack:D0TESTDM02', 'lark:oc_test_owner_dm_02']) {
      expect(
        inspectAfter.entries.some(
          (e) =>
            e.origin === 'system_notice' &&
            e.channelId === expectedTarget &&
            e.payloadJson.includes('Hub Security Alert') &&
            e.payloadJson.includes('lark:oc_test_topic_hub_02'),
        ),
        `Expected Hub Security Alert on ${expectedTarget}`,
      ).toBe(true);
    }

    // 5. Semantic ReactionOp (I-008-9): identityMode='user' allowed ONLY for Lark 'Get' on non-owner channels
    const bodyText = 'hello lark';
    for (const [sigId, chId, source, srcId] of [
      ['sig:lark:colleague', 'lark:oc_test_unverified_grp', 'lark', 'lark:oc_test_unverified_grp:om_test_msg_01'],
      ['sig:lark:ownerdm', 'lark:oc_test_owner_dm_02', 'lark', 'lark:oc_test_owner_dm_02:om_test_msg_02'],
      ['sig:slack:grp', 'slack:C0TESTGRP1', 'slack', 'slack:C0TESTGRP1:1700000001.000100'],
    ] as const) {
      await chClient.signalIngest(
        {
          id: `ing:${sigId}`,
          type: 'signal.record',
          actor: 'system',
          payload: {
            skeleton: {
              signalId: sigId,
              source,
              sourceId: srcId,
              channel: { id: chId, kind: chId.includes('dm') ? 'dm' : 'group' },
              sender: { ref: source === 'lark' ? 'ou_test_peer_0001' : 'U_TEST_PEER', kind: 'human' },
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
    }

    // Allowed: Lark non-owner channel + emoji 'Get' + identityMode 'user'
    const okLarkUserReact = await orchClient.noticeSubmit({
      mode: 'reaction',
      outboxId: 'react:lark:get:user:1',
      signalId: 'sig:lark:colleague',
      action: 'add',
      emoji: 'Get',
      identityMode: 'user',
    });
    expect(okLarkUserReact.ok).toBe(true);

    // Allowed: remove with reactionId forwarded into reactionOpJson
    const okLarkRemoveReact = await orchClient.noticeSubmit({
      mode: 'reaction',
      outboxId: 'react:lark:get:rm:1',
      signalId: 'sig:lark:colleague',
      action: 'remove',
      emoji: 'Get',
      identityMode: 'user',
      reactionId: 'react_id_test_777',
    });
    expect(okLarkRemoveReact.ok).toBe(true);

    const inspectReacts = await chClient.outboxInspect({ limit: 100 });
    const addRow = inspectReacts.entries.find((e) => e.outboxId === 'react:lark:get:user:1');
    expect(addRow?.identityMode).toBe('bot'); // SQLite CHECK constraint intact!
    const addOp: unknown = JSON.parse(addRow!.reactionOpJson!);
    expect(Reflect.get(addOp as object, 'identityMode')).toBe('user');
    expect(Reflect.get(addOp as object, 'targetMessageTs')).toBe('om_test_msg_01');

    const rmRow = inspectReacts.entries.find((e) => e.outboxId === 'react:lark:get:rm:1');
    const rmOp: unknown = JSON.parse(rmRow!.reactionOpJson!);
    expect(Reflect.get(rmOp as object, 'reactionId')).toBe('react_id_test_777');
    expect(Reflect.get(rmOp as object, 'identityMode')).toBe('user');

    // Rejected: identityMode='user' on Lark Owner Bot DM (I-008-2)
    await expect(
      orchClient.noticeSubmit({
        mode: 'reaction',
        signalId: 'sig:lark:ownerdm',
        action: 'add',
        emoji: 'Get',
        identityMode: 'user',
      }),
    ).rejects.toMatchObject({ code: 'bad_request' });

    // Rejected: identityMode='user' on Slack or non-'Get' emoji
    await expect(
      orchClient.noticeSubmit({
        mode: 'reaction',
        signalId: 'sig:slack:grp',
        action: 'add',
        emoji: 'eyes',
        identityMode: 'user',
      }),
    ).rejects.toMatchObject({ code: 'bad_request' });
    await expect(
      orchClient.noticeSubmit({
        mode: 'reaction',
        signalId: 'sig:lark:colleague',
        action: 'add',
        emoji: 'DONE',
        identityMode: 'user',
      }),
    ).rejects.toMatchObject({ code: 'bad_request' });

    // Owner-directed ask with omitted channelId MUST route directly to pinned owner Bot DM with clickable option buttons (ZERO double-approval wrapper!)
    const directOwnerAsk = await workerClient.saySubmit({
      requestId: 'req-direct-owner-ask-1',
      sessionId,
      deliveryId,
      kind: 'ask',
      summary: '模型服务开关待授权',
      body: '今晚 23:00 窗口上线后是否打开监控开关？\nA. 同意上线稳态后打开\nB. 暂不开',
      audience: { channelKind: 'internal' },
      options: [
        { id: 'A', label: 'A. 同意上线后打开' },
        { id: 'B', label: 'B. 暂不开' },
      ],
    });
    expect(directOwnerAsk.status).toBe('queued');
    expect(directOwnerAsk.outboxId).toBeDefined();
    const inspectDirectAsk = await chClient.outboxInspect({ limit: 50 });
    const directAskRow = inspectDirectAsk.entries.find((e) => e.outboxId === directOwnerAsk.outboxId);
    expect(directAskRow?.kind).toBe('ask');
    expect(
      directAskRow?.channelId === 'lark:oc_test_owner_dm_02' ||
        directAskRow?.channelId === 'slack:D0SLACKOWNER02',
    ).toBe(true);
    expect(directAskRow?.actionButtons?.map((b) => b.optionId)).toEqual(['A', 'B']);
  });

  it('Audit P1-4, P2-1 & Goal 2: resolves item platform from live signals, guards user identity in say.submit & action.execute, and localizes zh-CN cards', async () => {
    const dataDir = makeTempDir('sd2-audit-p14-p21-zh-');
    let now = 1_765_200_000_000;
    const profile = makeMultiPlatformProfile();

    const daemon = await startGatedDaemon({
      dataDir,
      tickIntervalMs: 0,
      queuePollIntervalMs: 0,
      clock: () => now,
      gate: {
        profile,
        profileStateDir: dataDir,
        locale: 'zh-CN',
        approvalChannelIds: ['web:control', 'lark:oc_test_owner_dm_zh', 'slack:D0SLACKOWNERZH'],
      },
    });
    daemons.push(daemon);

    const adminClient = new SheepdogClient({ dataDir, token: addToken(dataDir, 'system:admin').token });
    const chClient = new SheepdogClient({ dataDir, token: addToken(dataDir, 'system:channel').token });
    const workerClient = new SheepdogClient({ dataDir, token: addToken(dataDir, 'party:worker').token });

    const plan = compileProfileSyncCommands(initialState(), profile, 0);
    expect(plan.ok).toBe(true);
    if (plan.ok) {
      for (const cmd of plan.commands) {
        await adminClient.submit({ id: cmd.id, type: cmd.type, actor: 'system', payload: cmd.payload });
      }
    }

    // Seed Slack DM FIRST (so primary default would be Slack), and Lark DM SECOND
    await chClient.audienceUpsert({
      channelId: 'slack:D0SLACKOWNERZH',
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
      channelId: 'lark:oc_test_owner_dm_zh',
      channelKind: 'dm',
      hasExternalOrg: false,
      memberCount: 2,
      ownerOnly: true,
      isOwnerBotDm: true,
      checkedWithTokenKind: 'bot',
      observedAt: now + 50,
      ttlMs: 3_600_000,
    });
    await chClient.audienceUpsert({
      channelId: 'lark:oc_test_ext_grp_zh',
      channelKind: 'group',
      hasExternalOrg: true,
      memberCount: 5,
      ownerOnly: false,
      isOwnerBotDm: false,
      checkedWithTokenKind: 'bot',
      observedAt: now + 100,
      ttlMs: 3_600_000,
    });

    // Bind session + open item with OPAQUE itemId (does NOT contain ':lark:'!), then attach a real Lark signal!
    const larkSigText = 'Can you check the staging API logs?';
    await chClient.signalIngest(
      {
        id: 'ing-opaque-lark-sig',
        type: 'signal.record',
        actor: 'system',
        payload: {
          skeleton: {
            signalId: 'sig:opaque-lark-1',
            source: 'lark',
            sourceId: 'lark:oc_test_ext_grp_zh:om_test_opaque_1',
            channel: { id: 'lark:oc_test_ext_grp_zh', kind: 'group' },
            sender: { ref: 'ou_test_peer_0001', kind: 'human' },
            sentAt: now + 120,
            refs: { mentions: [] },
            contentType: 'text',
            bodyHash: sha256(larkSigText),
            bodyBytes: Buffer.byteLength(larkSigText),
          },
        },
      },
      larkSigText,
    );

    const { sessionId, deliveryId, itemId } = await setupActiveWorkerDelivery(
      adminClient,
      workerClient,
      'opaque-plat',
    );
    await adminClient.submit({
      id: 'attach-opaque-lark-sig',
      type: 'item.attachSignal',
      actor: 'system',
      payload: { itemId, signal: 'sig:opaque-lark-1' },
    });

    // 1. P1-4: Owner-directed ask with omitted channelId MUST follow live signal platform (Lark!), NOT default Slack!
    const larkRoutedAsk = await workerClient.saySubmit({
      requestId: 'req-p14-opaque-ask',
      sessionId,
      deliveryId,
      kind: 'ask',
      summary: '请确认日志清理方案',
      body: '已定位异常请求，是否现在重启服务？\nA. 同意重启\nB. 暂不重启',
      audience: { channelKind: 'internal' },
      startCard: true,
      options: [
        { id: 'A', label: 'A. 同意重启' },
        { id: 'B', label: 'B. 暂不重启' },
      ],
    });
    expect(larkRoutedAsk.status).toBe('queued');
    const outboxAfterAsk = await chClient.outboxInspect({ limit: 50 });
    const askRow = outboxAfterAsk.entries.find((e) => e.outboxId === larkRoutedAsk.outboxId);
    expect(askRow?.channelId).toBe('lark:oc_test_owner_dm_zh');
    // Goal 2 zh-CN: stop button on startCard localized to '停止'
    expect(askRow?.actionButtons?.some((b) => b.actionKind === 'stop' && b.label === '停止')).toBe(true);

    // 2. P2-1 (part A): say.submit(kind='reply', identity='user') with omitted channelId MUST be denied up front
    const userNoChannel = await workerClient.saySubmit({
      requestId: 'req-p21-no-ch',
      sessionId,
      deliveryId,
      kind: 'reply',
      identity: 'user',
      body: 'Trying user identity without channelId',
      audience: { channelKind: 'dm' },
    });
    expect(userNoChannel.status).toBe('denied');
    expect(userNoChannel.reason).toBe('user_identity_requires_channel_id');

    // 3. Goal 2 zh-CN approval card + P2-1 (part B) dynamic ownerOnly re-check in action.execute
    // Submit reply with identity='user' to external group -> triggers pending_approval card in zh-CN
    const extReply = await workerClient.saySubmit({
      requestId: 'req-p21-ext-user-reply',
      sessionId,
      deliveryId,
      kind: 'reply',
      identity: 'user',
      body: 'We checked staging logs and will patch shortly.',
      audience: { channelKind: 'group', channelId: 'lark:oc_test_ext_grp_zh' },
    });
    expect(extReply.status).toBe('pending_approval');

    const outboxAfterExt = await chClient.outboxInspect({ limit: 100 });
    const apprCard = outboxAfterExt.entries.find(
      (e) => e.kind === 'approval_card' && e.channelId === 'lark:oc_test_owner_dm_zh',
    );
    expect(apprCard).toBeDefined();
    const apprPayload: unknown = JSON.parse(apprCard!.payloadJson);
    expect(Reflect.get(apprPayload as object, 'title')).toBe('待确认代回');
    expect(String(Reflect.get(apprPayload as object, 'audienceLabel'))).toContain('群聊');
    expect(String(Reflect.get(apprPayload as object, 'audienceLabel'))).toContain('含外部组织');
    const approveBtn = apprCard?.actionButtons?.find((b) => b.actionKind === 'approve');
    const denyBtn = apprCard?.actionButtons?.find((b) => b.actionKind === 'deny');
    expect(approveBtn?.label).toBe('批准本次');
    expect(denyBtn?.label).toBe('拒绝');

    // Now flip lark:oc_test_ext_grp_zh into an ownerOnly Hub BEFORE owner approves!
    now += 500;
    await chClient.audienceUpsert({
      channelId: 'lark:oc_test_ext_grp_zh',
      channelKind: 'topic_group',
      hasExternalOrg: false,
      memberCount: 2,
      ownerOnly: true,
      isOwnerBotDm: false,
      checkedWithTokenKind: 'bot',
      observedAt: now,
      ttlMs: 3_600_000,
    });

    const blockedExec = await chClient.actionExecute({
      tokenId: approveBtn!.tokenId!,
      senderSource: 'lark',
      senderRef: 'ou_test_owner_0001',
      externalChannelId: 'oc_test_owner_dm_zh',
      externalMessageId: 'om_test_card_p21_1',
    });
    expect(blockedExec.outcome).toBe('approved_but_blocked');
    expect(blockedExec.summary).toContain('主人已批准，但执行被拦截');

    // 4. Goal 2 zh-CN: Approve a valid external bot-identity reply -> zh-CN resolution summary
    await chClient.audienceUpsert({
      channelId: 'lark:oc_test_ext_grp_ok',
      channelKind: 'group',
      hasExternalOrg: true,
      memberCount: 4,
      ownerOnly: false,
      isOwnerBotDm: false,
      checkedWithTokenKind: 'bot',
      observedAt: now + 600,
      ttlMs: 3_600_000,
    });
    const okExtReply = await workerClient.saySubmit({
      requestId: 'req-zh-ok-ext',
      sessionId,
      deliveryId,
      kind: 'reply',
      body: 'Staging check completed cleanly.',
      audience: { channelKind: 'group', channelId: 'lark:oc_test_ext_grp_ok' },
    });
    expect(okExtReply.status).toBe('pending_approval');
    const outboxAfterOkExt = await chClient.outboxInspect({ limit: 100 });
    const okApprCard = outboxAfterOkExt.entries.find(
      (e) =>
        e.kind === 'approval_card' &&
        e.channelId === 'lark:oc_test_owner_dm_zh' &&
        e.outboxId !== apprCard!.outboxId,
    );
    const okApproveBtn = okApprCard?.actionButtons?.find((b) => b.actionKind === 'approve');
    expect(okApproveBtn?.tokenId).toBeDefined();
    const okExec = await chClient.actionExecute({
      tokenId: okApproveBtn!.tokenId!,
      senderSource: 'lark',
      senderRef: 'ou_test_owner_0001',
      externalChannelId: 'oc_test_owner_dm_zh',
      externalMessageId: 'om_test_card_zh_ok',
    });
    expect(okExec.outcome).toBe('approved');
    expect(okExec.summary).toBe('主人已批准，正在投递');
  });
});
