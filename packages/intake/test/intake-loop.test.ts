import { createHash, randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { MAX_IPC_REQUEST_BYTES, NdjsonLineReader } from '@sheepdog/client';
import {
  EMPTY_BODY_SHA256,
  EventSchema,
  type Event,
  type SignalSkeleton,
} from '@sheepdog/kernel';
import {
  FatalSourceContractError,
  generateReconciliationReport,
  getDefaultCursorPath,
  prepareUpsertBody,
  runIntake,
  runIntakeCli,
  saveCursorFile,
  type Cursor,
  type SourceAdapter,
  type SourceRecord,
} from '../src/index.js';

interface MockStoredSignal {
  rev: number;
  redacted: boolean;
  sentAt: number;
  bodyHash: string;
  body: string;
}

interface MockStoredCommand {
  readonly bodyHash: string;
  readonly outcome: 'accepted' | 'rejected';
  readonly events: readonly Event[];
  readonly at: number;
  readonly firstSeq?: number;
  readonly lastSeq?: number;
}

interface MockDaemonController {
  readonly sockPath: string;
  readonly signals: Map<string, MockStoredSignal>;
  readonly commands: Map<string, MockStoredCommand>;
  readonly events: Array<{ readonly seq: number; readonly event: Event }>;
  shuttingDown: boolean;
  start(): Promise<void>;
  stop(): Promise<void>;
}

function sha256(text: string): string {
  return createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex');
}

function asStr(val: unknown): string {
  return typeof val === 'string' ? val : '';
}

function createMockDaemon(dataDir: string, validToken: string): MockDaemonController {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const sockPath = join(dataDir, 'sock');
  const signals = new Map<string, MockStoredSignal>();
  const commands = new Map<string, MockStoredCommand>();
  const events: Array<{ readonly seq: number; readonly event: Event }> = [];
  let server: Server | null = null;
  let seqCounter = 0;
  let atCounter = 1_700_000_000_000;

  const ctrl: MockDaemonController = {
    sockPath,
    signals,
    commands,
    events,
    shuttingDown: false,
    async start(): Promise<void> {
      if (existsSync(sockPath)) {
        rmSync(sockPath, { force: true });
      }
      server = createServer((socket: Socket) => {
        const reader = new NdjsonLineReader(MAX_IPC_REQUEST_BYTES);
        let authed = false;
        socket.on('data', (chunk: Buffer) => {
          const frames = reader.pushFrames(chunk);
          for (const frame of frames) {
            if (frame.kind === 'oversize') {
              socket.write(
                `${JSON.stringify({ id: 'unknown', ok: false, error: { code: 'bad_request', message: 'frame exceeds 2 MiB' } })}\n`,
              );
              continue;
            }
            if (frame.line.trim().length === 0) {
              continue;
            }
            const req = JSON.parse(frame.line) as {
              id: string;
              method: string;
              params: Record<string, unknown>;
            };
            if (ctrl.shuttingDown) {
              socket.write(
                `${JSON.stringify({ id: req.id, ok: false, error: { code: 'shutting_down', message: 'shutting down' } })}\n`,
              );
              continue;
            }
            if (req.method === 'hello') {
              if (req.params.token === validToken) {
                authed = true;
                socket.write(
                  `${JSON.stringify({ id: req.id, ok: true, result: { principal: 'system:intake-test' } })}\n`,
                );
              } else {
                socket.write(
                  `${JSON.stringify({ id: req.id, ok: false, error: { code: 'unauthenticated', message: 'bad token' } })}\n`,
                );
              }
              continue;
            }
            if (!authed) {
              socket.write(
                `${JSON.stringify({ id: req.id, ok: false, error: { code: 'unauthenticated', message: 'need hello' } })}\n`,
              );
              continue;
            }

            if (req.method === 'signal.get') {
              const signalId = asStr(req.params.signalId);
              const sig = signals.get(signalId);
              if (sig === undefined) {
                socket.write(
                  `${JSON.stringify({ id: req.id, ok: false, error: { code: 'not_found', message: 'not found' } })}\n`,
                );
              } else {
                socket.write(
                  `${JSON.stringify({
                    id: req.id,
                    ok: true,
                    result: {
                      signal: {
                        rev: sig.rev,
                        redacted: sig.redacted,
                        sentAt: sig.sentAt,
                        bodyHash: sig.bodyHash,
                        bodyAvailable: !sig.redacted,
                      },
                      seq: seqCounter,
                    },
                  })}\n`,
                );
              }
              continue;
            }

            if (req.method === 'command.result') {
              const cmdId = asStr(req.params.id);
              const cmd = commands.get(cmdId);
              if (cmd === undefined) {
                socket.write(
                  `${JSON.stringify({ id: req.id, ok: false, error: { code: 'not_found', message: 'not found' } })}\n`,
                );
              } else {
                socket.write(
                  `${JSON.stringify({
                    id: req.id,
                    ok: true,
                    result: {
                      outcome: cmd.outcome,
                      events: cmd.events,
                      ...(cmd.firstSeq !== undefined ? { firstSeq: cmd.firstSeq, lastSeq: cmd.lastSeq } : {}),
                      at: cmd.at,
                    },
                  })}\n`,
                );
              }
              continue;
            }

            if (req.method === 'events.read') {
              const afterSeq = Number(req.params.afterSeq ?? 0);
              const limit = Number(req.params.limit ?? 100);
              const slice = events.filter((e) => e.seq > afterSeq).slice(0, limit);
              socket.write(
                `${JSON.stringify({ id: req.id, ok: true, result: { events: slice, lastSeq: seqCounter } })}\n`,
              );
              continue;
            }

            if (req.method === 'signal.ingest') {
              const cmd = req.params.command as {
                id: string;
                type: string;
                actor: string;
                expectedRev?: unknown;
                payload: Record<string, unknown>;
              };
              const body = typeof req.params.body === 'string' ? req.params.body : '';
              const actualBuf = Buffer.from(body, 'utf8');
              const actualHash = sha256(body);
              const rawCmdHash = sha256(JSON.stringify(cmd));

              const dedup = commands.get(cmd.id);
              if (dedup !== undefined) {
                if (dedup.bodyHash !== rawCmdHash) {
                  socket.write(
                    `${JSON.stringify({ id: req.id, ok: false, error: { code: 'duplicate_id_mismatch', message: 'mismatch' } })}\n`,
                  );
                } else {
                  socket.write(
                    `${JSON.stringify({
                      id: req.id,
                      ok: true,
                      result: {
                        outcome: 'accepted',
                        events: dedup.events,
                        ...(dedup.firstSeq !== undefined ? { firstSeq: dedup.firstSeq, lastSeq: dedup.lastSeq } : {}),
                        at: dedup.at,
                      },
                    })}\n`,
                  );
                }
                continue;
              }

              if (cmd.type === 'signal.record') {
                const skel = cmd.payload.skeleton as SignalSkeleton;
                if (skel.bodyHash !== actualHash || skel.bodyBytes !== actualBuf.byteLength) {
                  socket.write(
                    `${JSON.stringify({ id: req.id, ok: false, error: { code: 'bad_request', message: 'hash mismatch' } })}\n`,
                  );
                  continue;
                }
                if (signals.has(skel.signalId)) {
                  socket.write(
                    `${JSON.stringify({
                      id: req.id,
                      ok: true,
                      result: {
                        outcome: 'rejected',
                        rejection: { code: 'already_exists', message: 'exists' },
                        at: ++atCounter,
                      },
                    })}\n`,
                  );
                  continue;
                }
                atCounter += 1;
                seqCounter += 1;
                signals.set(skel.signalId, {
                  rev: 1,
                  redacted: false,
                  sentAt: skel.sentAt,
                  bodyHash: skel.bodyHash,
                  body,
                });
                const ev: Event = EventSchema.parse({
                  type: 'signal.recorded',
                  v: 1,
                  at: atCounter,
                  causedBy: cmd.id,
                  actor: cmd.actor,
                  payload: { skeleton: skel },
                });
                events.push({ seq: seqCounter, event: ev });
                commands.set(cmd.id, {
                  bodyHash: rawCmdHash,
                  outcome: 'accepted',
                  events: [ev],
                  at: atCounter,
                  firstSeq: seqCounter,
                  lastSeq: seqCounter,
                });
                socket.write(
                  `${JSON.stringify({
                    id: req.id,
                    ok: true,
                    result: {
                      outcome: 'accepted',
                      events: [ev],
                      firstSeq: seqCounter,
                      lastSeq: seqCounter,
                      at: atCounter,
                    },
                  })}\n`,
                );
                continue;
              }

              if (cmd.type === 'signal.revise') {
                const signalId = asStr(cmd.payload.signalId);
                const bodyHash = asStr(cmd.payload.bodyHash);
                const bodyBytes = Number(cmd.payload.bodyBytes ?? -1);
                if (bodyHash !== actualHash || bodyBytes !== actualBuf.byteLength) {
                  socket.write(
                    `${JSON.stringify({ id: req.id, ok: false, error: { code: 'bad_request', message: 'hash mismatch' } })}\n`,
                  );
                  continue;
                }
                const existing = signals.get(signalId);
                if (typeof cmd.expectedRev !== 'number') {
                  socket.write(
                    `${JSON.stringify({
                      id: req.id,
                      ok: true,
                      result: {
                        outcome: 'rejected',
                        rejection: { code: 'invalid_payload', message: 'expectedRev required' },
                        at: ++atCounter,
                      },
                    })}\n`,
                  );
                  continue;
                }
                if (existing !== undefined && existing.rev !== cmd.expectedRev) {
                  socket.write(
                    `${JSON.stringify({
                      id: req.id,
                      ok: true,
                      result: {
                        outcome: 'rejected',
                        rejection: { code: 'stale', message: 'stale expectedRev' },
                        at: ++atCounter,
                      },
                    })}\n`,
                  );
                  continue;
                }
                if (existing === undefined || existing.redacted || existing.bodyHash === bodyHash) {
                  socket.write(
                    `${JSON.stringify({
                      id: req.id,
                      ok: true,
                      result: {
                        outcome: 'rejected',
                        rejection: { code: 'invalid_state', message: 'invalid' },
                        at: ++atCounter,
                      },
                    })}\n`,
                  );
                  continue;
                }
                atCounter += 1;
                seqCounter += 1;
                existing.rev += 1;
                existing.bodyHash = bodyHash;
                existing.body = body;
                const ev: Event = EventSchema.parse({
                  type: 'signal.revised',
                  v: 1,
                  at: atCounter,
                  causedBy: cmd.id,
                  actor: cmd.actor,
                  payload: { signalId, bodyHash, bodyBytes },
                });
                events.push({ seq: seqCounter, event: ev });
                commands.set(cmd.id, {
                  bodyHash: rawCmdHash,
                  outcome: 'accepted',
                  events: [ev],
                  at: atCounter,
                  firstSeq: seqCounter,
                  lastSeq: seqCounter,
                });
                socket.write(
                  `${JSON.stringify({
                    id: req.id,
                    ok: true,
                    result: {
                      outcome: 'accepted',
                      events: [ev],
                      firstSeq: seqCounter,
                      lastSeq: seqCounter,
                      at: atCounter,
                    },
                  })}\n`,
                );
                continue;
              }
            }

            if (req.method === 'submit') {
              const cmd = req.params.command as {
                id: string;
                type: string;
                actor: string;
                payload: Record<string, unknown>;
              };
              if (cmd.type === 'signal.redact') {
                const rawCmdHash = sha256(JSON.stringify(cmd));
                const dedup = commands.get(cmd.id);
                if (dedup !== undefined) {
                  socket.write(
                    `${JSON.stringify({
                      id: req.id,
                      ok: true,
                      result: {
                        outcome: 'accepted',
                        events: dedup.events,
                        firstSeq: dedup.firstSeq,
                        lastSeq: dedup.lastSeq,
                        at: dedup.at,
                      },
                    })}\n`,
                  );
                  continue;
                }
                const signalId = asStr(cmd.payload.signalId);
                const existing = signals.get(signalId);
                if (existing === undefined || existing.redacted) {
                  socket.write(
                    `${JSON.stringify({
                      id: req.id,
                      ok: true,
                      result: {
                        outcome: 'rejected',
                        rejection: { code: 'invalid_state', message: 'invalid' },
                        at: ++atCounter,
                      },
                    })}\n`,
                  );
                  continue;
                }
                atCounter += 1;
                seqCounter += 1;
                existing.redacted = true;
                existing.body = '';
                const ev: Event = EventSchema.parse({
                  type: 'signal.redacted',
                  v: 1,
                  at: atCounter,
                  causedBy: cmd.id,
                  actor: cmd.actor,
                  payload: { signalId, reason: 'recalled_at_source' },
                });
                events.push({ seq: seqCounter, event: ev });
                commands.set(cmd.id, {
                  bodyHash: rawCmdHash,
                  outcome: 'accepted',
                  events: [ev],
                  at: atCounter,
                  firstSeq: seqCounter,
                  lastSeq: seqCounter,
                });
                socket.write(
                  `${JSON.stringify({
                    id: req.id,
                    ok: true,
                    result: {
                      outcome: 'accepted',
                      events: [ev],
                      firstSeq: seqCounter,
                      lastSeq: seqCounter,
                      at: atCounter,
                    },
                  })}\n`,
                );
                continue;
              }
            }
          }
        });
      });
      await new Promise<void>((resolveListen, rejectListen) => {
        server?.once('error', rejectListen);
        server?.listen(sockPath, () => resolveListen());
      });
    },
    async stop(): Promise<void> {
      if (server !== null) {
        const s = server;
        server = null;
        await new Promise<void>((resolveClose) => s.close(() => resolveClose()));
      }
      if (existsSync(sockPath)) {
        rmSync(sockPath, { force: true });
      }
    },
  };
  return ctrl;
}

const tempDirs: string[] = [];
const mockDaemons: MockDaemonController[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'sd2-intake-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (mockDaemons.length > 0) {
    const d = mockDaemons.pop();
    if (d !== undefined) {
      await d.stop();
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

function makeBaseSkel(source: string, sourceId: string, sentAt = 1_700_000_000_000) {
  return {
    source,
    sourceId,
    channel: { id: 'oc_test_1', kind: 'group' as const },
    sender: { ref: 'ou_test_1', kind: 'human' as const },
    sentAt,
    refs: { mentions: [] },
    contentType: 'text' as const,
  };
}

describe('@sheepdog/intake follow loop, deterministic IDs, UTF-8 truncation, error backoff, and report', () => {
  it('processes upsert/revise/unseen-gone/skip with exact deterministic command IDs (Mutation #5) and UTF-8 emoji truncation', async () => {
    const dataDir = makeTempDir();
    const token = randomBytes(16).toString('hex');
    const daemon = createMockDaemon(dataDir, token);
    mockDaemons.push(daemon);
    await daemon.start();

    const oversizedBody = `${'中文🐶'.repeat(300_000)}TAIL_SHOULD_TRUNCATE`;
    const records: SourceRecord[] = [
      {
        kind: 'upsert',
        sourceId: 'om_1',
        skeleton: makeBaseSkel('mocksrc', 'om_1'),
        body: 'hello v1',
      },
      {
        kind: 'gone',
        sourceId: 'om_unseen_gone',
      },
      {
        kind: 'skip',
        sourceId: 'om_skip_1',
        reason: 'unsupported_test',
      },
      {
        kind: 'upsert',
        sourceId: 'om_big',
        skeleton: makeBaseSkel('mocksrc', 'om_big'),
        body: oversizedBody,
      },
    ];

    let pollCount = 0;
    const adapter: SourceAdapter = {
      name: 'mocksrc',
      async poll(cursor: Cursor | null) {
        await Promise.resolve();
        pollCount += 1;
        if (cursor === null) {
          return { records, next: { step: 1 }, hasMore: false };
        }
        return { records: [], next: cursor, hasMore: false };
      },
      async scanForReport() {
        await Promise.resolve();
        return { totalRows: records.length, records, badMentionsJsonCount: 2 };
      },
    };

    const stats1 = await runIntake({ dataDir, token, adapter, once: true });
    expect(pollCount).toBe(1);
    expect(stats1.recordsRecorded).toBe(3);
    expect(stats1.recordsRedacted).toBe(1);
    expect(stats1.recordsSkipped).toBe(1);
    expect(stats1.recordsTruncated).toBe(1);

    // Verify exact deterministic command IDs on events & commands table (Mutation #5)
    const evCausedBy = daemon.events.map((e) => e.event.causedBy);
    expect(evCausedBy).toContain('sig:mocksrc:om_1:rec');
    expect(evCausedBy).toContain('sig:mocksrc:om_unseen_gone:rec');
    expect(evCausedBy).toContain('sig:mocksrc:om_unseen_gone:red');
    expect(evCausedBy).toContain('sig:mocksrc:om_big:rec');
    expect(daemon.signals.get('mocksrc:om_unseen_gone')).toMatchObject({
      redacted: true,
      bodyHash: EMPTY_BODY_SHA256,
    });

    // Truncated body must be valid UTF-8 without lone surrogates / replacement chars and <= 2 MiB
    const storedBig = daemon.signals.get('mocksrc:om_big');
    expect(storedBig).toBeDefined();
    expect(storedBig?.body.includes('\uFFFD')).toBe(false);
    expect(storedBig?.body.endsWith('TAIL_SHOULD_TRUNCATE')).toBe(false);
    const preparedBig = prepareUpsertBody('mocksrc:om_big', makeBaseSkel('mocksrc', 'om_big'), oversizedBody);
    expect(storedBig?.bodyHash).toBe(preparedBig.bodyHash);
    expect(Buffer.byteLength(storedBig?.body ?? '', 'utf8')).toBeLessThan(MAX_IPC_REQUEST_BYTES);

    // Edit om_1 and reset cursor to null -> re-run produces revise with deterministic rev:<16hex> command ID
    records[0] = {
      kind: 'upsert',
      sourceId: 'om_1',
      skeleton: makeBaseSkel('mocksrc', 'om_1'),
      body: 'hello v2 edited',
    };
    const editHash = sha256('hello v2 edited');
    // Reset cursor file to corrupt JSON to also verify corrupt cursor recovery
    const cursorPath = getDefaultCursorPath(dataDir, 'mocksrc');
    expect(statSync(cursorPath).mode & 0o777).toBe(0o600);
    writeFileSync(cursorPath, '{bad json', 'utf8');

    const logs: string[] = [];
    const stats2 = await runIntake({
      dataDir,
      token,
      adapter,
      once: true,
      logSink: (l) => logs.push(l),
    });
    expect(logs.some((l) => l.includes('"cursor_ignored"'))).toBe(true);
    expect(stats2.recordsRevised).toBe(1);
    expect(stats2.recordsRecorded).toBe(0);
    expect(daemon.events.map((e) => e.event.causedBy)).toContain(
      `sig:mocksrc:om_1:rev:1:${editHash.slice(0, 16)}`,
    );
    expect(daemon.signals.get('mocksrc:om_1')?.rev).toBe(2);

    // Oscillate A -> B -> A -> B -> A so identical previously seen hashes still advance (Mutation #17)
    const v1Hash = sha256('hello v1');
    records[0] = {
      kind: 'upsert',
      sourceId: 'om_1',
      skeleton: makeBaseSkel('mocksrc', 'om_1'),
      body: 'hello v1',
    };
    saveCursorFile(cursorPath, { reset: 1 });
    writeFileSync(cursorPath, '{bad', 'utf8');
    const statsOsc1 = await runIntake({ dataDir, token, adapter, once: true });
    expect(statsOsc1.recordsRevised).toBe(1);
    expect(daemon.events.map((e) => e.event.causedBy)).toContain(
      `sig:mocksrc:om_1:rev:2:${v1Hash.slice(0, 16)}`,
    );

    records[0] = {
      kind: 'upsert',
      sourceId: 'om_1',
      skeleton: makeBaseSkel('mocksrc', 'om_1'),
      body: 'hello v2 edited',
    };
    writeFileSync(cursorPath, '{bad', 'utf8');
    const statsOsc2 = await runIntake({ dataDir, token, adapter, once: true });
    expect(statsOsc2.recordsRevised).toBe(1);
    expect(daemon.events.map((e) => e.event.causedBy)).toContain(
      `sig:mocksrc:om_1:rev:3:${editHash.slice(0, 16)}`,
    );
    expect(daemon.signals.get('mocksrc:om_1')?.rev).toBe(4);
    expect(daemon.signals.get('mocksrc:om_1')?.body).toBe('hello v2 edited');

    // Two concurrent adapters polling the exact same unseen record rely on deterministic IDs for dedup
    const concurrentAdapter: SourceAdapter = {
      name: 'conc',
      async poll(c) {
        await Promise.resolve();
        return c === null
          ? {
              records: [
                {
                  kind: 'upsert',
                  sourceId: 'om_race',
                  skeleton: makeBaseSkel('conc', 'om_race'),
                  body: 'same body',
                },
              ],
              next: { step: 1 },
              hasMore: false,
            }
          : { records: [], next: c, hasMore: false };
      },
    };
    const beforeRaceEvents = daemon.events.length;
    await Promise.all([
      runIntake({
        dataDir,
        token,
        adapter: concurrentAdapter,
        cursorPath: join(dataDir, 'c1.cursor.json'),
        once: true,
      }),
      runIntake({
        dataDir,
        token,
        adapter: concurrentAdapter,
        cursorPath: join(dataDir, 'c2.cursor.json'),
        once: true,
      }),
    ]);
    expect(daemon.events.length).toBe(beforeRaceEvents + 1);
    expect(daemon.commands.has('sig:conc:om_race:rec')).toBe(true);

    // Reconciliation report via programmatic API & runIntakeCli
    const repOk = await generateReconciliationReport({ dataDir, token, adapter });
    expect(repOk.ok).toBe(true);
    expect(repOk.sourceTotalRows).toBe(4);
    expect(repOk.expectedCount).toBe(3);
    expect(repOk.receivedCount).toBe(3);
    expect(repOk.missing).toEqual([]);
    expect(repOk.vanishedAtSource).toBe(0);
    expect(repOk.redactMismatch).toEqual([]);
    expect(repOk.bodyHashMismatch).toEqual([]);
    expect(repOk.skippedByReason).toEqual({ unsupported_test: 1 });
    expect(repOk.truncatedCount).toBe(1);
    expect(repOk.badMentionsJsonCount).toBe(2);
    expect(repOk.otherContentTypeByMsgType).toEqual({});

    // Vanished rows at source (om_big no longer in source) still yield ok: true with vanishedAtSource: 1 (N9)
    const vanishedAdapter: SourceAdapter = {
      name: 'mocksrc',
      poll: adapter.poll.bind(adapter),
      async scanForReport() {
        await Promise.resolve();
        return {
          totalRows: 2,
          records: [records[0]!, records[1]!],
          badMentionsJsonCount: 0,
          otherContentTypeByMsgType: { custom_x: 1 },
        };
      },
    };
    const repVanished = await generateReconciliationReport({ dataDir, token, adapter: vanishedAdapter });
    expect(repVanished.ok).toBe(true);
    expect(repVanished.vanishedAtSource).toBe(1);
    expect(repVanished.otherContentTypeByMsgType).toEqual({ custom_x: 1 });

    // Report detects mismatches cleanly
    const driftedAdapter: SourceAdapter = {
      name: 'mocksrc',
      poll: adapter.poll.bind(adapter),
      async scanForReport() {
        await Promise.resolve();
        return {
          totalRows: 4,
          records: [
            {
              kind: 'upsert',
              sourceId: 'om_1',
              skeleton: makeBaseSkel('mocksrc', 'om_1'),
              body: 'tampered hash body',
            },
            {
              kind: 'upsert',
              sourceId: 'om_unseen_gone',
              skeleton: makeBaseSkel('mocksrc', 'om_unseen_gone'),
              body: 'should have been redacted',
            },
            {
              kind: 'upsert',
              sourceId: 'om_missing',
              skeleton: makeBaseSkel('mocksrc', 'om_missing'),
              body: 'missing in ledger',
            },
          ],
          badMentionsJsonCount: 0,
        };
      },
    };
    const repBad = await generateReconciliationReport({ dataDir, token, adapter: driftedAdapter });
    expect(repBad.ok).toBe(false);
    expect(repBad.missing).toEqual(['om_missing']);
    expect(repBad.vanishedAtSource).toBe(1);
    expect(repBad.redactMismatch).toEqual([
      { sourceId: 'om_unseen_gone', expectedRedacted: false, actualRedacted: true },
    ]);
    expect(repBad.bodyHashMismatch).toHaveLength(1);
    expect(repBad.bodyHashMismatch[0]?.sourceId).toBe('om_1');
  });

  it('never writes queue files when daemon is offline/shutting_down (Mutation #13), backs off on source errors without emitting redact (Mutation #7), and holds cursor until batch completes (Mutation #6)', async () => {
    const dataDir = makeTempDir();
    const token = randomBytes(16).toString('hex');

    // 1. Daemon offline -> zero queue files written
    const simpleAdapter: SourceAdapter = {
      name: 'offsrc',
      async poll() {
        await Promise.resolve();
        return {
          records: [
            {
              kind: 'upsert',
              sourceId: 'om_off_1',
              skeleton: makeBaseSkel('offsrc', 'om_off_1'),
              body: 'SENSITIVE_BODY_MUST_NOT_QUEUE',
            },
          ],
          next: { step: 1 },
          hasMore: false,
        };
      },
    };
    await expect(runIntake({ dataDir, token, adapter: simpleAdapter, once: true })).rejects.toThrow();
    expect(existsSync(join(dataDir, 'queue'))).toBe(false);

    // Start mock daemon in shuttingDown state, then let it come online in continuous run mode
    const daemon = createMockDaemon(dataDir, token);
    mockDaemons.push(daemon);
    daemon.shuttingDown = true;
    await daemon.start();

    const acWait = new AbortController();
    const waitLogs: string[] = [];
    let waitErr: unknown;
    const waitPromise = runIntake({
      dataDir,
      token,
      adapter: {
        name: 'offsrc',
        async poll(c) {
          await Promise.resolve();
          if (c !== null) {
            return { records: [], next: c, hasMore: false };
          }
          return simpleAdapter.poll(c);
        },
      },
      once: false,
      pollIntervalMs: 30,
      daemonRetryBaseMs: 30,
      signal: acWait.signal,
      logSink: (l) => waitLogs.push(l),
    }).catch((err: unknown) => {
      waitErr = err;
    });

    await new Promise((r) => setTimeout(r, 120));
    expect(existsSync(join(dataDir, 'queue'))).toBe(false);
    expect(waitLogs.some((l) => l.includes('SENSITIVE_BODY_MUST_NOT_QUEUE'))).toBe(false);

    // Daemon becomes ready -> intake ingests without having written any queue file
    daemon.shuttingDown = false;
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && !daemon.signals.has('offsrc:om_off_1')) {
      await new Promise((r) => setTimeout(r, 25));
    }
    acWait.abort();
    await waitPromise;
    expect(waitErr).toBeUndefined();
    expect(daemon.signals.has('offsrc:om_off_1')).toBe(true);
    expect(existsSync(join(dataDir, 'queue'))).toBe(false);

    // 2. Cursor does not advance until entire batch finishes (Mutation #6)
    const batchRecords: SourceRecord[] = [1, 2, 3, 4].map((n) => ({
      kind: 'upsert',
      sourceId: `om_batch_${String(n)}`,
      skeleton: makeBaseSkel('batchsrc', `om_batch_${String(n)}`),
      body: `batch body ${String(n)}`,
    }));
    const cursorPath = getDefaultCursorPath(dataDir, 'batchsrc');
    const priorCursor = { step: 'before-batch' };
    saveCursorFile(cursorPath, priorCursor);

    const acHalf = new AbortController();
    await runIntake({
      dataDir,
      token,
      adapter: {
        name: 'batchsrc',
        async poll(c) {
          await Promise.resolve();
          if (c !== null && c.step === 'after-batch') {
            return { records: [], next: c, hasMore: false };
          }
          return { records: batchRecords, next: { step: 'after-batch' }, hasMore: false };
        },
      },
      cursorPath,
      once: true,
      signal: acHalf.signal,
      hooks: {
        onBatchHalfProcessed() {
          // Verify cursor file on disk STILL holds priorCursor halfway through batch!
          expect(JSON.parse(readFileSync(cursorPath, 'utf8'))).toEqual(priorCursor);
          acHalf.abort();
        },
      },
    });
    expect(JSON.parse(readFileSync(cursorPath, 'utf8'))).toEqual(priorCursor);
    expect(daemon.signals.has('batchsrc:om_batch_1')).toBe(true);
    expect(daemon.signals.has('batchsrc:om_batch_2')).toBe(true);
    expect(daemon.signals.has('batchsrc:om_batch_3')).toBe(false);

    // Resuming finishes records 3 & 4 and advances cursor to after-batch
    await runIntake({
      dataDir,
      token,
      adapter: {
        name: 'batchsrc',
        async poll(c) {
          await Promise.resolve();
          if (c !== null && c.step === 'after-batch') {
            return { records: [], next: c, hasMore: false };
          }
          return { records: batchRecords, next: { step: 'after-batch' }, hasMore: false };
        },
      },
      cursorPath,
      once: true,
    });
    expect(JSON.parse(readFileSync(cursorPath, 'utf8'))).toEqual({ step: 'after-batch' });
    expect(daemon.signals.has('batchsrc:om_batch_3')).toBe(true);
    expect(daemon.signals.has('batchsrc:om_batch_4')).toBe(true);

    // 3. Transient source poll failure emits ZERO redacts on existing signals and recovers (Mutation #7)
    let errPhase: 'seed' | 'fail' | 'recover' | 'done' = 'seed';
    let failRemaining = 3;
    const acErr = new AbortController();
    const errLogs: string[] = [];
    let eventsAtOutageStart = daemon.events.length;
    let errRunFailure: unknown;
    const errPromise = runIntake({
      dataDir,
      token,
      adapter: {
        name: 'errsrc',
        async poll(c) {
          await Promise.resolve();
          if (errPhase === 'seed') {
            errPhase = 'fail';
            return {
              records: [
                {
                  kind: 'upsert',
                  sourceId: 'om_err_existing',
                  skeleton: makeBaseSkel('errsrc', 'om_err_existing'),
                  body: 'existing before source outage',
                },
              ],
              next: { step: 1 },
              hasMore: false,
            };
          }
          if (errPhase === 'fail') {
            if (failRemaining === 3) {
              eventsAtOutageStart = daemon.events.length;
            }
            failRemaining -= 1;
            if (failRemaining <= 0) {
              errPhase = 'recover';
            }
            throw new Error('EACCES: source ledger temporarily locked');
          }
          if (errPhase === 'recover') {
            errPhase = 'done';
            return {
              records: [
                {
                  kind: 'upsert',
                  sourceId: 'om_after_err',
                  skeleton: makeBaseSkel('errsrc', 'om_after_err'),
                  body: 'recovered after source error',
                },
              ],
              next: { step: 2 },
              hasMore: false,
            };
          }
          return { records: [], next: c ?? { step: 2 }, hasMore: false };
        },
      },
      once: false,
      pollIntervalMs: 30,
      sourceRetryBaseMs: 20,
      signal: acErr.signal,
      logSink: (l) => errLogs.push(l),
    }).catch((err: unknown) => {
      errRunFailure = err;
    });

    const errDeadline = Date.now() + 4000;
    while (Date.now() < errDeadline && !daemon.signals.has('errsrc:om_after_err')) {
      await new Promise((r) => setTimeout(r, 25));
    }
    acErr.abort();
    await errPromise;
    expect(errRunFailure).toBeUndefined();
    expect(errLogs.filter((l) => l.includes('"source_poll_failed"')).length).toBeGreaterThanOrEqual(3);
    const eventsDuringOutage = daemon.events.slice(eventsAtOutageStart);
    expect(eventsDuringOutage.some((e) => e.event.type === 'signal.redacted')).toBe(false);
    expect(daemon.signals.get('errsrc:om_err_existing')?.redacted).toBe(false);
    expect(daemon.signals.get('offsrc:om_off_1')?.redacted).toBe(false);

    // 4. FatalSourceContractError exits immediately in continuous run mode
    await expect(
      runIntake({
        dataDir,
        token,
        adapter: {
          name: 'fatalsrc',
          poll() {
            return Promise.reject(new FatalSourceContractError('missing required column chat_id'));
          },
        },
        once: false,
      }),
    ).rejects.toThrow(/missing required column/);

    // 5. CLI security checks: SD2_TOKEN required, --token rejected & scrubbed
    const cliCodeMissingTok = await runIntakeCli(
      ['run', '--data-dir', dataDir, '--source', 'mock', '--path', dataDir, '--once'],
      {},
      {
        mock: () => simpleAdapter,
      },
    );
    expect(cliCodeMissingTok).toBe(1);

    const cliCodeTokenFlag = await runIntakeCli(
      ['run', '--data-dir', dataDir, '--source', 'mock', '--path', dataDir, '--token', 'SECRET_TOK_99'],
      { SD2_TOKEN: token },
      {
        mock: () => simpleAdapter,
      },
    );
    expect(cliCodeTokenFlag).toBe(1);

    const cliCodeReportOk = await runIntakeCli(
      ['report', '--data-dir', dataDir, '--source', 'offsrc', '--path', dataDir],
      { SD2_TOKEN: token },
      {
        offsrc: () => simpleAdapter,
      },
    );
    expect(cliCodeReportOk).toBe(0);

    // Vanished source row returns exit 0 (N9), whereas missing row in source returns exit 1
    const cliCodeReportVanished = await runIntakeCli(
      ['report', '--data-dir', dataDir, '--source', 'offsrc', '--path', dataDir],
      { SD2_TOKEN: token },
      {
        offsrc: () => ({
          name: 'offsrc',
          async poll() {
            await Promise.resolve();
            return { records: [], next: {}, hasMore: false };
          },
          async scanForReport() {
            await Promise.resolve();
            return { totalRows: 0, records: [], badMentionsJsonCount: 0 };
          },
        }),
      },
    );
    expect(cliCodeReportVanished).toBe(0);

    const cliCodeReportMismatch = await runIntakeCli(
      ['report', '--data-dir', dataDir, '--source', 'offsrc', '--path', dataDir],
      { SD2_TOKEN: token },
      {
        offsrc: () => ({
          name: 'offsrc',
          async poll() {
            await Promise.resolve();
            return { records: [], next: {}, hasMore: false };
          },
          async scanForReport() {
            await Promise.resolve();
            return {
              totalRows: 1,
              records: [
                {
                  kind: 'upsert',
                  sourceId: 'om_cli_missing',
                  skeleton: makeBaseSkel('offsrc', 'om_cli_missing'),
                  body: 'not in ledger yet',
                },
              ],
              badMentionsJsonCount: 0,
            };
          },
        }),
      },
    );
    expect(cliCodeReportMismatch).toBe(1);

    // Erroneously ingested skip row must be flagged via unexpectedIngestedSkipped (ok: false, exit 1)
    const skipReport = await generateReconciliationReport({
      dataDir,
      token,
      adapter: {
        name: 'offsrc',
        async poll() {
          await Promise.resolve();
          return { records: [], next: {}, hasMore: false };
        },
        async scanForReport() {
          await Promise.resolve();
          return {
            totalRows: 1,
            records: [{ kind: 'skip', sourceId: 'om_off_1', reason: 'derived_row' }],
            badMentionsJsonCount: 0,
          };
        },
      },
    });
    expect(skipReport.ok).toBe(false);
    expect(skipReport.unexpectedIngestedSkipped).toEqual(['om_off_1']);
    expect(skipReport.vanishedAtSource).toBe(0);

    expect(readdirSync(dataDir).includes('queue')).toBe(false);
  });
});
