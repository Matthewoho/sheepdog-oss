import { createHash } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { SecretRedactor } from '@sheepdog/channel/runtime';
import { killProcessGroup, spawnInProcessGroup } from '@sheepdog/process-utils';

/** Strict Feishu/Lark identifier pattern (Spec 008 I-008-3): rejects `../`, spaces, and shell metacharacters. */
export const LARK_SAFE_ID_RE = /^(?:om|oc|ou|omt|img)_[A-Za-z0-9_-]{4,80}$/;

const SAFE_EMOJI_RE = /^[A-Za-z0-9_-]{1,64}$/;
const SAFE_REACTION_ID_RE = /^[A-Za-z0-9_=-]{1,128}$/;
const MAX_CLI_CAPTURE_BYTES = 16 * 1024 * 1024;
const DIAGNOSTIC_PREFIX_LINE_RE = /^(?:\[lark-cli\]|\[(?:WARN|INFO|DEBUG|ERROR)\])/i;

const TRANSIENT_STDERR_MARKERS: readonly string[] = [
  'network/transport:',
  'dial tcp',
  'no such host',
  'uat-client',
  'token refresh request failed',
  'timed out',
  'timeout',
  'eof',
  'connection reset',
  'connection refused',
  'network is unreachable',
  'no route to host',
  'tls handshake',
];

export type LarkIdPrefix = 'om' | 'oc' | 'ou' | 'omt' | 'img';

/**
 * Validates that a Feishu/Lark identifier strictly matches `^(?:om|oc|ou|omt|img)_[A-Za-z0-9_-]{4,80}$`
 * and optionally starts with the expected prefix.
 */
export function isSafeLarkId(id: string, prefix?: LarkIdPrefix): boolean {
  if (!LARK_SAFE_ID_RE.test(id)) {
    return false;
  }
  if (prefix !== undefined && !id.startsWith(`${prefix}_`)) {
    return false;
  }
  return true;
}

export interface LarkUserMessageMention {
  readonly key?: string;
  readonly id: string;
  readonly name: string;
  readonly isAll: boolean;
}

export interface LarkUserMessage {
  readonly messageId: string;
  readonly chatId: string;
  readonly chatName?: string;
  readonly chatType: string;
  readonly senderId: string;
  readonly senderName?: string;
  readonly senderType: string;
  readonly msgType: string;
  readonly content: string;
  readonly createTime: string;
  readonly createTimeMs: number;
  readonly updateTimeMs?: number;
  readonly mentions: readonly LarkUserMessageMention[];
  readonly replyTo?: string;
  readonly rootId?: string;
  readonly threadId?: string;
  readonly deleted?: boolean;
  readonly updated?: boolean;
}

export interface LarkReactionRecord {
  readonly messageId: string;
  readonly reactionId: string;
  readonly emojiType: string;
  readonly operatorId: string;
  readonly operatorType?: string;
}

export interface LarkChatMembers {
  readonly users: readonly string[];
  readonly bots: readonly string[];
}

export interface LarkUserSendResult {
  readonly messageId: string;
  readonly chatId?: string;
  readonly threadId?: string;
}

export type LarkDownloadImageResult =
  | {
      readonly ok: true;
      readonly localPath: string;
      readonly bytes: number;
      readonly mimeType: string;
    }
  | {
      readonly ok: false;
      readonly error: string;
    };

export interface LarkUserTransport {
  searchMessagesSince(
    startIso: string,
    endIso?: string,
    maxPages?: number,
  ): Promise<{ readonly messages: readonly LarkUserMessage[]; readonly partial: boolean }>;
  listMutedChatIds(): Promise<ReadonlySet<string>>;
  listBotChatIds(): Promise<ReadonlySet<string>>;
  getChatMembers(chatId: string, identity?: 'bot' | 'user'): Promise<LarkChatMembers>;
  mgetMessages(
    messageIds: readonly string[],
    identity?: 'user' | 'bot',
  ): Promise<readonly LarkUserMessage[]>;
  listThreadMessages(
    threadId: string,
    maxPages?: number,
  ): Promise<readonly LarkUserMessage[]>;
  batchQueryReactions(
    messageIds: readonly string[],
  ): Promise<ReadonlyMap<string, readonly LarkReactionRecord[]>>;
  downloadImage(
    messageId: string,
    imageKey: string,
    destDir: string,
    maxBytes: number,
  ): Promise<LarkDownloadImageResult>;
  sendAsUser(
    chatId: string,
    payload: {
      readonly text?: string;
      readonly cardJson?: string;
      readonly idempotencyKey: string;
    },
  ): Promise<LarkUserSendResult>;
  replyAsUser(
    messageId: string,
    payload: {
      readonly text?: string;
      readonly cardJson?: string;
      readonly idempotencyKey: string;
      readonly replyInThread?: boolean;
    },
  ): Promise<LarkUserSendResult>;
  addReactionAsUser(messageId: string, emojiType: string): Promise<string>;
  removeReactionAsUser(messageId: string, reactionId: string): Promise<void>;
  getBotAppId(): Promise<string | undefined>;
}

export interface LarkCliUserTransportOptions {
  readonly binary?: string;
  readonly timeoutMs?: number;
  readonly downloadTimeoutMs?: number;
  readonly maxPages?: number;
  readonly retries?: number;
  readonly retryBaseDelayMs?: number;
  readonly timezoneOffset?: string;
  readonly redactor?: SecretRedactor;
  readonly env?: NodeJS.ProcessEnv;
}

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function getStr(o: Record<string, unknown> | null, k: string): string | undefined {
  if (o === null || !Object.hasOwn(o, k)) return undefined;
  const v: unknown = Reflect.get(o, k);
  return typeof v === 'string' ? v : undefined;
}

