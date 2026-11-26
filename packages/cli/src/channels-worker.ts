import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import {
  ActionCallbackRouter,
  ChannelInboundSpool,
  ChannelRegistry,
  OutboxDispatcher,
  SecretRedactor,
  drainSpoolBatch,
} from '@sheepdog/channel/runtime';
import {
  createWebChannelPlugin,
  startWebServer,
  type WebItemSummaryView,
  type WebOutboxItemView,
  type WebServerHandle,
  type WebWorkbenchBackend,
} from '@sheepdog/channel-web';
import { SheepdogClient } from '@sheepdog/client';

interface ChannelsWorkerBootstrap {
  readonly dataDir: string;
  readonly channelToken: string;
  readonly ownerPartyId: string;
  readonly shadowMode: boolean;
  readonly webEnabled: boolean;
  readonly webPort: number;
  readonly enableExternalInbound: boolean;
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
  return {
    dataDir,
    channelToken,
    ownerPartyId,
    shadowMode,
    webEnabled,
    webPort,
    enableExternalInbound,
  };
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
 * - Acquires exclusive lock on `channel-spool.db` and self-terminates cleanly on stdin EOF.
 */
async function main(): Promise<void> {
  const rootAc = new AbortController();
  let spool: ChannelInboundSpool | null = null;
  let dispatcher: OutboxDispatcher | null = null;
  let webServer: WebServerHandle | null = null;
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
      // Stage 1: stop inbound / web server first so no new work enters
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

        dispatcher = new OutboxDispatcher({
          workerId: `sd2-channels:${String(process.pid)}`,
          client,
          registry,
          shadowMode: cfg.shadowMode,
          redactor,
          onDelivered: () => webServer?.notifyChange('outbox'),
          onShadowSuppressed: () => webServer?.notifyChange('outbox'),
          onError: (msg) => {
            process.stderr.write(`${JSON.stringify({ level: 'error', msg })}\n`);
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
            // Least-privilege: find an active stop action token for this item via outbox.inspect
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
