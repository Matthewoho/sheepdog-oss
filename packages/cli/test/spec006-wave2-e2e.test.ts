import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EXTERNAL_CARD_SAFE_CHARS } from '@sheepdog/channel';
import { ChannelRegistry, OutboxDispatcher } from '@sheepdog/channel/runtime';
import { LARK_CAPABILITIES, LARK_UUID_IDEMPOTENCY_WINDOW_MS } from '@sheepdog/channel-lark';
import { SLACK_CAPABILITIES, createSlackChannelPlugin } from '@sheepdog/channel-slack';
import { SheepdogClient } from '@sheepdog/client';
import { addToken } from '@sheepdog/daemon';
import { openOutboxStore, startGatedDaemon } from '@sheepdog/gate';
import { STARTER_PROFILE_DATA, compileProfile } from '@sheepdog/profile';
import { afterEach, describe, expect, it } from 'vitest';
import {
  extractInternalSlackUserIds,
  runDoctor,
  runInit,
  startSupervisedRuntime,
  writeCliConfig,
} from '../src/index.js';

const cleanupDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  chmodSync(dir, 0o700);
  cleanupDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (cleanupDirs.length > 0) {
    const d = cleanupDirs.pop();
    if (d !== undefined) rmSync(d, { recursive: true, force: true });
  }
});

function buildTestProfile() {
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
}

async function bootstrapWorkerDelivery(
  adminClient: SheepdogClient,
  workerClient: SheepdogClient,
  profile: ReturnType<typeof buildTestProfile>,
): Promise<void> {
  for (const cmd of [
    {
      id: 'boot-pol',
      type: 'policy.apply',
      actor: 'system',
      payload: { version: profile.version, params: profile.data.kernelParams },
    },
    { id: 'boot-owner', type: 'party.register', actor: 'system', payload: { partyId: 'owner', kind: 'seat', roles: ['owner'] } },
    { id: 'boot-worker', type: 'party.register', actor: 'system', payload: { partyId: 'worker', kind: 'seat', roles: [] } },
    { id: 'boot-item', type: 'item.open', actor: 'system', payload: { itemId: 'item-w2', title: 'Wave 2 Release', responsible: 'worker' } },
    {
      id: 'boot-del',
      type: 'delivery.plan',
      actor: 'system',
      payload: {
        deliveryId: 'del-w2',
        targetParty: 'worker',
        itemId: 'item-w2',
        priority: 'normal',
        receiptRequired: false,
      },
    },
    {
      id: 'boot-disp',
      type: 'delivery.dispatch',
      actor: 'system',
      payload: {
        deliveryId: 'del-w2',
        attempt: 1,
        payloadHash: 'a'.repeat(64),
        payloadBytes: 12,
        mode: 'turn',
        hostSessionRef: 'sess-w2',
      },
    },
    {
      id: 'boot-start',
      type: 'delivery.start',
      actor: 'system',
      payload: { deliveryId: 'del-w2', hostSessionRef: 'sess-w2', evidenceKind: 'host_ack' },
    },
  ]) {
    const res = await adminClient.submit(cmd);
    if (!('outcome' in res) || res.outcome !== 'accepted') {
      throw new Error(`Bootstrap cmd ${cmd.id} failed: ${JSON.stringify(res)}`);
    }
  }
  const ack = await workerClient.submit({
    id: 'boot-ack-w2',
    type: 'delivery.ackRules',
    actor: 'worker',
    expectedRev: 3,
    payload: { deliveryId: 'del-w2', state: 'read' },
  });
  if (!('outcome' in ack) || ack.outcome !== 'accepted') {
    throw new Error(`delivery.ackRules failed: ${JSON.stringify(ack)}`);
  }
}

