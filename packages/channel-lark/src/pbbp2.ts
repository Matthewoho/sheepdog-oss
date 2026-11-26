/**
 * @experimental Minimal native proto2 wire codec for Feishu/Lark `pbbp2.Frame`.
 *
 * Schema (`pbbp2.proto`, proto2):
 *   message Header { required string key = 1; required string value = 2; }
 *   message Frame {
 *     required uint64 SeqID = 1;
 *     required uint64 LogID = 2;
 *     required int32 service = 3;
 *     required int32 method = 4;        // 0 = CONTROL, 1 = DATA
 *     repeated Header headers = 5;
 *     optional string payload_encoding = 6;
 *     optional string payload_type = 7;
 *     optional bytes payload = 8;
 *     optional string LogIDNew = 9;
 *   }
 *
 * Proto2 compliance invariants:
 * - Required fields 1..4 are ALWAYS serialized on the wire even when their value is 0 / 0n.
 * - `SeqID` and `LogID` use full unsigned 64-bit `bigint` (no Number 53-bit truncation).
 * - Negative `int32` values encode as 10-byte two's-complement 64-bit varints per protobuf spec.
 * - Unknown fields are skipped cleanly by wire type (0, 1, 2, 5).
 */

export const PBBP2_METHOD_CONTROL = 0;
export const PBBP2_METHOD_DATA = 1;

export interface Pbbp2Header {
  readonly key: string;
  readonly value: string;
}

export interface Pbbp2Frame {
  readonly seqId: bigint;
  readonly logId: bigint;
  readonly service: number;
  readonly method: number;
  readonly headers: readonly Pbbp2Header[];
  readonly payloadEncoding?: string;
  readonly payloadType?: string;
  readonly payload?: Uint8Array;
  readonly logIdNew?: string;
}

function encodeVarintBytes(value: bigint): number[] {
  if (value < 0n || value > 0xffffffffffffffffn) {
    throw new RangeError(`Varint out of uint64 range: ${value.toString()}`);
  }
  const out: number[] = [];
  let v = value;
  while (v >= 0x80n) {
    out.push(Number((v & 0x7fn) | 0x80n));
    v >>= 7n;
  }
  out.push(Number(v));
  return out;
}

function encodeInt32VarintBytes(n: number): number[] {
  if (!Number.isSafeInteger(n) || n < -2147483648 || n > 2147483647) {
    throw new RangeError(`int32 out of range: ${String(n)}`);
  }
  // Negative int32 MUST be sign-extended to 64-bit two's-complement (10-byte varint).
  const u64 = BigInt.asUintN(64, BigInt(n));
  return encodeVarintBytes(u64);
}

function encodeTag(fieldNumber: number, wireType: number): number[] {
  return encodeVarintBytes(BigInt((fieldNumber << 3) | wireType));
}

function encodeLengthDelimited(fieldNumber: number, payload: Uint8Array): Uint8Array {
  const tag = encodeTag(fieldNumber, 2);
  const len = encodeVarintBytes(BigInt(payload.byteLength));
  const out = new Uint8Array(tag.length + len.length + payload.byteLength);
  out.set(tag, 0);
  out.set(len, tag.length);
  out.set(payload, tag.length + len.length);
  return out;
}

function encodeStringField(fieldNumber: number, text: string): Uint8Array {
  return encodeLengthDelimited(fieldNumber, Buffer.from(text, 'utf8'));
}

function encodeHeaderSubmessage(header: Pbbp2Header): Uint8Array {
  const keyPart = encodeStringField(1, header.key);
  const valPart = encodeStringField(2, header.value);
  const out = new Uint8Array(keyPart.byteLength + valPart.byteLength);
  out.set(keyPart, 0);
  out.set(valPart, keyPart.byteLength);
  return out;
}

