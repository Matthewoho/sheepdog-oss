import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import type { NoticeActionButtonSpec, SheepdogClient } from '@sheepdog/client';
import {
  type DeliveryPromptInput,
  type DeliveryPromptSignalEntry,
  type HostKind,
  type HostPlugin,
  type SessionIndex,
  createEmptySessionIndex,
  rebuildSessionIndexFromState,
} from '@sheepdog/delivery';
import { DeliveryRunner } from '@sheepdog/delivery/runner';
import {
  EMPTY_BODY_SHA256,
  EventSchema,
  StateSchema,
  getDelivery,
  getItem,
  getParty,
  getSignal,
  listDeliveries,
  listItems,
  listObligations,
  listSessions,
  type Delivery,
  type Event,
  type Item,
  type ItemId,
  type Obligation,
  type PartyId,
  type SignalId,
  type SignalSkeleton,
  type State,
} from '@sheepdog/kernel';
import { LoopEngine } from '@sheepdog/loops';
import { killProcessGroup, reconcileOrphanRunPids } from '@sheepdog/process-utils';
import type { CompiledProfile } from '@sheepdog/profile';
import { loadProfileSnapshotByDigest } from '@sheepdog/profile/loader';
import {
  createEmptyTriageIndex,
  evolveTriageIndex,
  planSignalTriage,
  type TriageIndex,
} from '@sheepdog/triage';
import { computeObserveReport, type ObserveReport } from './observe.js';
import {
  authorizeOwnerCommandSurface,
  isHumanTextContentType,
  isOwnerCorrectionText,
  parseOwnerCommandText,
} from './owner-commands.js';
import {
  computePendingDeliveriesFromLedger,
  selectSessionSlotForParty,
} from './pending-planner.js';
import {
  DEFAULT_QUIET_HOURS,
  getLocalDayKey,
  isInQuietHours,
  nextQuietHoursReleaseAt,
  type QuietHoursConfig,
} from './quiet-hours.js';
import { OrchestratorStore } from './store.js';

export interface PartyPoolConfig {
  readonly maxSessions?: number;
  readonly hostKind?: HostKind;
  readonly model?: string;
  readonly cwd?: string;
  readonly reminder?: string;
}

export type OrchestratorLocale = 'en' | 'zh-CN';

function normalizeOrchestratorLocale(raw?: string | null): OrchestratorLocale {
  if (typeof raw !== 'string') return 'en';
  const norm = raw.trim().toLowerCase().replace(/_/g, '-');
  return norm === 'zh' || norm === 'zh-cn' || norm === 'zh-hans' || norm.startsWith('zh-hans-')
    ? 'zh-CN'
    : 'en';
}

export interface SheepdogOrchestratorOptions {
  readonly dataDir: string;
  readonly client: SheepdogClient;
  readonly profile: CompiledProfile;
  readonly hosts: ReadonlyMap<HostKind, HostPlugin>;
  readonly defaultHostKind?: HostKind;
  readonly locale?: OrchestratorLocale;
  readonly loopsDir?: string;
  readonly lambDir?: string;
  readonly ownerBotDmChannelId?: string | null;
  readonly ownerBotDmChannelIds?: readonly string[];
  readonly defaultOwnerNoticeChannelId?: string | null;
  readonly ownerRoutingMode?: 'source_follows' | 'default_only';
  readonly loopNoticeChannels?: Readonly<Record<string, string>>;
  readonly verifiedOwnerOnlyHubIds?: readonly string[];
  readonly alertChannelId?: string | null;
  readonly auditCopyPartyId?: PartyId | null;
  readonly partyConfigs?: ReadonlyMap<PartyId, PartyPoolConfig>;
  readonly maxNewSessionsPerDay?: number;
  /** `humanAttachMinutes = 0` by default (Spec 007 U-035). */
  readonly humanAttachMinutes?: number;
  readonly quietHours?: QuietHoursConfig;
  readonly stallResumeAfterMs?: number;
  readonly holNudgeAfterMs?: number;
  readonly verifyAlertAfterMs?: number;
  readonly ownerEchoTimeoutMs?: number;
  readonly tellRateLimitMax?: number;
  readonly tellRateLimitWindowMs?: number;
  readonly retentionMs?: number;
  readonly pollIntervalMs?: number;
  readonly watchdogIntervalMs?: number;
  readonly secretEnv?: Readonly<Record<string, string | undefined>>;
  readonly clock?: () => number;
  readonly onLog?: (level: 'info' | 'warn' | 'error', event: string, detail: Record<string, unknown>) => void;
  /** Optional crash injection hook for deterministic T1 crash-recovery falsification tests. */
  readonly onCrashTestHook?: (stage: 'after_triage_before_plan' | 'after_command_before_apply') => void;
}

function sha256(text: string): string {
  return createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex');
}

function ensureDir0700(dirPath: string): void {
  mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  const st = statSync(dirPath);
  if ((st.mode & 0o777) !== 0o700) {
    chmodSync(dirPath, 0o700);
  }
}

function getStrField(obj: Record<string, unknown>, key: string): string | undefined {
  const v = obj[key];
  return typeof v === 'string' && v.trim().length > 0 ? v.trim() : undefined;
}