function getBool(o: Record<string, unknown> | null, k: string): boolean | undefined {
  if (o === null || !Object.hasOwn(o, k)) return undefined;
  const v: unknown = Reflect.get(o, k);
  return typeof v === 'boolean' ? v : undefined;
}

function getNum(o: Record<string, unknown> | null, k: string): number | undefined {
  if (o === null || !Object.hasOwn(o, k)) return undefined;
  const v: unknown = Reflect.get(o, k);
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

function getRec(o: Record<string, unknown> | null, k: string): Record<string, unknown> | null {
  if (o === null || !Object.hasOwn(o, k)) return null;
  const v: unknown = Reflect.get(o, k);
  return isPlainRecord(v) ? v : null;
}

function getArr(o: Record<string, unknown> | null, k: string): readonly unknown[] | undefined {
  if (o === null || !Object.hasOwn(o, k)) return undefined;
  const v: unknown = Reflect.get(o, k);
  return Array.isArray(v) ? v : undefined;
}

function findNestedValue(data: Record<string, unknown>, key: string): unknown {
  let cur: Record<string, unknown> | null = data;
  for (let depth = 0; depth < 4; depth += 1) {
    if (cur === null) return undefined;
    if (Object.hasOwn(cur, key)) {
      return Reflect.get(cur, key);
    }
    cur = getRec(cur, 'data');
  }
  return undefined;
}

function formatCliIdempotencyKey(raw: string): string {
  if (raw.length <= 46) return raw;
  const digest = createHash('sha256').update(raw, 'utf8').digest('hex').slice(0, 42);
  return `sd_${digest}`;
}

function stripDiagnosticLines(raw: string): string {
  return raw
    .split(/\r?\n/)
    .filter((line) => !DIAGNOSTIC_PREFIX_LINE_RE.test(line.trimStart()))
    .join('\n')
    .trim();
}

function tryExtractJsonObject(candidate: string): Record<string, unknown> | null {
  const trimmed = candidate.trim();
  if (trimmed.length === 0) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (isPlainRecord(parsed)) return parsed;
  } catch {
    // fall through to outer brace extraction
  }
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try {
      const parsed: unknown = JSON.parse(trimmed.slice(start, end + 1));
      if (isPlainRecord(parsed)) return parsed;
    } catch {
      // fall through
    }
  }
  return null;
}

/**
 * Parses `lark-cli` stdout/stderr JSON with v1 `REG-080` resilience:
 * - Strips leading `[lark-cli] [WARN/INFO]` diagnostic lines
 * - Extracts outer `{...}` JSON object
 * - Synthesizes a retryable network transport error object when stderr/stdout contains
 *   known transient transport markers (`dial tcp`, `no such host`, `uat-client`, `timed out`, etc.)
 */
export function parseLarkCliJsonOutput(stdout: string, stderr: string): Record<string, unknown> {
  const cleanStdout = stripDiagnosticLines(stdout);
  const cleanStderr = stripDiagnosticLines(stderr);
  const candidates = [
    cleanStdout,
    stdout.trim(),
    cleanStderr,
    stderr.trim(),
    `${cleanStdout}\n${cleanStderr}`.trim(),
    `${stdout}\n${stderr}`.trim(),
  ];

  for (const candidate of candidates) {
    const extracted = tryExtractJsonObject(candidate);
    if (extracted !== null) {
      return extracted;
    }
  }

  const raw = stdout.trim() || stderr.trim();
  const lower = raw.toLowerCase();
  if (raw.length > 0 && TRANSIENT_STDERR_MARKERS.some((marker) => lower.includes(marker))) {
    return {
      ok: false,
      error: {
        type: 'network',
        subtype: 'transport',
        retryable: true,
        message: raw.slice(0, 300),
      },
    };
  }

  throw new Error(`Unable to parse lark-cli JSON output: ${raw.slice(0, 200)}`);
}

function normalizeLarkCliTime(raw: string | undefined, tz: string): {
  readonly iso: string;
  readonly ms: number;
} {
  const trimmed = (raw ?? '').trim();
  if (trimmed.length === 0) {
    const now = Date.now();
    return { iso: new Date(now).toISOString(), ms: now };
  }
  if (/^\d+$/.test(trimmed)) {
    const num = Number(trimmed);
    if (Number.isSafeInteger(num) && num > 0) {
      const ms = num < 10_000_000_000 ? num * 1000 : num;
      return { iso: new Date(ms).toISOString(), ms };
    }
  }
  let iso = trimmed;
  if (!iso.includes('T')) {
    const withSeconds = iso.length === 16 ? `${iso}:00` : iso;
    iso = `${withSeconds.replace(' ', 'T')}${tz}`;
  }
  const parsed = Date.parse(iso);
  if (Number.isFinite(parsed)) {
    return { iso, ms: parsed };
  }
  const now = Date.now();
  return { iso, ms: now };
}

