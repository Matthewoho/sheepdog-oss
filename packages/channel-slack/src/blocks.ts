import {
  sanitizeCardText,
  type ChannelCardUpdate,
  type OutboundMessage,
} from '@sheepdog/channel';

export const SLACK_SECTION_MAX_CHARS = 3000;
export const SLACK_HEADER_MAX_CHARS = 150;

export interface SlackBlockPayload {
  readonly text: string;
  readonly blocks: readonly Record<string, unknown>[];
  readonly metadata: {
    readonly event_type: 'sheepdog_outbox';
    readonly event_payload: {
      readonly outbox_id: string;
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

function formatCodeFencedBody(raw: string): string {
  const safe = sanitizeCardText(raw).replace(/```/g, "'''");
  return `\`\`\`\n${safe}\n\`\`\``;
}

/**
 * Builds Slack Block Kit payload for an outbound Sheepdog message or approval card.
 * - Enforces `section.text <= 3000` characters.
 * - Uses deterministic `action_id: "sd_act_<idx>"` with `value: btn.tokenId` (128-bit opaque token).
 * - Attaches `metadata.event_payload.outbox_id` for audit correlation.
 */
export function buildSlackBlocks(message: OutboundMessage): SlackBlockPayload {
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

  const lines: string[] = [];
  if (safeSummary !== undefined && safeSummary.length > 0) {
    lines.push(`*${escapeSlackMrkdwn(safeSummary)}*`);
  }
  if (message.kind === 'approval_card' || message.kind === 'ask') {
    lines.push(formatCodeFencedBody(message.body));
  } else {
    lines.push(escapeSlackMrkdwn(safeBody));
  }
  if (safeNotice !== undefined && safeNotice.length > 0) {
    lines.push(`_${escapeSlackMrkdwn(safeNotice)}_`);
  }

  blocks.push({
    type: 'section',
    text: {
      type: 'mrkdwn',
      text: clampSectionMrkdwn(lines.join('\n\n')),
    },
  });

  if (message.actionButtons !== undefined && message.actionButtons.length > 0) {
    const elements = message.actionButtons.map((btn, idx) => {
      const style =
        btn.actionKind === 'approve'
          ? 'primary'
          : btn.actionKind === 'deny' || btn.actionKind === 'stop'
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
    blocks.push({
      type: 'actions',
      elements,
    });
  }

  const fallbackText = clampSectionMrkdwn(
    [safeTitle, safeSummary, safeBody, safeNotice]
      .filter((part): part is string => part !== undefined && part.length > 0)
      .join('\n'),
  );

  return {
    text: fallbackText,
    blocks,
    metadata: {
      event_type: 'sheepdog_outbox',
      event_payload: {
        outbox_id: message.outboxId,
      },
    },
  };
}

/**
 * Builds resolved in-place `chat.update` Block Kit payload (removes all interactive buttons).
 */
export function buildSlackCardUpdateBlocks(update: ChannelCardUpdate): {
  readonly text: string;
  readonly blocks: readonly Record<string, unknown>[];
} {
  const safeStatus = sanitizeCardText(update.statusLabel);
  const safeBody = sanitizeCardText(update.body);
  const safeTitle = update.title !== undefined ? sanitizeCardText(update.title) : undefined;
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
  const sectionText = clampSectionMrkdwn(
    `*[${escapeSlackMrkdwn(safeStatus)}]*\n${escapeSlackMrkdwn(safeBody)}`,
  );
  blocks.push({
    type: 'section',
    text: {
      type: 'mrkdwn',
      text: sectionText,
    },
  });
  return {
    text: `[${safeStatus}] ${safeBody}`.slice(0, SLACK_SECTION_MAX_CHARS),
    blocks,
  };
}
