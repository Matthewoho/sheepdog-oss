import {
  sanitizeCardText,
  type ChannelActionButton,
  type ChannelCardUpdate,
  type OutboundMessage,
} from '@sheepdog/channel';
import { renderJsonRenderSpecToSlack } from './json-render.js';

export const SLACK_SECTION_MAX_CHARS = 3000;
export const SLACK_HEADER_MAX_CHARS = 150;
export const SLACK_MAX_BLOCKS = 50;

/** Orange color bar for interactive ask/approval cards (`U-093`). */
export const SLACK_CARD_COLOR_ASK = '#f59e0b';
/** Blue color bar for informational report/notice/resolved cards (`U-093`). */
export const SLACK_CARD_COLOR_REPORT = '#3b82f6';
/** Neutral slate bar when explicitly requested. */
export const SLACK_CARD_COLOR_NEUTRAL = '#64748b';

export interface SlackAttachmentPayload {
  readonly color: string;
  readonly fallback: string;
  readonly blocks: readonly Record<string, unknown>[];
}

export interface SlackBlockPayload {
  readonly text: string;
  readonly blocks: readonly Record<string, unknown>[];
  readonly color?: string;
  readonly attachments?: readonly SlackAttachmentPayload[];
  readonly metadata: {
    readonly event_type: 'sheepdog_outbox';
    readonly event_payload: {
      readonly outbox_id: string;
      readonly channel_id: string;
    };
  };
}

function clampSectionMrkdwn(text: string): string {
  if (text.length <= SLACK_SECTION_MAX_CHARS) {
    return text;
  }
  const suffix = '\n... [truncated]';
  return `${text.slice(0, SLACK_SECTION_MAX_CHARS - suffix.length)}${suffix}`;
}

