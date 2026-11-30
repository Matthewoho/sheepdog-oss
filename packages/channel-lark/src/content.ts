/**
 * Pure structured content parser for Feishu/Lark inbound messages (Spec 008 Wave 1 / I-008-6).
 * Handles both raw Feishu OpenAPI JSON payloads (`im.message.receive_v1`) and
 * `lark-cli` pre-rendered message strings (`im +messages-search` / `+messages-mget`).
 */

export interface LarkRawMention {
  readonly key?: string;
  readonly id?: string;
  readonly name?: string;
}

export interface ParsedLarkContent {
  readonly text: string;
  readonly mentions: readonly string[];
  readonly mentionsAll: boolean;
  readonly imageKeys: readonly string[];
}

const SAFE_IMG_KEY_RE = /^img_[A-Za-z0-9_-]{4,80}$/;

/**
 * Matches Lark image keys embedded in Markdown (`![alt](img_...)`),
 * bracket tags (`[Image: img_...]`), or card syntax (`(img_key:img_...)`).
 * Uses strict boundary delimiters so path-injection strings like `img_../etc/passwd` never match.
 */
const LARK_IMAGE_REF_RE =
  /!\[[^\]\n]*\]\((img_[A-Za-z0-9_-]{4,80})\)|\[Image:\s*(img_[A-Za-z0-9_-]{4,80})\]|\(img_key:(img_[A-Za-z0-9_-]{4,80})\)/g;

const AT_TAG_RE = /<at\s+(?:id|user_id)=["']?([A-Za-z0-9_-]+)["']?\s*>[^<]*<\/at>/gi;
const RENDERED_MENTION_RE = /@[^@\s()]+?\((ou_[A-Za-z0-9_-]{4,80})\)/g;
const CARD_TITLE_SUB_RE = /^<card\s+title="(.*?)"\s+subtitle="([^\n]*)">$/;
const CARD_TITLE_RE = /^<card\s+title="(.*)">$/;

function getObj(v: unknown): object | null {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? v : null;
}

function getStr(o: object | null, k: string): string | undefined {
  if (o === null || !Object.hasOwn(o, k)) return undefined;
  const v: unknown = Reflect.get(o, k);
  return typeof v === 'string' ? v : undefined;
}

function getArr(o: object | null, k: string): readonly unknown[] | undefined {
  if (o === null || !Object.hasOwn(o, k)) return undefined;
  const v: unknown = Reflect.get(o, k);
  return Array.isArray(v) ? v : undefined;
}

function tryParseJsonObject(raw: string): object | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('{')) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return getObj(parsed);
  } catch {
    return null;
  }
}

function isSafeImgKey(raw: string | undefined): raw is string {
  return raw !== undefined && SAFE_IMG_KEY_RE.test(raw);
}

/**
 * Extracts deduplicated safe Feishu image keys (`img_...`) in appearance order from
 * `![...](img_...)`, `[Image: img_...]`, and `(img_key:img_...)`.
 */
