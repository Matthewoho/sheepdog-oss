import { MAX_DELIVERY_PAYLOAD_BYTES, type DeliveryId, type ItemId } from '@sheepdog/kernel';
import { sha256Hex } from '@sheepdog/profile';

export const DELIVERY_MARKER_PREFIX = '[sd2:delivery=';

export function formatDeliveryMarker(deliveryId: DeliveryId): string {
  return `${DELIVERY_MARKER_PREFIX}${deliveryId}]`;
}

const utf8Encoder = new TextEncoder();

/**
 * Exact UTF-8 byte length (never uses UTF-16 `.length`, which undercounts CJK by up to 3x).
 */
export function utf8ByteLength(text: string): number {
  return utf8Encoder.encode(text).byteLength;
}

/**
 * Truncates `text` to fit strictly within `maxBytes` UTF-8 bytes without splitting
 * multi-byte UTF-8 sequences or UTF-16 surrogate pairs.
 */
export function truncateUtf8ToBytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0) {
    return '';
  }
  if (utf8ByteLength(text) <= maxBytes) {
    return text;
  }
  let used = 0;
  let cutIndex = 0;
  for (const cp of text) {
    const cpBytes = utf8Encoder.encode(cp).byteLength;
    if (used + cpBytes > maxBytes) {
      break;
    }
    used += cpBytes;
    cutIndex += cp.length;
  }
  return text.slice(0, cutIndex);
}

export interface DeliveryPromptSignalEntry {
  readonly signalId: string;
  readonly rev: number;
  readonly sender: string;
  readonly channelId: string;
  readonly excerpt: string;
  readonly totalBytes: number;
}

export interface DeliveryPromptInput {
  readonly deliveryId: DeliveryId;
  readonly targetParty: string;
  readonly itemId?: ItemId;
  readonly itemTitle?: string;
  readonly priority: 'normal' | 'owner_urgent';
  readonly receiptRequired: boolean;
  readonly instruction?: string;
  readonly signals: readonly DeliveryPromptSignalEntry[];
}

export type PayloadDegradationStage =
  | 'full_excerpts'
  | 'short_excerpts'
  | 'signal_pointers'
  | 'count_and_paging';

export interface RenderedDeliveryPrompt {
  readonly text: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly stage: PayloadDegradationStage;
  readonly marker: string;
  readonly omittedSignalCount: number;
}

function renderHeader(input: DeliveryPromptInput, marker: string): string {
  const lines = [
    marker,
    `party: ${input.targetParty}`,
    ...(input.itemId !== undefined
      ? [`item: ${input.itemId}${input.itemTitle !== undefined ? ` (${input.itemTitle})` : ''}`]
      : []),
    `priority: ${input.priority}`,
    `receipt_required: ${input.receiptRequired ? 'true' : 'false'}`,
  ];
  if (input.instruction !== undefined && input.instruction.trim().length > 0) {
    lines.push(`instruction: ${input.instruction.trim()}`);
  }
  return lines.join('\n');
}

function renderWithExcerpts(
  header: string,
  signals: readonly DeliveryPromptSignalEntry[],
  perExcerptMaxBytes: number | null,
): string {
  if (signals.length === 0) {
    return header;
  }
  const blocks: string[] = [header, '', '--- signals ---'];
  for (const s of signals) {
    const body =
      perExcerptMaxBytes === null
        ? s.excerpt
        : utf8ByteLength(s.excerpt) > perExcerptMaxBytes
          ? `${truncateUtf8ToBytes(s.excerpt, Math.max(0, perExcerptMaxBytes - 32))}...[truncated; use sheepdog_signal_get]`
          : s.excerpt;
    blocks.push(
      `[signal ${s.signalId} rev=${String(s.rev)} bytes=${String(s.totalBytes)} from=${s.sender} ch=${s.channelId}]`,
      body,
    );
  }
  return blocks.join('\n');
}

function renderPointersOnly(
  header: string,
  signals: readonly DeliveryPromptSignalEntry[],
): string {
  if (signals.length === 0) {
    return header;
  }
  const lines: string[] = [
    header,
    '',
    '--- signal pointers (use sheepdog_signal_get to read bodies) ---',
  ];
  for (const s of signals) {
    lines.push(
      `- signalId=${s.signalId} rev=${String(s.rev)} bytes=${String(s.totalBytes)} from=${s.sender} ch=${s.channelId}`,
    );
  }
  return lines.join('\n');
}