export function encodePbbp2Frame(frame: Pbbp2Frame): Uint8Array {
  const chunks: Uint8Array[] = [];

  // Required proto2 fields 1..4 MUST ALWAYS be written even when 0 / 0n!
  chunks.push(Uint8Array.from([...encodeTag(1, 0), ...encodeVarintBytes(frame.seqId)]));
  chunks.push(Uint8Array.from([...encodeTag(2, 0), ...encodeVarintBytes(frame.logId)]));
  chunks.push(Uint8Array.from([...encodeTag(3, 0), ...encodeInt32VarintBytes(frame.service)]));
  chunks.push(Uint8Array.from([...encodeTag(4, 0), ...encodeInt32VarintBytes(frame.method)]));

  for (const h of frame.headers) {
    chunks.push(encodeLengthDelimited(5, encodeHeaderSubmessage(h)));
  }
  if (frame.payloadEncoding !== undefined) {
    chunks.push(encodeStringField(6, frame.payloadEncoding));
  }
  if (frame.payloadType !== undefined) {
    chunks.push(encodeStringField(7, frame.payloadType));
  }
  if (frame.payload !== undefined) {
    chunks.push(encodeLengthDelimited(8, frame.payload));
  }
  if (frame.logIdNew !== undefined) {
    chunks.push(encodeStringField(9, frame.logIdNew));
  }

  let total = 0;
  for (const c of chunks) total += c.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

interface Cursor {
  readonly buf: Uint8Array;
  pos: number;
}

function readVarint(cur: Cursor): bigint {
  let result = 0n;
  let shift = 0n;
  for (let i = 0; i < 10; i += 1) {
    if (cur.pos >= cur.buf.byteLength) {
      throw new Error('pbbp2: truncated varint');
    }
    const byte = cur.buf[cur.pos];
    if (byte === undefined) {
      throw new Error('pbbp2: unexpected EOF');
    }
    cur.pos += 1;
    result |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) {
      return result;
    }
    shift += 7n;
  }
  throw new Error('pbbp2: varint exceeds 10 bytes');
}

function readBytes(cur: Cursor, len: number): Uint8Array {
  if (!Number.isSafeInteger(len) || len < 0 || cur.pos + len > cur.buf.byteLength) {
    throw new Error(`pbbp2: length-delimited field exceeds buffer (${String(len)})`);
  }
  const slice = cur.buf.subarray(cur.pos, cur.pos + len);
  cur.pos += len;
  return slice;
}

function skipUnknownField(cur: Cursor, wireType: number): void {
  if (wireType === 0) {
    readVarint(cur);
    return;
  }
  if (wireType === 1) {
    readBytes(cur, 8);
    return;
  }
  if (wireType === 2) {
    const len = Number(readVarint(cur));
    readBytes(cur, len);
    return;
  }
  if (wireType === 5) {
    readBytes(cur, 4);
    return;
  }
  throw new Error(`pbbp2: unsupported wire type ${String(wireType)}`);
}

function decodeHeaderSubmessage(raw: Uint8Array): Pbbp2Header {
  const cur: Cursor = { buf: raw, pos: 0 };
  let key: string | undefined;
  let value: string | undefined;
  while (cur.pos < cur.buf.byteLength) {
    const tag = readVarint(cur);
    const fieldNumber = Number(tag >> 3n);
    const wireType = Number(tag & 0x7n);
    if (fieldNumber === 1 && wireType === 2) {
      const len = Number(readVarint(cur));
      key = Buffer.from(readBytes(cur, len)).toString('utf8');
    } else if (fieldNumber === 2 && wireType === 2) {
      const len = Number(readVarint(cur));
      value = Buffer.from(readBytes(cur, len)).toString('utf8');
    } else {
      skipUnknownField(cur, wireType);
    }
  }
  if (key === undefined || value === undefined) {
    throw new Error('pbbp2: Header missing required key or value');
  }
  return { key, value };
}

