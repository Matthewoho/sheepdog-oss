import type { Effect, Intent, IntentDenyReason, RiskTag, SignalChannelKind, State } from '@sheepdog/kernel';
import { getParty } from '@sheepdog/kernel';
import type { CompiledProfile } from '@sheepdog/profile';

export const EXTERNAL_CARD_SAFE_CHARS = 2500;
export const DEFAULT_MASS_REACH_THRESHOLD = 20;
export const LARK_IDEMPOTENCY_WINDOW_MS = 3_000_000; // 50 minutes (safety margin under Lark's 1h uuid dedup window)
export const WEB_IDEMPOTENCY_WINDOW_MS = Number.MAX_SAFE_INTEGER;

const CANONICAL_CHANNEL_PATTERNS: ReadonlyArray<{
  readonly prefix: string;
  readonly regex: RegExp;
}> = [
  { prefix: 'web:', regex: /^web:[a-z0-9_-]{1,64}$/ },
  { prefix: 'slack:', regex: /^slack:[CDG][A-Z0-9]{4,32}$/ },
  { prefix: 'telegram:', regex: /^telegram:-?\d{1,24}$/ },
  { prefix: 'lark:', regex: /^lark:oc_[A-Za-z0-9_-]{4,64}$/ },
];

/**
 * Validates canonical `<platform>:<externalId>` channel identifiers strictly to prevent
 * `@username`, `#name`, user IDs, whitespace, or case-spoofing mismatches ("judge X, send Y").
 */
export function isValidCanonicalChannelId(channelId: string): boolean {
  for (const entry of CANONICAL_CHANNEL_PATTERNS) {
    if (channelId.startsWith(entry.prefix)) {
      return entry.regex.test(channelId);
    }
  }
  return false;
}

export function getChannelPlatform(channelId: string): string | null {
  const idx = channelId.indexOf(':');
  if (idx <= 0) {
    return null;
  }
  return channelId.slice(0, idx);
}

export function getDefaultIdempotencyWindowMs(channelId: string | null): number {
  if (channelId === null || channelId.startsWith('web:')) {
    return WEB_IDEMPOTENCY_WINDOW_MS;
  }
  if (channelId.startsWith('lark:')) {
    return LARK_IDEMPOTENCY_WINDOW_MS;
  }
  return 0;
}

/**
 * Escapes ASCII control characters (except \n and \t) and Unicode BiDi override/isolate
 * characters (U+202A-U+202E, U+2066-U+2069, U+200E-U+200F, U+061C) to prevent visual spoofing
 * inside approval card code blocks (Spec 006 P1-2).
 */
export function sanitizeApprovalText(raw: string): string {
  let out = '';
  for (const ch of raw) {
    const cp = ch.codePointAt(0);
    if (cp === undefined) {
      continue;
    }
    const isUnsafeControl =
      (cp <= 0x1f && cp !== 0x09 && cp !== 0x0a) ||
      (cp >= 0x7f && cp <= 0x9f);
    const isBidi =
      cp === 0x061c ||
      cp === 0x200e ||
      cp === 0x200f ||
      (cp >= 0x202a && cp <= 0x202e) ||
      (cp >= 0x2066 && cp <= 0x2069);
    if (isUnsafeControl || isBidi) {
      out += `\\u${cp.toString(16).padStart(4, '0')}`;
    } else {
      out += ch;
    }
  }
  return out;
}

export function prepareApprovalDisplayText(raw: string): {
  readonly fullText: string;
  readonly previewText: string;
  readonly truncatedForExternal: boolean;
} {
  const sanitized = sanitizeApprovalText(raw);
  if (sanitized.length <= EXTERNAL_CARD_SAFE_CHARS) {
    return {
      fullText: sanitized,
      previewText: sanitized,
      truncatedForExternal: false,
    };
  }
  return {
    fullText: sanitized,
    previewText: `${sanitized.slice(0, EXTERNAL_CARD_SAFE_CHARS)}…`,
    truncatedForExternal: true,
  };
}

export interface AudienceSnapshot {
  readonly wasAuthoritative: boolean;
  readonly channelId: string | null;
  readonly channelKind: SignalChannelKind;
  readonly hasExternalOrg: boolean;
  readonly memberCount: number | null;
  readonly massReachThreshold: number;
}