function parseRawUserMessage(raw: Record<string, unknown>, tz: string): LarkUserMessage | null {
  const messageId = getStr(raw, 'message_id') ?? '';
  const chatId = getStr(raw, 'chat_id') ?? '';
  if (messageId.length === 0 || chatId.length === 0) {
    return null;
  }

  const sender = getRec(raw, 'sender');
  const senderIdObj = getRec(sender, 'sender_id');
  const senderId =
    getStr(sender, 'id') ??
    getStr(senderIdObj, 'open_id') ??
    getStr(sender, 'open_id') ??
    '';
  const senderName = getStr(sender, 'name');
  const senderType = getStr(sender, 'sender_type') ?? '';

  const bodyObj = getRec(raw, 'body');
  let content = getStr(raw, 'content');
  if (content === undefined && bodyObj !== null) {
    content = getStr(bodyObj, 'content');
  }
  if (content === undefined) {
    const rawContent: unknown = Reflect.get(raw, 'content');
    if (rawContent !== undefined && rawContent !== null) {
      content = JSON.stringify(rawContent);
    } else {
      content = '';
    }
  }

  const rawMentions = getArr(raw, 'mentions') ?? [];
  const mentions: LarkUserMessageMention[] = [];
  for (const m of rawMentions) {
    if (!isPlainRecord(m)) continue;
    const key = getStr(m, 'key');
    const idRec = getRec(m, 'id');
    const id = getStr(m, 'id') ?? getStr(idRec, 'open_id') ?? '';
    const name = getStr(m, 'name') ?? '';
    const isAll = id === 'all' || id === '@_all' || key === '@_all';
    mentions.push({
      ...(key !== undefined ? { key } : {}),
      id: isAll ? 'all' : id,
      name,
      isAll,
    });
  }

  const createRaw = getStr(raw, 'create_time');
  const normalizedTime = normalizeLarkCliTime(createRaw, tz);
  const updateRaw = getStr(raw, 'update_time');
  const updateTimeMs =
    updateRaw !== undefined && updateRaw.trim().length > 0
      ? normalizeLarkCliTime(updateRaw, tz).ms
      : undefined;
  const chatName = getStr(raw, 'chat_name');
  const replyTo = getStr(raw, 'reply_to') ?? getStr(raw, 'parent_id');
  const rootId = getStr(raw, 'root_id');
  const threadId = getStr(raw, 'thread_id');
  const deleted = getBool(raw, 'deleted');
  const updated = getBool(raw, 'updated');

  return {
    messageId,
    chatId,
    ...(chatName !== undefined && chatName.length > 0 ? { chatName } : {}),
    chatType: getStr(raw, 'chat_type') ?? '',
    senderId,
    ...(senderName !== undefined && senderName.length > 0 ? { senderName } : {}),
    senderType,
    msgType: getStr(raw, 'msg_type') ?? getStr(raw, 'message_type') ?? '',
    content,
    createTime: normalizedTime.iso,
    createTimeMs: normalizedTime.ms,
    ...(updateTimeMs !== undefined && Number.isFinite(updateTimeMs) && updateTimeMs > 0
      ? { updateTimeMs }
      : {}),
    mentions,
    ...(replyTo !== undefined && replyTo.length > 0 ? { replyTo } : {}),
    ...(rootId !== undefined && rootId.length > 0 ? { rootId } : {}),
    ...(threadId !== undefined && threadId.length > 0 ? { threadId } : {}),
    ...(deleted !== undefined ? { deleted } : {}),
    ...(updated !== undefined ? { updated } : {}),
  };
}

function isRetryableCliError(errObj: Record<string, unknown> | null): boolean {
  if (errObj === null) return false;
  if (getBool(errObj, 'retryable') === true) return true;
  const errType = (getStr(errObj, 'type') ?? '').toLowerCase();
  const subtype = (getStr(errObj, 'subtype') ?? '').toLowerCase();
  const msg = (getStr(errObj, 'message') ?? getStr(errObj, 'msg') ?? '').toLowerCase();
  const code = getNum(errObj, 'code');
  return (
    errType === 'network' ||
    subtype === 'rate_limit' ||
    subtype.includes('timeout') ||
    code === 429 ||
    code === 99991400 ||
    msg.includes('429') ||
    msg.includes('rate limit')
  );
}

function ensureDir0700(dirPath: string): void {
  mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  const st = statSync(dirPath);
  if ((st.mode & 0o777) !== 0o700) {
    chmodSync(dirPath, 0o700);
  }
}

interface DetectedImageMagic {
  readonly mimeType: string;
  readonly ext: string;
}

function looksLikeHtmlOrTextSpoof(buf: Buffer): boolean {
  const head = buf.subarray(0, 512).toString('utf8').trimStart().toLowerCase();
  return (
    head.startsWith('<!doctype html') ||
    head.startsWith('<html') ||
    head.startsWith('<head') ||
    head.startsWith('<body') ||
    head.startsWith('<?xml') ||
    head.startsWith('<!--')
  );
}

function detectImageMagic(buf: Buffer): DetectedImageMagic | null {
  if (buf.byteLength < 4 || looksLikeHtmlOrTextSpoof(buf)) {
    return null;
  }
  // PNG: 89 50 4E 47
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return { mimeType: 'image/png', ext: '.png' };
  }
  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { mimeType: 'image/jpeg', ext: '.jpg' };
  }
  // GIF: 47 49 46 38
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) {
    return { mimeType: 'image/gif', ext: '.gif' };
  }
  // WEBP: RIFF....WEBP
  if (
    buf.byteLength >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return { mimeType: 'image/webp', ext: '.webp' };
  }
  return null;
}

