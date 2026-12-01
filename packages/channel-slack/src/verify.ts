import { createHmac, timingSafeEqual } from 'node:crypto';
import type { ChannelAudienceKind, ChannelInboundEvent, ChannelInboundSink } from '@sheepdog/channel';
import type { SlackDownloadableFile } from './media.js';

export const SLACK_SIGNATURE_TOLERANCE_SEC = 300;

export interface VerifySlackSignatureInput {
  readonly signingSecret: string;
  readonly timestampHeader: string | undefined;
  readonly signatureHeader: string | undefined;
  /** Raw request bytes as received on the wire (NEVER JSON.stringify of a parsed object). */
  readonly rawBody: Buffer | Uint8Array | string;
  readonly nowSec?: number;
  readonly toleranceSec?: number;
}

export type VerifySlackSignatureResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string };

/**
 * Verifies Slack Events API / Interactivity HTTP signatures (`X-Slack-Signature`).
 * - Computes HMAC-SHA256 strictly over raw bytes (`v0:<ts>:<rawBody>`).
 * - Uses positive acceptance timestamp validation so `NaN`, non-digit strings, and stale
 *   timestamps are always rejected (Spec 006 §3.7 / M14).
 * - Checks buffer byte lengths before calling `timingSafeEqual`.
 */
export function verifySlackSignature(input: VerifySlackSignatureInput): VerifySlackSignatureResult {
  if (input.signingSecret.length === 0) {
    return { ok: false, reason: 'missing_signing_secret' };
  }
  const tsHeader = input.timestampHeader;
  if (tsHeader === undefined || !/^\d{1,16}$/.test(tsHeader)) {
    return { ok: false, reason: 'invalid_timestamp' };
  }
  const ts = Number(tsHeader);
  const nowSec = input.nowSec ?? Math.floor(Date.now() / 1000);
  const toleranceSec = input.toleranceSec ?? SLACK_SIGNATURE_TOLERANCE_SEC;
  if (!Number.isFinite(ts) || Math.abs(nowSec - ts) > toleranceSec) {
    return { ok: false, reason: 'timestamp_out_of_window' };
  }

  const sigHeader = input.signatureHeader;
  if (sigHeader === undefined || !sigHeader.startsWith('v0=')) {
    return { ok: false, reason: 'invalid_signature_format' };
  }

  const rawBuf = Buffer.isBuffer(input.rawBody)
    ? input.rawBody
    : typeof input.rawBody === 'string'
      ? Buffer.from(input.rawBody, 'utf8')
      : Buffer.from(input.rawBody.buffer, input.rawBody.byteOffset, input.rawBody.byteLength);

  const prefixBuf = Buffer.from(`v0:${tsHeader}:`, 'utf8');
  const hmac = createHmac('sha256', input.signingSecret);
  hmac.update(prefixBuf);
  hmac.update(rawBuf);
  const expected = `v0=${hmac.digest('hex')}`;

  const expectedBuf = Buffer.from(expected, 'utf8');
  const actualBuf = Buffer.from(sigHeader, 'utf8');
  if (expectedBuf.length !== actualBuf.length) {
    return { ok: false, reason: 'signature_length_mismatch' };
  }
  if (!timingSafeEqual(expectedBuf, actualBuf)) {
    return { ok: false, reason: 'signature_mismatch' };
  }
  return { ok: true };
}

function getRecord(val: unknown): object | null {
  return val !== null && typeof val === 'object' && !Array.isArray(val) ? val : null;
}

function getString(obj: object | null, key: string): string | undefined {
  if (obj === null || !Object.hasOwn(obj, key)) return undefined;
  const v: unknown = Reflect.get(obj, key);
  return typeof v === 'string' ? v : undefined;
}

function getBool(obj: object | null, key: string): boolean | undefined {
  if (obj === null || !Object.hasOwn(obj, key)) return undefined;
  const v: unknown = Reflect.get(obj, key);
  return typeof v === 'boolean' ? v : undefined;
}