export function decodePbbp2Frame(raw: Uint8Array): Pbbp2Frame {
  const cur: Cursor = { buf: raw, pos: 0 };
  let seqId: bigint | undefined;
  let logId: bigint | undefined;
  let service: number | undefined;
  let method: number | undefined;
  const headers: Pbbp2Header[] = [];
  let payloadEncoding: string | undefined;
  let payloadType: string | undefined;
  let payload: Uint8Array | undefined;
  let logIdNew: string | undefined;

  while (cur.pos < cur.buf.byteLength) {
    const tag = readVarint(cur);
    const fieldNumber = Number(tag >> 3n);
    const wireType = Number(tag & 0x7n);

    if (fieldNumber === 1 && wireType === 0) {
      seqId = readVarint(cur);
    } else if (fieldNumber === 2 && wireType === 0) {
      logId = readVarint(cur);
    } else if (fieldNumber === 3 && wireType === 0) {
      service = Number(BigInt.asIntN(32, readVarint(cur)));
    } else if (fieldNumber === 4 && wireType === 0) {
      method = Number(BigInt.asIntN(32, readVarint(cur)));
    } else if (fieldNumber === 5 && wireType === 2) {
      const len = Number(readVarint(cur));
      headers.push(decodeHeaderSubmessage(readBytes(cur, len)));
    } else if (fieldNumber === 6 && wireType === 2) {
      const len = Number(readVarint(cur));
      payloadEncoding = Buffer.from(readBytes(cur, len)).toString('utf8');
    } else if (fieldNumber === 7 && wireType === 2) {
      const len = Number(readVarint(cur));
      payloadType = Buffer.from(readBytes(cur, len)).toString('utf8');
    } else if (fieldNumber === 8 && wireType === 2) {
      const len = Number(readVarint(cur));
      payload = Uint8Array.from(readBytes(cur, len));
    } else if (fieldNumber === 9 && wireType === 2) {
      const len = Number(readVarint(cur));
      logIdNew = Buffer.from(readBytes(cur, len)).toString('utf8');
    } else {
      skipUnknownField(cur, wireType);
    }
  }

  if (seqId === undefined || logId === undefined || service === undefined || method === undefined) {
    throw new Error('pbbp2: Frame missing one or more proto2 required fields (SeqID, LogID, service, method)');
  }

  return {
    seqId,
    logId,
    service,
    method,
    headers,
    ...(payloadEncoding !== undefined ? { payloadEncoding } : {}),
    ...(payloadType !== undefined ? { payloadType } : {}),
    ...(payload !== undefined ? { payload } : {}),
    ...(logIdNew !== undefined ? { logIdNew } : {}),
  };
}

export function getPbbp2Header(frame: Pbbp2Frame, key: string): string | undefined {
  for (const h of frame.headers) {
    if (h.key === key) return h.value;
  }
  return undefined;
}

export function buildPbbp2PingFrame(serviceId: number, seqId: bigint = 0n): Uint8Array {
  return encodePbbp2Frame({
    seqId,
    logId: 0n,
    service: serviceId,
    method: PBBP2_METHOD_CONTROL,
    headers: [{ key: 'type', value: 'ping' }],
  });
}

/**
 * Builds the Lark WS ACK response frame for a DATA frame.
 * Lark requires `payload` JSON `{ code: 200, headers: {}, data: "<base64 JSON>" }`.
 */
export function buildPbbp2AckFrame(
  requestFrame: Pbbp2Frame,
  responseData: Record<string, unknown>,
  bizRtMs: number = 1,
): Uint8Array {
  const dataB64 = Buffer.from(JSON.stringify(responseData), 'utf8').toString('base64');
  const envelope = JSON.stringify({
    code: 200,
    headers: {},
    data: dataB64,
  });
  return encodePbbp2Frame({
    seqId: requestFrame.seqId,
    logId: requestFrame.logId,
    service: requestFrame.service,
    method: requestFrame.method,
    headers: [
      ...requestFrame.headers,
      { key: 'biz_rt', value: String(Math.max(0, Math.round(bizRtMs))) },
    ],
    payload: Buffer.from(envelope, 'utf8'),
  });
}

interface FragmentBucket {
  readonly sum: number;
  readonly createdAt: number;
  readonly parts: Map<number, Uint8Array>;
  totalBytes: number;
}

