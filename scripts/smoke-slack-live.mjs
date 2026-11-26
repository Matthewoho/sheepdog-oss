#!/usr/bin/env node
/**
 * Isolated LIVE Slack Socket Mode + Block Kit approval smoke runner for Sheepdog 2.0.
 *
 * Safety invariants:
 * - Reads tokens strictly from environment variables (NEVER CLI argv, NEVER written to disk).
 * - Creates a fresh isolated 0700 temp directory; never touches ~/.config/sheepdog,
 *   ~/.local/state/sheepdog, ~/.config/sheepdog2, or ~/.local/share/sheepdog2.
 * - Redacts bot/app tokens from all error output via SecretRedactor.
 * - Cleans up both child processes (`sd2-channels` before `sd2d`) and the temp directory on exit.
 *
 * Required environment variables:
 *   SHEEPDOG2_SLACK_BOT_TOKEN      xoxb-... Bot User OAuth Token
 *   SHEEPDOG2_SLACK_APP_TOKEN      xapp-... App-Level Socket Mode Token (connections:write)
 *   SHEEPDOG2_SLACK_TEST_CHANNEL   Slack channel ID (C..., G..., or D...) where bot is invited
 *   SHEEPDOG2_SLACK_OWNER_USER_ID  Your Slack member ID (U... or W...) authorized to Approve/Deny
 *
 * Optional environment variables:
 *   SHEEPDOG2_SLACK_API_BASE_URL   Override Slack API base URL (used for local mock testing)
 *   SHEEPDOG2_SMOKE_WEB_PORT       Local Web workbench port on 127.0.0.1 (default: 0)
 */
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SCRIPT_DIR, '..');

function assertBuiltArtifacts() {
  const required = [
    join(REPO_ROOT, 'packages/cli/dist/index.js'),
    join(REPO_ROOT, 'packages/client/dist/index.js'),
    join(REPO_ROOT, 'packages/daemon/dist/index.js'),
    join(REPO_ROOT, 'packages/profile/dist/index.js'),
    join(REPO_ROOT, 'packages/channel/dist/runtime/index.js'),
    join(REPO_ROOT, 'packages/channel-slack/dist/index.js'),
  ];
  for (const file of required) {
    if (!existsSync(file)) {
      throw new Error(`Missing compiled workspace output (${file}). Run "pnpm build" first.`);
    }
  }
}

function readRequiredEnv() {
  const botToken = (process.env.SHEEPDOG2_SLACK_BOT_TOKEN ?? '').trim();
  const appToken = (process.env.SHEEPDOG2_SLACK_APP_TOKEN ?? '').trim();
  const rawChannel = (process.env.SHEEPDOG2_SLACK_TEST_CHANNEL ?? '').trim();
  const rawOwnerDm = (process.env.SHEEPDOG2_SLACK_OWNER_DM_CHANNEL ?? '').trim();
  const ownerUserId = (process.env.SHEEPDOG2_SLACK_OWNER_USER_ID ?? '').trim();
  const apiBaseUrl = (process.env.SHEEPDOG2_SLACK_API_BASE_URL ?? '').trim() || undefined;
  const rawPort = (process.env.SHEEPDOG2_SMOKE_WEB_PORT ?? '0').trim();

  const missing = [];
  if (!botToken) missing.push('SHEEPDOG2_SLACK_BOT_TOKEN');
  if (!appToken) missing.push('SHEEPDOG2_SLACK_APP_TOKEN');
  if (!rawChannel) missing.push('SHEEPDOG2_SLACK_TEST_CHANNEL');
  if (!ownerUserId) missing.push('SHEEPDOG2_SLACK_OWNER_USER_ID');

  if (missing.length > 0) {
    throw new Error(
      [
        `Missing required environment variable(s): ${missing.join(', ')}`,
        'Create a Slack App with examples/slack-app-manifest.yaml, export the 4 variables, and re-run.',
      ].join('\n'),
    );
  }

  const channelId = rawChannel.startsWith('slack:') ? rawChannel.slice(6) : rawChannel;
  if (!/^[CDG][A-Z0-9]{4,32}$/.test(channelId)) {
    throw new Error(
      `Invalid SHEEPDOG2_SLACK_TEST_CHANNEL '${rawChannel}': expected a Slack channel ID starting with C, D, or G.`,
    );
  }
  if (!/^[UW][A-Z0-9]{4,32}$/.test(ownerUserId)) {
    throw new Error(
      `Invalid SHEEPDOG2_SLACK_OWNER_USER_ID '${ownerUserId}': expected a Slack user ID starting with U or W.`,
    );
  }
  if (!/^\d+$/.test(rawPort)) {
    throw new Error(`Invalid SHEEPDOG2_SMOKE_WEB_PORT '${rawPort}': expected integer 0..65535.`);
  }
  const webPort = Number(rawPort);
  if (!Number.isSafeInteger(webPort) || webPort < 0 || webPort > 65535) {
    throw new Error(`Invalid SHEEPDOG2_SMOKE_WEB_PORT '${rawPort}': expected integer 0..65535.`);
  }

  const ownerDmOverride = rawOwnerDm.startsWith('slack:') ? rawOwnerDm.slice(6) : rawOwnerDm;
  if (ownerDmOverride && !/^D[A-Z0-9]{4,32}$/.test(ownerDmOverride)) {
    throw new Error(
      `Invalid SHEEPDOG2_SLACK_OWNER_DM_CHANNEL '${rawOwnerDm}': expected a Slack DM channel ID starting with D.`,
    );
  }

  return {
    botToken,
    appToken,
    externalChannelId: channelId,
    canonicalChannelId: `slack:${channelId}`,
    channelKind: channelId.startsWith('D') ? 'dm' : 'group',
    ownerDmOverride: ownerDmOverride || undefined,
    ownerUserId,
    apiBaseUrl,
    webPort,
  };
}