function getNum(obj: object | null, key: string): number | undefined {
  if (obj === null || !Object.hasOwn(obj, key)) return undefined;
  const v: unknown = Reflect.get(obj, key);
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

function parseSlackTsToMs(ts: string | undefined, fallbackMs: number): number {
  if (ts === undefined) return fallbackMs;
  const sec = Number(ts);
  if (!Number.isFinite(sec) || sec <= 0) return fallbackMs;
  return Math.floor(sec * 1000);
}

function inferSlackChannelKind(channelType: string | undefined, channelId: string): ChannelAudienceKind {
  if (channelType === 'mpim') {
    return 'group';
  }
  if (channelType === 'im' || channelId.startsWith('D')) {
    return 'dm';
  }
  return 'group';
}

function isSelfBotSender(
  msgObj: object,
  selfBotId: string | undefined,
  selfUserId: string | undefined,
): boolean {
  const botId = getString(msgObj, 'bot_id');
  const userId = getString(msgObj, 'user');
  if (selfBotId !== undefined && botId !== undefined && botId === selfBotId) {
    return true;
  }
  if (selfUserId !== undefined && userId !== undefined && userId === selfUserId) {
    return true;
  }
  return false;
}

/**
 * Verifies strict self-echo marker (Spec 007 §2 Wave 2a / U-028):
 * Matches `metadata.event_type === 'sheepdog_outbox'` with `event_payload.outbox_id`,
 * channel match (when `channel_id` present), `app_id === selfAppId` (when known), and `knownOutboundIds`.
 */
function isSelfOutboxEcho(
  msgObj: object,
  externalChannelId: string,
  ctx: NormalizeSlackEventContext,
): boolean {
  const meta = getRecord(Reflect.get(msgObj, 'metadata'));
  if (meta === null) return false;
  if (getString(meta, 'event_type') !== 'sheepdog_outbox') return false;
  const payload = getRecord(Reflect.get(meta, 'event_payload'));
  if (payload === null) return false;
  const outboxId = getString(payload, 'outbox_id');
  if (outboxId === undefined || outboxId.length === 0) return false;

  const metaChannel = getString(payload, 'channel_id');
  if (metaChannel !== undefined && metaChannel !== externalChannelId) {
    return false;
  }

  const msgAppId = getString(msgObj, 'app_id');
  if (ctx.selfAppId !== undefined && msgAppId !== undefined && msgAppId !== ctx.selfAppId) {
    return false;
  }

  if (ctx.knownOutboundIds !== undefined && ctx.knownOutboundIds.size > 0) {
    return ctx.knownOutboundIds.has(outboxId);
  }
  return ctx.selfAppId !== undefined && msgAppId === ctx.selfAppId;
}

function collectRichTextLeaves(node: unknown, out: string[]): void {
  if (node === null || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) {
      collectRichTextLeaves(item, out);
    }
    return;
  }
  const type = getString(node, 'type');
  if (type === 'text') {
    const t = getString(node, 'text');
    if (t !== undefined && t.trim().length > 0) out.push(t);
    return;
  }
  if (type === 'user') {
    const uid = getString(node, 'user_id');
    if (uid !== undefined) out.push(`<@${uid}>`);
    return;
  }
  if (type === 'broadcast') {
    const range = getString(node, 'range');
    if (range !== undefined) out.push(`<!${range}>`);
    return;
  }
  if (type === 'link') {
    const label = getString(node, 'text');
    const url = getString(node, 'url');
    if (label !== undefined && label.trim().length > 0) out.push(label);
    else if (url !== undefined) out.push(url);
    return;
  }
  const textField: unknown = Reflect.get(node, 'text');
  if (typeof textField === 'string' && textField.trim().length > 0) {
    out.push(textField);
  } else if (textField !== null && typeof textField === 'object') {
    const inner = getString(textField, 'text');
    if (inner !== undefined && inner.trim().length > 0) out.push(inner);
  }
  const elements: unknown = Reflect.get(node, 'elements');
  if (Array.isArray(elements)) {
    collectRichTextLeaves(elements, out);
  }
  const fields: unknown = Reflect.get(node, 'fields');
  if (Array.isArray(fields)) {
    collectRichTextLeaves(fields, out);
  }
}

