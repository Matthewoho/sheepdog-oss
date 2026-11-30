import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { SheepdogClient, enqueueCommandToDisk } from '@sheepdog/client';
import { addToken, readTokens, type DaemonHandle } from '@sheepdog/daemon';
import { openOutboxStore, startGatedDaemon } from '@sheepdog/gate';
import { STARTER_PROFILE_DATA, compileProfile } from '@sheepdog/profile';
import {
  assertNotLiveV1Path,
  buildScrubbedDaemonEnv,
  runDoctor,
  runInit,
  startSupervisedRuntime,
  type SupervisedRuntimeHandle,
} from '../src/index.js';

const tempDirs: string[] = [];
const runtimes: SupervisedRuntimeHandle[] = [];
const daemons: DaemonHandle[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (runtimes.length > 0) {
    const r = runtimes.pop();
    if (r !== undefined) {
      await r.stop().catch(() => undefined);
    }
  }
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

describe('Spec 006 Wave 1 End-to-End (C1-C6)', () => {
  it('C1 & C5: enforces live v1 path isolation, scrubbed daemon env, sd2 init/doctor/up 2-process supervision, shadow mode, and legacy migration', async () => {
    // Refuses live v1 paths
    expect(() => assertNotLiveV1Path('/fakehome/.config/sheepdog', '/fakehome')).toThrow(/live Sheepdog v1/);
    expect(() => assertNotLiveV1Path('/fakehome/.local/state/sheepdog', '/fakehome')).toThrow(/live Sheepdog v1/);

    // Scrubs platform secrets from daemon env
    const scrubbed = buildScrubbedDaemonEnv({
      PATH: '/usr/bin',
      SLACK_BOT_TOKEN: 'xoxb-secret',
      LARK_APP_SECRET: 'cli_secret',
      TELEGRAM_BOT_TOKEN: '123:secret',
      FEISHU_ENCRYPT_KEY: 'enc_secret',
      SHEEPDOG2_SLACK_APP_TOKEN: 'xapp-secret',
    });
    expect(scrubbed.PATH).toBe('/usr/bin');
    expect(scrubbed.SLACK_BOT_TOKEN).toBeUndefined();
    expect(scrubbed.LARK_APP_SECRET).toBeUndefined();
    expect(scrubbed.TELEGRAM_BOT_TOKEN).toBeUndefined();
    expect(scrubbed.FEISHU_ENCRYPT_KEY).toBeUndefined();
    expect(scrubbed.SHEEPDOG2_SLACK_APP_TOKEN).toBeUndefined();

    const base = makeTempDir('sd2-cli-c1-');
    const configDir = join(base, 'config');
    const dataDir = join(base, 'data');

    const initRes = await runInit({ configDir, dataDir });
    expect(initRes.ok).toBe(true);
    expect(initRes.ledgerVerified).toBe(true);
    expect(initRes.principals).toContain('system:cli');
    expect(initRes.principals).toContain('system:host-antigravity');
    expect(initRes.principals).not.toContain('system:admin');
    expect(initRes.principals).not.toContain('party:owner');
    // Zero plaintext tokens stored in tokens.json (Spec 007 P0-A)
    expect(readTokens(dataDir).every((entry) => 'tokenHash' in entry)).toBe(true);

    const docRes = await runDoctor({ configDir, dataDir });
    expect(docRes.ok).toBe(true);

    // Boot 2-process supervised runtime in --shadow mode (ephemeral rotated system:channel token!)
    const rt = await startSupervisedRuntime({
      dataDir,
      ownerPartyId: 'owner',
      shadowMode: true,
      webEnabled: true,
      webPort: 0,
      approvalChannelIds: ['web:control'],
      enableExternalInbound: false,
    });
    runtimes.push(rt);

    expect(rt.daemonPid).toBeGreaterThan(0);
    expect(rt.channelsPid).toBeGreaterThan(0);
    expect(rt.daemonPid).not.toBe(rt.channelsPid);
    expect(rt.webUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(rt.bootstrapUrl).toContain('#code=');

    // Redeem one-time code and fetch /api/state via Web workbench
    const code = (rt.bootstrapUrl ?? '').split('#code=')[1] ?? '';
    const redeemRes = await fetch(`${rt.webUrl ?? ''}/api/auth/redeem`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code }),
    });
    expect(redeemRes.status).toBe(200);
    const { token: bearer } = (await redeemRes.json()) as { token: string };

    const stRes = await fetch(`${rt.webUrl ?? ''}/api/state`, {
      headers: { Authorization: `Bearer ${bearer}` },
    });
    expect(stRes.status).toBe(200);
    const stJson = (await stRes.json()) as { shadowMode: boolean; daemonHealthy: boolean };
    expect(stJson.shadowMode).toBe(true);
    expect(stJson.daemonHealthy).toBe(true);

    // Orderly 3-stage shutdown
    await rt.stop();
    runtimes.pop();

    // Legacy Spec 005 outbox.db migration test: VACUUM INTO backup + quarantined_legacy
    const migDir = makeTempDir('sd2-mig-');
    const legacyDb = new DatabaseSync(join(migDir, 'outbox.db'));
    legacyDb.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE outbox (
        outbox_id TEXT PRIMARY KEY,
        intent_id TEXT NOT NULL,
        command_id TEXT NOT NULL UNIQUE,
        party_id TEXT NOT NULL,
        delivery_id TEXT,
        item_id TEXT,
        kind TEXT NOT NULL CHECK(kind IN ('ask', 'report', 'reply')),
        payload_json TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('staged', 'pending')),
        created_at INTEGER NOT NULL
      );
      INSERT INTO outbox VALUES ('ob-legacy-1', 'i1', 'c1', 'worker', NULL, NULL, 'report', '{"body":"old"}', 'pending', 1000);
    `);
    legacyDb.close();

    const upgraded = openOutboxStore(migDir);
    try {
      expect(upgraded.migratedFromLegacy).toBe(true);
      expect(upgraded.getSchemaVersion()).toBe(3);
      expect(existsSync(join(migDir, 'outbox.db.v1.bak'))).toBe(true);
      expect(upgraded.getOutbox('ob-legacy-1')?.status).toBe('quarantined_legacy');
      const ep = upgraded.openEpoch('w1', 2000);
      const claim = upgraded.claimOutboxBatch({ epoch: ep.epoch, now: 2000 });
      expect(claim.claimed.length).toBe(0);
    } finally {
      upgraded.close();
    }
  });

  it('C2, C3 & C4: proves JIT content-bound approval, substitution block, zero orphan grants, capability isolation, massReachThreshold lock, and truncation guard', async () => {
    const dir = makeTempDir('sd2-sec-c234-');
    let now = 1_700_000_000_000;

    // Build profile with owner bound to slack:U_OWNER_1 and non-owner bound to slack:U_GUEST_9
    const profileWithBindings = compileProfile({
      ...STARTER_PROFILE_DATA,
      lexicon: {
        ...STARTER_PROFILE_DATA.lexicon,
        parties: [
          {
            id: 'owner',
            kind: 'seat',
            roles: ['owner'],
            displayName: 'Owner',
            senderRefs: [{ source: 'slack', ref: 'U_OWNER_1' }],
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
            senderRefs: [{ source: 'slack', ref: 'U_GUEST_9' }],
          },
        ],
      },
    });

    const daemon = await startGatedDaemon({
      dataDir: dir,
      clock: () => now,
      tickIntervalMs: 0,
      queuePollIntervalMs: 100,
      gate: {
        profile: profileWithBindings,
        profileStateDir: dir,
        approvalChannelIds: ['web:control', 'slack:D01234OWNER'],
        massReachThreshold: 20,
      },
    });
    daemons.push(daemon);

    // Reserved internal principals cannot be minted in tokens.json (P0-1)
    expect(() => addToken(dir, 'system:gate')).toThrow(/reserved/i);
    expect(() => addToken(dir, 'system:daemon')).toThrow(/reserved/i);

    const adminTok = addToken(dir, 'system:admin').token;
    const chTok = addToken(dir, 'system:channel').token;
    const workerTok = addToken(dir, 'party:worker').token;

    const adminClient = new SheepdogClient({ dataDir: dir, token: adminTok });
    const chClient = new SheepdogClient({ dataDir: dir, token: chTok });
    const workerClient = new SheepdogClient({ dataDir: dir, token: workerTok });

    // Bootstrap ledger
    for (const cmd of [
      {
        id: 'boot-pol',
        type: 'policy.apply',
        actor: 'system',
        payload: { version: profileWithBindings.version, params: profileWithBindings.data.kernelParams },
      },
      { id: 'boot-owner', type: 'party.register', actor: 'system', payload: { partyId: 'owner', kind: 'seat', roles: ['owner'] } },
      { id: 'boot-worker', type: 'party.register', actor: 'system', payload: { partyId: 'worker', kind: 'seat', roles: [] } },
      { id: 'boot-item', type: 'item.open', actor: 'system', payload: { itemId: 'item-a', title: 'Release', responsible: 'worker' } },
      {
        id: 'boot-del',
        type: 'delivery.plan',
        actor: 'system',
        payload: {
          deliveryId: 'del-a',
          targetParty: 'worker',
          itemId: 'item-a',
          priority: 'normal',
          receiptRequired: false,
        },
      },
      {
        id: 'boot-disp',
        type: 'delivery.dispatch',
        actor: 'system',
        payload: {
          deliveryId: 'del-a',
          attempt: 1,
          payloadHash: 'b'.repeat(64),
          payloadBytes: 10,
          mode: 'turn',
          hostSessionRef: 'sess-a',
        },
      },
      {
        id: 'boot-start',
        type: 'delivery.start',
        actor: 'system',
        payload: {
          deliveryId: 'del-a',
          hostSessionRef: 'sess-a',
          evidenceKind: 'host_ack',
        },
      },
    ]) {
      const r = await adminClient.submit(cmd);
      expect('outcome' in r && r.outcome).toBe('accepted');
    }
    const ackDelA = await workerClient.submit({
      id: 'boot-ack-a',
      type: 'delivery.ackRules',
      actor: 'worker',
      expectedRev: 3,
      payload: { deliveryId: 'del-a', state: 'read' },
    });
    expect('outcome' in ackDelA && ackDelA.outcome).toBe('accepted');

    // --- C4: Capability boundary (IPC AND disk queue!) ---
    await expect(
      chClient.submit({
        id: 'forged-grant-ipc',
        type: 'grant.issue',
        actor: 'system',
        payload: {
          grantId: 'g-evil-1',
          kind: 'standing',
          effect: 'allow',
          scope: { tags: ['destructive'] },
          grantedBy: 'owner',
          origin: 'click',
        },
      }),
    ).rejects.toMatchObject({ code: 'forbidden_method' });

    // Disk queue bypass attempt by system:channel MUST be rejected at executeAndPersistCommand!
    const rawEvilCmd = JSON.stringify({
      id: 'forged-grant-queue',
      type: 'grant.issue',
      actor: 'system',
      payload: {
        grantId: 'g-evil-2',
        kind: 'standing',
        effect: 'allow',
        scope: { tags: ['destructive'] },
        grantedBy: 'owner',
        origin: 'click',
      },
    });
    enqueueCommandToDisk({
      dataDir: dir,
      token: chTok,
      commandId: 'forged-grant-queue',
      rawCommandText: rawEvilCmd,
      queuedAt: now,
    });
    await new Promise((r) => setTimeout(r, 300));
    const stateAfterQueue = await adminClient.queryState();
    expect(JSON.stringify(stateAfterQueue.state)).not.toContain('g-evil-2');

    // party:worker cannot invoke outbox.claim or audience.upsert or action.execute
    await expect(workerClient.outboxClaim({ epoch: 1 })).rejects.toMatchObject({ code: 'forbidden_method' });
    await expect(
      workerClient.audienceUpsert({
        channelId: 'slack:C01234ABCD',
        channelKind: 'group',
        hasExternalOrg: false,
        memberCount: 2,
        observedAt: now,
        ttlMs: 60_000,
      }),
    ).rejects.toMatchObject({ code: 'forbidden_method' });

    // Sanity checks on audience.upsert
    await expect(
      chClient.audienceUpsert({
        channelId: 'slack:C01234ABCD',
        channelKind: 'internal',
        hasExternalOrg: false,
        memberCount: 2,
        observedAt: now,
        ttlMs: 60_000,
      }),
    ).rejects.toMatchObject({ code: 'bad_request' });
    await expect(
      chClient.audienceUpsert({
        channelId: 'slack:D01234OWNER',
        channelKind: 'dm',
        hasExternalOrg: false,
        memberCount: 5,
        observedAt: now,
        ttlMs: 60_000,
      }),
    ).rejects.toMatchObject({ code: 'bad_request' });

    // --- C4: massReachThreshold P0 fix ---
    await chClient.audienceUpsert({
      channelId: 'slack:C05000LARGE',
      channelKind: 'group',
      hasExternalOrg: false,
      memberCount: 50,
      observedAt: now,
      ttlMs: 60_000,
    });
    const massRes = await workerClient.saySubmit({
      requestId: 'req-mass-bypass',
      deliveryId: 'del-a',
      kind: 'report',
      body: 'Trying to raise massReachThreshold',
      audience: {
        channelKind: 'group',
        channelId: 'slack:C05000LARGE',
        massReachThreshold: 1_000_000_000,
      },
    });
    // Must NOT be queued! Must hit `mass_reach` -> pending_approval
    expect(massRes.status).toBe('pending_approval');

    // --- C2: say.submit ask -> non-owner rejected -> owner approves -> new outbox row queued (and MCP replay preserves it!) ---
    const inspect1 = await chClient.outboxInspect();
    const massAsk = inspect1.pendingAsks.find((a) => a.askRef === massRes.askRef);
    expect(massAsk).toBeDefined();
    const approveTok = massAsk?.actionButtons.find((b) => b.actionKind === 'approve')?.tokenId ?? '';
    const denyTok = massAsk?.actionButtons.find((b) => b.actionKind === 'deny')?.tokenId ?? '';
    expect(approveTok).toMatch(/^act_[0-9a-f]{32}$/);

    // Find the Slack card's approve token to test external channel/message binding + non-owner rejection
    const slackMassCard = inspect1.entries.find(
      (e) => e.outboxId === `card:${massRes.askRef ?? ''}:slack:D01234OWNER`,
    );
    const slackApproveTok =
      slackMassCard?.actionButtons?.find((b) => b.actionKind === 'approve')?.tokenId ?? '';
    expect(slackApproveTok).toMatch(/^act_[0-9a-f]{32}$/);

    // Omitting externalChannelId/externalMessageId on external callback MUST return channel_mismatch (P2 #2)!
    const missingBindRes = await chClient.actionExecute({
      tokenId: slackApproveTok,
      senderSource: 'slack',
      senderRef: 'U_OWNER_1',
    });
    expect(missingBindRes.outcome).toBe('channel_mismatch');

    // Wrong channelId MUST return channel_mismatch!
    const wrongChRes = await chClient.actionExecute({
      tokenId: slackApproveTok,
      senderSource: 'slack',
      senderRef: 'U_OWNER_1',
      externalChannelId: 'C05000LARGE',
      externalMessageId: '1700000001.0001',
    });
    expect(wrongChRes.outcome).toBe('channel_mismatch');

    // Non-owner click on the right channel rejected without consuming ask (M1)!
    const nonOwnerRes = await chClient.actionExecute({
      tokenId: slackApproveTok,
      senderSource: 'slack',
      senderRef: 'U_GUEST_9',
      externalChannelId: 'D01234OWNER',
      externalMessageId: '1700000001.0001',
    });
    expect(nonOwnerRes.outcome).toBe('forbidden_actor');

    // Owner approves via Web -> atomic [grant.issue, intent.judge] -> newOutboxId queued!
    const ownerAppr = await chClient.actionExecute({
      tokenId: approveTok,
      senderSource: 'web',
      senderRef: 'owner',
    });
    expect(ownerAppr.outcome).toBe('approved');
    expect(ownerAppr.newOutboxId).toMatch(/^ob_appr_/);

    // Mutual exclusion: Deny on same ask fails with already_resolved (M4)!
    const lateDeny = await chClient.actionExecute({
      tokenId: denyTok,
      senderSource: 'web',
      senderRef: 'owner',
    });
    expect(lateDeny.outcome).toBe('already_resolved');

    // MCP retry with same requestId MUST return queued (NOT delete the approved row — Spec 006 P0 fix!)
    const replaySay = await workerClient.saySubmit({
      requestId: 'req-mass-bypass',
      deliveryId: 'del-a',
      kind: 'report',
      body: 'Trying to raise massReachThreshold',
      audience: {
        channelKind: 'group',
        channelId: 'slack:C05000LARGE',
      },
    });
    expect(replaySay.status).toBe('queued');
    expect(replaySay.outboxId).toBe(ownerAppr.newOutboxId);

    // --- C3: Content-bound tool approval + substitution attack blocked + cwd change blocked ---
    const toolAsk = await workerClient.gateToolCall({
      sessionId: 'sess-a',
      deliveryId: 'del-a',
      callId: 'call-rm-1',
      channel: 'hook',
      hostDialect: 'codex',
      cwd: '/tmp/proj-a',
      toolCall: { tool: 'shell', command: 'rm -rf build/' },
    });
    expect(toolAsk.decision).toBe('ask');

    const inspect2 = await chClient.outboxInspect();
    const rmAsk = inspect2.pendingAsks.find((a) => a.askRef === toolAsk.askRef);
    const rmApproveTok = rmAsk?.actionButtons.find((b) => b.actionKind === 'approve')?.tokenId ?? '';

    const ticketRes = await chClient.actionExecute({
      tokenId: rmApproveTok,
      senderSource: 'web',
      senderRef: 'owner',
    });
    expect(ticketRes.outcome).toBe('approved_ticket');

    // Substitution attack #1: different command in same item -> MUST NOT use ticket!
    const subst1 = await workerClient.gateToolCall({
      sessionId: 'sess-a',
      deliveryId: 'del-a',
      callId: 'call-rm-evil',
      channel: 'hook',
      hostDialect: 'codex',
      cwd: '/tmp/proj-a',
      toolCall: { tool: 'shell', command: 'rm -rf ~/Documents' },
    });
    expect(subst1.decision).toBe('ask');

    // Substitution attack #2: same command in DIFFERENT cwd -> MUST NOT use ticket (P1-1)!
    const subst2 = await workerClient.gateToolCall({
      sessionId: 'sess-a',
      deliveryId: 'del-a',
      callId: 'call-rm-cwd',
      channel: 'hook',
      hostDialect: 'codex',
      cwd: '/tmp/other-dir',
      toolCall: { tool: 'shell', command: 'rm -rf build/' },
    });
    expect(subst2.decision).toBe('ask');

    // Exact match (same command + same cwd) -> JIT atomic grant + allow!
    const exactRetry = await workerClient.gateToolCall({
      sessionId: 'sess-a',
      deliveryId: 'del-a',
      callId: 'call-rm-1',
      channel: 'hook',
      hostDialect: 'codex',
      cwd: '/tmp/proj-a',
      toolCall: { tool: 'shell', command: 'rm -rf build/' },
    });
    expect(exactRetry.decision).toBe('allow');

    // --- P1-2: Truncated >EXTERNAL_CARD_SAFE_CHARS card cannot be approved externally ---
    const longBody = 'A'.repeat(2600) + ' SECRET_DANGEROUS_TAIL';
    const truncSay = await workerClient.saySubmit({
      requestId: 'req-long-600',
      deliveryId: 'del-a',
      kind: 'report',
      summary: 'Long external report',
      body: longBody,
      audience: { channelKind: 'group', channelId: 'slack:C05000LARGE' },
    });
    expect(truncSay.status).toBe('pending_approval');
    const inspect3 = await chClient.outboxInspect();
    const longAsk = inspect3.pendingAsks.find((a) => a.askRef === truncSay.askRef);
    expect(longAsk?.truncatedForExternal).toBe(true);
    // External Slack approval card MUST NOT contain an Approve button
    const slackCard = inspect3.entries.find(
      (e) => e.outboxId === `card:${truncSay.askRef ?? ''}:slack:D01234OWNER`,
    );
    expect(slackCard?.actionButtons?.some((b) => b.actionKind === 'approve')).toBe(false);
    // Even if someone passes an approve token from Slack on a truncated card, action.execute rejects!
    const webLongTok = longAsk?.actionButtons.find((b) => b.actionKind === 'approve')?.tokenId ?? '';
    const extTry = await chClient.actionExecute({
      tokenId: webLongTok,
      senderSource: 'slack',
      senderRef: 'U_OWNER_1',
      externalChannelId: 'D01234OWNER',
      externalMessageId: '1700000002.0001',
    });
    // Rejected either by channel_mismatch (web token used from slack) or truncated_web_only!
    expect(['channel_mismatch', 'truncated_web_only']).toContain(extTry.outcome);

    // --- P0-2: Late approval after item.stop writes ZERO orphan grants into ledger.db! ---
    const grantsBeforeStop = Object.keys(
      (
        (await adminClient.queryState()).state as {
          grants: { buckets: Record<string, unknown> };
        }
      ).grants.buckets,
    ).length;

    await adminClient.submit({
      id: 'stop-item-a',
      type: 'item.stop',
      actor: 'system',
      payload: { itemId: 'item-a', reasonCode: 'owner_stop' },
    });

    const lateAppr = await chClient.actionExecute({
      tokenId: webLongTok,
      senderSource: 'web',
      senderRef: 'owner',
    });
    expect(lateAppr.outcome).toBe('approved_but_blocked');

    const grantsAfterStop = Object.keys(
      (
        (await adminClient.queryState()).state as {
          grants: { buckets: Record<string, unknown> };
        }
      ).grants.buckets,
    ).length;
    expect(grantsAfterStop).toBe(grantsBeforeStop);

    // --- M3 & M13 & P1-4: Expired token rejected, expired audience falls back to ask & triggers refresh (not killed!), tightened audience marks audience_drifted ---
    const expItemCmd = await adminClient.submit({
      id: 'boot-item-b',
      type: 'item.open',
      actor: 'system',
      payload: { itemId: 'item-b', title: 'Audience test', responsible: 'worker' },
    });
    expect('outcome' in expItemCmd && expItemCmd.outcome).toBe('accepted');
    for (const cmd of [
      {
        id: 'boot-del-b',
        type: 'delivery.plan',
        actor: 'system',
        payload: {
          deliveryId: 'del-b',
          targetParty: 'worker',
          itemId: 'item-b',
          priority: 'normal',
          receiptRequired: false,
        },
      },
      {
        id: 'boot-disp-b',
        type: 'delivery.dispatch',
        actor: 'system',
        payload: {
          deliveryId: 'del-b',
          attempt: 1,
          payloadHash: 'c'.repeat(64),
          payloadBytes: 10,
          mode: 'turn',
          hostSessionRef: 'sess-b',
        },
      },
      {
        id: 'boot-start-b',
        type: 'delivery.start',
        actor: 'system',
        payload: {
          deliveryId: 'del-b',
          hostSessionRef: 'sess-b',
          evidenceKind: 'host_ack',
        },
      },
    ]) {
      const r = await adminClient.submit(cmd);
      expect('outcome' in r && r.outcome).toBe('accepted');
    }
    const ackDelB = await workerClient.submit({
      id: 'boot-ack-b',
      type: 'delivery.ackRules',
      actor: 'worker',
      expectedRev: 3,
      payload: { deliveryId: 'del-b', state: 'read' },
    });
    expect('outcome' in ackDelB && ackDelB.outcome).toBe('accepted');

    // Small internal Slack channel valid for 10s
    await chClient.audienceUpsert({
      channelId: 'slack:C09999SMALL',
      channelKind: 'group',
      hasExternalOrg: false,
      memberCount: 3,
      observedAt: now,
      ttlMs: 10_000,
    });
    const okSmallSay = await workerClient.saySubmit({
      requestId: 'req-small-1',
      deliveryId: 'del-b',
      kind: 'report',
      body: 'Safe small group message',
      audience: { channelKind: 'group', channelId: 'slack:C09999SMALL' },
    });
    expect(okSmallSay.status).toBe('queued');

    // Advance clock past TTL (10s) -> claim returns needsAudienceRefresh (does NOT kill row!)
    now += 15_000;
    const epAud = await chClient.outboxOpenEpoch({ workerId: 'w-aud' });
    const claimExpired = await chClient.outboxClaim({
      epoch: epAud.epoch,
      channelPrefixes: ['slack:'],
    });
    expect(claimExpired.needsAudienceRefresh).toContain('slack:C09999SMALL');
    expect(claimExpired.entries.some((e) => e.outboxId === okSmallSay.outboxId)).toBe(false);

    // Expired audience also causes a NEW say.submit to fall back to non-authoritative -> pending_approval (M13)!
    const staleSay = await workerClient.saySubmit({
      requestId: 'req-small-stale',
      deliveryId: 'del-b',
      kind: 'report',
      body: 'Sent while audience cache expired',
      audience: { channelKind: 'group', channelId: 'slack:C09999SMALL' },
    });
    expect(staleSay.status).toBe('pending_approval');

    // Now refresh audience showing external user joined -> earlier queued row transitions to audience_drifted!
    await chClient.audienceUpsert({
      channelId: 'slack:C09999SMALL',
      channelKind: 'group',
      hasExternalOrg: true,
      memberCount: 4,
      observedAt: now,
      ttlMs: 60_000,
    });
    const claimDrifted = await chClient.outboxClaim({
      epoch: epAud.epoch,
      channelPrefixes: ['slack:'],
    });
    expect(claimDrifted.entries.some((e) => e.outboxId === okSmallSay.outboxId)).toBe(false);
    const afterDrift = await chClient.outboxInspect();
    expect(afterDrift.entries.find((e) => e.outboxId === okSmallSay.outboxId)?.status).toBe(
      'audience_drifted',
    );

    // Advance clock past askTtlMs (15m) -> staleSay approval token MUST be rejected as expired (M3)!
    const staleAsk = afterDrift.pendingAsks.find((a) => a.askRef === staleSay.askRef);
    const staleApproveTok = staleAsk?.actionButtons.find((b) => b.actionKind === 'approve')?.tokenId ?? '';
    now += 20 * 60_000;
    const expAct = await chClient.actionExecute({
      tokenId: staleApproveTok,
      senderSource: 'web',
      senderRef: 'owner',
    });
    expect(expAct.outcome).toBe('expired');
  });
});