describe('Spec 006 Wave 2 C10: cross-channel truncation, audience drift/refresh, M7/M8 & CLI shadow wiring', () => {
  it('disables Approve button on >500-char external approval cards while allowing Web full-text approval, and handles audience refresh vs audience drift', async () => {
    const dataDir = makeTmp('sd2-c10-');
    const profile = buildTestProfile();
    let slackMemberCount = 5;
    let slackHasExt = false;
    const slackSentChannels: string[] = [];

    const mockSlack = createServer((req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const path = (req.url ?? '').split('?')[0] ?? '';
        const raw = Buffer.concat(chunks).toString('utf8');
        const ct = (req.headers['content-type'] ?? '').toLowerCase();
        const body = (ct.startsWith('application/json') ? JSON.parse(raw || '{}') : {}) as { channel?: string };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (path === '/api/conversations.info') {
          if (!ct.startsWith('application/x-www-form-urlencoded')) {
            res.end(JSON.stringify({ ok: false, error: 'channel_not_found' }));
            return;
          }
          const ch = new URLSearchParams(raw).get('channel') ?? 'CGROUP02';
          res.end(
            JSON.stringify({
              ok: true,
              channel: {
                id: ch,
                is_ext_shared: slackHasExt,
                num_members: slackMemberCount,
              },
            }),
          );
          return;
        }
        if (path === '/api/chat.postMessage') {
          const ch = typeof body.channel === 'string' ? body.channel : 'unknown';
          slackSentChannels.push(ch);
          res.end(
            JSON.stringify({
              ok: true,
              channel: ch,
              ts: `1750000000.00000${String(slackSentChannels.length)}`,
            }),
          );
          return;
        }
        res.end(JSON.stringify({ ok: true }));
      });
    });

    let port = 0;
    await new Promise<void>((r) => {
      mockSlack.listen(0, '127.0.0.1', () => {
        port = (mockSlack.address() as AddressInfo).port;
        r();
      });
    });

    const daemon = await startGatedDaemon({
      dataDir,
      tickIntervalMs: 0,
      queuePollIntervalMs: 0,
      gate: {
        profile,
        profileStateDir: dataDir,
        approvalChannelIds: ['web:control', 'slack:DOWNERDM1'],
      },
    });

    try {
      const adminTok = addToken(dataDir, 'system:admin').token;
      const chTok = addToken(dataDir, 'system:channel').token;
      const workerTok = addToken(dataDir, 'party:worker').token;
      const adminClient = new SheepdogClient({ dataDir, token: adminTok });
      const chClient = new SheepdogClient({ dataDir, token: chTok });
      const workerClient = new SheepdogClient({ dataDir, token: workerTok });

      await bootstrapWorkerDelivery(adminClient, workerClient, profile);

      // 1. >EXTERNAL_CARD_SAFE_CHARS payload triggers ask -> external card has NO Approve button (Deny only), Web card HAS Approve!
      const longBody = 'Sensitive external announcement '.repeat(90);
      expect(longBody.length).toBeGreaterThan(EXTERNAL_CARD_SAFE_CHARS);
      const askRes = await workerClient.saySubmit({
        requestId: 'req-c10-long',
        deliveryId: 'del-w2',
        sessionId: 'sess-w2',
        kind: 'report',
        summary: 'Long external report',
        body: longBody,
        audience: { channelId: 'slack:CGROUP01', channelKind: 'group' },
      });
      expect(askRes.status).toBe('pending_approval');

      const inspect1 = await chClient.outboxInspect({ limit: 30 });
      const openAsk = inspect1.pendingAsks.find((a) => a.status === 'open');
      expect(openAsk).toBeDefined();
      expect(openAsk?.truncatedForExternal).toBe(true);

      // Claim approval cards on both web:control and slack:DOWNERDM1
      const ep = await chClient.outboxOpenEpoch({ workerId: 'c10-check' });
      const claimedCards = await chClient.outboxClaim({
        epoch: ep.epoch,
        channelPrefixes: ['web:', 'slack:'],
        limit: 20,
      });
      const slackCard = claimedCards.entries.find((e) => e.channelId === 'slack:DOWNERDM1');
      const webCard = claimedCards.entries.find((e) => e.channelId === 'web:control');
      expect(slackCard).toBeDefined();
      expect(webCard).toBeDefined();
      expect(slackCard?.actionButtons?.some((b) => b.actionKind === 'approve')).toBe(false);
      expect(slackCard?.actionButtons?.some((b) => b.actionKind === 'deny')).toBe(true);
      expect(webCard?.actionButtons?.some((b) => b.actionKind === 'approve')).toBe(true);

      // Even if a compromised caller tries to execute the Web approve token via senderSource='slack', gate rejects!
      const webApproveBtn = webCard?.actionButtons?.find((b) => b.actionKind === 'approve');
      expect(webApproveBtn?.tokenId).toBeDefined();
      const webApproveTokenId = webApproveBtn!.tokenId!;
      const spoofedExternal = await chClient.actionExecute({
        tokenId: webApproveTokenId,
        senderSource: 'slack',
        senderRef: 'U_OWNER_1',
      });
      expect(['channel_mismatch', 'truncated_web_only']).toContain(spoofedExternal.outcome);

      // Clean Web approval succeeds!
      const webApproved = await chClient.actionExecute({
        tokenId: webApproveTokenId,
        senderSource: 'web',
        senderRef: 'owner',
      });
      expect(webApproved.outcome).toBe('approved');

      // 2. Audience cache expires before send -> claim returns needsAudienceRefresh (does NOT kill row),
      //    then audience tightens (becomes external + 25 members > massReachThreshold 10) -> marked audience_drifted!
      await chClient.audienceUpsert({
        channelId: 'slack:CGROUP02',
        channelKind: 'group',
        hasExternalOrg: false,
        memberCount: 5,
        observedAt: Date.now(),
        ttlMs: 120,
      });
      const allowedMsg = await workerClient.saySubmit({
        requestId: 'req-c10-drift',
        deliveryId: 'del-w2',
        sessionId: 'sess-w2',
        kind: 'reply',
        summary: 'Short internal group reply',
        body: 'Quick check-in',
        audience: { channelId: 'slack:CGROUP02', channelKind: 'group' },
      });
      expect(allowedMsg.status).toBe('queued');
      expect(allowedMsg.outboxId).toBeDefined();

      // Wait for 120ms TTL to expire
      await new Promise((r) => setTimeout(r, 180));

      // Now channel gained external org + 25 members!
      slackHasExt = true;
      slackMemberCount = 25;

      const reg = new ChannelRegistry();
      reg.register(
        createSlackChannelPlugin({
          botToken: 'xoxb-test-c10-token-1234',
          apiBaseUrl: `http://127.0.0.1:${String(port)}/api`,
        }),
      );
      const dispatcher = new OutboxDispatcher({
        workerId: 'c10-drift-worker',
        client: chClient,
        registry: reg,
        shadowMode: false,
      });

      // Pass 1: cache expired -> needsAudienceRefresh triggers plugin.fetchAudience & audience.upsert (row stays alive!)
      await dispatcher.runOnce();
      // Pass 2: refreshed cache shows stricter audience -> row transitions to audience_drifted, ZERO messages sent!
      await dispatcher.runOnce();

      const inspectAfter = await chClient.outboxInspect({ limit: 50 });
      const drifted = inspectAfter.entries.find(
        (e) => e.outboxId === allowedMsg.outboxId && e.status === 'audience_drifted',
      );
      expect(drifted).toBeDefined();
      expect(slackSentChannels).not.toContain('CGROUP02');
      expect(slackSentChannels).toContain('CGROUP01');
    } finally {
      await daemon.stop();
      await new Promise<void>((r) => mockSlack.close(() => r()));
    }
  });

  it('wires Slack/Telegram/Lark into sd2 up --shadow using non-networked blocked plugins with ZERO external HTTP calls (M10)', async () => {
    let externalHits = 0;
    const canaryServer = createServer((_req, res) => {
      externalHits += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    let canaryPort = 0;
    await new Promise<void>((r) => {
      canaryServer.listen(0, '127.0.0.1', () => {
        canaryPort = (canaryServer.address() as AddressInfo).port;
        r();
      });
    });

    const cfgDir = makeTmp('sd2-c10-shadow-cfg-');
    const dataDir = makeTmp('sd2-c10-shadow-data-');
    try {
      const initRes = await runInit({ configDir: cfgDir, dataDir });
      const canaryUrl = `http://127.0.0.1:${String(canaryPort)}`;
      const channelsConfig = {
        slack: {
          enabled: true,
          botTokenRef: 'env:SHEEPDOG2_SLACK_BOT_TOKEN',
          appTokenRef: 'env:SHEEPDOG2_SLACK_APP_TOKEN',
          apiBaseUrl: canaryUrl,
        },
        telegram: {
          enabled: true,
          botTokenRef: 'env:SHEEPDOG2_TELEGRAM_BOT_TOKEN',
          apiBaseUrl: canaryUrl,
        },
        lark: {
          enabled: true,
          appIdRef: 'env:SHEEPDOG2_LARK_APP_ID',
          appSecretRef: 'env:SHEEPDOG2_LARK_APP_SECRET',
          apiBaseUrl: canaryUrl,
        },
      };
      writeCliConfig(initRes.configPath, {
        version: 1,
        ownerPartyId: 'owner',
        web: { enabled: true, port: 0 },
        approvalChannels: ['web:control'],
        channels: channelsConfig,
      });

      const prevEnv = {
        SLACK: process.env.SHEEPDOG2_SLACK_BOT_TOKEN,
        TG: process.env.SHEEPDOG2_TELEGRAM_BOT_TOKEN,
        LARK_ID: process.env.SHEEPDOG2_LARK_APP_ID,
        LARK_SEC: process.env.SHEEPDOG2_LARK_APP_SECRET,
      };
      process.env.SHEEPDOG2_SLACK_BOT_TOKEN = 'xoxb-shadow-canary-123456';
      process.env.SHEEPDOG2_TELEGRAM_BOT_TOKEN = '123456:shadowCanaryToken_12345678';
      process.env.SHEEPDOG2_LARK_APP_ID = 'cli_shadowcanary001';
      process.env.SHEEPDOG2_LARK_APP_SECRET = 'shadow_secret_canary_001';

      const chTok = addToken(dataDir, 'system:channel').token;

      const runtime = await startSupervisedRuntime({
        dataDir,
        channelToken: chTok,
        ownerPartyId: 'owner',
        shadowMode: true,
        webEnabled: true,
        webPort: 0,
        approvalChannelIds: ['web:control'],
        enableExternalInbound: false,
        channelsConfig,
      });

      try {
        const adminTok = addToken(dataDir, 'system:admin').token;
        const workerTok = addToken(dataDir, 'party:worker').token;
        const adminClient = new SheepdogClient({ dataDir, token: adminTok });
        const chClient = new SheepdogClient({ dataDir, token: chTok });
        const workerClient = new SheepdogClient({ dataDir, token: workerTok });

        for (const cmd of [
          { id: 'sh-worker', type: 'party.register', actor: 'system', payload: { partyId: 'worker', kind: 'seat', roles: [] } },
          { id: 'sh-item', type: 'item.open', actor: 'system', payload: { itemId: 'item-sh', title: 'Shadow Item', responsible: 'worker' } },
          { id: 'sh-del', type: 'delivery.plan', actor: 'system', payload: { deliveryId: 'del-sh', targetParty: 'worker', itemId: 'item-sh', priority: 'normal', receiptRequired: false } },
          { id: 'sh-disp', type: 'delivery.dispatch', actor: 'system', payload: { deliveryId: 'del-sh', attempt: 1, payloadHash: 'c'.repeat(64), payloadBytes: 12, mode: 'turn', hostSessionRef: 'sess-sh' } },
          { id: 'sh-start', type: 'delivery.start', actor: 'system', payload: { deliveryId: 'del-sh', hostSessionRef: 'sess-sh', evidenceKind: 'host_ack' } },
        ]) {
          await adminClient.submit(cmd);
        }
        await workerClient.submit({
          id: 'sh-ack-rules',
          type: 'delivery.ackRules',
          actor: 'worker',
          expectedRev: 3,
          payload: { deliveryId: 'del-sh', state: 'read' },
        });

        await chClient.audienceUpsert({
          channelId: 'slack:DTEST001',
          channelKind: 'dm',
          hasExternalOrg: false,
          memberCount: 2,
          observedAt: Date.now(),
          ttlMs: 300_000,
        });
        await chClient.audienceUpsert({
          channelId: 'telegram:10001',
          channelKind: 'dm',
          hasExternalOrg: false,
          memberCount: 2,
          observedAt: Date.now(),
          ttlMs: 300_000,
        });
        await chClient.audienceUpsert({
          channelId: 'lark:oc_test_dm_0001',
          channelKind: 'dm',
          hasExternalOrg: false,
          memberCount: 2,
          observedAt: Date.now(),
          ttlMs: 300_000,
        });

        const s1 = await workerClient.saySubmit({
          requestId: 'req-shadow-slack',
          deliveryId: 'del-sh',
          sessionId: 'sess-sh',
          kind: 'reply',
          summary: 's1',
          body: 'Shadow Slack test',
          audience: { channelId: 'slack:DTEST001', channelKind: 'dm' },
        });
        const t1 = await workerClient.saySubmit({
          requestId: 'req-shadow-tg',
          deliveryId: 'del-sh',
          sessionId: 'sess-sh',
          kind: 'reply',
          summary: 't1',
          body: 'Shadow Telegram test',
          audience: { channelId: 'telegram:10001', channelKind: 'dm' },
        });
        const l1 = await workerClient.saySubmit({
          requestId: 'req-shadow-lark',
          deliveryId: 'del-sh',
          sessionId: 'sess-sh',
          kind: 'reply',
          summary: 'l1',
          body: 'Shadow Lark test',
          audience: { channelId: 'lark:oc_test_dm_0001', channelKind: 'dm' },
        });
        expect([s1.status, t1.status, l1.status]).toEqual(['queued', 'queued', 'queued']);

        const deadline = Date.now() + 5000;
        let suppressed = 0;
        while (Date.now() < deadline) {
          const insp = await chClient.outboxInspect({ limit: 20 });
          suppressed = insp.counts.shadow_suppressed;
          if (suppressed >= 3) break;
          await new Promise((r) => setTimeout(r, 50));
        }
        expect(suppressed).toBe(3);
        expect(externalHits).toBe(0);

        // Verify live Web workbench /api/state hydrates kernel IdMap items cleanly via @sheepdog/kernel
        expect(runtime.bootstrapUrl).not.toBeNull();
        expect(runtime.webUrl).not.toBeNull();
        const code = (runtime.bootstrapUrl ?? '').split('#code=')[1] ?? '';
        const redeemRes = await fetch(`${runtime.webUrl ?? ''}/api/auth/redeem`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ code }),
        });
        expect(redeemRes.status).toBe(200);
        const redeemJson = (await redeemRes.json()) as { token?: string };
        expect(typeof redeemJson.token).toBe('string');

        const stateRes = await fetch(`${runtime.webUrl ?? ''}/api/state`, {
          headers: { Authorization: `Bearer ${redeemJson.token ?? ''}` },
        });
        expect(stateRes.status).toBe(200);
        const stateJson = (await stateRes.json()) as {
          shadowMode?: boolean;
          items?: Array<{ id: string; title: string; phase: string; stopped: boolean }>;
        };
        expect(stateJson.shadowMode).toBe(true);
        expect(stateJson.items).toEqual([
          expect.objectContaining({
            id: 'item-sh',
            title: 'Shadow Item',
            phase: 'quiescent',
            stopped: false,
          }),
        ]);
      } finally {
        await runtime.stop();
        if (prevEnv.SLACK === undefined) delete process.env.SHEEPDOG2_SLACK_BOT_TOKEN;
        else process.env.SHEEPDOG2_SLACK_BOT_TOKEN = prevEnv.SLACK;
        if (prevEnv.TG === undefined) delete process.env.SHEEPDOG2_TELEGRAM_BOT_TOKEN;
        else process.env.SHEEPDOG2_TELEGRAM_BOT_TOKEN = prevEnv.TG;
        if (prevEnv.LARK_ID === undefined) delete process.env.SHEEPDOG2_LARK_APP_ID;
        else process.env.SHEEPDOG2_LARK_APP_ID = prevEnv.LARK_ID;
        if (prevEnv.LARK_SEC === undefined) delete process.env.SHEEPDOG2_LARK_APP_SECRET;
        else process.env.SHEEPDOG2_LARK_APP_SECRET = prevEnv.LARK_SEC;
      }
    } finally {
      await new Promise<void>((r) => canaryServer.close(() => r()));
    }
  }, 15_000);

  it('enforces M7 (Slack zero-idempotency crash -> ambiguous without blocking FIFO) and M8 (Lark 50m uuid window recovery vs expiry)', async () => {
    expect(SLACK_CAPABILITIES.idempotencyWindowMs).toBe(0);
    expect(LARK_CAPABILITIES.idempotencyWindowMs).toBe(LARK_UUID_IDEMPOTENCY_WINDOW_MS);

    let mockSlackPosts = 0;
    const mockSlack = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const path = (req.url ?? '').split('?')[0] ?? '';
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (path === '/api/chat.postMessage') {
          mockSlackPosts += 1;
          res.end(
            JSON.stringify({
              ok: true,
              channel: 'DINTERNAL1',
              ts: `1750000000.00010${String(mockSlackPosts)}`,
            }),
          );
          return;
        }
        res.end(JSON.stringify({ ok: true }));
      });
    });
    let port = 0;
    await new Promise<void>((r) => {
      mockSlack.listen(0, '127.0.0.1', () => {
        port = (mockSlack.address() as AddressInfo).port;
        r();
      });
    });

    const daemonDir = makeTmp('sd2-m7-m8-daemon-');
    const profile = buildTestProfile();
    const daemon = await startGatedDaemon({
      dataDir: daemonDir,
      tickIntervalMs: 0,
      queuePollIntervalMs: 0,
      gate: { profile, profileStateDir: daemonDir },
    });
    try {
      const adminTok = addToken(daemonDir, 'system:admin').token;
      const chTok = addToken(daemonDir, 'system:channel').token;
      const workerTok = addToken(daemonDir, 'party:worker').token;
      const adminClient = new SheepdogClient({ dataDir: daemonDir, token: adminTok });
      const client = new SheepdogClient({ dataDir: daemonDir, token: chTok });
      const workerClient = new SheepdogClient({ dataDir: daemonDir, token: workerTok });

      await bootstrapWorkerDelivery(adminClient, workerClient, profile);
      await client.audienceUpsert({
        channelId: 'slack:DINTERNAL1',
        channelKind: 'dm',
        hasExternalOrg: false,
        memberCount: 2,
        observedAt: Date.now(),
        ttlMs: 300_000,
      });
      await workerClient.saySubmit({
        requestId: 'req-m7-first',
        deliveryId: 'del-w2',
        sessionId: 'sess-w2',
        kind: 'reply',
        summary: 'm7-first',
        body: 'First Slack msg (will crash in-flight)',
        audience: { channelId: 'slack:DINTERNAL1', channelKind: 'dm' },
      });
      await workerClient.saySubmit({
        requestId: 'req-m7-second',
        deliveryId: 'del-w2',
        sessionId: 'sess-w2',
        kind: 'reply',
        summary: 'm7-second',
        body: 'Second Slack msg (must not be FIFO-blocked by ambiguous!)',
        audience: { channelId: 'slack:DINTERNAL1', channelKind: 'dm' },
      });

      // Epoch 1 claims msg1 (sending), then crashes before ack
      const ep1 = await client.outboxOpenEpoch({ workerId: 'w1' });
      const claim1 = await client.outboxClaim({
        epoch: ep1.epoch,
        channelPrefixes: ['slack:'],
        limit: 10,
      });
      expect(claim1.entries).toHaveLength(1);

      // Epoch 2 restarts -> msg1 MUST become ambiguous (0 retries!), msg2 MUST send cleanly!
      const reg = new ChannelRegistry();
      reg.register(
        createSlackChannelPlugin({
          botToken: 'xoxb-m7-test-123456',
          apiBaseUrl: `http://127.0.0.1:${String(port)}/api`,
        }),
      );
      const dispatcher = new OutboxDispatcher({
        workerId: 'w2',
        client,
        registry: reg,
        shadowMode: false,
      });
      const ep2 = await dispatcher.start();
      expect(ep2.transitionedAmbiguous).toBe(1);
      expect(ep2.recoveredPending).toBe(0);
      const deadline = Date.now() + 4000;
      while (Date.now() < deadline) {
        const insp = await client.outboxInspect({ limit: 20 });
        if (insp.counts.sent === 1 && insp.counts.ambiguous === 1) break;
        await new Promise((r) => setTimeout(r, 30));
      }
      await dispatcher.stop();
      const finalInsp = await client.outboxInspect({ limit: 20 });
      expect(finalInsp.counts.sent).toBe(1);
      expect(finalInsp.counts.ambiguous).toBe(1);
      expect(mockSlackPosts).toBe(1);
    } finally {
      await daemon.stop();
      await new Promise<void>((r) => mockSlack.close(() => r()));
    }

    // M8: Lark 50m uuid idempotency window — within 50m recovers to pending, > 50m turns ambiguous!
    const outboxStore = openOutboxStore(makeTmp('sd2-m8-lark-'));
    try {
      const t0 = 1_750_000_000_000;
      const ep1 = outboxStore.openEpoch('w1', t0);
      outboxStore.stageOutbox({
        outboxId: 'ob_lark_m8_1',
        intentId: 'int_m8_1',
        commandId: 'cmd_m8_1',
        partyId: 'owner',
        kind: 'reply',
        channelId: 'lark:oc_test_p2p_int',
        payloadJson: JSON.stringify({ body: 'Lark uuid window test' }),
        idempotencyKey: 'uuid_m8_1',
        idempotencyWindowMs: LARK_UUID_IDEMPOTENCY_WINDOW_MS,
        initialStatus: 'pending',
        createdAt: t0,
      });
      const claimed1 = outboxStore.claimOutboxBatch({ epoch: ep1.epoch, now: t0, limit: 10 });
      expect(claimed1.claimed).toHaveLength(1);

      // Reopen 10m later -> inside 50m window -> safely recovered to pending!
      const ep2 = outboxStore.openEpoch('w2', t0 + 10 * 60_000);
      expect(ep2.recoveredPending).toBe(1);
      expect(ep2.transitionedAmbiguous).toBe(0);

      // Re-claim at t0 + 10m (first_attempt_at stays t0!), then reopen at t0 + 51m -> MUST turn ambiguous!
      outboxStore.claimOutboxBatch({ epoch: ep2.epoch, now: t0 + 10 * 60_000, limit: 10 });
      const ep3 = outboxStore.openEpoch('w3', t0 + 51 * 60_000);
      expect(ep3.recoveredPending).toBe(0);
      expect(ep3.transitionedAmbiguous).toBe(1);
    } finally {
      outboxStore.close();
    }
  });

  it('loads custom profilePath into sd2d & sd2-channels (binding Slack owner approval auth and internalUserIds, plus fail-closed on missing profile)', async () => {
    const cfgDir = makeTmp('sd2-profile-cfg-');
    const dataDir = makeTmp('sd2-profile-data-');
    const profilePath = join(cfgDir, 'custom-profile.json');

    const customProfileData = {
      ...STARTER_PROFILE_DATA,
      lexicon: {
        ...STARTER_PROFILE_DATA.lexicon,
        parties: [
          {
            id: 'owner',
            kind: 'seat',
            roles: ['owner'],
            displayName: 'Owner',
            senderRefs: [{ source: 'slack', ref: 'UOWNERLIVE1' }],
          },
          {
            id: 'triage',
            kind: 'seat',
            roles: ['triage'],
            displayName: 'Triage Desk',
          },
          {
            id: 'worker',
            kind: 'seat',
            roles: [],
            displayName: 'Worker',
            senderRefs: [{ source: 'slack', ref: 'UWORKERINT1' }],
          },
          {
            id: 'guest',
            kind: 'external',
            roles: [],
            displayName: 'External Partner',
            senderRefs: [{ source: 'slack', ref: 'UEXTGUEST01' }],
          },
        ],
      },
    };
    writeFileSync(profilePath, `${JSON.stringify(customProfileData, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });

    // External party Slack IDs must NEVER be included in internalUserIds
    const compiled = compileProfile(customProfileData);
    expect(extractInternalSlackUserIds(compiled)).toEqual(['UOWNERLIVE1', 'UWORKERINT1']);

    const initRes = await runInit({ configDir: cfgDir, dataDir, profilePath });
    expect(initRes.ok).toBe(true);
    expect(initRes.ledgerVerified).toBe(true);

    const docRes = await runDoctor({ configDir: cfgDir, dataDir });
    expect(docRes.ok).toBe(true);
    expect(docRes.checks.find((c) => c.name === 'profile_file')?.ok).toBe(true);

    // Fail closed on fresh dataDir (no last_good snapshot) if explicit profilePath is missing
    const freshDataDir = makeTmp('sd2-profile-fresh-');
    await expect(
      startSupervisedRuntime({
        dataDir: freshDataDir,
        channelToken: addToken(freshDataDir, 'system:channel').token,
        ownerPartyId: 'owner',
        profilePath: join(cfgDir, 'does-not-exist.yaml'),
        shadowMode: true,
        webEnabled: false,
        webPort: 0,
        approvalChannelIds: ['web:control'],
        enableExternalInbound: false,
      }),
    ).rejects.toThrow(/Failed to load profile/);

    // Live runtime with custom profile accepts Slack approval from bound owner UOWNERLIVE1 and rejects spoofed UOTHER999
    const postedBlocks: Array<{ channel: string; ts: string; blocks?: unknown[]; text?: string }> = [];
    const mockSlack = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const path = (req.url ?? '').split('?')[0] ?? '';
        const raw = Buffer.concat(chunks).toString('utf8');
        const ct = (req.headers['content-type'] ?? '').toLowerCase();
        const body = (ct.startsWith('application/json') ? JSON.parse(raw || '{}') : {}) as {
          channel?: string;
          blocks?: unknown[];
          attachments?: Array<{ color?: string; fallback?: string; blocks?: unknown[] }>;
          text?: string;
        };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (path === '/api/auth.test') {
          res.end(JSON.stringify({ ok: true, user_id: 'UBOTPROF1', bot_id: 'BBOTPROF1', team_id: 'T_TEST' }));
          return;
        }
        if (path === '/api/conversations.info') {
          if (!ct.startsWith('application/x-www-form-urlencoded')) {
            res.end(JSON.stringify({ ok: false, error: 'channel_not_found' }));
            return;
          }
          const ch = new URLSearchParams(raw).get('channel') ?? 'CLIVETEST1';
          if (ch === 'DIMOWNER1') {
            res.end(JSON.stringify({ ok: true, channel: { id: ch, is_im: true, user: 'UOWNERLIVE1', is_ext_shared: false } }));
            return;
          }
          if (ch === 'DIMGUEST1') {
            res.end(JSON.stringify({ ok: true, channel: { id: ch, is_im: true, user: 'UEXTGUEST01', is_ext_shared: false } }));
            return;
          }
          if (ch === 'CLIVETEST1') {
            res.end(JSON.stringify({ ok: true, channel: { id: ch, is_ext_shared: true, num_members: 4 } }));
            return;
          }
          res.end(JSON.stringify({ ok: true, channel: { id: ch, is_ext_shared: false, num_members: 4 } }));
          return;
        }
        if (path === '/api/chat.postMessage') {
          const ts = `1750000100.00000${String(postedBlocks.length + 1)}`;
          const effectiveBlocks =
            body.blocks ??
            (Array.isArray(body.attachments)
              ? body.attachments.flatMap((a) => (Array.isArray(a.blocks) ? a.blocks : []))
              : undefined);
          const attachmentFallback = Array.isArray(body.attachments)
            ? body.attachments
                .map((a) => (typeof a.fallback === 'string' ? a.fallback : ''))
                .filter((s) => s.length > 0)
                .join('\n')
            : '';
          const effectiveText =
            typeof body.text === 'string' && body.text.length > 0
              ? body.text
              : attachmentFallback.length > 0
                ? attachmentFallback
                : body.text;
          const entry: { channel: string; ts: string; blocks?: unknown[]; text?: string } = {
            channel: body.channel ?? 'CLIVETEST1',
            ts,
            ...(effectiveBlocks !== undefined ? { blocks: effectiveBlocks } : {}),
            ...(effectiveText !== undefined ? { text: effectiveText } : {}),
          };
          postedBlocks.push(entry);
          res.end(JSON.stringify({ ok: true, channel: entry.channel, ts }));
          return;
        }
        res.end(JSON.stringify({ ok: true }));
      });
    });
    let mockPort = 0;
    await new Promise<void>((r) => {
      mockSlack.listen(0, '127.0.0.1', () => {
        mockPort = (mockSlack.address() as AddressInfo).port;
        r();
      });
    });

    const prevBot = process.env.SHEEPDOG2_SLACK_BOT_TOKEN;
    process.env.SHEEPDOG2_SLACK_BOT_TOKEN = 'xoxb-profile-e2e-test-123456';

    const chTok = addToken(dataDir, 'system:channel').token;
    const adminTok = addToken(dataDir, 'system:admin').token;
    const workerTok = addToken(dataDir, 'party:worker').token;

    const runtime = await startSupervisedRuntime({
      dataDir,
      channelToken: chTok,
      ownerPartyId: 'owner',
      profilePath,
      shadowMode: false,
      webEnabled: true,
      webPort: 0,
      approvalChannelIds: ['web:control', 'slack:DOWNERDM1'],
      enableExternalInbound: false,
      channelsConfig: {
        slack: {
          enabled: true,
          botTokenRef: 'env:SHEEPDOG2_SLACK_BOT_TOKEN',
          appTokenRef: 'env:SHEEPDOG2_SLACK_APP_TOKEN',
          apiBaseUrl: `http://127.0.0.1:${String(mockPort)}/api`,
        },
      },
    });
    try {
      const adminClient = new SheepdogClient({ dataDir, token: adminTok });
      const chClient = new SheepdogClient({ dataDir, token: chTok });
      const workerClient = new SheepdogClient({ dataDir, token: workerTok });

      for (const cmd of [
        { id: 'prof-item', type: 'item.open', actor: 'system', payload: { itemId: 'item-prof', title: 'Profile Wiring Item', responsible: 'worker' } },
        { id: 'prof-del', type: 'delivery.plan', actor: 'system', payload: { deliveryId: 'del-prof', targetParty: 'worker', itemId: 'item-prof', priority: 'normal', receiptRequired: false } },
        { id: 'prof-disp', type: 'delivery.dispatch', actor: 'system', payload: { deliveryId: 'del-prof', attempt: 1, payloadHash: 'e'.repeat(64), payloadBytes: 12, mode: 'turn', hostSessionRef: 'sess-prof' } },
        { id: 'prof-start', type: 'delivery.start', actor: 'system', payload: { deliveryId: 'del-prof', hostSessionRef: 'sess-prof', evidenceKind: 'host_ack' } },
      ]) {
        const r = await adminClient.submit(cmd);
        expect('outcome' in r && r.outcome).toBe('accepted');
      }
      const ack = await workerClient.submit({
        id: 'prof-ack',
        type: 'delivery.ackRules',
        actor: 'worker',
        expectedRev: 3,
        payload: { deliveryId: 'del-prof', state: 'read' },
      });
      expect('outcome' in ack && ack.outcome).toBe('accepted');

      const ask = await workerClient.saySubmit({
        requestId: 'req-prof-slack-owner',
        deliveryId: 'del-prof',
        sessionId: 'sess-prof',
        kind: 'report',
        summary: 'Slack owner binding test',
        body: 'Verify custom profile binds Slack owner UOWNERLIVE1',
        audience: { channelId: 'slack:CLIVETEST1', channelKind: 'group' },
      });
      expect(ask.status).toBe('pending_approval');

      // Wait for sd2-channels to post the real Slack approval card and capture its Approve button token
      const deadline = Date.now() + 5000;
      let slackApproveTok: string | undefined;
      let slackCardTs: string | undefined;
      while (Date.now() < deadline && slackApproveTok === undefined) {
        for (const msg of postedBlocks) {
          for (const blk of msg.blocks ?? []) {
            if (blk !== null && typeof blk === 'object' && Reflect.get(blk, 'type') === 'actions') {
              const elems: unknown = Reflect.get(blk, 'elements');
              if (Array.isArray(elems)) {
                for (const el of elems) {
                  if (el !== null && typeof el === 'object') {
                    const textObj: unknown = Reflect.get(el, 'text');
                    const label: unknown =
                      textObj !== null && typeof textObj === 'object'
                        ? Reflect.get(textObj, 'text')
                        : undefined;
                    if (typeof label === 'string' && label.toLowerCase().includes('approve')) {
                      const val: unknown = Reflect.get(el, 'value');
                      if (typeof val === 'string') {
                        slackApproveTok = val;
                        slackCardTs = msg.ts;
                      }
                    }
                  }
                }
              }
            }
          }
        }
        if (slackApproveTok === undefined) {
          await new Promise((r) => setTimeout(r, 40));
        }
      }
      expect(slackApproveTok).toBeDefined();
      expect(slackCardTs).toBeDefined();

      // Unbound Slack user must be rejected as forbidden_actor
      const spoofed = await chClient.actionExecute({
        tokenId: slackApproveTok!,
        senderSource: 'slack',
        senderRef: 'UOTHER999',
        externalChannelId: 'DOWNERDM1',
        externalMessageId: slackCardTs!,
      });
      expect(spoofed.outcome).toBe('forbidden_actor');

      // Bound Slack owner UOWNERLIVE1 must succeed and deliver the approved message to CLIVETEST1!
      const approved = await chClient.actionExecute({
        tokenId: slackApproveTok!,
        senderSource: 'slack',
        senderRef: 'UOWNERLIVE1',
        externalChannelId: 'DOWNERDM1',
        externalMessageId: slackCardTs!,
      });
      expect(approved.outcome).toBe('approved');

      const sendDeadline = Date.now() + 5000;
      while (
        Date.now() < sendDeadline &&
        !postedBlocks.some(
          (m) =>
            m.channel === 'CLIVETEST1' &&
            (m.text ?? '').includes('Verify custom profile binds Slack owner UOWNERLIVE1'),
        )
      ) {
        await new Promise((r) => setTimeout(r, 40));
      }
      expect(
        postedBlocks.some(
          (m) =>
            m.channel === 'CLIVETEST1' &&
            (m.text ?? '').includes('Verify custom profile binds Slack owner UOWNERLIVE1'),
        ),
      ).toBe(true);
    } finally {
      await runtime.stop();
      if (prevBot === undefined) delete process.env.SHEEPDOG2_SLACK_BOT_TOKEN;
      else process.env.SHEEPDOG2_SLACK_BOT_TOKEN = prevBot;
      await new Promise<void>((r) => mockSlack.close(() => r()));
    }
  }, 15_000);
});