/**
 * Extracts full human-readable message text across Slack `text`, `blocks`, and `attachments`
 * (including bot alerts & forwarded messages, Spec 007 §2 Wave 2a / U-023).
 */
export function extractSlackRichBody(msgObj: object): string {
  const parts: string[] = [];
  const seen = new Set<string>();
  const addPart = (raw: string | undefined): void => {
    if (raw === undefined) return;
    const trimmed = raw.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) return;
    seen.add(trimmed);
    parts.push(trimmed);
  };

  addPart(getString(msgObj, 'text'));

  const blocksRaw: unknown = Reflect.get(msgObj, 'blocks');
  if (Array.isArray(blocksRaw)) {
    const blockPieces: string[] = [];
    collectRichTextLeaves(blocksRaw, blockPieces);
    const joinedBlocks = blockPieces.join(' ').trim();
    if (joinedBlocks.length > 0 && !seen.has(joinedBlocks)) {
      addPart(joinedBlocks);
    }
  }

  const attachmentsRaw: unknown = Reflect.get(msgObj, 'attachments');
  if (Array.isArray(attachmentsRaw)) {
    for (const att of attachmentsRaw) {
      const attObj = getRecord(att);
      if (attObj === null) continue;
      addPart(getString(attObj, 'pretext'));
      addPart(getString(attObj, 'title'));
      const attText = getString(attObj, 'text');
      const attFallback = getString(attObj, 'fallback');
      if (attText !== undefined && attText.trim().length > 0) {
        addPart(attText);
      } else {
        addPart(attFallback);
      }
      const attBlocksRaw: unknown = Reflect.get(attObj, 'blocks');
      if (Array.isArray(attBlocksRaw)) {
        const subPieces: string[] = [];
        collectRichTextLeaves(attBlocksRaw, subPieces);
        addPart(subPieces.join(' '));
      }
    }
  }

  return parts.join('\n');
}

/**
 * Extracts user mentions (`<@U...>`) and broadcast mentions (`<!channel>`, `<!here>`, `<!everyone>`)
 * into canonical `refs.mentions` (Spec 007 §2 Wave 2a / U-016).
 */
export function extractSlackMentions(body: string): readonly string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (m: string): void => {
    if (!seen.has(m)) {
      seen.add(m);
      out.push(m);
    }
  };

  const userMentionRe = /<@([UW][A-Z0-9]{2,32})(?:\|[^>]+)?>/g;
  for (const match of body.matchAll(userMentionRe)) {
    const uid = match[1];
    if (uid !== undefined) add(uid);
  }

  const broadcastRe = /<!(channel|here|everyone)(?:\|[^>]+)?>/gi;
  for (const match of body.matchAll(broadcastRe)) {
    const tag = match[1]?.toLowerCase();
    if (tag !== undefined) {
      add(`<!${tag}>`);
      add(`@${tag}`);
    }
  }

  return out;
}

/**
 * Extracts downloadable file attachments from a Slack message event for post-ACK async media download.
 */
export function extractSlackFiles(eventObj: unknown): readonly SlackDownloadableFile[] {
  const ev = getRecord(eventObj);
  if (ev === null) return [];
  const filesRaw: unknown = Reflect.get(ev, 'files');
  if (!Array.isArray(filesRaw)) return [];
  const out: SlackDownloadableFile[] = [];
  for (const item of filesRaw) {
    const f = getRecord(item);
    if (f === null) continue;
    const id = getString(f, 'id');
    const url = getString(f, 'url_private_download') ?? getString(f, 'url_private');
    if (id === undefined || url === undefined) continue;
    const name = getString(f, 'name') ?? getString(f, 'title') ?? `${id}.bin`;
    const mimetype = getString(f, 'mimetype');
    const size = getNum(f, 'size');
    const isExternal = getBool(f, 'is_external') === true;
    out.push({
      id,
      name,
      ...(mimetype !== undefined ? { mimetype } : {}),
      urlPrivateDownload: url,
      ...(size !== undefined ? { size } : {}),
      isExternal,
    });
  }
  return out;
}