function channelKindBreadth(kind: SignalChannelKind): number {
  switch (kind) {
    case 'internal':
      return 0;
    case 'dm':
      return 1;
    case 'topic_group':
      return 2;
    case 'group':
      return 3;
    case 'other':
      return 4;
  }
}

export interface LiveAudienceFact {
  readonly channelKind: SignalChannelKind;
  readonly hasExternalOrg: boolean;
  readonly memberCount: number;
}

/**
 * Returns a non-null reason string if `live` is definitively stricter than `snapshot`
 * (Spec 006 P1-4: e.g., became external, widened from internal/dm to group, or crossed massReachThreshold).
 */
export function checkAudienceTightening(
  snapshot: AudienceSnapshot,
  live: LiveAudienceFact,
): string | null {
  if (!snapshot.hasExternalOrg && live.hasExternalOrg) {
    return 'audience_became_external';
  }
  if (channelKindBreadth(live.channelKind) > channelKindBreadth(snapshot.channelKind)) {
    return `audience_widened_${snapshot.channelKind}_to_${live.channelKind}`;
  }
  const prevWasMass =
    (!snapshot.wasAuthoritative && snapshot.memberCount === null) ||
    (snapshot.channelKind !== 'dm' &&
      snapshot.memberCount !== null &&
      snapshot.memberCount >= snapshot.massReachThreshold);
  const nowIsMass =
    live.channelKind !== 'dm' &&
    live.channelKind !== 'internal' &&
    live.memberCount >= snapshot.massReachThreshold;
  if (!prevWasMass && nowIsMass) {
    return `audience_crossed_mass_reach_${String(live.memberCount)}`;
  }
  return null;
}

/**
 * Authoritatively maps a platform `(senderSource, senderRef)` identity to a declared PartyId
 * using `profile.data.lexicon.parties[].senderRefs` and verifies the party holds `'owner'` in `ledger.db`.
 */
export function resolveAuthorizedOwnerParty(
  profile: CompiledProfile | null,
  state: State,
  senderSource: string,
  senderRef: string,
): { readonly ok: true; readonly partyId: string } | { readonly ok: false; readonly reason: string } {
  if (senderSource === 'web') {
    const ownerPartyId = profile?.data.persona.ownerPartyId ?? senderRef;
    if (senderRef !== ownerPartyId) {
      return { ok: false, reason: 'web_sender_mismatch' };
    }
    const party = getParty(state, ownerPartyId);
    if (party === undefined || !party.roles.includes('owner')) {
      return { ok: false, reason: 'party_lacks_owner_role' };
    }
    return { ok: true, partyId: ownerPartyId };
  }

  if (profile === null) {
    return { ok: false, reason: 'no_compiled_profile_for_sender_binding' };
  }

  const matchedPartyIds: string[] = [];
  for (const partyDef of profile.data.lexicon.parties) {
    for (const binding of partyDef.senderRefs ?? []) {
      if (binding.source === senderSource && binding.ref === senderRef) {
        matchedPartyIds.push(partyDef.id);
      }
    }
  }

  if (matchedPartyIds.length === 0) {
    return { ok: false, reason: `unbound_sender_${senderSource}` };
  }
  if (matchedPartyIds.length > 1) {
    return { ok: false, reason: `ambiguous_sender_binding_${senderSource}` };
  }
  const partyId = matchedPartyIds[0];
  if (partyId === undefined) {
    return { ok: false, reason: 'missing_party_id' };
  }
  const liveParty = getParty(state, partyId);
  if (liveParty === undefined || !liveParty.roles.includes('owner')) {
    return { ok: false, reason: `party_${partyId}_lacks_owner_role` };
  }
  return { ok: true, partyId };
}

/** Collects all effective risk tags across an intent batch (including implicit `prod_write` for unparsed `do` intents). */
export function collectIntentRiskTags(intents: readonly Intent[]): readonly RiskTag[] {
  const set = new Set<RiskTag>();
  for (const intent of intents) {
    for (const t of intent.tags) {
      set.add(t.tag);
    }
    if (intent.kind === 'do' && intent.resolution === 'unparsed') {
      set.add('prod_write');
    }
  }
  return Array.from(set).sort();
}

