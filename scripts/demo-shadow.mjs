#!/usr/bin/env node
/**
 * Isolated `--shadow` interactive workbench demo for Sheepdog 2.0.
 *
 * - Creates a fresh 0700 temp directory (never touches ~/.config/sheepdog,
 *   ~/.local/state/sheepdog, ~/.config/sheepdog2, or real tokens).
 * - Boots the real two-process supervised runtime (`sd2d` + `sd2-channels`) in
 *   strict `--shadow` mode with Slack, Telegram, and Lark registered as
 *   non-networked shadow-blocked plugins (ZERO outbound network calls).
 * - Seeds realistic items, open approval asks (including a >500-char external
 *   report demonstrating truncation protection), and shadow-suppressed Slack/Lark
 *   outbox previews.
 * - Prints a one-time local Web workbench URL (`http://127.0.0.1:<port>/#code=...`)
 *   and cleans up all child processes and temporary files on SIGINT/SIGTERM.
 */
import { chmodSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SCRIPT_DIR, '..');

function parseWebPort(argv) {
  const idx = argv.indexOf('--port');
  if (idx === -1) return 0;
  const raw = argv[idx + 1];
  if (raw === undefined || !/^\d+$/.test(raw)) {
    throw new Error('Usage: node scripts/demo-shadow.mjs [--port <0..65535>]');
  }
  const port = Number(raw);
  if (!Number.isSafeInteger(port) || port < 0 || port > 65535) {
    throw new Error('--port must be an integer between 0 and 65535');
  }
  return port;
}

function assertBuiltArtifacts() {
  const required = [
    join(REPO_ROOT, 'packages/cli/dist/index.js'),
    join(REPO_ROOT, 'packages/client/dist/index.js'),
    join(REPO_ROOT, 'packages/daemon/dist/index.js'),
  ];
  for (const file of required) {
    if (!existsSync(file)) {
      throw new Error(
        `Missing compiled workspace output (${file}). Run "pnpm build" first.`,
      );
    }
  }
}