export const DEFAULT_FRAGMENT_MAX_AGE_MS = 15_000;
export const DEFAULT_FRAGMENT_MAX_BYTES = 2 * 1024 * 1024;

/**
 * Reassembles multi-frame `pbbp2` payloads (`message_id`, `sum`, `seq`) with strict TTL
 * and total byte bounds to prevent memory exhaustion on incomplete fragments.
 */
export class Pbbp2FragmentAssembler {
  private readonly buckets = new Map<string, FragmentBucket>();
  private readonly maxAgeMs: number;
  private readonly maxTotalBytes: number;
  private currentTotalBytes = 0;

  constructor(opts?: { readonly maxAgeMs?: number; readonly maxTotalBytes?: number }) {
    this.maxAgeMs = opts?.maxAgeMs ?? DEFAULT_FRAGMENT_MAX_AGE_MS;
    this.maxTotalBytes = opts?.maxTotalBytes ?? DEFAULT_FRAGMENT_MAX_BYTES;
  }

  private evictExpired(now: number): void {
    for (const [id, bucket] of this.buckets.entries()) {
      if (now - bucket.createdAt > this.maxAgeMs) {
        this.currentTotalBytes -= bucket.totalBytes;
        this.buckets.delete(id);
      }
    }
  }

  /**
   * Feeds a DATA frame; returns the complete payload once all `sum` fragments arrive,
   * or `null` while awaiting remaining fragments.
   */
  feed(frame: Pbbp2Frame, now: number = Date.now()): Uint8Array | null {
    this.evictExpired(now);
    const payload = frame.payload ?? new Uint8Array(0);
    const sumRaw = getPbbp2Header(frame, 'sum');
    const seqRaw = getPbbp2Header(frame, 'seq');
    const msgId = getPbbp2Header(frame, 'message_id');

    const sum = sumRaw !== undefined && /^\d+$/.test(sumRaw) ? Number(sumRaw) : 1;
    const seq = seqRaw !== undefined && /^\d+$/.test(seqRaw) ? Number(seqRaw) : 0;

    if (sum <= 1 || msgId === undefined || msgId.length === 0) {
      return payload;
    }
    if (!Number.isSafeInteger(sum) || sum > 256 || !Number.isSafeInteger(seq) || seq < 0 || seq >= sum) {
      throw new Error(`pbbp2: invalid fragment bounds sum=${String(sum)} seq=${String(seq)}`);
    }

    let bucket = this.buckets.get(msgId);
    if (bucket === undefined) {
      bucket = { sum, createdAt: now, parts: new Map(), totalBytes: 0 };
      this.buckets.set(msgId, bucket);
    } else if (bucket.sum !== sum) {
      throw new Error(`pbbp2: conflicting fragment sum for message_id=${msgId}`);
    }

    const existing = bucket.parts.get(seq);
    const deltaBytes = payload.byteLength - (existing?.byteLength ?? 0);
    if (this.currentTotalBytes + deltaBytes > this.maxTotalBytes) {
      this.currentTotalBytes -= bucket.totalBytes;
      this.buckets.delete(msgId);
      throw new Error(`pbbp2: fragment assembler exceeded ${String(this.maxTotalBytes)}-byte cap`);
    }

    bucket.parts.set(seq, payload);
    bucket.totalBytes += deltaBytes;
    this.currentTotalBytes += deltaBytes;

    if (bucket.parts.size < sum) {
      return null;
    }

    const assembled = new Uint8Array(bucket.totalBytes);
    let offset = 0;
    for (let i = 0; i < sum; i += 1) {
      const part = bucket.parts.get(i);
      if (part === undefined) {
        return null;
      }
      assembled.set(part, offset);
      offset += part.byteLength;
    }
    this.currentTotalBytes -= bucket.totalBytes;
    this.buckets.delete(msgId);
    return assembled;
  }

  get bufferedBytes(): number {
    return this.currentTotalBytes;
  }
}
