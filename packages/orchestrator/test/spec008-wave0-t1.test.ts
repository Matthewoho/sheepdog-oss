import { createHash } from 'node:crypto';
import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SheepdogClient } from '@sheepdog/client';
import { addToken } from '@sheepdog/daemon';
import { startGatedDaemon } from '@sheepdog/gate';
import { StateSchema, getItem, initialState, listItems } from '@sheepdog/kernel';
import { STARTER_PROFILE_DATA, compileProfile, compileProfileSyncCommands } from '@sheepdog/profile';
import { afterEach, describe, expect, it } from 'vitest';
import { SheepdogOrchestrator } from '../src/index.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  chmodSync(d, 0o700);
  tempDirs.push(d);
  return d;
}

function sha256(s: string): string {
  return createHash('sha256').update(Buffer.from(s, 'utf8')).digest('hex');
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d !== undefined) rmSync(d, { recursive: true, force: true });
  }
});

function makeDualPlatformProfile() {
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
            { source: 'lark', ref: 'ou_test_owner_01' },
          ],
        },
        {
          id: 'triage',
          kind: 'seat',
          roles: ['triage'],
          displayName: 'Triage',
        },
        {
          id: 'worker-a',
          kind: 'seat',
          roles: [],
          displayName: 'Worker A',
        },
        {
          id: 'worker-b',
          kind: 'seat',
          roles: [],
          displayName: 'Worker B',
        },
        {
          id: 'colleague-1',
          kind: 'external',
          roles: [],
          displayName: 'Colleague 1',
          senderRefs: [
            { source: 'slack', ref: 'U_TEST_COL_1' },
            { source: 'lark', ref: 'ou_test_col_1' },
          ],
        },
      ],
    },
    routing: {
      ...STARTER_PROFILE_DATA.routing,
      triageRules: [
        {
          id: 'rule-dm',
          channelKinds: ['dm'],
          action: 'open_item',
          targetPartyId: 'worker-a',
        },
        {
          id: 'rule-group-mention',
          channelKinds: ['group'],
          requiresMention: true,
          action: 'open_item',
          targetPartyId: 'worker-a',
        },
      ],
    },
  });
}

