import {
  sanitizeCardText,
  type ChannelCardUpdate,
  type OutboundMessage,
} from '@sheepdog/channel';

/** Lark Card v2 strict `element_id` pattern: starts with lowercase letter, max 20 chars, no colons! */
export const LARK_ELEMENT_ID_RE = /^[a-z][a-z0-9_]{0,19}$/;

export function formatLarkElementId(index: number): string {
  const id = `btn_${String(index)}`;
  if (!LARK_ELEMENT_ID_RE.test(id)) {
    throw new Error(`Invalid Lark Card v2 element_id '${id}'`);
  }
  return id;
}

function formatCodeFencedBody(raw: string): string {
  const safe = sanitizeCardText(raw).replace(/```/g, "'''");
  return `\`\`\`\n${safe}\n\`\`\``;
}

/**
 * Builds Feishu/Lark Interactive Card v2 (`schema: "2.0"`) JSON object.
 * - Buttons strictly use `behaviors: [{ type: 'callback', value: { action_token: tokenId } }]`
 * - `element_id` strictly matches `^[a-z][a-z0-9_]{0,19}$` (`btn_0`, `btn_1`, ...).
 */
export function buildLarkCardV2(message: OutboundMessage): Record<string, unknown> {
  const safeTitle = sanitizeCardText(message.title ?? message.summary ?? 'Sheepdog');
  const safeSummary = message.summary !== undefined ? sanitizeCardText(message.summary) : undefined;
  const safeNotice = message.notice !== undefined ? sanitizeCardText(message.notice) : undefined;

  const mdLines: string[] = [];
  if (safeSummary !== undefined && safeSummary.length > 0 && safeSummary !== safeTitle) {
    mdLines.push(`**${safeSummary}**`);
  }
  if (message.kind === 'approval_card' || message.kind === 'ask') {
    mdLines.push(formatCodeFencedBody(message.body));
  } else {
    mdLines.push(sanitizeCardText(message.body));
  }
  if (safeNotice !== undefined && safeNotice.length > 0) {
    mdLines.push(`*${safeNotice}*`);
  }

  const elements: Record<string, unknown>[] = [
    {
      tag: 'markdown',
      element_id: 'body_md',
      content: mdLines.join('\n\n'),
    },
  ];

  if (message.actionButtons !== undefined && message.actionButtons.length > 0) {
    for (let idx = 0; idx < message.actionButtons.length; idx += 1) {
      const btn = message.actionButtons[idx];
      if (btn === undefined) continue;
      const btnType =
        btn.actionKind === 'approve'
          ? 'primary'
          : btn.actionKind === 'deny' || btn.actionKind === 'stop'
            ? 'danger'
            : 'default';
      elements.push({
        tag: 'button',
        element_id: formatLarkElementId(idx),
        type: btnType,
        text: {
          tag: 'plain_text',
          content: sanitizeCardText(btn.label),
        },
        behaviors: [
          {
            type: 'callback',
            value: {
              action_token: btn.tokenId,
              outbox_id: message.outboxId,
            },
          },
        ],
      });
    }
  }

  return {
    schema: '2.0',
    config: {
      wide_screen_mode: true,
    },
    header: {
      title: {
        tag: 'plain_text',
        content: safeTitle.slice(0, 120),
      },
      template: message.kind === 'approval_card' ? 'orange' : 'blue',
    },
    body: {
      elements,
    },
  };
}

/**
 * Builds resolved Card v2 JSON for in-place PATCH updates (strips all interactive buttons).
 */
export function buildLarkCardV2Resolved(update: ChannelCardUpdate): Record<string, unknown> {
  const safeStatus = sanitizeCardText(update.statusLabel);
  const safeTitle = sanitizeCardText(update.title ?? safeStatus);
  const safeBody = sanitizeCardText(update.body);
  return {
    schema: '2.0',
    config: {
      wide_screen_mode: true,
    },
    header: {
      title: {
        tag: 'plain_text',
        content: `${safeTitle} · ${safeStatus}`.slice(0, 120),
      },
      template: 'grey',
    },
    body: {
      elements: [
        {
          tag: 'markdown',
          element_id: 'resolved_md',
          content: `**${safeStatus}**\n\n${safeBody}`,
        },
      ],
    },
  };
}