async function resolveOwnerDmChannelId(envCfg, redactor) {
  if (envCfg.ownerDmOverride) return envCfg.ownerDmOverride;
  if (envCfg.externalChannelId.startsWith('D')) return envCfg.externalChannelId;
  const apiBase = (envCfg.apiBaseUrl ?? 'https://slack.com/api').replace(/\/+$/, '');
  const res = await fetch(`${apiBase}/conversations.open`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${envCfg.botToken}`,
      'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8',
    },
    body: new URLSearchParams({ users: envCfg.ownerUserId }).toString(),
  });
  const data = await res.json();
  const chId = data?.channel?.id;
  if (!data?.ok || typeof chId !== 'string' || !/^D[A-Z0-9]{4,32}$/.test(chId)) {
    const errCode = typeof data?.error === 'string' ? data.error : `http_${String(res.status)}`;
    const extra = data?.needed ? ` (needed=${String(data.needed)}, provided=${String(data.provided ?? '')})` : '';
    throw new Error(
      `Slack conversations.open failed for owner '${envCfg.ownerUserId}': ${redactor.redact(errCode)}${extra}. ` +
        'Ensure bot scope "im:write" is granted (see examples/slack-app-manifest.yaml) or pass SHEEPDOG2_SLACK_OWNER_DM_CHANNEL=D...',
    );
  }
  return chId;
}

async function diagnoseConversationsInfoFailure(envCfg, redactor) {
  try {
    const apiBase = (envCfg.apiBaseUrl ?? 'https://slack.com/api').replace(/\/+$/, '');
    const res = await fetch(`${apiBase}/conversations.info`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${envCfg.botToken}`,
        'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8',
      },
      body: new URLSearchParams({
        channel: envCfg.externalChannelId,
        include_num_members: 'true',
      }).toString(),
    });
    const data = await res.json();
    const errCode = typeof data?.error === 'string' ? data.error : `http_${String(res.status)}`;
    const extra = data?.needed ? `, needed=${String(data.needed)}, provided=${String(data.provided ?? '')}` : '';
    return `slack_error=${redactor.redact(errCode)}${extra}`;
  } catch (err) {
    return `network_error=${redactor.redact(err instanceof Error ? err.message : String(err))}`;
  }
}

