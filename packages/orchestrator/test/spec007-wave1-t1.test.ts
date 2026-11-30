import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SheepdogClient } from '@sheepdog/client';
import { addToken } from '@sheepdog/daemon';
import type { DispatchRequest, HostKind, HostPlugin, Run } from '@sheepdog/delivery';
import { startGatedDaemon } from '@sheepdog/gate';
import { StateSchema, getItem, getSignal, listDeliveries, listItems } from '@sheepdog/kernel';
import { STARTER_PROFILE_DATA, compileProfile, compileProfileSyncCommands } from '@sheepdog/profile';
import { initialState } from '@sheepdog/kernel';
import { afterEach, describe, expect, it } from 'vitest';
import {
  SheepdogOrchestrator,
  isInQuietHours,
  nextQuietHoursReleaseAt,
} from '../src/index.js';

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

function createFakeHost(dispatchedOut: DispatchRequest[]): HostPlugin {
  return {
    kind: 'antigravity-desktop',
    dialect: 'antigravity',
    capabilities: {
      steer: false,
      interrupt: 'none',
      ownsProcess: false,
      perSessionMcp: false,
      nativeApproval: false,
      sessionRefBeforeSend: false,
      hookFailureMode: 'closed',
      transcriptVerify: true,
    },
    probe() {
      return Promise.resolve({ ok: true, detail: 'fake ok', checkedAt: Date.now() });
    },
    dispatch(req: DispatchRequest): Promise<Run> {
      dispatchedOut.push(req);
      const sessionRef = req.hostSessionRef ?? `fake-sess-${req.partyId}`;
      return Promise.resolve({
        accepted: Promise.resolve({ hostSessionRef: sessionRef }),
        finished: new Promise(() => undefined),
        cancel() {
          return Promise.resolve();
        },
      });
    },
    verify() {
      return Promise.resolve('present' as const);
    },
  };
}

