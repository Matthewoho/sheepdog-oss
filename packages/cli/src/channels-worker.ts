import { randomUUID } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import {
  normalizeSheepdogLocale,
  type ChannelInboundSink,
  type ChannelPlatform,
  type ChannelPlugin,
  type SheepdogLocale,
} from '@sheepdog/channel';
import {
  ActionCallbackRouter,
  ChannelInboundSpool,
  ChannelRegistry,
  OutboxDispatcher,
  SecretRedactor,
  createShadowBlockedPlugin,
  drainSpoolBatch,
} from '@sheepdog/channel/runtime';
import {
  LARK_CAPABILITIES,
  createLarkChannelPlugin,
  createLarkCliUserTransport,
} from '@sheepdog/channel-lark';
import {
  SLACK_CAPABILITIES,
  createSlackChannelPlugin,
  type SlackChannelPlugin,
} from '@sheepdog/channel-slack';
import { TELEGRAM_CAPABILITIES, createTelegramChannelPlugin } from '@sheepdog/channel-telegram';
import {
  createWebChannelPlugin,
  startWebServer,
  type WebItemSummaryView,
  type WebOutboxItemView,
  type WebServerHandle,
  type WebWorkbenchBackend,
} from '@sheepdog/channel-web';
import { SheepdogClient } from '@sheepdog/client';
import { StateSchema, itemProgress, listItems } from '@sheepdog/kernel';
import { CliConfigSchema, type CliConfig } from './config.js';

interface ChannelsWorkerBootstrap {
  readonly dataDir: string;
  readonly channelToken: string;
  readonly ownerPartyId: string;
  readonly locale?: SheepdogLocale;
  readonly shadowMode: boolean;
  readonly webEnabled: boolean;
  readonly webPort: number;
  readonly enableExternalInbound: boolean;
  readonly channelsConfig: CliConfig['channels'];
  readonly slackInternalUserIds: readonly string[];
}

function parseBootstrap(raw: string): ChannelsWorkerBootstrap {
  const parsed: unknown = JSON.parse(raw);
  if (parsed === null || typeof parsed !== 'object') {
    throw new Error('Invalid channels worker bootstrap payload');
  }
  const dataDir: unknown = Reflect.get(parsed, 'dataDir');
  const channelToken: unknown = Reflect.get(parsed, 'channelToken');
  const ownerPartyId: unknown = Reflect.get(parsed, 'ownerPartyId');
  const localeVal: unknown = Reflect.get(parsed, 'locale');
  const shadowMode: unknown = Reflect.get(parsed, 'shadowMode');
  const webEnabled: unknown = Reflect.get(parsed, 'webEnabled');
  const webPort: unknown = Reflect.get(parsed, 'webPort');
  const enableExternalInbound: unknown = Reflect.get(parsed, 'enableExternalInbound');
  const rawChannels: unknown = Reflect.get(parsed, 'channelsConfig');
  const rawInternalSlack: unknown = Reflect.get(parsed, 'slackInternalUserIds');

  if (
    typeof dataDir !== 'string' ||
    typeof channelToken !== 'string' ||
    typeof ownerPartyId !== 'string' ||
    typeof shadowMode !== 'boolean' ||
    typeof webEnabled !== 'boolean' ||
    typeof webPort !== 'number' ||
    typeof enableExternalInbound !== 'boolean'
  ) {
    throw new Error('Missing required fields in channels worker bootstrap');
  }

  const parsedCfg = CliConfigSchema.shape.channels.parse(rawChannels ?? {});
  const slackInternalUserIds = Array.isArray(rawInternalSlack)
    ? rawInternalSlack.filter((s): s is string => typeof s === 'string' && s.length > 0)
    : [];
  const locale =
    localeVal === 'en' || localeVal === 'zh-CN' ? localeVal : undefined;
  return {
    dataDir,
    channelToken,
    ownerPartyId,
    ...(locale !== undefined ? { locale } : {}),
    shadowMode,
    webEnabled,
    webPort,
    enableExternalInbound,
    channelsConfig: parsedCfg,
    slackInternalUserIds,
  };
}

function resolveEnvRef(ref: string | undefined, redactor: SecretRedactor): string | undefined {
  if (ref === undefined || !ref.startsWith('env:')) return undefined;
  const varName = ref.slice(4);
  const val = process.env[varName];
  if (val !== undefined && val.length > 0) {
    redactor.register(val);
    return val;
  }
  return undefined;
}