export interface NormalizeSlackEventContext {
  readonly selfBotId?: string;
  readonly selfUserId?: string;
  readonly selfAppId?: string;
  readonly ownerUserId?: string;
  readonly ownerBotDmChannelId?: string | null;
  readonly knownOutboundIds?: ReadonlySet<string>;
  readonly now?: number;
}

/**
 * Normalizes a Slack Events API `event` object into zero or one canonical `ChannelInboundEvent`.
 * Handles:
 * - `message` (regular, `bot_message`, `thread_broadcast`, `file_share`) + `app_mention`
 * - `message_changed` (nested self-loop guard & unfurl/no-change filtering)
 * - `message_deleted`
 * - `reaction_added` (strictly `contentType: 'reaction'` signal — NEVER executes actions!)
 * - `member_joined_channel` / `member_left_channel` / `channel_shared` / `channel_unshared`
 */
export function normalizeSlackEvent(
  eventObj: unknown,
  ctx: NormalizeSlackEventContext = {},
): ChannelInboundEvent | null {
  const ev = getRecord(eventObj);
  if (ev === null) return null;

  const evType = getString(ev, 'type');
  const now = ctx.now ?? Date.now();

  if (
    evType === 'member_joined_channel' ||
    evType === 'member_left_channel' ||
    evType === 'channel_shared' ||
    evType === 'channel_unshared'
  ) {
    const ch = getString(ev, 'channel');
    if (ch === undefined || !/^[CDG][A-Z0-9]{4,32}$/.test(ch)) return null;
    return {
      type: 'audience_changed',
      platform: 'slack',
      channelId: `slack:${ch}`,
      observedAt: parseSlackTsToMs(getString(ev, 'event_ts'), now),
    };
  }

  if (evType === 'reaction_added') {
    const userId = getString(ev, 'user');
    const reaction = getString(ev, 'reaction');
    const item = getRecord(Reflect.get(ev, 'item'));
    if (userId === undefined || reaction === undefined || item === null) return null;
    if (getString(item, 'type') !== 'message') return null;
    if (ctx.selfUserId !== undefined && userId === ctx.selfUserId) return null;

    const ch = getString(item, 'channel');
    const targetTs = getString(item, 'ts');
    if (ch === undefined || !/^[CDG][A-Z0-9]{4,32}$/.test(ch) || targetTs === undefined) {
      return null;
    }
    const canonicalChannelId = `slack:${ch}`;
    const channelKind = inferSlackChannelKind(undefined, ch);
    const dmPeer =
      channelKind === 'dm'
        ? canonicalChannelId === ctx.ownerBotDmChannelId
          ? 'self_bot'
          : 'other'
        : undefined;
    const eventTs = getString(ev, 'event_ts') ?? `${targetTs}:${reaction}`;
    return {
      type: 'reaction_added',
      platform: 'slack',
      sourceId: eventTs,
      channelId: canonicalChannelId,
      channelKind,
      ...(dmPeer !== undefined ? { dmPeer } : {}),
      senderRef: userId,
      reaction,
      targetMessageId: targetTs,
      reactedAt: parseSlackTsToMs(getString(ev, 'event_ts'), now),
    };
  }

  if (evType !== 'message' && evType !== 'app_mention') {
    return null;
  }

  const ch = getString(ev, 'channel');
  if (ch === undefined || !/^[CDG][A-Z0-9]{4,32}$/.test(ch)) {
    return null;
  }
  const canonicalChannelId = `slack:${ch}`;
  const channelKind = inferSlackChannelKind(getString(ev, 'channel_type'), ch);
  const dmPeer =
    channelKind === 'dm'
      ? canonicalChannelId === ctx.ownerBotDmChannelId
        ? 'self_bot'
        : 'other'
      : undefined;
  const subtype = getString(ev, 'subtype');

  if (subtype === 'message_changed') {
    const nestedMsg = getRecord(Reflect.get(ev, 'message'));
    const prevMsg = getRecord(Reflect.get(ev, 'previous_message'));
    if (nestedMsg === null) return null;

    // Self-loop guard: own `chat.update` triggers `message_changed` with nested bot_id/user or outbox metadata!
    if (
      isSelfBotSender(nestedMsg, ctx.selfBotId, ctx.selfUserId) ||
      isSelfOutboxEcho(nestedMsg, ch, ctx)
    ) {
      return null;
    }

    const nextText = extractSlackRichBody(nestedMsg);
    const prevText = prevMsg !== null ? extractSlackRichBody(prevMsg) : undefined;
    // Ignore Slack link-unfurl / metadata-only message_changed events where text did not change.
    if (prevText !== undefined && prevText === nextText) {
      return null;
    }

    const sourceId = getString(nestedMsg, 'ts');
    if (sourceId === undefined) return null;
    const senderRef = getString(nestedMsg, 'user') ?? getString(nestedMsg, 'bot_id') ?? 'unknown';

    const rawEditTs = getString(ev, 'ts') ?? getString(ev, 'event_ts');
    return {
      type: 'message_revise',
      platform: 'slack',
      sourceId,
      channelId: canonicalChannelId,
      channelKind,
      senderRef,
      isSelfBot: false,
      revisedAt: parseSlackTsToMs(rawEditTs, now),
      ...(rawEditTs !== undefined ? { sourceOrderKey: rawEditTs } : {}),
      body: nextText,
    };
  }

  if (subtype === 'message_deleted') {
    const prevMsg = getRecord(Reflect.get(ev, 'previous_message'));
    const deletedTs = getString(ev, 'deleted_ts') ?? getString(prevMsg, 'ts');
    if (deletedTs === undefined) return null;
    return {
      type: 'message_redact',
      platform: 'slack',
      sourceId: deletedTs,
      channelId: canonicalChannelId,
      redactedAt: parseSlackTsToMs(getString(ev, 'ts') ?? getString(ev, 'event_ts'), now),
      reason: 'source_deleted',
    };
  }

  if (
    subtype !== undefined &&
    subtype !== 'thread_broadcast' &&
    subtype !== 'file_share' &&
    subtype !== 'bot_message'
  ) {
    // Ignore join/leave/channel_topic/pinned_item system noise
    return null;
  }

  const ts = getString(ev, 'ts');
  if (ts === undefined) return null;
  const body = extractSlackRichBody(ev);
  const files = extractSlackFiles(ev);
  if (body.length === 0 && files.length === 0) return null;

  const isEcho =
    isSelfBotSender(ev, ctx.selfBotId, ctx.selfUserId) ||
    isSelfOutboxEcho(ev, ch, ctx);

  const botId = getString(ev, 'bot_id');
  const userId = getString(ev, 'user');
  const isBotMsg = subtype === 'bot_message' || botId !== undefined;
  const senderRef = userId ?? botId ?? getString(ev, 'username') ?? 'unknown';
  const senderKind = isBotMsg ? 'bot' : userId !== undefined ? 'human' : 'unknown';
  const threadTs = getString(ev, 'thread_ts');
  const mentions = extractSlackMentions(body);

  return {
    type: 'message_upsert',
    platform: 'slack',
    sourceId: ts,
    channelId: canonicalChannelId,
    channelKind,
    ...(dmPeer !== undefined ? { dmPeer } : {}),
    senderRef,
    senderKind,
    isSelfBot: isEcho,
    sentAt: parseSlackTsToMs(ts, now),
    body: body.length > 0 ? body : `[attachment: ${files.map((f) => f.name).join(', ')}]`,
    ...(mentions.length > 0 ? { mentions } : {}),
    ...(threadTs !== undefined && threadTs !== ts ? { threadExternalId: threadTs } : {}),
  };
}