function renderCountAndPaging(
  header: string,
  signals: readonly DeliveryPromptSignalEntry[],
  maxBytes: number,
): { readonly text: string; readonly omittedSignalCount: number } {
  const basePrefix = `${header}\n\n--- signals summary (total=${String(signals.length)}; use sheepdog_context & sheepdog_signal_get) ---\n`;
  if (utf8ByteLength(basePrefix) > maxBytes) {
    // Preserve marker unconditionally at top; trim only non-marker tail of header
    const markerEnd = header.indexOf('\n');
    const markerLine = markerEnd >= 0 ? header.slice(0, markerEnd) : header;
    const footer = `\n[truncated; total_signals=${String(signals.length)}; call sheepdog_context]`;
    const markerBytes = utf8ByteLength(markerLine);
    const footerBytes = utf8ByteLength(footer);
    if (markerBytes + footerBytes > maxBytes) {
      return {
        text: markerLine,
        omittedSignalCount: signals.length,
      };
    }
    const budgetForRest = Math.max(0, maxBytes - markerBytes - footerBytes);
    const restHeader = markerEnd >= 0 ? header.slice(markerEnd) : '';
    return {
      text: `${markerLine}${truncateUtf8ToBytes(restHeader, budgetForRest)}${footer}`,
      omittedSignalCount: signals.length,
    };
  }

  let acc = basePrefix;
  let included = 0;
  for (const s of signals) {
    const line = `- ${s.signalId} (rev=${String(s.rev)}, bytes=${String(s.totalBytes)})\n`;
    const remainingAfter = signals.length - included - 1;
    const tailNote =
      remainingAfter > 0
        ? `... +${String(remainingAfter)} more signals; call sheepdog_context and sheepdog_signal_get`
        : '';
    if (utf8ByteLength(acc) + utf8ByteLength(line) + utf8ByteLength(tailNote) > maxBytes) {
      break;
    }
    acc += line;
    included += 1;
  }
  const omitted = signals.length - included;
  if (omitted > 0) {
    const tail = `... +${String(omitted)} more signals; call sheepdog_context and sheepdog_signal_get`;
    acc += tail;
  }
  return { text: acc.trimEnd(), omittedSignalCount: omitted };
}

/**
 * Pure 40KB UTF-8 byte gate with 4 deterministic degradation stages:
 * 1. `full_excerpts`
 * 2. `short_excerpts`
 * 3. `signal_pointers`
 * 4. `count_and_paging`
 * The delivery marker `[sd2:delivery=<id>]` is pinned at the head and NEVER truncated.
 */
export function renderDeliveryPrompt(
  input: DeliveryPromptInput,
  maxBytes: number = MAX_DELIVERY_PAYLOAD_BYTES,
): RenderedDeliveryPrompt {
  const marker = formatDeliveryMarker(input.deliveryId);
  if (utf8ByteLength(marker) > maxBytes) {
    throw new Error(`Delivery marker itself exceeds maxBytes (${String(maxBytes)})`);
  }

  const header = renderHeader(input, marker);

  // Stage 1: Full excerpts
  const fullText = renderWithExcerpts(header, input.signals, null);
  const fullBytes = utf8ByteLength(fullText);
  if (fullBytes <= maxBytes) {
    return {
      text: fullText,
      bytes: fullBytes,
      sha256: sha256Hex(fullText),
      stage: 'full_excerpts',
      marker,
      omittedSignalCount: 0,
    };
  }

  // Stage 2: Short excerpts (512 UTF-8 bytes per signal)
  const shortText = renderWithExcerpts(header, input.signals, 512);
  const shortBytes = utf8ByteLength(shortText);
  if (shortBytes <= maxBytes) {
    return {
      text: shortText,
      bytes: shortBytes,
      sha256: sha256Hex(shortText),
      stage: 'short_excerpts',
      marker,
      omittedSignalCount: 0,
    };
  }

  // Stage 3: Signal pointers only (seat reads bodies via sheepdog_signal_get)
  const pointersText = renderPointersOnly(header, input.signals);
  const pointersBytes = utf8ByteLength(pointersText);
  if (pointersBytes <= maxBytes) {
    return {
      text: pointersText,
      bytes: pointersBytes,
      sha256: sha256Hex(pointersText),
      stage: 'signal_pointers',
      marker,
      omittedSignalCount: 0,
    };
  }

  // Stage 4: Count + paging pointers fitting strictly within maxBytes
  const paged = renderCountAndPaging(header, input.signals, maxBytes);
  const pagedBytes = utf8ByteLength(paged.text);
  return {
    text: paged.text,
    bytes: pagedBytes,
    sha256: sha256Hex(paged.text),
    stage: 'count_and_paging',
    marker,
    omittedSignalCount: paged.omittedSignalCount,
  };
}