export function extractConsumedGrantsFromEvents(events: readonly unknown[]): readonly string[] {
  const grants = new Set<string>();
  for (const ev of events) {
    if (ev === null || typeof ev !== 'object') continue;
    if (Reflect.get(ev, 'type') !== 'intent.judged') continue;
    const payload: unknown = Reflect.get(ev, 'payload');
    if (payload === null || typeof payload !== 'object') continue;
    const consumed: unknown = Reflect.get(payload, 'consumedGrants');
    if (Array.isArray(consumed)) {
      for (const g of consumed) {
        if (typeof g === 'string') {
          grants.add(g);
        }
      }
    }
  }
  return Array.from(grants);
}

export type GateLocale = 'en' | 'zh-CN';

export function normalizeGateLocale(raw?: string | null): GateLocale {
  if (typeof raw !== 'string') return 'en';
  const normalized = raw.trim().toLowerCase().replace(/_/g, '-');
  if (
    normalized === 'zh' ||
    normalized === 'zh-cn' ||
    normalized === 'zh-hans' ||
    normalized.startsWith('zh-hans-')
  ) {
    return 'zh-CN';
  }
  return 'en';
}

export interface GateLocalizedMessages {
  readonly locale: GateLocale;
  readonly approvalTitleReply: string;
  readonly approvalTitleAsk: string;
  readonly approvalTitleReport: string;
  approvalTitleOutbound(kind: string): string;
  approvalTitleTool(tool: string): string;
  readonly askTitle: string;
  readonly reportTitle: string;
  readonly btnApproveOnce: string;
  readonly btnDeny: string;
  readonly btnStopItem: string;
  readonly btnStop: string;
  readonly channelDm: string;
  readonly channelGroup: string;
  readonly channelTopicGroup: string;
  readonly channelInternal: string;
  memberCount(count: number): string;
  readonly externalOrg: string;
  readonly unverifiedAudience: string;
  noticeContentTruncated(maxChars: number): string;
  readonly noticeMissingItemBinding: string;
  approvedQueuedSummary(owner: string): string;
  approvedStatusLabel(owner: string): string;
  approvedTicketSummary(owner: string): string;
  approvedTicketStatusLabel(owner: string): string;
  approvedButBlockedSummary(reason: string): string;
  blockedStatusLabel(reason: string): string;
  deniedSummary(owner: string): string;
  deniedStatusLabel(owner: string): string;
  stoppedSummary(owner: string): string;
  stoppedStatusLabel(owner: string): string;
  readonly expiredSummary: string;
  readonly expiredStatusLabel: string;
  selectedOptionSummary(label: string, owner: string): string;
  selectedOptionStatusLabel(label: string): string;
}

const GATE_EN_MESSAGES: GateLocalizedMessages = {
  locale: 'en',
  approvalTitleReply: 'Approval needed: Reply',
  approvalTitleAsk: 'Approval needed: Ask',
  approvalTitleReport: 'Approval needed: Report',
  approvalTitleOutbound: (kind) => `Approval needed: Outbound (${kind})`,
  approvalTitleTool: (tool) => `Approval needed: ${tool}`,
  askTitle: 'Needs your input',
  reportTitle: 'Progress report',
  btnApproveOnce: 'Approve once',
  btnDeny: 'Deny',
  btnStopItem: 'Stop item',
  btnStop: 'Stop',
  channelDm: 'DM',
  channelGroup: 'Group',
  channelTopicGroup: 'Topic Group',
  channelInternal: 'Internal',
  memberCount: (count) => `${String(count)} members`,
  externalOrg: 'External org',
  unverifiedAudience: 'Unverified audience',
  noticeContentTruncated: (maxChars) =>
    `Content exceeds ${String(maxChars)} chars; inspect full text in Web workbench to approve.`,
  noticeMissingItemBinding: 'Missing item binding; cannot approve here (deny only).',
  approvedQueuedSummary: (owner) => `Approved by ${owner}, queued for delivery`,
  approvedStatusLabel: (owner) => `Approved by ${owner}`,
  approvedTicketSummary: (owner) => `Approved once by ${owner}; retry exact tool call to execute`,
  approvedTicketStatusLabel: (owner) => `Approved by ${owner} (awaiting retry)`,
  approvedButBlockedSummary: (reason) => `Approved by owner, but blocked: ${reason}`,
  blockedStatusLabel: (reason) => `Blocked (${reason})`,
  deniedSummary: (owner) => `Denied by ${owner}`,
  deniedStatusLabel: (owner) => `Denied by ${owner}`,
  stoppedSummary: (owner) => `Stopped by ${owner}`,
  stoppedStatusLabel: (owner) => `Stopped by ${owner}`,
  expiredSummary: 'Approval request has expired',
  expiredStatusLabel: 'Expired',
  selectedOptionSummary: (label, owner) => `Selected '${label}' by ${owner}`,
  selectedOptionStatusLabel: (label) => `Selected: ${label}`,
};

