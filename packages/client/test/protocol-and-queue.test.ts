import { createHmac } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  IpcRequestSchema,
  MAX_IPC_REQUEST_BYTES,
  NdjsonLineReader,
  PrincipalSchema,
  QueueFileSchema,
  SubmittedCommandEnvelopeSchema,
  computeQueueHmac,
  constantTimeTokenEquals,
  enqueueCommandToDisk,
  extractRawCommandSlice,
  extractRequestIdFromHead,
  findPrincipalForToken,
  hasDuplicateJsonKeys,
  parsePrincipal,
  validateSocketPath,
  verifyQueueHmacWithTokens,
} from '../src/index.js';

const createdDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'sd2-cli-'));
  createdDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('@sheepdog/client protocol, JSON slice, HMAC, and offline queue format', () => {
  it('validates principal formats and rejects invalid ones', () => {
    expect(PrincipalSchema.safeParse('party:alice').success).toBe(true);
    expect(PrincipalSchema.safeParse('system:cli').success).toBe(true);
    expect(parsePrincipal('party:alice')).toEqual({ kind: 'party', partyId: 'alice' });
    expect(parsePrincipal('system:daemon-1')).toEqual({ kind: 'system', name: 'daemon-1' });

    for (const bad of ['', '   ', 'party:', 'party:   ', 'party:system', 'system:', 'system:  ', 'alice']) {
      expect(PrincipalSchema.safeParse(bad).success).toBe(false);
    }
  });

  it('rejects caller-supplied at and missing payload in SubmittedCommandEnvelopeSchema', () => {
    expect(
      SubmittedCommandEnvelopeSchema.safeParse({
        id: 'c1',
        type: 'item.open',
        actor: 'alice',
        payload: { itemId: 'i1', title: 'hi' },
      }).success,
    ).toBe(true);

    expect(
      SubmittedCommandEnvelopeSchema.safeParse({
        id: 'c1',
        type: 'item.open',
        actor: 'alice',
        at: 123,
        payload: {},
      }).success,
    ).toBe(false);

    expect(
      SubmittedCommandEnvelopeSchema.safeParse({
        id: 'c1',
        type: 'item.open',
        actor: 'alice',
      }).success,
    ).toBe(false);
  });

  it('compares tokens in constant time', () => {
    expect(constantTimeTokenEquals('secret-token-1', 'secret-token-1')).toBe(true);
    expect(constantTimeTokenEquals('secret-token-1', 'secret-token-2')).toBe(false);
    expect(constantTimeTokenEquals('short', 'much-longer-token')).toBe(false);

    const tokens = [
      { token: 'tok-a', principal: 'party:alice' },
      { token: 'tok-b', principal: 'system:adapter' },
    ];
    expect(findPrincipalForToken(tokens, 'tok-b')).toBe('system:adapter');
    expect(findPrincipalForToken(tokens, 'tok-c')).toBeNull();
  });

  it('extracts exact params.command raw bytes without re-serialization and rejects duplicate keys', () => {
    const rawCmd = '{  "payload" : {"title":"hello \\"world\\""}, "actor":"alice", "type":"item.open", "id":"c1" }';
    const line = `{"id":"r1","method":"submit","params":{"command":${rawCmd}}}`;
    const slice = extractRawCommandSlice(line);
    expect(slice).toEqual({ ok: true, rawCommandText: rawCmd });

    const dupLine = '{"id":"r1","method":"submit","params":{"command":{"id":"1","id":"2"}}}';
    expect(extractRawCommandSlice(dupLine).ok).toBe(false);
    expect(hasDuplicateJsonKeys('{"a":1,"a":2}')).toBe(true);
    expect(hasDuplicateJsonKeys('{"a":1,"b":{"x":1,"x":2}}')).toBe(true);
    expect(hasDuplicateJsonKeys('{"a":1,"b":{"x":1,"y":2}}')).toBe(false);
  });

  it('validates Unix socket path length against platform limit without truncating', () => {
    const okDarwin = `/${'a'.repeat(102)}`; // 103 bytes
    expect(() => validateSocketPath(okDarwin, 'darwin')).not.toThrow();

    const tooLongDarwin = `/${'a'.repeat(103)}`; // 104 bytes
    expect(() => validateSocketPath(tooLongDarwin, 'darwin')).toThrow(/103 bytes/);

    const okLinux = `/${'a'.repeat(106)}`; // 107 bytes
    expect(() => validateSocketPath(okLinux, 'linux')).not.toThrow();

    const tooLongLinux = `/${'a'.repeat(107)}`; // 108 bytes
    expect(() => validateSocketPath(tooLongLinux, 'linux')).toThrow(/107 bytes/);
  });

  it('frames NDJSON lines across arbitrary chunk splits', () => {
    const reader = new NdjsonLineReader();
    const buf = Buffer.from('{"a":1}\r\n{"emoji":"🐶"}\n{"partial":', 'utf8');
    const lines: string[] = [];
    for (let i = 0; i < buf.byteLength; i += 3) {
      lines.push(...reader.push(buf.subarray(i, i + 3)));
    }
    expect(lines).toEqual(['{"a":1}', '{"emoji":"🐶"}']);
    expect(reader.hasPendingBytes()).toBe(true);
    expect(reader.push(Buffer.from('true}\n', 'utf8'))).toEqual(['{"partial":true}']);
    expect(reader.hasPendingBytes()).toBe(false);
  });

  it('writes 0600 queue files without raw token and verifies HMAC cleanly', () => {
    const dataDir = makeTempDir();
    const aliceCred = 'alice-cred-test-01';
    const rawCmd = '{"id":"q1","type":"item.open","actor":"alice","payload":{"itemId":"i1"}}';

    const res = enqueueCommandToDisk({
      dataDir,
      token: aliceCred,
      commandId: 'q1',
      rawCommandText: rawCmd,
      queuedAt: 123456,
    });
    expect(res).toEqual({ queued: true, id: 'q1' });

    const queueDir = join(dataDir, 'queue');
    expect(statSync(dataDir).mode & 0o777).toBe(0o700);
    expect(statSync(queueDir).mode & 0o777).toBe(0o700);

    const files = readdirSync(queueDir);
    expect(files.length).toBe(1);
    const filePath = join(queueDir, files[0] ?? '');
    expect(statSync(filePath).mode & 0o777).toBe(0o600);

    const content = readFileSync(filePath, 'utf8');
    expect(content).not.toContain(aliceCred);

    const parsedQueue = QueueFileSchema.parse(JSON.parse(content));
    const tokens = [
      { token: 'wrong-token', principal: 'party:bob' },
      { token: aliceCred, principal: 'party:alice' },
    ];
    expect(verifyQueueHmacWithTokens(parsedQueue, tokens)).toBe('party:alice');

    const tampered = {
      ...parsedQueue,
      hmac: computeQueueHmac('revoked-or-forged-token', Buffer.from(rawCmd, 'utf8'), 123456),
    };
    expect(verifyQueueHmacWithTokens(tampered, tokens)).toBeNull();

    // Independent spec §5 byte-order check: HMAC-SHA256(token, uint64BE(queuedAt) || rawCommandBytes)
    const tsBuf = Buffer.alloc(8);
    tsBuf.writeBigUInt64BE(BigInt(123456), 0);
    const expectedOrderHex = createHmac('sha256', Buffer.from(aliceCred, 'utf8'))
      .update(tsBuf)
      .update(Buffer.from(rawCmd, 'utf8'))
      .digest('hex');
    const reversedOrderHex = createHmac('sha256', Buffer.from(aliceCred, 'utf8'))
      .update(Buffer.from(rawCmd, 'utf8'))
      .update(tsBuf)
      .digest('hex');
    expect(parsedQueue.hmac).toBe(expectedOrderHex);
    expect(parsedQueue.hmac).not.toBe(reversedOrderHex);
  });

  it('validates signal.* IPC schemas, slices signal.ingest command bytes, and bounds oversized NDJSON frames', () => {
    expect(
      IpcRequestSchema.safeParse({
        id: 'r-ing',
        method: 'signal.ingest',
        params: {
          command: { id: 'sig:1:rec', type: 'signal.record', actor: 'system', payload: {} },
          body: 'hello',
        },
      }).success,
    ).toBe(true);
    expect(
      IpcRequestSchema.safeParse({
        id: 'r-ing-extra',
        method: 'signal.ingest',
        params: {
          command: { id: 'sig:1:rec', type: 'signal.record', actor: 'system', payload: {} },
          body: 'hello',
          extra: 1,
        },
      }).success,
    ).toBe(false);
    expect(
      IpcRequestSchema.safeParse({
        id: 'r-get',
        method: 'signal.get',
        params: { signalId: 'v1ledger:om_1' },
      }).success,
    ).toBe(true);
    expect(
      IpcRequestSchema.safeParse({
        id: 'r-body',
        method: 'signal.body',
        params: { signalId: 'v1ledger:om_1', rev: 2 },
      }).success,
    ).toBe(true);

    const rawCmd = '{"id":"sig:1:rec","type":"signal.record","actor":"system","payload":{}}';
    const ingestLine = `{"id":"r1","method":"signal.ingest","params":{"command":${rawCmd},"body":"hello \\"world\\""}}`;
    expect(extractRawCommandSlice(ingestLine)).toEqual({ ok: true, rawCommandText: rawCmd });

    const reader = new NdjsonLineReader(64);
    const bigLine = `{"id":"req-big","method":"signal.ingest","params":{"body":"${'x'.repeat(120)}"}}\n{"id":"req-ok","method":"health","params":{}}\n`;
    const frames = reader.pushFrames(Buffer.from(bigLine.slice(0, 40), 'utf8'));
    expect(frames).toEqual([]);
    const frames2 = reader.pushFrames(Buffer.from(bigLine.slice(40), 'utf8'));
    expect(frames2.length).toBe(2);
    expect(frames2[0]).toMatchObject({ kind: 'oversize' });
    if (frames2[0]?.kind === 'oversize') {
      expect(extractRequestIdFromHead(frames2[0].head)).toBe('req-big');
    }
    expect(frames2[1]).toEqual({
      kind: 'line',
      line: '{"id":"req-ok","method":"health","params":{}}',
    });
    expect(MAX_IPC_REQUEST_BYTES).toBe(2 * 1024 * 1024);
  });
});