export function extractLarkImageKeys(text: string): readonly string[] {
  if (text.length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  const re = new RegExp(LARK_IMAGE_REF_RE.source, 'g');
  let match: RegExpExecArray | null = re.exec(text);
  while (match !== null) {
    const key = match[1] ?? match[2] ?? match[3];
    if (isSafeImgKey(key) && !seen.has(key)) {
      seen.add(key);
      out.push(key);
    }
    match = re.exec(text);
  }
  return out;
}

interface ParseAccumulator {
  readonly mentions: string[];
  readonly mentionSet: Set<string>;
  mentionsAll: boolean;
  readonly imageKeys: string[];
  readonly imageKeySet: Set<string>;
}

function createAccumulator(): ParseAccumulator {
  return {
    mentions: [],
    mentionSet: new Set<string>(),
    mentionsAll: false,
    imageKeys: [],
    imageKeySet: new Set<string>(),
  };
}

function addMention(acc: ParseAccumulator, id: string | undefined): void {
  if (id === undefined) return;
  const trimmed = id.trim();
  if (trimmed.length === 0) return;
  if (trimmed === 'all' || trimmed === '@_all') {
    acc.mentionsAll = true;
    if (!acc.mentionSet.has('all')) {
      acc.mentionSet.add('all');
      acc.mentions.push('all');
    }
    return;
  }
  if (!acc.mentionSet.has(trimmed)) {
    acc.mentionSet.add(trimmed);
    acc.mentions.push(trimmed);
  }
}

function addImageKey(acc: ParseAccumulator, key: string | undefined): void {
  if (!isSafeImgKey(key)) return;
  if (!acc.imageKeySet.has(key)) {
    acc.imageKeySet.add(key);
    acc.imageKeys.push(key);
  }
}

function scanTextForMentionsAndImages(text: string, acc: ParseAccumulator): void {
  if (text.length === 0) return;
  if (text.includes('@_all')) {
    addMention(acc, 'all');
  }
  const atRe = new RegExp(AT_TAG_RE.source, 'gi');
  let atMatch: RegExpExecArray | null = atRe.exec(text);
  while (atMatch !== null) {
    const target = atMatch[1];
    if (target !== undefined) {
      addMention(acc, target);
    }
    atMatch = atRe.exec(text);
  }
  const renderedRe = new RegExp(RENDERED_MENTION_RE.source, 'g');
  let renderedMatch: RegExpExecArray | null = renderedRe.exec(text);
  while (renderedMatch !== null) {
    const target = renderedMatch[1];
    if (target !== undefined) {
      addMention(acc, target);
    }
    renderedMatch = renderedRe.exec(text);
  }
  for (const key of extractLarkImageKeys(text)) {
    addImageKey(acc, key);
  }
}

function applyRawMentions(
  text: string,
  rawMentions: readonly LarkRawMention[] | undefined,
  acc: ParseAccumulator,
): string {
  let out = text;
  if (rawMentions !== undefined) {
    for (const m of rawMentions) {
      const key = m.key?.trim();
      const id = m.id?.trim();
      const name = m.name?.trim();
      if (key === '@_all' || id === 'all' || id === '@_all') {
        addMention(acc, 'all');
        if (key !== undefined && key.length > 0 && out.includes(key)) {
          out = out.split(key).join('@all');
        }
        continue;
      }
      if (id !== undefined && id.length > 0) {
        addMention(acc, id);
      }
      if (key !== undefined && key.length > 0 && out.includes(key)) {
        const replacement =
          name !== undefined && name.length > 0 && id !== undefined && id.length > 0
            ? `@${name}(${id})`
            : name !== undefined && name.length > 0
              ? `@${name}`
              : id !== undefined && id.length > 0
                ? `@${id}`
                : key;
        out = out.split(key).join(replacement);
      }
    }
  }
  if (out.includes('@_all')) {
    addMention(acc, 'all');
    out = out.split('@_all').join('@all');
  }
  return out;
}

function parsePostBodyObject(postObj: object, acc: ParseAccumulator): string {
  const lines: string[] = [];
  const title = getStr(postObj, 'title')?.trim();
  if (title !== undefined && title.length > 0) {
    lines.push(title);
  }
  const paragraphs = getArr(postObj, 'content');
  if (paragraphs !== undefined) {
    for (const para of paragraphs) {
      if (!Array.isArray(para)) continue;
      const parts: string[] = [];
      for (const node of para) {
        const el = getObj(node);
        if (el === null) continue;
        const tag = getStr(el, 'tag');
        if (tag === 'text') {
          const t = getStr(el, 'text') ?? '';
          if (t.length > 0) parts.push(t);
        } else if (tag === 'a') {
          const t = getStr(el, 'text')?.trim() ?? '';
          const href = getStr(el, 'href')?.trim() ?? '';
          if (href.length > 0) {
            parts.push(`[${t.length > 0 ? t : href}](${href})`);
          } else if (t.length > 0) {
            parts.push(t);
          }
        } else if (tag === 'at') {
          const uid = (getStr(el, 'user_id') ?? getStr(el, 'id') ?? '').trim();
          const uname = (getStr(el, 'user_name') ?? getStr(el, 'name') ?? '').trim();
          if (uid === 'all' || uid === '@_all') {
            addMention(acc, 'all');
            parts.push('@all');
          } else if (uid.length > 0) {
            addMention(acc, uid);
            parts.push(uname.length > 0 ? `@${uname}(${uid})` : `@${uid}`);
          } else if (uname.length > 0) {
            parts.push(`@${uname}`);
          }
        } else if (tag === 'img') {
          const key = getStr(el, 'image_key')?.trim();
          if (key !== undefined && key.length > 0) {
            addImageKey(acc, key);
            parts.push(`[Image: ${key}]`);
          }
        } else if (tag === 'media') {
          const fileKey = getStr(el, 'file_key')?.trim();
          const imgKey = getStr(el, 'image_key')?.trim();
          addImageKey(acc, imgKey);
          const label = fileKey ?? imgKey ?? 'media';
          parts.push(`[Media: ${label}]`);
        } else if (tag === 'code_block') {
          const lang = getStr(el, 'language')?.trim() ?? '';
          const code = getStr(el, 'text') ?? '';
          parts.push(`\`\`\`${lang}\n${code}\n\`\`\``);
        } else if (tag === 'md') {
          const md = getStr(el, 'text') ?? '';
          if (md.length > 0) parts.push(md);
        } else if (tag === 'emotion') {
          const emoji = getStr(el, 'emoji_type')?.trim();
          if (emoji !== undefined && emoji.length > 0) {
            parts.push(`[${emoji}]`);
          }
        } else if (tag === 'hr') {
          parts.push('---');
        }
      }
      const line = parts.join('');
      if (line.trim().length > 0) {
        lines.push(line);
      }
    }
  }
  return lines.join('\n');
}

function parsePostContent(contentRaw: string, acc: ParseAccumulator): string {
  const obj = tryParseJsonObject(contentRaw);
  if (obj === null) {
    return contentRaw;
  }
  // Unwrapped `{ title, content: [...] }`
  if (getArr(obj, 'content') !== undefined) {
    return parsePostBodyObject(obj, acc);
  }
  // Locale-wrapped `{ zh_cn: { title, content }, en_us: ... }`
  for (const locale of ['zh_cn', 'en_us', 'ja_jp']) {
    const sub = getObj(Reflect.get(obj, locale));
    if (sub !== null && (getArr(sub, 'content') !== undefined || getStr(sub, 'title') !== undefined)) {
      return parsePostBodyObject(sub, acc);
    }
  }
  for (const key of Object.keys(obj)) {
    const sub = getObj(Reflect.get(obj, key));
    if (sub !== null && (getArr(sub, 'content') !== undefined || getStr(sub, 'title') !== undefined)) {
      return parsePostBodyObject(sub, acc);
    }
  }
  return contentRaw;
}

function extractTextObjectContent(node: unknown): string {
  if (typeof node === 'string') return node;
  const obj = getObj(node);
  if (obj === null) return '';
  return getStr(obj, 'content') ?? getStr(obj, 'text') ?? '';
}

function walkCardElements(
  elements: readonly unknown[] | undefined,
  lines: string[],
  acc: ParseAccumulator,
  depth: number,
): void {
  if (elements === undefined || depth > 16) return;
  for (const rawEl of elements) {
    // Card 1.0 simplified elements may be nested arrays (e.g. post-like rows inside interactive)
    if (Array.isArray(rawEl)) {
      walkCardElements(rawEl, lines, acc, depth + 1);
      continue;
    }
    const el = getObj(rawEl);
    if (el === null) continue;
    const tag = getStr(el, 'tag');

    if (tag === 'markdown' || tag === 'lark_md' || tag === 'plain_text') {
      const content = getStr(el, 'content')?.trim();
      if (content !== undefined && content.length > 0) {
        lines.push(content);
      }
      continue;
    }

    if (tag === 'div') {
      const textContent = extractTextObjectContent(Reflect.get(el, 'text')).trim();
      if (textContent.length > 0) {
        lines.push(textContent);
      }
      const fields = getArr(el, 'fields');
      if (fields !== undefined) {
        for (const f of fields) {
          const fObj = getObj(f);
          if (fObj === null) continue;
          const ft = extractTextObjectContent(Reflect.get(fObj, 'text')).trim();
          if (ft.length > 0) {
            lines.push(ft);
          }
        }
      }
      const extra = getObj(Reflect.get(el, 'extra'));
      if (extra !== null) {
        walkCardElements([extra], lines, acc, depth + 1);
      }
      continue;
    }

    if (tag === 'note') {
      walkCardElements(getArr(el, 'elements'), lines, acc, depth + 1);
      continue;
    }

    if (tag === 'column_set') {
      const columns = getArr(el, 'columns');
      if (columns !== undefined) {
        for (const col of columns) {
          const colObj = getObj(col);
          if (colObj === null) continue;
          walkCardElements(getArr(colObj, 'elements'), lines, acc, depth + 1);
        }
      }
      continue;
    }

    if (tag === 'collapsible_panel') {
      const headerObj = getObj(Reflect.get(el, 'header'));
      const headerTitle = headerObj !== null
        ? extractTextObjectContent(Reflect.get(headerObj, 'title')).trim()
        : '';
      if (headerTitle.length > 0) {
        lines.push(headerTitle);
      }
      walkCardElements(getArr(el, 'elements'), lines, acc, depth + 1);
      continue;
    }

    if (tag === 'img') {
      const imgKey = (getStr(el, 'img_key') ?? getStr(el, 'image_key'))?.trim();
      if (imgKey !== undefined && imgKey.length > 0) {
        addImageKey(acc, imgKey);
        lines.push(`[Image: ${imgKey}]`);
      }
      continue;
    }

    if (tag === 'form' || tag === 'interactive_container' || tag === 'container') {
      walkCardElements(getArr(el, 'elements'), lines, acc, depth + 1);
      continue;
    }

    if (tag === 'a') {
      const t = getStr(el, 'text')?.trim() ?? '';
      const href = getStr(el, 'href')?.trim() ?? '';
      if (href.length > 0) {
        lines.push(`[${t.length > 0 ? t : href}](${href})`);
      } else if (t.length > 0) {
        lines.push(t);
      }
      continue;
    }

    if (tag === 'text') {
      const t = getStr(el, 'text')?.trim();
      if (t !== undefined && t.length > 0) {
        lines.push(t);
      }
      continue;
    }

    if (tag === 'at') {
      const uid = (getStr(el, 'user_id') ?? getStr(el, 'id') ?? '').trim();
      const uname = (getStr(el, 'user_name') ?? getStr(el, 'name') ?? '').trim();
      if (uid === 'all' || uid === '@_all') {
        addMention(acc, 'all');
        lines.push('@all');
      } else if (uid.length > 0) {
        addMention(acc, uid);
        lines.push(uname.length > 0 ? `@${uname}(${uid})` : `@${uid}`);
      }
      continue;
    }

    // Recurse into any nested elements on unknown container tags (skip raw button/hr noise)
    if (tag !== 'button' && tag !== 'action' && tag !== 'hr') {
      const nested = getArr(el, 'elements');
      if (nested !== undefined) {
        walkCardElements(nested, lines, acc, depth + 1);
      }
    }
  }
}

function parsePreRenderedCardTag(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('<card')) return null;
  const newlineIdx = trimmed.indexOf('\n');
  const firstLine = (newlineIdx === -1 ? trimmed : trimmed.slice(0, newlineIdx)).trimEnd();
  let rest = newlineIdx === -1 ? '' : trimmed.slice(newlineIdx + 1);

  let title = '';
  let subtitle = '';
  if (firstLine === '<card>') {
    // bare card without title
  } else {
    const subMatch = CARD_TITLE_SUB_RE.exec(firstLine);
    if (subMatch !== null) {
      title = subMatch[1] ?? '';
      subtitle = subMatch[2] ?? '';
    } else {
      const titleMatch = CARD_TITLE_RE.exec(firstLine);
      if (titleMatch === null) {
        return null;
      }
      title = titleMatch[1] ?? '';
    }
  }

  rest = rest.trimEnd();
  if (rest.endsWith('</card>')) {
    rest = rest.slice(0, -'</card>'.length).replace(/\n+$/, '');
  }

  const parts: string[] = [];
  if (title.trim().length > 0) parts.push(title.trim());
  if (subtitle.trim().length > 0) parts.push(subtitle.trim());
  if (rest.trim().length > 0) parts.push(rest);
  return parts.join('\n');
}