async function seedDemoScenario(dataDir, channelToken) {
  const clientMod = await import(
    pathToFileURL(join(REPO_ROOT, 'packages/client/dist/index.js')).href
  );
  const daemonMod = await import(
    pathToFileURL(join(REPO_ROOT, 'packages/daemon/dist/index.js')).href
  );
  const { SheepdogClient } = clientMod;
  const { addToken, readTokens } = daemonMod;

  const adminToken = readTokens(dataDir).find(
    (entry) => entry.principal === 'system:admin',
  )?.token;
  if (!adminToken) {
    throw new Error('Missing system:admin token after initialization');
  }
  const workerToken = addToken(dataDir, 'party:worker').token;

  const adminClient = new SheepdogClient({ dataDir, token: adminToken });
  const channelClient = new SheepdogClient({ dataDir, token: channelToken });
  const workerClient = new SheepdogClient({ dataDir, token: workerToken });

  const bootstrapCommands = [
    {
      id: 'demo-party-worker',
      type: 'party.register',
      actor: 'system',
      payload: { partyId: 'worker', kind: 'seat', roles: [] },
    },
    {
      id: 'demo-item-release',
      type: 'item.open',
      actor: 'system',
      payload: {
        itemId: 'item-demo-release',
        title: 'Release v2.4.0 rollout & external changelog',
        responsible: 'worker',
      },
    },
    {
      id: 'demo-item-incident',
      type: 'item.open',
      actor: 'system',
      payload: {
        itemId: 'item-demo-incident',
        title: 'Checkout latency spike triage (p99 > 1.2s)',
        responsible: 'worker',
      },
    },
    {
      id: 'demo-delivery-plan',
      type: 'delivery.plan',
      actor: 'system',
      payload: {
        deliveryId: 'del-demo-1',
        targetParty: 'worker',
        itemId: 'item-demo-release',
        priority: 'normal',
        receiptRequired: false,
      },
    },
    {
      id: 'demo-delivery-dispatch',
      type: 'delivery.dispatch',
      actor: 'system',
      payload: {
        deliveryId: 'del-demo-1',
        attempt: 1,
        payloadHash: 'a'.repeat(64),
        payloadBytes: 42,
        mode: 'turn',
        hostSessionRef: 'sess-demo-1',
      },
    },
    {
      id: 'demo-delivery-start',
      type: 'delivery.start',
      actor: 'system',
      payload: {
        deliveryId: 'del-demo-1',
        hostSessionRef: 'sess-demo-1',
        evidenceKind: 'host_ack',
      },
    },
  ];

  for (const cmd of bootstrapCommands) {
    const res = await adminClient.submit(cmd);
    if (!('outcome' in res) || res.outcome !== 'accepted') {
      throw new Error(`Demo bootstrap command ${cmd.id} failed: ${JSON.stringify(res)}`);
    }
  }

  const ackRes = await workerClient.submit({
    id: 'demo-delivery-ack-rules',
    type: 'delivery.ackRules',
    actor: 'worker',
    expectedRev: 3,
    payload: { deliveryId: 'del-demo-1', state: 'read' },
  });
  if (!('outcome' in ackRes) || ackRes.outcome !== 'accepted') {
    throw new Error(`Demo delivery.ackRules failed: ${JSON.stringify(ackRes)}`);
  }

  const now = Date.now();
  await channelClient.audienceUpsert({
    channelId: 'slack:DDEMOOPS01',
    channelKind: 'dm',
    hasExternalOrg: false,
    memberCount: 2,
    observedAt: now,
    ttlMs: 3_600_000,
  });
  await channelClient.audienceUpsert({
    channelId: 'lark:oc_test_demo_dm',
    channelKind: 'dm',
    hasExternalOrg: false,
    memberCount: 2,
    observedAt: now,
    ttlMs: 3_600_000,
  });

  // 2 allowed internal DM updates -> immediately intercepted & shadow_suppressed
  const shadowSlack = await workerClient.saySubmit({
    requestId: 'req-demo-shadow-slack',
    deliveryId: 'del-demo-1',
    sessionId: 'sess-demo-1',
    kind: 'reply',
    summary: 'Staging smoke verification update (Slack DM)',
    body: 'Staging build v2.4.0-rc3 passed 220 unit/E2E checks and zero-error Playwright smoke. Ready for rollout review.',
    audience: { channelId: 'slack:DDEMOOPS01', channelKind: 'dm' },
  });
  const shadowLark = await workerClient.saySubmit({
    requestId: 'req-demo-shadow-lark',
    deliveryId: 'del-demo-1',
    sessionId: 'sess-demo-1',
    kind: 'reply',
    summary: 'Latency triage snapshot (Lark DM)',
    body: 'Captured checkout p99 trace snapshot: DB read replica lag spiked to 840ms at 14:10 UTC and recovered after pool rebalance.',
    audience: { channelId: 'lark:oc_test_demo_dm', channelKind: 'dm' },
  });
  if (shadowSlack.status !== 'queued' || shadowLark.status !== 'queued') {
    throw new Error(
      `Expected internal demo replies to queue, got slack=${shadowSlack.status}, lark=${shadowLark.status}`,
    );
  }

  // Ask #1: Short external group release announcement (Approve -> queues new shadow_suppressed outbox row live)
  const askShort = await workerClient.saySubmit({
    requestId: 'req-demo-ask-short',
    deliveryId: 'del-demo-1',
    sessionId: 'sess-demo-1',
    kind: 'report',
    summary: 'Post v2.4.0 rollout notice to #release-updates',
    body: 'Release v2.4.0 is queued for the 16:00 UTC window. Expected downtime: 0s. Rollback image digest is pinned and verified.',
    audience: { channelId: 'slack:CDEMOREL01', channelKind: 'group' },
  });

  // Ask #2: >500-char external incident postmortem (triggers truncatedForExternal=true protection)
  const longExternalReport = [
    'External Incident Summary — Checkout API Latency Spike (Resolved)',
    '',
    '1. Impact Window: 14:08 UTC to 14:21 UTC (13 minutes). Approximately 4.2% of checkout requests exceeded the 1.2s p99 latency budget; error rate remained below 0.05%.',
    '2. Root Cause: A burst of batch reconciliation queries saturated connection pool slots on read-replica-02 while an index vacuum was running concurrently.',
    '3. Mitigation: Re-routed reconciliation jobs to the analytics replica, capped batch concurrency to 4 workers, and confirmed p99 latency returned to 185ms across all regions.',
    '4. Follow-up Actions: Adding a dedicated pool alert threshold at 70% utilization and separating batch traffic into an isolated connection group before Friday.',
  ].join('\n');

  const askLong = await workerClient.saySubmit({
    requestId: 'req-demo-ask-long',
    deliveryId: 'del-demo-1',
    sessionId: 'sess-demo-1',
    kind: 'report',
    summary: 'Send >500-char external incident report to Lark partner group',
    body: longExternalReport,
    audience: { channelId: 'lark:oc_test_demo_ext', channelKind: 'group' },
  });

  if (
    askShort.status !== 'pending_approval' ||
    askLong.status !== 'pending_approval'
  ) {
    throw new Error(
      `Expected external demo reports to pause for approval, got short=${askShort.status}, long=${askLong.status}`,
    );
  }

  // Wait briefly for OutboxDispatcher to mark both internal replies shadow_suppressed
  const deadline = Date.now() + 5_000;
  let inspect = await channelClient.outboxInspect({ limit: 30 });
  while (Date.now() < deadline && inspect.counts.shadow_suppressed < 2) {
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 50));
    inspect = await channelClient.outboxInspect({ limit: 30 });
  }

  return {
    openAsks: inspect.pendingAsks.filter((ask) => ask.status === 'open').length,
    shadowSuppressed: inspect.counts.shadow_suppressed,
  };
}