function escapeSlackMrkdwn(raw: string): string {
  return raw.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/**
 * Converts common Markdown into clean Slack `mrkdwn` so cards never leak broken `**bold**`,
 * multi-line `*summary*` stars, or CJK-glued literal backticks.
 */
export function markdownToSlackMrkdwn(raw: string): string {
  const escaped = escapeSlackMrkdwn(raw);
  const lines = escaped.split(/\r?\n/);
  let inFence = false;
  const converted = lines.map((line) => {
    const trimmed = line.trim();
    if (trimmed.startsWith('```')) {
      inFence = !inFence;
      return line;
    }
    if (inFence) {
      return line;
    }
    let out = line;
    // Headings `### Title` -> `*Title*`
    out = out.replace(/^\s*#{1,6}\s+(.+?)\s*$/, (_m, heading: string) => `*${heading.replace(/\*\*/g, '')}*`);
    // Standard Markdown bold `**text**` -> Slack `*text*` (single-line safe)
    out = out.replace(/\*\*([^\n*]+?)\*\*/g, '*$1*');
    // Pad CJK/punctuation-glued inline backticks so Slack parses every code chip cleanly
    out = out.replace(/([、，。：；（）【】《》\u4e00-\u9fff])(`[^`\n]+`)/g, '$1 $2');
    out = out.replace(/(`[^`\n]+`)([、，。：；（）【】《》\u4e00-\u9fff])/g, '$1 $2');
    return out;
  });
  return converted.join('\n');
}

function formatBoldLinesSlack(raw: string): string {
  return raw
    .split(/\r?\n/)
    .map((line) => {
      const t = line.trim();
      if (t.length === 0) return '';
      return `*${markdownToSlackMrkdwn(t).replace(/^\*+|\*+$/g, '')}*`;
    })
    .filter((line) => line.length > 0)
    .join('\n');
}

function formatSlackChannelRef(raw: string, displayLabel?: string): string {
  if (displayLabel !== undefined && displayLabel.trim().length > 0) {
    return escapeSlackMrkdwn(sanitizeCardText(displayLabel).trim());
  }
  const clean = sanitizeCardText(raw).trim();
  const chMatch = /^(?:slack:)?([CG][A-Z0-9]{4,32})$/.exec(clean);
  if (chMatch !== null && chMatch[1] !== undefined) {
    return `<#${chMatch[1]}>`;
  }
  const dmMatch = /^(?:slack:)?(D[A-Z0-9]{4,32})$/.exec(clean);
  if (dmMatch !== null && dmMatch[1] !== undefined) {
    return `私聊 (\`${dmMatch[1]}\`)`;
  }
  return `\`${escapeSlackMrkdwn(clean)}\``;
}

function formatCodeFencedBody(raw: string): string {
  const safe = sanitizeCardText(raw).replace(/```/g, "'''");
  return `\`\`\`\n${safe}\n\`\`\``;
}

function formatBeijingTime(epochMs: number): string {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
  const parts = fmt.formatToParts(new Date(epochMs));
  const get = (t: string): string => parts.find((p) => p.type === t)?.value ?? '00';
  return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')}:${get('second')} CST`;
}

function buttonSortWeight(kind: ChannelActionButton['actionKind']): number {
  switch (kind) {
    case 'approve':
      return 0;
    case 'option':
    case 'loop_promote':
    case 'done':
      return 1;
    case 'loop_pause':
      return 2;
    case 'deny':
      return 3;
    case 'stop':
      return 4;
  }
}

/**
 * Deterministic Block Kit button ordering (Spec 007 §2 Wave 2b / U-078):
 * `approve` leftmost -> option/promote/done buttons in original order -> `loop_pause` -> `deny` -> `stop` rightmost.
 */
export function sortSlackActionButtons(
  buttons: readonly ChannelActionButton[],
): readonly ChannelActionButton[] {
  return buttons
    .map((btn, idx) => ({ btn, idx, weight: buttonSortWeight(btn.actionKind) }))
    .sort((a, b) => (a.weight !== b.weight ? a.weight - b.weight : a.idx - b.idx))
    .map((entry) => entry.btn);
}

function buildActionElements(buttons: readonly ChannelActionButton[]): readonly Record<string, unknown>[] {
  const sorted = sortSlackActionButtons(buttons);
  return sorted.map((btn, idx) => {
    const style =
      btn.actionKind === 'approve'
        ? 'primary'
        : btn.actionKind === 'deny'
          ? 'danger'
          : undefined;
    return {
      type: 'button',
      action_id: `sd_act_${String(idx)}`,
      value: btn.tokenId,
      text: {
        type: 'plain_text',
        text: sanitizeCardText(btn.label).slice(0, 75),
        emoji: false,
      },
      ...(style !== undefined ? { style } : {}),
    };
  });
}

/**
 * Enforces Slack's 50-block hard cap per message/attachment (Spec 007 §2 Wave 2b / U-087).
 */
export function clampSlackBlocksToLimit(
  blocks: readonly Record<string, unknown>[],
  maxBlocks: number = SLACK_MAX_BLOCKS,
): readonly Record<string, unknown>[] {
  if (blocks.length <= maxBlocks) {
    return blocks;
  }
  const keep = Math.max(1, maxBlocks - 1);
  return [
    ...blocks.slice(0, keep),
    {
      type: 'context',
      elements: [
        {
          type: 'mrkdwn',
          text: `_... truncated (${String(blocks.length - keep)} more blocks omitted; inspect full view in Web workbench)_`,
        },
      ],
    },
  ];
}

function resolveCardColor(message: OutboundMessage): string | undefined {
  if (message.cardTone === 'amber') return SLACK_CARD_COLOR_ASK;
  if (message.cardTone === 'blue') return SLACK_CARD_COLOR_REPORT;
  if (message.cardTone === 'neutral') return SLACK_CARD_COLOR_NEUTRAL;
  if (message.kind === 'approval_card' || message.kind === 'ask' || message.startCard === true) {
    return SLACK_CARD_COLOR_ASK;
  }
  if (message.kind === 'report' || message.kind === 'notice') {
    return SLACK_CARD_COLOR_REPORT;
  }
  // Conversational colleague replies render without a colored card sidebar
  return undefined;
}

/**
 * Builds Slack Block Kit payload for an outbound Sheepdog message or approval card.
 * - Enforces `section.text <= 3000` characters and `blocks.length <= 50`.
 * - Deterministic button ordering (`approve` left -> options -> `deny`/`stop` right).
 * - Uses Slack `attachments[].color` (`#f59e0b` orange for ask/approval, `#3b82f6` blue for report/notice, U-093).
 * - Attaches `metadata.event_payload.{outbox_id, channel_id}` for strict self-echo verification (U-028).
 */
export interface BuildSlackBlocksOptions {
  /** Optional human-readable target channel label (e.g. `私聊 · Alice`) so approval cards never expose raw `D...` IDs. */
  readonly targetChannelLabel?: string;
}

export function buildSlackBlocks(
  message: OutboundMessage,
  options?: BuildSlackBlocksOptions,
): SlackBlockPayload {
  // Native json-render card path (`@json-render/chat` toCard + `@chat-adapter/slack/blocks` cardToSlackBlocks):
  // MUST emit top-level `blocks` (no legacy `attachments` wrapper) so Slack renders `data_visualization` and `data_table`!
  if (message.cardSpec !== undefined) {
    const actionElements =
      message.actionButtons !== undefined && message.actionButtons.length > 0
        ? buildActionElements(message.actionButtons)
        : [];
    const reservedActionBlocks =
      actionElements.length > 0 ? Math.ceil(actionElements.length / 25) : 0;
    const maxCardBlocks = Math.max(1, SLACK_MAX_BLOCKS - reservedActionBlocks);
    const rendered = renderJsonRenderSpecToSlack(message.cardSpec, {
      maxBlocks: maxCardBlocks,
    });
    const combinedBlocks: Record<string, unknown>[] = [...rendered.blocks];
    for (let i = 0; i < actionElements.length; i += 25) {
      combinedBlocks.push({
        type: 'actions',
        elements: actionElements.slice(i, i + 25),
      });
    }
    if (combinedBlocks.length > SLACK_MAX_BLOCKS) {
      throw new Error(
        `Combined Slack card blocks (${String(combinedBlocks.length)}) exceed Slack limit (${String(SLACK_MAX_BLOCKS)})`,
      );
    }
    const fallbackText = clampSectionMrkdwn(
      rendered.fallbackText.trim().length > 0
        ? rendered.fallbackText
        : sanitizeCardText(message.body),
    );
    return {
      text: fallbackText,
      blocks: combinedBlocks,
      metadata: {
        event_type: 'sheepdog_outbox',
        event_payload: {
          outbox_id: message.outboxId,
          channel_id: message.externalChannelId,
        },
      },
    };
  }

  const blocks: Record<string, unknown>[] = [];
  const safeTitle = message.title !== undefined ? sanitizeCardText(message.title) : undefined;
  const safeSummary = message.summary !== undefined ? sanitizeCardText(message.summary) : undefined;
  const safeBody = sanitizeCardText(message.body);
  const safeNotice = message.notice !== undefined ? sanitizeCardText(message.notice) : undefined;

  if (safeTitle !== undefined && safeTitle.length > 0) {
    blocks.push({
      type: 'header',
      text: {
        type: 'plain_text',
        text: safeTitle.slice(0, SLACK_HEADER_MAX_CHARS),
        emoji: false,
      },
    });
  }

  // Structured metadata bar for approval cards (clean concise Chinese context row + divider)
  if (message.kind === 'approval_card') {
    const metaParts: string[] = [];
    if (message.partyId !== undefined && message.partyId.trim().length > 0) {
      metaParts.push(`来自 *${escapeSlackMrkdwn(sanitizeCardText(message.partyId))}*`);
    }
    if (message.targetChannelId !== undefined && message.targetChannelId.trim().length > 0) {
      metaParts.push(`发往 ${formatSlackChannelRef(message.targetChannelId, options?.targetChannelLabel)}`);
    }
    if (message.audienceLabel !== undefined && message.audienceLabel.trim().length > 0) {
      metaParts.push(escapeSlackMrkdwn(sanitizeCardText(message.audienceLabel)));
    }
    if (metaParts.length > 0) {
      blocks.push({
        type: 'context',
        elements: [
          {
            type: 'mrkdwn',
            text: metaParts.join('  ·  '),
          },
        ],
      });
      blocks.push({ type: 'divider' });
    }
  }

  const lines: string[] = [];
  if (safeSummary !== undefined && safeSummary.length > 0) {
    lines.push(formatBoldLinesSlack(safeSummary));
  }
  // Only fence literal shell/tool commands in monospace code blocks; render natural prose cleanly
  // with Markdown->Slack mrkdwn conversion so bold, headings, and inline code render crisply.
  if (message.askKind === 'tool_call') {
    lines.push(formatCodeFencedBody(message.body));
  } else if (safeBody.length > 0) {
    lines.push(markdownToSlackMrkdwn(safeBody));
  }

  // Split very long multi-paragraph index cards across sections cleanly before clamping at 50 blocks
  const combinedText = lines.join('\n\n');
  if (combinedText.length > 0) {
    if (combinedText.length <= SLACK_SECTION_MAX_CHARS) {
      blocks.push({
        type: 'section',
        text: {
          type: 'mrkdwn',
          text: combinedText,
        },
      });
    } else {
      const paragraphs = combinedText.split('\n\n');
      let chunk = '';
      for (const para of paragraphs) {
        const candidate = chunk.length === 0 ? para : `${chunk}\n\n${para}`;
        if (candidate.length <= SLACK_SECTION_MAX_CHARS) {
          chunk = candidate;
        } else {
          if (chunk.length > 0) {
            blocks.push({
              type: 'section',
              text: { type: 'mrkdwn', text: clampSectionMrkdwn(chunk) },
            });
          }
          chunk = para;
        }
      }
      if (chunk.length > 0) {
        blocks.push({
          type: 'section',
          text: { type: 'mrkdwn', text: clampSectionMrkdwn(chunk) },
        });
      }
    }
  }

  if (safeNotice !== undefined && safeNotice.length > 0) {
    blocks.push({
      type: 'context',
      elements: [
        {
          type: 'mrkdwn',
          text: `_${escapeSlackMrkdwn(safeNotice)}_`,
        },
      ],
    });
  }

  if (
    message.clearActions !== true &&
    message.actionButtons !== undefined &&
    message.actionButtons.length > 0
  ) {
    // Slack allows max 25 elements per actions block
    const elements = buildActionElements(message.actionButtons);
    for (let i = 0; i < elements.length; i += 25) {
      blocks.push({
        type: 'actions',
        elements: elements.slice(i, i + 25),
      });
    }
  }

  const clampedBlocks = clampSlackBlocksToLimit(blocks, SLACK_MAX_BLOCKS);
  const fallbackText = clampSectionMrkdwn(
    [safeTitle, safeSummary, safeBody, safeNotice]
      .filter((part): part is string => part !== undefined && part.length > 0)
      .join('\n'),
  );

  const color = resolveCardColor(message);
  // Slack aggressively auto-collapses legacy `attachments` taller than ~5 lines into double "Show more"
  // links, hiding action buttons and hurting readability. Keep colored `attachments` ONLY for compact
  // cards (<= 280 chars and <= 4 lines); render fuller cards as clean top-level `blocks`!
  const bodyLineCount = combinedText.length === 0 ? 0 : combinedText.split('\n').length;
  const useColoredAttachment =
    color !== undefined && combinedText.length <= 280 && bodyLineCount <= 4;
  const attachments: readonly SlackAttachmentPayload[] | undefined = useColoredAttachment
    ? [
        {
          color,
          fallback: fallbackText,
          blocks: clampedBlocks,
        },
      ]
    : undefined;

  return {
    text: fallbackText,
    blocks: clampedBlocks,
    ...(color !== undefined ? { color } : {}),
    ...(attachments !== undefined ? { attachments } : {}),
    metadata: {
      event_type: 'sheepdog_outbox',
      event_payload: {
        outbox_id: message.outboxId,
        channel_id: message.externalChannelId,
      },
    },
  };
}

/**
 * Builds in-place `chat.update` Block Kit payload (Spec 007 §2 Wave 2b / U-079 / U-087):
 * - Preserves 1-line original summary + target channel + decision status + Beijing time.
 * - Strips interactive buttons when `resolved !== false`; preserves sorted buttons for live upserts.
 * - Renders blue (`#3b82f6`) attachment bar by default (or `cardTone`) and caps at 50 blocks.
 */
export function buildSlackCardUpdateBlocks(update: ChannelCardUpdate): {
  readonly text: string;
  readonly blocks: readonly Record<string, unknown>[];
  readonly attachments: readonly SlackAttachmentPayload[];
} {
  const safeStatus = sanitizeCardText(update.statusLabel);
  const safeBody = sanitizeCardText(update.body);
  const safeTitle = update.title !== undefined ? sanitizeCardText(update.title) : undefined;
  const safeSummary =
    update.summary !== undefined
      ? sanitizeCardText(update.summary).split(/\r?\n/)[0]?.trim()
      : undefined;
  const safeTarget =
    update.targetChannelId !== undefined ? sanitizeCardText(update.targetChannelId) : undefined;
  const timeText =
    update.resolvedAt !== undefined ? formatBeijingTime(update.resolvedAt) : undefined;

  const blocks: Record<string, unknown>[] = [];
  if (safeTitle !== undefined && safeTitle.length > 0) {
    blocks.push({
      type: 'header',
      text: {
        type: 'plain_text',
        text: safeTitle.slice(0, SLACK_HEADER_MAX_CHARS),
        emoji: false,
      },
    });
  }

  const sectionLines: string[] = [];
  if (safeSummary !== undefined && safeSummary.length > 0) {
    sectionLines.push(`*${escapeSlackMrkdwn(safeSummary)}*`);
  }
  if (safeBody.length > 0) {
    sectionLines.push(escapeSlackMrkdwn(safeBody));
  }
  if (sectionLines.length > 0) {
    blocks.push({
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: clampSectionMrkdwn(sectionLines.join('\n')),
      },
    });
  }

  const metaParts: string[] = [`*${escapeSlackMrkdwn(safeStatus)}*`];
  if (safeTarget !== undefined && safeTarget.length > 0) {
    metaParts.push(`To ${formatSlackChannelRef(safeTarget)}`);
  }
  if (timeText !== undefined) {
    metaParts.push(timeText);
  }
  blocks.push({
    type: 'context',
    elements: [
      {
        type: 'mrkdwn',
        text: metaParts.join('  ·  '),
      },
    ],
  });

  if (
    update.resolved === false &&
    update.actionButtons !== undefined &&
    update.actionButtons.length > 0
  ) {
    const elements = buildActionElements(update.actionButtons);
    for (let i = 0; i < elements.length; i += 25) {
      blocks.push({
        type: 'actions',
        elements: elements.slice(i, i + 25),
      });
    }
  }

  const clampedBlocks = clampSlackBlocksToLimit(blocks, SLACK_MAX_BLOCKS);
  const color =
    update.cardTone === 'amber'
      ? SLACK_CARD_COLOR_ASK
      : update.cardTone === 'neutral'
        ? SLACK_CARD_COLOR_NEUTRAL
        : SLACK_CARD_COLOR_REPORT;

  const fallbackText = [
    safeSummary,
    `[${safeStatus}]`,
    safeTarget !== undefined ? `(${safeTarget})` : undefined,
    safeBody,
    timeText,
  ]
    .filter((p): p is string => p !== undefined && p.length > 0)
    .join(' ')
    .slice(0, SLACK_SECTION_MAX_CHARS);

  return {
    text: fallbackText,
    blocks: clampedBlocks,
    attachments: [
      {
        color,
        fallback: fallbackText,
        blocks: clampedBlocks,
      },
    ],
  };
}