function getNumField(obj: Record<string, unknown>, key: string): number | undefined {
  const v = obj[key];
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

interface PlatformReactionSpec {
  readonly ackEmoji: 'eyes' | 'Get';
  readonly ownerDoneEmoji: 'white_check_mark' | 'Get';
}

function getPlatformReactionSpec(source: string | undefined): PlatformReactionSpec | null {
  if (source === 'slack') {
    return { ackEmoji: 'eyes', ownerDoneEmoji: 'white_check_mark' };
  }
  if (source === 'lark') {
    return { ackEmoji: 'Get', ownerDoneEmoji: 'Get' };
  }
  return null;
}

function extractPlatformFromChannelId(channelId: string | null | undefined): string | undefined {
  if (channelId === null || channelId === undefined) return undefined;
  const idx = channelId.indexOf(':');
  if (idx <= 0) return undefined;
  const prefix = channelId.slice(0, idx);
  if (prefix === 'slack' || prefix === 'lark' || prefix === 'telegram' || prefix === 'web') {
    return prefix;
  }
  return undefined;
}

function extractSourcePlatformForItem(item: Item | undefined, state: State): string | undefined {
  if (item === undefined) return undefined;
  for (let i = item.signals.length - 1; i >= 0; i -= 1) {
    const sigId = item.signals[i];
    if (sigId === undefined) continue;
    const sig = getSignal(state, sigId);
    if (sig === undefined) continue;
    if (sig.source === 'slack' || sig.source === 'lark' || sig.source === 'telegram') {
      return sig.source;
    }
    const chPlatform = extractPlatformFromChannelId(sig.channel?.id);
    if (chPlatform === 'slack' || chPlatform === 'lark' || chPlatform === 'telegram') {
      return chPlatform;
    }
  }
  return undefined;
}

function extractLoopIdForItem(item: Item | undefined, state: State): string | undefined {
  if (item === undefined) return undefined;
  for (let i = item.signals.length - 1; i >= 0; i -= 1) {
    const sigId = item.signals[i];
    if (sigId === undefined) continue;
    const sig = getSignal(state, sigId);
    if (sig?.source === 'internal:loop' && sig.channel?.id.startsWith('internal:loop:')) {
      const loopId = sig.channel.id.slice('internal:loop:'.length).trim();
      if (loopId.length > 0) return loopId;
    }
  }
  return undefined;
}

/**
 * Runtime scheduling & coordination engine (`sd2-orchestrator`, Spec 007 Wave 1a/1b/1c + Wave 2c):
 * - Single-writer owner of `<dataDir>/orchestrator.db` (shared with `@sheepdog/loops`)
 * - Talks strictly to `sd2d` via `@sheepdog/client` using least-privilege `system:orchestrator` token
 * - Zero direct SQLite access to `ledger.db` or `outbox.db`, zero direct platform chat API calls
 */
export class SheepdogOrchestrator {
  readonly store: OrchestratorStore;
  readonly deliveryRunner: DeliveryRunner;
  readonly loopEngine: LoopEngine | null;

  private readonly dataDir: string;
  private readonly lambDir: string;
  private readonly client: SheepdogClient;
  private readonly hosts: ReadonlyMap<HostKind, HostPlugin>;
  private readonly defaultHostKind: HostKind;
  private readonly locale: OrchestratorLocale;
  private readonly partyConfigs: ReadonlyMap<PartyId, PartyPoolConfig>;
  private readonly maxNewSessionsPerDay: number;
  private readonly quietHours: QuietHoursConfig;
  private readonly stallResumeAfterMs: number;
  private readonly holNudgeAfterMs: number;
  private readonly verifyAlertAfterMs: number;
  private readonly ownerEchoTimeoutMs: number;
  private readonly tellRateLimitMax: number;
  private readonly tellRateLimitWindowMs: number;
  private readonly retentionMs: number;
  private readonly pollIntervalMs: number;
  private readonly watchdogIntervalMs: number;
  private readonly clock: () => number;
  private readonly onLog?: (
    level: 'info' | 'warn' | 'error',
    event: string,
    detail: Record<string, unknown>,
  ) => void;
  private readonly onCrashTestHook?: (
    stage: 'after_triage_before_plan' | 'after_command_before_apply',
  ) => void;

  private profile: CompiledProfile;
  private readonly ownerBotDmChannelIds: Set<string>;
  private defaultOwnerNoticeChannelId: string | null;
  private readonly ownerRoutingMode: 'source_follows' | 'default_only';
  private readonly loopNoticeChannels: ReadonlyMap<string, string>;
  private readonly verifiedOwnerOnlyHubIds: Set<string>;
  private alertChannelId: string | null;
  private auditCopyPartyId: PartyId | null;

  private triageIndex: TriageIndex = createEmptyTriageIndex();
  private sessionIndex: SessionIndex = createEmptySessionIndex();

  private readonly activeDispatchSessions = new Set<string>();
  private readonly startCardRootIds = new Set<string>();
  private readonly ackReactionMetaBySignal = new Map<
    string,
    { readonly reactionId?: string; readonly identityMode?: 'bot' | 'user' }
  >();
  private readonly activeLambPgids = new Map<string, number>();

  private abortController: AbortController | null = null;
  private eventLoopPromise: Promise<void> | null = null;
  private watchdogTimer: NodeJS.Timeout | null = null;
  private started = false;
  private lastGcAt = 0;

  constructor(options: SheepdogOrchestratorOptions) {
    this.dataDir = resolve(options.dataDir);
    this.lambDir = resolve(
      options.lambDir ?? join(homedir(), '.cache', 'sheepdog-lambs'),
    );
    this.client = options.client;
    this.profile = options.profile;
    this.hosts = options.hosts;
    this.defaultHostKind =
      options.defaultHostKind ??
      (options.hosts.keys().next().value ?? 'antigravity-desktop');
    this.locale = normalizeOrchestratorLocale(options.locale);
    this.partyConfigs = options.partyConfigs ?? new Map();
    this.maxNewSessionsPerDay = options.maxNewSessionsPerDay ?? 10;
    this.quietHours = options.quietHours ?? DEFAULT_QUIET_HOURS;
    this.stallResumeAfterMs = options.stallResumeAfterMs ?? 5 * 60_000;
    this.holNudgeAfterMs = options.holNudgeAfterMs ?? 10 * 60_000;
    this.verifyAlertAfterMs = options.verifyAlertAfterMs ?? 2 * 60_000;
    this.ownerEchoTimeoutMs = options.ownerEchoTimeoutMs ?? 5 * 60_000;
    this.tellRateLimitMax = options.tellRateLimitMax ?? 5;
    this.tellRateLimitWindowMs = options.tellRateLimitWindowMs ?? 10 * 60_000;
    this.retentionMs = options.retentionMs ?? 7 * 86_400_000;
    this.pollIntervalMs = options.pollIntervalMs ?? 250;
    this.watchdogIntervalMs = options.watchdogIntervalMs ?? 15_000;
    this.clock = options.clock ?? (() => Date.now());
    if (options.onLog !== undefined) this.onLog = options.onLog;
    if (options.onCrashTestHook !== undefined) this.onCrashTestHook = options.onCrashTestHook;

    this.ownerBotDmChannelIds = new Set<string>();
    for (const dm of options.ownerBotDmChannelIds ?? []) {
      if (dm.trim().length > 0) this.ownerBotDmChannelIds.add(dm.trim());
    }
    if (
      options.ownerBotDmChannelId !== undefined &&
      options.ownerBotDmChannelId !== null &&
      options.ownerBotDmChannelId.trim().length > 0
    ) {
      this.ownerBotDmChannelIds.add(options.ownerBotDmChannelId.trim());
    }
    this.defaultOwnerNoticeChannelId =
      options.defaultOwnerNoticeChannelId !== undefined
        ? options.defaultOwnerNoticeChannelId
        : (options.ownerBotDmChannelId ?? null);
    this.ownerRoutingMode = options.ownerRoutingMode ?? 'source_follows';
    this.loopNoticeChannels = new Map<string, string>(
      Object.entries(options.loopNoticeChannels ?? {}).filter(
        ([k, v]) => k.trim().length > 0 && v.trim().length > 0,
      ),
    );
    this.verifiedOwnerOnlyHubIds = new Set(options.verifiedOwnerOnlyHubIds ?? []);
    this.alertChannelId = options.alertChannelId ?? null;
    this.auditCopyPartyId = options.auditCopyPartyId ?? null;

    this.store = new OrchestratorStore(this.dataDir);
    this.deliveryRunner = new DeliveryRunner({
      client: this.client,
      dataDir: this.dataDir,
      hosts: this.hosts,
      clock: this.clock,
      autoStartEventWatcher: false,
      onHostQuarantined: (hostKind, reason) => {
        void this.emitOwnerAlert(
          `host-quarantine:${hostKind}:${String(this.clock())}`,
          `Host Quarantined (${hostKind})`,
          `Host '${hostKind}' was quarantined due to untrusted hooks or repeated protocol errors: ${reason}`,
        );
      },
    });

    if (options.loopsDir !== undefined && options.loopsDir.trim().length > 0) {
      this.loopEngine = new LoopEngine({
        loopsDir: resolve(options.loopsDir),
        db: this.store.db,
        ...(options.secretEnv !== undefined ? { secretEnv: options.secretEnv } : {}),
        clock: this.clock,
        hooks: {
          buildSnapshot: async (_loopId, inputs) => this.buildLoopProbeSnapshot(inputs),
          onHashDrift: async (manifest, reason) => {
            const isZh = this.locale === 'zh-CN';
            await this.emitOwnerAlert(
              `loop-hash:${manifest.id}:${manifest.dirSha256.slice(0, 12)}`,
              isZh
                ? `定时任务已暂停（${manifest.id}）`
                : `Loop Paused (${manifest.id})`,
              isZh
                ? `定时任务「${manifest.id}」已暂停（${reason}）。核对变更后请运行：sd2 loop approve ${manifest.id}`
                : `Loop '${manifest.id}' paused (${reason}). Verify changes and run: sd2 loop approve ${manifest.id}`,
              { channelId: this.resolveNoticeTargetChannel(true, undefined, manifest.id) },
            );
          },
          onFindings: async ({ manifest, runId, autonomy, findings, fencedPayload, summary }) => {
            await this.handleLoopFindings({
              loopId: manifest.id,
              targetPartyId: manifest.frontmatter.targetPartyId,
              runId,
              autonomy,
              findingsCount: findings.length,
              fencedPayload,
              ...(summary !== undefined ? { summary } : {}),
            });
          },
        },
      });
    } else {
      this.loopEngine = null;
    }
  }

  getProfile(): CompiledProfile {
    return this.profile;
  }

  setOwnerBotDmChannelId(channelId: string | null): void {
    if (channelId === null) {
      this.ownerBotDmChannelIds.clear();
      this.store.setMeta('ownerBotDmChannelIds', '[]');
      return;
    }
    const trimmed = channelId.trim();
    if (trimmed.length === 0) return;
    this.ownerBotDmChannelIds.add(trimmed);
    if (this.defaultOwnerNoticeChannelId === null) {
      this.defaultOwnerNoticeChannelId = trimmed;
    }
    this.store.setMeta('ownerBotDmChannelId', trimmed);
    this.store.setMeta('ownerBotDmChannelIds', JSON.stringify(Array.from(this.ownerBotDmChannelIds)));
  }

  addOwnerBotDmChannelId(channelId: string): void {
    const trimmed = channelId.trim();
    if (trimmed.length === 0) return;
    this.ownerBotDmChannelIds.add(trimmed);
    this.store.setMeta('ownerBotDmChannelIds', JSON.stringify(Array.from(this.ownerBotDmChannelIds)));
  }

  private isOwnerBotDmChannel(channelId: string): boolean {
    return this.ownerBotDmChannelIds.has(channelId);
  }

  registerVerifiedHubChannel(channelId: string): void {
    this.verifiedOwnerOnlyHubIds.add(channelId);
  }

  revokeHubChannel(channelId: string): void {
    this.verifiedOwnerOnlyHubIds.delete(channelId);
  }

  private async syncVerifiedHubChannelsFromDaemon(): Promise<void> {
    try {
      const duty = await this.client.queryDuty();
      if (duty.verifiedOwnerOnlyHubIds !== undefined) {
        this.verifiedOwnerOnlyHubIds.clear();
        for (const ch of duty.verifiedOwnerOnlyHubIds) {
          this.verifiedOwnerOnlyHubIds.add(ch);
        }
      }
      if (duty.ownerBotDmChannelIds !== undefined) {
        for (const dm of duty.ownerBotDmChannelIds) {
          this.ownerBotDmChannelIds.add(dm);
        }
      }
    } catch {
      // Non-fatal: keep last known Hub/DM sets if queryDuty transiently fails
    }
  }

  private findOwnerDmForPlatform(platform: string): string | undefined {
    const prefix = `${platform}:`;
    for (const ch of this.ownerBotDmChannelIds) {
      if (ch.startsWith(prefix)) return ch;
    }
    return undefined;
  }

  private findHubForPlatform(platform: string): string | undefined {
    const prefix = `${platform}:`;
    for (const ch of this.verifiedOwnerOnlyHubIds) {
      if (ch.startsWith(prefix)) return ch;
    }
    return undefined;
  }

  private resolveHubTargetChannel(sourcePlatform?: string, loopId?: string): string | undefined {
    if (loopId !== undefined) {
      const loopCh = this.loopNoticeChannels.get(loopId);
      if (loopCh !== undefined && this.verifiedOwnerOnlyHubIds.has(loopCh)) {
        return loopCh;
      }
      const loopPlat = extractPlatformFromChannelId(loopCh);
      if (loopPlat !== undefined) {
        const matchedLoopHub = this.findHubForPlatform(loopPlat);
        if (matchedLoopHub !== undefined) return matchedLoopHub;
      }
    }
    if (this.ownerRoutingMode === 'source_follows' && sourcePlatform !== undefined) {
      const matched = this.findHubForPlatform(sourcePlatform);
      if (matched !== undefined) return matched;
    }
    if (this.defaultOwnerNoticeChannelId !== null) {
      if (this.verifiedOwnerOnlyHubIds.has(this.defaultOwnerNoticeChannelId)) {
        return this.defaultOwnerNoticeChannelId;
      }
      const defaultPlatform = extractPlatformFromChannelId(this.defaultOwnerNoticeChannelId);
      if (defaultPlatform !== undefined) {
        const matchedDefault = this.findHubForPlatform(defaultPlatform);
        if (matchedDefault !== undefined) return matchedDefault;
      }
    }
    return this.verifiedOwnerOnlyHubIds.values().next().value;
  }

  private async upsertHubPinnedIndex(
    state: State,
    sourcePlatform?: string,
    loopId?: string,
  ): Promise<void> {
    const hubCh = this.resolveHubTargetChannel(sourcePlatform, loopId);
    if (hubCh === undefined) return;
    const excludedRaw = this.store.getMeta('hub_excluded_items');
    const excluded = new Set<string>(
      excludedRaw !== null && excludedRaw.length > 0 ? excludedRaw.split(',') : [],
    );
    const openItems = listItems(state)
      .filter((it) => it.status === 'open' && !excluded.has(it.id))
      .sort((a, b) => b.lastActivityAt - a.lastActivityAt)
      .slice(0, 20);
    const isZh = this.locale === 'zh-CN';
    const lines =
      openItems.length === 0
        ? [isZh ? '当前无活跃聚合台事项。' : 'No active Hub items.']
        : openItems.map(
            (it, idx) =>
              `T-${String(idx + 1)} [${it.id}] ${it.title} (${it.responsible}${it.stop !== undefined ? ' STOPPED' : ''})`,
          );
    try {
      await this.client.noticeSubmit({
        mode: 'notice',
        partyId: 'system',
        channelId: hubCh,
        upsertKey: 'hub:pinned_index',
        pinInChannel: true,
        title: isZh ? 'Sheepdog Hub 聚合台索引' : 'Sheepdog Hub Index',
        body: lines.join('\n'),
        cardTone: 'blue',
      });
    } catch {
      // Hub may have been revoked between check and submit
    }
  }

  private async mirrorItemToVerifiedHub(
    item: Item,
    statusNote: string,
    state: State,
  ): Promise<void> {
    const sourcePlatform = extractSourcePlatformForItem(item, state);
    const loopId = extractLoopIdForItem(item, state);
    const hubCh = this.resolveHubTargetChannel(sourcePlatform, loopId);
    if (hubCh === undefined) return;
    const excludedRaw = this.store.getMeta('hub_excluded_items');
    const excluded = new Set<string>(
      excludedRaw !== null && excludedRaw.length > 0 ? excludedRaw.split(',') : [],
    );
    if (excluded.has(item.id)) return;
    const storedTNum = this.store.getMeta(`hub_tnum:${item.id}`);
    let tNum: string;
    if (storedTNum !== null && storedTNum.length > 0) {
      tNum = storedTNum;
    } else {
      const openSorted = listItems(state)
        .filter((it) => it.status === 'open' && !excluded.has(it.id))
        .sort((a, b) => a.openedAt - b.openedAt);
      const idx = openSorted.findIndex((it) => it.id === item.id);
      if (idx >= 0) {
        tNum = `T-${String(idx + 1)}`;
        this.store.setMeta(`hub_tnum:${item.id}`, tNum);
      } else {
        const nextNum = Number(this.store.getMeta('hub_tnum_seq') ?? '0') + 1;
        this.store.setMeta('hub_tnum_seq', String(nextNum));
        tNum = `T-${String(nextNum)}`;
        this.store.setMeta(`hub_tnum:${item.id}`, tNum);
      }
    }
    try {
      await this.client.noticeSubmit({
        mode: 'notice',
        partyId: 'system',
        itemId: item.id,
        channelId: hubCh,
        upsertKey: `hub:item:${item.id}`,
        title: `${tNum} [${item.id}] ${item.title.slice(0, 80)}`,
        body:
          this.locale === 'zh-CN'
            ? `负责席位: ${item.responsible} | 状态: ${item.status}${item.stop !== undefined ? ' (已停止)' : ''}\n${statusNote}`
            : `Seat: ${item.responsible} | Status: ${item.status}${item.stop !== undefined ? ' (STOPPED)' : ''}\n${statusNote}`,
        cardTone: item.stop !== undefined ? 'orange' : 'blue',
      });
    } catch {
      // Hub may have been dynamically revoked between check and submit
    }
  }

  registerStartCardMessageId(externalMessageId: string): void {
    this.startCardRootIds.add(externalMessageId);
  }

  private async fetchKernelState(): Promise<{ readonly seq: number; readonly state: State }> {
    const res = await this.client.queryState();
    return { seq: res.seq, state: StateSchema.parse(res.state) };
  }

  private resolveHostKindForParty(partyId: PartyId, state: State): HostKind {
    const cfg = this.partyConfigs.get(partyId);
    if (cfg?.hostKind !== undefined && this.hosts.has(cfg.hostKind)) {
      return cfg.hostKind;
    }
    const openSession = listSessions(state).find(
      (s) => s.partyId === partyId && s.status === 'open',
    );
    if (openSession !== undefined && this.hosts.has(openSession.hostKind)) {
      return openSession.hostKind;
    }
    return this.defaultHostKind;
  }

  private resolveNoticeTargetChannel(
    preferAlert = false,
    sourcePlatform?: string,
    loopId?: string,
  ): string {
    if (loopId !== undefined) {
      const loopCh = this.loopNoticeChannels.get(loopId);
      if (loopCh !== undefined) {
        return loopCh;
      }
    }
    if (preferAlert && this.alertChannelId !== null) {
      return this.alertChannelId;
    }
    if (this.ownerRoutingMode === 'source_follows' && sourcePlatform !== undefined) {
      const matchedDm = this.findOwnerDmForPlatform(sourcePlatform);
      if (matchedDm !== undefined) {
        return matchedDm;
      }
      const matchedHub = this.findHubForPlatform(sourcePlatform);
      if (matchedHub !== undefined) {
        return matchedHub;
      }
    }
    if (this.defaultOwnerNoticeChannelId !== null) {
      return this.defaultOwnerNoticeChannelId;
    }
    const firstDm = this.ownerBotDmChannelIds.values().next().value;
    if (firstDm !== undefined) {
      return firstDm;
    }
    const firstHub = this.verifiedOwnerOnlyHubIds.values().next().value;
    if (firstHub !== undefined) {
      return firstHub;
    }
    return 'web:control';
  }

  private resolveLarkAckIdentityMode(skeleton: SignalSkeleton): 'bot' | 'user' {
    if (skeleton.source !== 'lark') {
      return 'bot';
    }
    const chId = skeleton.channel.id;
    // I-008-2: Never use 'user' identity on owner Bot DM or verified ownerOnly Hub
    if (this.isOwnerBotDmChannel(chId) || this.verifiedOwnerOnlyHubIds.has(chId)) {
      return 'bot';
    }
    // I-008-9: Colleague p2p DM (`dmPeer !== 'self_bot'`) is always bot-absent -> use 'user'
    if (skeleton.channel.kind === 'dm' && skeleton.channel.dmPeer !== 'self_bot') {
      return 'user';
    }
    // Group/topic_group with @owner (`at_me`) or `@all` (`at_all`) -> use 'user' so bot-absent groups still receive Get ack
    if (skeleton.channel.kind === 'group' || skeleton.channel.kind === 'topic_group') {
      const ownerParty = this.profile.data.lexicon.parties.find(
        (p) => p.id === this.profile.data.persona.ownerPartyId,
      );
      const ownerLarkRefs = new Set<string>(
        (ownerParty?.senderRefs ?? [])
          .filter((r) => r.source === 'lark')
          .map((r) => r.ref),
      );
      const isAtMeOrAtAll = skeleton.refs.mentions.some(
        (m) => m === 'all' || m === '@_all' || ownerLarkRefs.has(m),
      );
      if (isAtMeOrAtAll) {
        return 'user';
      }
    }
    return 'bot';
  }

  private persistAckReactionIdentityMode(signalId: SignalId, identityMode: 'bot' | 'user'): void {
    const existing = this.ackReactionMetaBySignal.get(signalId);
    this.ackReactionMetaBySignal.set(signalId, {
      ...(existing?.reactionId !== undefined ? { reactionId: existing.reactionId } : {}),
      identityMode,
    });
    this.store.setMeta(`ack_react_mode:${signalId}`, identityMode);
  }

  private async lookupStoredAckReaction(
    signalId: SignalId,
    rawSourceId: string | undefined,
    channelId: string | undefined,
  ): Promise<{ readonly reactionId?: string; readonly identityMode?: 'bot' | 'user' }> {
    const cached = this.ackReactionMetaBySignal.get(signalId);
    const storedModeRaw = this.store.getMeta(`ack_react_mode:${signalId}`);
    let identityMode: 'bot' | 'user' | undefined =
      cached?.identityMode ??
      (storedModeRaw === 'user' || storedModeRaw === 'bot' ? storedModeRaw : undefined);
    let reactionId: string | undefined = cached?.reactionId;

    try {
      const inspect = await this.client.outboxInspect({ limit: 200 });
      const candidates = new Set<string>([`react:ack:${signalId}`, `react:eyes:${signalId}`]);
      const match = inspect.entries.find((e) => candidates.has(e.outboxId));
      if (match !== undefined) {
        if (match.reactionOpJson !== null && match.reactionOpJson !== undefined) {
          try {
            const parsedOp: unknown = JSON.parse(match.reactionOpJson);
            if (parsedOp !== null && typeof parsedOp === 'object') {
              const modeVal: unknown = Reflect.get(parsedOp, 'identityMode');
              if (modeVal === 'user' || modeVal === 'bot') {
                identityMode = modeVal;
              }
            }
          } catch {
            // ignore malformed reactionOpJson
          }
        }
        if (match.externalMessageId !== null && match.externalMessageId.startsWith('reaction:')) {
          const stripped = match.externalMessageId.slice('reaction:'.length).trim();
          let targetMessageTs = rawSourceId ?? '';
          if (channelId !== undefined && targetMessageTs.startsWith(`${channelId}:`)) {
            targetMessageTs = targetMessageTs.slice(channelId.length + 1);
          }
          if (stripped.length > 0 && stripped !== targetMessageTs) {
            reactionId = stripped;
          }
        }
      }
    } catch {
      // use cached/persisted fallback
    }

    return {
      ...(reactionId !== undefined ? { reactionId } : {}),
      ...(identityMode !== undefined ? { identityMode } : {}),
    };
  }

  private async removeAckReactionForSignal(sigId: SignalId, state: State): Promise<void> {
    const sig = getSignal(state, sigId);
    const reactSpec = getPlatformReactionSpec(sig?.source);
    if (sig === undefined || reactSpec === null) return;
    const stored =
      sig.source === 'lark'
        ? await this.lookupStoredAckReaction(sigId, sig.sourceId, sig.channel?.id)
        : {};
    try {
      await this.client.noticeSubmit({
        mode: 'reaction',
        outboxId: `react:ack:rm:${sigId}`,
        signalId: sigId,
        action: 'remove',
        emoji: reactSpec.ackEmoji,
        ...(stored.reactionId !== undefined ? { reactionId: stored.reactionId } : {}),
        ...(stored.identityMode !== undefined ? { identityMode: stored.identityMode } : {}),
      });
    } catch {
      // Non-fatal if bot cannot modify reaction
    }
  }

  private async emitOwnerAlert(
    noticeId: string,
    title: string,
    body: string,
    opts?: {
      readonly channelId?: string;
      readonly itemId?: string;
      readonly upsertKey?: string;
      readonly pinInChannel?: boolean;
      readonly actions?: readonly NoticeActionButtonSpec[];
    },
  ): Promise<void> {
    const channelId = opts?.channelId ?? this.resolveNoticeTargetChannel(true);
    try {
      await this.client.noticeSubmit({
        mode: 'notice',
        outboxId: noticeId,
        channelId,
        partyId: this.profile.data.persona.ownerPartyId,
        title,
        body,
        ...(opts?.itemId !== undefined ? { itemId: opts.itemId } : {}),
        ...(opts?.upsertKey !== undefined ? { upsertKey: opts.upsertKey } : {}),
        ...(opts?.pinInChannel === true ? { pinInChannel: true } : {}),
        ...(opts?.actions !== undefined ? { actions: [...opts.actions] } : {}),
      });
    } catch (err) {
      this.onLog?.('warn', 'notice_submit_failed', {
        noticeId,
        channelId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private async submitSystemCommandIdempotent(
    id: string,
    type: string,
    payload: Record<string, unknown>,
    expectedRev?: number,
  ): Promise<boolean> {
    const res = await this.client.submit({
      id,
      type,
      actor: 'system',
      ...(expectedRev !== undefined ? { expectedRev } : {}),
      payload,
    });
    if ('outcome' in res && res.outcome === 'accepted') {
      return true;
    }
    if ('outcome' in res && res.outcome === 'rejected') {
      if (res.rejection.code === 'already_exists') {
        return false;
      }
      throw new Error(
        `Kernel rejected ${type} (${id}): ${res.rejection.code}: ${res.rejection.message}`,
      );
    }
    throw new Error(`Command ${type} (${id}) returned unknown outcome`);
  }

  private async ingestInternalSignal(input: {
    readonly source: 'internal:loop' | 'internal:tell' | 'internal:lamb' | 'internal:watch' | 'internal:audit';
    readonly sourceId: string;
    readonly channelId: string;
    readonly senderRef: string;
    readonly body: string;
    readonly targetParty?: PartyId;
  }): Promise<string> {
    const signalId = `${input.source}:${input.sourceId}`;
    const bodyHash = sha256(input.body);
    const bodyBytes = Buffer.byteLength(input.body, 'utf8');
    const now = this.clock();
    const res = await this.client.signalIngest(
      {
        id: `orch_sig:${signalId}`,
        type: 'signal.record',
        actor: 'system',
        payload: {
          skeleton: {
            signalId,
            source: input.source,
            sourceId: input.sourceId,
            channel: { id: input.channelId, kind: 'internal' },
            sender: { ref: input.senderRef, kind: 'system' },
            sentAt: now,
            refs: { mentions: input.targetParty !== undefined ? [input.targetParty] : [] },
            contentType: 'text',
            bodyHash,
            bodyBytes,
          },
        },
      },
      input.body,
    );
    if ('outcome' in res && res.outcome === 'rejected' && res.rejection.code !== 'already_exists') {
      throw new Error(
        `Failed to ingest internal signal '${signalId}': ${res.rejection.code}: ${res.rejection.message}`,
      );
    }
    return signalId;
  }

  /**
   * Startup initialization & crash recovery (I-007-8):
   * - Reconciles orphan run PIDs
   * - Reports any interrupted `lamb_runs` back to their parent party WITHOUT respawning
   * - Rebuilds `TriageIndex` & `SessionIndex` from committed events
   * - Recovers any `dispatched` deliveries via `DeliveryRunner.recoverDispatchedDeliveries`
   */
  async initialize(): Promise<void> {
    if (this.started) return;
    this.started = true;

    const storedOwnerDmsRaw = this.store.getMeta('ownerBotDmChannelIds');
    if (this.ownerBotDmChannelIds.size === 0 && storedOwnerDmsRaw !== null) {
      try {
        const parsed: unknown = JSON.parse(storedOwnerDmsRaw);
        if (Array.isArray(parsed)) {
          for (const entry of parsed) {
            if (typeof entry === 'string' && entry.trim().length > 0) {
              this.ownerBotDmChannelIds.add(entry.trim());
            }
          }
        }
      } catch {
        // ignore corrupt meta
      }
    }
    const storedOwnerDm = this.store.getMeta('ownerBotDmChannelId');
    if (this.ownerBotDmChannelIds.size === 0 && storedOwnerDm !== null && storedOwnerDm.trim().length > 0) {
      this.ownerBotDmChannelIds.add(storedOwnerDm.trim());
    }

    // 1. Clean up orphan run PID files left by any previous hard crash
    await reconcileOrphanRunPids(this.dataDir, () => Promise.resolve(true));

    // 2. Recover interrupted lambs (I-007-8: NEVER respawn interrupted lamb; report back to parent!)
    const interruptedLambs = this.store.listLambRuns('running');
    const now = this.clock();
    for (const lamb of interruptedLambs) {
      if (lamb.pgid !== null) {
        await killProcessGroup(lamb.pgid, 1_000).catch(() => undefined);
      }
      this.store.upsertLambRun({
        ...lamb,
        status: 'interrupted',
        finishedAt: now,
        summary: 'Interrupted by orchestrator restart; not auto-respawned.',
      });
      await this.ingestInternalSignal({
        source: 'internal:lamb',
        sourceId: `interrupted:${lamb.lambId}`,
        channelId: `internal:lamb:${lamb.parentPartyId}`,
        senderRef: `lamb_${lamb.lambId}`,
        targetParty: lamb.parentPartyId,
        body: JSON.stringify({
          kind: 'lamb_interrupted',
          lambId: lamb.lambId,
          parentPartyId: lamb.parentPartyId,
          itemId: lamb.itemId,
          taskFilePath: lamb.taskFilePath,
          message:
            'Lamb process was interrupted by orchestrator restart and will NOT be respawned automatically. Inspect task status before deciding whether to re-delegate.',
        }),
      });
    }

    // 3. Rebuild TriageIndex from committed event log
    let rebuildAfterSeq = 0;
    let idx = createEmptyTriageIndex();
    while (true) {
      const page = await this.client.readEvents(rebuildAfterSeq, 500, 0);
      if (page.events.length === 0) break;
      for (const row of page.events) {
        const parsed = EventSchema.safeParse(row.event);
        if (parsed.success) {
          idx = evolveTriageIndex(idx, parsed.data, row.seq);
        }
        rebuildAfterSeq = Math.max(rebuildAfterSeq, row.seq);
      }
      if (page.events.length < 500) break;
    }
    this.triageIndex = idx;

    // 4. Rebuild SessionIndex from authoritative kernel state and recover in-flight dispatched deliveries
    const { state } = await this.fetchKernelState();
    this.sessionIndex = rebuildSessionIndexFromState(state);

    // Load latest outbox start-cards (U-104) & ack reaction identity/ID metadata across restarts (I-008-9)
    try {
      const inspect = await this.client.outboxInspect({ limit: 200 });
      for (const entry of inspect.entries) {
        if (entry.startCard === true && entry.externalMessageId !== null) {
          this.startCardRootIds.add(entry.externalMessageId);
        }
        if (entry.outboxId.startsWith('react:ack:') && !entry.outboxId.startsWith('react:ack:rm:')) {
          const sigId = entry.outboxId.slice('react:ack:'.length);
          let identityMode: 'bot' | 'user' | undefined;
          if (entry.reactionOpJson !== null && entry.reactionOpJson !== undefined) {
            try {
              const parsedOp: unknown = JSON.parse(entry.reactionOpJson);
              if (parsedOp !== null && typeof parsedOp === 'object') {
                const m: unknown = Reflect.get(parsedOp, 'identityMode');
                if (m === 'bot' || m === 'user') identityMode = m;
              }
            } catch {
              // ignore malformed json
            }
          }
          const extId = entry.externalMessageId;
          const reactionId =
            extId !== null && extId.startsWith('reaction:')
              ? extId.slice('reaction:'.length).trim() || undefined
              : undefined;
          if (sigId.length > 0 && (identityMode !== undefined || reactionId !== undefined)) {
            this.ackReactionMetaBySignal.set(sigId, {
              ...(reactionId !== undefined ? { reactionId } : {}),
              ...(identityMode !== undefined ? { identityMode } : {}),
            });
            if (identityMode !== undefined) {
              this.store.setMeta(`ack_react_mode:${sigId}`, identityMode);
            }
          }
        }
      }
    } catch {
      // ignore if outbox empty
    }

    await this.syncVerifiedHubChannelsFromDaemon();

    await this.deliveryRunner.recoverDispatchedDeliveries((d) =>
      this.resolveHostKindForParty(d.targetParty, state),
    );

    // Recover any `started` deliveries from before restart that already committed a receipt
    // on fire-and-forget hosts (`!ownsProcess`), so sessions are never left permanently locked.
    for (const del of listDeliveries(state)) {
      if (del.status !== 'started' || del.receipt === undefined) continue;
      const hostKind = this.resolveHostKindForParty(del.targetParty, state);
      const host = this.hosts.get(hostKind);
      if (host !== undefined && !host.capabilities.ownsProcess) {
        await this.deliveryRunner.finishActiveRunOnReceipt(del.id).catch(() => undefined);
      }
    }
  }

  /**
   * Starts the background event consumer + watchdog loops.
   */
  async start(externalSignal?: AbortSignal): Promise<void> {
    await this.initialize();
    if (this.abortController !== null) return;

    const ac = new AbortController();
    this.abortController = ac;
    if (externalSignal !== undefined) {
      if (externalSignal.aborted) {
        ac.abort();
      } else {
        externalSignal.addEventListener('abort', () => ac.abort(), { once: true });
      }
    }

    this.eventLoopPromise = this.runMainLoop(ac.signal);
    this.watchdogTimer = setInterval(() => {
      if (!ac.signal.aborted) {
        void this.runWatchdogTick(this.clock()).catch((err: unknown) => {
          this.onLog?.('warn', 'watchdog_tick_error', {
            error: err instanceof Error ? err.message : String(err),
          });
        });
      }
    }, this.watchdogIntervalMs);
    this.watchdogTimer.unref();
  }

  /**
   * Stage 1 of strict 3-stage shutdown (I-007-6):
   * Stops event loop & watchdog, terminates managed CLI lamb process groups, and leaves
   * desktop in-flight deliveries for restart `recoverDispatchedDeliveries`.
   */
  async stop(): Promise<void> {
    if (this.watchdogTimer !== null) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
    if (this.abortController !== null) {
      this.abortController.abort();
      this.abortController = null;
    }
    if (this.eventLoopPromise !== null) {
      await this.eventLoopPromise.catch(() => undefined);
      this.eventLoopPromise = null;
    }
    this.deliveryRunner.stopEventWatcher();
    for (const [lambId, pgid] of this.activeLambPgids.entries()) {
      await killProcessGroup(pgid, 1_500).catch(() => undefined);
      this.activeLambPgids.delete(lambId);
    }
    this.store.close();
  }

  private async runMainLoop(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      try {
        await this.stepOnce();
      } catch (err) {
        if (!signal.aborted) {
          this.onLog?.('error', 'orchestrator_step_error', {
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      if (signal.aborted) break;
      await new Promise<void>((res) => {
        const t = setTimeout(res, this.pollIntervalMs);
        t.unref();
        const onAbort = (): void => {
          clearTimeout(t);
          res();
        };
        signal.addEventListener('abort', onAbort, { once: true });
      });
    }
  }

  /**
   * Executes one deterministic pass: consume new events -> plan/dispatch ledger-folded pending deliveries.
   * Exposed publicly for deterministic crash-recovery & T1 tests!
   */
  async stepOnce(): Promise<{
    readonly eventsProcessed: number;
    readonly deliveriesDispatched: number;
  }> {
    if (!this.started) {
      await this.initialize();
    }
    const eventsProcessed = await this.processCommittedEventsOnce();
    const deliveriesDispatched = await this.dispatchPendingDeliveriesOnce();
    return { eventsProcessed, deliveriesDispatched };
  }

  async processCommittedEventsOnce(limit = 100): Promise<number> {
    const cursor = this.store.getEventCursor();
    const page = await this.client.readEvents(cursor, limit, 0);
    if (page.events.length === 0) {
      return 0;
    }

    let processed = 0;
    for (const row of page.events) {
      const parsed = EventSchema.safeParse(row.event);
      if (!parsed.success) {
        this.store.setEventCursor(row.seq, this.clock());
        processed += 1;
        continue;
      }
      const ev = parsed.data;
      this.triageIndex = evolveTriageIndex(this.triageIndex, ev, row.seq);
      await this.deliveryRunner.handleCommittedEvent(ev);
      await this.handleCommittedEvent(ev);
      // I-007-8: ONLY advance `event_cursor` AFTER every deterministic side effect commits!
      this.store.setEventCursor(row.seq, this.clock());
      processed += 1;
    }
    return processed;
  }

  private async handleCommittedEvent(ev: Event): Promise<void> {
    if (ev.type === 'policy.applied') {
      // I-007-9: Single authoritative profile hot-reload keyed by digest
      const ver = ev.payload.version;
      if (/^[0-9a-f]{64}$/i.test(ver)) {
        const loaded = loadProfileSnapshotByDigest(this.dataDir, ver);
        if (loaded !== null) {
          this.profile = loaded;
          this.store.setMeta('profileDigest', loaded.digest);
        }
      }
      return;
    }

    if (ev.type === 'item.opened') {
      if (this.verifiedOwnerOnlyHubIds.size > 0) {
        const { state } = await this.fetchKernelState();
        const opened = getItem(state, ev.payload.itemId);
        if (opened !== undefined) {
          await this.mirrorItemToVerifiedHub(
            opened,
            this.locale === 'zh-CN'
              ? '新事项已立案并同步到聚合台。'
              : 'Item opened and synced to Hub.',
            state,
          );
        }
        await this.upsertHubPinnedIndex(
          state,
          extractSourcePlatformForItem(opened, state),
          extractLoopIdForItem(opened, state),
        );
      }
      return;
    }

    if (ev.type === 'item.handedOff') {
      // U-090: Announce handoff in source-matched Hub/Owner channel + update Hub T-n mirror & pinned index
      const { state } = await this.fetchKernelState();
      const moved = getItem(state, ev.payload.itemId);
      const sourcePlatform = extractSourcePlatformForItem(moved, state);
      const loopId = extractLoopIdForItem(moved, state);
      await this.emitOwnerAlert(
        `handoff:${ev.payload.itemId}:${ev.payload.to}:${String(ev.at)}`,
        `Item Handed Off (${ev.payload.itemId})`,
        `Item '${ev.payload.itemId}' handed off from ${ev.payload.from} to ${ev.payload.to}.`,
        {
          channelId: this.resolveNoticeTargetChannel(false, sourcePlatform, loopId),
          itemId: ev.payload.itemId,
        },
      );
      if (this.verifiedOwnerOnlyHubIds.size > 0) {
        if (moved !== undefined) {
          await this.mirrorItemToVerifiedHub(
            moved,
            this.locale === 'zh-CN'
              ? `事项已从 ${ev.payload.from} 转交给 ${ev.payload.to}。`
              : `Item handed off from ${ev.payload.from} to ${ev.payload.to}.`,
            state,
          );
        }
        await this.upsertHubPinnedIndex(state, sourcePlatform, loopId);
      }
      return;
    }

    if (ev.type === 'item.closed') {
      // U-021: Auto-close `oneshot` sessions bound to this item's responsible party if no other open items remain
      // U-046 / I-008-9: Remove semantic ack reaction on inbound signals attached to the closed item
      const { state } = await this.fetchKernelState();
      const closedItem = getItem(state, ev.payload.itemId);
      if (closedItem !== undefined) {
        this.store.resolveOwnerEchoesForItem(closedItem.id, this.clock());
        for (const sigId of closedItem.signals) {
          await this.removeAckReactionForSignal(sigId, state);
        }
        const remainingForParty = listItems(state).some(
          (it) => it.status === 'open' && it.responsible === closedItem.responsible,
        );
        if (!remainingForParty) {
          for (const sess of listSessions(state)) {
            if (
              sess.partyId === closedItem.responsible &&
              sess.lifecycle === 'oneshot' &&
              sess.status === 'open'
            ) {
              await this.submitSystemCommandIdempotent(
                `auto_close_oneshot:${sess.hostSessionRef}:${closedItem.id}`,
                'session.close',
                {
                  hostSessionRef: sess.hostSessionRef,
                  reason: `oneshot_item_closed:${closedItem.id}`,
                },
              );
            }
          }
        }
        if (this.verifiedOwnerOnlyHubIds.size > 0) {
          await this.mirrorItemToVerifiedHub(
            closedItem,
            this.locale === 'zh-CN' ? '事项已结案关闭。' : 'Item closed.',
            state,
          );
          await this.upsertHubPinnedIndex(
            state,
            extractSourcePlatformForItem(closedItem, state),
            extractLoopIdForItem(closedItem, state),
          );
        }
      }
      return;
    }

    if (ev.type === 'delivery.reported') {
      const { state } = await this.fetchKernelState();
      const del = getDelivery(state, ev.payload.deliveryId);
      if (del !== undefined) {
        const hostKind = this.resolveHostKindForParty(del.targetParty, state);
        const host = this.hosts.get(hostKind);
        if (del.status === 'started' && host !== undefined && !host.capabilities.ownsProcess) {
          await this.deliveryRunner.finishActiveRunOnReceipt(del.id).catch(() => undefined);
        }
      }
      if (del?.itemId !== undefined) {
        this.store.resolveOwnerEchoesForItem(del.itemId, this.clock());
        // U-046 / I-008-9: Remove semantic ack reaction when the session completes/reports on attached signals
        for (const sigId of del.signalIds) {
          await this.removeAckReactionForSignal(sigId, state);
        }
      }
      return;
    }

    if (ev.type === 'intent.judged') {
      // U-129: Bus running dangerous command -> alert owner + carbon-copy audit party!
      const p = ev.payload;
      const intent = p.intent;
      if (intent === undefined) return;
      const tagNames = intent.tags.map((t) => t.tag);
      const isDangerous =
        p.decision !== 'allow' ||
        tagNames.includes('destructive') ||
        tagNames.includes('prod_write') ||
        tagNames.includes('owner_credential');
      if (
        intent.actor === this.profile.data.persona.triagePartyId &&
        intent.kind === 'do' &&
        isDangerous
      ) {
        const resRef = intent.resource?.ref ?? 'n/a';
        await this.emitOwnerAlert(
          `bus-danger:${p.intentId}`,
          `Triage Bus Dangerous Command Audit`,
          `Triage bus (${intent.actor}) attempted '${intent.kind}' tags=[${tagNames.join(',')}] decision=${p.decision} resource=${resRef}`,
        );
        if (this.auditCopyPartyId !== null && this.auditCopyPartyId !== intent.actor) {
          await this.ingestInternalSignal({
            source: 'internal:audit',
            sourceId: `bus-danger:${p.intentId}`,
            channelId: `internal:audit:${this.auditCopyPartyId}`,
            senderRef: 'orchestrator',
            targetParty: this.auditCopyPartyId,
            body: `Audit alert: triage bus (${intent.actor}) attempted tags=[${tagNames.join(',')}] decision=${p.decision} resource=${resRef}`,
          });
        }
      }
      return;
    }

    if (ev.type === 'signal.recorded') {
      await this.handleSignalEvent(ev.payload.skeleton, 1, false);
      return;
    }

    if (ev.type === 'signal.revised' || ev.type === 'signal.redacted') {
      const { state } = await this.fetchKernelState();
      const sigId = ev.payload.signalId;
      const sigState = getSignal(state, sigId);
      const facts = this.triageIndex.signals.get(sigId);
      if (sigState !== undefined && facts !== undefined) {
        const bodyBytes =
          sigState.bodyHash === EMPTY_BODY_SHA256
            ? 0
            : ev.type === 'signal.revised' &&
                ev.payload.bodyHash === sigState.bodyHash &&
                ev.payload.bodyBytes > 0
              ? ev.payload.bodyBytes
              : 1;
        const skeleton: SignalSkeleton = {
          signalId: sigId,
          source: facts.source,
          sourceId: facts.sourceId,
          channel: facts.channel,
          sender: facts.sender,
          sentAt: facts.sentAt,
          refs: facts.refs,
          contentType: facts.contentType,
          bodyHash: sigState.bodyHash,
          bodyBytes,
        };
        await this.handleSignalEvent(skeleton, sigState.rev, sigState.redacted);
      }
    }
  }

  private async fetchSignalBodySafe(signalId: SignalId): Promise<string | null> {
    try {
      const res = await this.client.signalBody(signalId);
      return res.body;
    } catch {
      return null;
    }
  }

  private async handleSignalEvent(
    skeleton: SignalSkeleton,
    signalRev: number,
    isRedacted: boolean,
  ): Promise<void> {
    const body = isRedacted ? null : await this.fetchSignalBodySafe(skeleton.signalId);

    // 1. Control plane commands (`internal:control` submitted via `control.submit`)
    if (skeleton.source === 'internal:control') {
      await this.handleControlSignal(skeleton.signalId, body);
      return;
    }

    // 2. Internal signals (`internal:loop|tell|lamb|watch|audit`) routed directly to target party (U-007)
    if (
      skeleton.source === 'internal:loop' ||
      skeleton.source === 'internal:tell' ||
      skeleton.source === 'internal:lamb' ||
      skeleton.source === 'internal:watch' ||
      skeleton.source === 'internal:audit'
    ) {
      await this.routeInternalSignal(skeleton, body);
      return;
    }

    // 3. Interactive button clicks (`contentType === 'click'`, U-003 / U-107)
    if (skeleton.contentType === 'click') {
      await this.handleClickSignal(skeleton, body);
      return;
    }

    // 4. External / Web human & bot messages
    const { state } = await this.fetchKernelState();
    const liveSig = getSignal(state, skeleton.signalId);
    if (liveSig === undefined) {
      return;
    }
    // If a newer revision or redaction has already committed in the ledger ahead of this event
    // (e.g. `signal.revised` / `signal.redacted` arrived before the orchestrator consumed `signal.recorded`),
    // skip the superseded revision cleanly — the subsequent event in the log will triage the latest rev!
    if (liveSig.rev > signalRev || (liveSig.redacted && !isRedacted)) {
      return;
    }
    const ownerPartyId = this.profile.data.persona.ownerPartyId;
    const senderParty =
      skeleton.source === 'web' && skeleton.sender.ref === ownerPartyId
        ? ownerPartyId
        : this.profile.partyBySenderKey.get(`${skeleton.source}\0${skeleton.sender.ref}`)?.id;

    // 4a. Check owner commands strictly gated by I-007-3 / I-008-1 surface rules!
    const parsedCmd = parseOwnerCommandText(body);
    if (parsedCmd !== null && senderParty === ownerPartyId) {
      if (
        skeleton.channel.id !== 'web:control' &&
        !this.isOwnerBotDmChannel(skeleton.channel.id)
      ) {
        // Re-sync live verified ownerOnly Hub & ownerBotDm sets from sd2d before trusting any external channel!
        await this.syncVerifiedHubChannelsFromDaemon();
      }
      const rootRef = skeleton.refs.thread ?? skeleton.refs.root ?? skeleton.refs.replyTo;
      const isStartCardThread =
        rootRef !== undefined && this.startCardRootIds.has(rootRef);
      const auth = authorizeOwnerCommandSurface(parsedCmd, {
        senderPartyId: senderParty,
        ownerPartyId,
        contentType: skeleton.contentType,
        channelId: skeleton.channel.id,
        ownerBotDmChannelIds: this.ownerBotDmChannelIds,
        verifiedOwnerOnlyHubIds: this.verifiedOwnerOnlyHubIds,
        isStartCardThread,
      });
      if (auth.authorized) {
        this.onCrashTestHook?.('after_command_before_apply');
        await this.executeOwnerCommand(skeleton, signalRev, parsedCmd, state);
        const cmdReactSpec = getPlatformReactionSpec(skeleton.source);
        if (cmdReactSpec !== null) {
          try {
            await this.client.noticeSubmit({
              mode: 'reaction',
              outboxId: `react:done:${skeleton.signalId}`,
              signalId: skeleton.signalId,
              action: 'add',
              emoji: cmdReactSpec.ownerDoneEmoji,
            });
          } catch {
            // Non-fatal
          }
        }
        return;
      }
    }

    // 4b. Owner context handling in colleague DM (`dmPeer === 'other'`) or group (`U-006`, `U-082`, `U-084`)
    if (
      senderParty === ownerPartyId &&
      isHumanTextContentType(skeleton.contentType) &&
      !this.isOwnerBotDmChannel(skeleton.channel.id)
    ) {
      await this.handleOwnerContextSignal(skeleton, body, state);
      if (skeleton.channel.kind === 'dm' && skeleton.channel.dmPeer === 'other') {
        // Record triage handled as owner_context — NEVER execute commands or auto_reply!
        await this.submitSystemCommandIdempotent(
          `tri:${skeleton.signalId}:${String(signalRev)}`,
          'signal.triage',
          {
            signalId: skeleton.signalId,
            signalRev,
            profileVersion: this.profile.version,
            disposition: 'handled',
            action: 'owner_context',
            ruleId: 'builtin:owner_context',
            items: [],
            facts: { tickets: [], guards: [] },
          },
        );
        return;
      }
    }

    // 4c. Deterministic signal triage planner covering ALL 10 TriagePlan['kind'] branches
    const plan = planSignalTriage({
      state,
      index: this.triageIndex,
      signal: skeleton,
      signalRev,
      signalRedacted: isRedacted,
      body,
      profile: this.profile,
      now: this.clock(),
    });

    if (plan.kind === 'already_triaged') {
      return;
    }

    // Enforce I-007-3 even if profile.routing.ownerCommands matched in an unauthorized channel!
    if (plan.kind === 'command') {
      const cmdFromPlan = parseOwnerCommandText(body);
      const rootRef = skeleton.refs.thread ?? skeleton.refs.root ?? skeleton.refs.replyTo;
      const isStartCardThread =
        rootRef !== undefined && this.startCardRootIds.has(rootRef);
      const auth =
        cmdFromPlan !== null
          ? authorizeOwnerCommandSurface(cmdFromPlan, {
              senderPartyId: senderParty,
              ownerPartyId,
              contentType: skeleton.contentType,
              channelId: skeleton.channel.id,
              ownerBotDmChannelIds: this.ownerBotDmChannelIds,
              verifiedOwnerOnlyHubIds: this.verifiedOwnerOnlyHubIds,
              isStartCardThread,
            })
          : { authorized: false, reason: 'unrecognized_command' };
      if (!auth.authorized) {
        // Unauthorized channel surface (e.g. public group or colleague DM) -> record ignored/handled without running command!
        await this.submitSystemCommandIdempotent(
          `tri:${skeleton.signalId}:${String(signalRev)}`,
          'signal.triage',
          {
            signalId: skeleton.signalId,
            signalRev,
            profileVersion: this.profile.version,
            disposition: 'ignored',
            action: 'unauthorized_command_surface',
            ruleId: 'builtin:owner_command_surface_guard',
            items: [],
            facts: plan.facts,
          },
        );
        return;
      }
      if (cmdFromPlan !== null) {
        this.onCrashTestHook?.('after_command_before_apply');
        await this.executeOwnerCommand(skeleton, signalRev, cmdFromPlan, state);
        return;
      }
    }

    // U-131: auto_reply strictly restricted to dmPeer === 'self_bot' && sender !== owner
    if (plan.kind === 'auto_reply') {
      if (
        skeleton.channel.kind === 'dm' &&
        skeleton.channel.dmPeer === 'self_bot' &&
        senderParty !== ownerPartyId
      ) {
        await this.client.noticeSubmit({
          mode: 'auto_reply',
          outboxId: `autoreply:${skeleton.signalId}`,
          signalId: skeleton.signalId,
          ruleId: plan.ruleId,
        });
      }
      for (const cmd of plan.commands) {
        await this.submitSystemCommandIdempotent(cmd.id, cmd.type, cmd.payload, cmd.expectedRev);
      }
      return;
    }

    // Submit deterministic triage commands (item.open, item.attachSignal, obligation.create, signal.triage)
    for (const cmd of plan.commands) {
      await this.submitSystemCommandIdempotent(cmd.id, cmd.type, cmd.payload, cmd.expectedRev);
    }

    // For `delivered` kind (channel-bound direct delivery without item), open/attach item deterministically
    if (plan.kind === 'delivered' && plan.deliverToPartyId !== undefined) {
      const directItemId = `sig_item:${skeleton.signalId}`;
      await this.submitSystemCommandIdempotent(
        `orch_open_del:${skeleton.signalId}`,
        'item.open',
        {
          itemId: directItemId,
          title: (body ?? skeleton.signalId).slice(0, 80),
          responsible: plan.deliverToPartyId,
          signals: [skeleton.signalId],
        },
      );
    }

    // Track owner echoes for 5-minute bring-back (`U-058`/`U-106`)
    if (
      senderParty === ownerPartyId &&
      this.isOwnerBotDmChannel(skeleton.channel.id) &&
      plan.attachedItems.length > 0
    ) {
      const primaryItem = plan.attachedItems[0];
      if (primaryItem !== undefined) {
        const fresh = await this.fetchKernelState();
        const item = getItem(fresh.state, primaryItem);
        if (item !== undefined) {
          this.store.recordOwnerEcho({
            echoId: `echo:${skeleton.signalId}`,
            signalId: skeleton.signalId,
            itemId: item.id,
            targetParty: item.responsible,
            channelId: skeleton.channel.id,
            createdAt: this.clock(),
          });
        }
      }
    }

    // U-046 / I-008-9: Add semantic ack reaction by source platform when an inbound message is attached to an item
    const inboundReactSpec = getPlatformReactionSpec(skeleton.source);
    if (
      inboundReactSpec !== null &&
      (plan.kind === 'opened' || plan.kind === 'coalesced' || plan.kind === 'held' || plan.kind === 'delivered')
    ) {
      const isOwnerReply = senderParty === ownerPartyId;
      const reactionIdentityMode =
        !isOwnerReply && skeleton.source === 'lark'
          ? this.resolveLarkAckIdentityMode(skeleton)
          : undefined;
      try {
        await this.client.noticeSubmit({
          mode: 'reaction',
          outboxId: isOwnerReply
            ? `react:done:${skeleton.signalId}`
            : `react:ack:${skeleton.signalId}`,
          signalId: skeleton.signalId,
          action: 'add',
          emoji: isOwnerReply ? inboundReactSpec.ownerDoneEmoji : inboundReactSpec.ackEmoji,
          ...(reactionIdentityMode !== undefined ? { identityMode: reactionIdentityMode } : {}),
        });
        if (!isOwnerReply && reactionIdentityMode !== undefined) {
          this.persistAckReactionIdentityMode(skeleton.signalId, reactionIdentityMode);
        }
      } catch {
        // Bot may not be in channel (documented U-046 partial degradation)
      }
    }

    // Optional crash-test injection point right after triage commits & before delivery planning!
    this.onCrashTestHook?.('after_triage_before_plan');
  }

  private async handleOwnerContextSignal(
    skeleton: SignalSkeleton,
    body: string | null,
    state: State,
  ): Promise<void> {
    const ownerPartyId = this.profile.data.persona.ownerPartyId;
    const now = this.clock();

    // 1. U-082: 10-minute owner correction window -> system disputes inferred claim with evidenceSignalId!
    if (isOwnerCorrectionText(body)) {
      for (const ob of listObligations(state)) {
        if (
          ob.debtor === ownerPartyId &&
          ob.status === 'claimed' &&
          ob.claimSource === 'inferred' &&
          ob.claimedAt !== undefined &&
          now - ob.claimedAt <= 600_000
        ) {
          await this.submitSystemCommandIdempotent(
            `dispute_inferred:${ob.id}:${skeleton.signalId}`,
            'obligation.dispute',
            {
              obligationId: ob.id,
              reason: `owner_correction_within_10m:${skeleton.signalId}`,
              evidenceSignalId: skeleton.signalId,
            },
          );
        }
      }
      return;
    }

    // 2. U-084: Owner replied elsewhere -> mark open owner decision obligation as `inferred` claim so creditor session verifies!
    const channelItems = new Set<string>();
    for (const item of listItems(state)) {
      if (item.status !== 'open') continue;
      for (const sId of item.signals) {
        const s = getSignal(state, sId);
        if (s?.channel?.id === skeleton.channel.id) {
          channelItems.add(item.id);
          break;
        }
      }
    }
    for (const ob of listObligations(state)) {
      if (
        ob.status === 'open' &&
        ob.debtor === ownerPartyId &&
        channelItems.has(ob.itemId)
      ) {
        await this.submitSystemCommandIdempotent(
          `claim_inferred:${ob.id}:${skeleton.signalId}`,
          'obligation.claim',
          {
            obligationId: ob.id,
            source: 'inferred',
            note: `owner_context in ${skeleton.channel.id} (${skeleton.signalId})`,
          },
        );
      }
    }
  }

  private async executeOwnerCommand(
    skeleton: SignalSkeleton,
    signalRev: number,
    cmd: NonNullable<ReturnType<typeof parseOwnerCommandText>>,
    state: State,
  ): Promise<void> {
    const cmdPlatform = extractPlatformFromChannelId(skeleton.channel.id);
    const replyCh =
      skeleton.channel.id === 'web:control' ||
      this.isOwnerBotDmChannel(skeleton.channel.id) ||
      this.verifiedOwnerOnlyHubIds.has(skeleton.channel.id)
        ? skeleton.channel.id
        : this.resolveNoticeTargetChannel(false, cmdPlatform);

    if (cmd.kind === 'todo') {
      const openObs = listObligations(state).filter(
        (o) => o.status !== 'closed' && o.debtor === this.profile.data.persona.ownerPartyId,
      );
      const lines =
        openObs.length === 0
          ? ['当前没有待你拍板或处理的事项。']
          : openObs.map((o) => `- [${o.itemId}] ${o.owes} (${o.status}, creditor=${o.creditor})`);
      await this.emitOwnerAlert(
        `cmd_todo:${skeleton.signalId}`,
        '待办清单',
        lines.join('\n'),
        { channelId: replyCh },
      );
    } else if (cmd.kind === 'board') {
      const duty = await this.client.queryDuty();
      const lines = [
        `活跃会话: ${String(duty.sessions.length)} | 在办事项: ${String(duty.activeItems.length)}`,
        ...duty.activeItems.slice(0, 15).map((i) => `- [${i.itemId}] ${i.title} (${i.responsible}${i.stopped ? ' STOPPED' : ''})`),
      ];
      await this.emitOwnerAlert(
        `cmd_board:${skeleton.signalId}`,
        '羊群看板',
        lines.join('\n'),
        { channelId: replyCh },
      );
    } else if (cmd.kind === 'loops') {
      const summaries = this.loopEngine?.listSummaries() ?? [];
      const lines =
        summaries.length === 0
          ? ['未配置业务循环。']
          : summaries.map(
              (s) =>
                `- ${s.manifest.id}: autonomy=${s.state.autonomy} paused=${String(s.state.paused)} approved=${String(s.hashApproved)} activeItems=${String(s.activeItemsCount)}`,
            );
      await this.emitOwnerAlert(
        `cmd_loops:${skeleton.signalId}`,
        '业务循环状态',
        lines.join('\n'),
        { channelId: replyCh },
      );
    } else if (cmd.kind === 'stop') {
      const targetItemId = cmd.targetItemId ?? this.findMostRecentOpenItemForChannel(skeleton, state);
      if (targetItemId !== undefined) {
        await this.submitSystemCommandIdempotent(
          `cmd_stop:${skeleton.signalId}:${targetItemId}`,
          'item.stop',
          { itemId: targetItemId, reasonCode: 'owner_stop' },
        );
        await this.deliveryRunner.cancelRunsForItem(targetItemId, true);
        await this.emitOwnerAlert(
          `cmd_stop_ack:${skeleton.signalId}`,
          `已叫停 ${targetItemId}`,
          `事项 ${targetItemId} 已叫停并中止在途投递。`,
          { channelId: replyCh, itemId: targetItemId },
        );
      }
    } else if (cmd.kind === 'done') {
      const targetItemId = cmd.targetItemId ?? this.findMostRecentOpenItemForChannel(skeleton, state);
      if (targetItemId !== undefined) {
        const item = getItem(state, targetItemId);
        if (item !== undefined && item.status === 'open') {
          for (const ob of listObligations(state)) {
            if (ob.itemId === targetItemId && ob.status !== 'closed') {
              await this.submitSystemCommandIdempotent(
                `cmd_done_drop:${skeleton.signalId}:${ob.id}`,
                'obligation.drop',
                { obligationId: ob.id, reason: 'owner_command_done' },
              );
            }
          }
          await this.submitSystemCommandIdempotent(
            `cmd_done_close:${skeleton.signalId}:${targetItemId}`,
            'item.close',
            { itemId: targetItemId, reason: 'completed' },
          );
          await this.emitOwnerAlert(
            `cmd_done_ack:${skeleton.signalId}`,
            `已结案 ${targetItemId}`,
            `事项 ${targetItemId} 已按你的指令关闭。`,
            { channelId: replyCh, itemId: targetItemId },
          );
        }
      }
    } else if (cmd.kind === 'move_out_of_hub' || cmd.kind === 'move_into_hub') {
      const targetItemId = cmd.targetItemId ?? this.findMostRecentOpenItemForChannel(skeleton, state);
      if (targetItemId !== undefined) {
        const excludedRaw = this.store.getMeta('hub_excluded_items');
        const excluded = new Set<string>(
          excludedRaw !== null && excludedRaw.length > 0 ? excludedRaw.split(',') : [],
        );
        if (cmd.kind === 'move_out_of_hub') {
          excluded.add(targetItemId);
        } else {
          excluded.delete(targetItemId);
        }
        this.store.setMeta('hub_excluded_items', Array.from(excluded).join(','));
        const movedItem = getItem(state, targetItemId);
        await this.upsertHubPinnedIndex(
          state,
          extractSourcePlatformForItem(movedItem, state),
          extractLoopIdForItem(movedItem, state),
        );
        await this.emitOwnerAlert(
          `cmd_hub_move:${skeleton.signalId}`,
          cmd.kind === 'move_out_of_hub' ? `已移出聚合台 (${targetItemId})` : `已放入聚合台 (${targetItemId})`,
          `已更新事项 ${targetItemId} 的聚合台归属并同步置顶索引（${cmd.kind}）。`,
          { channelId: replyCh, itemId: targetItemId },
        );
      }
    }

    await this.submitSystemCommandIdempotent(
      `tri:${skeleton.signalId}:${String(signalRev)}`,
      'signal.triage',
      {
        signalId: skeleton.signalId,
        signalRev,
        profileVersion: this.profile.version,
        disposition: 'handled',
        action: `owner_cmd:${cmd.kind}`,
        ruleId: `builtin:owner_cmd_${cmd.kind}`,
        items: [],
        facts: { tickets: [], guards: [] },
      },
    );
  }

  private findMostRecentOpenItemForChannel(
    skeleton: SignalSkeleton,
    state: State,
  ): ItemId | undefined {
    const threadRef = skeleton.refs.thread ?? skeleton.refs.root;
    if (threadRef !== undefined) {
      const tItems = this.triageIndex.itemsByThread.get(
        `${skeleton.source}\0${skeleton.channel.id}\0${threadRef}`,
      );
      if (tItems !== undefined) {
        for (const id of tItems) {
          if (getItem(state, id)?.status === 'open') return id;
        }
      }
    }
    const open = listItems(state)
      .filter((i) => i.status === 'open')
      .sort((a, b) => b.lastActivityAt - a.lastActivityAt);
    return open[0]?.id;
  }

  private async handleClickSignal(skeleton: SignalSkeleton, body: string | null): Promise<void> {
    if (body === null) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      return;
    }
    if (parsed === null || typeof parsed !== 'object') return;
    const actionKind: unknown = Reflect.get(parsed, 'actionKind');
    const targetKind: unknown = Reflect.get(parsed, 'targetKind');
    const targetRef: unknown = Reflect.get(parsed, 'targetRef');
    const itemId: unknown = Reflect.get(parsed, 'itemId');

    // U-107: Loop shadow card button feedback (`loop_promote` / `loop_pause`)
    if (
      this.loopEngine !== null &&
      targetKind === 'loop' &&
      typeof targetRef === 'string' &&
      (actionKind === 'loop_promote' || actionKind === 'loop_pause')
    ) {
      const [loopId, runId] = targetRef.split(':');
      if (loopId !== undefined && loopId.length > 0) {
        const now = this.clock();
        if (actionKind === 'loop_promote') {
          this.loopEngine.setAutonomy(loopId, 'supervised');
          if (runId !== undefined) this.loopEngine.store.recordRunFeedback(runId, 'promote');
          this.loopEngine.store.upsertMemory(
            loopId,
            `feedback:${String(now)}`,
            'Owner promoted loop from shadow preview card.',
            'feedback',
            now,
          );
        } else {
          this.loopEngine.pauseLoop(loopId);
          if (runId !== undefined) this.loopEngine.store.recordRunFeedback(runId, 'pause');
          this.loopEngine.store.upsertMemory(
            loopId,
            `feedback:${String(now)}`,
            'Owner paused loop from preview card.',
            'feedback',
            now,
          );
        }
      }
      return;
    }

    // Attach click signal to its Item so the responsible session wakes immediately (U-003 / U-078)
    if (typeof itemId === 'string' && itemId.length > 0) {
      const { state } = await this.fetchKernelState();
      const item = getItem(state, itemId);
      if (item !== undefined && item.status === 'open' && !item.signals.includes(skeleton.signalId)) {
        await this.submitSystemCommandIdempotent(
          `click_att:${skeleton.signalId}:${itemId}`,
          'item.attachSignal',
          { itemId, signal: skeleton.signalId },
        );
      }
    }
  }

  private async routeInternalSignal(skeleton: SignalSkeleton, body: string | null): Promise<void> {
    const { state } = await this.fetchKernelState();
    const targetParty = skeleton.refs.mentions[0] ?? this.profile.data.persona.triagePartyId;
    if (getParty(state, targetParty) === undefined) {
      return;
    }
    const itemId = `sig_item:${skeleton.signalId}`;
    if (getItem(state, itemId) === undefined) {
      await this.submitSystemCommandIdempotent(
        `int_open:${skeleton.signalId}`,
        'item.open',
        {
          itemId,
          title: `[${skeleton.source}] ${(body ?? skeleton.signalId).replace(/\s+/g, ' ').slice(0, 72)}`,
          responsible: targetParty,
          signals: [skeleton.signalId],
        },
      );
    }
  }

  private async handleControlSignal(signalId: SignalId, rawBody: string | null): Promise<void> {
    if (this.store.hasAppliedControl(signalId)) {
      return;
    }
    if (rawBody === null) {
      this.store.markControlApplied(signalId, 'empty_body', this.clock());
      return;
    }
    let envelope: unknown;
    try {
      envelope = JSON.parse(rawBody);
    } catch {
      this.store.markControlApplied(signalId, 'invalid_json', this.clock());
      return;
    }
    if (envelope === null || typeof envelope !== 'object') {
      this.store.markControlApplied(signalId, 'non_object', this.clock());
      return;
    }

    const kindVal: unknown = Reflect.get(envelope, 'kind');
    const actorPartyVal: unknown = Reflect.get(envelope, 'actorPartyId');
    const sessionIdVal: unknown = Reflect.get(envelope, 'sessionId');
    const payloadVal: unknown = Reflect.get(envelope, 'payload');
    const payload: Record<string, unknown> =
      payloadVal !== null && typeof payloadVal === 'object' && !Array.isArray(payloadVal)
        ? Object.fromEntries(Object.entries(payloadVal))
        : {};
    const actorPartyId = typeof actorPartyVal === 'string' ? actorPartyVal : 'system';
    const sessionId = typeof sessionIdVal === 'string' ? sessionIdVal : undefined;

    let outcome = 'ok';
    const now = this.clock();

    switch (kindVal) {
      case 'item_stop': {
        const itemId = getStrField(payload, 'itemId');
        if (itemId !== undefined) {
          await this.submitSystemCommandIdempotent(
            `ctrl_stop:${signalId}`,
            'item.stop',
            {
              itemId,
              reasonCode: getStrField(payload, 'reasonCode') ?? 'owner_stop',
            },
          );
          await this.deliveryRunner.cancelRunsForItem(itemId, true);
        }
        break;
      }

      case 'redeliver': {
        const deliveryId = getStrField(payload, 'deliveryId');
        if (deliveryId !== undefined) {
          const { state } = await this.fetchKernelState();
          const del = getDelivery(state, deliveryId);
          if (del !== undefined) {
            const newId = `redel:${deliveryId}:${signalId.slice(-8)}`;
            await this.submitSystemCommandIdempotent(`ctrl_redel:${signalId}`, 'delivery.plan', {
              deliveryId: newId,
              targetParty: del.targetParty,
              ...(del.itemId !== undefined ? { itemId: del.itemId } : {}),
              obligationIds: [...del.obligationIds],
              signalIds: [...del.signalIds],
              priority: 'owner_urgent',
              receiptRequired: del.receiptRequired,
            });
          }
        }
        break;
      }

      case 'session_reset':
      case 'close_session': {
        const partyId = getStrField(payload, 'partyId');
        const targetSess = getStrField(payload, 'hostSessionRef');
        const { state } = await this.fetchKernelState();
        for (const sess of listSessions(state)) {
          if (
            sess.status === 'open' &&
            ((targetSess !== undefined && sess.hostSessionRef === targetSess) ||
              (partyId !== undefined && sess.partyId === partyId))
          ) {
            await this.submitSystemCommandIdempotent(
              `ctrl_close_sess:${signalId}:${sess.hostSessionRef}`,
              'session.close',
              { hostSessionRef: sess.hostSessionRef, reason: String(kindVal) },
            );
          }
        }
        break;
      }

      case 'retire': {
        const partyId = getStrField(payload, 'partyId');
        if (partyId !== undefined) {
          const { state } = await this.fetchKernelState();
          for (const sess of listSessions(state)) {
            if (sess.partyId === partyId && sess.status === 'open') {
              await this.submitSystemCommandIdempotent(
                `ctrl_retire_sess:${signalId}:${sess.hostSessionRef}`,
                'session.close',
                { hostSessionRef: sess.hostSessionRef, reason: 'retired' },
              );
            }
          }
        }
        break;
      }

      case 'inbox_clear': {
        const { state } = await this.fetchKernelState();
        const inbox = getItem(state, 'triage:inbox');
        if (inbox !== undefined && inbox.status === 'open') {
          if (inbox.pinned) {
            await this.submitSystemCommandIdempotent(
              `ctrl_unpin_inbox:${signalId}`,
              'item.unpin',
              { itemId: 'triage:inbox' },
            );
          }
          for (const ob of listObligations(state)) {
            if (ob.itemId === 'triage:inbox' && ob.status !== 'closed') {
              await this.submitSystemCommandIdempotent(
                `ctrl_drop_inbox_ob:${signalId}:${ob.id}`,
                'obligation.drop',
                { obligationId: ob.id, reason: 'inbox_clear' },
              );
            }
          }
          await this.submitSystemCommandIdempotent(
            `ctrl_close_inbox:${signalId}`,
            'item.close',
            { itemId: 'triage:inbox', reason: 'cleared' },
          );
        }
        break;
      }

      case 'forward': {
        const targetParty = getStrField(payload, 'targetParty');
        const origSigId = getStrField(payload, 'signalId');
        const note = getStrField(payload, 'note') ?? '';
        // Spec 007 I-007-2: Read authoritative sd2d-stamped top-level `envelope.ownerVerified`, NEVER untrusted `payload`!
        const ownerVerified = Reflect.get(envelope, 'ownerVerified') === true;
        if (targetParty !== undefined && origSigId !== undefined) {
          const origBody = await this.fetchSignalBodySafe(origSigId);
          await this.ingestInternalSignal({
            source: 'internal:tell',
            sourceId: `fwd:${signalId}`,
            channelId: `internal:forward:${targetParty}`,
            senderRef: actorPartyId,
            targetParty,
            body: JSON.stringify({
              kind: 'forward',
              fromParty: actorPartyId,
              originalSignalId: origSigId,
              ownerVerified,
              note,
              originalBody: origBody,
            }),
          });
        }
        break;
      }

      case 'tell': {
        const targetParty = getStrField(payload, 'targetParty');
        const message = getStrField(payload, 'message');
        if (targetParty !== undefined && message !== undefined) {
          // Ledger-folded rate limit per (fromParty -> targetParty) (`U-110`)
          const recentCount = this.countRecentTells(actorPartyId, targetParty, now);
          if (recentCount >= this.tellRateLimitMax) {
            outcome = 'rate_limited';
            break;
          }
          await this.ingestInternalSignal({
            source: 'internal:tell',
            sourceId: `tell:${actorPartyId}:${targetParty}:${signalId}`,
            channelId: `internal:tell:${targetParty}`,
            senderRef: actorPartyId,
            targetParty,
            body: `[tell from ${actorPartyId}] ${message}`,
          });
        }
        break;
      }

      case 'new_session': {
        const partyId = getStrField(payload, 'partyId');
        const hostSessionRef = getStrField(payload, 'hostSessionRef') ?? `dyn:${partyId ?? 'seat'}:${signalId.slice(-8)}`;
        const lifecycle = payload.lifecycle === 'oneshot' ? 'oneshot' : 'standing';
        const model = getStrField(payload, 'model');
        const reminder = getStrField(payload, 'reminder');
        const dayKey = getLocalDayKey(now, this.quietHours.timezone);
        if (this.store.getDailySessionCount(dayKey) >= this.maxNewSessionsPerDay) {
          outcome = 'daily_quota_exceeded';
          break;
        }
        if (partyId !== undefined) {
          const { state } = await this.fetchKernelState();
          if (getParty(state, partyId) === undefined) {
            await this.submitSystemCommandIdempotent(
              `ctrl_reg_party:${signalId}`,
              'party.register',
              { partyId, kind: 'seat', roles: [] },
            );
          }
          await this.submitSystemCommandIdempotent(
            `ctrl_bind_sess:${signalId}`,
            'session.bind',
            {
              hostSessionRef,
              partyId,
              hostKind: this.defaultHostKind,
              lifecycle,
              ...(model !== undefined ? { model } : {}),
              ...(reminder !== undefined ? { reminder } : {}),
            },
          );
          this.store.incrementDailySessionCount(dayKey);
        }
        break;
      }

      case 'lamb_prepare':
      case 'lamb_spawn': {
        const lambId = getStrField(payload, 'lambId') ?? randomUUID().slice(0, 12);
        const taskMarkdown = getStrField(payload, 'taskMarkdown') ?? getStrField(payload, 'task') ?? '';
        const itemId = getStrField(payload, 'itemId') ?? null;
        await this.prepareAndRegisterLamb({
          lambId,
          parentPartyId: actorPartyId,
          parentSessionId: sessionId ?? null,
          itemId,
          taskMarkdown,
          spawnNow: kindVal === 'lamb_spawn',
        });
        break;
      }

      case 'lamb_cancel': {
        const lambId = getStrField(payload, 'lambId');
        if (lambId !== undefined) {
          const pgid = this.activeLambPgids.get(lambId);
          if (pgid !== undefined) {
            await killProcessGroup(pgid, 1_500).catch(() => undefined);
            this.activeLambPgids.delete(lambId);
          }
          const existing = this.store.getLambRun(lambId);
          if (existing !== undefined) {
            this.store.upsertLambRun({
              ...existing,
              status: 'cancelled',
              finishedAt: now,
              summary: 'Cancelled by parent session',
            });
          }
        }
        break;
      }

      case 'lamb_report': {
        const lambId = getStrField(payload, 'lambId') ?? actorPartyId.replace(/^lamb_/, '');
        const summary = getStrField(payload, 'summary') ?? 'Lamb completed';
        const existing = this.store.getLambRun(lambId);
        // Spec 007 P0-4: Read authoritative sd2d-stamped `envelope.parentPartyId` first (never untrusted payload!)
        const envParentVal: unknown = Reflect.get(envelope, 'parentPartyId');
        const envParentPartyId =
          typeof envParentVal === 'string' && envParentVal.trim().length > 0
            ? envParentVal.trim()
            : undefined;
        const parentPartyId =
          envParentPartyId ??
          existing?.parentPartyId ??
          this.profile.data.persona.triagePartyId;
        if (existing !== undefined) {
          this.store.upsertLambRun({
            ...existing,
            status: 'completed',
            finishedAt: now,
            summary,
          });
        }
        await this.ingestInternalSignal({
          source: 'internal:lamb',
          sourceId: `report:${lambId}:${signalId}`,
          channelId: `internal:lamb:${parentPartyId}`,
          senderRef: actorPartyId,
          targetParty: parentPartyId,
          body: `[lamb_report ${lambId}] ${summary}`,
        });
        break;
      }

      case 'loop_run':
      case 'loop_approve':
      case 'loop_pause':
      case 'loop_resume':
      case 'loop_clear':
      case 'loop_set_autonomy':
      case 'loop_item': {
        outcome = await this.handleLoopControl(kindVal, payload, now);
        break;
      }

      case 'notice_retry': {
        const outboxId = getStrField(payload, 'outboxId');
        if (outboxId === undefined) {
          outcome = 'error:missing_outbox_id';
          break;
        }
        try {
          const res = await this.client.outboxResolveAmbiguous({
            outboxId,
            resolution: 'force_resend',
            note: `control:${signalId}`,
          });
          outcome = res.ok ? `ok:${res.status}` : `rejected:${res.status}`;
        } catch (err: unknown) {
          outcome = `error:${err instanceof Error ? err.message : String(err)}`;
        }
        break;
      }

      case 'notice_ack': {
        const outboxId = getStrField(payload, 'outboxId');
        if (outboxId === undefined) {
          outcome = 'error:missing_outbox_id';
          break;
        }
        try {
          const res = await this.client.outboxResolveAmbiguous({
            outboxId,
            resolution: 'confirm_sent',
            note: `control:${signalId}`,
          });
          outcome = res.ok ? `ok:${res.status}` : `rejected:${res.status}`;
        } catch (err: unknown) {
          outcome = `error:${err instanceof Error ? err.message : String(err)}`;
        }
        break;
      }

      case 'reload': {
        this.loopEngine?.discover();
        await this.syncVerifiedHubChannelsFromDaemon();
        break;
      }

      case 'observe_alert': {
        const report = await this.generateObserveReport();
        if (!report.ok || report.issues.length > 0 || payload.forceAlert === true) {
          const issueLines =
            report.issues.length === 0
              ? ['All health checks passed.']
              : report.issues.map((i) => `- [${i.severity.toUpperCase()}] ${i.code}: ${i.detail}`);
          await this.emitOwnerAlert(
            `observe:${signalId}`,
            report.ok ? 'Sheepdog Observe Report (OK)' : 'Sheepdog Observe ALERT',
            issueLines.join('\n'),
          );
        }
        break;
      }

      default:
        outcome = `unhandled:${String(kindVal)}`;
        break;
    }

    this.store.markControlApplied(signalId, outcome, now);
  }

  private countRecentTells(fromParty: string, targetParty: string, now: number): number {
    let count = 0;
    const cutoff = now - this.tellRateLimitWindowMs;
    for (const facts of this.triageIndex.signals.values()) {
      if (
        facts.source === 'internal:tell' &&
        facts.sender.ref === fromParty &&
        facts.channel.id === `internal:tell:${targetParty}` &&
        facts.sentAt >= cutoff
      ) {
        count += 1;
      }
    }
    return count;
  }

  /**
   * Prepares & optionally launches a lamb (Spec 007 §0.1 / I-007-8 / U-112 / U-113):
   * 1. Writes task file OUTSIDE protected root (`<lambDir>/<lambId>/task.md`, mode 0700).
   * 2. Mints isolated short-lived `party:lamb_<id>` token via `sd2d` and writes it ONLY inside
   *    protected root `<dataDir>/tokens/lamb_<id>.token` (`0600`) — NEVER inside `<lambDir>`!
   * 3. Records `lamb_runs` row + ledger `internal:lamb` `started` signal BEFORE any spawn!
   */
  async prepareAndRegisterLamb(input: {
    readonly lambId: string;
    readonly parentPartyId: PartyId;
    readonly parentSessionId: string | null;
    readonly itemId: ItemId | null;
    readonly taskMarkdown: string;
    readonly spawnNow: boolean;
  }): Promise<{
    readonly lambId: string;
    readonly lambPrincipal: string;
    readonly taskFilePath: string;
    readonly tokenFilePath: string;
  }> {
    const safeLambId = input.lambId.replace(/[^a-zA-Z0-9_-]/g, '_');
    const lambTaskDir = join(this.lambDir, safeLambId);
    ensureDir0700(this.lambDir);
    ensureDir0700(lambTaskDir);

    const taskFilePath = join(lambTaskDir, 'task.md');
    writeFileSync(taskFilePath, input.taskMarkdown, { encoding: 'utf8', mode: 0o600 });

    const minted = await this.client.mintEphemeralLamb({
      parentPartyId: input.parentPartyId,
      ttlMs: 30 * 60_000,
    });

    // Token file placed STRICTLY inside protected root `<dataDir>/tokens/` (NEVER in `<lambDir>`)!
    const tokensDir = join(this.dataDir, 'tokens');
    ensureDir0700(tokensDir);
    const tokenFilePath = join(tokensDir, `${minted.partyId}.token`);
    writeFileSync(tokenFilePath, `${minted.token}\n`, { encoding: 'utf8', mode: 0o600 });
    chmodSync(tokenFilePath, 0o600);

    const now = this.clock();
    // I-007-8: Record `started` in orchestrator.db & ledger BEFORE spawning!
    this.store.upsertLambRun({
      lambId: safeLambId,
      parentPartyId: input.parentPartyId,
      parentSessionId: input.parentSessionId,
      itemId: input.itemId,
      taskFilePath,
      status: input.spawnNow ? 'running' : 'prepared',
      pgid: null,
      startedAt: now,
      finishedAt: null,
      summary: null,
    });

    await this.ingestInternalSignal({
      source: 'internal:lamb',
      sourceId: `started:${safeLambId}`,
      channelId: `internal:lamb:${input.parentPartyId}`,
      senderRef: minted.partyId,
      targetParty: input.parentPartyId,
      body: JSON.stringify({
        kind: input.spawnNow ? 'lamb_started' : 'lamb_prepared',
        lambId: safeLambId,
        lambPrincipal: minted.principal,
        taskFilePath,
      }),
    });

    return {
      lambId: safeLambId,
      lambPrincipal: minted.principal,
      taskFilePath,
      tokenFilePath,
    };
  }

  private async handleLoopControl(
    kind: string,
    payload: Record<string, unknown>,
    now: number,
  ): Promise<string> {
    if (this.loopEngine === null) {
      return 'loops_disabled';
    }
    const loopId = getStrField(payload, 'loopId');
    if (loopId === undefined) {
      return 'missing_loop_id';
    }
    if (kind === 'loop_approve') {
      const res = this.loopEngine.approveLoop(loopId, getStrField(payload, 'approvedBy') ?? 'owner');
      return `approved:${res.sha256.slice(0, 12)}`;
    }
    if (kind === 'loop_pause') {
      this.loopEngine.pauseLoop(loopId);
      return 'paused';
    }
    if (kind === 'loop_resume') {
      this.loopEngine.resumeLoop(loopId);
      return 'resumed';
    }
    if (kind === 'loop_clear') {
      this.loopEngine.clearLoop(loopId);
      return 'cleared';
    }
    if (kind === 'loop_set_autonomy') {
      const aut = payload.autonomy;
      if (aut === 'shadow' || aut === 'supervised' || aut === 'autonomous') {
        this.loopEngine.setAutonomy(loopId, aut);
        return `autonomy:${aut}`;
      }
      return 'invalid_autonomy';
    }
    if (kind === 'loop_run') {
      const res = await this.loopEngine.runLoop(loopId, { force: payload.force === true });
      return `run:${res.status}:${String(res.findings.length)}`;
    }
    if (kind === 'loop_item') {
      const itemKey = getStrField(payload, 'itemKey');
      const status = payload.status;
      if (
        itemKey !== undefined &&
        (status === 'active' || status === 'closed' || status === 'exempted')
      ) {
        const stage = getStrField(payload, 'stage');
        const summary = getStrField(payload, 'summary');
        const nextCheckAt = getNumField(payload, 'nextCheckAt');
        this.loopEngine.store.upsertLoopItem({
          loopId,
          itemKey,
          status,
          ...(stage !== undefined ? { stage } : {}),
          ...(summary !== undefined ? { summary } : {}),
          ...(nextCheckAt !== undefined ? { nextCheckAt } : {}),
          now,
        });
        return `item:${status}`;
      }
      return 'invalid_loop_item';
    }
    return 'noop';
  }

  private async buildLoopProbeSnapshot(
    requestedInputs: readonly string[],
  ): Promise<Record<string, readonly Record<string, unknown>[]>> {
    const out: Record<string, readonly Record<string, unknown>[]> = {};
    const needsKernel = requestedInputs.some(
      (i) => i === 'signals' || i === 'items' || i === 'obligations' || i === 'sessions',
    );
    if (!needsKernel) return out;
    const { state } = await this.fetchKernelState();
    if (requestedInputs.includes('items')) {
      out.items = listItems(state).map((it) => ({
        id: it.id,
        title: it.title,
        status: it.status,
        responsible: it.responsible,
        stopped: it.stop !== undefined,
        lastActivityAt: it.lastActivityAt,
      }));
    }
    if (requestedInputs.includes('obligations')) {
      out.obligations = listObligations(state).map((ob) => ({
        id: ob.id,
        itemId: ob.itemId,
        debtor: ob.debtor,
        creditor: ob.creditor,
        owes: ob.owes,
        status: ob.status,
        openedAt: ob.createdAt,
      }));
    }
    if (requestedInputs.includes('sessions')) {
      out.sessions = listSessions(state).map((s) => ({
        hostSessionRef: s.hostSessionRef,
        partyId: s.partyId,
        hostKind: s.hostKind,
        lifecycle: s.lifecycle,
        status: s.status,
      }));
    }
    if (requestedInputs.includes('signals')) {
      const recentSignals: Record<string, unknown>[] = [];
      for (const f of this.triageIndex.signals.values()) {
        recentSignals.push({
          signalId: f.signalId,
          source: f.source,
          channelId: f.channel.id,
          senderRef: f.sender.ref,
          sentAt: f.sentAt,
          contentType: f.contentType,
        });
      }
      recentSignals.sort((a, b) => {
        const at = typeof a.sentAt === 'number' ? a.sentAt : 0;
        const bt = typeof b.sentAt === 'number' ? b.sentAt : 0;
        return bt - at;
      });
      out.signals = recentSignals.slice(0, 200);
    }
    return out;
  }

  private async handleLoopFindings(args: {
    readonly loopId: string;
    readonly targetPartyId: PartyId;
    readonly runId: string;
    readonly autonomy: 'shadow' | 'supervised' | 'autonomous';
    readonly findingsCount: number;
    readonly fencedPayload: string;
    readonly summary?: string;
  }): Promise<void> {
    if (args.autonomy === 'shadow') {
      // U-107: Shadow loop sends preview card with Promote / Pause feedback buttons
      await this.emitOwnerAlert(
        `loop-shadow:${args.runId}`,
        `[Loop Shadow] ${args.loopId} (${String(args.findingsCount)} findings)`,
        `${args.summary ?? 'Shadow loop detected actionable findings.'}\n\n${args.fencedPayload.slice(0, 1200)}`,
        {
          channelId: this.resolveNoticeTargetChannel(false, undefined, args.loopId),
          actions: [
            {
              actionKind: 'loop_promote',
              label: 'Promote to Supervised',
              targetKind: 'loop',
              targetRef: `${args.loopId}:${args.runId}`,
            },
            {
              actionKind: 'loop_pause',
              label: 'Pause Loop',
              targetKind: 'loop',
              targetRef: `${args.loopId}:${args.runId}`,
            },
          ],
        },
      );
      return;
    }

    await this.ingestInternalSignal({
      source: 'internal:loop',
      sourceId: args.runId,
      channelId: `internal:loop:${args.loopId}`,
      senderRef: `loop:${args.loopId}`,
      targetParty: args.targetPartyId,
      body: args.fencedPayload,
    });
  }

  /**
   * Ledger-folded pending delivery planning & host dispatch (`U-022`, `U-030`..`U-045`).
   */
  async dispatchPendingDeliveriesOnce(): Promise<number> {
    const { state } = await this.fetchKernelState();
    this.sessionIndex = rebuildSessionIndexFromState(state);

    // 1. Plan deterministic deliveries for any open Item signals not yet in any non-cancelled Delivery
    const pendingPlans = computePendingDeliveriesFromLedger(state, this.profile);
    for (const plan of pendingPlans) {
      if (getDelivery(state, plan.deliveryId) === undefined) {
        await this.submitSystemCommandIdempotent(
          `plan:${plan.deliveryId}`,
          'delivery.plan',
          {
            deliveryId: plan.deliveryId,
            targetParty: plan.targetParty,
            itemId: plan.itemId,
            obligationIds: [...plan.obligationIds],
            signalIds: [...plan.signalIds],
            priority: plan.priority,
            receiptRequired: plan.receiptRequired,
          },
        );
      }
    }

    // 2. Dispatch queued deliveries (owner_urgent first!)
    const fresh = await this.fetchKernelState();
    const freshState = fresh.state;
    this.sessionIndex = rebuildSessionIndexFromState(freshState);

    const queued = listDeliveries(freshState)
      .filter((d) => d.status === 'queued')
      .sort((a, b) => {
        if (a.priority !== b.priority) {
          return a.priority === 'owner_urgent' ? -1 : 1;
        }
        return a.createdAt - b.createdAt;
      });

    let dispatched = 0;
    for (const del of queued) {
      if (del.itemId !== undefined) {
        const it = getItem(freshState, del.itemId);
        if (it === undefined || it.status !== 'open' || it.stop !== undefined) {
          continue;
        }
      }
      const hostKind = this.resolveHostKindForParty(del.targetParty, freshState);
      const host = this.hosts.get(hostKind);
      if (host === undefined) continue;

      const partyCfg = this.partyConfigs.get(del.targetParty);
      const slot = selectSessionSlotForParty(
        this.sessionIndex,
        del.targetParty,
        this.activeDispatchSessions,
        partyCfg?.maxSessions ?? 1,
      );

      let hostSessionRef: string | undefined;
      let mode: 'turn' | 'steer' = 'turn';
      let reminder = partyCfg?.reminder;
      let model = partyCfg?.model;

      if (slot.kind === 'reuse') {
        hostSessionRef = slot.session.hostSessionRef;
        reminder = slot.session.reminder ?? reminder;
        model = slot.session.model ?? model;
      } else if (slot.kind === 'busy') {
        if (del.priority === 'owner_urgent' && host.capabilities.steer) {
          hostSessionRef = slot.activeSessionRef;
          mode = 'steer';
        } else {
          continue;
        }
      }

      const promptInput = await this.buildDeliveryPromptInput(del, freshState, reminder);
      if (hostSessionRef !== undefined) {
        this.activeDispatchSessions.add(hostSessionRef);
      }
      try {
        const outcome = await this.deliveryRunner.dispatchDelivery({
          hostKind,
          promptInput,
          ...(hostSessionRef !== undefined ? { hostSessionRef } : {}),
          mode,
          ...(partyCfg?.cwd !== undefined ? { cwd: partyCfg.cwd } : {}),
          ...(model !== undefined ? { model } : {}),
        });
        if (outcome.status === 'started') {
          dispatched += 1;
          if (outcome.hostSessionRef !== undefined) {
            // Ensure session is durably recorded in ledger via `session.bind`
            if (this.sessionIndex.bySession.get(outcome.hostSessionRef) === undefined) {
              await this.submitSystemCommandIdempotent(
                `bind_after_start:${outcome.hostSessionRef}:${del.id}`,
                'session.bind',
                {
                  hostSessionRef: outcome.hostSessionRef,
                  partyId: del.targetParty,
                  hostKind,
                  lifecycle: 'standing',
                  ...(model !== undefined ? { model } : {}),
                  ...(reminder !== undefined ? { reminder } : {}),
                },
              );
            }
          }
        } else if (
          outcome.status === 'failed' &&
          outcome.detail.toLowerCase().includes('session') &&
          hostSessionRef !== undefined
        ) {
          // U-041: session_not_found -> close dead session binding & replan onto fresh session with summary!
          await this.handleDeadSessionRecovery(del, hostSessionRef, freshState);
        } else if (outcome.status === 'unverifiable_pending') {
          // U-039: Notify owner when transcript verification is ambiguous
          const delItem = del.itemId !== undefined ? getItem(freshState, del.itemId) : undefined;
          const delPlatform = extractSourcePlatformForItem(delItem, freshState);
          const delLoopId = extractLoopIdForItem(delItem, freshState);
          await this.emitOwnerAlert(
            `unverifiable:${del.id}`,
            `Delivery Verification Pending (${del.id})`,
            `Delivery '${del.id}' to '${del.targetParty}' returned unverifiable transcript status; please inspect.`,
            {
              channelId: this.resolveNoticeTargetChannel(true, delPlatform, delLoopId),
              ...(del.itemId !== undefined ? { itemId: del.itemId } : {}),
            },
          );
        }
      } finally {
        if (hostSessionRef !== undefined) {
          this.activeDispatchSessions.delete(hostSessionRef);
        }
      }
    }
    return dispatched;
  }

  private async handleDeadSessionRecovery(
    del: Delivery,
    deadSessionRef: string,
    state: State,
  ): Promise<void> {
    await this.submitSystemCommandIdempotent(
      `close_dead:${deadSessionRef}:${del.id}`,
      'session.close',
      { hostSessionRef: deadSessionRef, reason: 'session_not_found' },
    );
    const freshDelId = `fresh:${del.id}:${String(del.attempt + 1)}`;
    if (getDelivery(state, freshDelId) === undefined) {
      await this.submitSystemCommandIdempotent(
        `replan_fresh:${freshDelId}`,
        'delivery.plan',
        {
          deliveryId: freshDelId,
          targetParty: del.targetParty,
          ...(del.itemId !== undefined ? { itemId: del.itemId } : {}),
          obligationIds: [...del.obligationIds],
          signalIds: [...del.signalIds],
          priority: del.priority,
          receiptRequired: del.receiptRequired,
        },
      );
    }
  }

  private loadDownloadedMediaBySignalIds(
    targetSignalIds: readonly SignalId[],
  ): ReadonlyMap<string, readonly string[]> {
    const want = new Set<string>(targetSignalIds);
    const out = new Map<string, string[]>();
    if (want.size === 0) return out;
    const mediaIndexPath = join(this.dataDir, 'media-attachments.jsonl');
    if (!existsSync(mediaIndexPath)) return out;
    try {
      const lines = readFileSync(mediaIndexPath, 'utf8').split('\n');
      for (const line of lines) {
        const trimmed = line.trim();
        if (trimmed.length === 0) continue;
        try {
          const parsed: unknown = JSON.parse(trimmed);
          if (parsed === null || typeof parsed !== 'object') continue;
          const sid: unknown = Reflect.get(parsed, 'signalId');
          const att: unknown = Reflect.get(parsed, 'attachment');
          if (typeof sid !== 'string' || !want.has(sid) || att === null || typeof att !== 'object') {
            continue;
          }
          const localPath: unknown = Reflect.get(att, 'localPath');
          const mimeType: unknown = Reflect.get(att, 'mimeType');
          const name: unknown = Reflect.get(att, 'name');
          const bytes: unknown = Reflect.get(att, 'bytes');
          if (typeof localPath !== 'string' || localPath.length === 0) continue;
          const label = typeof name === 'string' && name.length > 0 ? name : 'attachment';
          const mime = typeof mimeType === 'string' ? mimeType : 'application/octet-stream';
          const sizeStr = typeof bytes === 'number' ? `${String(bytes)}B` : 'unknown';
          const arr = out.get(sid) ?? [];
          arr.push(`[media: ${label} (${mime}, ${sizeStr}) -> ${localPath}]`);
          out.set(sid, arr);
        } catch {
          // ignore corrupt jsonl line
        }
      }
    } catch {
      // ignore read failure
    }
    return out;
  }

  private async buildDeliveryPromptInput(
    del: Delivery,
    state: State,
    reminder?: string,
  ): Promise<DeliveryPromptInput> {
    const mediaBySignal = this.loadDownloadedMediaBySignalIds(del.signalIds);
    const signals: DeliveryPromptSignalEntry[] = [];
    for (const sigId of del.signalIds) {
      const sigState = getSignal(state, sigId);
      const rawBody = (await this.fetchSignalBodySafe(sigId)) ?? '';
      const mediaNotes = mediaBySignal.get(sigId);
      const body =
        mediaNotes !== undefined && mediaNotes.length > 0
          ? `${rawBody}\n${mediaNotes.join('\n')}`.trim()
          : rawBody;
      signals.push({
        signalId: sigId,
        rev: sigState?.rev ?? 1,
        sender: sigState?.sender?.ref ?? 'unknown',
        channelId: sigState?.channel?.id ?? 'unknown',
        excerpt: body,
        totalBytes: Buffer.byteLength(body, 'utf8'),
      });
    }

    const item = del.itemId !== undefined ? getItem(state, del.itemId) : undefined;
    const instructionLines: string[] = [
      `Rules pointer: call sheepdog_rules_read before outbound actions (policy=${state.policy?.version ?? 'none'}).`,
    ];

    // U-115: Inject live flock duty summary for triage bus batches
    if (del.targetParty === this.profile.data.persona.triagePartyId) {
      try {
        const duty = await this.client.queryDuty();
        instructionLines.push(
          `Flock summary: openSessions=${String(duty.sessions.length)} activeItems=${String(duty.activeItems.length)}`,
        );
      } catch {
        // ignore transient duty error
      }
    }

    // U-038: Append per-session redline reminder at the end of batch instruction
    if (reminder !== undefined && reminder.trim().length > 0) {
      instructionLines.push(`Reminder: ${reminder.trim()}`);
    }

    return {
      deliveryId: del.id,
      targetParty: del.targetParty,
      ...(del.itemId !== undefined ? { itemId: del.itemId } : {}),
      ...(item !== undefined ? { itemTitle: item.title } : {}),
      priority: del.priority,
      receiptRequired: del.receiptRequired,
      instruction: instructionLines.join('\n'),
      signals,
    };
  }

  /**
   * Periodic watchdog tick covering:
   * - Quiet-hours deferred notice flush (`09:00 Asia/Shanghai` release, `U-083`)
   * - Obligation watches & escalation ladder (`U-026`, `U-083`, `U-085`)
   * - 5-minute owner echo bring-back (`U-058`/`U-106`)
   * - Stall auto-resume (1x, `U-040`), HOL nudge (`U-042`), fake-running self-heal (`U-124`)
   * - Due Loop ticks (`U-122`/`U-123`)
   * - Hourly Retention GC (`U-126`)
   */
  async runWatchdogTick(now: number = this.clock()): Promise<{
    readonly releasedQuietNotices: number;
    readonly deferredQuietNotices: number;
    readonly escalationsSent: number;
    readonly overdueEchoAlerts: number;
    readonly loopRuns: number;
  }> {
    let releasedQuietNotices = 0;
    let deferredQuietNotices = 0;
    let escalationsSent = 0;
    let overdueEchoAlerts = 0;
    let loopRuns = 0;

    // 1. Flush due quiet-hours deferred notices once >= 09:00 in configured timezone!
    if (!isInQuietHours(now, this.quietHours)) {
      const due = this.store.listDueQuietNotices(now);
      for (const row of due) {
        try {
          const payload: unknown = JSON.parse(row.payloadJson);
          if (payload !== null && typeof payload === 'object') {
            const title = typeof Reflect.get(payload, 'title') === 'string'
              ? String(Reflect.get(payload, 'title'))
              : 'Deferred Escalation';
            const body = typeof Reflect.get(payload, 'body') === 'string'
              ? String(Reflect.get(payload, 'body'))
              : '';
            const itemIdVal: unknown = Reflect.get(payload, 'itemId');
            const sourcePlatformVal: unknown = Reflect.get(payload, 'sourcePlatform');
            const loopIdVal: unknown = Reflect.get(payload, 'loopId');
            await this.emitOwnerAlert(row.noticeKey, title, body, {
              channelId: this.resolveNoticeTargetChannel(
                false,
                typeof sourcePlatformVal === 'string' ? sourcePlatformVal : undefined,
                typeof loopIdVal === 'string' ? loopIdVal : undefined,
              ),
              ...(typeof itemIdVal === 'string' ? { itemId: itemIdVal } : {}),
            });
          }
          this.store.deleteQuietNotice(row.noticeKey);
          releasedQuietNotices += 1;
        } catch {
          // retry next tick
        }
      }
    }

    const { state } = await this.fetchKernelState();
    const ownerPartyId = this.profile.data.persona.ownerPartyId;

    // 2. Obligation watches & escalations (`U-026`, `U-083`, `U-085`)
    for (const ob of listObligations(state)) {
      if (ob.status !== 'open') continue;
      const elapsedMs = Math.max(0, now - ob.createdAt);

      // U-085: 24h session reminder before expiration
      if (ob.debtor === ownerPartyId && elapsedMs >= 23 * 3_600_000) {
        const key24 = `ob24h:${ob.id}`;
        if (!this.store.hasSentNudge(key24)) {
          await this.ingestInternalSignal({
            source: 'internal:watch',
            sourceId: key24,
            channelId: `internal:watch:${ob.creditor}`,
            senderRef: 'orchestrator',
            targetParty: ob.creditor,
            body: `Obligation '${ob.id}' on item '${ob.itemId}' has waited ~24h for owner decision; verify whether already resolved elsewhere.`,
          });
          this.store.markNudgeSent(key24, now);
        }
      }

      const debtorParty = getParty(state, ob.debtor);
      const isExternalDebtor = debtorParty?.kind === 'external';

      // Default escalation thresholds:
      // - External debtor watches (U-026): 15m notify_creditor, 30m notify_creditor, 60m escalate
      // - Owner debtor asks (U-083): 30m, 2h, 18h (next-day 10:00)
      const steps: readonly { readonly atMs: number; readonly action: 'notify_creditor' | 'escalate' }[] =
        ob.ladder.length > 0
          ? ob.ladder.map((s) => ({
              atMs: s.afterMs,
              action: s.action === 'escalate' ? 'escalate' : 'notify_creditor',
            }))
          : isExternalDebtor
            ? [
                { atMs: 15 * 60_000, action: 'notify_creditor' },
                { atMs: 30 * 60_000, action: 'notify_creditor' },
                { atMs: 60 * 60_000, action: 'escalate' },
              ]
            : ob.debtor === ownerPartyId
              ? [
                  { atMs: 30 * 60_000, action: 'escalate' },
                  { atMs: 120 * 60_000, action: 'escalate' },
                ]
              : [];

      for (let idx = 0; idx < steps.length; idx += 1) {
        const step = steps[idx];
        if (step === undefined || elapsedMs < step.atMs) continue;
        const nudgeKey = `ob_step:${ob.id}:${String(idx)}`;
        if (this.store.hasSentNudge(nudgeKey)) continue;

        if (step.action === 'notify_creditor') {
          await this.ingestInternalSignal({
            source: 'internal:watch',
            sourceId: nudgeKey,
            channelId: `internal:watch:${ob.creditor}`,
            senderRef: 'orchestrator',
            targetParty: ob.creditor,
            body: `Watch reminder (#${String(idx + 1)}): waiting on '${ob.debtor}' for obligation '${ob.id}' (item=${ob.itemId}, elapsed=${String(Math.round(elapsedMs / 60_000))}m).`,
          });
          this.store.markNudgeSent(nudgeKey, now);
          escalationsSent += 1;
        } else {
          // Owner-facing escalation: respect Quiet Hours (00:00-09:00 Asia/Shanghai)!
          const obItem = getItem(state, ob.itemId);
          const obSourcePlatform = extractSourcePlatformForItem(obItem, state);
          const obLoopId = extractLoopIdForItem(obItem, state);
          const title = `待处理催办 (${ob.itemId})`;
          const body = `事项 ${ob.itemId} 的 ${ob.owes}（debtor=${ob.debtor}）已等待 ${String(Math.round(elapsedMs / 60_000))} 分钟，请确认。`;
          if (isInQuietHours(now, this.quietHours)) {
            const releaseAt = nextQuietHoursReleaseAt(now, this.quietHours);
            this.store.enqueueQuietNotice({
              noticeKey: nudgeKey,
              obligationId: ob.id,
              releaseAt,
              payloadJson: JSON.stringify({
                title,
                body,
                itemId: ob.itemId,
                ...(obSourcePlatform !== undefined ? { sourcePlatform: obSourcePlatform } : {}),
                ...(obLoopId !== undefined ? { loopId: obLoopId } : {}),
              }),
              createdAt: now,
            });
            this.store.markNudgeSent(nudgeKey, now);
            deferredQuietNotices += 1;
          } else {
            await this.emitOwnerAlert(nudgeKey, title, body, {
              channelId: this.resolveNoticeTargetChannel(false, obSourcePlatform, obLoopId),
              itemId: ob.itemId,
            });
            this.store.markNudgeSent(nudgeKey, now);
            escalationsSent += 1;
          }
        }
      }
    }

    // 3. 5-minute owner echo bring-back (`U-058`/`U-106`)
    const overdueEchoes = this.store.listOverdueOwnerEchoes(now - this.ownerEchoTimeoutMs);
    for (const echo of overdueEchoes) {
      const echoPlatform = extractPlatformFromChannelId(echo.channelId);
      await this.emitOwnerAlert(
        `echo-overdue:${echo.echoId}`,
        `超时未回音提醒 (${echo.targetParty})`,
        `你发给 ${echo.targetParty} 的消息（signal=${echo.signalId}, item=${echo.itemId ?? 'n/a'}）超过 5 分钟未见回音，请检查会话状态。`,
        {
          channelId: this.resolveNoticeTargetChannel(false, echoPlatform),
          ...(echo.itemId !== null ? { itemId: echo.itemId } : {}),
        },
      );
      this.store.markOwnerEchoAlerted(echo.echoId, now);
      overdueEchoAlerts += 1;
    }

    // 4. Stall auto-resume 1x (`U-040`), HOL nudge (`U-042`), 2m verify alert (`U-039`), fake-running self-heal (`U-124`)
    const queuedCountByParty = new Map<PartyId, number>();
    for (const d of listDeliveries(state)) {
      if (d.status === 'queued') {
        queuedCountByParty.set(d.targetParty, (queuedCountByParty.get(d.targetParty) ?? 0) + 1);
      }
    }
    for (const d of listDeliveries(state)) {
      if (d.status === 'dispatched' && now - d.updatedAt >= this.verifyAlertAfterMs) {
        const hk = this.resolveHostKindForParty(d.targetParty, state);
        await this.deliveryRunner.verifyDispatchedDelivery(d, hk).catch(() => undefined);
      }
      if (d.status === 'started' && now - d.updatedAt >= this.stallResumeAfterMs) {
        const stallKey = `stall_resume:${d.id}`;
        if (!this.store.hasSentNudge(stallKey)) {
          await this.ingestInternalSignal({
            source: 'internal:watch',
            sourceId: stallKey,
            channelId: `internal:watch:${d.targetParty}`,
            senderRef: 'orchestrator',
            targetParty: d.targetParty,
            body: `Auto-resume check: delivery '${d.id}' has been idle for >${String(Math.round(this.stallResumeAfterMs / 60_000))}m without a receipt. Please continue or call sheepdog_receipt.`,
          });
          this.store.markNudgeSent(stallKey, now);
        }
      }
      if (
        d.status === 'started' &&
        now - d.updatedAt >= this.holNudgeAfterMs &&
        (queuedCountByParty.get(d.targetParty) ?? 0) > 0
      ) {
        const holKey = `hol_nudge:${d.id}`;
        if (!this.store.hasSentNudge(holKey)) {
          await this.ingestInternalSignal({
            source: 'internal:watch',
            sourceId: holKey,
            channelId: `internal:watch:${d.targetParty}`,
            senderRef: 'orchestrator',
            targetParty: d.targetParty,
            body: `HOL pressure nudge: ${String(queuedCountByParty.get(d.targetParty) ?? 0)} queued deliveries are waiting behind '${d.id}'. Wrap up or submit sheepdog_receipt to release the turn lock.`,
          });
          this.store.markNudgeSent(holKey, now);
        }
      }
    }

    // 5. Run due declarative loops (`U-122`/`U-123`)
    if (this.loopEngine !== null) {
      const outcomes = await this.loopEngine.tickDueLoops();
      loopRuns = outcomes.length;
    }

    // 6. Hourly Retention GC (`U-126`): clean expired lamb task dirs (>7d, not running) & old control logs
    if (now - this.lastGcAt >= 3_600_000) {
      this.lastGcAt = now;
      this.runRetentionGc(now);
    }

    return {
      releasedQuietNotices,
      deferredQuietNotices,
      escalationsSent,
      overdueEchoAlerts,
      loopRuns,
    };
  }

  runRetentionGc(now: number = this.clock()): { readonly lambDirsRemoved: number } {
    const cutoff = now - this.retentionMs;
    this.store.pruneRetention(cutoff);
    let lambDirsRemoved = 0;
    if (existsSync(this.lambDir)) {
      const activeLambIds = new Set(
        this.store.listLambRuns('running').map((r) => r.lambId),
      );
      try {
        for (const entry of readdirSync(this.lambDir, { withFileTypes: true })) {
          if (!entry.isDirectory() || activeLambIds.has(entry.name)) continue;
          const full = join(this.lambDir, entry.name);
          const st = statSync(full);
          if (st.mtimeMs < cutoff) {
            rmSync(full, { recursive: true, force: true });
            lambDirsRemoved += 1;
          }
        }
      } catch {
        // ignore GC scan error
      }
    }
    return { lambDirsRemoved };
  }

  async generateObserveReport(): Promise<ObserveReport> {
    const [{ state }, outboxInspect] = await Promise.all([
      this.fetchKernelState(),
      this.client.outboxInspect({ limit: 100 }).catch(() => undefined),
    ]);
    return computeObserveReport({
      state,
      ...(outboxInspect !== undefined ? { outboxInspect } : {}),
      ...(this.loopEngine !== null ? { loopEngine: this.loopEngine } : {}),
      now: this.clock(),
    });
  }
}

export type { Item, Obligation };
