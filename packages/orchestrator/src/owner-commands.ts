import type { PartyId, SignalContentType } from '@sheepdog/kernel';

export type ParsedOwnerCommand =
  | { readonly kind: 'todo' }
  | { readonly kind: 'board' }
  | { readonly kind: 'loops' }
  | { readonly kind: 'done'; readonly targetItemId?: string }
  | { readonly kind: 'move_out_of_hub'; readonly targetItemId?: string }
  | { readonly kind: 'move_into_hub'; readonly targetItemId?: string }
  | { readonly kind: 'stop'; readonly targetItemId?: string };

export interface OwnerCommandSurfaceContext {
  readonly senderPartyId: PartyId | undefined;
  readonly ownerPartyId: PartyId;
  readonly contentType: SignalContentType;
  readonly channelId: string;
  readonly ownerBotDmChannelId?: string | null;
  readonly ownerBotDmChannelIds?: ReadonlySet<string> | readonly string[];
  readonly verifiedOwnerOnlyHubIds: ReadonlySet<string>;
  /** True ONLY when the thread root message is a verified sheepdog outbox startCard (U-104). */
  readonly isStartCardThread: boolean;
}

const TEXT_CONTENT_TYPES = new Set<SignalContentType>(['text', 'rich']);

export function isHumanTextContentType(contentType: SignalContentType): boolean {
  return TEXT_CONTENT_TYPES.has(contentType);
}

/**
 * Pure parser for owner natural-language commands (`U-098`, `U-101`, `U-104`).
 */
export function parseOwnerCommandText(rawBody: string | null): ParsedOwnerCommand | null {
  if (rawBody === null) return null;
  const trimmed = rawBody.normalize('NFKC').trim();
  if (trimmed.length === 0) return null;
  const lower = trimmed.toLowerCase();

  if (lower === '待办' || lower === '/todo' || lower === 'todo' || lower === '待办清单') {
    return { kind: 'todo' };
  }
  if (lower === '看板' || lower === '/board' || lower === 'board' || lower === '羊群看板') {
    return { kind: 'board' };
  }
  if (lower === '循环' || lower === '/loops' || lower === 'loops') {
    return { kind: 'loops' };
  }

  const stopMatch = /^(?:停|停止|终止|叫停|\/stop|stop)(?:\s+(\S+))?$/i.exec(trimmed);
  if (stopMatch !== null) {
    const targetItemId = stopMatch[1];
    return { kind: 'stop', ...(targetItemId !== undefined ? { targetItemId } : {}) };
  }

  const doneMatch = /^(?:办完了|关掉|关闭|结案|完成了|\/done|done|close)(?:\s+(\S+))?$/i.exec(trimmed);
  if (doneMatch !== null) {
    const targetItemId = doneMatch[1];
    return { kind: 'done', ...(targetItemId !== undefined ? { targetItemId } : {}) };
  }

  const moveOutMatch = /^(?:移出群|移出hub)(?:\s+(\S+))?$/i.exec(trimmed);
  if (moveOutMatch !== null) {
    const targetItemId = moveOutMatch[1];
    return { kind: 'move_out_of_hub', ...(targetItemId !== undefined ? { targetItemId } : {}) };
  }

  const moveInMatch = /^(?:放群里|放入群|放进群)(?:\s+(\S+))?$/i.exec(trimmed);
  if (moveInMatch !== null) {
    const targetItemId = moveInMatch[1];
    return { kind: 'move_into_hub', ...(targetItemId !== undefined ? { targetItemId } : {}) };
  }

  return null;
}

/**
 * Enforces Spec 007 I-007-3 strictly:
 * - Owner commands execute ONLY when sender === owner AND contentType ∈ {'text','rich'} AND
 *   channelId === ownerBotDmChannelId OR verified ownerOnly Hub channel.
 * - U-104 sole exception: inside a verified start-card thread, owner typing `stop` (and ONLY `stop`)
 *   is authorized; colleagues saying "停" or owner saying non-stop commands never trigger.
 * - Public groups and colleague DMs (`dmPeer === 'other'`) NEVER trigger owner commands.
 */
export function authorizeOwnerCommandSurface(
  command: ParsedOwnerCommand,
  ctx: OwnerCommandSurfaceContext,
): { readonly authorized: boolean; readonly reason: string } {
  if (ctx.senderPartyId === undefined || ctx.senderPartyId !== ctx.ownerPartyId) {
    return { authorized: false, reason: 'sender_not_owner' };
  }
  if (!isHumanTextContentType(ctx.contentType)) {
    return { authorized: false, reason: 'non_text_content_type' };
  }
  if (
    ctx.ownerBotDmChannelId !== undefined &&
    ctx.ownerBotDmChannelId !== null &&
    ctx.channelId === ctx.ownerBotDmChannelId
  ) {
    return { authorized: true, reason: 'owner_bot_dm' };
  }
  if (ctx.ownerBotDmChannelIds !== undefined) {
    for (const dmChannelId of ctx.ownerBotDmChannelIds) {
      if (ctx.channelId === dmChannelId) {
        return { authorized: true, reason: 'owner_bot_dm' };
      }
    }
  }
  if (ctx.channelId === 'web:control' || ctx.verifiedOwnerOnlyHubIds.has(ctx.channelId)) {
    return { authorized: true, reason: 'verified_owner_only_hub' };
  }
  if (ctx.isStartCardThread && command.kind === 'stop') {
    return { authorized: true, reason: 'start_card_thread_stop_exception' };
  }
  return { authorized: false, reason: 'unauthorized_channel_surface' };
}

const CORRECTION_MARKERS: readonly string[] = [
  '点错了',
  '按错了',
  '选错了',
  '改一下',
  '不是这个',
  '不对',
  '撤回',
  '别发',
  '重新来',
  'wrong button',
  'misclicked',
  'actually no',
  'wait no',
  'cancel that',
];

/**
 * Detects whether an owner text message within the 10-minute window signals a correction
 * to an inferred claim (`U-082`).
 */
export function isOwnerCorrectionText(rawBody: string | null): boolean {
  if (rawBody === null) return false;
  const lower = rawBody.normalize('NFKC').trim().toLowerCase();
  if (lower.length === 0) return false;
  return CORRECTION_MARKERS.some((marker) => lower.includes(marker));
}