function extractBodyText(payloadJson: string): string {
  try {
    const parsed: unknown = JSON.parse(payloadJson);
    if (parsed !== null && typeof parsed === 'object') {
      const body: unknown = Reflect.get(parsed, 'body');
      if (typeof body === 'string') return body;
    }
  } catch {
    // fallback to raw json
  }
  return payloadJson;
}

function extractItemsFromKernelState(rawState: unknown): readonly WebItemSummaryView[] {
  const parsed = StateSchema.safeParse(rawState);
  if (!parsed.success) {
    return [];
  }
  const state = parsed.data;
  const out: WebItemSummaryView[] = listItems(state).map((item) => {
    const progress = itemProgress(state, item.id);
    return {
      id: item.id,
      title: item.title,
      phase: progress.phase,
      stopped: item.stop !== undefined,
      openObligations: progress.openObligations.length,
      updatedAt: item.lastActivityAt,
    };
  });
  out.sort((a, b) => b.updatedAt - a.updatedAt);
  return out;
}

/**
 * Isolated `sd2-channels` worker child process (Process #2 in two-process supervision).
 * - Holds ONLY the least-privilege `system:channel` token received via stdin (NEVER argv).
 * - Never opens `ledger.db` or `outbox.db` directly: Web workbench is 100% RPC-backed.
 * - Under `--shadow`, external channels NEVER instantiate live outbound send transports
 *   (replaced by `createShadowBlockedPlugin`), and external inbound stays OFF by default.
 * - Acquires exclusive lock on `channel-spool.db` and self-terminates cleanly on stdin EOF
 *   or on competing-consumer detection (Slack `num_connections > 1` / Telegram `409`/webhook).
 */
const DEFAULT_AUDIENCE_TTL_MS = 300_000;
const HUB_REVERIFY_INTERVAL_MS = Math.max(60_000, Math.floor(DEFAULT_AUDIENCE_TTL_MS * 0.6));

function parseStoredStringArrayCursor(raw: string | null): readonly string[] {
  if (raw === null || raw.trim().length === 0) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === 'string' && item.length > 0);
  } catch {
    return [];
  }
}