const GATE_ZH_CN_MESSAGES: GateLocalizedMessages = {
  locale: 'zh-CN',
  approvalTitleReply: '待确认代回',
  approvalTitleAsk: '待确认提问',
  approvalTitleReport: '待确认汇报',
  approvalTitleOutbound: (kind) => `待确认外发 (${kind})`,
  approvalTitleTool: (tool) => `待确认操作 · ${tool}`,
  askTitle: '需要你定',
  reportTitle: '进展汇报',
  btnApproveOnce: '批准本次',
  btnDeny: '拒绝',
  btnStopItem: '停止事项',
  btnStop: '停止',
  channelDm: '私聊',
  channelGroup: '群聊',
  channelTopicGroup: '话题群',
  channelInternal: '内部',
  memberCount: (count) => `${String(count)} 人`,
  externalOrg: '含外部组织',
  unverifiedAudience: '未核实受众',
  noticeContentTruncated: (maxChars) =>
    `正文超过 ${String(maxChars)} 字已折叠，请到 Web 工作台查看全文后再审批。`,
  noticeMissingItemBinding: '缺少事项绑定，无法在此处放行（仅可拒绝）。',
  approvedQueuedSummary: () => '主人已批准，正在投递',
  approvedStatusLabel: () => '主人已批准',
  approvedTicketSummary: () => '主人已批准本次操作，请重试原命令执行',
  approvedTicketStatusLabel: () => '主人已批准（待重试）',
  approvedButBlockedSummary: (reason) => `主人已批准，但执行被拦截：${reason}`,
  blockedStatusLabel: (reason) => `已拦截（${reason}）`,
  deniedSummary: () => '主人已拒绝',
  deniedStatusLabel: () => '主人已拒绝',
  stoppedSummary: () => '主人已停止该事项',
  stoppedStatusLabel: () => '主人已停止该事项',
  expiredSummary: '该审批请求已过期',
  expiredStatusLabel: '已过期',
  selectedOptionSummary: (label) => `主人已选择「${label}」`,
  selectedOptionStatusLabel: (label) => `已选：${label}`,
};

export function getGateMessages(locale?: GateLocale | null): GateLocalizedMessages {
  return normalizeGateLocale(locale) === 'zh-CN' ? GATE_ZH_CN_MESSAGES : GATE_EN_MESSAGES;
}

export function extractJudgedSummary(events: readonly unknown[]): {
  readonly decision?: Effect;
  readonly denyReason?: IntentDenyReason;
  readonly consumedGrants: readonly string[];
} {
  let aggregate: Effect | undefined;
  let denyReason: IntentDenyReason | undefined;
  for (const ev of events) {
    if (ev === null || typeof ev !== 'object') continue;
    if (Reflect.get(ev, 'type') !== 'intent.judged') continue;
    const payload: unknown = Reflect.get(ev, 'payload');
    if (payload === null || typeof payload !== 'object') continue;
    const batch: unknown = Reflect.get(payload, 'batch');
    const rawDec: unknown =
      batch !== null && typeof batch === 'object'
        ? Reflect.get(batch, 'aggregate')
        : Reflect.get(payload, 'decision');
    if (
      rawDec === 'allow' ||
      rawDec === 'allow_report' ||
      rawDec === 'ask' ||
      rawDec === 'deny'
    ) {
      aggregate = rawDec;
    }
    const rawReason: unknown = Reflect.get(payload, 'denyReason');
    if (
      denyReason === undefined &&
      (rawReason === 'self_protection' ||
        rawReason === 'item_stopped' ||
        rawReason === 'delivery_cancelled' ||
        rawReason === 'rules_not_read' ||
        rawReason === 'lamb_forbidden')
    ) {
      denyReason = rawReason;
    }
  }
  return {
    ...(aggregate !== undefined ? { decision: aggregate } : {}),
    ...(denyReason !== undefined ? { denyReason } : {}),
    consumedGrants: extractConsumedGrantsFromEvents(events),
  };
}