function readHeaderBytes(filePath: string, maxLen = 512): Buffer {
  const fd = openSync(filePath, 'r');
  try {
    const buf = Buffer.alloc(maxLen);
    const bytesRead = readSync(fd, buf, 0, maxLen, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    closeSync(fd);
  }
}

function findCachedImage(
  msgDir: string,
  imageKey: string,
  maxBytes: number,
): { readonly localPath: string; readonly bytes: number; readonly mimeType: string } | null {
  if (!existsSync(msgDir)) return null;
  const entries = readdirSync(msgDir).sort();
  for (const name of entries) {
    if (name.startsWith('.')) continue;
    if (name !== imageKey && !name.startsWith(`${imageKey}.`)) continue;
    const candidatePath = resolve(msgDir, name);
    try {
      const lst = lstatSync(candidatePath);
      if (!lst.isFile() || lst.size <= 0 || lst.size > maxBytes) continue;
      const head = readHeaderBytes(candidatePath);
      const magic = detectImageMagic(head);
      if (magic === null) continue;
      return {
        localPath: candidatePath,
        bytes: lst.size,
        mimeType: magic.mimeType,
      };
    } catch {
      continue;
    }
  }
  return null;
}

function assertSafeLarkId(id: string, prefix: LarkIdPrefix, label: string, redactor: SecretRedactor): void {
  if (!isSafeLarkId(id, prefix)) {
    throw new Error(redactor.redact(`Invalid Lark ${label} '${id.slice(0, 80)}' (expected prefix '${prefix}_')`));
  }
}

function assertSafeCliTimestamp(ts: string, label: string, redactor: SecretRedactor): void {
  if (ts.length === 0 || ts.length > 64 || ts.startsWith('-') || /[\r\n\0]/.test(ts)) {
    throw new Error(redactor.redact(`Invalid Lark ${label} timestamp`));
  }
}

function assertSafePageToken(token: string, redactor: SecretRedactor): void {
  if (token.startsWith('-') || /[\r\n\0]/.test(token)) {
    throw new Error(redactor.redact('Invalid Lark pagination page_token'));
  }
}

const SCRUBBED_LARK_CLI_ENV_PREFIXES: readonly string[] = [
  'SLACK_',
  'TELEGRAM_',
  'SHEEPDOG2_SLACK_',
  'SHEEPDOG2_TELEGRAM_',
];

function buildScrubbedLarkCliEnv(
  sourceEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const key of Object.keys(sourceEnv)) {
    const val = sourceEnv[key];
    if (val === undefined) continue;
    const upper = key.toUpperCase();
    if (SCRUBBED_LARK_CLI_ENV_PREFIXES.some((pfx) => upper.startsWith(pfx))) {
      continue;
    }
    clean[key] = val;
  }
  return clean;
}