function parseInteractiveContent(contentRaw: string, acc: ParseAccumulator): string {
  // 1. Pre-rendered `<card title="...">...</card>` format from `lark-cli` search/mget
  const preRendered = parsePreRenderedCardTag(contentRaw);
  if (preRendered !== null) {
    return preRendered;
  }

  // 2. Raw JSON Card 1.0 or Card 2.0 (`schema: "2.0"`)
  const obj = tryParseJsonObject(contentRaw);
  if (obj === null) {
    return contentRaw;
  }

  const lines: string[] = [];
  const headerObj = getObj(Reflect.get(obj, 'header'));
  if (headerObj !== null) {
    const hTitle = extractTextObjectContent(Reflect.get(headerObj, 'title')).trim();
    const hSub = extractTextObjectContent(Reflect.get(headerObj, 'subtitle')).trim();
    if (hTitle.length > 0) lines.push(hTitle);
    if (hSub.length > 0) lines.push(hSub);
  } else {
    const topTitle = getStr(obj, 'title')?.trim();
    if (topTitle !== undefined && topTitle.length > 0) {
      lines.push(topTitle);
    }
  }

  const bodyObj = getObj(Reflect.get(obj, 'body'));
  if (bodyObj !== null) {
    walkCardElements(getArr(bodyObj, 'elements'), lines, acc, 0);
  }
  walkCardElements(getArr(obj, 'elements'), lines, acc, 0);

  return lines.length > 0 ? lines.join('\n') : contentRaw;
}