describe('Spec 008 Wave 0 Orchestrator Multi-Platform Routing (1A), Semantic Reactions & Owner Surfaces', () => {
  it('routes Lark items to Lark Hub/DM, Slack items to Slack Hub/DM, maps semantic ack reactions (Get vs eyes + reactionId), and enforces Lark owner command surfaces', async () => {
    const dataDir = makeTempDir('sd2-w0-orch-');
    const profile = makeDualPlatformProfile();
    const now = Date.parse('2026-11-30T14:00:00+08:00');

    const daemon = await startGatedDaemon({
      dataDir,
      clock: () => now,
      tickIntervalMs: 0,
      queuePollIntervalMs: 0,
      gate: {
        profile,
        profileStateDir: dataDir,
        approvalChannelIds: [
          'web:control',
          'slack:D0TESTDM01',
          'slack:C0TESTHUB1',
          'lark:oc_test_owner_dm_01',
          'lark:oc_test_topic_hub_01',
        ],
      },
    });

    try {
      const adminClient = new SheepdogClient({ dataDir, token: addToken(dataDir, 'system:admin').token });
      const ownerClient = new SheepdogClient({ dataDir, token: addToken(dataDir, 'party:owner').token });
      const chClient = new SheepdogClient({ dataDir, token: addToken(dataDir, 'system:channel').token });
      const orchClient = new SheepdogClient({ dataDir, token: addToken(dataDir, 'system:orchestrator').token });

      const plan = compileProfileSyncCommands(initialState(), profile, 0);
      expect(plan.ok).toBe(true);
      if (plan.ok) {
        for (const cmd of plan.commands) {
          await adminClient.submit({ id: cmd.id, type: cmd.type, actor: 'system', payload: cmd.payload });
        }
      }

      // Seed both Slack & Lark owner Bot DMs and verified ownerOnly Hubs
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
        channelId: 'slack:C0TESTHUB1',
        channelKind: 'group',
        hasExternalOrg: false,
        memberCount: 2,
        ownerOnly: true,
        isOwnerBotDm: false,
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
      await chClient.audienceUpsert({
        channelId: 'lark:oc_test_topic_hub_01',
        channelKind: 'topic_group',
        hasExternalOrg: false,
        memberCount: 2,
        ownerOnly: true,
        isOwnerBotDm: false,
        checkedWithTokenKind: 'bot',
        observedAt: now,
        ttlMs: 3_600_000,
      });

      const orch = new SheepdogOrchestrator({
        dataDir,
        client: orchClient,
        profile,
        hosts: new Map(),
        ownerBotDmChannelIds: ['slack:D0TESTDM01', 'lark:oc_test_owner_dm_01'],
        defaultOwnerNoticeChannelId: 'lark:oc_test_owner_dm_01',
        ownerRoutingMode: 'source_follows',
        clock: () => now,
      });
      await orch.initialize();

      // 1. Ingest a Lark colleague message AND a Slack colleague message
      const larkMsg = 'Please help check the staging deployment';
      const slackMsg = 'Please review the release notes';
      await chClient.signalIngest(
        {
          id: 'ing-lark-col-1',
          type: 'signal.record',
          actor: 'system',
          payload: {
            skeleton: {
              signalId: 'sig:lark:col1',
              source: 'lark',
              sourceId: 'lark:oc_test_col_dm:om_test_col_001',
              channel: { id: 'lark:oc_test_col_dm', kind: 'dm', dmPeer: 'other' },
              sender: { ref: 'ou_test_col_1', kind: 'human' },
              sentAt: now + 1,
              refs: { mentions: [] },
              contentType: 'text',
              bodyHash: sha256(larkMsg),
              bodyBytes: Buffer.byteLength(larkMsg),
            },
          },
        },
        larkMsg,
      );
      await chClient.signalIngest(
        {
          id: 'ing-slack-col-1',
          type: 'signal.record',
          actor: 'system',
          payload: {
            skeleton: {
              signalId: 'sig:slack:col1',
              source: 'slack',
              sourceId: 'slack:D0TESTCOL1:1700000100.000100',
              channel: { id: 'slack:D0TESTCOL1', kind: 'dm', dmPeer: 'other' },
              sender: { ref: 'U_TEST_COL_1', kind: 'human' },
              sentAt: now + 2,
              refs: { mentions: [] },
              contentType: 'text',
              bodyHash: sha256(slackMsg),
              bodyBytes: Buffer.byteLength(slackMsg),
            },
          },
        },
        slackMsg,
      );

      await orch.stepOnce();
      await orch.stepOnce();

      const st = StateSchema.parse((await adminClient.queryState()).state);
      const allItems = listItems(st);
      const larkItem = allItems.find((i) => i.signals.includes('sig:lark:col1'));
      const slackItem = allItems.find((i) => i.signals.includes('sig:slack:col1'));
      expect(larkItem).toBeDefined();
      expect(slackItem).toBeDefined();

      // Verify Source-Follows Hub mirroring: Lark item -> Lark Hub, Slack item -> Slack Hub!
      const inspectAfterOpen = await chClient.outboxInspect({ limit: 100 });
      const larkMirror = inspectAfterOpen.entries.find(
        (e) => e.upsertKey === `hub:item:${larkItem!.id}`,
      );
      const slackMirror = inspectAfterOpen.entries.find(
        (e) => e.upsertKey === `hub:item:${slackItem!.id}`,
      );
      expect(larkMirror?.channelId).toBe('lark:oc_test_topic_hub_01');
      expect(slackMirror?.channelId).toBe('slack:C0TESTHUB1');

      // Verify Semantic Ack Reactions: Lark -> 'Get' (with identityMode='user' on colleague p2p DM!), Slack -> 'eyes'
      const larkAckRow = inspectAfterOpen.entries.find(
        (e) => e.outboxId === 'react:ack:sig:lark:col1',
      );
      const slackAckRow = inspectAfterOpen.entries.find(
        (e) => e.outboxId === 'react:ack:sig:slack:col1',
      );
      expect(larkAckRow).toBeDefined();
      expect(slackAckRow).toBeDefined();
      const larkAckOp: unknown = JSON.parse(larkAckRow!.reactionOpJson!);
      expect(Reflect.get(larkAckOp as object, 'emoji')).toBe('Get');
      expect(Reflect.get(larkAckOp as object, 'identityMode')).toBe('user');
      expect(Reflect.get(JSON.parse(slackAckRow!.reactionOpJson!) as object, 'emoji')).toBe('eyes');

      // 2. Hand off both items -> handoff notices MUST follow each item's source platform (1A)!
      const hoLark = await ownerClient.submit({
        id: 'ho-lark-1',
        type: 'item.handOff',
        actor: 'owner',
        expectedRev: larkItem!.rev,
        payload: { itemId: larkItem!.id, to: 'worker-b', ackObligationId: 'ob-ho-lark-1' },
      });
      expect('outcome' in hoLark && hoLark.outcome).toBe('accepted');
      const hoSlack = await ownerClient.submit({
        id: 'ho-slack-1',
        type: 'item.handOff',
        actor: 'owner',
        expectedRev: slackItem!.rev,
        payload: { itemId: slackItem!.id, to: 'worker-b', ackObligationId: 'ob-ho-slack-1' },
      });
      expect('outcome' in hoSlack && hoSlack.outcome).toBe('accepted');
      await orch.stepOnce();

      const inspectAfterHandoff = await chClient.outboxInspect({ limit: 100 });
      const larkHandoffNotice = inspectAfterHandoff.entries.find(
        (e) => e.outboxId.startsWith(`handoff:${larkItem!.id}:`),
      );
      const slackHandoffNotice = inspectAfterHandoff.entries.find(
        (e) => e.outboxId.startsWith(`handoff:${slackItem!.id}:`),
      );
      expect(larkHandoffNotice?.channelId).toBe('lark:oc_test_owner_dm_01');
      expect(slackHandoffNotice?.channelId).toBe('slack:D0TESTDM01');

      // 3. Simulate Lark ack reaction delivered with externalMessageId='reaction:lark_react_888',
      // then close the Lark item -> MUST stage remove reaction carrying reactionId='lark_react_888'!
      const epoch = await chClient.outboxOpenEpoch({ workerId: 'test-w0-orch' });
      const claimed = await chClient.outboxClaim({
        epoch: epoch.epoch,
        channelPrefixes: ['lark:'],
        limit: 50,
      });
      expect(claimed.entries.some((e) => e.outboxId === 'react:ack:sig:lark:col1')).toBe(true);
      await chClient.outboxAck({
        outboxId: 'react:ack:sig:lark:col1',
        epoch: epoch.epoch,
        externalChannelId: 'oc_test_col_dm',
        externalMessageId: 'reaction:lark_react_888',
      });

      const stBeforeClose = StateSchema.parse((await adminClient.queryState()).state);
      const liveLarkRev = getItem(stBeforeClose, larkItem!.id)!.rev;
      const closeLark = await ownerClient.submit({
        id: 'close-lark-1',
        type: 'item.close',
        actor: 'owner',
        expectedRev: liveLarkRev,
        payload: { itemId: larkItem!.id, reason: 'done', terminateOpen: true },
      });
      expect(closeLark).toMatchObject({ outcome: 'accepted' });
      await orch.stepOnce();

      const inspectAfterClose = await chClient.outboxInspect({ limit: 100 });
      const larkRmRow = inspectAfterClose.entries.find(
        (e) => e.outboxId === 'react:ack:rm:sig:lark:col1',
      );
      expect(larkRmRow).toBeDefined();
      const larkRmOp: unknown = JSON.parse(larkRmRow!.reactionOpJson!);
      expect(Reflect.get(larkRmOp as object, 'action')).toBe('remove');
      expect(Reflect.get(larkRmOp as object, 'emoji')).toBe('Get');
      expect(Reflect.get(larkRmOp as object, 'reactionId')).toBe('lark_react_888');
      expect(Reflect.get(larkRmOp as object, 'identityMode')).toBe('user');

      // 4. Owner commands on Lark surfaces:
      // 4a. Unverified Lark public group -> MUST NOT execute '停'
      const cmdStopText = `停 ${slackItem!.id}`;
      await chClient.signalIngest(
        {
          id: 'ing-lark-pub-cmd',
          type: 'signal.record',
          actor: 'system',
          payload: {
            skeleton: {
              signalId: 'sig:lark:pubcmd',
              source: 'lark',
              sourceId: 'lark:oc_test_public_grp:om_test_pub_cmd',
              channel: { id: 'lark:oc_test_public_grp', kind: 'group' },
              sender: { ref: 'ou_test_owner_01', kind: 'human' },
              sentAt: now + 10,
              refs: { mentions: [] },
              contentType: 'text',
              bodyHash: sha256(cmdStopText),
              bodyBytes: Buffer.byteLength(cmdStopText),
            },
          },
        },
        cmdStopText,
      );
      await orch.stepOnce();
      const stAfterPubCmd = StateSchema.parse((await adminClient.queryState()).state);
      expect(getItem(stAfterPubCmd, slackItem!.id)?.stop).toBeUndefined();

      // 4b. Verified Lark Topic Group Hub -> MUST execute '看板' and reply into Lark Topic Group + 'Get' reaction!
      const boardText = '看板';
      await chClient.signalIngest(
        {
          id: 'ing-lark-hub-cmd',
          type: 'signal.record',
          actor: 'system',
          payload: {
            skeleton: {
              signalId: 'sig:lark:hubcmd',
              source: 'lark',
              sourceId: 'lark:oc_test_topic_hub_01:om_test_hub_cmd',
              channel: { id: 'lark:oc_test_topic_hub_01', kind: 'topic_group' },
              sender: { ref: 'ou_test_owner_01', kind: 'human' },
              sentAt: now + 20,
              refs: { mentions: [] },
              contentType: 'text',
              bodyHash: sha256(boardText),
              bodyBytes: Buffer.byteLength(boardText),
            },
          },
        },
        boardText,
      );
      await orch.stepOnce();

      const inspectAfterCmd = await chClient.outboxInspect({ limit: 100 });
      const boardReply = inspectAfterCmd.entries.find(
        (e) => e.outboxId === 'cmd_board:sig:lark:hubcmd',
      );
      expect(boardReply?.channelId).toBe('lark:oc_test_topic_hub_01');
      const cmdDoneReact = inspectAfterCmd.entries.find(
        (e) => e.outboxId === 'react:done:sig:lark:hubcmd',
      );
      expect(cmdDoneReact).toBeDefined();
      expect(Reflect.get(JSON.parse(cmdDoneReact!.reactionOpJson!) as object, 'emoji')).toBe('Get');

      // 4c. Lark Owner Bot DM -> MUST execute '停 <slackItem>' and reply into Lark Owner Bot DM!
      await chClient.signalIngest(
        {
          id: 'ing-lark-dm-cmd',
          type: 'signal.record',
          actor: 'system',
          payload: {
            skeleton: {
              signalId: 'sig:lark:dmcmd',
              source: 'lark',
              sourceId: 'lark:oc_test_owner_dm_01:om_test_dm_cmd',
              channel: { id: 'lark:oc_test_owner_dm_01', kind: 'dm', dmPeer: 'self_bot' },
              sender: { ref: 'ou_test_owner_01', kind: 'human' },
              sentAt: now + 30,
              refs: { mentions: [] },
              contentType: 'text',
              bodyHash: sha256(cmdStopText),
              bodyBytes: Buffer.byteLength(cmdStopText),
            },
          },
        },
        cmdStopText,
      );
      await orch.stepOnce();
      const stAfterDmCmd = StateSchema.parse((await adminClient.queryState()).state);
      expect(getItem(stAfterDmCmd, slackItem!.id)?.stop).toBeDefined();
      const inspectAfterDmCmd = await chClient.outboxInspect({ limit: 100 });
      expect(
        inspectAfterDmCmd.entries.find((e) => e.outboxId === 'cmd_stop_ack:sig:lark:dmcmd')
          ?.channelId,
      ).toBe('lark:oc_test_owner_dm_01');

      await orch.stop();
    } finally {
      await daemon.stop();
    }
  });

  it('Audit P1-1 & Goal 2: stages identityMode=user for Lark @owner/@all group acks, survives restart on removal, and localizes zh-CN Hub index/mirrors', async () => {
    const dataDir = makeTempDir('sd2-w0-orch-p11-zh-');
    const profile = makeDualPlatformProfile();
    const now = Date.parse('2026-11-30T15:00:00+08:00');

    const daemon = await startGatedDaemon({
      dataDir,
      clock: () => now,
      tickIntervalMs: 0,
      queuePollIntervalMs: 0,
      gate: {
        profile,
        profileStateDir: dataDir,
        locale: 'zh-CN',
        approvalChannelIds: [
          'web:control',
          'lark:oc_test_owner_dm_01',
          'lark:oc_test_topic_hub_01',
        ],
      },
    });

    try {
      const adminClient = new SheepdogClient({ dataDir, token: addToken(dataDir, 'system:admin').token });
      const ownerClient = new SheepdogClient({ dataDir, token: addToken(dataDir, 'party:owner').token });
      const chClient = new SheepdogClient({ dataDir, token: addToken(dataDir, 'system:channel').token });
      const orchClient = new SheepdogClient({ dataDir, token: addToken(dataDir, 'system:orchestrator').token });

      const plan = compileProfileSyncCommands(initialState(), profile, 0);
      expect(plan.ok).toBe(true);
      if (plan.ok) {
        for (const cmd of plan.commands) {
          await adminClient.submit({ id: cmd.id, type: cmd.type, actor: 'system', payload: cmd.payload });
        }
      }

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
      await chClient.audienceUpsert({
        channelId: 'lark:oc_test_topic_hub_01',
        channelKind: 'topic_group',
        hasExternalOrg: false,
        memberCount: 2,
        ownerOnly: true,
        isOwnerBotDm: false,
        checkedWithTokenKind: 'bot',
        observedAt: now,
        ttlMs: 3_600_000,
      });

      const orch1 = new SheepdogOrchestrator({
        dataDir,
        client: orchClient,
        profile,
        hosts: new Map(),
        ownerBotDmChannelIds: ['lark:oc_test_owner_dm_01'],
        defaultOwnerNoticeChannelId: 'lark:oc_test_owner_dm_01',
        ownerRoutingMode: 'source_follows',
        locale: 'zh-CN',
        clock: () => now,
      });
      await orch1.initialize();

      // Ingest a Lark group signal mentioning the owner (`at_me`)
      const grpMentionMsg = '@Owner please take a look at the release checklist';
      await chClient.signalIngest(
        {
          id: 'ing-lark-grp-atme',
          type: 'signal.record',
          actor: 'system',
          payload: {
            skeleton: {
              signalId: 'sig:lark:grp_atme',
              source: 'lark',
              sourceId: 'lark:oc_test_proj_grp:om_test_grp_001',
              channel: { id: 'lark:oc_test_proj_grp', kind: 'group' },
              sender: { ref: 'ou_test_col_1', kind: 'human' },
              sentAt: now + 1,
              refs: { mentions: ['ou_test_owner_01'] },
              contentType: 'text',
              bodyHash: sha256(grpMentionMsg),
              bodyBytes: Buffer.byteLength(grpMentionMsg),
            },
          },
        },
        grpMentionMsg,
      );

      await orch1.stepOnce();
      await orch1.stepOnce();

      const inspect1 = await chClient.outboxInspect({ limit: 100 });
      const grpAck = inspect1.entries.find((e) => e.outboxId === 'react:ack:sig:lark:grp_atme');
      expect(grpAck).toBeDefined();
      const grpAckOp: unknown = JSON.parse(grpAck!.reactionOpJson!);
      expect(Reflect.get(grpAckOp as object, 'emoji')).toBe('Get');
      expect(Reflect.get(grpAckOp as object, 'identityMode')).toBe('user');

      // Goal 2 zh-CN: Hub pinned index & Hub item mirror use Chinese headings/fields
      const hubIndex = inspect1.entries.find((e) => e.upsertKey === 'hub:pinned_index');
      expect(hubIndex).toBeDefined();
      const hubIndexPayload: unknown = JSON.parse(hubIndex!.payloadJson);
      expect(Reflect.get(hubIndexPayload as object, 'title')).toBe('Sheepdog Hub 聚合台索引');

      const st1 = StateSchema.parse((await adminClient.queryState()).state);
      const grpItem = listItems(st1).find((i) => i.signals.includes('sig:lark:grp_atme'));
      expect(grpItem).toBeDefined();
      const hubItemMirror = inspect1.entries.find((e) => e.upsertKey === `hub:item:${grpItem!.id}`);
      expect(hubItemMirror).toBeDefined();
      const hubMirrorPayload: unknown = JSON.parse(hubItemMirror!.payloadJson);
      expect(String(Reflect.get(hubMirrorPayload as object, 'body'))).toContain('负责席位:');

      // Ack the reaction delivery with reactionId, stop orch1, and restart a FRESH orch2 on same dataDir!
      const epoch = await chClient.outboxOpenEpoch({ workerId: 'test-w0-orch-restart' });
      await chClient.outboxClaim({ epoch: epoch.epoch, channelPrefixes: ['lark:'], limit: 50 });
      await chClient.outboxAck({
        outboxId: 'react:ack:sig:lark:grp_atme',
        epoch: epoch.epoch,
        externalChannelId: 'oc_test_proj_grp',
        externalMessageId: 'reaction:lark_react_restart_999',
      });
      await orch1.stop();

      const orch2 = new SheepdogOrchestrator({
        dataDir,
        client: orchClient,
        profile,
        hosts: new Map(),
        ownerBotDmChannelIds: ['lark:oc_test_owner_dm_01'],
        defaultOwnerNoticeChannelId: 'lark:oc_test_owner_dm_01',
        ownerRoutingMode: 'source_follows',
        locale: 'zh-CN',
        clock: () => now + 1000,
      });
      await orch2.initialize();

      const stBeforeClose = StateSchema.parse((await adminClient.queryState()).state);
      const liveRev = getItem(stBeforeClose, grpItem!.id)!.rev;
      await ownerClient.submit({
        id: 'close-grp-atme',
        type: 'item.close',
        actor: 'owner',
        expectedRev: liveRev,
        payload: { itemId: grpItem!.id, reason: 'done', terminateOpen: true },
      });
      await orch2.stepOnce();

      const inspect2 = await chClient.outboxInspect({ limit: 100 });
      const rmAck = inspect2.entries.find((e) => e.outboxId === 'react:ack:rm:sig:lark:grp_atme');
      expect(rmAck).toBeDefined();
      const rmAckOp: unknown = JSON.parse(rmAck!.reactionOpJson!);
      expect(Reflect.get(rmAckOp as object, 'action')).toBe('remove');
      expect(Reflect.get(rmAckOp as object, 'reactionId')).toBe('lark_react_restart_999');
      expect(Reflect.get(rmAckOp as object, 'identityMode')).toBe('user');

      await orch2.stop();
    } finally {
      await daemon.stop();
    }
  });
});