/**
 * Normalizes a Slack `block_actions` interactive payload into `ChannelInboundEvent[]`.
 */
export function normalizeSlackBlockActions(
  payloadObj: unknown,
  now: number = Date.now(),
): readonly ChannelInboundEvent[] {
  const payload = getRecord(payloadObj);
  if (payload === null || getString(payload, 'type') !== 'block_actions') {
    return [];
  }
  const userObj = getRecord(Reflect.get(payload, 'user'));
  const channelObj = getRecord(Reflect.get(payload, 'channel'));
  const messageObj = getRecord(Reflect.get(payload, 'message'));
  const containerObj = getRecord(Reflect.get(payload, 'container'));

  const senderRef = getString(userObj, 'id');
  const externalChannelId = getString(channelObj, 'id') ?? getString(containerObj, 'channel_id');
  const externalMessageId = getString(messageObj, 'ts') ?? getString(containerObj, 'message_ts');
  const actionsRaw: unknown = Reflect.get(payload, 'actions');

  if (
    senderRef === undefined ||
    externalChannelId === undefined ||
    externalMessageId === undefined ||
    !Array.isArray(actionsRaw)
  ) {
    return [];
  }

  const out: ChannelInboundEvent[] = [];
  for (const act of actionsRaw) {
    const actObj = getRecord(act);
    if (actObj === null) continue;
    const tokenId = getString(actObj, 'value');
    const actionTs = getString(actObj, 'action_ts') ?? getString(payload, 'trigger_id') ?? String(now);
    const actionId = getString(actObj, 'action_id') ?? 'sd_act';
    if (tokenId === undefined || tokenId.length === 0) continue;
    out.push({
      type: 'action_callback',
      platform: 'slack',
      callbackId: `${actionId}:${actionTs}`,
      tokenId,
      senderSource: 'slack',
      senderRef,
      externalChannelId,
      externalMessageId,
      clickedAt: parseSlackTsToMs(getString(actObj, 'action_ts'), now),
    });
  }
  return out;
}

