import { CardSpecError, toCard } from '@json-render/chat';
import {
  SlackBlockError,
  cardToSlackBlocks,
  cardToSlackFallbackText,
  type SlackBlock,
  type SlackCardElement,
} from '@chat-adapter/slack/blocks';
import { SLACK_MAX_BLOCKS } from './blocks.js';

/** Slack native card hard limits (max 1 data_table, max 2 charts/images, chart title <= 50, labels <= 20). */
export const SLACK_JSON_RENDER_LIMITS = {
  tables: 1,
  charts: 2,
  chartTitle: 50,
  chartLabel: 20,
} as const;

export const MAX_CARD_SPEC_BYTES = 65_536;
export const MAX_CARD_SPEC_DEPTH = 16;
export const MAX_CARD_SPEC_STRINGS = 2000;

const FORBIDDEN_SPEC_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export interface RenderedSlackJsonCard {
  readonly blocks: readonly Record<string, unknown>[];
  readonly fallbackText: string;
  readonly tableCount: number;
  readonly chartCount: number;
  readonly imageCount: number;
}

type JsonRenderSpecInput = Parameters<typeof toCard>[0];

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function assertSafeDepthAndKeys(val: unknown, depth: number): void {
  if (depth > MAX_CARD_SPEC_DEPTH) {
    throw new Error(`cardSpec exceeds maximum nesting depth (${String(MAX_CARD_SPEC_DEPTH)})`);
  }
  if (Array.isArray(val)) {
    for (const item of val) {
      assertSafeDepthAndKeys(item, depth + 1);
    }
    return;
  }
  if (isPlainObject(val)) {
    for (const [k, v] of Object.entries(val)) {
      if (FORBIDDEN_SPEC_KEYS.has(k)) {
        throw new Error(`cardSpec contains forbidden object key "${k}"`);
      }
      assertSafeDepthAndKeys(v, depth + 1);
    }
  }
}

/**
 * Extracts all visible string values from a json-render cardSpec (props, visible, repeat, state)
 * so policy gates inspect every rendered word. Only skips structural element-level `type` & `children`,
 * NEVER skipping keys named `type`/`children`/`root` inside `props` or `state`.
 */
export function extractCardSpecStrings(rawSpec: Record<string, unknown>): string {
  const strings: string[] = [];
  const collectAll = (val: unknown, depth: number): void => {
    if (depth > MAX_CARD_SPEC_DEPTH) {
      throw new Error(`cardSpec exceeds maximum nesting depth (${String(MAX_CARD_SPEC_DEPTH)})`);
    }
    if (typeof val === 'string') {
      const trimmed = val.trim();
      if (trimmed.length > 0) {
        if (strings.length >= MAX_CARD_SPEC_STRINGS) {
          throw new Error(
            `cardSpec exceeds maximum inspectable string count (${String(MAX_CARD_SPEC_STRINGS)})`,
          );
        }
        strings.push(trimmed);
      }
      return;
    }
    if (Array.isArray(val)) {
      for (const item of val) collectAll(item, depth + 1);
      return;
    }
    if (isPlainObject(val)) {
      for (const v of Object.values(val)) {
        collectAll(v, depth + 1);
      }
    }
  };

  const elementsVal = rawSpec.elements;
  if (isPlainObject(elementsVal)) {
    for (const elVal of Object.values(elementsVal)) {
      if (!isPlainObject(elVal)) continue;
      for (const [k, v] of Object.entries(elVal)) {
        if (k === 'type' || k === 'children') continue;
        collectAll(v, 1);
      }
    }
  }
  if (rawSpec.state !== undefined) {
    collectAll(rawSpec.state, 1);
  }
  return strings.join('\n');
}

function isSlackCardElement(v: unknown): v is SlackCardElement {
  return isPlainObject(v) && v.type === 'card' && Array.isArray(v.children);
}

