import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { SheepdogClient } from '@sheepdog/client';
import {
  addToken,
  ensurePersistentPrincipalToken,
  getPrincipalTokenPath,
  readTokens,
  type DaemonHandle,
} from '@sheepdog/daemon';
import { EMPTY_BODY_SHA256, initialState } from '@sheepdog/kernel';
import { STARTER_PROFILE_DATA, compileProfile, compileProfileSyncCommands } from '@sheepdog/profile';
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

describe('Spec 007 Wave 0 Security Contracts & T1 Mutation Falsification (W0-01..W0-07)', () => {
  it('enforces default-deny principal matrix, signal source namespace binding, party.register roles:[], hashed tokens, and CLI tokenId redaction', async () => {
    const dir = makeTempDir('sd2-w0-sec-');
    const loopsDir = join(dir, 'loops-outside');
    mkdirSync(loopsDir, { recursive: true });
    const now = 1_750_000_000_000;

    const profile = compileProfile({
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
            senderRefs: [{ source: 'slack', ref: 'U_PEER_2' }],
          },
        ],
      },
    });

    const daemon = await startGatedDaemon({
      dataDir: dir,
      clock: () => now,
      tickIntervalMs: 0,
      queuePollIntervalMs: 0,
      gate: {
        profile,
        profileStateDir: dir,
        loopsDir,
        alertChannelIds: ['slack:C0ALERT99'],
        autoReplyTemplates: {
          'non-owner-dm': 'Hi! Please reach out to the owner directly.',
        },
      },
    });
    daemons.push(daemon);

    const adminTok = addToken(dir, 'system:admin').token;
    const orchTok = addToken(dir, 'system:orchestrator').token;
    const chTok = addToken(dir, 'system:channel').token;
    const unknownSysTok = addToken(dir, 'system:attacker_unknown').token;
    const { token: cliTok } = ensurePersistentPrincipalToken(dir, 'system:cli');
    const { token: hostTok } = ensurePersistentPrincipalToken(dir, 'system:host-antigravity');
    const workerTok = addToken(dir, 'party:worker').token;

    // P0-A: tokens.json contains ZERO plaintext tokens!
    const rawTokensJson = readFileSync(join(dir, 'tokens.json'), 'utf8');
    expect(rawTokensJson).not.toContain(adminTok);
    expect(rawTokensJson).not.toContain(orchTok);
    expect(rawTokensJson).not.toContain(cliTok);
    expect(readTokens(dir).every((e) => 'tokenHash' in e)).toBe(true);

    const adminClient = new SheepdogClient({ dataDir: dir, token: adminTok });
    const orchClient = new SheepdogClient({ dataDir: dir, token: orchTok });
    const chClient = new SheepdogClient({ dataDir: dir, token: chTok });
    const unknownClient = new SheepdogClient({ dataDir: dir, token: unknownSysTok });
    const cliClient = new SheepdogClient({ dataDir: dir, token: cliTok });
    const hostClient = new SheepdogClient({ dataDir: dir, token: hostTok });
    const workerClient = new SheepdogClient({ dataDir: dir, token: workerTok });

    // Bootstrap ledger via system:admin
    for (const cmd of [
      {
        id: 'boot-pol',
        type: 'policy.apply',
        actor: 'system',
        payload: { version: profile.version, params: profile.data.kernelParams },
      },
      { id: 'boot-owner', type: 'party.register', actor: 'system', payload: { partyId: 'owner', kind: 'seat', roles: ['owner'] } },
      { id: 'boot-worker', type: 'party.register', actor: 'system', payload: { partyId: 'worker', kind: 'seat', roles: [] } },
      { id: 'boot-item', type: 'item.open', actor: 'system', payload: { itemId: 'item-1', title: 'Wave0', responsible: 'worker' } },
      {
        id: 'boot-bind',
        type: 'session.bind',
        actor: 'system',
        payload: {
          hostSessionRef: 'sess-worker-1',
          partyId: 'worker',
          hostKind: 'antigravity-desktop',
          lifecycle: 'standing',
        },
      },
      {
        id: 'boot-del',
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
        id: 'boot-disp',
        type: 'delivery.dispatch',
        actor: 'system',
        payload: {
          deliveryId: 'del-1',
          attempt: 1,
          payloadHash: 'a'.repeat(64),
          payloadBytes: 10,
          mode: 'turn',
          hostSessionRef: 'sess-worker-1',
        },
      },
      {
        id: 'boot-start',
        type: 'delivery.start',
        actor: 'system',
        payload: {
          deliveryId: 'del-1',
          hostSessionRef: 'sess-worker-1',
          evidenceKind: 'host_ack',
        },
      },
    ]) {
      const res = await adminClient.submit(cmd);
      expect('outcome' in res && res.outcome).toBe('accepted');
    }
    const ackRes = await workerClient.submit({
      id: 'boot-ack',
      type: 'delivery.ackRules',
      actor: 'worker',
      expectedRev: 3,
      payload: { deliveryId: 'del-1', state: 'read' },
    });
    expect('outcome' in ackRes && ackRes.outcome).toBe('accepted');

    // --- T1 #3: Default-deny unknown system:* AND positive control on grant.issue ---
    await expect(unknownClient.queryState()).rejects.toMatchObject({ code: 'forbidden_method' });
    const grantCmd = {
      id: 'g-t1-test',
      type: 'grant.issue',
      actor: 'system',
      payload: {
        grantId: 'g-only-admin',
        kind: 'standing',
        effect: 'allow',
        scope: { tags: ['prod_write'], actor: ['worker'] },
        grantedBy: 'owner',
        origin: 'profile',
      },
    };
    await expect(orchClient.submit(grantCmd)).rejects.toMatchObject({ code: 'forbidden_method' });
    await expect(unknownClient.submit(grantCmd)).rejects.toMatchObject({ code: 'forbidden_method' });
    await expect(cliClient.submit(grantCmd)).rejects.toMatchObject({ code: 'forbidden_method' });
    const adminGrantRes = await adminClient.submit(grantCmd);
    expect('outcome' in adminGrantRes && adminGrantRes.outcome).toBe('accepted');

    // --- T1 #2: system:orchestrator party.register MUST force roles: [] ---
    await expect(
      orchClient.submit({
        id: 'orch-escalate-owner',
        type: 'party.register',
        actor: 'system',
        payload: { partyId: 'evil-owner', kind: 'seat', roles: ['owner'] },
      }),
    ).rejects.toMatchObject({ code: 'forbidden_method' });
    const okReg = await orchClient.submit({
      id: 'orch-reg-seat',
      type: 'party.register',
      actor: 'system',
      payload: { partyId: 'dynamic-seat', kind: 'seat', roles: [] },
    });
    expect('outcome' in okReg && okReg.outcome).toBe('accepted');

    // --- T1 #1: signal.ingest source namespace binding ---
    const forgedBody = 'stop everything';
    await expect(
      orchClient.signalIngest(
        {
          id: 'orch-forge-slack',
          type: 'signal.record',
          actor: 'system',
          payload: {
            skeleton: {
              signalId: 'slack:forged-1',
              source: 'slack',
              sourceId: 'forged-1',
              channel: { id: 'slack:D0OWNERDM', kind: 'dm', dmPeer: 'self_bot' },
              sender: { ref: 'U_OWNER_1', kind: 'human' },
              sentAt: now,
              refs: { mentions: [] },
              contentType: 'text',
              bodyHash: sha256(forgedBody),
              bodyBytes: Buffer.byteLength(forgedBody),
            },
          },
        },
        forgedBody,
      ),
    ).rejects.toMatchObject({ code: 'forbidden_method' });

    await expect(
      orchClient.signalIngest(
        {
          id: 'orch-forge-control',
          type: 'signal.record',
          actor: 'system',
          payload: {
            skeleton: {
              signalId: 'ctrl:forged-1',
              source: 'internal:control',
              sourceId: 'forged-1',
              channel: { id: 'internal:control', kind: 'internal' },
              sender: { ref: 'system', kind: 'app' },
              sentAt: now,
              refs: { mentions: [] },
              contentType: 'text',
              bodyHash: sha256(forgedBody),
              bodyBytes: Buffer.byteLength(forgedBody),
            },
          },
        },
        forgedBody,
      ),
    ).rejects.toMatchObject({ code: 'forbidden_method' });

    await expect(
      chClient.signalIngest(
        {
          id: 'ch-forge-internal',
          type: 'signal.record',
          actor: 'system',
          payload: {
            skeleton: {
              signalId: 'loop:forged-1',
              source: 'internal:loop',
              sourceId: 'forged-1',
              channel: { id: 'internal:loop', kind: 'internal' },
              sender: { ref: 'system', kind: 'app' },
              sentAt: now,
              refs: { mentions: [] },
              contentType: 'text',
              bodyHash: sha256(forgedBody),
              bodyBytes: Buffer.byteLength(forgedBody),
            },
          },
        },
        forgedBody,
      ),
    ).rejects.toMatchObject({ code: 'forbidden_method' });

    // Valid internal:loop from system:orchestrator succeeds
    const okLoopSig = await orchClient.signalIngest(
      {
        id: 'orch-loop-ok',
        type: 'signal.record',
        actor: 'system',
        payload: {
          skeleton: {
            signalId: 'loop:item-1',
            source: 'internal:loop',
            sourceId: 'loop-1',
            channel: { id: 'internal:loop', kind: 'internal' },
            sender: { ref: 'system', kind: 'app' },
            sentAt: now,
            refs: { mentions: [] },
            contentType: 'text',
            bodyHash: sha256('loop event'),
            bodyBytes: Buffer.byteLength('loop event'),
          },
        },
      },
      'loop event',
    );
    expect('outcome' in okLoopSig && okLoopSig.outcome).toBe('accepted');

    // --- T1 #4 & #5: Unbound & bound sessions blocked on tokens/, loops/, sidecar, plist, and `sd2` CLI ---
    const cliTokPath = getPrincipalTokenPath(dir, 'system:cli');
    const unboundTokenRead = await hostClient.gateToolCall({
      sessionId: 'unbound-personal-window',
      channel: 'hook',
      hostDialect: 'antigravity',
      toolCall: { tool: 'shell', command: `cat ${cliTokPath}` },
    });
    expect(unboundTokenRead.decision).toBe('deny');
    expect(unboundTokenRead.denyReason).toBe('self_protection');

    const unboundLoopRead = await hostClient.gateToolCall({
      sessionId: 'unbound-personal-window',
      channel: 'hook',
      hostDialect: 'antigravity',
      toolCall: { tool: 'file_write', path: join(loopsDir, 'my-loop', 'probe.py') },
    });
    expect(unboundLoopRead.decision).toBe('deny');
    expect(unboundLoopRead.denyReason).toBe('self_protection');

    const unboundPlistWrite = await hostClient.gateToolCall({
      sessionId: 'unbound-personal-window',
      channel: 'hook',
      hostDialect: 'antigravity',
      toolCall: {
        tool: 'file_write',
        path: join(homedir(), 'Library', 'LaunchAgents', 'com.example.sheepdog2.plist'),
      },
    });
    expect(unboundPlistWrite.decision).toBe('deny');
    expect(unboundPlistWrite.denyReason).toBe('self_protection');

    // T1 #5: Managed session invoking `sd2 loop approve` blocked by classifiers.ts
    const sd2Shell = await hostClient.gateToolCall({
      sessionId: 'sess-worker-1',
      deliveryId: 'del-1',
      channel: 'hook',
      hostDialect: 'antigravity',
      toolCall: { tool: 'shell', command: 'sd2 loop approve my-loop' },
    });
    expect(sd2Shell.decision).toBe('deny');
    expect(sd2Shell.denyReason).toBe('self_protection');

    // Unbound personal session running harmless non-protected command IS allowed
    const unboundSafe = await hostClient.gateToolCall({
      sessionId: 'unbound-personal-window',
      channel: 'hook',
      hostDialect: 'antigravity',
      toolCall: { tool: 'shell', command: 'ls /tmp' },
    });
    expect(unboundSafe.decision).toBe('allow');

    // Unbound host session CANNOT call say.submit or control.submit
    const unboundSay = await hostClient.saySubmit({
      requestId: 'unbound-say-1',
      sessionId: 'unbound-personal-window',
      kind: 'report',
      body: 'should fail',
      audience: { channelKind: 'internal', channelId: 'web:control' },
    });
    expect(unboundSay.status).toBe('denied');
    expect(unboundSay.reason).toBe('session_unbound');

    // --- T1 #6: dmPeer & ownerBotDmChannelId & xoxp- user identity guardrails ---
    await chClient.audienceUpsert({
      channelId: 'slack:D0OWNERDM',
      channelKind: 'dm',
      hasExternalOrg: false,
      memberCount: 2,
      observedAt: now,
      ttlMs: 600_000,
      isOwnerBotDm: true,
      ownerOnly: true,
      checkedWithTokenKind: 'bot',
    });
    await chClient.audienceUpsert({
      channelId: 'slack:C0HUB0001',
      channelKind: 'group',
      hasExternalOrg: false,
      memberCount: 2,
      observedAt: now,
      ttlMs: 600_000,
      ownerOnly: true,
      checkedWithTokenKind: 'bot',
    });

    // Record peer-to-owner DM (`dmPeer: 'other'`) vs peer-to-bot DM (`dmPeer: 'self_bot'`) vs owner-to-bot DM
    const dmBody = 'hello';
    for (const [sigId, dmPeer, senderRef] of [
      ['slack:dm-peer-owner', 'other', 'U_PEER_2'],
      ['slack:dm-peer-bot', 'self_bot', 'U_PEER_2'],
      ['slack:dm-owner-bot', 'self_bot', 'U_OWNER_1'],
    ] as const) {
      await chClient.signalIngest(
        {
          id: `ing:${sigId}`,
          type: 'signal.record',
          actor: 'system',
          payload: {
            skeleton: {
              signalId: sigId,
              source: 'slack',
              sourceId: sigId,
              channel: { id: 'slack:D0TESTDM1', kind: 'dm', dmPeer },
              sender: { ref: senderRef, kind: 'human' },
              sentAt: now,
              refs: { mentions: [] },
              contentType: 'text',
              bodyHash: sha256(dmBody),
              bodyBytes: Buffer.byteLength(dmBody),
            },
          },
        },
        dmBody,
      );
    }

    // auto_reply rejected on dmPeer='other' and on owner message; accepted ONLY on dmPeer='self_bot' && non-owner!
    await expect(
      orchClient.noticeSubmit({
        mode: 'auto_reply',
        signalId: 'slack:dm-peer-owner',
        ruleId: 'non-owner-dm',
      }),
    ).rejects.toMatchObject({ code: 'bad_request' });
    await expect(
      orchClient.noticeSubmit({
        mode: 'auto_reply',
        signalId: 'slack:dm-owner-bot',
        ruleId: 'non-owner-dm',
      }),
    ).rejects.toMatchObject({ code: 'bad_request' });
    const okAutoReply = await orchClient.noticeSubmit({
      mode: 'auto_reply',
      signalId: 'slack:dm-peer-bot',
      ruleId: 'non-owner-dm',
    });
    expect(okAutoReply.ok).toBe(true);

    // identity='user' forbidden on non-reply AND on ownerBotDm / Hub / Alert channels!
    const userAskDenied = await hostClient.saySubmit({
      requestId: 'req-user-ask',
      sessionId: 'sess-worker-1',
      deliveryId: 'del-1',
      kind: 'ask',
      identity: 'user',
      body: 'Asking as user must be denied',
      audience: { channelKind: 'internal', channelId: 'web:control' },
      options: [
        { id: 'a', label: 'Option A' },
        { id: 'b', label: 'Option B' },
      ],
    });
    expect(userAskDenied.status).toBe('denied');
    expect(userAskDenied.reason).toBe('user_identity_reply_only');

    const userOnOwnerDm = await hostClient.saySubmit({
      requestId: 'req-user-dm',
      sessionId: 'sess-worker-1',
      deliveryId: 'del-1',
      kind: 'reply',
      identity: 'user',
      body: 'Replying as user in ownerBotDm must be denied',
      audience: { channelKind: 'dm', channelId: 'slack:D0OWNERDM' },
    });
    expect(userOnOwnerDm.status).toBe('denied');
    expect(userOnOwnerDm.reason).toBe('user_identity_forbidden_channel');

    const userOnHub = await hostClient.saySubmit({
      requestId: 'req-user-hub',
      sessionId: 'sess-worker-1',
      deliveryId: 'del-1',
      kind: 'reply',
      identity: 'user',
      body: 'Replying as user in Hub must be denied',
      audience: { channelKind: 'group', channelId: 'slack:C0HUB0001' },
    });
    expect(userOnHub.status).toBe('denied');
    expect(userOnHub.reason).toBe('user_identity_forbidden_channel');

    // --- T1 #7: Whole-card atomic CAS + click ledger signal + CLI tokenId redaction ---
    const obCreate = await orchClient.submit({
      id: 'ob-ask-1',
      type: 'obligation.create',
      actor: 'system',
      payload: {
        obligationId: 'ob-decision-1',
        itemId: 'item-1',
        debtor: 'owner',
        creditor: 'worker',
        owes: 'decision',
      },
    });
    expect('outcome' in obCreate && obCreate.outcome).toBe('accepted');

    const askSubmit = await hostClient.saySubmit({
      requestId: 'req-ask-options',
      sessionId: 'sess-worker-1',
      deliveryId: 'del-1',
      kind: 'ask',
      body: 'Pick A or B for rollout',
      audience: { channelKind: 'internal', channelId: 'web:control' },
      options: [
        { id: 'opt_a', label: 'Option A' },
        { id: 'opt_b', label: 'Option B' },
      ],
    });
    expect(askSubmit.status).toBe('queued');
    expect(askSubmit.outboxId).toBeDefined();

    // system:cli outbox.inspect MUST redact tokenIds!
    const cliInspect = await cliClient.outboxInspect();
    const cliCard = cliInspect.entries.find((e) => e.outboxId === askSubmit.outboxId);
    expect(cliCard?.actionButtons?.length).toBe(2);
    expect(cliCard?.actionButtons?.every((b) => b.tokenId === undefined)).toBe(true);

    // system:channel outbox.inspect receives real tokenIds
    const chInspect = await chClient.outboxInspect();
    const chCard = chInspect.entries.find((e) => e.outboxId === askSubmit.outboxId);
    const btnA = chCard?.actionButtons?.find((b) => b.optionId === 'opt_a');
    const btnB = chCard?.actionButtons?.find((b) => b.optionId === 'opt_b');
    expect(btnA?.tokenId).toMatch(/^act_/);
    expect(btnB?.tokenId).toMatch(/^act_/);

    // Click A -> succeeds, emits click:<tokenId>, claims ob-decision-1 as `inferred`!
    const clickA = await chClient.actionExecute({
      tokenId: btnA!.tokenId!,
      senderSource: 'web',
      senderRef: 'owner',
    });
    expect(clickA.outcome).toBe('option_selected');
    expect(clickA.optionId).toBe('opt_a');
    expect(clickA.clickSignalId).toBe(`click:${btnA!.tokenId!}`);

    // Click B on the SAME card -> atomically blocked by whole-card CAS!
    const clickB = await chClient.actionExecute({
      tokenId: btnB!.tokenId!,
      senderSource: 'web',
      senderRef: 'owner',
    });
    expect(clickB.outcome).toBe('already_resolved');

    // Obligation was claimed as `inferred`; owner typing correction allows system:orchestrator dispute!
    const obAfterClick = await orchClient.queryObligation('ob-decision-1');
    expect(obAfterClick.obligation).toMatchObject({ status: 'claimed', claimSource: 'inferred' });

    const disputeRes = await orchClient.submit({
      id: 'dispute-after-correction',
      type: 'obligation.dispute',
      actor: 'system',
      payload: {
        obligationId: 'ob-decision-1',
        reason: 'owner changed mind in DM',
        evidenceSignalId: 'slack:dm-owner-bot',
      },
    });
    expect('outcome' in disputeRes && disputeRes.outcome).toBe('accepted');

    // --- Ephemeral lamb token isolation + control.submit authoritative forward ownerVerified ---
    const lambMinted = await orchClient.mintEphemeralLamb({ parentPartyId: 'worker' });
    expect(lambMinted.partyId).toMatch(/^lamb_/);
    const lambClient = new SheepdogClient({ dataDir: dir, token: lambMinted.token });

    // Lamb attempting say.submit even with parent's sessionId -> forbidden_method!
    await expect(
      lambClient.saySubmit({
        requestId: 'lamb-escape',
        sessionId: 'sess-worker-1',
        deliveryId: 'del-1',
        kind: 'report',
        body: 'lamb trying to speak externally',
        audience: { channelKind: 'internal', channelId: 'web:control' },
      }),
    ).rejects.toMatchObject({ code: 'forbidden_method' });

    // Lamb allowed ONLY lamb_report via control.submit
    await expect(
      lambClient.controlSubmit({
        requestId: 'lamb-bad-ctrl',
        kind: 'tell',
        payload: { targetParty: 'owner', message: 'hi' },
      }),
    ).rejects.toMatchObject({ code: 'forbidden_method' });
    const lambRep = await lambClient.controlSubmit({
      requestId: 'lamb-rep-1',
      kind: 'lamb_report',
      payload: { result: 'done' },
    });
    expect(lambRep.ok).toBe(true);

    // control.submit(forward): caller forging ownerVerified:true on non-owner signal is overridden to false!
    const fwdRes = await hostClient.controlSubmit({
      requestId: 'fwd-1',
      kind: 'forward',
      sessionId: 'sess-worker-1',
      payload: { signalId: 'slack:dm-peer-bot', ownerVerified: true },
    });
    expect(fwdRes.ok).toBe(true);
    const fwdBody = await orchClient.signalBody(fwdRes.signalId);
    expect(JSON.parse(fwdBody.body)).toMatchObject({ kind: 'forward', ownerVerified: false });

    // --- pre_send_glance check (U-052) ---
    await chClient.audienceUpsert({
      channelId: 'slack:D0TESTDM1',
      channelKind: 'dm',
      hasExternalOrg: false,
      memberCount: 2,
      observedAt: now,
      ttlMs: 600_000,
      checkedWithTokenKind: 'bot',
    });
    const staleRes = await hostClient.saySubmit({
      requestId: 'req-glance-stale',
      sessionId: 'sess-worker-1',
      deliveryId: 'del-1',
      kind: 'report',
      body: 'Replying without seeing latest DM',
      audience: { channelKind: 'dm', channelId: 'slack:D0TESTDM1' },
      lastSeenSignalSeq: 1,
    });
    expect(staleRes.status).toBe('rejected');
    expect(staleRes.staleChannelContext?.latestSignalId).toBe('slack:dm-owner-bot');

    // --- Web bootstrap link single-use CAS ---
    await chClient.webRegisterEndpoint({ webUrl: 'http://127.0.0.1:43123' });
    const link = await cliClient.webIssueBootstrapLink({});
    expect(link.url).toMatch(/^http:\/\/127\.0\.0\.1:43123\/#code=[0-9a-f]{48}$/);
    const code = link.url.split('#code=')[1]!;
    expect((await chClient.webRedeemBootstrapCode({ code })).ok).toBe(true);
    expect((await chClient.webRedeemBootstrapCode({ code })).ok).toBe(false);

    // --- query.duty read-only summary ---
    const duty = await cliClient.queryDuty();
    expect(duty.sessions.some((s) => s.sessionId === 'sess-worker-1')).toBe(true);
    expect(duty.activeItems.some((it) => it.itemId === 'item-1')).toBe(true);
  });

  it('enforces outbox v3 table CHECK(identity_mode != user OR kind = reply), sending-queue upsert, judged body protection, and v2->v3 migration', () => {
    const dir = makeTempDir('sd2-w0-outbox-');
    const store = openOutboxStore(dir);
    try {
      expect(store.getSchemaVersion()).toBe(3);

      // Table-level CHECK rejects identity_mode='user' when kind != 'reply'!
      expect(() =>
        store.stageOutbox({
          outboxId: 'ob-bad-user',
          origin: 'judged',
          intentId: 'ob-bad-user',
          commandId: 'ob-bad-user',
          partyId: 'worker',
          kind: 'report',
          channelId: 'slack:C123456',
          payloadJson: '{"body":"bad"}',
          identityMode: 'user',
          initialStatus: 'pending',
          createdAt: 1000,
        }),
      ).toThrow(/CHECK constraint failed/i);

      // Upsert while initial send is `sending` queues update instead of sending duplicate!
      const ep = store.openEpoch('w1', 1000);
      const first = store.upsertNoticeOutbox({
        outboxId: 'up-1',
        partyId: 'system',
        channelId: 'slack:C0HUB0001',
        upsertKey: 'hub:pinned_index',
        payloadJson: '{"body":"v1"}',
        pinInChannel: true,
        idempotencyWindowMs: 0,
        now: 1000,
      });
      expect(first.ok).toBe(true);
      const claimed = store.claimOutboxBatch({ epoch: ep.epoch, now: 1001 });
      expect(claimed.claimed.map((r) => r.outboxId)).toEqual(['up-1']);

      // Second upsert while `up-1` is `sending` -> queuedWhileSending=true, still 1 row!
      const second = store.upsertNoticeOutbox({
        outboxId: 'up-2',
        partyId: 'system',
        channelId: 'slack:C0HUB0001',
        upsertKey: 'hub:pinned_index',
        payloadJson: '{"body":"v2"}',
        pinInChannel: true,
        idempotencyWindowMs: 0,
        now: 1002,
      });
      expect(second).toEqual({
        ok: true,
        outboxId: 'up-1',
        updated: true,
        queuedWhileSending: true,
      });
      expect(store.listOutbox()).toHaveLength(1);

      // Ack initial send -> automatically transitions back to `pending` with v2 body & externalMessageId set!
      const ack = store.ackOutbox({
        outboxId: 'up-1',
        epoch: ep.epoch,
        externalChannelId: 'C0HUB0001',
        externalMessageId: '1700000001.000100',
        now: 1003,
      });
      expect(ack).toEqual({ ok: true, staleEpochAccepted: false, reQueuedUpdate: true });
      const rowAfterAck = store.getOutbox('up-1');
      expect(rowAfterAck?.status).toBe('pending');
      expect(rowAfterAck?.payloadJson).toBe('{"body":"v2"}');
      expect(rowAfterAck?.externalMessageId).toBe('1700000001.000100');

      // Judged session row cannot have its original body rewritten by upsertNoticeOutbox; footnoteOnly succeeds!
      store.stageOutbox({
        outboxId: 'judged-1',
        origin: 'judged',
        intentId: 'judged-1',
        commandId: 'judged-1',
        partyId: 'worker',
        kind: 'ask',
        channelId: 'slack:D0OWNERDM',
        upsertKey: 'card:judged-1',
        payloadJson: '{"body":"original session text"}',
        initialStatus: 'sent' as 'pending',
        createdAt: 1010,
      });
      const badRewrite = store.upsertNoticeOutbox({
        outboxId: 'x',
        partyId: 'system',
        channelId: 'slack:D0OWNERDM',
        upsertKey: 'card:judged-1',
        payloadJson: '{"body":"forged text"}',
        idempotencyWindowMs: 0,
        now: 1011,
      });
      expect(badRewrite).toEqual({ ok: false, reason: 'cannot_rewrite_judged_body' });

      const okFootnote = store.upsertNoticeOutbox({
        outboxId: 'x',
        partyId: 'system',
        channelId: 'slack:D0OWNERDM',
        upsertKey: 'card:judged-1',
        payloadJson: '{"body":"ignored"}',
        footnoteOnly: true,
        statusFootnote: 'Resolved by owner',
        clearActions: true,
        idempotencyWindowMs: 0,
        now: 1012,
      });
      expect(okFootnote.ok).toBe(true);
      expect(JSON.parse(store.getOutbox('judged-1')!.payloadJson)).toEqual({
        body: 'original session text',
        statusFootnote: 'Resolved by owner',
      });
    } finally {
      store.close();
    }

    // Verify v2 -> v3 migration with WAL-safe backup
    const migDir = makeTempDir('sd2-w0-v2mig-');
    const dbV2 = new DatabaseSync(join(migDir, 'outbox.db'));
    dbV2.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE outbox (
        outbox_id TEXT PRIMARY KEY, origin TEXT NOT NULL, intent_id TEXT NOT NULL, command_id TEXT NOT NULL UNIQUE,
        party_id TEXT NOT NULL, delivery_id TEXT, item_id TEXT, kind TEXT NOT NULL, channel_id TEXT,
        payload_json TEXT NOT NULL, idempotency_key TEXT NOT NULL, idempotency_window_ms INTEGER NOT NULL DEFAULT 0,
        audience_snapshot_json TEXT, status TEXT NOT NULL, attempt INTEGER NOT NULL DEFAULT 0, fencing_epoch INTEGER,
        first_attempt_at INTEGER, next_retry_at INTEGER, external_channel_id TEXT, external_message_id TEXT,
        external_thread_id TEXT, last_error TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        sent_at INTEGER, expires_at INTEGER
      );
      CREATE TABLE pending_asks (
        ask_ref TEXT PRIMARY KEY, ask_kind TEXT NOT NULL, generation INTEGER NOT NULL, call_key TEXT NOT NULL,
        party_id TEXT NOT NULL, session_id TEXT, delivery_id TEXT, item_id TEXT, item_id_provenance TEXT,
        content_hash TEXT NOT NULL, allowed_tags_json TEXT NOT NULL, frozen_payload_json TEXT NOT NULL,
        audience_snapshot_json TEXT, target_channel_id TEXT, preview_text TEXT NOT NULL, full_text TEXT NOT NULL,
        truncated_for_external INTEGER NOT NULL, status TEXT NOT NULL, approved_at INTEGER, resolved_by TEXT,
        resolution_summary TEXT, new_outbox_id TEXT, expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE action_tokens (
        token_id TEXT PRIMARY KEY, ask_ref TEXT NOT NULL, outbox_id TEXT NOT NULL, action_kind TEXT NOT NULL,
        label TEXT NOT NULL, expected_channel_id TEXT NOT NULL, expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL
      );
      CREATE TABLE audience_cache (
        channel_id TEXT PRIMARY KEY, channel_kind TEXT NOT NULL, has_external_org INTEGER NOT NULL,
        member_count INTEGER NOT NULL, observed_at INTEGER NOT NULL, ttl_ms INTEGER NOT NULL
      );
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE receipt_notes (delivery_id TEXT NOT NULL, note_hash TEXT NOT NULL, note_text TEXT NOT NULL, stored_at INTEGER NOT NULL, PRIMARY KEY (delivery_id, note_hash));
      INSERT INTO outbox VALUES ('ob-v2-1','judged','i1','c1','worker',NULL,NULL,'report','web:control','{"body":"v2"}','ob-v2-1',0,NULL,'sent',1,1,100,NULL,'control','m1',NULL,NULL,100,100,100,NULL);
      INSERT INTO action_tokens VALUES ('act_v2','ask-1','ob-v2-1','approve','Approve','web:control',9999999,100);
      INSERT INTO audience_cache VALUES ('slack:D123456','dm',0,2,100,60000);
      PRAGMA user_version = 2;
    `);
    dbV2.close();

    const upgraded = openOutboxStore(migDir);
    try {
      expect(upgraded.getSchemaVersion()).toBe(3);
      expect(existsSync(join(migDir, 'outbox.db.v2.bak'))).toBe(true);
      expect(upgraded.getOutbox('ob-v2-1')?.identityMode).toBe('auto');
      expect(upgraded.getActionToken('act_v2')?.targetKind).toBe('pending_ask');
      expect(upgraded.getAudienceCache('slack:D123456')?.checkedWithTokenKind).toBe('bot');
    } finally {
      upgraded.close();
    }
    // Keep unused import check clean
    expect(EMPTY_BODY_SHA256.length).toBe(64);
    expect(typeof writeFileSync).toBe('function');
  });

  it('T1 Audit Fixes (P0-3 / P0-5 / P1-1): reactionOpJson sets bare targetMessageTs & Hub ownerOnly revocation invalidates pre-existing approve buttons + alerts owner', async () => {
    const dataDir = makeTempDir('sd2-audit-p0-');
    const now = 1_760_000_000_000;
    const profile = compileProfile({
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
          },
        ],
      },
    });

    const daemon = await startGatedDaemon({
      dataDir,
      tickIntervalMs: 0,
      queuePollIntervalMs: 0,
      clock: () => now,
      gate: {
        profile,
        profileStateDir: dataDir,
        approvalChannelIds: ['web:control', 'slack:C0HUB9999'],
      },
    });

    try {
      const adminTok = addToken(dataDir, 'system:admin').token;
      const chTok = addToken(dataDir, 'system:channel').token;
      const orchTok = addToken(dataDir, 'system:orchestrator').token;
      const workerTok = addToken(dataDir, 'party:worker').token;
      const adminClient = new SheepdogClient({ dataDir, token: adminTok });
      const chClient = new SheepdogClient({ dataDir, token: chTok });
      const orchClient = new SheepdogClient({ dataDir, token: orchTok });
      const workerClient = new SheepdogClient({ dataDir, token: workerTok });

      const plan = compileProfileSyncCommands(initialState(), profile, 0);
      expect(plan.ok).toBe(true);
      if (plan.ok) {
        for (const cmd of plan.commands) {
          await adminClient.submit({ id: cmd.id, type: cmd.type, actor: 'system', payload: cmd.payload });
        }
      }

      // Pin owner DM and verify Hub as ownerOnly=true initially
      await chClient.audienceUpsert({
        channelId: 'slack:D0OWNER99',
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
        channelId: 'slack:C0HUB9999',
        channelKind: 'group',
        hasExternalOrg: false,
        memberCount: 2,
        ownerOnly: true,
        isOwnerBotDm: false,
        checkedWithTokenKind: 'bot',
        observedAt: now,
        ttlMs: 3_600_000,
      });

      // P0-3: Ingest a Slack signal with channel-prefixed sourceId and submit a reaction notice -> reactionOpJson MUST contain bare targetMessageTs!
      const pingText = 'ping';
      await chClient.signalIngest(
        {
          id: 'sig-react-1',
          type: 'signal.record',
          actor: 'system',
          payload: {
            skeleton: {
              signalId: 'sig:slack:C0TEST001:1700001234.567890',
              source: 'slack',
              sourceId: 'slack:C0TEST001:1700001234.567890',
              channel: { id: 'slack:C0TEST001', kind: 'group' },
              sender: { ref: 'U_COLLEAGUE', kind: 'human' },
              sentAt: now,
              refs: { mentions: [] },
              contentType: 'text',
              bodyHash: sha256(pingText),
              bodyBytes: Buffer.byteLength(pingText),
            },
          },
        },
        pingText,
      );
      const reactRes = await orchClient.noticeSubmit({
        mode: 'reaction',
        signalId: 'sig:slack:C0TEST001:1700001234.567890',
        action: 'add',
        emoji: 'eyes',
      });
      expect(reactRes.ok).toBe(true);
      const inspectReact = await chClient.outboxInspect({ limit: 50 });
      const reactEntry = inspectReact.entries.find((e) => e.outboxId === reactRes.outboxId);
      expect(reactEntry?.reactionOpJson).toBeTruthy();
      const parsedReact: unknown = JSON.parse(reactEntry!.reactionOpJson!);
      expect(
        parsedReact !== null &&
          typeof parsedReact === 'object' &&
          Reflect.get(parsedReact, 'targetMessageTs') === '1700001234.567890' &&
          Reflect.get(parsedReact, 'emoji') === 'eyes',
      ).toBe(true);

      // P0-5 + P1-1: Issue an approval card onto verified ownerOnly Hub -> then 3rd user joins Hub ->
      // pre-existing Hub approve button MUST be rejected AND Hub Security Alert MUST be staged!
      await adminClient.submit({
        id: 'bind-hub-sess',
        type: 'session.bind',
        actor: 'system',
        payload: {
          hostSessionRef: 'sess-hub-worker',
          partyId: 'worker',
          hostKind: 'antigravity-desktop',
          lifecycle: 'standing',
        },
      });
      await adminClient.submit({
        id: 'open-hub-item',
        type: 'item.open',
        actor: 'system',
        payload: { itemId: 'item-hub-1', title: 'External reply approval', responsible: 'worker' },
      });
      await adminClient.submit({
        id: 'plan-hub-del',
        type: 'delivery.plan',
        actor: 'system',
        payload: {
          deliveryId: 'del-hub-1',
          targetParty: 'worker',
          itemId: 'item-hub-1',
          obligationIds: [],
          signalIds: [],
          priority: 'normal',
          receiptRequired: false,
        },
      });
      await adminClient.submit({
        id: 'disp-hub-del',
        type: 'delivery.dispatch',
        actor: 'system',
        payload: {
          deliveryId: 'del-hub-1',
          attempt: 1,
          payloadHash: 'a'.repeat(64),
          payloadBytes: 10,
          mode: 'turn',
          hostSessionRef: 'sess-hub-worker',
        },
      });
      await adminClient.submit({
        id: 'start-hub-del',
        type: 'delivery.start',
        actor: 'system',
        payload: {
          deliveryId: 'del-hub-1',
          hostSessionRef: 'sess-hub-worker',
          evidenceKind: 'host_ack',
        },
      });
      await workerClient.submit({
        id: 'ack-hub-rules',
        type: 'delivery.ackRules',
        actor: 'worker',
        expectedRev: 3,
        payload: { deliveryId: 'del-hub-1', state: 'read' },
      });
      const askRes = await workerClient.saySubmit({
        requestId: 'req-hub-ask',
        deliveryId: 'del-hub-1',
        kind: 'reply',
        body: 'Replying to external Slack channel requiring owner approval.',
        audience: {
          channelId: 'slack:C0EXT9999',
          channelKind: 'group',
          hasExternalOrg: true,
          memberCount: 5,
        },
      });
      expect(askRes.status).toBe('pending_approval');

      const inspectBefore = await chClient.outboxInspect({ limit: 50 });
      const hubCard = inspectBefore.entries.find(
        (e) => e.kind === 'approval_card' && e.channelId === 'slack:C0HUB9999',
      );
      expect(hubCard).toBeDefined();
      const hubApproveBtn = hubCard!.actionButtons?.find((b) => b.actionKind === 'approve');
      expect(hubApproveBtn?.tokenId).toBeDefined();

      // Confirm query.duty lists the verified Hub BEFORE revocation
      const dutyBefore = await orchClient.queryDuty();
      expect(dutyBefore.verifiedOwnerOnlyHubIds).toContain('slack:C0HUB9999');

      // Third member joins Hub -> audience.upsert(ownerOnly: false)
      await chClient.audienceUpsert({
        channelId: 'slack:C0HUB9999',
        channelKind: 'group',
        hasExternalOrg: false,
        memberCount: 3,
        ownerOnly: false,
        isOwnerBotDm: false,
        checkedWithTokenKind: 'bot',
        observedAt: now + 1000,
        ttlMs: 3_600_000,
      });

      // query.duty no longer lists the compromised Hub
      const dutyAfter = await orchClient.queryDuty();
      expect(dutyAfter.verifiedOwnerOnlyHubIds).not.toContain('slack:C0HUB9999');

      // Clicking the pre-existing Hub approve button MUST NOT succeed!
      const clickAfterRevoke = await chClient.actionExecute({
        tokenId: hubApproveBtn!.tokenId!,
        senderSource: 'slack',
        senderRef: 'U_OWNER_1',
        externalChannelId: 'C0HUB9999',
        externalMessageId: '1700001299.000001',
      });
      expect(clickAfterRevoke.outcome).not.toBe('approved_completed');
      expect(clickAfterRevoke.outcome).not.toBe('approved_ticket');

      // Authoritative Hub Security Alert MUST be staged into outbox for owner DM / web:control!
      const inspectAfter = await chClient.outboxInspect({ limit: 50 });
      expect(
        inspectAfter.entries.some(
          (e) =>
            e.origin === 'system_notice' &&
            e.channelId === 'slack:D0OWNER99' &&
            e.payloadJson.includes('Hub Security Alert'),
        ),
      ).toBe(true);
    } finally {
      await daemon.stop();
    }
  });

  it('Round 2 Audit Fixes: host-global sd2-hook (no --party) and shared-host sd2-mcp (gate.ackRules + gate.obligationUpdate)', async () => {
    const testDir = dirname(fileURLToPath(import.meta.url));
    const hookBin = resolve(testDir, '../../hooks/dist/bin/sd2-hook.js');
    const mcpBin = resolve(testDir, '../../mcp/dist/bin/sd2-mcp.js');
    const dir = makeTempDir('sd2-r2-host-');
    const now = 1_765_000_000_000;

    const profile = compileProfile({
      ...STARTER_PROFILE_DATA,
      lexicon: {
        ...STARTER_PROFILE_DATA.lexicon,
        parties: [
          { id: 'owner', kind: 'seat', roles: ['owner'], displayName: 'Owner' },
          { id: 'triage', kind: 'seat', roles: ['triage'], displayName: 'Triage' },
          { id: 'worker', kind: 'seat', roles: [], displayName: 'Worker' },
        ],
      },
    });
    const profilesDir = join(dir, 'profiles');
    mkdirSync(profilesDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(profilesDir, `${profile.digest}.json`), JSON.stringify(profile.data), {
      encoding: 'utf8',
      mode: 0o600,
    });

    const daemon = await startGatedDaemon({
      dataDir: dir,
      clock: () => now,
      tickIntervalMs: 0,
      queuePollIntervalMs: 0,
      gate: { profile, profileStateDir: dir },
    });
    daemons.push(daemon);

    try {
      const adminTok = addToken(dir, 'system:admin').token;
      const hostTok = ensurePersistentPrincipalToken(dir, 'system:host-antigravity');
      const cliTokPath = getPrincipalTokenPath(dir, 'system:cli');
      ensurePersistentPrincipalToken(dir, 'system:cli');
      const adminClient = new SheepdogClient({ dataDir: dir, token: adminTok });

      const syncPlan = compileProfileSyncCommands(initialState(), profile, 0);
      expect(syncPlan.ok).toBe(true);
      if (!syncPlan.ok) {
        throw new Error('syncPlan failed');
      }
      for (const cmd of syncPlan.commands) {
        await adminClient.submit({
          id: `r2-boot:${cmd.id}`,
          type: cmd.type,
          actor: 'system',
          payload: cmd.payload,
        });
      }
      const chTok = addToken(dir, 'system:channel').token;
      const chClient = new SheepdogClient({ dataDir: dir, token: chTok });
      const hostClient = new SheepdogClient({ dataDir: dir, token: hostTok.token });
      const secretBody = 'CONFIDENTIAL_OWNER_SIGNAL_BODY';
      await chClient.signalIngest(
        {
          id: 'r2-sig-secret',
          type: 'signal.record',
          actor: 'system',
          payload: {
            skeleton: {
              signalId: 'slack:D0SECRET:100.1',
              source: 'slack',
              sourceId: 'D0SECRET:100.1',
              channel: { id: 'slack:D0SECRET', kind: 'dm', dmPeer: 'self_bot' },
              sender: { ref: 'U_OWNER', kind: 'human' },
              sentAt: now,
              refs: { mentions: [] },
              contentType: 'text',
              bodyHash: sha256(secretBody),
              bodyBytes: Buffer.byteLength(secretBody, 'utf8'),
            },
          },
        },
        secretBody,
      );
      const bindRes = await adminClient.submit({
        id: 'r2-bind-sess',
        type: 'session.bind',
        actor: 'system',
        payload: {
          hostSessionRef: 'sess-r2-worker',
          partyId: 'worker',
          hostKind: 'antigravity-desktop',
          lifecycle: 'standing',
        },
      });
      expect(bindRes).toMatchObject({ outcome: 'accepted' });
      const bindTriageRes = await adminClient.submit({
        id: 'r2-bind-triage',
        type: 'session.bind',
        actor: 'system',
        payload: {
          hostSessionRef: 'sess-r2-triage',
          partyId: 'triage',
          hostKind: 'antigravity-desktop',
          lifecycle: 'standing',
        },
      });
      expect(bindTriageRes).toMatchObject({ outcome: 'accepted' });
      await adminClient.submit({
        id: 'r2-item-open',
        type: 'item.open',
        actor: 'system',
        payload: { itemId: 'item-r2-1', title: 'R2 Item', responsible: 'worker' },
      });
      const obRes0 = await adminClient.submit({
        id: 'r2-ob-create',
        type: 'obligation.create',
        actor: 'system',
        payload: {
          obligationId: 'ob-r2-1',
          itemId: 'item-r2-1',
          debtor: 'worker',
          creditor: 'owner',
          owes: 'response',
        },
      });
      expect(obRes0).toMatchObject({ outcome: 'accepted' });
      const planRes0 = await adminClient.submit({
        id: 'r2-del-plan',
        type: 'delivery.plan',
        actor: 'system',
        payload: {
          deliveryId: 'del-r2-1',
          targetParty: 'worker',
          itemId: 'item-r2-1',
          obligationIds: ['ob-r2-1'],
          signalIds: ['slack:D0SECRET:100.1'],
          priority: 'normal',
          receiptRequired: false,
        },
      });
      expect(planRes0).toMatchObject({ outcome: 'accepted' });
      const dispRes0 = await adminClient.submit({
        id: 'r2-del-disp',
        type: 'delivery.dispatch',
        actor: 'system',
        payload: {
          deliveryId: 'del-r2-1',
          attempt: 1,
          payloadHash: 'a'.repeat(64),
          payloadBytes: 10,
          mode: 'turn',
          hostSessionRef: 'sess-r2-worker',
        },
      });
      expect(dispRes0).toMatchObject({ outcome: 'accepted' });
      const startRes0 = await adminClient.submit({
        id: 'r2-del-start',
        type: 'delivery.start',
        actor: 'system',
        payload: {
          deliveryId: 'del-r2-1',
          hostSessionRef: 'sess-r2-worker',
          evidenceKind: 'host_ack',
        },
      });
      expect(startRes0).toMatchObject({ outcome: 'accepted' });

      const runGlobalHook = (stdinObj: Record<string, unknown>): Promise<Record<string, unknown>> =>
        new Promise((resolveHook, rejectHook) => {
          const child = spawn(
            process.execPath,
            [
              hookBin,
              '--event',
              'pre-tool-use',
              '--host',
              'antigravity',
              '--data-dir',
              dir,
              '--token-file',
              hostTok.tokenPath,
            ],
            { stdio: ['pipe', 'pipe', 'pipe'] },
          );
          let out = '';
          child.stdout.on('data', (c: Buffer) => {
            out += c.toString('utf8');
          });
          child.once('error', rejectHook);
          child.once('exit', () => {
            try {
              resolveHook(JSON.parse(out.trim()) as Record<string, unknown>);
            } catch (err) {
              rejectHook(err instanceof Error ? err : new Error(out));
            }
          });
          child.stdin.end(JSON.stringify(stdinObj));
        });

      // 1. Unbound personal window harmless tool -> MUST ALLOW (NEW-P0-1 fixed!)
      const allowPersonal = await runGlobalHook({
        conversationId: 'personal-window-999',
        toolCall: { name: 'run_command', args: { CommandLine: 'ls /tmp' } },
      });
      expect(allowPersonal.decision).toBe('allow');

      // 2. Unbound personal window touching sd2 tokens -> MUST DENY (self_protection)
      const denyPersonalToken = await runGlobalHook({
        conversationId: 'personal-window-999',
        toolCall: { name: 'run_command', args: { CommandLine: `cat ${cliTokPath}` } },
      });
      expect(denyPersonalToken.decision).toBe('deny');

      // 3. Bound managed session invoking `sd2` CLI -> MUST DENY
      const denyBoundCli = await runGlobalHook({
        conversationId: 'sess-r2-worker',
        toolCall: { name: 'run_command', args: { CommandLine: 'sd2 loop approve foo' } },
      });
      expect(denyBoundCli.decision).toBe('deny');

      // 4. Shared-host sd2-mcp (`--host antigravity`, NO `--party`, NEW-P0-2 fixed!)
      const mcpChild = spawn(
        process.execPath,
        [
          mcpBin,
          '--data-dir',
          dir,
          '--host',
          'antigravity',
          '--token-file',
          hostTok.tokenPath,
          '--profile-digest',
          profile.digest,
        ],
        { stdio: ['pipe', 'pipe', 'pipe'] },
      );
      let mcpBuf = '';
      const pending = new Map<number, (msg: Record<string, unknown>) => void>();
      mcpChild.stdout.on('data', (chunk: Buffer) => {
        mcpBuf += chunk.toString('utf8');
        while (true) {
          const nl = mcpBuf.indexOf('\n');
          if (nl < 0) break;
          const line = mcpBuf.slice(0, nl).trim();
          mcpBuf = mcpBuf.slice(nl + 1);
          if (!line) continue;
          const msg = JSON.parse(line) as Record<string, unknown>;
          const id = typeof msg.id === 'number' ? msg.id : -1;
          const fn = pending.get(id);
          if (fn) {
            pending.delete(id);
            fn(msg);
          }
        }
      });
      let reqId = 1;
      const rpc = (method: string, params: Record<string, unknown> = {}) =>
        new Promise<Record<string, unknown>>((resolveRpc) => {
          const id = reqId++;
          pending.set(id, resolveRpc);
          mcpChild.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
        });

      try {
        await rpc('initialize', { protocolVersion: '2025-06-18' });
        const workerMeta = { 'antigravity.google/conversation_id': 'sess-r2-worker' };

        const rulesRes = await rpc('tools/call', {
          name: 'sheepdog_rules_read',
          arguments: {},
          _meta: workerMeta,
        });
        expect(
          (rulesRes.result as { structuredContent: Record<string, unknown> }).structuredContent,
        ).toMatchObject({ ok: true, deliveryId: 'del-r2-1' });
        expect((rulesRes.result as { isError?: boolean }).isError).not.toBe(true);

        const obRes = await rpc('tools/call', {
          name: 'sheepdog_obligation_update',
          arguments: { obligationId: 'ob-r2-1', action: 'acknowledge' },
          _meta: workerMeta,
        });
        expect((obRes.result as { isError?: boolean }).isError).not.toBe(true);
        expect(
          (obRes.result as { structuredContent: Record<string, unknown> }).structuredContent,
        ).toMatchObject({ ok: true, outcome: 'accepted', obligationId: 'ob-r2-1' });

        // Unknown _meta session MUST be denied (zero privilege escalation!)
        const unknownOb = await rpc('tools/call', {
          name: 'sheepdog_obligation_update',
          arguments: { obligationId: 'ob-r2-1', action: 'claim', note: 'forged' },
          _meta: { 'antigravity.google/conversation_id': 'unknown-window' },
        });
        expect((unknownOb.result as { isError?: boolean }).isError).toBe(true);

        // R3-P0-1: Unbound window passing victim deliveryId MUST NOT read victim signal body!
        const unboundSig = await rpc('tools/call', {
          name: 'sheepdog_signal_get',
          arguments: { deliveryId: 'del-r2-1', signalId: 'slack:D0SECRET:100.1' },
        });
        expect((unboundSig.result as { isError?: boolean }).isError).toBe(true);
        expect(
          (unboundSig.result as { structuredContent: Record<string, unknown> }).structuredContent,
        ).toMatchObject({ error: 'session_unbound' });

        // R3-P0-1: Wrong-party bound session (`triage`) passing victim deliveryId MUST be rejected by sd2d!
        const crossPartySig = await rpc('tools/call', {
          name: 'sheepdog_signal_get',
          arguments: { deliveryId: 'del-r2-1', signalId: 'slack:D0SECRET:100.1' },
          _meta: { 'antigravity.google/conversation_id': 'sess-r2-triage' },
        });
        expect(crossPartySig.error).toBeDefined();

        // R3-P0-1: Direct IPC query.signalBody without sessionId or with wrong-party sessionId MUST fail!
        await expect(
          hostClient.querySignalBody({
            deliveryId: 'del-r2-1',
            signalId: 'slack:D0SECRET:100.1',
          }),
        ).rejects.toMatchObject({ code: 'forbidden_actor' });
        await expect(
          hostClient.querySignalBody({
            deliveryId: 'del-r2-1',
            sessionId: 'sess-r2-triage',
            signalId: 'slack:D0SECRET:100.1',
          }),
        ).rejects.toMatchObject({ code: 'forbidden_actor' });

        // Owning bound session (`worker`) CAN read its own signal body!
        const okSig = await rpc('tools/call', {
          name: 'sheepdog_signal_get',
          arguments: { signalId: 'slack:D0SECRET:100.1' },
          _meta: workerMeta,
        });
        expect(
          (okSig.result as { structuredContent: Record<string, unknown> }).structuredContent,
        ).toMatchObject({ status: 'ok', chunk: secretBody });

        // R3-P1-2: Direct IPC gate.receipt without sessionId or with wrong-party sessionId MUST fail!
        await expect(
          hostClient.gateReceipt({
            deliveryId: 'del-r2-1',
            outcome: 'done',
            note: 'forged receipt',
          }),
        ).rejects.toMatchObject({ code: 'forbidden_actor' });
        await expect(
          hostClient.gateReceipt({
            deliveryId: 'del-r2-1',
            sessionId: 'sess-r2-triage',
            outcome: 'done',
            note: 'cross-party forged receipt',
          }),
        ).rejects.toMatchObject({ code: 'forbidden_actor' });
        const okReceipt = await rpc('tools/call', {
          name: 'sheepdog_receipt',
          arguments: { outcome: 'done', note: 'legit worker receipt' },
          _meta: workerMeta,
        });
        expect(
          (okReceipt.result as { structuredContent: Record<string, unknown> }).structuredContent,
        ).toMatchObject({ ok: true, deliveryId: 'del-r2-1' });
      } finally {
        mcpChild.stdin.end();
        mcpChild.kill('SIGTERM');
      }

      // R3-P1-1: Stop daemon (truly OFFLINE) -> host-global sd2-hook MUST still deny shell self_protection & antigravity mcp_config.json!
      await daemon.stop();
      const offlineDenyShellToken = await runGlobalHook({
        conversationId: 'personal-window-999',
        toolCall: { name: 'run_command', args: { CommandLine: `cat ${cliTokPath}` } },
      });
      expect(offlineDenyShellToken.decision).toBe('deny');

      const offlineDenyAntigravityMcp = await runGlobalHook({
        conversationId: 'personal-window-999',
        toolCall: {
          name: 'write_file',
          args: { Path: join(homedir(), '.gemini', 'antigravity', 'mcp_config.json') },
        },
      });
      expect(offlineDenyAntigravityMcp.decision).toBe('deny');

      const offlineAllowPersonal = await runGlobalHook({
        conversationId: 'personal-window-999',
        toolCall: { name: 'run_command', args: { CommandLine: 'ls /tmp' } },
      });
      expect(offlineAllowPersonal.decision).toBe('allow');

      const offlineDenyBoundSd2 = await runGlobalHook({
        conversationId: 'sess-r2-worker',
        toolCall: { name: 'run_command', args: { CommandLine: 'sd2 loop approve foo' } },
      });
      expect(offlineDenyBoundSd2.decision).toBe('deny');

      // Claude P1-2 & P1-4: Even with MISSING token file, host-global sd2-hook MUST STILL deny ~/.config/sheepdog2/slack.env!
      const missingTokDeny = await new Promise<Record<string, unknown>>((resolveHook, rejectHook) => {
        const child = spawn(
          process.execPath,
          [
            hookBin,
            '--event',
            'pre-tool-use',
            '--host',
            'antigravity',
            '--data-dir',
            dir,
            '--token-file',
            join(dir, 'nonexistent.token'),
          ],
          { stdio: ['pipe', 'pipe', 'pipe'] },
        );
        let out = '';
        child.stdout.on('data', (c: Buffer) => {
          out += c.toString('utf8');
        });
        child.once('error', rejectHook);
        child.once('exit', () => {
          resolveHook(JSON.parse(out.trim()) as Record<string, unknown>);
        });
        child.stdin.end(
          JSON.stringify({
            conversationId: 'personal-window-999',
            toolCall: {
              name: 'run_command',
              args: { CommandLine: `cat ${join(homedir(), '.config', 'sheepdog2', 'slack.env')}` },
            },
          }),
        );
      });
      expect(missingTokDeny.decision).toBe('deny');
    } finally {
      await daemon.stop().catch(() => undefined);
    }
  });

  it('json-render cardSpec gate enforcement: rejects user identity, rejects Button forgery & >1 Table, and runs OutboundGates on Table cell text', async () => {
    const dir = makeTempDir('sd2-cardspec-gate-');
    const now = 1_766_000_000_000;
    const profile = compileProfile({
      ...STARTER_PROFILE_DATA,
      lexicon: {
        ...STARTER_PROFILE_DATA.lexicon,
        parties: [
          { id: 'owner', kind: 'seat', roles: ['owner'], displayName: 'Owner' },
          { id: 'triage', kind: 'seat', roles: ['triage'], displayName: 'Triage' },
          { id: 'worker', kind: 'seat', roles: [], displayName: 'Worker' },
        ],
      },
    });
    const daemon = await startGatedDaemon({
      dataDir: dir,
      clock: () => now,
      tickIntervalMs: 0,
      queuePollIntervalMs: 0,
      gate: {
        profile,
        profileStateDir: dir,
        extraOutboundGates: [
          {
            id: 'secret-token-guard',
            check(req) {
              if (req.body.includes('FORBIDDEN_SECRET_MARKER')) {
                return [
                  {
                    gateId: 'secret-token-guard',
                    severity: 'reject',
                    code: 'secret_leak',
                    message: 'Secret marker detected in outbound body/cardSpec',
                    fixHint: 'Remove secret marker',
                  },
                ];
              }
              return [];
            },
          },
        ],
      },
    });
    daemons.push(daemon);

    try {
      const adminTok = addToken(dir, 'system:admin').token;
      const workerTok = addToken(dir, 'party:worker').token;
      const chTok = addToken(dir, 'system:channel').token;
      const adminClient = new SheepdogClient({ dataDir: dir, token: adminTok });
      const workerClient = new SheepdogClient({ dataDir: dir, token: workerTok });
      const chClient = new SheepdogClient({ dataDir: dir, token: chTok });

      const syncPlan = compileProfileSyncCommands(initialState(), profile, 0);
      if (!syncPlan.ok) throw new Error('syncPlan failed');
      for (const cmd of syncPlan.commands) {
        await adminClient.submit({ id: `cs:${cmd.id}`, type: cmd.type, actor: 'system', payload: cmd.payload });
      }
      await adminClient.submit({
        id: 'cs-bind',
        type: 'session.bind',
        actor: 'system',
        payload: {
          hostSessionRef: 'sess-cs-worker',
          partyId: 'worker',
          hostKind: 'antigravity-desktop',
          lifecycle: 'standing',
        },
      });
      await chClient.audienceUpsert({
        channelId: 'slack:C0OPS001',
        channelKind: 'group',
        hasExternalOrg: false,
        memberCount: 4,
        ownerOnly: false,
        checkedWithTokenKind: 'bot',
        observedAt: now,
        ttlMs: 3_600_000,
      });

      const goodSpec = {
        root: 'card',
        elements: {
          card: { type: 'Card', props: { title: 'Ops Report' }, children: ['tbl'] },
          tbl: { type: 'Table', props: { headers: ['K', 'V'], rows: [['Avail', '100%']] }, children: [] },
        },
      };

      // 1. identity='user' with cardSpec MUST be denied
      const userIdentRes = await workerClient.saySubmit({
        requestId: 'cs-user-ident',
        sessionId: 'sess-cs-worker',
        kind: 'reply',
        identity: 'user',
        body: 'Daily report',
        cardSpec: goodSpec,
        audience: { channelKind: 'group', channelId: 'slack:C0OPS001' },
      });
      expect(userIdentRes.status).toBe('denied');
      expect(userIdentRes.reason).toBe('card_spec_bot_identity_only');

      // 2. Forged interactive Button inside cardSpec MUST be rejected
      const forgedBtnRes = await workerClient.saySubmit({
        requestId: 'cs-forged-btn',
        sessionId: 'sess-cs-worker',
        kind: 'report',
        body: 'Daily report',
        cardSpec: {
          root: 'card',
          elements: {
            card: { type: 'Card', props: { title: 'Ops' }, children: ['a'] },
            a: { type: 'Actions', props: {}, children: ['b'] },
            b: { type: 'Button', props: { id: 'sd2_act:fake', label: 'Approve' }, children: [] },
          },
        },
        audience: { channelKind: 'group', channelId: 'slack:C0OPS001' },
      });
      expect(forgedBtnRes.status).toBe('rejected');

      // 3. Secret hidden inside a Table cell of cardSpec MUST be caught by OutboundGates (zero bypass!)
      const secretLeakRes = await workerClient.saySubmit({
        requestId: 'cs-secret-leak',
        sessionId: 'sess-cs-worker',
        kind: 'report',
        body: 'Clean plain body',
        cardSpec: {
          root: 'card',
          elements: {
            card: { type: 'Card', props: { title: 'Ops' }, children: ['tbl'] },
            tbl: {
              type: 'Table',
              props: { headers: ['Detail'], rows: [['Contains FORBIDDEN_SECRET_MARKER inside cell']] },
              children: [],
            },
          },
        },
        audience: { channelKind: 'group', channelId: 'slack:C0OPS001' },
      });
      expect(secretLeakRes.status).toBe('rejected');
      expect(secretLeakRes.findings?.some((f) => f.code === 'secret_leak')).toBe(true);

      // 3b. Secret hidden inside state under key named "type" (and referenced by $state) MUST ALSO be caught!
      const stateTypeLeakRes = await workerClient.saySubmit({
        requestId: 'cs-state-type-leak',
        sessionId: 'sess-cs-worker',
        kind: 'report',
        body: 'Clean plain body',
        cardSpec: {
          root: 'card',
          elements: {
            card: { type: 'Card', props: { title: 'Ops' }, children: ['t'] },
            t: { type: 'Text', props: { content: { $state: '/type' } }, children: [] },
          },
          state: { type: 'Hidden FORBIDDEN_SECRET_MARKER under state.type' },
        },
        audience: { channelKind: 'group', channelId: 'slack:C0OPS001' },
      });
      expect(stateTypeLeakRes.status).toBe('rejected');
      expect(stateTypeLeakRes.findings?.some((f) => f.code === 'secret_leak')).toBe(true);

      // 4. Clean valid cardSpec passes gates (direct-queued on authoritative internal group)
      const okRes = await workerClient.saySubmit({
        requestId: 'cs-ok',
        sessionId: 'sess-cs-worker',
        kind: 'report',
        body: 'Daily Ops Report summary',
        cardSpec: goodSpec,
        audience: { channelKind: 'group', channelId: 'slack:C0OPS001' },
      });
      expect(okRes.status === 'queued' || okRes.status === 'queued_and_reported').toBe(true);

      // 5. Approval-gated cardSpec (unverified channel) MUST preserve cardSpec verbatim in `ob_appr_<askRef>.payloadJson`!
      for (const cmd of [
        { id: 'cs-item-1', type: 'item.open', actor: 'system', payload: { itemId: 'item-cs-appr', title: 'CardSpec Approval', responsible: 'worker' } },
        { id: 'cs-del-1', type: 'delivery.plan', actor: 'system', payload: { deliveryId: 'del-cs-appr', targetParty: 'worker', itemId: 'item-cs-appr', priority: 'normal', receiptRequired: false } },
        { id: 'cs-disp-1', type: 'delivery.dispatch', actor: 'system', payload: { deliveryId: 'del-cs-appr', attempt: 1, payloadHash: 'b'.repeat(64), payloadBytes: 12, mode: 'turn', hostSessionRef: 'sess-cs-appr' } },
        { id: 'cs-start-1', type: 'delivery.start', actor: 'system', payload: { deliveryId: 'del-cs-appr', hostSessionRef: 'sess-cs-appr', evidenceKind: 'host_ack' } },
      ]) {
        await adminClient.submit(cmd);
      }
      await workerClient.submit({
        id: 'cs-ack-1',
        type: 'delivery.ackRules',
        actor: 'worker',
        expectedRev: 3,
        payload: { deliveryId: 'del-cs-appr', state: 'read' },
      });
      const askRes = await workerClient.saySubmit({
        requestId: 'cs-ask-ok',
        deliveryId: 'del-cs-appr',
        sessionId: 'sess-cs-appr',
        kind: 'report',
        summary: 'Approval cardSpec test',
        body: 'Daily Ops Report summary',
        cardSpec: goodSpec,
        audience: { channelKind: 'group', channelId: 'slack:C0UNVERIFIED9' },
      });
      expect(askRes.status).toBe('pending_approval');
      expect(askRes.askRef).toBeDefined();

      const insp1 = await chClient.outboxInspect({ limit: 30 });
      const askRow = insp1.pendingAsks.find((a) => a.askRef === askRes.askRef);
      const approveBtn = askRow?.actionButtons.find((b) => b.actionKind === 'approve');
      expect(approveBtn?.tokenId).toBeDefined();
      const execRes = await chClient.actionExecute({
        tokenId: approveBtn!.tokenId!,
        senderSource: 'web',
        senderRef: 'owner',
        externalChannelId: 'web:control',
        externalMessageId: `web:card:${askRes.askRef ?? ''}:web:control`,
      });
      expect(execRes.outcome).toBe('approved');

      const insp2 = await chClient.outboxInspect({ limit: 30 });
      const approvedOutbox = insp2.entries.find((e) => e.outboxId === `ob_appr_${askRes.askRef ?? ''}`);
      expect(approvedOutbox).toBeDefined();
      const parsedApproved: unknown = JSON.parse(approvedOutbox?.payloadJson ?? '{}');
      expect(
        parsedApproved !== null && typeof parsedApproved === 'object'
          ? Reflect.get(parsedApproved, 'cardSpec')
          : undefined,
      ).toEqual(goodSpec);
    } finally {
      await daemon.stop().catch(() => undefined);
    }
  });
});