export interface HandleSlackEventsApiInput {
  readonly signingSecret: string;
  readonly timestampHeader: string | undefined;
  readonly signatureHeader: string | undefined;
  readonly rawBody: Buffer | Uint8Array;
  readonly nowSec?: number;
  readonly selfBotId?: string;
  readonly selfUserId?: string;
  readonly selfAppId?: string;
  readonly ownerBotDmChannelId?: string | null;
  readonly sink: ChannelInboundSink;
}

/**
 * Verifies and processes an inbound Slack Events API HTTP request.
 * Awaits durable `sink.onEvent(...)` before returning HTTP 200.
 */
export async function handleSlackEventsApiRequest(
  input: HandleSlackEventsApiInput,
): Promise<{ readonly status: number; readonly body: string }> {
  const sigCheck = verifySlackSignature({
    signingSecret: input.signingSecret,
    timestampHeader: input.timestampHeader,
    signatureHeader: input.signatureHeader,
    rawBody: input.rawBody,
    ...(input.nowSec !== undefined ? { nowSec: input.nowSec } : {}),
  });
  if (!sigCheck.ok) {
    return {
      status: 401,
      body: JSON.stringify({ ok: false, error: sigCheck.reason }),
    };
  }

  const rawText = Buffer.from(
    input.rawBody.buffer,
    input.rawBody.byteOffset,
    input.rawBody.byteLength,
  ).toString('utf8');

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return { status: 400, body: JSON.stringify({ ok: false, error: 'invalid_json' }) };
  }

  const bodyObj = getRecord(parsed);
  if (bodyObj === null) {
    return { status: 400, body: JSON.stringify({ ok: false, error: 'invalid_payload' }) };
  }

  const reqType = getString(bodyObj, 'type');
  if (reqType === 'url_verification') {
    const challenge = getString(bodyObj, 'challenge');
    if (challenge === undefined) {
      return { status: 400, body: JSON.stringify({ ok: false, error: 'missing_challenge' }) };
    }
    return { status: 200, body: JSON.stringify({ challenge }) };
  }

  if (reqType === 'event_callback') {
    const normalized = normalizeSlackEvent(Reflect.get(bodyObj, 'event'), {
      ...(input.selfBotId !== undefined ? { selfBotId: input.selfBotId } : {}),
      ...(input.selfUserId !== undefined ? { selfUserId: input.selfUserId } : {}),
      ...(input.selfAppId !== undefined ? { selfAppId: input.selfAppId } : {}),
      ...(input.ownerBotDmChannelId !== undefined
        ? { ownerBotDmChannelId: input.ownerBotDmChannelId }
        : {}),
    });
    if (normalized !== null) {
      await input.sink.onEvent(normalized);
    }
    return { status: 200, body: JSON.stringify({ ok: true }) };
  }

  return { status: 200, body: JSON.stringify({ ok: true, ignored: true }) };
}