function collectEmbeddedImageKeysFromJson(value: unknown, acc: ParseAccumulator, depth: number): void {
  if (depth > 12 || value === null || value === undefined) return;
  if (typeof value === 'string') {
    for (const k of extractLarkImageKeys(value)) {
      addImageKey(acc, k);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      collectEmbeddedImageKeysFromJson(item, acc, depth + 1);
    }
    return;
  }
  const obj = getObj(value);
  if (obj === null) return;
  const directImg = getStr(obj, 'image_key') ?? getStr(obj, 'img_key');
  addImageKey(acc, directImg?.trim());
  for (const key of Object.keys(obj)) {
    collectEmbeddedImageKeysFromJson(Reflect.get(obj, key), acc, depth + 1);
  }
}

function parseMergeForwardContent(contentRaw: string, acc: ParseAccumulator): string {
  const obj = tryParseJsonObject(contentRaw);
  if (obj !== null) {
    collectEmbeddedImageKeysFromJson(obj, acc, 0);
    const title = getStr(obj, 'title')?.trim();
    const msgs = getArr(obj, 'messages') ?? getArr(obj, 'items');
    if (msgs !== undefined && msgs.length > 0) {
      const previews: string[] = [];
      for (const m of msgs.slice(0, 5)) {
        const mObj = getObj(m);
        if (mObj === null) continue;
        const snippet =
          getStr(mObj, 'content') ??
          getStr(mObj, 'text') ??
          getStr(getObj(Reflect.get(mObj, 'body')), 'content') ??
          '';
        const clean = snippet.replace(/\s+/g, ' ').trim();
        if (clean.length > 0) {
          previews.push(clean.slice(0, 120));
        }
      }
      const head = title !== undefined && title.length > 0 ? `${title}: ` : '';
      const detail = previews.length > 0 ? previews.join(' | ') : `${String(msgs.length)} messages`;
      return `[MergeForward] ${head}${detail}`.trim();
    }
    if (title !== undefined && title.length > 0) {
      return `[MergeForward] ${title}`;
    }
    return '[MergeForward] Merged and forwarded messages';
  }

  const trimmed = contentRaw.trim();
  if (trimmed.length === 0) {
    return '[MergeForward]';
  }
  if (trimmed.startsWith('[MergeForward]')) {
    return trimmed;
  }
  return `[MergeForward] ${trimmed}`;
}