async function main() {
  assertBuiltArtifacts();
  const envCfg = readRequiredEnv();

  const cliMod = await import(pathToFileURL(join(REPO_ROOT, 'packages/cli/dist/index.js')).href);
  const clientMod = await import(pathToFileURL(join(REPO_ROOT, 'packages/client/dist/index.js')).href);
  const daemonMod = await import(pathToFileURL(join(REPO_ROOT, 'packages/daemon/dist/index.js')).href);
  const profileMod = await import(pathToFileURL(join(REPO_ROOT, 'packages/profile/dist/index.js')).href);
  const kernelMod = await import(pathToFileURL(join(REPO_ROOT, 'packages/kernel/dist/index.js')).href);
  const chRuntimeMod = await import(
    pathToFileURL(join(REPO_ROOT, 'packages/channel/dist/runtime/index.js')).href
  );
  const slackMod = await import(
    pathToFileURL(join(REPO_ROOT, 'packages/channel-slack/dist/index.js')).href
  );

  const { runInit, runDoctor, startSupervisedRuntime, writeCliConfig } = cliMod;
  const { SheepdogClient } = clientMod;
  const { addToken, readTokens } = daemonMod;
  const { STARTER_PROFILE_DATA } = profileMod;
  const { StateSchema, listSignalIds } = kernelMod;
  const { SecretRedactor } = chRuntimeMod;
  const { createSlackChannelPlugin } = slackMod;

  const redactor = new SecretRedactor([envCfg.botToken, envCfg.appToken]);

  // Step 1: Preflight auth.test + conversations.info BEFORE spawning workers
  const preflightPlugin = createSlackChannelPlugin({
    botToken: envCfg.botToken,
    appToken: envCfg.appToken,
    internalUserIds: [envCfg.ownerUserId],
    ...(envCfg.apiBaseUrl !== undefined ? { apiBaseUrl: envCfg.apiBaseUrl } : {}),
    redactor,
  });

  const probe = await preflightPlugin.probe();
  if (!probe.ok) {
    throw new Error(`Slack auth.test preflight failed: ${redactor.redact(probe.details)}`);
  }
  const audience = await preflightPlugin.fetchAudience(envCfg.canonicalChannelId);
  if (audience === null) {
    const diag = await diagnoseConversationsInfoFailure(envCfg, redactor);
    throw new Error(
      `Slack conversations.info failed for ${envCfg.canonicalChannelId} (${diag}). ` +
        'If this is a private channel, invite the bot first (/invite @Sheepdog). If missing_scope, reinstall the app after updating scopes.',
    );
  }
  const ownerDmId = await resolveOwnerDmChannelId(envCfg, redactor);
  const ownerDmCanonical = `slack:${ownerDmId}`;

  const baseDir = mkdtempSync(join(tmpdir(), 'sheepdog2-slack-smoke-'));
  chmodSync(baseDir, 0o700);
  const configDir = join(baseDir, 'config');
  const dataDir = join(baseDir, 'data');
  const profilePath = join(baseDir, 'profile.json');

  let runtime = null;
  let pollTimer = null;
  let cleanedUp = false;

  const cleanup = async () => {
    if (cleanedUp) return;
    cleanedUp = true;
    if (pollTimer !== null) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    if (runtime !== null) {
      await runtime.stop().catch(() => undefined);
      runtime = null;
    }
    rmSync(baseDir, { recursive: true, force: true });
  };

  try {
    // Write isolated temporary profile binding ownerPartyId -> ownerUserId (zero secrets!)
    const smokeProfile = {
      ...STARTER_PROFILE_DATA,
      lexicon: {
        ...STARTER_PROFILE_DATA.lexicon,
        parties: [
          {
            id: 'owner',
            kind: 'seat',
            roles: ['owner'],
            displayName: 'Owner',
            senderRefs: [{ source: 'slack', ref: envCfg.ownerUserId }],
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
            displayName: 'Smoke Worker',
          },
        ],
      },
    };
    writeFileSync(profilePath, `${JSON.stringify(smokeProfile, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });

    const initRes = await runInit({ configDir, dataDir, profilePath });
    const channelsConfig = {
      slack: {
        enabled: true,
        botTokenRef: 'env:SHEEPDOG2_SLACK_BOT_TOKEN',
        appTokenRef: 'env:SHEEPDOG2_SLACK_APP_TOKEN',
        ...(envCfg.apiBaseUrl !== undefined ? { apiBaseUrl: envCfg.apiBaseUrl } : {}),
      },
    };
    writeCliConfig(initRes.configPath, {
      version: 1,
      ownerPartyId: 'owner',
      profilePath,
      web: { enabled: true, port: envCfg.webPort },
      approvalChannels: ['web:control', ownerDmCanonical],
      channels: channelsConfig,
    });

    const doctorRes = await runDoctor({ configDir, dataDir });
    if (!doctorRes.ok) {
      const failed = doctorRes.checks.filter((c) => !c.ok).map((c) => `${c.name}: ${c.detail}`);
      throw new Error(`sd2 doctor preflight failed: ${failed.join('; ')}`);
    }

    const channelToken = readTokens(dataDir).find((t) => t.principal === 'system:channel')?.token;
    const adminToken = readTokens(dataDir).find((t) => t.principal === 'system:admin')?.token;
    if (!channelToken || !adminToken) {
      throw new Error('Missing system tokens after runInit');
    }
    const workerToken = addToken(dataDir, 'party:worker').token;

    runtime = await startSupervisedRuntime({
      dataDir,
      channelToken,
      ownerPartyId: 'owner',
      profilePath,
      shadowMode: false,
      webEnabled: true,
      webPort: envCfg.webPort,
      approvalChannelIds: ['web:control', ownerDmCanonical],
      enableExternalInbound: true,
      channelsConfig,
    });

    const adminClient = new SheepdogClient({ dataDir, token: adminToken });
    const channelClient = new SheepdogClient({ dataDir, token: channelToken });
    const workerClient = new SheepdogClient({ dataDir, token: workerToken });

    // Seed live worker delivery + fresh audience snapshot
    for (const cmd of [
      {
        id: 'smoke-item-1',
        type: 'item.open',
        actor: 'system',
        payload: {
          itemId: 'item-slack-smoke',
          title: 'Slack Socket Mode Live Verification',
          responsible: 'worker',
        },
      },
      {
        id: 'smoke-del-1',
        type: 'delivery.plan',
        actor: 'system',
        payload: {
          deliveryId: 'del-slack-smoke',
          targetParty: 'worker',
          itemId: 'item-slack-smoke',
          priority: 'normal',
          receiptRequired: false,
        },
      },
      {
        id: 'smoke-disp-1',
        type: 'delivery.dispatch',
        actor: 'system',
        payload: {
          deliveryId: 'del-slack-smoke',
          attempt: 1,
          payloadHash: 'b'.repeat(64),
          payloadBytes: 24,
          mode: 'turn',
          hostSessionRef: 'sess-slack-smoke',
        },
      },
      {
        id: 'smoke-start-1',
        type: 'delivery.start',
        actor: 'system',
        payload: {
          deliveryId: 'del-slack-smoke',
          hostSessionRef: 'sess-slack-smoke',
          evidenceKind: 'host_ack',
        },
      },
    ]) {
      const res = await adminClient.submit(cmd);
      if (!('outcome' in res) || res.outcome !== 'accepted') {
        throw new Error(`Bootstrap ${cmd.id} failed: ${JSON.stringify(res)}`);
      }
    }
    const ack = await workerClient.submit({
      id: 'smoke-ack-rules',
      type: 'delivery.ackRules',
      actor: 'worker',
      expectedRev: 3,
      payload: { deliveryId: 'del-slack-smoke', state: 'read' },
    });
    if (!('outcome' in ack) || ack.outcome !== 'accepted') {
      throw new Error(`delivery.ackRules failed: ${JSON.stringify(ack)}`);
    }

    // Use a conservatively external test audience (report requires approval regardless of DM/group)
    await channelClient.audienceUpsert(audience);

    // Card #1: Short message with commitsForOwner=true -> requires owner approval even in a small internal test channel!
    const askShort = await workerClient.saySubmit({
      requestId: 'req-slack-smoke-short',
      deliveryId: 'del-slack-smoke',
      sessionId: 'sess-slack-smoke',
      kind: 'report',
      summary: 'Slack live smoke #1 (short card: click Approve or Deny in Slack)',
      body: 'Sheepdog 2.0 Slack live smoke test: clicking Approve on the Slack card should update the card in place and post this message back to the test channel.',
      audience: { channelId: envCfg.canonicalChannelId, channelKind: audience.channelKind },
      commitsForOwner: true,
    });

    // Card #2: >500-char report -> Slack card strips Approve (Deny only); approve full text in Web workbench!
    const longBody = [
      'Sheepdog 2.0 Slack Live Smoke #2 — >500-Character Truncation Guard Verification',
      '',
      '1. Why Approve is omitted on Slack: outbound payloads exceeding 500 characters disable one-click approval on external chat cards so owners never blind-approve truncated text.',
      '2. Expected Slack behavior: this approval card displays a truncated preview with Deny only (no Approve button).',
      '3. Expected Web behavior: opening the local Web workbench URL shows the complete untruncated body with Approve enabled.',
      '4. Verification proof: approving this request in the local Web workbench delivers the full message to Slack and updates the Slack card in place.',
    ].join('\n');
    const askLong = await workerClient.saySubmit({
      requestId: 'req-slack-smoke-long',
      deliveryId: 'del-slack-smoke',
      sessionId: 'sess-slack-smoke',
      kind: 'report',
      summary: 'Slack live smoke #2 (>500-char card: Approve disabled in Slack, open Web)',
      body: longBody,
      audience: { channelId: envCfg.canonicalChannelId, channelKind: audience.channelKind },
      commitsForOwner: true,
    });

    if (askShort.status !== 'pending_approval' || askLong.status !== 'pending_approval') {
      throw new Error(
        `Expected pending_approval asks, got short=${askShort.status}, long=${askLong.status}`,
      );
    }

    process.stdout.write(
      [
        '',
        'Sheepdog 2.0 LIVE Slack Smoke is running (isolated temp dir; zero impact on live v1)',
        `  Slack Bot     : ${probe.details}`,
        `  Approval DM   : ${ownerDmCanonical} (private owner DM — approval cards NEVER post to group channels)`,
        `  Target Channel: ${envCfg.canonicalChannelId} (kind=${audience.channelKind}, members=${String(audience.memberCount)}, external=${String(audience.hasExternalOrg)})`,
        `  Owner Binding : owner -> slack:${envCfg.ownerUserId}`,
        `  Workbench URL : ${runtime.bootstrapUrl ?? '(unavailable)'}`,
        `  Temp Root     : ${baseDir}`,
        `  Processes     : sd2d (pid ${String(runtime.daemonPid)}) + sd2-channels (pid ${String(runtime.channelsPid)}, epoch ${String(runtime.epoch)})`,
        '',
        'Live test checklist (watch this terminal for real-time confirmation):',
        `  1. Open your private DM with @Sheepdog (${ownerDmCanonical}): 2 Block Kit approval cards should arrive immediately.`,
        `  2. Send any text message in ${envCfg.canonicalChannelId} or your DM -> verify [INBOUND] signal ingestion below.`,
        `  3. Click Approve (or Deny) on Card #1 in your DM -> verify in-place card update + approved message posted to ${envCfg.canonicalChannelId}.`,
        '  4. Confirm Card #2 (>500 chars) has NO Approve button in Slack, then open the Workbench URL above to review full text and Approve.',
        '  5. Press Ctrl+C when finished to shut down cleanly and remove all temporary files.',
        '',
      ].join('\n'),
    );

    const seenSignals = new Set();
    const seenAskStatuses = new Map();
    const seenSentOutbox = new Set();

    const pollOnce = async () => {
      const [stateRes, insp] = await Promise.all([
        channelClient.queryState(),
        channelClient.outboxInspect({ limit: 50 }),
      ]);
      const parsedState = StateSchema.safeParse(stateRes.state);
      if (parsedState.success) {
        for (const sigId of listSignalIds(parsedState.data)) {
          if (!seenSignals.has(sigId)) {
            seenSignals.add(sigId);
            process.stdout.write(`[INBOUND] signal recorded in ledger: ${sigId}\n`);
          }
        }
      }
      for (const ask of insp.pendingAsks) {
        const prev = seenAskStatuses.get(ask.askRef);
        if (prev !== ask.status) {
          seenAskStatuses.set(ask.askRef, ask.status);
          if (prev !== undefined) {
            process.stdout.write(
              `[APPROVAL] ${ask.askRef} -> ${ask.status} (${ask.resolutionSummary ?? ''})\n`,
            );
          }
        }
      }
      for (const row of insp.entries) {
        if (
          row.status === 'sent' &&
          (row.channelId === envCfg.canonicalChannelId || row.channelId === ownerDmCanonical) &&
          !seenSentOutbox.has(row.outboxId)
        ) {
          seenSentOutbox.add(row.outboxId);
          process.stdout.write(
            `[OUTBOX SENT] ${row.outboxId} (${row.kind}) -> ${row.channelId} ts=${row.externalMessageId ?? 'n/a'}\n`,
          );
        }
      }
    };

    await pollOnce();
    pollTimer = setInterval(() => {
      void pollOnce().catch(() => undefined);
    }, 1_000);
    pollTimer.unref();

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
      `smoke-slack-live error: ${redactor.redact(err instanceof Error ? err.message : String(err))}\n`,
    );
    process.exitCode = 1;
  }
}

void main();
