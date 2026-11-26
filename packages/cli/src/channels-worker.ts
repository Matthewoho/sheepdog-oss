import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { ChannelInboundSink, ChannelPlatform, ChannelPlugin } from '@sheepdog/channel';
import {
  ActionCallbackRouter,
  ChannelInboundSpool,
  ChannelRegistry,
  OutboxDispatcher,
  SecretRedactor,
  createShadowBlockedPlugin,
  drainSpoolBatch,
} from '@sheepdog/channel/runtime';
import { LARK_CAPABILITIES, createLarkChannelPlugin } from '@sheepdog/channel-lark';
import { SLACK_CAPABILITIES, createSlackChannelPlugin } from '@sheepdog/channel-slack';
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
import { CliConfigSchema, type CliConfig } from './config.js';

interface ChannelsWorkerBootstrap {
  readonly dataDir: string;
  readonly channelToken: string;
  readonly ownerPartyId: string;
  readonly shadowMode: boolean;
  readonly webEnabled: boolean;
  readonly webPort: number;
  readonly enableExternalInbound: boolean;
  readonly channelsConfig: CliConfig['channels'];
}

function parseBootstrap(raw: string): ChannelsWorkerBootstrap {
  const parsed: unknown = JSON.parse(raw);
  if (parsed === null || typeof parsed !== 'object') {
    throw new Error('Invalid channels worker bootstrap payload');
  }
  const dataDir: unknown = Reflect.get(parsed, 'dataDir');
  const channelToken: unknown = Reflect.get(parsed, 'channelToken');
  const ownerPartyId: unknown = Reflect.get(parsed, 'ownerPartyId');
  const shadowMode: unknown = Reflect.get(parsed, 'shadowMode');
  const webEnabled: unknown = Reflect.get(parsed, 'webEnabled');
  const webPort: unknown = Reflect.get(parsed, 'webPort');
  const enableExternalInbound: unknown = Reflect.get(parsed, 'enableExternalInbound');
  const rawChannels: unknown = Reflect.get(parsed, 'channelsConfig');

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
  return {
    dataDir,
    channelToken,
    ownerPartyId,
    shadowMode,
    webEnabled,
    webPort,
    enableExternalInbound,
    channelsConfig: parsedCfg,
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
  if (rawState === null || typeof rawState !== 'object') return [];
  const itemsMap: unknown = Reflect.get(rawState, 'items');
  if (itemsMap === null || typeof itemsMap !== 'object') return [];
  const buckets: unknown = Reflect.get(itemsMap, 'buckets');
  if (buckets === null || typeof buckets !== 'object') return [];

  const obligationsMap: unknown = Reflect.get(rawState, 'obligations');
  const obBuckets: unknown =
    obligationsMap !== null && typeof obligationsMap === 'object'
      ? Reflect.get(obligationsMap, 'buckets')
      : null;

  const openObCountByItem = new Map<string, number>();
  if (obBuckets !== null && typeof obBuckets === 'object') {
    for (const key of Object.keys(obBuckets)) {
      const ob: unknown = Reflect.get(obBuckets, key);
      if (ob === null || typeof ob !== 'object') continue;
      const itemId: unknown = Reflect.get(ob, 'itemId');
      const outcome: unknown = Reflect.get(ob, 'outcome');
      if (typeof itemId === 'string' && outcome === undefined) {
        openObCountByItem.set(itemId, (openObCountByItem.get(itemId) ?? 0) + 1);
      }
    }
  }

  const out: WebItemSummaryView[] = [];
  for (const key of Object.keys(buckets)) {
    const item: unknown = Reflect.get(buckets, key);
    if (item === null || typeof item !== 'object') continue;
    const id: unknown = Reflect.get(item, 'id');
    const title: unknown = Reflect.get(item, 'title');
    const closed: unknown = Reflect.get(item, 'closed');
    const stop: unknown = Reflect.get(item, 'stop');
    const openedAt: unknown = Reflect.get(item, 'openedAt');
    if (typeof id !== 'string') continue;
    const openObs = openObCountByItem.get(id) ?? 0;
    const isClosed = closed !== undefined;
    out.push({
      id,
      title: typeof title === 'string' ? title : id,
      phase: isClosed ? 'closed' : openObs > 0 ? 'active' : 'quiescent',
      stopped: stop !== undefined,
      openObligations: openObs,
      updatedAt: typeof openedAt === 'number' ? openedAt : 0,
    });
  }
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
async function main(): Promise<void> {
  const rootAc = new AbortController();
  let spool: ChannelInboundSpool | null = null;
  let dispatcher: OutboxDispatcher | null = null;
  let webServer: WebServerHandle | null = null;
  const startedInboundPlugins: ChannelPlugin[] = [];
  let spoolDrainTimer: NodeJS.Timeout | null = null;
  let stopping = false;

  const shutdown = async (exitCode: number): Promise<void> => {
    if (stopping) return;
    stopping = true;
    rootAc.abort();
    if (spoolDrainTimer !== null) {
      clearInterval(spoolDrainTimer);
      spoolDrainTimer = null;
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

        // Register enabled external channels (Shadow mode uses non-networked blocked plugins!)
        const slackCfg = cfg.channelsConfig.slack;
        if (slackCfg?.enabled === true) {
          if (cfg.shadowMode) {
            registry.register(createShadowBlockedPlugin('slack', SLACK_CAPABILITIES));
          } else {
            const botToken = resolveEnvRef(slackCfg.botTokenRef, redactor);
            const appToken = resolveEnvRef(slackCfg.appTokenRef, redactor);
            const signingSecret = resolveEnvRef(slackCfg.signingSecretRef, redactor);
            if (botToken !== undefined) {
              const plugin = createSlackChannelPlugin({
                botToken,
                ...(appToken !== undefined ? { appToken } : {}),
                ...(signingSecret !== undefined ? { signingSecret } : {}),
                ...(slackCfg.apiBaseUrl !== undefined ? { apiBaseUrl: slackCfg.apiBaseUrl } : {}),
                redactor,
              });
              registry.register(plugin);
              if (cfg.enableExternalInbound && appToken !== undefined) {
                externalInboundCandidates.push(plugin);
              }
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
          if (cfg.shadowMode) {
            registry.register(createShadowBlockedPlugin('lark', LARK_CAPABILITIES));
          } else {
            const appId = resolveEnvRef(larkCfg.appIdRef, redactor);
            const appSecret = resolveEnvRef(larkCfg.appSecretRef, redactor);
            const encryptKey = resolveEnvRef(larkCfg.encryptKeyRef, redactor);
            const verificationToken = resolveEnvRef(larkCfg.verificationTokenRef, redactor);
            if (appId !== undefined && appSecret !== undefined) {
              const plugin = createLarkChannelPlugin({
                appId,
                appSecret,
                ...(encryptKey !== undefined ? { encryptKey } : {}),
                ...(verificationToken !== undefined ? { verificationToken } : {}),
                ...(larkCfg.apiBaseUrl !== undefined ? { apiBaseUrl: larkCfg.apiBaseUrl } : {}),
                redactor,
              });
              registry.register(plugin);
              if (cfg.enableExternalInbound) {
                externalInboundCandidates.push(plugin);
              }
            }
          }
        }

        dispatcher = new OutboxDispatcher({
          workerId: `sd2-channels:${String(process.pid)}`,
          client,
          registry,
          shadowMode: cfg.shadowMode,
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
        });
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
            const [stateRes, inspectRes, healthRes] = await Promise.all([
              client.queryState(),
              client.outboxInspect({ limit: 100 }),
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
              shadowMode: cfg.shadowMode,
              ownerPartyId: cfg.ownerPartyId,
              daemonHealthy: healthRes !== null,
              items: extractItemsFromKernelState(stateRes.state),
              pendingAsks: inspectRes.pendingAsks,
              outboxEntries,
              outboxCounts: inspectRes.counts,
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
            const stopBtn = matchingAsk?.actionButtons.find((b) => b.actionKind === 'stop');
            if (stopBtn === undefined) {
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
        };

        if (cfg.webEnabled) {
          webServer = await startWebServer({
            host: '127.0.0.1',
            port: cfg.webPort,
            backend,
          });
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