async function main(): Promise<void> {
  const rootAc = new AbortController();
  let spool: ChannelInboundSpool | null = null;
  let dispatcher: OutboxDispatcher | null = null;
  let webServer: WebServerHandle | null = null;
  const startedInboundPlugins: ChannelPlugin[] = [];
  let spoolDrainTimer: NodeJS.Timeout | null = null;
  let hubRefreshTimer: NodeJS.Timeout | null = null;
  let stopping = false;

  const shutdown = async (exitCode: number): Promise<void> => {
    if (stopping) return;
    stopping = true;
    rootAc.abort();
    if (spoolDrainTimer !== null) {
      clearInterval(spoolDrainTimer);
      spoolDrainTimer = null;
    }
    if (hubRefreshTimer !== null) {
      clearInterval(hubRefreshTimer);
      hubRefreshTimer = null;
    }
    try {
      // Stage 1: stop all external inbound listeners & web server first so no new work enters
      for (const plugin of startedInboundPlugins) {
        if (plugin.stopInbound !== undefined) {
          await plugin.stopInbound().catch(() => undefined);
        }
      }
      startedInboundPlugins.length = 0;
      if (webServer !== null) {
        await webServer.stop();
        webServer = null;
      }
      // Stage 2: drain & ack all in-flight outbox sends cleanly
      if (dispatcher !== null) {
        await dispatcher.stop();
        dispatcher = null;
      }
      if (spool !== null) {
        spool.close();
        spool = null;
      }
    } catch {
      exitCode = 1;
    }
    process.exit(exitCode);
  };

  process.on('SIGTERM', () => {
    void shutdown(0);
  });
  process.on('SIGINT', () => {
    void shutdown(0);
  });

  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  let booted = false;

  rl.on('close', () => {
    // Parent supervisor died (including kill -9) -> clean orphan self-termination!
    void shutdown(0);
  });

  for await (const line of rl) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    if (!booted) {
      booted = true;
      try {
        const cfg = parseBootstrap(trimmed);
        const redactor = new SecretRedactor([cfg.channelToken]);
        spool = new ChannelInboundSpool({ dataDir: cfg.dataDir });
        const client = new SheepdogClient({
          dataDir: cfg.dataDir,
          token: cfg.channelToken,
        });

        const registry = new ChannelRegistry();
        const webPlugin = createWebChannelPlugin(() => {
          webServer?.notifyChange('outbox');
        });
        registry.register(webPlugin);

        const externalInboundCandidates: ChannelPlugin[] = [];
        const shadowPlatforms = new Set<string>();
        let slackPluginRef: SlackChannelPlugin | null = null;
        const resolvedOwnerBotDmChannelIds: string[] = [];
        const periodicHubChannels: string[] = [];
        const refreshingHubChannels = new Set<string>();
        const effectiveLocale = normalizeSheepdogLocale(cfg.locale);
        let larkHasBotCreds = false;
        let larkInboundMode: 'dual' | 'bot_ws_only' | 'user_poll_shadow' = 'bot_ws_only';

        const safeRefreshHubAudience = async (hubCh: string): Promise<void> => {
          if (refreshingHubChannels.has(hubCh)) return;
          refreshingHubChannels.add(hubCh);
          try {
            await registry.refreshAudience(hubCh, client, rootAc.signal);
          } finally {
            refreshingHubChannels.delete(hubCh);
          }
        };

        // Register enabled external channels (Shadow mode uses non-networked blocked plugins!)
        const slackCfg = cfg.channelsConfig.slack;
        if (slackCfg?.enabled === true) {
          if (cfg.shadowMode) {
            registry.register(createShadowBlockedPlugin('slack', SLACK_CAPABILITIES));
          } else {
            const botToken = resolveEnvRef(slackCfg.botTokenRef, redactor);
            const userToken = resolveEnvRef(slackCfg.userTokenRef, redactor);
            const appToken = resolveEnvRef(slackCfg.appTokenRef, redactor);
            const signingSecret = resolveEnvRef(slackCfg.signingSecretRef, redactor);
            if (botToken !== undefined) {
              const spoolCursorRef = spool;
              const plugin = createSlackChannelPlugin({
                botToken,
                ...(userToken !== undefined ? { userToken } : {}),
                ...(appToken !== undefined ? { appToken } : {}),
                ...(signingSecret !== undefined ? { signingSecret } : {}),
                ...(slackCfg.ownerUserId !== undefined ? { ownerUserId: slackCfg.ownerUserId } : {}),
                ...(slackCfg.hubChannelId !== undefined
                  ? { hubChannelId: slackCfg.hubChannelId }
                  : {}),
                mediaDir: slackCfg.mediaDir ?? join(homedir(), '.cache', 'sheepdog-media'),
                ...(slackCfg.apiBaseUrl !== undefined ? { apiBaseUrl: slackCfg.apiBaseUrl } : {}),
                locale: effectiveLocale,
                ...(cfg.slackInternalUserIds.length > 0
                  ? { internalUserIds: cfg.slackInternalUserIds }
                  : {}),
                getWatermark: () => spoolCursorRef.getCursor('slack:watermark'),
                setWatermark: (ts: string) => spoolCursorRef.setCursor('slack:watermark', ts),
                onMediaDownloaded: (signalId, attachment) => {
                  try {
                    const mediaIndexPath = join(cfg.dataDir, 'media-attachments.jsonl');
                    appendFileSync(
                      mediaIndexPath,
                      `${JSON.stringify({ signalId, attachment, at: Date.now() })}\n`,
                      { encoding: 'utf8', mode: 0o600 },
                    );
                  } catch (err) {
                    process.stderr.write(
                      `${JSON.stringify({ level: 'warn', event: 'media_index_write_failed', signalId, error: redactor.redact(err instanceof Error ? err.message : String(err)) })}\n`,
                    );
                  }
                },
                onMediaRejected: (signalId, fileId, reason) => {
                  process.stderr.write(
                    `${JSON.stringify({ level: 'warn', event: 'media_download_rejected', signalId, fileId, reason: redactor.redact(reason) })}\n`,
                  );
                },
                onHubOwnerOnlyRevoked: (hubCh, reason) => {
                  // Trigger authoritative audience refresh into sd2d so sd2d atomically invalidates
                  // open Hub approve tokens AND emits the owner security alert (I-007-4 / P1-1)!
                  process.stderr.write(
                    `${JSON.stringify({ level: 'warn', event: 'hub_owner_only_revoked', hubChannelId: hubCh, reason: redactor.redact(reason) })}\n`,
                  );
                  void safeRefreshHubAudience(hubCh).catch(() => undefined);
                },
                redactor,
              });
              slackPluginRef = plugin;
              registry.register(plugin);
              if (cfg.enableExternalInbound && appToken !== undefined) {
                externalInboundCandidates.push(plugin);
              } else if (cfg.enableExternalInbound && appToken === undefined) {
                process.stderr.write(
                  `${JSON.stringify({ level: 'warn', event: 'slack_missing_credentials', missing: 'appToken', hint: 'Configure SHEEPDOG2_SLACK_APP_TOKEN (xapp-...) via env or 0600 <configDir>/slack.env for Socket Mode inbound' })}\n`,
                );
              }
            } else {
              process.stderr.write(
                `${JSON.stringify({ level: 'warn', event: 'slack_missing_credentials', missing: 'botToken', hint: 'Configure SHEEPDOG2_SLACK_BOT_TOKEN (xoxb-...) via env or 0600 <configDir>/slack.env' })}\n`,
              );
            }
          }
        }

        const tgCfg = cfg.channelsConfig.telegram;
        if (tgCfg?.enabled === true) {
          if (cfg.shadowMode) {
            registry.register(createShadowBlockedPlugin('telegram', TELEGRAM_CAPABILITIES));
          } else {
            const botToken = resolveEnvRef(tgCfg.botTokenRef, redactor);
            if (botToken !== undefined) {
              const plugin = createTelegramChannelPlugin({
                botToken,
                ...(tgCfg.apiBaseUrl !== undefined ? { apiBaseUrl: tgCfg.apiBaseUrl } : {}),
                offsetFilePath: join(cfg.dataDir, 'telegram.offset'),
                redactor,
              });
              registry.register(plugin);
              if (cfg.enableExternalInbound) {
                externalInboundCandidates.push(plugin);
              }
            }
          }
        }

        const larkCfg = cfg.channelsConfig.lark;
        if (larkCfg?.enabled === true) {
          larkInboundMode = larkCfg.inboundMode ?? 'bot_ws_only';
          // P0-2: Force shadow outbound whenever `inboundMode === 'user_poll_shadow'` even if `shadowOutbound` wasn't explicitly set!
          if (larkCfg.shadowOutbound === true || larkInboundMode === 'user_poll_shadow') {
            shadowPlatforms.add('lark');
          }
          if (cfg.shadowMode) {
            registry.register(createShadowBlockedPlugin('lark', LARK_CAPABILITIES));
          } else {
            const appId = resolveEnvRef(larkCfg.appIdRef, redactor);
            const appSecret = resolveEnvRef(larkCfg.appSecretRef, redactor);
            const encryptKey = resolveEnvRef(larkCfg.encryptKeyRef, redactor);
            const verificationToken = resolveEnvRef(larkCfg.verificationTokenRef, redactor);
            const userTransport =
              larkCfg.userTransport === 'lark-cli'
                ? createLarkCliUserTransport({
                    ...(larkCfg.larkCliBinary !== undefined ? { binary: larkCfg.larkCliBinary } : {}),
                    redactor,
                  })
                : undefined;
            larkHasBotCreds = appId !== undefined && appSecret !== undefined;
            const canRunUserPollShadow =
              larkInboundMode === 'user_poll_shadow' && userTransport !== undefined;
            if (larkHasBotCreds || canRunUserPollShadow) {
              const larkSpoolRef = spool;
              const plugin = createLarkChannelPlugin({
                appId: appId ?? 'shadow_user_poll_only',
                appSecret: appSecret ?? 'shadow_user_poll_only',
                ...(encryptKey !== undefined ? { encryptKey } : {}),
                ...(verificationToken !== undefined ? { verificationToken } : {}),
                ...(larkCfg.apiBaseUrl !== undefined ? { apiBaseUrl: larkCfg.apiBaseUrl } : {}),
                locale: effectiveLocale,
                ...(larkCfg.ownerOpenId !== undefined ? { ownerOpenId: larkCfg.ownerOpenId } : {}),
                ...(larkCfg.ownerBotDmChannelId !== undefined
                  ? { ownerBotDmChannelId: larkCfg.ownerBotDmChannelId }
                  : {}),
                ...(larkCfg.topicGroupChannelId !== undefined
                  ? { topicGroupChannelId: larkCfg.topicGroupChannelId }
                  : {}),
                ...(userTransport !== undefined ? { userTransport } : {}),
                inboundMode: larkInboundMode,
                pollIntervalMs: (larkCfg.pollIntervalSeconds ?? 25) * 1_000,
                overlapMs: (larkCfg.overlapSeconds ?? 180) * 1_000,
                ignoreMutedChats: larkCfg.ignoreMutedChats !== false,
                ...(larkCfg.replySuffix !== undefined ? { replySuffix: larkCfg.replySuffix } : {}),
                mediaDir: join(homedir(), '.cache', 'sheepdog-media'),
                mediaMaxBytes: larkCfg.mediaMaxBytes ?? 20 * 1024 * 1024,
                getWatermark: () => larkSpoolRef.getCursor('lark:watermark'),
                setWatermark: (iso: string) => larkSpoolRef.setCursor('lark:watermark', iso),
                getSelfAckReactionIds: () =>
                  parseStoredStringArrayCursor(larkSpoolRef.getCursor('lark:self_ack_ids')),
                setSelfAckReactionIds: (ids: readonly string[]) => {
                  larkSpoolRef.setCursor('lark:self_ack_ids', JSON.stringify(ids.slice(-500)));
                },
                onHubOwnerOnlyRevoked: (hubCh, reason) => {
                  process.stderr.write(
                    `${JSON.stringify({ level: 'warn', event: 'hub_owner_only_revoked', hubChannelId: hubCh, reason: redactor.redact(reason) })}\n`,
                  );
                  void safeRefreshHubAudience(hubCh).catch(() => undefined);
                },
                onMediaDownloaded: (signalId, attachment) => {
                  try {
                    const mediaIndexPath = join(cfg.dataDir, 'media-attachments.jsonl');
                    appendFileSync(
                      mediaIndexPath,
                      `${JSON.stringify({ signalId, attachment, at: Date.now() })}\n`,
                      { encoding: 'utf8', mode: 0o600 },
                    );
                  } catch (err) {
                    process.stderr.write(
                      `${JSON.stringify({ level: 'warn', event: 'media_index_write_failed', signalId, error: redactor.redact(err instanceof Error ? err.message : String(err)) })}\n`,
                    );
                  }
                },
                redactor,
              });
              registry.register(plugin);
              if (cfg.enableExternalInbound) {
                // Note: createLarkChannelPlugin strictly enforces I-008-5 (0 pbbp2 WS connections in `user_poll_shadow`).
                externalInboundCandidates.push(plugin);
              }
            } else {
              process.stderr.write(
                `${JSON.stringify({ level: 'warn', event: 'lark_missing_credentials', hint: 'Configure SHEEPDOG2_LARK_APP_ID and SHEEPDOG2_LARK_APP_SECRET via env or 0600 <configDir>/lark.env' })}\n`,
              );
            }
          }
        }

        dispatcher = new OutboxDispatcher({
          workerId: `sd2-channels:${String(process.pid)}`,
          client,
          registry,
          shadowMode: cfg.shadowMode,
          ...(shadowPlatforms.size > 0 ? { shadowPlatforms } : {}),
          redactor,
          onDelivered: () => webServer?.notifyChange('outbox'),
          onShadowSuppressed: () => webServer?.notifyChange('outbox'),
          onError: (msg) => {
            process.stderr.write(`${JSON.stringify({ level: 'error', msg: redactor.redact(msg) })}\n`);
          },
        });

        const epochInfo = await dispatcher.start(rootAc.signal);

        const spoolRef = spool;
        const dispatcherRef = dispatcher;
        const actionRouter = new ActionCallbackRouter({
          client,
          registry,
          shadowMode: cfg.shadowMode,
          ...(shadowPlatforms.size > 0 ? { shadowPlatforms } : {}),
        });
        const AUDIENCE_PREWARM_COOLDOWN_MS = 60_000;
        const prewarmedChannelsAt = new Map<string, number>();
        const prewarmingChannels = new Set<string>();
        const prewarmChannelAudience = (channelId: string): void => {
          if (cfg.shadowMode || channelId.startsWith('web:') || rootAc.signal.aborted) {
            return;
          }
          const colonIdx = channelId.indexOf(':');
          if (colonIdx <= 0) return;
          const platform = channelId.slice(0, colonIdx);
          if (shadowPlatforms.has(platform)) {
            return;
          }
          const nowMs = Date.now();
          const lastAt = prewarmedChannelsAt.get(channelId);
          if (lastAt !== undefined && nowMs - lastAt < AUDIENCE_PREWARM_COOLDOWN_MS) {
            return;
          }
          if (prewarmingChannels.has(channelId)) {
            return;
          }
          prewarmingChannels.add(channelId);
          prewarmedChannelsAt.set(channelId, nowMs);
          if (prewarmedChannelsAt.size > 2_000) {
            const oldestKey = prewarmedChannelsAt.keys().next().value;
            if (oldestKey !== undefined) {
              prewarmedChannelsAt.delete(oldestKey);
            }
          }
          void registry
            .refreshAudience(channelId, client, rootAc.signal)
            .catch(() => {
              prewarmedChannelsAt.delete(channelId);
            })
            .finally(() => {
              prewarmingChannels.delete(channelId);
            });
        };

        const drainOptions = {
          spool: spoolRef,
          client,
          onActionCallback: async (
            ev: Parameters<ActionCallbackRouter['handleCallback']>[0],
          ) => {
            await actionRouter.handleCallback(ev, rootAc.signal);
            dispatcherRef.triggerNow();
            webServer?.notifyChange('action');
          },
          onAudienceChanged: async (channelId: string) => {
            await registry.refreshAudience(channelId, client, rootAc.signal);
          },
          onChannelSeen: (channelId: string) => {
            prewarmChannelAudience(channelId);
          },
          onDeadLetter: (spoolId: number, reason: string) => {
            process.stderr.write(
              `${JSON.stringify({ level: 'warn', event: 'spool_dead_letter', spoolId, reason })}\n`,
            );
          },
        };

        const inboundSink: ChannelInboundSink = {
          onEvent(ev): Promise<void> {
            // Synchronous durable WAL+FULL commit BEFORE returning so callers can safely ACK!
            spoolRef.appendInbound(ev);
            return Promise.resolve();
          },
          onCompetingConsumer(platform: ChannelPlatform, reason: string): void {
            process.stderr.write(
              `${JSON.stringify({ level: 'fatal', event: 'competing_consumer', platform, reason: redactor.redact(reason) })}\n`,
            );
            void shutdown(2);
          },
        };

        if (slackPluginRef !== null && !cfg.shadowMode) {
          await slackPluginRef.probe(rootAc.signal).catch(() => undefined);
          const ownerDmFact = await slackPluginRef.resolveOwnerBotDm?.(rootAc.signal).catch(() => null);
          if (ownerDmFact !== null && ownerDmFact !== undefined) {
            resolvedOwnerBotDmChannelIds.push(ownerDmFact.channelId);
            await client
              .audienceUpsert({
                channelId: ownerDmFact.channelId,
                channelKind: ownerDmFact.channelKind,
                hasExternalOrg: ownerDmFact.hasExternalOrg,
                memberCount: ownerDmFact.memberCount,
                ownerOnly: true,
                isOwnerBotDm: true,
                checkedWithTokenKind: 'bot',
                observedAt: ownerDmFact.observedAt,
                ttlMs: ownerDmFact.ttlMs,
              })
              .catch(() => undefined);
          }
          // Probe configured Hub channel audience on startup so ownerOnly status is cached immediately!
          const configuredHub = cfg.channelsConfig.slack?.hubChannelId;
          if (configuredHub !== undefined && configuredHub.trim().length > 0) {
            const canonicalHub = configuredHub.startsWith('slack:')
              ? configuredHub
              : `slack:${configuredHub}`;
            await safeRefreshHubAudience(canonicalHub).catch(() => undefined);
            if (!periodicHubChannels.includes(canonicalHub)) {
              periodicHubChannels.push(canonicalHub);
            }
          }
        }

        // P0-1 & P0-2: NEVER blindly pin ambiguous Lark `oc_*` channels as `isOwnerBotDm: true`,
        // and NEVER make startup HTTP calls when `inboundMode === 'user_poll_shadow'` or bot creds are missing!
        if (
          larkCfg?.enabled === true &&
          !cfg.shadowMode &&
          larkHasBotCreds &&
          larkInboundMode !== 'user_poll_shadow'
        ) {
          const configuredLarkDm = larkCfg.ownerBotDmChannelId;
          if (configuredLarkDm !== undefined && configuredLarkDm.trim().length > 0) {
            const canonicalLarkDm = configuredLarkDm.trim().startsWith('lark:')
              ? configuredLarkDm.trim()
              : `lark:${configuredLarkDm.trim()}`;
            const dmFact = await registry
              .refreshAudience(canonicalLarkDm, client, rootAc.signal)
              .catch(() => null);
            if (
              dmFact?.isOwnerBotDm === true &&
              !resolvedOwnerBotDmChannelIds.includes(canonicalLarkDm)
            ) {
              resolvedOwnerBotDmChannelIds.push(canonicalLarkDm);
            }
          }
          // Probe configured Lark Topic Group Hub on startup so audience_cache is populated Fail-Closed!
          const configuredLarkHub = larkCfg.topicGroupChannelId;
          if (configuredLarkHub !== undefined && configuredLarkHub.trim().length > 0) {
            const canonicalLarkHub = configuredLarkHub.trim().startsWith('lark:')
              ? configuredLarkHub.trim()
              : `lark:${configuredLarkHub.trim()}`;
            await safeRefreshHubAudience(canonicalLarkHub).catch(() => undefined);
            if (!periodicHubChannels.includes(canonicalLarkHub)) {
              periodicHubChannels.push(canonicalLarkHub);
            }
          }
        }

        if (cfg.enableExternalInbound && !cfg.shadowMode) {
          for (const plugin of externalInboundCandidates) {
            if (plugin.startInbound !== undefined) {
              await plugin.startInbound(inboundSink, rootAc.signal);
              startedInboundPlugins.push(plugin);
            }
          }
        }

        const backend: WebWorkbenchBackend = {
          async getState() {
            const [stateRes, inspectRes, dutyRes, healthRes] = await Promise.all([
              client.queryState(),
              client.outboxInspect({ limit: 100 }),
              client.queryDuty().catch(() => null),
              client.health().catch(() => null),
            ]);
            const outboxEntries: WebOutboxItemView[] = inspectRes.entries.map((e) => ({
              outboxId: e.outboxId,
              origin: e.origin,
              kind: e.kind,
              channelId: e.channelId,
              status: e.status,
              itemId: e.itemId,
              partyId: e.partyId,
              body: extractBodyText(e.payloadJson),
              lastError: e.lastError,
              externalMessageId: e.externalMessageId,
              createdAt: e.createdAt,
              updatedAt: e.updatedAt,
            }));
            return {
              seq: Math.max(stateRes.seq, inspectRes.seq),
              locale: effectiveLocale,
              shadowMode: cfg.shadowMode,
              ownerPartyId: cfg.ownerPartyId,
              daemonHealthy: healthRes !== null,
              items: extractItemsFromKernelState(stateRes.state),
              pendingAsks: inspectRes.pendingAsks.map((ask) => ({
                ...ask,
                actionButtons: ask.actionButtons.flatMap((btn) =>
                  btn.tokenId !== undefined
                    ? [
                        {
                          tokenId: btn.tokenId,
                          actionKind: btn.actionKind,
                          label: btn.label,
                          ...(btn.optionId !== undefined ? { optionId: btn.optionId } : {}),
                          ...(btn.targetKind !== undefined ? { targetKind: btn.targetKind } : {}),
                          ...(btn.targetRef !== undefined ? { targetRef: btn.targetRef } : {}),
                        },
                      ]
                    : [],
                ),
              })),
              outboxEntries,
              outboxCounts: inspectRes.counts,
              sessions:
                dutyRes !== null
                  ? dutyRes.sessions.map((s) => ({
                      hostSessionRef: s.sessionId,
                      partyId: s.partyId,
                      hostKind: s.hostKind,
                      sessionRole: s.sessionRole,
                      lifecycle: s.lifecycle,
                      status: s.status,
                      activeDeliveryId: s.activeDeliveryId,
                      activeDeliveryStatus: s.activeDeliveryStatus,
                      activeItemId: s.activeItemId,
                      queuedDeliveries: s.queuedDeliveries,
                      updatedAt: s.updatedAt,
                    }))
                  : [],
              deliveries: dutyRes !== null ? [...dutyRes.pendingDeliveries] : [],
              loops: dutyRes?.loops !== undefined ? [...dutyRes.loops] : [],
              ops: {
                registeredPlatforms: registry.list().map((p) => p.platform),
                openSessionsCount: dutyRes?.sessions.length ?? 0,
                activeItemsCount: dutyRes?.activeItems.length ?? 0,
                pendingDeliveriesCount: dutyRes?.pendingDeliveries.length ?? 0,
                openObligationsCount: dutyRes?.openObligations.length ?? 0,
                openAsksCount: dutyRes?.openAsksCount ?? 0,
              },
            };
          },
          async executeAction(tokenId: string) {
            const res = await client.actionExecute({
              tokenId,
              senderSource: 'web',
              senderRef: cfg.ownerPartyId,
            });
            dispatcherRef.triggerNow();
            return {
              ok: res.ok,
              outcome: res.outcome,
              summary: res.summary,
              ...(res.askRef !== undefined ? { askRef: res.askRef } : {}),
              ...(res.newOutboxId !== undefined ? { newOutboxId: res.newOutboxId } : {}),
            };
          },
          async resolveOutbox(input) {
            const res = await client.outboxResolveAmbiguous({
              outboxId: input.outboxId,
              resolution: input.resolution,
              ...(input.note !== undefined ? { note: input.note } : {}),
            });
            dispatcherRef.triggerNow();
            return { ok: res.ok, status: res.status };
          },
          async stopItem(itemId: string) {
            const inspectRes = await client.outboxInspect({ limit: 100 });
            const matchingAsk = inspectRes.pendingAsks.find(
              (a) => a.itemId === itemId && a.status === 'open',
            );
            const stopBtn = matchingAsk?.actionButtons.find(
              (b) => b.actionKind === 'stop' && b.tokenId !== undefined,
            );
            if (stopBtn === undefined || stopBtn.tokenId === undefined) {
              return {
                ok: false,
                summary: `No open approval card with stop token for '${itemId}'; run 'sd2 stop ${itemId}' from CLI.`,
              };
            }
            const res = await client.actionExecute({
              tokenId: stopBtn.tokenId,
              senderSource: 'web',
              senderRef: cfg.ownerPartyId,
            });
            return { ok: res.outcome === 'stopped', summary: res.summary };
          },
          async sendOwnerMessage(body: string, channelId: string) {
            const sourceId = `web_${randomUUID()}`;
            spoolRef.appendInbound({
              type: 'message_upsert',
              platform: 'web',
              sourceId,
              channelId,
              channelKind: 'internal',
              senderRef: cfg.ownerPartyId,
              senderKind: 'human',
              isSelfBot: false,
              sentAt: Date.now(),
              body,
            });
            await drainSpoolBatch(drainOptions);
            return { ok: true, sourceId };
          },
          async redeemBootstrapCode(code: string) {
            const res = await client.webRedeemBootstrapCode({ code });
            return res.ok;
          },
        };

        if (cfg.webEnabled) {
          webServer = await startWebServer({
            host: '127.0.0.1',
            port: cfg.webPort,
            backend,
            locale: effectiveLocale,
          });
          await client.webRegisterEndpoint({ webUrl: webServer.baseUrl }).catch(() => undefined);
        }

        // P0-3: Periodic Hub / Topic Group ownerOnly re-verification (< audienceTtlMs)
        if (!cfg.shadowMode && periodicHubChannels.length > 0) {
          hubRefreshTimer = setInterval(() => {
            if (rootAc.signal.aborted) return;
            for (const hubCh of periodicHubChannels) {
              void safeRefreshHubAudience(hubCh).catch((err: unknown) => {
                process.stderr.write(
                  `${JSON.stringify({ level: 'warn', event: 'hub_reverify_error', hubChannelId: hubCh, error: redactor.redactError(err) })}\n`,
                );
              });
            }
          }, HUB_REVERIFY_INTERVAL_MS);
          hubRefreshTimer.unref();
        }

        spoolDrainTimer = setInterval(() => {
          if (rootAc.signal.aborted || spool === null) return;
          void drainSpoolBatch(drainOptions).catch((err: unknown) => {
            process.stderr.write(
              `${JSON.stringify({ level: 'warn', event: 'spool_drain_error', error: redactor.redactError(err) })}\n`,
            );
          });
        }, 500);
        spoolDrainTimer.unref();

        process.stdout.write(
          `${JSON.stringify({
            ready: true,
            pid: process.pid,
            epoch: epochInfo.epoch,
            webUrl: webServer?.baseUrl ?? null,
            bootstrapUrl: webServer?.bootstrapUrl ?? null,
            webPort: webServer?.port ?? null,
            ownerBotDmChannelId: resolvedOwnerBotDmChannelIds[0] ?? null,
            ownerBotDmChannelIds: resolvedOwnerBotDmChannelIds,
            registeredPlatforms: registry.list().map((p) => p.platform),
          })}\n`,
        );
      } catch (err) {
        process.stdout.write(
          `${JSON.stringify({ ready: false, error: err instanceof Error ? err.message : String(err) })}\n`,
        );
        await shutdown(1);
        return;
      }
      continue;
    }

    try {
      const msg: unknown = JSON.parse(trimmed);
      if (msg !== null && typeof msg === 'object' && Reflect.get(msg, 'cmd') === 'stop') {
        await shutdown(0);
        return;
      }
    } catch {
      // ignore malformed control line
    }
  }
}

void main();