function isJsonRenderSpec(v: unknown): v is JsonRenderSpecInput {
  if (!isPlainObject(v)) return false;
  if (typeof v.root !== 'string' || v.root.trim().length === 0) return false;
  if (!isPlainObject(v.elements)) return false;
  for (const el of Object.values(v.elements)) {
    if (!isPlainObject(el) || typeof el.type !== 'string') return false;
  }
  return true;
}

function isSafeHttpsUrl(raw: unknown): boolean {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    return false;
  }
  try {
    const parsed = new URL(raw.trim());
    return parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * Security boundary validator run BEFORE `@json-render/chat` compilation:
 * - Caps raw spec size at 64 KiB.
 * - Rejects interactive `Button` elements so agents can NEVER forge Sheepdog approval/stop callbacks
 *   (read-only `LinkButton` with `https://` URLs is permitted).
 * - Rejects non-`https://` URLs on `Card.imageUrl`, `Image`, and `LinkButton` elements.
 */
export function assertSafeJsonRenderSpec(rawSpec: unknown): Record<string, unknown> {
  if (!isPlainObject(rawSpec)) {
    throw new Error('cardSpec must be a JSON object with "root" and "elements"');
  }
  assertSafeDepthAndKeys(rawSpec, 0);
  const serialized = JSON.stringify(rawSpec);
  if (Buffer.byteLength(serialized, 'utf8') > MAX_CARD_SPEC_BYTES) {
    throw new Error(`cardSpec exceeds maximum size of ${String(MAX_CARD_SPEC_BYTES)} bytes`);
  }
  const rootVal = rawSpec.root;
  const elementsVal = rawSpec.elements;
  if (typeof rootVal !== 'string' || rootVal.trim().length === 0) {
    throw new Error('cardSpec.root must be a non-empty string');
  }
  if (!isPlainObject(elementsVal)) {
    throw new Error('cardSpec.elements must be a JSON object');
  }

  let tableCount = 0;
  let chartCount = 0;
  let imageCount = 0;

  for (const [elKey, elVal] of Object.entries(elementsVal)) {
    if (!isPlainObject(elVal)) {
      throw new Error(`cardSpec.elements["${elKey}"] must be an object`);
    }
    const elType = elVal.type;
    const elProps = isPlainObject(elVal.props) ? elVal.props : {};
    if (elType === 'Button') {
      throw new Error(
        `cardSpec.elements["${elKey}"]: interactive Button is forbidden inside agent cardSpec (use LinkButton or Sheepdog ask options)`,
      );
    }
    if (elType === 'Card' && elProps.imageUrl !== undefined && elProps.imageUrl !== null && elProps.imageUrl !== '') {
      imageCount += 1;
      if (!isSafeHttpsUrl(elProps.imageUrl)) {
        throw new Error(`cardSpec.elements["${elKey}"]: Card.props.imageUrl must be a valid https:// URL`);
      }
    }
    if (elType === 'LinkButton') {
      if (!isSafeHttpsUrl(elProps.url)) {
        throw new Error(`cardSpec.elements["${elKey}"]: LinkButton.props.url must be a valid https:// URL`);
      }
    }
    if (elType === 'Image') {
      imageCount += 1;
      if (!isSafeHttpsUrl(elProps.url)) {
        throw new Error(`cardSpec.elements["${elKey}"]: Image.props.url must be a valid https:// URL`);
      }
    }
    if (elType === 'Table') {
      tableCount += 1;
    }
    if (elType === 'Chart') {
      chartCount += 1;
    }
  }

  if (tableCount > SLACK_JSON_RENDER_LIMITS.tables) {
    throw new Error(
      `cardSpec exceeds Slack table limit (${String(tableCount)} > ${String(SLACK_JSON_RENDER_LIMITS.tables)})`,
    );
  }
  if (chartCount + imageCount > SLACK_JSON_RENDER_LIMITS.charts) {
    throw new Error(
      `cardSpec exceeds Slack visual limit: charts (${String(chartCount)}) + images (${String(imageCount)}) > ${String(SLACK_JSON_RENDER_LIMITS.charts)}`,
    );
  }

  return rawSpec;
}

/**
 * Compiles a `json-render` spec into native Slack Block Kit blocks using the official
 * `@json-render/chat` (`toCard`) + `@chat-adapter/slack/blocks` (`cardToSlackBlocks`) pipeline.
 *
 * Enforces Slack hard limits (`<= 1 data_table`, `<= 2 charts/images`, `<= 50 blocks`) and
 * guarantees zero forged interactive buttons.
 */
export function renderJsonRenderSpecToSlack(
  rawSpec: unknown,
  options?: { readonly maxBlocks?: number },
): RenderedSlackJsonCard {
  const safeSpec = assertSafeJsonRenderSpec(rawSpec);
  if (!isJsonRenderSpec(safeSpec)) {
    throw new Error('cardSpec must contain string "root" and object "elements" with typed entries');
  }
  const maxBlocks = Math.min(options?.maxBlocks ?? SLACK_MAX_BLOCKS, SLACK_MAX_BLOCKS);

  let card: unknown;
  try {
    card = toCard(safeSpec, {
      limits: SLACK_JSON_RENDER_LIMITS,
    });
  } catch (err: unknown) {
    if (err instanceof CardSpecError) {
      const detail = err.issues.join('; ');
      throw new Error(`Invalid json-render cardSpec: ${detail || err.message}`);
    }
    throw err;
  }

  if (!isSlackCardElement(card)) {
    throw new Error('Compiled json-render card did not produce a valid root Card element');
  }

  let slackBlocks: SlackBlock[];
  let fallbackText: string;
  try {
    // Pass maxBlocks + 1 so cardToSlackBlocks does NOT silently slice overflow off (e.g. dropping a trailing data_table);
    // instead we detect overflow explicitly and fail closed below.
    slackBlocks = cardToSlackBlocks(card, { maxBlocks: maxBlocks + 1 });
    fallbackText = cardToSlackFallbackText(card);
  } catch (err: unknown) {
    if (err instanceof SlackBlockError) {
      throw new Error(`Slack Block Kit conversion failed: ${err.message}`);
    }
    throw err;
  }

  if (slackBlocks.length > maxBlocks) {
    throw new Error(
      `Rendered Slack blocks (${String(slackBlocks.length)}) exceed maxBlocks (${String(maxBlocks)})`,
    );
  }

  let tableCount = 0;
  let chartCount = 0;
  let imageCount = 0;
  const plainBlocks: Record<string, unknown>[] = [];
  for (const blk of slackBlocks) {
    if (blk.type === 'data_table' || blk.type === 'table') tableCount += 1;
    if (blk.type === 'data_visualization') chartCount += 1;
    if (blk.type === 'image') {
      imageCount += 1;
      if (!isSafeHttpsUrl(blk.image_url)) {
        throw new Error('Rendered Slack image block must use a valid https:// URL');
      }
    }
    if (blk.type === 'actions' && Array.isArray(blk.elements)) {
      for (const actEl of blk.elements) {
        if (!isPlainObject(actEl) || actEl.type !== 'button' || !isSafeHttpsUrl(actEl.url)) {
          throw new Error(
            'Rendered Slack cardSpec unexpectedly contained a non-link or non-https interactive element',
          );
        }
      }
    }
    plainBlocks.push({ ...blk });
  }

  if (tableCount > SLACK_JSON_RENDER_LIMITS.tables) {
    throw new Error(
      `Rendered Slack card exceeds max 1 table limit (got ${String(tableCount)})`,
    );
  }
  if (chartCount + imageCount > SLACK_JSON_RENDER_LIMITS.charts) {
    throw new Error(
      `Rendered Slack card exceeds max 2 charts/images limit (got ${String(chartCount + imageCount)})`,
    );
  }

  return {
    blocks: plainBlocks,
    fallbackText,
    tableCount,
    chartCount,
    imageCount,
  };
}