function delayMs(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

interface ExecResult {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
}

/**
 * Creates a `LarkUserTransport` backed by the local `lark-cli` binary (Spec 008 Wave 1 / I-008-3).
 * - Strictly invokes `spawnInProcessGroup(binary, argv)` with explicit argv array (ZERO `sh -c`).
 * - Validates every `om_`/`oc_`/`ou_`/`omt_`/`img_` identifier BEFORE spawning.
 * - Kills the entire detached process group and destroys stdio pipes immediately on timeout.
 * - Passes all error messages through `SecretRedactor`.
 */
export function createLarkCliUserTransport(
  options: LarkCliUserTransportOptions = {},
): LarkUserTransport {
  const binary = options.binary ?? 'lark-cli';
  const defaultTimeoutMs = options.timeoutMs ?? 60_000;
  const downloadTimeoutMs = options.downloadTimeoutMs ?? 30_000;
  const defaultMaxPages = options.maxPages ?? 20;
  const maxRetries = Math.max(1, options.retries ?? 3);
  const retryBaseDelayMs = options.retryBaseDelayMs ?? 1_000;
  const tz = options.timezoneOffset ?? '+08:00';
  const redactor = options.redactor ?? new SecretRedactor();

  function spawnCli(
    argv: readonly string[],
    opts?: { readonly cwd?: string; readonly timeoutMs?: number },
  ): Promise<ExecResult> {
    const timeoutMs = opts?.timeoutMs ?? defaultTimeoutMs;
    return new Promise<ExecResult>((resolveExec, rejectExec) => {
      let spawned: ReturnType<typeof spawnInProcessGroup>;
      try {
        spawned = spawnInProcessGroup(binary, argv, {
          ...(opts?.cwd !== undefined ? { cwd: opts.cwd } : {}),
          env: buildScrubbedLarkCliEnv(options.env ?? process.env),
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (err) {
        rejectExec(new Error(redactor.redactError(err)));
        return;
      }

      const { child, pgid } = spawned;
      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let stdoutLen = 0;
      let stderrLen = 0;
      let settled = false;
      let timedOut = false;

      const timer = setTimeout(() => {
        if (settled) return;
        timedOut = true;
        void killProcessGroup(pgid, 1500, child).finally(() => {
          if (!settled) {
            settled = true;
            resolveExec({
              exitCode: null,
              stdout: Buffer.concat(stdoutChunks).toString('utf8'),
              stderr: Buffer.concat(stderrChunks).toString('utf8'),
              timedOut: true,
            });
          }
        });
      }, timeoutMs);
      timer.unref();

      child.stdout?.on('data', (chunk: Buffer) => {
        if (stdoutLen < MAX_CLI_CAPTURE_BYTES) {
          stdoutChunks.push(chunk);
          stdoutLen += chunk.byteLength;
        }
      });

      child.stderr?.on('data', (chunk: Buffer) => {
        if (stderrLen < MAX_CLI_CAPTURE_BYTES) {
          stderrChunks.push(chunk);
          stderrLen += chunk.byteLength;
        }
      });

      child.once('error', (err: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        rejectExec(new Error(redactor.redactError(err)));
      });

      child.once('close', (code: number | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolveExec({
          exitCode: code,
          stdout: Buffer.concat(stdoutChunks).toString('utf8'),
          stderr: Buffer.concat(stderrChunks).toString('utf8'),
          timedOut,
        });
      });
    });
  }

  async function runCliJson(
    args: readonly string[],
    opts?: {
      readonly identity?: 'user' | 'bot' | 'none';
      readonly timeoutMs?: number;
      readonly retries?: number;
    },
  ): Promise<Record<string, unknown>> {
    const identity = opts?.identity ?? 'user';
    const attempts = Math.max(1, opts?.retries ?? maxRetries);
    const fullArgv =
      identity === 'none' || args.includes('--as') ? [...args] : [...args, '--as', identity];
    let lastError = 'unknown error';

    for (let attempt = 0; attempt < attempts; attempt += 1) {
      const execRes = await spawnCli(fullArgv, {
        ...(opts?.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
      });
      if (execRes.timedOut) {
        lastError = `lark-cli timed out after ${String(opts?.timeoutMs ?? defaultTimeoutMs)}ms (${args.slice(0, 2).join(' ')})`;
        if (attempt + 1 < attempts) {
          await delayMs(retryBaseDelayMs * 2 ** attempt);
          continue;
        }
        throw new Error(redactor.redact(lastError));
      }

      let data: Record<string, unknown>;
      try {
        data = parseLarkCliJsonOutput(execRes.stdout, execRes.stderr);
      } catch (parseErr) {
        throw new Error(redactor.redactError(parseErr));
      }

      const okVal = getBool(data, 'ok');
      const codeVal = getNum(data, 'code');
      const errField = getRec(data, 'error');
      const hasFailure =
        okVal === false ||
        errField !== null ||
        (codeVal !== undefined && codeVal !== 0) ||
        (execRes.exitCode !== null && execRes.exitCode !== 0 && okVal !== true);

      if (!hasFailure) {
        return data;
      }

      const errObj: Record<string, unknown> =
        errField ??
        {
          ...(codeVal !== undefined ? { code: codeVal } : {}),
          message: getStr(data, 'msg') ?? (execRes.stderr.trim() || execRes.stdout.trim()).slice(0, 300),
        };
      const errType = getStr(errObj, 'type');
      const errSub = getStr(errObj, 'subtype');
      const errCode = getNum(errObj, 'code');
      const errMsg = getStr(errObj, 'message') ?? getStr(errObj, 'msg') ?? 'unknown';
      lastError = [
        errType !== undefined ? `${errType}/${errSub ?? ''}` : undefined,
        errCode !== undefined ? `code=${String(errCode)}` : undefined,
        errMsg,
      ]
        .filter((s): s is string => s !== undefined && s.length > 0)
        .join(' ');

      if (isRetryableCliError(errObj) && attempt + 1 < attempts) {
        await delayMs(retryBaseDelayMs * 2 ** attempt);
        continue;
      }

      throw new Error(redactor.redact(`lark-cli failed (${args.slice(0, 2).join(' ')}): ${lastError}`));
    }

    throw new Error(redactor.redact(`lark-cli failed (${args.slice(0, 2).join(' ')}): ${lastError}`));
  }

  async function listChatIds(
    extraArgs: readonly string[],
    identity: 'user' | 'bot',
  ): Promise<Set<string>> {
    const ids = new Set<string>();
    let pageToken = '';
    for (let page = 0; page < defaultMaxPages; page += 1) {
      if (pageToken.length > 0) {
        assertSafePageToken(pageToken, redactor);
      }
      const args = [
        'im',
        '+chat-list',
        '--page-size',
        '100',
        ...extraArgs,
        ...(pageToken.length > 0 ? [`--page-token=${pageToken}`] : []),
      ];
      const envelope = await runCliJson(args, { identity });
      const dataObj = getRec(envelope, 'data') ?? envelope;
      const chats = getArr(dataObj, 'chats') ?? getArr(dataObj, 'items') ?? [];
      for (const ch of chats) {
        if (!isPlainRecord(ch)) continue;
        const cid = getStr(ch, 'chat_id');
        if (cid !== undefined && isSafeLarkId(cid, 'oc')) {
          ids.add(cid);
        }
      }
      const hasMore = getBool(dataObj, 'has_more') === true;
      const nextToken = getStr(dataObj, 'page_token') ?? '';
      if (!hasMore || nextToken.length === 0) break;
      pageToken = nextToken;
    }
    return ids;
  }

  function extractSentResult(envelope: Record<string, unknown>): LarkUserSendResult {
    const rawMid = findNestedValue(envelope, 'message_id');
    if (typeof rawMid !== 'string' || rawMid.length === 0) {
      throw new Error(redactor.redact('lark-cli send succeeded without message_id'));
    }
    const rawCid = findNestedValue(envelope, 'chat_id');
    const rawTid = findNestedValue(envelope, 'thread_id');
    return {
      messageId: rawMid,
      ...(typeof rawCid === 'string' && rawCid.length > 0 ? { chatId: rawCid } : {}),
      ...(typeof rawTid === 'string' && rawTid.length > 0 ? { threadId: rawTid } : {}),
    };
  }

  return {
    async searchMessagesSince(
      startIso: string,
      endIso?: string,
      maxPages?: number,
    ): Promise<{ readonly messages: readonly LarkUserMessage[]; readonly partial: boolean }> {
      assertSafeCliTimestamp(startIso, 'startIso', redactor);
      if (endIso !== undefined) {
        assertSafeCliTimestamp(endIso, 'endIso', redactor);
      }

      const limit = Math.max(1, maxPages ?? defaultMaxPages);
      const messages: LarkUserMessage[] = [];
      let pageToken = '';
      let hasMore = false;

      for (let page = 0; page < limit; page += 1) {
        if (pageToken.length > 0) {
          assertSafePageToken(pageToken, redactor);
        }
        const args = [
          'im',
          '+messages-search',
          '--start',
          startIso,
          ...(endIso !== undefined ? ['--end', endIso] : []),
          '--page-size',
          '50',
          '--format',
          'json',
          '--no-reactions',
          ...(pageToken.length > 0 ? [`--page-token=${pageToken}`] : []),
        ];
        const envelope = await runCliJson(args, { identity: 'user' });
        const dataObj = getRec(envelope, 'data') ?? envelope;
        const rawList = getArr(dataObj, 'messages') ?? getArr(dataObj, 'items') ?? [];
        for (const item of rawList) {
          if (!isPlainRecord(item)) continue;
          const parsed = parseRawUserMessage(item, tz);
          if (parsed !== null) {
            messages.push(parsed);
          }
        }
        hasMore = getBool(dataObj, 'has_more') === true;
        pageToken = getStr(dataObj, 'page_token') ?? '';
        if (!hasMore || pageToken.length === 0) {
          break;
        }
      }

      return { messages, partial: hasMore };
    },

    async listMutedChatIds(): Promise<ReadonlySet<string>> {
      const all = await listChatIds([], 'user');
      const unmuted = await listChatIds(['--exclude-muted'], 'user');
      const muted = new Set<string>();
      for (const id of all) {
        if (!unmuted.has(id)) {
          muted.add(id);
        }
      }
      return muted;
    },

    async listBotChatIds(): Promise<ReadonlySet<string>> {
      return listChatIds([], 'bot');
    },

    async getChatMembers(
      chatId: string,
      identity: 'bot' | 'user' = 'bot',
    ): Promise<LarkChatMembers> {
      assertSafeLarkId(chatId, 'oc', 'chatId', redactor);
      const envelope = await runCliJson(
        [
          'im',
          '+chat-members-list',
          '--chat-id',
          chatId,
          '--page-all',
          '--page-limit',
          '0',
          '--format',
          'json',
        ],
        { identity },
      );
      const dataObj = getRec(envelope, 'data') ?? envelope;
      const users: string[] = [];
      const bots: string[] = [];

      for (const u of getArr(dataObj, 'users') ?? []) {
        if (!isPlainRecord(u)) continue;
        const id = getStr(u, 'member_id') ?? getStr(u, 'open_id');
        if (id !== undefined && id.length > 0) users.push(id);
      }
      for (const b of getArr(dataObj, 'bots') ?? []) {
        if (!isPlainRecord(b)) continue;
        for (const k of ['app_id', 'member_id', 'open_id']) {
          const val = getStr(b, k);
          if (val !== undefined && val.length > 0 && !bots.includes(val)) {
            bots.push(val);
          }
        }
      }
      return { users, bots };
    },

    async mgetMessages(
      messageIds: readonly string[],
      identity: 'user' | 'bot' = 'user',
    ): Promise<readonly LarkUserMessage[]> {
      if (messageIds.length === 0) return [];
      for (const mid of messageIds) {
        assertSafeLarkId(mid, 'om', 'messageId', redactor);
      }
      const out: LarkUserMessage[] = [];
      for (let i = 0; i < messageIds.length; i += 50) {
        const chunk = messageIds.slice(i, i + 50);
        const envelope = await runCliJson(
          [
            'im',
            '+messages-mget',
            '--message-ids',
            chunk.join(','),
            '--format',
            'json',
            '--no-reactions',
          ],
          { identity },
        );
        const dataObj = getRec(envelope, 'data') ?? envelope;
        const list = getArr(dataObj, 'messages') ?? getArr(dataObj, 'items') ?? [];
        for (const item of list) {
          if (!isPlainRecord(item)) continue;
          const parsed = parseRawUserMessage(item, tz);
          if (parsed !== null) out.push(parsed);
        }
      }
      return out;
    },

    async listThreadMessages(
      threadId: string,
      maxPages?: number,
    ): Promise<readonly LarkUserMessage[]> {
      if (!isSafeLarkId(threadId, 'omt') && !isSafeLarkId(threadId, 'om')) {
        throw new Error(
          redactor.redact(`Invalid Lark threadId '${threadId.slice(0, 80)}' (expected 'omt_' or 'om_')`),
        );
      }
      const limit = Math.max(1, maxPages ?? 10);
      const out: LarkUserMessage[] = [];
      let pageToken = '';
      for (let page = 0; page < limit; page += 1) {
        if (pageToken.length > 0) {
          assertSafePageToken(pageToken, redactor);
        }
        const args = [
          'im',
          '+threads-messages-list',
          '--thread',
          threadId,
          '--order',
          'asc',
          '--page-size',
          '50',
          '--format',
          'json',
          '--no-reactions',
          ...(pageToken.length > 0 ? [`--page-token=${pageToken}`] : []),
        ];
        const envelope = await runCliJson(args, { identity: 'user' });
        const dataObj = getRec(envelope, 'data') ?? envelope;
        const list = getArr(dataObj, 'messages') ?? getArr(dataObj, 'items') ?? [];
        for (const item of list) {
          if (!isPlainRecord(item)) continue;
          const parsed = parseRawUserMessage(item, tz);
          if (parsed !== null) out.push(parsed);
        }
        const hasMore = getBool(dataObj, 'has_more') === true;
        pageToken = getStr(dataObj, 'page_token') ?? '';
        if (!hasMore || pageToken.length === 0) break;
      }
      return out;
    },

    async batchQueryReactions(
      messageIds: readonly string[],
    ): Promise<ReadonlyMap<string, readonly LarkReactionRecord[]>> {
      const result = new Map<string, readonly LarkReactionRecord[]>();
      if (messageIds.length === 0) return result;
      for (const mid of messageIds) {
        assertSafeLarkId(mid, 'om', 'messageId', redactor);
      }
      for (let i = 0; i < messageIds.length; i += 20) {
        const chunk = messageIds.slice(i, i + 20);
        const envelope = await runCliJson(
          [
            'im',
            'reactions',
            'batch_query',
            '--params',
            JSON.stringify({ user_id_type: 'open_id' }),
            '--data',
            JSON.stringify({
              queries: chunk.map((m) => ({ message_id: m })),
              page_size_per_message: 10,
            }),
          ],
          { identity: 'user' },
        );
        const rawDetails = findNestedValue(envelope, 'success_msg_reaction_details');
        if (!Array.isArray(rawDetails)) continue;
        for (const detail of rawDetails) {
          if (!isPlainRecord(detail)) continue;
          const mid = getStr(detail, 'message_id') ?? '';
          if (mid.length === 0) continue;
          const items: LarkReactionRecord[] = [];
          for (const rawItem of getArr(detail, 'message_reaction_items') ?? []) {
            if (!isPlainRecord(rawItem)) continue;
            const op = getRec(rawItem, 'operator');
            const operatorId = getStr(op, 'operator_id') ?? getStr(op, 'open_id') ?? '';
            const operatorType = getStr(op, 'operator_type');
            const emojiType = getStr(rawItem, 'emoji_type') ?? '';
            const reactionId = getStr(rawItem, 'reaction_id') ?? '';
            if (emojiType.length === 0) continue;
            items.push({
              messageId: mid,
              reactionId,
              emojiType,
              operatorId,
              ...(operatorType !== undefined ? { operatorType } : {}),
            });
          }
          result.set(mid, items);
        }
      }
      return result;
    },

    async downloadImage(
      messageId: string,
      imageKey: string,
      destDir: string,
      maxBytes: number,
    ): Promise<LarkDownloadImageResult> {
      if (!isSafeLarkId(messageId, 'om')) {
        return {
          ok: false,
          error: redactor.redact(`Invalid Lark messageId '${messageId.slice(0, 80)}'`),
        };
      }
      if (!isSafeLarkId(imageKey, 'img')) {
        return {
          ok: false,
          error: redactor.redact(`Invalid Lark imageKey '${imageKey.slice(0, 80)}'`),
        };
      }
      if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
        return { ok: false, error: 'Invalid maxBytes limit' };
      }

      const resolvedRoot = resolve(destDir);
      const msgDir = resolve(resolvedRoot, messageId);
      if (!msgDir.startsWith(`${resolvedRoot}${sep}`)) {
        return { ok: false, error: 'Path escape rejected for messageId' };
      }

      // Return verified cache hit without spawning lark-cli
      const cached = findCachedImage(msgDir, imageKey, maxBytes);
      if (cached !== null) {
        return {
          ok: true,
          localPath: cached.localPath,
          bytes: cached.bytes,
          mimeType: cached.mimeType,
        };
      }

      let tempDir = '';
      try {
        ensureDir0700(resolvedRoot);
        ensureDir0700(msgDir);
        tempDir = mkdtempSync(join(msgDir, `.part-${imageKey}-`));
        chmodSync(tempDir, 0o700);
      } catch (err) {
        return {
          ok: false,
          error: redactor.redact(`Failed to create private media temp dir: ${redactor.redactError(err)}`),
        };
      }

      try {
        const execRes = await spawnCli(
          [
            'im',
            '+messages-resources-download',
            '--message-id',
            messageId,
            '--file-key',
            imageKey,
            '--type',
            'image',
            '--as',
            'user',
          ],
          { cwd: tempDir, timeoutMs: downloadTimeoutMs },
        );
        if (execRes.timedOut) {
          return {
            ok: false,
            error: `Image download timed out after ${String(downloadTimeoutMs)}ms`,
          };
        }
        if (execRes.exitCode !== 0) {
          const detail = (execRes.stderr.trim() || execRes.stdout.trim()).slice(0, 300);
          return {
            ok: false,
            error: redactor.redact(`lark-cli image download failed (rc=${String(execRes.exitCode)}): ${detail}`),
          };
        }

        const filePaths: string[] = [];
        for (const name of readdirSync(tempDir)) {
          const full = join(tempDir, name);
          const lst = lstatSync(full);
          if (lst.isFile()) {
            filePaths.push(full);
          }
        }
        if (filePaths.length !== 1) {
          return {
            ok: false,
            error: `Expected 1 downloaded image file, found ${String(filePaths.length)}`,
          };
        }
        const downloadedPath = filePaths[0];
        if (downloadedPath === undefined) {
          return { ok: false, error: 'Downloaded image path missing' };
        }
        const st = lstatSync(downloadedPath);
        if (st.size <= 0) {
          return { ok: false, error: 'Downloaded image is empty' };
        }
        if (st.size > maxBytes) {
          return {
            ok: false,
            error: `Downloaded image (${String(st.size)} bytes) exceeds maxBytes (${String(maxBytes)})`,
          };
        }

        const head = readHeaderBytes(downloadedPath);
        if (looksLikeHtmlOrTextSpoof(head)) {
          return { ok: false, error: 'Rejected HTML/XML response instead of image' };
        }
        const magic = detectImageMagic(head);
        if (magic === null) {
          return {
            ok: false,
            error: 'Invalid image magic bytes (expected PNG, JPEG, GIF, or WEBP)',
          };
        }

        const finalPath = resolve(msgDir, `${imageKey}${magic.ext}`);
        if (!finalPath.startsWith(`${resolvedRoot}${sep}`)) {
          return { ok: false, error: 'Path escape rejected for final image path' };
        }

        chmodSync(downloadedPath, 0o600);
        renameSync(downloadedPath, finalPath);
        return {
          ok: true,
          localPath: finalPath,
          bytes: st.size,
          mimeType: magic.mimeType,
        };
      } catch (err) {
        return {
          ok: false,
          error: redactor.redactError(err),
        };
      } finally {
        if (tempDir.length > 0) {
          rmSync(tempDir, { recursive: true, force: true });
        }
      }
    },

    async sendAsUser(
      chatId: string,
      payload: {
        readonly text?: string;
        readonly cardJson?: string;
        readonly idempotencyKey: string;
      },
    ): Promise<LarkUserSendResult> {
      assertSafeLarkId(chatId, 'oc', 'chatId', redactor);
      const idemKey = formatCliIdempotencyKey(payload.idempotencyKey);
      const bodyArgs =
        payload.cardJson !== undefined
          ? ['--msg-type', 'interactive', '--content', payload.cardJson]
          : ['--text', payload.text ?? ''];
      const envelope = await runCliJson(
        [
          'im',
          '+messages-send',
          '--chat-id',
          chatId,
          ...bodyArgs,
          '--idempotency-key',
          idemKey,
        ],
        { identity: 'user', retries: 1 },
      );
      return extractSentResult(envelope);
    },

    async replyAsUser(
      messageId: string,
      payload: {
        readonly text?: string;
        readonly cardJson?: string;
        readonly idempotencyKey: string;
        readonly replyInThread?: boolean;
      },
    ): Promise<LarkUserSendResult> {
      assertSafeLarkId(messageId, 'om', 'messageId', redactor);
      const idemKey = formatCliIdempotencyKey(payload.idempotencyKey);
      const bodyArgs =
        payload.cardJson !== undefined
          ? ['--msg-type', 'interactive', '--content', payload.cardJson]
          : ['--text', payload.text ?? ''];
      const envelope = await runCliJson(
        [
          'im',
          '+messages-reply',
          '--message-id',
          messageId,
          ...bodyArgs,
          ...(payload.replyInThread === true ? ['--reply-in-thread'] : []),
          '--idempotency-key',
          idemKey,
        ],
        { identity: 'user', retries: 1 },
      );
      return extractSentResult(envelope);
    },

    async addReactionAsUser(messageId: string, emojiType: string): Promise<string> {
      assertSafeLarkId(messageId, 'om', 'messageId', redactor);
      if (!SAFE_EMOJI_RE.test(emojiType)) {
        throw new Error(redactor.redact(`Invalid Lark emojiType '${emojiType.slice(0, 40)}'`));
      }
      const envelope = await runCliJson(
        [
          'im',
          'reactions',
          'create',
          '--params',
          JSON.stringify({ message_id: messageId }),
          '--data',
          JSON.stringify({ reaction_type: { emoji_type: emojiType } }),
        ],
        { identity: 'user', retries: 1 },
      );
      const rawRid = findNestedValue(envelope, 'reaction_id');
      if (typeof rawRid !== 'string' || rawRid.length === 0) {
        throw new Error(redactor.redact('lark-cli reactions create succeeded without reaction_id'));
      }
      return rawRid;
    },

    async removeReactionAsUser(messageId: string, reactionId: string): Promise<void> {
      assertSafeLarkId(messageId, 'om', 'messageId', redactor);
      if (!SAFE_REACTION_ID_RE.test(reactionId)) {
        throw new Error(redactor.redact(`Invalid Lark reactionId '${reactionId.slice(0, 40)}'`));
      }
      await runCliJson(
        [
          'im',
          'reactions',
          'delete',
          '--params',
          JSON.stringify({ message_id: messageId, reaction_id: reactionId }),
        ],
        { identity: 'user', retries: 1 },
      );
    },

    async getBotAppId(): Promise<string | undefined> {
      try {
        const envelope = await runCliJson(['config', 'show'], {
          identity: 'none',
          retries: 1,
          timeoutMs: 15_000,
        });
        const appId = findNestedValue(envelope, 'appId') ?? findNestedValue(envelope, 'app_id');
        return typeof appId === 'string' && appId.length > 0 ? appId : undefined;
      } catch {
        return undefined;
      }
    },
  };
}