async function main() {
  const webPort = parseWebPort(process.argv.slice(2));
  assertBuiltArtifacts();

  const cliMod = await import(
    pathToFileURL(join(REPO_ROOT, 'packages/cli/dist/index.js')).href
  );
  const daemonMod = await import(
    pathToFileURL(join(REPO_ROOT, 'packages/daemon/dist/index.js')).href
  );
  const { runInit, startSupervisedRuntime, writeCliConfig } = cliMod;
  const { readTokens } = daemonMod;

  const baseDir = mkdtempSync(join(tmpdir(), 'sheepdog2-shadow-demo-'));
  chmodSync(baseDir, 0o700);
  const configDir = join(baseDir, 'config');
  const dataDir = join(baseDir, 'data');

  let runtime = null;
  let cleanedUp = false;

  const cleanup = async () => {
    if (cleanedUp) return;
    cleanedUp = true;
    if (runtime !== null) {
      await runtime.stop().catch(() => undefined);
      runtime = null;
    }
    rmSync(baseDir, { recursive: true, force: true });
  };

  try {
    const initRes = await runInit({ configDir, dataDir });
    const channelsConfig = {
      slack: {
        enabled: true,
        botTokenRef: 'env:SHEEPDOG2_SLACK_BOT_TOKEN',
        appTokenRef: 'env:SHEEPDOG2_SLACK_APP_TOKEN',
      },
      telegram: {
        enabled: true,
        botTokenRef: 'env:SHEEPDOG2_TELEGRAM_BOT_TOKEN',
      },
      lark: {
        enabled: true,
        appIdRef: 'env:SHEEPDOG2_LARK_APP_ID',
        appSecretRef: 'env:SHEEPDOG2_LARK_APP_SECRET',
      },
    };
    writeCliConfig(initRes.configPath, {
      version: 1,
      ownerPartyId: 'owner',
      web: { enabled: true, port: webPort },
      approvalChannels: ['web:control'],
      channels: channelsConfig,
    });

    const channelToken = readTokens(dataDir).find(
      (entry) => entry.principal === 'system:channel',
    )?.token;
    if (!channelToken) {
      throw new Error('Missing system:channel token after initialization');
    }

    runtime = await startSupervisedRuntime({
      dataDir,
      channelToken,
      ownerPartyId: 'owner',
      shadowMode: true,
      webEnabled: true,
      webPort,
      approvalChannelIds: ['web:control'],
      enableExternalInbound: false,
      channelsConfig,
    });

    const seeded = await seedDemoScenario(dataDir, channelToken);

    process.stdout.write(
      [
        '',
        'Sheepdog 2.0 Shadow Demo is running (isolated temp directory, zero external network calls)',
        `  Workbench URL : ${runtime.bootstrapUrl ?? '(unavailable)'}`,
        `  Temp Root     : ${baseDir}`,
        `  Processes     : sd2d (pid ${String(runtime.daemonPid)}) + sd2-channels (pid ${String(runtime.channelsPid)}, epoch ${String(runtime.epoch)})`,
        `  Seeded State  : 2 active items, ${String(seeded.openAsks)} open approval asks (1 >500-char truncated), ${String(seeded.shadowSuppressed)} shadow-suppressed outbox rows`,
        '',
        'Tips:',
        '  - Open the one-time Workbench URL above in your browser within 5 minutes (zero cookies; uses sessionStorage Bearer auth).',
        '  - Try Approve / Deny in Approvals, hover row menus (...), switch to Outbox to inspect SHADOW previews, or toggle Light/Dark mode.',
        '  - Press Ctrl+C to shut down cleanly and delete all temporary demo files.',
        '',
      ].join('\n'),
    );

    const exitCode = await new Promise((resolveExit) => {
      let stopping = false;
      const onSignal = () => {
        if (stopping) return;
        stopping = true;
        process.removeListener('SIGINT', onSignal);
        process.removeListener('SIGTERM', onSignal);
        void cleanup().finally(() => resolveExit(0));
      };
      process.on('SIGINT', onSignal);
      process.on('SIGTERM', onSignal);
      void runtime.unexpectedExit.then((code) => {
        if (!stopping) {
          stopping = true;
          process.removeListener('SIGINT', onSignal);
          process.removeListener('SIGTERM', onSignal);
          void cleanup().finally(() => resolveExit(code));
        }
      });
    });

    process.exitCode = exitCode;
  } catch (err) {
    await cleanup();
    process.stderr.write(
      `demo-shadow error: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    process.exitCode = 1;
  }
}

void main();
