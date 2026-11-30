export type SheepdogLocale = 'en' | 'zh-CN';

export const DEFAULT_SHEEPDOG_LOCALE: SheepdogLocale = 'en';

export function normalizeSheepdogLocale(raw?: string | null): SheepdogLocale {
  if (typeof raw !== 'string') {
    return DEFAULT_SHEEPDOG_LOCALE;
  }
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

export interface SheepdogMessages {
  readonly locale: SheepdogLocale;
  // Approval & card titles
  readonly approvalTitleReply: string;
  readonly approvalTitleAsk: string;
  readonly approvalTitleReport: string;
  approvalTitleOutbound(kind: string): string;
  approvalTitleTool(tool: string): string;
  readonly askTitle: string;
  readonly reportTitle: string;
  loopPausedTitle(loopId: string): string;
  loopPausedBody(loopId: string, reason: string): string;
  readonly hubPinnedIndexTitle: string;
  readonly hubPinnedIndexEmpty: string;
  readonly moreDetailsPanelTitle: string;

  // Action buttons
  readonly btnApproveOnce: string;
  readonly btnDeny: string;
  readonly btnStopItem: string;
  readonly btnStop: string;

  // Metadata & audience labels
  readonly metaFrom: string;
  readonly metaTo: string;
  readonly channelDm: string;
  readonly channelGroup: string;
  readonly channelTopicGroup: string;
  readonly channelInternal: string;
  readonly channelGeneric: string;
  memberCount(count: number): string;
  readonly externalOrg: string;
  readonly unverifiedAudience: string;
  dmWithPeer(peerLabel: string): string;
  dmWithId(dmId: string): string;

  // Notices & truncation
  noticeContentTruncated(maxChars: number): string;
  readonly noticeMissingItemBinding: string;
  blocksTruncatedNotice(omittedCount: number): string;

  // Resolution summaries & status labels
  readonly approvedQueuedSummary: string;
  approvedQueuedSummaryBy(owner: string): string;
  readonly approvedSummary: string;
  approvedSummaryBy(owner: string): string;
  approvedTicketSummaryBy(owner: string): string;
  approvedTicketStatusBy(owner: string): string;
  approvedButBlockedSummary(reason: string): string;
  blockedStatusLabel(reason: string): string;
  readonly deniedSummary: string;
  deniedSummaryBy(owner: string): string;
  readonly stoppedSummary: string;
  stoppedSummaryBy(owner: string): string;
  readonly expiredSummary: string;
  readonly expiredStatusLabel: string;
  selectedOptionSummary(label: string, owner: string): string;
  selectedOptionStatus(label: string): string;
}

const EN_MESSAGES: SheepdogMessages = {
  locale: 'en',
  approvalTitleReply: 'Approval needed: Reply',
  approvalTitleAsk: 'Approval needed: Ask',
  approvalTitleReport: 'Approval needed: Report',
  approvalTitleOutbound: (kind) => `Approval needed: Outbound (${kind})`,
  approvalTitleTool: (tool) => `Approval needed: ${tool}`,
  askTitle: 'Needs your input',
  reportTitle: 'Progress report',
  loopPausedTitle: (loopId) => `Loop Paused (${loopId})`,
  loopPausedBody: (loopId, reason) =>
    `Loop '${loopId}' paused (${reason}). Verify changes and run: sd2 loop approve ${loopId}`,
  hubPinnedIndexTitle: 'Sheepdog Hub Index',
  hubPinnedIndexEmpty: 'No active Hub items.',
  moreDetailsPanelTitle: 'More details',

  btnApproveOnce: 'Approve once',
  btnDeny: 'Deny',
  btnStopItem: 'Stop item',
  btnStop: 'Stop',

  metaFrom: 'From',
  metaTo: 'To',
  channelDm: 'DM',
  channelGroup: 'Group',
  channelTopicGroup: 'Topic Group',
  channelInternal: 'Internal',
  channelGeneric: 'Channel',
  memberCount: (count) => `${String(count)} members`,
  externalOrg: 'External org',
  unverifiedAudience: 'Unverified audience',
  dmWithPeer: (peerLabel) => `DM · ${peerLabel}`,
  dmWithId: (dmId) => `DM (\`${dmId}\`)`,

  noticeContentTruncated: (maxChars) =>
    `Content exceeds ${String(maxChars)} chars; inspect full text in Web workbench to approve.`,
  noticeMissingItemBinding: 'Missing item binding; cannot approve here (deny only).',
  blocksTruncatedNotice: (omittedCount) =>
    `_... truncated (${String(omittedCount)} more blocks omitted; inspect full view in Web workbench)_`,

  approvedQueuedSummary: 'Approved by owner, queued for delivery',
  approvedQueuedSummaryBy: (owner) => `Approved by ${owner}, queued for delivery`,
  approvedSummary: 'Approved by owner',
  approvedSummaryBy: (owner) => `Approved by ${owner}`,
  approvedTicketSummaryBy: (owner) => `Approved once by ${owner}; retry exact tool call to execute`,
  approvedTicketStatusBy: (owner) => `Approved by ${owner} (awaiting retry)`,
  approvedButBlockedSummary: (reason) => `Approved by owner, but blocked: ${reason}`,
  blockedStatusLabel: (reason) => `Blocked (${reason})`,
  deniedSummary: 'Denied by owner',
  deniedSummaryBy: (owner) => `Denied by ${owner}`,
  stoppedSummary: 'Stopped by owner',
  stoppedSummaryBy: (owner) => `Stopped by ${owner}`,
  expiredSummary: 'Approval request has expired',
  expiredStatusLabel: 'Expired',
  selectedOptionSummary: (label, owner) => `Selected '${label}' by ${owner}`,
  selectedOptionStatus: (label) => `Selected: ${label}`,
};

const ZH_CN_MESSAGES: SheepdogMessages = {
  locale: 'zh-CN',
  approvalTitleReply: '待确认代回',
  approvalTitleAsk: '待确认提问',
  approvalTitleReport: '待确认汇报',
  approvalTitleOutbound: (kind) => `待确认外发 (${kind})`,
  approvalTitleTool: (tool) => `待确认操作 · ${tool}`,
  askTitle: '需要你定',
  reportTitle: '进展汇报',
  loopPausedTitle: (loopId) => `定时任务已暂停（${loopId}）`,
  loopPausedBody: (loopId, reason) =>
    `定时任务「${loopId}」已暂停（${reason}）。核对变更后请运行：sd2 loop approve ${loopId}`,
  hubPinnedIndexTitle: 'Sheepdog Hub 聚合台索引',
  hubPinnedIndexEmpty: '当前无活跃聚合台事项。',
  moreDetailsPanelTitle: '展开更多详情',

  btnApproveOnce: '批准本次',
  btnDeny: '拒绝',
  btnStopItem: '停止事项',
  btnStop: '停止',

  metaFrom: '来自',
  metaTo: '发往',
  channelDm: '私聊',
  channelGroup: '群聊',
  channelTopicGroup: '话题群',
  channelInternal: '内部',
  channelGeneric: '频道',
  memberCount: (count) => `${String(count)} 人`,
  externalOrg: '含外部组织',
  unverifiedAudience: '未核实受众',
  dmWithPeer: (peerLabel) => `私聊 · ${peerLabel}`,
  dmWithId: (dmId) => `私聊 (\`${dmId}\`)`,

  noticeContentTruncated: (maxChars) =>
    `正文超过 ${String(maxChars)} 字已折叠，请到 Web 工作台查看全文后再审批。`,
  noticeMissingItemBinding: '缺少事项绑定，无法在此处放行（仅可拒绝）。',
  blocksTruncatedNotice: (omittedCount) =>
    `_……已省略其余 ${String(omittedCount)} 个区块，请到 Web 工作台查看完整内容_`,

  approvedQueuedSummary: '主人已批准，正在投递',
  approvedQueuedSummaryBy: () => '主人已批准，正在投递',
  approvedSummary: '主人已批准',
  approvedSummaryBy: () => '主人已批准',
  approvedTicketSummaryBy: () => '主人已批准本次操作，请重试原命令执行',
  approvedTicketStatusBy: () => '主人已批准（待重试）',
  approvedButBlockedSummary: (reason) => `主人已批准，但执行被拦截：${reason}`,
  blockedStatusLabel: (reason) => `已拦截（${reason}）`,
  deniedSummary: '主人已拒绝',
  deniedSummaryBy: () => '主人已拒绝',
  stoppedSummary: '主人已停止该事项',
  stoppedSummaryBy: () => '主人已停止该事项',
  expiredSummary: '该审批请求已过期',
  expiredStatusLabel: '已过期',
  selectedOptionSummary: (label) => `主人已选择「${label}」`,
  selectedOptionStatus: (label) => `已选：${label}`,
};

export function getSheepdogMessages(locale?: SheepdogLocale | null): SheepdogMessages {
  return normalizeSheepdogLocale(locale) === 'zh-CN' ? ZH_CN_MESSAGES : EN_MESSAGES;
}