/**
 * Parses Feishu/Lark inbound message content across `text`, `post`, `interactive`, `image`,
 * `file`, `audio`, `media`, and `merge_forward`, extracting clean text, mentions (including `'all'`),
 * and safe `img_...` keys.
 */
export function parseLarkMessageContent(
  msgType: string | undefined,
  contentRaw: string | undefined,
  rawMentions?: readonly LarkRawMention[],
): ParsedLarkContent {
  const acc = createAccumulator();
  const raw = contentRaw ?? '';
  const type = (msgType ?? '').trim().toLowerCase();

  let text = '';

  if (type === 'text') {
    const obj = tryParseJsonObject(raw);
    text = getStr(obj, 'text') ?? raw;
  } else if (type === 'post') {
    text = parsePostContent(raw, acc);
  } else if (type === 'interactive') {
    text = parseInteractiveContent(raw, acc);
  } else if (type === 'image') {
    const obj = tryParseJsonObject(raw);
    const key = getStr(obj, 'image_key')?.trim();
    if (key !== undefined && key.length > 0) {
      addImageKey(acc, key);
      text = `[Image: ${key}]`;
    } else {
      text = raw.trim().length > 0 ? raw : '[Image]';
    }
  } else if (type === 'file') {
    const obj = tryParseJsonObject(raw);
    if (obj !== null) {
      const fileName = getStr(obj, 'file_name')?.trim();
      const fileKey = getStr(obj, 'file_key')?.trim();
      if (fileName !== undefined && fileName.length > 0 && fileKey !== undefined && fileKey.length > 0) {
        text = `[File: ${fileName} (${fileKey})]`;
      } else if (fileName !== undefined && fileName.length > 0) {
        text = `[File: ${fileName}]`;
      } else if (fileKey !== undefined && fileKey.length > 0) {
        text = `[File: ${fileKey}]`;
      } else {
        text = '[File]';
      }
    } else {
      text = raw.trim().length > 0 ? raw : '[File]';
    }
  } else if (type === 'audio') {
    const obj = tryParseJsonObject(raw);
    if (obj !== null) {
      const fileKey = getStr(obj, 'file_key')?.trim();
      text = fileKey !== undefined && fileKey.length > 0 ? `[Audio: ${fileKey}]` : '[Audio]';
    } else {
      text = raw.trim().length > 0 ? raw : '[Audio]';
    }
  } else if (type === 'media') {
    const obj = tryParseJsonObject(raw);
    if (obj !== null) {
      const fileName = getStr(obj, 'file_name')?.trim();
      const fileKey = getStr(obj, 'file_key')?.trim();
      const imgKey = getStr(obj, 'image_key')?.trim();
      addImageKey(acc, imgKey);
      if (fileName !== undefined && fileName.length > 0) {
        text = `[Media: ${fileName}]`;
      } else if (fileKey !== undefined && fileKey.length > 0) {
        text = `[Media: ${fileKey}]`;
      } else {
        text = '[Media]';
      }
    } else {
      text = raw.trim().length > 0 ? raw : '[Media]';
    }
  } else if (type === 'merge_forward') {
    text = parseMergeForwardContent(raw, acc);
  } else {
    const obj = tryParseJsonObject(raw);
    text = getStr(obj, 'text') ?? raw;
  }

  text = applyRawMentions(text, rawMentions, acc);
  scanTextForMentionsAndImages(text, acc);

  return {
    text,
    mentions: acc.mentions,
    mentionsAll: acc.mentionsAll,
    imageKeys: acc.imageKeys,
  };
}
