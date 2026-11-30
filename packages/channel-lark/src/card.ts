import {
  getSheepdogMessages,
  sanitizeCardText,
  type ChannelActionButton,
  type ChannelCardUpdate,
  type OutboundMessage,
  type SheepdogLocale,
} from '@sheepdog/channel';

/** Lark Card v2 strict `element_id` pattern: starts with lowercase letter, max 20 chars, no colons! */
export const LARK_ELEMENT_ID_RE = /^[a-z][a-z0-9_]{0,19}$/;

export const LARK_DEFAULT_REPLY_SUFFIX = '[🐕Sheepdog Reply]';
export const LARK_MORE_PANEL_TITLE = '展开更多详情';

export interface BuildLarkCardOptions {
  readonly locale?: SheepdogLocale;
  readonly targetChannelLabel?: string;
}

const MORE_DELIMITER_RE = /(?:^[ \t]*|[ \t]+)---(?:more|agent-read)---(?:[ \t]*$|[ \t]+)/gm;

export function formatLarkElementId(index: number): string {
  const id = `btn_${String(index)}`;
  if (!LARK_ELEMENT_ID_RE.test(id)) {
    throw new Error(`Invalid Lark Card v2 element_id '${id}'`);
  }
  return id;
}

export function formatBeijingTime(epochMs: number): string {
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

function formatCodeFencedBody(raw: string): string {
  const safe = sanitizeCardText(raw).replace(/```/g, "'''");
  return `\`\`\`\n${safe}\n\`\`\``;
}

interface TextSpan {
  readonly start: number;
  readonly end: number;
}

/**
 * Finds all fenced code block (` ``` ` / `~~~`) and inline backtick code spans
 * so `---more---` delimiters appearing inside code examples are strictly ignored.
 */
function findCodeSpans(text: string): readonly TextSpan[] {
  const spans: TextSpan[] = [];
  const len = text.length;
  let pos = 0;
  let inFence: { readonly char: '`' | '~'; readonly count: number; readonly start: number } | null = null;

  // Pass 1: fenced code blocks by line
  while (pos < len) {
    const nl = text.indexOf('\n', pos);
    const lineEnd = nl === -1 ? len : nl + 1;
    const line = text.slice(pos, nl === -1 ? len : nl);
    const fenceMatch = /^[ \t]*(`{3,}|~{3,})/.exec(line);
    if (fenceMatch !== null && fenceMatch[1] !== undefined) {
      const marker = fenceMatch[1];
      const ch = marker[0] === '~' ? '~' : '`';
      if (inFence === null) {
        inFence = { char: ch, count: marker.length, start: pos };
      } else if (
        inFence.char === ch &&
        marker.length >= inFence.count &&
        /^[ \t]*(`{3,}|~{3,})[ \t]*\r?$/.test(line)
      ) {
        spans.push({ start: inFence.start, end: lineEnd });
        inFence = null;
      }
    }
    pos = lineEnd;
  }
  if (inFence !== null) {
    spans.push({ start: inFence.start, end: len });
  }

  const isInsideFence = (idx: number): boolean =>
    spans.some((s) => idx >= s.start && idx < s.end);

  // Pass 2: inline backtick spans outside fenced code blocks
  let i = 0;
  while (i < len) {
    if (isInsideFence(i) || text[i] !== '`') {
      i += 1;
      continue;
    }
    let tickCount = 0;
    const openStart = i;
    while (i < len && text[i] === '`') {
      tickCount += 1;
      i += 1;
    }
    const closingTicks = '`'.repeat(tickCount);
    let closeIdx = text.indexOf(closingTicks, i);
    while (closeIdx !== -1) {
      // Ensure exact tickCount match (not part of a longer backtick run)
      const beforeOk = closeIdx === 0 || text[closeIdx - 1] !== '`';
      const afterPos = closeIdx + tickCount;
      const afterOk = afterPos >= len || text[afterPos] !== '`';
      if (beforeOk && afterOk) {
        spans.push({ start: openStart, end: afterPos });
        i = afterPos;
        break;
      }
      closeIdx = text.indexOf(closingTicks, closeIdx + 1);
    }
  }

  return spans;
}

/**
 * Splits card body text on the first `---more---` delimiter that is NOT inside
 * a fenced code block or inline backtick span.
 */
export function splitLarkMoreBody(raw: string): {
  readonly lead: string;
  readonly detail: string | null;
} {
  if (raw.length === 0) {
    return { lead: '', detail: null };
  }
  const codeSpans = findCodeSpans(raw);
  const overlapsCode = (start: number, end: number): boolean =>
    codeSpans.some((s) => start < s.end && end > s.start);

  const re = new RegExp(MORE_DELIMITER_RE.source, 'gm');
  let match: RegExpExecArray | null = re.exec(raw);
  while (match !== null) {
    const start = match.index;
    const end = start + match[0].length;
    if (!overlapsCode(start, end)) {
      const lead = raw.slice(0, start).trim();
      const detail = raw.slice(end).trim();
      if (lead.length > 0 && detail.length > 0) {
        return { lead, detail };
      }
      break;
    }
    match = re.exec(raw);
  }
  return { lead: raw.trim(), detail: null };
}

/**
 * Builds a native Feishu Card v2 `collapsible_panel` (`expanded: false`) for `---more---` details.
 */
export function buildLarkMorePanel(
  detail: string,
  locale?: SheepdogLocale,
): Record<string, unknown> {
  const panelTitle = getSheepdogMessages(locale).moreDetailsPanelTitle;
  return {
    tag: 'collapsible_panel',
    element_id: 'more_panel',
    expanded: false,
    padding: '0px',
    header: {
      title: {
        tag: 'markdown',
        content: `<font color='grey'>${panelTitle}</font>`,
      },
      padding: '0px',
      icon: {
        tag: 'standard_icon',
        token: 'down-small-ccm_outlined',
        color: 'grey',
        size: '14px 14px',
      },
      icon_position: 'follow_text',
      icon_expanded_angle: -180,
    },
    elements: [
      {
        tag: 'markdown',
        element_id: 'more_md',
        content: sanitizeCardText(detail),
      },
    ],
  };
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
 * Deterministic button ordering matching Slack (Spec 008 Wave 2 / I-008-7):
 * `approve` leftmost -> `option`/`loop_promote`/`done` -> `loop_pause` -> `deny` -> `stop` rightmost.
 */
export function sortLarkActionButtons(
  buttons: readonly ChannelActionButton[],
): readonly ChannelActionButton[] {
  return buttons
    .map((btn, idx) => ({ btn, idx, weight: buttonSortWeight(btn.actionKind) }))
    .sort((a, b) => (a.weight !== b.weight ? a.weight - b.weight : a.idx - b.idx))
    .map((entry) => entry.btn);
}

function buildSortedButtonElements(
  buttons: readonly ChannelActionButton[],
): readonly Record<string, unknown>[] {
  const sorted = sortLarkActionButtons(buttons);
  const out: Record<string, unknown>[] = [];
  for (let idx = 0; idx < sorted.length; idx += 1) {
    const btn = sorted[idx];
    if (btn === undefined) continue;
    const btnType =
      btn.actionKind === 'approve'
        ? 'primary'
        : btn.actionKind === 'deny' || btn.actionKind === 'stop'
          ? 'danger'
          : 'default';
    out.push({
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
          },
        },
      ],
    });
  }
  return out;
}

function resolveLarkHeaderTemplate(message: OutboundMessage): 'orange' | 'blue' | 'grey' {
  if (message.cardTone === 'amber') return 'orange';
  if (message.cardTone === 'blue') return 'blue';
  if (message.cardTone === 'neutral') return 'grey';
  if (message.kind === 'ask' || message.kind === 'approval_card' || message.startCard === true) {
    return 'orange';
  }
  return 'blue';
}

/**
 * Builds a compact Feishu Card v2 (`schema: "2.0"`, `wide_screen_mode: false`) for agent `reply` messages:
 * - No loud colored header
 * - Splits body on `---more---` (ignoring code spans) into lead markdown + native `collapsible_panel`
 * - Appends subtle grey footer `<font color='grey'>[🐕Sheepdog Reply]</font>` without duplicating if present
 */
export function buildLarkCompactReplyCard(
  message: OutboundMessage,
  replySuffix: string = LARK_DEFAULT_REPLY_SUFFIX,
  options?: BuildLarkCardOptions,
): Record<string, unknown> {
  const { lead, detail } = splitLarkMoreBody(message.body);
  const elements: Record<string, unknown>[] = [
    {
      tag: 'markdown',
      element_id: 'body_md',
      content: sanitizeCardText(lead),
    },
  ];
  if (detail !== null) {
    elements.push(buildLarkMorePanel(detail, options?.locale));
  }
  const cleanSuffix = replySuffix.trim();
  if (cleanSuffix.length > 0 && !message.body.includes(cleanSuffix)) {
    elements.push({
      tag: 'markdown',
      element_id: 'reply_footer',
      content: `<font color='grey'>${sanitizeCardText(cleanSuffix)}</font>`,
      text_align: 'right',
      text_size: 'notation',
    });
  }
  return {
    schema: '2.0',
    config: {
      wide_screen_mode: false,
      width_mode: 'compact',
    },
    body: {
      elements,
    },
  };
}

/**
 * Builds Feishu/Lark Interactive Card v2 (`schema: "2.0"`) JSON object for `ask`/`approval_card`/`report`/`notice`.
 * - Header template: `orange` (`ask`/`approval_card`/`amber`), `blue` (`report`/`notice`/`blue`), `grey` (`neutral`).
 * - Renders clean localized metadata bar (`partyId`, `targetChannelId`, `audienceLabel`) at top of `approval_card`.
 * - Supports `---more---` native `collapsible_panel` splitting (ignoring fenced/inline code).
 * - Deterministic button ordering (`approve` leftmost -> options -> `loop_pause` -> `deny` -> `stop` rightmost).
 * - `element_id` strictly matches `^[a-z][a-z0-9_]{0,19}$` (`btn_0`, `btn_1`, ...).
 */
export function buildLarkCardV2(
  message: OutboundMessage,
  options?: BuildLarkCardOptions,
): Record<string, unknown> {
  const msgs = getSheepdogMessages(options?.locale);
  const safeTitle = sanitizeCardText(message.title ?? message.summary ?? 'Sheepdog');
  const safeSummary = message.summary !== undefined ? sanitizeCardText(message.summary) : undefined;
  const safeNotice = message.notice !== undefined ? sanitizeCardText(message.notice) : undefined;

  const elements: Record<string, unknown>[] = [];
  if (message.kind === 'approval_card') {
    const metaParts: string[] = [];
    if (message.partyId !== undefined && message.partyId.trim().length > 0) {
      metaParts.push(`${msgs.metaFrom} **${sanitizeCardText(message.partyId.trim())}**`);
    }
    if (message.targetChannelId !== undefined && message.targetChannelId.trim().length > 0) {
      const targetDisplay =
        options?.targetChannelLabel !== undefined && options.targetChannelLabel.trim().length > 0
          ? sanitizeCardText(options.targetChannelLabel.trim())
          : `\`${sanitizeCardText(message.targetChannelId.trim())}\``;
      metaParts.push(`${msgs.metaTo} ${targetDisplay}`);
    }
    if (message.audienceLabel !== undefined && message.audienceLabel.trim().length > 0) {
      metaParts.push(sanitizeCardText(message.audienceLabel.trim()));
    }
    if (metaParts.length > 0) {
      elements.push({
        tag: 'markdown',
        element_id: 'meta_md',
        content: `<font color='grey'>${metaParts.join('  ·  ')}</font>`,
        text_size: 'notation',
      });
      elements.push({
        tag: 'hr',
        element_id: 'meta_hr',
      });
    }
  }

  const { lead, detail } = splitLarkMoreBody(message.body);
  const mdLines: string[] = [];
  if (safeSummary !== undefined && safeSummary.length > 0 && safeSummary !== safeTitle) {
    mdLines.push(`**${safeSummary}**`);
  }
  if (message.askKind === 'tool_call') {
    mdLines.push(formatCodeFencedBody(lead));
  } else if (detail === null && message.kind === 'approval_card') {
    mdLines.push(formatCodeFencedBody(lead));
  } else {
    mdLines.push(sanitizeCardText(lead));
  }
  if (safeNotice !== undefined && safeNotice.length > 0) {
    mdLines.push(`*${safeNotice}*`);
  }

  elements.push({
    tag: 'markdown',
    element_id: 'body_md',
    content: mdLines.join('\n\n'),
  });

  if (detail !== null) {
    elements.push(buildLarkMorePanel(detail, options?.locale));
  }

  if (
    message.clearActions !== true &&
    message.actionButtons !== undefined &&
    message.actionButtons.length > 0
  ) {
    for (const btnEl of buildSortedButtonElements(message.actionButtons)) {
      elements.push(btnEl);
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
      template: resolveLarkHeaderTemplate(message),
    },
    body: {
      elements,
    },
  };
}

/**
 * Builds resolved Card v2 JSON for in-place PATCH updates (Spec 008 Wave 2 / I-008-7):
 * - Preserves 1-line original summary + target channel + Beijing time (`CST`) + grey header.
 * - Strips all interactive buttons when resolved (`update.resolved !== false`).
 */
export function buildLarkCardV2Resolved(
  update: ChannelCardUpdate,
  options?: BuildLarkCardOptions,
): Record<string, unknown> {
  const msgs = getSheepdogMessages(options?.locale);
  const safeStatus = sanitizeCardText(update.statusLabel);
  const safeTitle = sanitizeCardText(update.title ?? safeStatus);
  const safeSummary =
    update.summary !== undefined
      ? sanitizeCardText(update.summary).split(/\r?\n/)[0]?.trim()
      : undefined;
  const safeTarget =
    update.targetChannelId !== undefined ? sanitizeCardText(update.targetChannelId).trim() : undefined;
  const safeBody = sanitizeCardText(update.body);
  const timeText = formatBeijingTime(update.resolvedAt ?? Date.now());
  const isResolved = update.resolved !== false;

  const lines: string[] = [];
  if (safeSummary !== undefined && safeSummary.length > 0) {
    lines.push(`**${safeSummary}**`);
  }
  const metaParts: string[] = [`**${safeStatus}**`];
  if (safeTarget !== undefined && safeTarget.length > 0) {
    metaParts.push(`${msgs.metaTo}: \`${safeTarget}\``);
  }
  metaParts.push(timeText);
  lines.push(metaParts.join(' · '));
  if (safeBody.length > 0) {
    lines.push(safeBody);
  }

  const elements: Record<string, unknown>[] = [
    {
      tag: 'markdown',
      element_id: 'resolved_md',
      content: lines.join('\n\n'),
    },
  ];

  if (
    !isResolved &&
    update.actionButtons !== undefined &&
    update.actionButtons.length > 0
  ) {
    for (const btnEl of buildSortedButtonElements(update.actionButtons)) {
      elements.push(btnEl);
    }
  }

  const headerTemplate: 'orange' | 'blue' | 'grey' = isResolved
    ? 'grey'
    : update.cardTone === 'amber'
      ? 'orange'
      : update.cardTone === 'blue'
        ? 'blue'
        : 'grey';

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
      template: headerTemplate,
    },
    body: {
      elements,
    },
  };
}
