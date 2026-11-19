const MAX_DEFAULT_LINE_BYTES = 16 * 1024 * 1024;
const OVERSIZE_HEAD_BYTES = 512;

export type NdjsonFrame =
  | { readonly kind: 'line'; readonly line: string }
  | { readonly kind: 'oversize'; readonly head: string; readonly byteLength: number };

/** Extracts a JSON `"id"` field from the leading bytes of an oversized NDJSON frame. */
export function extractRequestIdFromHead(head: string): string {
  const match = /^\s*\{\s*(?:[^}]*?,\s*)?"id"\s*:\s*("(?:[^"\\]|\\.)*")/.exec(head);
  if (match?.[1] === undefined) {
    return 'unknown';
  }
  try {
    const parsed: unknown = JSON.parse(match[1]);
    return typeof parsed === 'string' && parsed.trim().length > 0 ? parsed : 'unknown';
  } catch {
    return 'unknown';
  }
}

/** Stateful newline-delimited UTF-8 frame decoder safe across arbitrary TCP/Unix chunks. */
export class NdjsonLineReader {
  private buffer: Buffer = Buffer.alloc(0);
  private readonly maxLineBytes: number;
  private skippingOversize = false;
  private oversizeHead = '';
  private oversizeBytes = 0;

  constructor(maxLineBytes: number = MAX_DEFAULT_LINE_BYTES) {
    this.maxLineBytes = maxLineBytes;
  }

  /** Appends incoming bytes and returns complete lines or bounded-memory oversize markers. */
  pushFrames(chunk: Buffer | string): NdjsonFrame[] {
    const incoming = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
    const frames: NdjsonFrame[] = [];
    let cursor = 0;

    while (cursor < incoming.byteLength) {
      if (this.skippingOversize) {
        const nlIdx = incoming.indexOf(0x0a, cursor);
        if (nlIdx === -1) {
          this.oversizeBytes += incoming.byteLength - cursor;
          cursor = incoming.byteLength;
          break;
        }
        const segmentLen = nlIdx - cursor;
        const totalLen = this.oversizeBytes + segmentLen;
        const head = this.oversizeHead;
        this.skippingOversize = false;
        this.oversizeHead = '';
        this.oversizeBytes = 0;
        frames.push({ kind: 'oversize', head, byteLength: totalLen });
        cursor = nlIdx + 1;
        continue;
      }

      const remaining = cursor === 0 ? incoming : incoming.subarray(cursor);
      this.buffer = this.buffer.byteLength === 0 ? remaining : Buffer.concat([this.buffer, remaining]);
      cursor = incoming.byteLength;

      let offset = 0;
      while (offset < this.buffer.byteLength) {
        const newlineIdx = this.buffer.indexOf(0x0a, offset);
        if (newlineIdx === -1) {
          break;
        }
        let endIdx = newlineIdx;
        if (endIdx > offset && this.buffer[endIdx - 1] === 0x0d) {
          endIdx -= 1;
        }
        const lineLen = endIdx - offset;
        if (lineLen > this.maxLineBytes) {
          const head = this.buffer
            .subarray(offset, Math.min(endIdx, offset + OVERSIZE_HEAD_BYTES))
            .toString('utf8');
          frames.push({ kind: 'oversize', head, byteLength: lineLen });
        } else {
          frames.push({
            kind: 'line',
            line: this.buffer.subarray(offset, endIdx).toString('utf8'),
          });
        }
        offset = newlineIdx + 1;
      }

      if (offset > 0) {
        this.buffer =
          offset >= this.buffer.byteLength
            ? Buffer.alloc(0)
            : Buffer.from(this.buffer.subarray(offset));
      }

      if (this.buffer.byteLength > this.maxLineBytes) {
        this.oversizeHead = this.buffer
          .subarray(0, Math.min(this.buffer.byteLength, OVERSIZE_HEAD_BYTES))
          .toString('utf8');
        this.oversizeBytes = this.buffer.byteLength;
        this.buffer = Buffer.alloc(0);
        this.skippingOversize = true;
      }
    }

    return frames;
  }

  /** Appends incoming bytes and returns all complete newline-terminated lines, throwing if oversized. */
  push(chunk: Buffer | string): string[] {
    const frames = this.pushFrames(chunk);
    const lines: string[] = [];
    for (const frame of frames) {
      if (frame.kind === 'oversize') {
        throw new Error(`NDJSON frame exceeds maximum size of ${String(this.maxLineBytes)} bytes`);
      }
      lines.push(frame.line);
    }
    return lines;
  }

  /** Returns true if partial un-terminated bytes remain in the buffer. */
  hasPendingBytes(): boolean {
    return this.buffer.byteLength > 0 || this.skippingOversize;
  }
}