function makeTestProfile() {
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
          senderRefs: [{ source: 'slack', ref: 'U_OWNER' }],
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
          id: 'colleague-1',
          kind: 'external',
          roles: [],
          displayName: 'Colleague 1',
          senderRefs: [{ source: 'slack', ref: 'U_COL_1' }],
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

async function bootstrapProfile(client: SheepdogClient, profile: ReturnType<typeof makeTestProfile>): Promise<void> {
  const plan = compileProfileSyncCommands(initialState(), profile, 0);
  if (!plan.ok) throw new Error('Profile sync plan failed');
  for (const cmd of plan.commands) {
    const res = await client.submit({
      id: cmd.id,
      type: cmd.type,
      actor: cmd.actor,
      payload: cmd.payload,
    });
    if (!('outcome' in res) || res.outcome !== 'accepted') {
      throw new Error(`Bootstrap failed on ${cmd.id}: ${JSON.stringify(res)}`);
    }
  }
}

describe('Spec 007 Wave 1 Orchestrator Crash Recovery & T1 Falsification (W1a/W1b/W1c)', () => {
  it('T1 #1 & #2: crash after triage before delivery plan + crash before command apply -> restart recovers zero-loss zero-dup with deterministic IDs', async () => {
    const dataDir = makeTempDir('sd2-w1-crash-');
    const lambDir = makeTempDir('sd2-w1-lambs-');
    const profile = makeTestProfile();
    const now = Date.parse('2026-11-28T10:30:00+08:00');

    const daemon = await startGatedDaemon({
      dataDir,
      clock: () => now,
      tickIntervalMs: 0,
      queuePollIntervalMs: 0,
      gate: {
        profile,
        profileStateDir: dataDir,
        approvalChannelIds: ['web:control', 'slack:DOWNERBOT1'],
      },
    });

    try {
      const adminTok = addToken(dataDir, 'system:admin').token;
      const chTok = addToken(dataDir, 'system:channel').token;
      const orchTok = addToken(dataDir, 'system:orchestrator').token;
      const adminClient = new SheepdogClient({ dataDir, token: adminTok });
      const chClient = new SheepdogClient({ dataDir, token: chTok });
      const orchClient = new SheepdogClient({ dataDir, token: orchTok });

      await bootstrapProfile(adminClient, profile);
      await chClient.audienceUpsert({
        channelId: 'slack:DOWNERBOT1',
        channelKind: 'dm',
        hasExternalOrg: false,
        memberCount: 2,
        ownerOnly: true,
        isOwnerBotDm: true,
        checkedWithTokenKind: 'bot',
        observedAt: now,
        ttlMs: 300_000,
      });

      const body = 'Please investigate staging latency';
      await chClient.signalIngest(
        {
          id: 'sig-c1',
          type: 'signal.record',
          actor: 'system',
          payload: {
            skeleton: {
              signalId: 'slack:DCOLDM001:100.1',
              source: 'slack',
              sourceId: 'DCOLDM001:100.1',
              channel: { id: 'slack:DCOLDM001', kind: 'dm', dmPeer: 'other' },
              sender: { ref: 'U_COL_1', kind: 'human' },
              sentAt: now,
              refs: { mentions: [] },
              contentType: 'text',
              bodyHash: sha256(body),
              bodyBytes: Buffer.byteLength(body),
            },
          },
        },
        body,
      );

      // Run #1: Inject crash right after triage commits & BEFORE delivery planning and cursor advance!
      const dispatched1: DispatchRequest[] = [];
      const hosts1 = new Map<HostKind, HostPlugin>([
        ['antigravity-desktop', createFakeHost(dispatched1)],
      ]);
      const orch1 = new SheepdogOrchestrator({
        dataDir,
        lambDir,
        client: orchClient,
        profile,
        hosts: hosts1,
        ownerBotDmChannelId: 'slack:DOWNERBOT1',
        clock: () => now,
        onCrashTestHook: (stage) => {
          if (stage === 'after_triage_before_plan') {
            throw new Error('SIMULATED_CRASH_AFTER_TRIAGE');
          }
        },
      });
      await orch1.initialize();
      await expect(orch1.stepOnce()).rejects.toThrow('SIMULATED_CRASH_AFTER_TRIAGE');
      expect(dispatched1).toHaveLength(0);
      await orch1.stop();

      // Run #2 (restarted orchestrator): MUST recover ledger-folded pending delivery with ZERO loss and ZERO duplicate!
      const dispatched2: DispatchRequest[] = [];
      const hosts2 = new Map<HostKind, HostPlugin>([
        ['antigravity-desktop', createFakeHost(dispatched2)],
      ]);
      const orch2 = new SheepdogOrchestrator({
        dataDir,
        lambDir,
        client: orchClient,
        profile,
        hosts: hosts2,
        ownerBotDmChannelId: 'slack:DOWNERBOT1',
        clock: () => now,
      });
      await orch2.initialize();
      const stepRes = await orch2.stepOnce();
      expect(stepRes.deliveriesDispatched).toBe(1);
      expect(dispatched2).toHaveLength(1);

      // Stepping again MUST NOT duplicate the delivery!
      const stepRes2 = await orch2.stepOnce();
      expect(stepRes2.deliveriesDispatched).toBe(0);
      const st = StateSchema.parse((await adminClient.queryState()).state);
      const workerDeliveries = listDeliveries(st).filter((d) => d.targetParty === 'worker-a');
      expect(workerDeliveries).toHaveLength(1);

      await orch2.stop();
    } finally {
      await daemon.stop();
    }
  });

  it('T1 #3: fake clock across 00:00–09:00 Asia/Shanghai Quiet Hours defers owner escalation and releases at 09:00', async () => {
    const dataDir = makeTempDir('sd2-w1-quiet-');
    const profile = makeTestProfile();
    // 02:30 CST (inside 00:00-09:00 quiet hours)
    let now = Date.parse('2026-11-29T02:30:00+08:00');
    expect(isInQuietHours(now)).toBe(true);
    const releaseAt = nextQuietHoursReleaseAt(now);
    expect(releaseAt).toBe(Date.parse('2026-11-29T09:00:00+08:00'));

    const daemon = await startGatedDaemon({
      dataDir,
      clock: () => now,
      tickIntervalMs: 0,
      queuePollIntervalMs: 0,
      gate: {
        profile,
        profileStateDir: dataDir,
        approvalChannelIds: ['web:control', 'slack:DOWNERBOT1'],
      },
    });

    try {
      const adminTok = addToken(dataDir, 'system:admin').token;
      const chTok = addToken(dataDir, 'system:channel').token;
      const orchTok = addToken(dataDir, 'system:orchestrator').token;
      const adminClient = new SheepdogClient({ dataDir, token: adminTok });
      const chClient = new SheepdogClient({ dataDir, token: chTok });
      const orchClient = new SheepdogClient({ dataDir, token: orchTok });

      await bootstrapProfile(adminClient, profile);
      await chClient.audienceUpsert({
        channelId: 'slack:DOWNERBOT1',
        channelKind: 'dm',
        hasExternalOrg: false,
        memberCount: 2,
        ownerOnly: true,
        isOwnerBotDm: true,
        checkedWithTokenKind: 'bot',
        observedAt: now,
        ttlMs: 86_400_000,
      });

      // Open an item & owner decision obligation opened 45 minutes ago (at 01:45 CST -> crosses 30m escalation during quiet hours!)
      await adminClient.submit({
        id: 'open-q1',
        type: 'item.open',
        actor: 'system',
        payload: { itemId: 'item-quiet', title: 'Prod deploy ask', responsible: 'worker-a' },
      });
      await adminClient.submit({
        id: 'ob-q1',
        type: 'obligation.create',
        actor: 'system',
        payload: {
          obligationId: 'ob-quiet',
          itemId: 'item-quiet',
          debtor: 'owner',
          creditor: 'worker-a',
          owes: 'decision',
          ladder: [{ afterMs: 1_000, action: 'escalate', to: 'owner' }],
        },
      });

      const orch = new SheepdogOrchestrator({
        dataDir,
        client: orchClient,
        profile,
        hosts: new Map(),
        ownerBotDmChannelId: 'slack:DOWNERBOT1',
        clock: () => now,
      });
      await orch.initialize();

      // Advance 10 seconds inside quiet hours (02:30:10 CST): MUST defer, ZERO outbox notice emitted!
      now += 10_000;
      const tickQuiet = await orch.runWatchdogTick(now);
      expect(tickQuiet.deferredQuietNotices).toBe(1);
      expect(tickQuiet.escalationsSent).toBe(0);
      expect(orch.store.countDeferredQuietNotices()).toBe(1);
      const outboxDuringQuiet = await chClient.outboxInspect({ limit: 50 });
      expect(outboxDuringQuiet.entries.filter((e) => e.itemId === 'item-quiet')).toHaveLength(0);

      // Jump clock to 09:00:01 CST: MUST flush deferred notice to owner DM!
      now = Date.parse('2026-11-29T09:00:01+08:00');
      const tickRelease = await orch.runWatchdogTick(now);
      expect(tickRelease.releasedQuietNotices).toBe(1);
      expect(orch.store.countDeferredQuietNotices()).toBe(0);
      const outboxAfterRelease = await chClient.outboxInspect({ limit: 50 });
      expect(outboxAfterRelease.entries.some((e) => e.itemId === 'item-quiet')).toBe(true);

      await orch.stop();
    } finally {
      await daemon.stop();
    }
  });

  it('T1 #4: public group & colleague DM commands never trigger; colleague "停" in start-card thread never triggers; owner "停" in start-card thread triggers stop', async () => {
    const dataDir = makeTempDir('sd2-w1-cmd-');
    const profile = makeTestProfile();
    const now = Date.parse('2026-11-28T11:00:00+08:00');

    const daemon = await startGatedDaemon({
      dataDir,
      clock: () => now,
      tickIntervalMs: 0,
      queuePollIntervalMs: 0,
      gate: {
        profile,
        profileStateDir: dataDir,
        approvalChannelIds: ['web:control', 'slack:DOWNERBOT1'],
      },
    });

    try {
      const adminTok = addToken(dataDir, 'system:admin').token;
      const chTok = addToken(dataDir, 'system:channel').token;
      const orchTok = addToken(dataDir, 'system:orchestrator').token;
      const adminClient = new SheepdogClient({ dataDir, token: adminTok });
      const chClient = new SheepdogClient({ dataDir, token: chTok });
      const orchClient = new SheepdogClient({ dataDir, token: orchTok });

      await bootstrapProfile(adminClient, profile);
      await chClient.audienceUpsert({
        channelId: 'slack:DOWNERBOT1',
        channelKind: 'dm',
        hasExternalOrg: false,
        memberCount: 2,
        ownerOnly: true,
        isOwnerBotDm: true,
        checkedWithTokenKind: 'bot',
        observedAt: now,
        ttlMs: 86_400_000,
      });

      await adminClient.submit({
        id: 'open-live',
        type: 'item.open',
        actor: 'system',
        payload: { itemId: 'item-live', title: 'Active task', responsible: 'worker-a' },
      });

      const orch = new SheepdogOrchestrator({
        dataDir,
        client: orchClient,
        profile,
        hosts: new Map(),
        ownerBotDmChannelId: 'slack:DOWNERBOT1',
        clock: () => now,
      });
      orch.registerStartCardMessageId('1750000001.000100');
      await orch.initialize();

      // 1. Owner says "办完了 item-live" in a PUBLIC group -> MUST NOT close item!
      const pubDone = '办完了 item-live';
      await chClient.signalIngest(
        {
          id: 'sig-pub-done',
          type: 'signal.record',
          actor: 'system',
          payload: {
            skeleton: {
              signalId: 'slack:CPUBLIC01:200.1',
              source: 'slack',
              sourceId: 'CPUBLIC01:200.1',
              channel: { id: 'slack:CPUBLIC01', kind: 'group' },
              sender: { ref: 'U_OWNER', kind: 'human' },
              sentAt: now + 1,
              refs: { mentions: [] },
              contentType: 'text',
              bodyHash: sha256(pubDone),
              bodyBytes: Buffer.byteLength(pubDone),
            },
          },
        },
        pubDone,
      );
      await orch.stepOnce();
      let st = StateSchema.parse((await adminClient.queryState()).state);
      expect(getItem(st, 'item-live')?.status).toBe('open');

      // 2. Colleague says "停 item-live" inside the start-card thread -> MUST NOT stop item!
      const colStop = '停 item-live';
      await chClient.signalIngest(
        {
          id: 'sig-col-stop',
          type: 'signal.record',
          actor: 'system',
          payload: {
            skeleton: {
              signalId: 'slack:CPUBLIC01:200.2',
              source: 'slack',
              sourceId: 'CPUBLIC01:200.2',
              channel: { id: 'slack:CPUBLIC01', kind: 'group' },
              sender: { ref: 'U_COL_1', kind: 'human' },
              sentAt: now + 2,
              refs: { thread: '1750000001.000100', mentions: [] },
              contentType: 'text',
              bodyHash: sha256(colStop),
              bodyBytes: Buffer.byteLength(colStop),
            },
          },
        },
        colStop,
      );
      await orch.stepOnce();
      st = StateSchema.parse((await adminClient.queryState()).state);
      expect(getItem(st, 'item-live')?.stop).toBeUndefined();

      // 3. Owner says "停 item-live" inside the start-card thread (U-104 sole exception!) -> MUST stop item!
      await chClient.signalIngest(
        {
          id: 'sig-owner-sc-stop',
          type: 'signal.record',
          actor: 'system',
          payload: {
            skeleton: {
              signalId: 'slack:CPUBLIC01:200.3',
              source: 'slack',
              sourceId: 'CPUBLIC01:200.3',
              channel: { id: 'slack:CPUBLIC01', kind: 'group' },
              sender: { ref: 'U_OWNER', kind: 'human' },
              sentAt: now + 3,
              refs: { thread: '1750000001.000100', mentions: [] },
              contentType: 'text',
              bodyHash: sha256(colStop),
              bodyBytes: Buffer.byteLength(colStop),
            },
          },
        },
        colStop,
      );
      await orch.stepOnce();
      st = StateSchema.parse((await adminClient.queryState()).state);
      expect(getItem(st, 'item-live')?.stop).toBeDefined();

      await orch.stop();
    } finally {
      await daemon.stop();
    }
  });

  it('T1 #5: lamb uses isolated party:lamb_<id> token (never parent token), blocks say.submit even when spoofing parent sessionId, and never auto-respawns on restart', async () => {
    const dataDir = makeTempDir('sd2-w1-lamb-data-');
    const lambDir = makeTempDir('sd2-w1-lamb-tasks-');
    const profile = makeTestProfile();
    const now = Date.parse('2026-11-28T12:00:00+08:00');

    const daemon = await startGatedDaemon({
      dataDir,
      clock: () => now,
      tickIntervalMs: 0,
      queuePollIntervalMs: 0,
      gate: {
        profile,
        profileStateDir: dataDir,
        approvalChannelIds: ['web:control'],
      },
    });

    try {
      const adminTok = addToken(dataDir, 'system:admin').token;
      const orchTok = addToken(dataDir, 'system:orchestrator').token;
      const adminClient = new SheepdogClient({ dataDir, token: adminTok });
      const orchClient = new SheepdogClient({ dataDir, token: orchTok });

      await bootstrapProfile(adminClient, profile);
      await adminClient.submit({
        id: 'bind-parent',
        type: 'session.bind',
        actor: 'system',
        payload: {
          hostSessionRef: 'parent-sess-1',
          partyId: 'worker-a',
          hostKind: 'antigravity-desktop',
          lifecycle: 'standing',
        },
      });

      const orch1 = new SheepdogOrchestrator({
        dataDir,
        lambDir,
        client: orchClient,
        profile,
        hosts: new Map(),
        clock: () => now,
      });
      await orch1.initialize();

      const prepared = await orch1.prepareAndRegisterLamb({
        lambId: 'research-1',
        parentPartyId: 'worker-a',
        parentSessionId: 'parent-sess-1',
        itemId: null,
        taskMarkdown: '# Task\nRead logs and summarize.',
        spawnNow: true,
      });

      // Task file lives OUTSIDE protected dataDir; token file lives STRICTLY INSIDE <dataDir>/tokens/!
      expect(prepared.taskFilePath.startsWith(lambDir)).toBe(true);
      expect(prepared.tokenFilePath.startsWith(join(dataDir, 'tokens'))).toBe(true);
      expect(existsSync(prepared.taskFilePath)).toBe(true);
      expect(existsSync(prepared.tokenFilePath)).toBe(true);

      const lambToken = readFileSync(prepared.tokenFilePath, 'utf8').trim();
      const lambClient = new SheepdogClient({ dataDir, token: lambToken });

      // T1 #5: Lamb attempting say.submit EVEN WHILE SPOOFING parent's sessionId MUST be rejected!
      await expect(
        lambClient.saySubmit({
          requestId: 'lamb-spoof-say',
          sessionId: 'parent-sess-1',
          kind: 'reply',
          body: 'Unauthorized lamb message',
          audience: { channelId: 'slack:CPUBLIC01', channelKind: 'group' },
        }),
      ).rejects.toMatchObject({ code: 'forbidden_method' });

      await orch1.stop();

      // Simulate restart while lamb 'research-1' was still `running` -> MUST NOT respawn; reports `lamb_interrupted` to parent!
      const orch2 = new SheepdogOrchestrator({
        dataDir,
        lambDir,
        client: orchClient,
        profile,
        hosts: new Map(),
        clock: () => now + 60_000,
      });
      await orch2.initialize();
      expect(orch2.store.getLambRun('research-1')?.status).toBe('interrupted');
      const stAfter = StateSchema.parse((await adminClient.queryState()).state);
      const interruptedItem = listItems(stAfter).find((i) => i.title.includes('lamb_interrupted'));
      await orch2.stepOnce();
      const stAfterStep = StateSchema.parse((await adminClient.queryState()).state);
      expect(
        interruptedItem !== undefined ||
          listItems(stAfterStep).some((i) => i.title.includes('lamb_interrupted')),
      ).toBe(true);

      await orch2.stop();
    } finally {
      await daemon.stop();
    }
  });

  it('T1 Audit Fixes (P0-4 / P1-3): forward preserves authoritative envelope.ownerVerified, lamb_report cannot spoof parentPartyId, and done/inbox_clear/reload succeed', async () => {
    const dataDir = makeTempDir('sd2-w1-audit-');
    const lambDir = makeTempDir('sd2-w1-audit-lambs-');
    const profile = makeTestProfile();
    const now = Date.parse('2026-11-28T11:30:00+08:00');

    const daemon = await startGatedDaemon({
      dataDir,
      clock: () => now,
      tickIntervalMs: 0,
      queuePollIntervalMs: 0,
      gate: {
        profile,
        profileStateDir: dataDir,
        approvalChannelIds: ['web:control', 'slack:DOWNERBOT1'],
      },
    });

    try {
      const adminTok = addToken(dataDir, 'system:admin').token;
      const chTok = addToken(dataDir, 'system:channel').token;
      const orchTok = addToken(dataDir, 'system:orchestrator').token;
      const triageTok = addToken(dataDir, 'party:triage').token;
      const adminClient = new SheepdogClient({ dataDir, token: adminTok });
      const chClient = new SheepdogClient({ dataDir, token: chTok });
      const orchClient = new SheepdogClient({ dataDir, token: orchTok });
      const triageClient = new SheepdogClient({ dataDir, token: triageTok });

      await bootstrapProfile(adminClient, profile);
      await chClient.audienceUpsert({
        channelId: 'slack:DOWNERBOT1',
        channelKind: 'dm',
        hasExternalOrg: false,
        memberCount: 2,
        ownerOnly: true,
        isOwnerBotDm: true,
        checkedWithTokenKind: 'bot',
        observedAt: now,
        ttlMs: 86_400_000,
      });

      const orch = new SheepdogOrchestrator({
        dataDir,
        lambDir,
        client: orchClient,
        profile,
        hosts: new Map(),
        ownerBotDmChannelId: 'slack:DOWNERBOT1',
        clock: () => now,
      });
      await orch.initialize();

      // 1. P0-4a: Owner Slack signal forwarded by triage -> forwarded internal signal MUST have ownerVerified=true!
      const ownerFwdBody = '请帮我核查一下测试环境节点';
      await chClient.signalIngest(
        {
          id: 'sig-owner-fwd',
          type: 'signal.record',
          actor: 'system',
          payload: {
            skeleton: {
              signalId: 'sig:slack:DOWNERBOT1:1700005000.000100',
              source: 'slack',
              sourceId: 'slack:DOWNERBOT1:1700005000.000100',
              channel: { id: 'slack:DOWNERBOT1', kind: 'dm', dmPeer: 'self_bot' },
              sender: { ref: 'U_OWNER', kind: 'human' },
              sentAt: now,
              refs: { mentions: [] },
              contentType: 'text',
              bodyHash: sha256(ownerFwdBody),
              bodyBytes: Buffer.byteLength(ownerFwdBody),
            },
          },
        },
        ownerFwdBody,
      );
      await triageClient.controlSubmit({
        requestId: 'fwd-owner-1',
        kind: 'forward',
        payload: {
          signalId: 'sig:slack:DOWNERBOT1:1700005000.000100',
          targetParty: 'worker-a',
          note: 'routing owner request',
          ownerVerified: false, // caller tries to lie; sd2d overrides authoritatively to true!
        },
      });
      await orch.stepOnce();
      await orch.stepOnce();
      const stFwd = StateSchema.parse((await adminClient.queryState()).state);
      const fwdItem = listItems(stFwd).find(
        (i) => i.responsible === 'worker-a' && i.title.includes('[internal:tell]'),
      );
      expect(fwdItem).toBeDefined();
      const fwdSigId = fwdItem!.signals[0]!;
      const fwdBody = (await adminClient.signalBody(fwdSigId)).body ?? '';
      const fwdParsed: unknown = JSON.parse(fwdBody);
      expect(
        fwdParsed !== null &&
          typeof fwdParsed === 'object' &&
          Reflect.get(fwdParsed, 'ownerVerified') === true,
      ).toBe(true);

      // 2. P0-4b: Lamb attempting to spoof payload.parentPartyId='triage' MUST still route to its true parent ('worker-a')!
      const prepared = await orch.prepareAndRegisterLamb({
        lambId: 'spoof-lamb-1',
        parentPartyId: 'worker-a',
        parentSessionId: null,
        itemId: null,
        taskMarkdown: '# Task\nReport safely',
        spawnNow: false,
      });
      const lambToken = readFileSync(prepared.tokenFilePath, 'utf8').trim();
      const lambClient = new SheepdogClient({ dataDir, token: lambToken });
      await lambClient.controlSubmit({
        requestId: 'lamb-spoof-parent',
        kind: 'lamb_report',
        payload: {
          lambId: 'spoof-lamb-1',
          parentPartyId: 'triage', // SPOOFED target!
          summary: 'finished safe check',
        },
      });
      await orch.stepOnce();
      await orch.stepOnce();
      const stLamb = StateSchema.parse((await adminClient.queryState()).state);
      const lambReportItems = listItems(stLamb).filter((i) => i.title.includes('[internal:lamb]'));
      expect(lambReportItems.length).toBeGreaterThanOrEqual(1);
      expect(lambReportItems.every((i) => i.responsible === 'worker-a')).toBe(true);

      // 3. P1-3: `inbox_clear` & `done` succeed cleanly against `.strict()` `item.close` (`reason`) + `reload` handled!
      await adminClient.submit({
        id: 'open-inbox-p1',
        type: 'item.open',
        actor: 'system',
        payload: { itemId: 'triage:inbox', title: 'Inbox', responsible: 'triage' },
      });
      await adminClient.controlSubmit({
        requestId: 'inbox-clear-1',
        kind: 'inbox_clear',
        payload: {},
      });
      await adminClient.controlSubmit({
        requestId: 'reload-1',
        kind: 'reload',
        payload: {},
      });
      await orch.stepOnce();
      const stClosed = StateSchema.parse((await adminClient.queryState()).state);
      expect(getItem(stClosed, 'triage:inbox')?.status).toBe('closed');

      await orch.stop();
    } finally {
      await daemon.stop();
    }
  });

  it('Round 2 Audit Fixes: Hub T-n mirroring on item lifecycle, media-attachments.jsonl into prompt, and orchestrator notice_retry/notice_ack on failed_permanent', async () => {
    const dataDir = makeTempDir('sd2-r2-orch-');
    const profile = makeTestProfile();
    const now = Date.parse('2026-11-29T15:00:00+08:00');

    const daemon = await startGatedDaemon({
      dataDir,
      clock: () => now,
      tickIntervalMs: 0,
      queuePollIntervalMs: 0,
      gate: {
        profile,
        profileStateDir: dataDir,
        approvalChannelIds: ['web:control', 'slack:DOWNERBOT1', 'slack:C0HUBR2'],
      },
    });

    try {
      const adminTok = addToken(dataDir, 'system:admin').token;
      const chTok = addToken(dataDir, 'system:channel').token;
      const orchTok = addToken(dataDir, 'system:orchestrator').token;
      const adminClient = new SheepdogClient({ dataDir, token: adminTok });
      const chClient = new SheepdogClient({ dataDir, token: chTok });
      const orchClient = new SheepdogClient({ dataDir, token: orchTok });

      await bootstrapProfile(adminClient, profile);
      await chClient.audienceUpsert({
        channelId: 'slack:DOWNERBOT1',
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
        channelId: 'slack:C0HUBR2',
        channelKind: 'group',
        hasExternalOrg: false,
        memberCount: 2,
        ownerOnly: true,
        isOwnerBotDm: false,
        checkedWithTokenKind: 'bot',
        observedAt: now,
        ttlMs: 3_600_000,
      });

      // Stage a failed_permanent outbox entry and verify notice_retry resets it to pending via system:orchestrator!
      const noticeRes = await orchClient.noticeSubmit({
        mode: 'notice',
        partyId: 'worker-a',
        channelId: 'slack:DOWNERBOT1',
        title: 'Failed notice test',
        body: 'Original failed notice',
      });
      const epoch = await chClient.outboxOpenEpoch({ workerId: 'r2-w' });
      const claimed = await chClient.outboxClaim({
        epoch: epoch.epoch,
        limit: 10,
      });
      const targetOutbox = claimed.entries.find((e) => e.outboxId === noticeRes.outboxId);
      expect(targetOutbox).toBeDefined();
      await chClient.outboxFail({
        epoch: epoch.epoch,
        outboxId: targetOutbox!.outboxId,
        errorKind: 'permanent',
        errorMessage: 'permanent test error',
      });

      // Record downloaded media attachment sidecar matching channels-worker.ts schema
      const mediaSigId = 'slack:DCOLMEDIA:200.1';
      writeFileSync(
        join(dataDir, 'media-attachments.jsonl'),
        `${JSON.stringify({
          signalId: mediaSigId,
          attachment: {
            name: 'trace.png',
            localPath: '/tmp/media/trace.png',
            mimeType: 'image/png',
            bytes: 1024,
          },
          at: now,
        })}\n`,
        'utf8',
      );
      const mediaBody = 'See attached screenshot';
      await chClient.signalIngest(
        {
          id: 'sig-r2-media',
          type: 'signal.record',
          actor: 'system',
          payload: {
            skeleton: {
              signalId: mediaSigId,
              source: 'slack',
              sourceId: 'DCOLMEDIA:200.1',
              channel: { id: 'slack:DCOLMEDIA', kind: 'dm', dmPeer: 'other' },
              sender: { ref: 'U_COL_1', kind: 'human' },
              sentAt: now,
              refs: { mentions: [] },
              contentType: 'text',
              bodyHash: sha256(mediaBody),
              bodyBytes: Buffer.byteLength(mediaBody),
            },
          },
        },
        mediaBody,
      );

      const dispatched: DispatchRequest[] = [];
      const hosts = new Map<HostKind, HostPlugin>([
        ['antigravity-desktop', createFakeHost(dispatched)],
      ]);
      const orch = new SheepdogOrchestrator({
        dataDir,
        client: orchClient,
        profile,
        hosts,
        ownerBotDmChannelId: 'slack:DOWNERBOT1',
        clock: () => now,
      });
      await orch.initialize();

      // Queue notice_retry control command
      await adminClient.controlSubmit({
        requestId: 'r2-ctrl-retry',
        kind: 'notice_retry',
        payload: { outboxId: targetOutbox!.outboxId },
      });

      await orch.stepOnce();
      await orch.stepOnce();

      // 1. Dispatched delivery prompt MUST include the downloaded media local path from media-attachments.jsonl!
      expect(dispatched.length).toBeGreaterThanOrEqual(1);
      expect(dispatched.some((d) => d.prompt.includes('/tmp/media/trace.png'))).toBe(true);

      // 2. Hub mirror & pinned index MUST have been staged on slack:C0HUBR2 for item.opened!
      const outboxAfter = await chClient.outboxInspect({ limit: 50 });
      expect(
        outboxAfter.entries.some(
          (e) => e.channelId === 'slack:C0HUBR2' && e.upsertKey?.startsWith('hub:item:') === true,
        ),
      ).toBe(true);
      expect(
        outboxAfter.entries.some(
          (e) =>
            e.channelId === 'slack:C0HUBR2' &&
            e.upsertKey === 'hub:pinned_index' &&
            e.pinInChannel === true,
        ),
      ).toBe(true);

      // 3. notice_retry MUST have reset the failed_permanent outbox entry back to pending!
      const retriedRow = outboxAfter.entries.find((e) => e.outboxId === targetOutbox!.outboxId);
      expect(retriedRow?.status).toBe('pending');

      await orch.stop();
    } finally {
      await daemon.stop();
    }
  });

  it('settles fire-and-forget (!ownsProcess) deliveries immediately on delivery.reported and recovers stuck receipted deliveries on restart', async () => {
    const dataDir = makeTempDir('sd2-orch-receipt-settle-');
    let now = 1_735_710_000_000;
    const profile = makeTestProfile();
    const daemon = await startGatedDaemon({
      dataDir,
      clock: () => now,
      tickIntervalMs: 0,
      queuePollIntervalMs: 0,
      gate: {
        profile,
        profileStateDir: dataDir,
        approvalChannelIds: ['web:control', 'slack:DOWNERBOT1'],
      },
    });

    try {
      const adminTok = addToken(dataDir, 'system:admin').token;
      const chTok = addToken(dataDir, 'system:channel').token;
      const orchTok = addToken(dataDir, 'system:orchestrator').token;
      const hostTok = addToken(dataDir, 'system:host-antigravity').token;
      const adminClient = new SheepdogClient({ dataDir, token: adminTok });
      const chClient = new SheepdogClient({ dataDir, token: chTok });
      const orchClient = new SheepdogClient({ dataDir, token: orchTok });
      const hostClient = new SheepdogClient({ dataDir, token: hostTok });

      await bootstrapProfile(adminClient, profile);
      await chClient.audienceUpsert({
        channelId: 'slack:DOWNERBOT1',
        channelKind: 'dm',
        hasExternalOrg: false,
        memberCount: 2,
        ownerOnly: true,
        isOwnerBotDm: true,
        checkedWithTokenKind: 'bot',
        observedAt: now,
        ttlMs: 3_600_000,
      });

      const body1 = 'First ping to worker-a';
      await chClient.signalIngest(
        {
          id: 'sig-settle-1',
          type: 'signal.record',
          actor: 'system',
          payload: {
            skeleton: {
              signalId: 'slack:DCOLSETTLE:1.1',
              source: 'slack',
              sourceId: 'DCOLSETTLE:1.1',
              channel: { id: 'slack:DCOLSETTLE', kind: 'dm', dmPeer: 'other' },
              sender: { ref: 'U_COL_1', kind: 'human' },
              sentAt: now,
              refs: { mentions: [] },
              contentType: 'text',
              bodyHash: sha256(body1),
              bodyBytes: Buffer.byteLength(body1),
            },
          },
        },
        body1,
      );

      const dispatched: DispatchRequest[] = [];
      const hosts = new Map<HostKind, HostPlugin>([
        ['antigravity-desktop', createFakeHost(dispatched)],
      ]);
      const orch = new SheepdogOrchestrator({
        dataDir,
        client: orchClient,
        profile,
        hosts,
        ownerBotDmChannelId: 'slack:DOWNERBOT1',
        clock: () => now,
      });
      await orch.initialize();
      await orch.stepOnce();
      await orch.stepOnce();

      expect(dispatched).toHaveLength(1);
      const del1Id = dispatched[0]!.deliveryId;

      // Queue second message while first is still active (`started`, never resolving `run.finished`).
      now += 1_000;
      const body2 = 'Second ping waiting for lock';
      await chClient.signalIngest(
        {
          id: 'sig-settle-2',
          type: 'signal.record',
          actor: 'system',
          payload: {
            skeleton: {
              signalId: 'slack:DCOLSETTLE:2.1',
              source: 'slack',
              sourceId: 'DCOLSETTLE:2.1',
              channel: { id: 'slack:DCOLSETTLE', kind: 'dm', dmPeer: 'other' },
              sender: { ref: 'U_COL_1', kind: 'human' },
              sentAt: now,
              refs: { mentions: [] },
              contentType: 'text',
              bodyHash: sha256(body2),
              bodyBytes: Buffer.byteLength(body2),
            },
          },
        },
        body2,
      );
      await orch.stepOnce();
      expect(dispatched).toHaveLength(1);

      // Session submits sheepdog_receipt -> live event MUST settle del1 immediately and unblock del2!
      await hostClient.gateReceipt({
        deliveryId: del1Id,
        sessionId: 'fake-sess-worker-a',
        outcome: 'done',
        note: 'Handled first ping',
      });
      await orch.stepOnce();
      await orch.stepOnce();

      const stateMid = StateSchema.parse((await orchClient.queryState()).state);
      const d1Mid = listDeliveries(stateMid).find((d) => d.id === del1Id);
      expect(d1Mid?.status).toBe('finished');
      expect(d1Mid?.finishKind).toBe('completed');
      expect(dispatched).toHaveLength(2);
      const del2Id = dispatched[1]!.deliveryId;

      // Stop orchestrator BEFORE del2 receipt is processed, commit receipt while orch is down,
      // then boot a fresh orchestrator -> initialize() MUST recover del2 from `started` to `finished`!
      await orch.stop();
      await hostClient.gateReceipt({
        deliveryId: del2Id,
        sessionId: 'fake-sess-worker-a',
        outcome: 'done',
        note: 'Handled second ping before restart',
      });

      const orch2 = new SheepdogOrchestrator({
        dataDir,
        client: orchClient,
        profile,
        hosts,
        ownerBotDmChannelId: 'slack:DOWNERBOT1',
        clock: () => now,
      });
      await orch2.initialize();

      const stateAfterRestart = StateSchema.parse((await orchClient.queryState()).state);
      const d2After = listDeliveries(stateAfterRestart).find((d) => d.id === del2Id);
      expect(d2After?.status).toBe('finished');
      expect(d2After?.finishKind).toBe('completed');

      await orch2.stop();
    } finally {
      await daemon.stop();
    }
  });

  it('skips superseded signal.recorded rev when signal.revised already committed ahead of event_cursor (no poison-pill wedge)', async () => {
    const dataDir = makeTempDir('sd2-orch-rev-superseded-');
    const now = 1_735_720_000_000;
    const profile = makeTestProfile();
    const daemon = await startGatedDaemon({
      dataDir,
      clock: () => now,
      tickIntervalMs: 0,
      queuePollIntervalMs: 0,
      gate: {
        profile,
        profileStateDir: dataDir,
        approvalChannelIds: ['web:control', 'slack:DOWNERBOT1'],
      },
    });

    try {
      const adminTok = addToken(dataDir, 'system:admin').token;
      const chTok = addToken(dataDir, 'system:channel').token;
      const orchTok = addToken(dataDir, 'system:orchestrator').token;
      const adminClient = new SheepdogClient({ dataDir, token: adminTok });
      const chClient = new SheepdogClient({ dataDir, token: chTok });
      const orchClient = new SheepdogClient({ dataDir, token: orchTok });

      await bootstrapProfile(adminClient, profile);
      await chClient.audienceUpsert({
        channelId: 'slack:DOWNERBOT1',
        channelKind: 'dm',
        hasExternalOrg: false,
        memberCount: 2,
        ownerOnly: true,
        isOwnerBotDm: true,
        checkedWithTokenKind: 'bot',
        observedAt: now,
        ttlMs: 3_600_000,
      });

      const sigId = 'slack:DCOLREV:99.1';
      const bodyV1 = 'Initial text before immediate edit';
      const bodyV2 = 'Edited text arrived 4ms later before orchestrator read cursor';
      await chClient.signalIngest(
        {
          id: 'sig-rev-rec-1',
          type: 'signal.record',
          actor: 'system',
          payload: {
            skeleton: {
              signalId: sigId,
              source: 'slack',
              sourceId: 'DCOLREV:99.1',
              channel: { id: 'slack:DCOLREV', kind: 'dm', dmPeer: 'other' },
              sender: { ref: 'U_COL_1', kind: 'human' },
              sentAt: now,
              refs: { mentions: [] },
              contentType: 'text',
              bodyHash: sha256(bodyV1),
              bodyBytes: Buffer.byteLength(bodyV1),
            },
          },
        },
        bodyV1,
      );
      const revRes = await chClient.signalIngest(
        {
          id: 'sig-rev-upd-2',
          type: 'signal.revise',
          actor: 'system',
          expectedRev: 1,
          payload: {
            signalId: sigId,
            bodyHash: sha256(bodyV2),
            bodyBytes: Buffer.byteLength(bodyV2),
          },
        },
        bodyV2,
      );
      expect('outcome' in revRes && revRes.outcome).toBe('accepted');

      const dispatched: DispatchRequest[] = [];
      const hosts = new Map<HostKind, HostPlugin>([
        ['antigravity-desktop', createFakeHost(dispatched)],
      ]);
      const orch = new SheepdogOrchestrator({
        dataDir,
        client: orchClient,
        profile,
        hosts,
        ownerBotDmChannelId: 'slack:DOWNERBOT1',
        clock: () => now,
      });
      await orch.initialize();
      const res = await orch.stepOnce();
      expect(res.eventsProcessed).toBeGreaterThanOrEqual(2);
      expect(dispatched).toHaveLength(1);
      expect(dispatched[0]!.prompt).toContain(bodyV2);

      const finalState = StateSchema.parse((await orchClient.queryState()).state);
      const triagedSig = getSignal(finalState, sigId);
      expect(triagedSig?.rev).toBe(2);
      expect(triagedSig?.triagedAtRev).toBe(2);

      await orch.stop();
    } finally {
      await daemon.stop();
    }
  });
});
