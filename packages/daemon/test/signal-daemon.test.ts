import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  readdirSync,
  readFileSync,
  statSync,
} from 'node:fs';
import { createConnection } from 'node:net';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import {
  MAX_IPC_REQUEST_BYTES,
  NdjsonLineReader,
  SheepdogRpcError,
  connectDaemon,
  enqueueCommandToDisk,
} from '@sheepdog/client';
import { EMPTY_BODY_SHA256, type SignalSkeleton } from '@sheepdog/kernel';
import { startDaemon } from '../src/daemon.js';
import {
  addTokenViaCli,
  cleanupHarness,
  makeTempDataDir,
  spawnBodiesReaderChild,
  spawnCrashChild,
  spawnSd2dRun,
  verifyViaCli,
} from './helpers/daemon-harness.js';

afterEach(async () => {
  await cleanupHarness();
});

function sha256HexStr(text: string): string {
  return createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex');
}

function makeSkeleton(
  sourceId: string,
  body: string,
  sentAt = 1_700_000_000_000,
): SignalSkeleton {
  const buf = Buffer.from(body, 'utf8');
  return {
    signalId: `v1ledger:${sourceId}`,
    source: 'v1ledger',
    sourceId,
    channel: { id: 'oc_test_chan', kind: 'group' },
    sender: { ref: 'ou_test_sender', kind: 'human', org: 'ten_test' },
    sentAt,
    refs: { replyTo: 'om_test_parent', mentions: ['ou_test_m1'] },
    contentType: 'text',
    bodyHash: createHash('sha256').update(buf).digest('hex'),
    bodyBytes: buf.byteLength,
  };
}

function collectFilesRecursively(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectFilesRecursively(full));
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

function countMarkerOccurrencesInDir(dir: string, marker: string): number {
  const needle = Buffer.from(marker, 'utf8');
  let hits = 0;
  for (const filePath of collectFilesRecursively(dir)) {
    const content = readFileSync(filePath);
    if (content.includes(needle)) {
      hits += 1;
    }
  }
  return hits;
}

describe('@sheepdog/daemon signal ingestion, bodies.db, retention, crash recovery, and verify', () => {
  it('enforces system:* ACLs, direct submit/queue blocking, hash checks, dedup, revisions, redaction, and 2 MiB limit', async () => {
    const dataDir = makeTempDataDir();
    const sysTok = await addTokenViaCli(dataDir, 'system:intake');
    const aliceTok = await addTokenViaCli(dataDir, 'party:alice');

    // Queue a disallowed signal.record command offline before daemon starts
    enqueueCommandToDisk({
      dataDir,
      token: sysTok,
      commandId: 'sig:q-blocked:rec',
      rawCommandText: JSON.stringify({
        id: 'sig:q-blocked:rec',
        type: 'signal.record',
        actor: 'system',
        payload: { skeleton: makeSkeleton('om_test_q', 'should never enter queue') },
      }),
      queuedAt: 100,
    });

    const daemon = await spawnSd2dRun(dataDir);

    // Offline queued signal.record must have been moved to queue/rejected/ on startup
    expect(existsSync(join(dataDir, 'queue', 'rejected'))).toBe(true);
    expect(readdirSync(join(dataDir, 'queue', 'rejected')).length).toBe(1);
    expect(existsSync(join(dataDir, 'bodies.db'))).toBe(false);

    // Unauthenticated callers cannot call signal.*
    const { connection: unauthConn } = await connectDaemon({ dataDir });
    await expect(unauthConn.signalGet('v1ledger:om_test_1')).rejects.toMatchObject({
      code: 'unauthenticated',
    });
    await expect(unauthConn.signalBody('v1ledger:om_test_1')).rejects.toMatchObject({
      code: 'unauthenticated',
    });
    await unauthConn.close();

    // party:* callers get forbidden_method on signal.ingest / signal.get / signal.body
    const { connection: aliceConn } = await connectDaemon({ dataDir, token: aliceTok });
    const s1Body = 'MARKER_V1_ORIGINAL 🐶 中文';
    await expect(
      aliceConn.signalIngest(
        {
          id: 'sig:v1ledger:om_test_acl:rec',
          type: 'signal.record',
          actor: 'alice',
          payload: { skeleton: makeSkeleton('om_test_acl', s1Body) },
        },
        s1Body,
      ),
    ).rejects.toMatchObject({ code: 'forbidden_method' });
    await expect(aliceConn.signalGet('v1ledger:om_test_acl')).rejects.toMatchObject({
      code: 'forbidden_method',
    });
    await expect(aliceConn.signalBody('v1ledger:om_test_acl')).rejects.toMatchObject({
      code: 'forbidden_method',
    });
    await aliceConn.close();

    const { connection: sysConn } = await connectDaemon({ dataDir, token: sysTok });

    // Ordinary submit rejects signal.record and signal.revise with bad_request
    await expect(
      sysConn.submit({
        id: 'sig:v1ledger:om_test_direct:rec',
        type: 'signal.record',
        actor: 'system',
        payload: { skeleton: makeSkeleton('om_test_direct', 'blocked on submit') },
      }),
    ).rejects.toMatchObject({ code: 'bad_request' });
    await expect(
      sysConn.submit({
        id: 'sig:v1ledger:om_test_direct:rev:1',
        type: 'signal.revise',
        actor: 'system',
        payload: {
          signalId: 'v1ledger:om_test_direct',
          bodyHash: sha256HexStr('blocked on submit'),
          bodyBytes: 17,
        },
      }),
    ).rejects.toMatchObject({ code: 'bad_request' });

    // signal.ingest rejects non-signal-record/revise commands and mismatched actor
    await expect(
      sysConn.signalIngest({
        id: 'sig:v1ledger:om_test_1:red',
        type: 'signal.redact',
        actor: 'system',
        payload: { signalId: 'v1ledger:om_test_1', reason: 'recalled_at_source' },
      }),
    ).rejects.toMatchObject({ code: 'bad_request' });
    await expect(
      sysConn.signalIngest(
        {
          id: 'sig:v1ledger:om_test_1:rec',
          type: 'signal.record',
          actor: 'alice',
          payload: { skeleton: makeSkeleton('om_test_1', s1Body) },
        },
        s1Body,
      ),
    ).rejects.toMatchObject({ code: 'forbidden_actor' });

    // signal.ingest rejects mismatched bodyHash or bodyBytes WITHOUT recording command or writing bodies.db
    await expect(
      sysConn.signalIngest(
        {
          id: 'sig:v1ledger:om_test_1:badhash',
          type: 'signal.record',
          actor: 'system',
          payload: {
            skeleton: {
              ...makeSkeleton('om_test_1', s1Body),
              bodyHash: 'f'.repeat(64),
            },
          },
        },
        s1Body,
      ),
    ).rejects.toMatchObject({ code: 'bad_request' });
    await expect(sysConn.commandResult('sig:v1ledger:om_test_1:badhash')).rejects.toMatchObject({
      code: 'not_found',
    });

    await expect(
      sysConn.signalIngest(
        {
          id: 'sig:v1ledger:om_test_1:badbytes',
          type: 'signal.record',
          actor: 'system',
          payload: {
            skeleton: {
              ...makeSkeleton('om_test_1', s1Body),
              bodyBytes: 999,
            },
          },
        },
        s1Body,
      ),
    ).rejects.toMatchObject({ code: 'bad_request' });
    expect(existsSync(join(dataDir, 'bodies.db'))).toBe(false);

    // Works BEFORE policy.apply: record signal #1 via signal.ingest
    const recRes1 = await sysConn.signalIngest(
      {
        id: 'sig:v1ledger:om_test_1:rec',
        type: 'signal.record',
        actor: 'system',
        payload: { skeleton: makeSkeleton('om_test_1', s1Body, 1_700_000_001_000) },
      },
      s1Body,
    );
    expect(recRes1.outcome).toBe('accepted');
    expect(statSync(join(dataDir, 'bodies.db')).mode & 0o777).toBe(0o600);

    // log.db events must NEVER contain plaintext body (Mutation #1 check)
    const evPage1 = await sysConn.readEvents(0, 50);
    expect(JSON.stringify(evPage1.events)).not.toContain('MARKER_V1_ORIGINAL');

    // Read stored_at before idempotent retry to prove bodies.db is NOT rewritten on dedup
    const checkRo = new DatabaseSync(join(dataDir, 'bodies.db'), { readOnly: true });
    const rowBeforeDedup = checkRo
      .prepare('SELECT stored_at FROM bodies WHERE signal_id = ? AND rev = 1')
      .get('v1ledger:om_test_1');
    // Also verify EXPLAIN QUERY PLAN for sent_at retention delete uses idx_bodies_sent_at (§3.3)
    const planRows = checkRo
      .prepare('EXPLAIN QUERY PLAN DELETE FROM bodies WHERE sent_at < ?')
      .all(1_700_000_000_000);
    checkRo.close();
    expect(JSON.stringify(planRows)).toContain('idx_bodies_sent_at');

    // Idempotent retry returns identical outcome without rewriting bodies.db or duplicating events
    const recRes2 = await sysConn.signalIngest(
      {
        id: 'sig:v1ledger:om_test_1:rec',
        type: 'signal.record',
        actor: 'system',
        payload: { skeleton: makeSkeleton('om_test_1', s1Body, 1_700_000_001_000) },
      },
      s1Body,
    );
    expect(recRes2).toEqual(recRes1);

    const checkRo2 = new DatabaseSync(join(dataDir, 'bodies.db'), { readOnly: true });
    const rowAfterDedup = checkRo2
      .prepare('SELECT stored_at FROM bodies WHERE signal_id = ? AND rev = 1')
      .get('v1ledger:om_test_1');
    checkRo2.close();
    expect(rowAfterDedup?.stored_at).toBe(rowBeforeDedup?.stored_at);

    // Different command ID with same signalId is rejected with already_exists and preserves body rev=1
    const dupSignalRes = await sysConn.signalIngest(
      {
        id: 'sig:v1ledger:om_test_1:rec-dup-cmd',
        type: 'signal.record',
        actor: 'system',
        payload: { skeleton: makeSkeleton('om_test_1', 'SHOULD_NOT_OVERWRITE', 1_700_000_002_000) },
      },
      'SHOULD_NOT_OVERWRITE',
    );
    expect(dupSignalRes).toMatchObject({
      outcome: 'rejected',
      rejection: { code: 'already_exists' },
    });
    expect(await sysConn.signalBody('v1ledger:om_test_1')).toEqual({ body: s1Body, rev: 1 });

    // signal.revise missing expectedRev (invalid_payload), stale expectedRev (stale), and unchanged bodyHash (invalid_state)
    const missingExpectedRevRes = await sysConn.signalIngest(
      {
        id: 'sig:v1ledger:om_test_1:rev-noexp',
        type: 'signal.revise',
        actor: 'system',
        payload: {
          signalId: 'v1ledger:om_test_1',
          bodyHash: sha256HexStr('NEW_BODY_NO_EXP'),
          bodyBytes: 15,
        },
      },
      'NEW_BODY_NO_EXP',
    );
    expect(missingExpectedRevRes).toMatchObject({
      outcome: 'rejected',
      rejection: { code: 'invalid_payload' },
    });

    const staleReviseRes = await sysConn.signalIngest(
      {
        id: 'sig:v1ledger:om_test_1:rev-stale',
        type: 'signal.revise',
        actor: 'system',
        expectedRev: 99,
        payload: {
          signalId: 'v1ledger:om_test_1',
          bodyHash: sha256HexStr('NEW_BODY_STALE'),
          bodyBytes: 14,
        },
      },
      'NEW_BODY_STALE',
    );
    expect(staleReviseRes).toMatchObject({
      outcome: 'rejected',
      rejection: { code: 'stale' },
    });

    // signal.revise with unchanged bodyHash is rejected (Mutation #15)
    const unchangedReviseRes = await sysConn.signalIngest(
      {
        id: 'sig:v1ledger:om_test_1:rev-same',
        type: 'signal.revise',
        actor: 'system',
        expectedRev: 1,
        payload: {
          signalId: 'v1ledger:om_test_1',
          bodyHash: sha256HexStr(s1Body),
          bodyBytes: Buffer.byteLength(s1Body, 'utf8'),
        },
      },
      s1Body,
    );
    expect(unchangedReviseRes).toMatchObject({
      outcome: 'rejected',
      rejection: { code: 'invalid_state' },
    });

    // Multi-revision signal.revise keeps old revisions readable until redaction
    const s1BodyV2 = 'MARKER_V2_EDITED 🌟';
    const rev2Res = await sysConn.signalIngest(
      {
        id: 'sig:v1ledger:om_test_1:rev:2',
        type: 'signal.revise',
        actor: 'system',
        expectedRev: 1,
        payload: {
          signalId: 'v1ledger:om_test_1',
          bodyHash: sha256HexStr(s1BodyV2),
          bodyBytes: Buffer.byteLength(s1BodyV2, 'utf8'),
        },
      },
      s1BodyV2,
    );
    expect(rev2Res.outcome).toBe('accepted');

    const s1BodyV3 = 'MARKER_V3_EDITED';
    const rev3Res = await sysConn.signalIngest(
      {
        id: 'sig:v1ledger:om_test_1:rev:3',
        type: 'signal.revise',
        actor: 'system',
        expectedRev: 2,
        payload: {
          signalId: 'v1ledger:om_test_1',
          bodyHash: sha256HexStr(s1BodyV3),
          bodyBytes: Buffer.byteLength(s1BodyV3, 'utf8'),
        },
      },
      s1BodyV3,
    );
    expect(rev3Res.outcome).toBe('accepted');

    const sigGetBeforeRedact = await sysConn.signalGet('v1ledger:om_test_1');
    expect(sigGetBeforeRedact.signal).toEqual({
      rev: 3,
      redacted: false,
      sentAt: 1_700_000_001_000,
      bodyHash: sha256HexStr(s1BodyV3),
      bodyAvailable: true,
    });
    expect(await sysConn.signalBody('v1ledger:om_test_1', 1)).toEqual({ body: s1Body, rev: 1 });
    expect(await sysConn.signalBody('v1ledger:om_test_1', 2)).toEqual({ body: s1BodyV2, rev: 2 });
    expect(await sysConn.signalBody('v1ledger:om_test_1')).toEqual({ body: s1BodyV3, rev: 3 });

    // Exact <= 2 MiB signal.ingest frame succeeds (§3.1)
    const skeletonExactBase = makeSkeleton('om_exact_2m', 'x');
    const exactCmdSample = JSON.stringify({
      id: 'sig:v1ledger:om_exact_2m:rec',
      type: 'signal.record',
      actor: 'system',
      payload: { skeleton: skeletonExactBase },
    });
    // Reserve ~400 bytes for wrapper + bodyBytes digits so total NDJSON line stays just under 2 MiB
    const maxBodyText = 'B'.repeat(MAX_IPC_REQUEST_BYTES - Buffer.byteLength(exactCmdSample, 'utf8') - 512);
    const exactRes = await sysConn.signalIngest(
      {
        id: 'sig:v1ledger:om_exact_2m:rec',
        type: 'signal.record',
        actor: 'system',
        payload: { skeleton: makeSkeleton('om_exact_2m', maxBodyText) },
      },
      maxBodyText,
    );
    expect(exactRes.outcome).toBe('accepted');

    // Oversized (> 2 MiB) NDJSON request gets bad_request and leaves socket usable (§3.1)
    const overBody = 'A'.repeat(MAX_IPC_REQUEST_BYTES + 100);
    const overReplies = await new Promise<Array<{ id: string; ok: boolean; error?: { code: string } }>>(
      (resolveReplies, rejectReplies) => {
        const sock = createConnection(join(dataDir, 'sock'));
        const reader = new NdjsonLineReader();
        const replies: Array<{ id: string; ok: boolean; error?: { code: string } }> = [];
        sock.once('error', rejectReplies);
        sock.on('data', (chunk: Buffer) => {
          for (const line of reader.push(chunk)) {
            if (line.trim().length === 0) {
              continue;
            }
            const msg = JSON.parse(line) as { id: string; ok: boolean; error?: { code: string } };
            replies.push(msg);
            if (replies.length === 1) {
              sock.write(
                `${JSON.stringify({ id: 'over-hello', method: 'hello', params: { token: sysTok } })}\n`,
              );
              sock.write(
                `${JSON.stringify({
                  id: 'oversize-req-42',
                  method: 'signal.ingest',
                  params: {
                    command: {
                      id: 'sig:v1ledger:om_over:rec',
                      type: 'signal.record',
                      actor: 'system',
                      payload: { skeleton: makeSkeleton('om_over', 'x') },
                    },
                    body: overBody,
                  },
                })}\n`,
              );
              sock.write(
                `${JSON.stringify({ id: 'after-oversize-ok', method: 'health', params: {} })}\n`,
              );
            } else if (replies.length === 4) {
              sock.end();
              resolveReplies(replies);
            }
          }
        });
        sock.once('connect', () => {
          sock.write(`${JSON.stringify({ id: 'init-health', method: 'health', params: {} })}\n`);
        });
      },
    );
    expect(overReplies[0]).toMatchObject({ id: 'init-health', ok: true });
    expect(overReplies[1]).toMatchObject({ id: 'over-hello', ok: true });
    expect(overReplies[2]).toMatchObject({
      id: 'oversize-req-42',
      ok: false,
      error: { code: 'bad_request' },
    });
    expect(overReplies[3]).toMatchObject({
      id: 'after-oversize-ok',
      ok: true,
    });

    // Empty body signal (body omitted -> empty string) works cleanly
    const emptyRes = await sysConn.signalIngest({
      id: 'sig:v1ledger:om_test_empty:rec',
      type: 'signal.record',
      actor: 'system',
      payload: {
        skeleton: {
          ...makeSkeleton('om_test_empty', '', 1_700_000_005_000),
          bodyHash: EMPTY_BODY_SHA256,
          bodyBytes: 0,
        },
      },
    });
    expect(emptyRes.outcome).toBe('accepted');
    expect(await sysConn.signalBody('v1ledger:om_test_empty')).toEqual({ body: '', rev: 1 });

    // Verify succeeds with active signals in bodies.db
    expect((await verifyViaCli(dataDir)).status).toBe(0);

    // Redact signal #1 via submit -> deletes ALL 3 revisions from bodies.db + WAL (Mutation #2)
    const redactRes = await sysConn.submit({
      id: 'sig:v1ledger:om_test_1:red',
      type: 'signal.redact',
      actor: 'system',
      payload: { signalId: 'v1ledger:om_test_1', reason: 'recalled_at_source' },
    });
    expect(redactRes.outcome).toBe('accepted');

    const sigAfterRedact = await sysConn.signalGet('v1ledger:om_test_1');
    expect(sigAfterRedact.signal).toMatchObject({ rev: 3, redacted: true, bodyAvailable: false });
    await expect(sysConn.signalBody('v1ledger:om_test_1')).rejects.toBeInstanceOf(SheepdogRpcError);
    await expect(sysConn.signalBody('v1ledger:om_test_1')).rejects.toMatchObject({
      code: 'not_found',
    });

    // Signal.revise after redaction is rejected and does NOT write bodies.db
    const reviseAfterRedact = await sysConn.signalIngest(
      {
        id: 'sig:v1ledger:om_test_1:rev:4',
        type: 'signal.revise',
        actor: 'system',
        expectedRev: 3,
        payload: {
          signalId: 'v1ledger:om_test_1',
          bodyHash: sha256HexStr('SHOULD_NOT_REVIVE'),
          bodyBytes: 17,
        },
      },
      'SHOULD_NOT_REVIVE',
    );
    expect(reviseAfterRedact).toMatchObject({
      outcome: 'rejected',
      rejection: { code: 'invalid_state' },
    });

    await sysConn.close();
    const stopCode = await daemon.stopGracefully();
    expect(stopCode).toBe(0);

    // Check 0 occurrences of all redacted markers and oversized payload across entire dataDir & stderr logs
    expect(countMarkerOccurrencesInDir(dataDir, 'MARKER_V1_ORIGINAL')).toBe(0);
    expect(countMarkerOccurrencesInDir(dataDir, 'MARKER_V2_EDITED')).toBe(0);
    expect(countMarkerOccurrencesInDir(dataDir, 'MARKER_V3_EDITED')).toBe(0);
    expect(countMarkerOccurrencesInDir(dataDir, 'SHOULD_NOT_REVIVE')).toBe(0);
    expect(daemon.stderrLines.join('\n')).not.toContain('MARKER_V1_ORIGINAL');
    expect(daemon.stderrLines.join('\n')).not.toContain('AAAAAAAA');

    expect((await verifyViaCli(dataDir)).status).toBe(0);
  });

  it('recovers from deterministic SIGKILL hooks on orphan write, post-redact delete, and post-expire delete', async () => {
    // 1. SIGKILL after bodies.db insert BEFORE log.db commit (onAfterBodyWriteBeforeCommit -> Mutation #3)
    const dirOrphan = makeTempDataDir();
    const orphanTok = await addTokenViaCli(dirOrphan, 'system:crash');

    const dOrphan1 = await spawnCrashChild({
      dataDir: dirOrphan,
      hookName: 'onAfterBodyWriteBeforeCommit',
    });
    const { connection: c1 } = await connectDaemon({ dataDir: dirOrphan, token: orphanTok });
    const pIngest1 = c1
      .signalIngest(
        {
          id: 'sig:v1ledger:om_orphan_1:rec',
          type: 'signal.record',
          actor: 'system',
          payload: { skeleton: makeSkeleton('om_orphan_1', 'ORPHAN_MARKER_1') },
        },
        'ORPHAN_MARKER_1',
      )
      .catch((err: unknown) => err);
    const exit1 = await dOrphan1.waitForExit();
    expect(exit1.signal).toBe('SIGKILL');
    await pIngest1;
    await c1.close().catch(() => undefined);

    // Before restart: verify bodies.db actually holds the uncommitted orphan row
    const roOrphanPre = new DatabaseSync(join(dirOrphan, 'bodies.db'), { readOnly: true });
    expect(roOrphanPre.prepare('SELECT COUNT(*) AS c FROM bodies').get()?.c).toBe(1);
    roOrphanPre.close();
    // verify should detect orphan before restart!
    expect((await verifyViaCli(dirOrphan)).status).toBe(1);

    // Restart clean daemon -> must clean orphan row & log bodies_orphan_cleaned
    const dOrphan2 = await spawnSd2dRun(dirOrphan);
    const { connection: c2 } = await connectDaemon({ dataDir: dirOrphan, token: orphanTok });
    await expect(c2.signalGet('v1ledger:om_orphan_1')).rejects.toMatchObject({ code: 'not_found' });
    await c2.close();
    await dOrphan2.stopGracefully();

    expect(dOrphan2.stderrLines.join('\n')).toContain('bodies_orphan_cleaned');
    expect(countMarkerOccurrencesInDir(dirOrphan, 'ORPHAN_MARKER_1')).toBe(0);
    expect((await verifyViaCli(dirOrphan)).status).toBe(0);

    // 2. SIGKILL after signal.redacted event commit BEFORE bodies.db delete (onAfterEventCommitBeforeBodyDelete -> Mutation #4)
    const dirRedact = makeTempDataDir();
    const redactTok = await addTokenViaCli(dirRedact, 'system:crash');
    const dRedact1 = await spawnCrashChild({
      dataDir: dirRedact,
      hookName: 'onAfterEventCommitBeforeBodyDelete',
    });
    const { connection: r1 } = await connectDaemon({ dataDir: dirRedact, token: redactTok });
    const recOk = await r1.signalIngest(
      {
        id: 'sig:v1ledger:om_red_crash:rec',
        type: 'signal.record',
        actor: 'system',
        payload: { skeleton: makeSkeleton('om_red_crash', 'CRASH_REDACT_MARKER') },
      },
      'CRASH_REDACT_MARKER',
    );
    expect(recOk.outcome).toBe('accepted');

    const pRedact = r1
      .submit({
        id: 'sig:v1ledger:om_red_crash:red',
        type: 'signal.redact',
        actor: 'system',
        payload: { signalId: 'v1ledger:om_red_crash', reason: 'owner_request' },
      })
      .catch((err: unknown) => err);
    const exitRed = await dRedact1.waitForExit();
    expect(exitRed.signal).toBe('SIGKILL');
    await pRedact;
    await r1.close().catch(() => undefined);

    // Verify row WAS still in bodies.db right after crash, so sd2d verify catches it pre-recovery
    expect((await verifyViaCli(dirRedact)).status).toBe(1);

    const dRedact2 = await spawnSd2dRun(dirRedact);
    const { connection: r2 } = await connectDaemon({ dataDir: dirRedact, token: redactTok });
    expect((await r2.signalGet('v1ledger:om_red_crash')).signal.redacted).toBe(true);
    await r2.close();
    await dRedact2.stopGracefully();

    expect(dRedact2.stderrLines.join('\n')).toContain('bodies_redacted_cleaned_on_startup');
    expect(countMarkerOccurrencesInDir(dirRedact, 'CRASH_REDACT_MARKER')).toBe(0);
    expect((await verifyViaCli(dirRedact)).status).toBe(0);

    // 3. SIGKILL after signal.bodiesExpired event commit BEFORE bodies.db delete
    const dirExp = makeTempDataDir();
    const expTok = await addTokenViaCli(dirExp, 'system:crash');
    const dExpSeed = await spawnSd2dRun(dirExp);
    const { connection: eConn1 } = await connectDaemon({ dataDir: dirExp, token: expTok });
    await eConn1.signalIngest(
      {
        id: 'sig:v1ledger:om_exp_old:rec',
        type: 'signal.record',
        actor: 'system',
        payload: { skeleton: makeSkeleton('om_exp_old', 'CRASH_EXPIRE_OLD_MARKER', 10_000) },
      },
      'CRASH_EXPIRE_OLD_MARKER',
    );
    await eConn1.signalIngest(
      {
        id: 'sig:v1ledger:om_exp_new:rec',
        type: 'signal.record',
        actor: 'system',
        payload: { skeleton: makeSkeleton('om_exp_new', 'CRASH_EXPIRE_NEW_MARKER', 95_000) },
      },
      'CRASH_EXPIRE_NEW_MARKER',
    );
    await eConn1.close();
    await dExpSeed.stopGracefully();

    // Restart with onAfterEventCommitBeforeBodyDelete + clock=100_000, bodyRetentionMs=50_000 (before=50_000)
    // Startup Step 4b runs runBodyRetentionSync() before daemon_listening, so waitForListening must be false
    const dExpCrash = await spawnCrashChild({
      dataDir: dirExp,
      hookName: 'onAfterEventCommitBeforeBodyDelete',
      bodyRetentionMs: 50_000,
      clockSequence: [100_000],
      waitForListening: false,
    });
    const exitExp = await dExpCrash.waitForExit();
    expect(exitExp.signal).toBe('SIGKILL');
    expect((await verifyViaCli(dirExp)).status).toBe(1);

    const dExpRecover = await spawnSd2dRun(dirExp);
    const { connection: eConn2 } = await connectDaemon({ dataDir: dirExp, token: expTok });
    expect((await eConn2.signalGet('v1ledger:om_exp_old')).signal.bodyAvailable).toBe(false);
    expect((await eConn2.signalGet('v1ledger:om_exp_new')).signal.bodyAvailable).toBe(true);
    expect(await eConn2.signalBody('v1ledger:om_exp_new')).toEqual({
      body: 'CRASH_EXPIRE_NEW_MARKER',
      rev: 1,
    });
    await eConn2.close();
    await dExpRecover.stopGracefully();

    expect(dExpRecover.stderrLines.join('\n')).toContain('bodies_expired_cleaned_on_startup');
    expect(countMarkerOccurrencesInDir(dirExp, 'CRASH_EXPIRE_OLD_MARKER')).toBe(0);
    expect(countMarkerOccurrencesInDir(dirExp, 'CRASH_EXPIRE_NEW_MARKER')).toBeGreaterThanOrEqual(1);
    expect((await verifyViaCli(dirExp)).status).toBe(0);
  });

  it('expires signal bodies periodically via bodyRetentionMs (Mutation #14) and verifies bodies.db in sd2d verify (Mutation #16)', async () => {
    const dataDir = makeTempDataDir();
    const sysTok = await addTokenViaCli(dataDir, 'system:retention');

    // Run sd2d CLI with --body-retention-ms 600 --body-retention-interval-ms 80
    const daemon = await spawnSd2dRun(dataDir, {
      bodyRetentionMs: 600,
      bodyRetentionIntervalMs: 80,
    });
    const { connection } = await connectDaemon({ dataDir, token: sysTok });
    const now = Date.now();
    // sentAt = now is well inside the 600ms retention window at ingest, so it starts ACTIVE
    await connection.signalIngest(
      {
        id: 'sig:v1ledger:om_ret_old:rec',
        type: 'signal.record',
        actor: 'system',
        payload: { skeleton: makeSkeleton('om_ret_old', 'RETENTION_EXPIRED_MARKER', now) },
      },
      'RETENTION_EXPIRED_MARKER',
    );
    await connection.signalIngest(
      {
        id: 'sig:v1ledger:om_ret_fresh:rec',
        type: 'signal.record',
        actor: 'system',
        payload: { skeleton: makeSkeleton('om_ret_fresh', 'RETENTION_FRESH_MARKER', now + 60_000) },
      },
      'RETENTION_FRESH_MARKER',
    );

    // Initially active and readable!
    expect((await connection.signalGet('v1ledger:om_ret_old')).signal.bodyAvailable).toBe(true);
    expect(await connection.signalBody('v1ledger:om_ret_old')).toEqual({
      body: 'RETENTION_EXPIRED_MARKER',
      rev: 1,
    });

    // Wait until periodic retention timer expires om_ret_old (~400ms later)
    const deadline = Date.now() + 5_000;
    let expiredObserved = false;
    while (Date.now() < deadline) {
      const info = await connection.signalGet('v1ledger:om_ret_old');
      if (!info.signal.bodyAvailable) {
        expiredObserved = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 40));
    }
    expect(expiredObserved).toBe(true);
    await expect(connection.signalBody('v1ledger:om_ret_old')).rejects.toMatchObject({
      code: 'not_found',
    });
    expect(await connection.signalBody('v1ledger:om_ret_fresh')).toEqual({
      body: 'RETENTION_FRESH_MARKER',
      rev: 1,
    });

    await connection.close();
    await daemon.stopGracefully();

    expect(countMarkerOccurrencesInDir(dataDir, 'RETENTION_EXPIRED_MARKER')).toBe(0);
    expect((await verifyViaCli(dataDir)).status).toBe(0);

    // Redact om_ret_fresh first, wait... keep om_ret_fresh active to test hash tampering AND missing body!
    const bodiesPath = join(dataDir, 'bodies.db');

    // Negative verify case 1: tampered body text (hash mismatch)
    {
      const db = new DatabaseSync(bodiesPath);
      db.prepare('UPDATE bodies SET body = ? WHERE signal_id = ?').run(
        'TAMPERED_TEXT',
        'v1ledger:om_ret_fresh',
      );
      db.close();
      const v1 = await verifyViaCli(dataDir);
      expect(v1.status).toBe(1);
      expect(v1.report.errors.some((e) => e.includes('hash mismatch'))).toBe(true);
      // restore
      const dbRestore = new DatabaseSync(bodiesPath);
      dbRestore
        .prepare('UPDATE bodies SET body = ? WHERE signal_id = ?')
        .run('RETENTION_FRESH_MARKER', 'v1ledger:om_ret_fresh');
      dbRestore.close();
    }

    // Negative verify case 2: expired signal row reinserted into bodies.db
    {
      const db = new DatabaseSync(bodiesPath);
      db.prepare('INSERT INTO bodies (signal_id, rev, body, stored_at, sent_at) VALUES (?, ?, ?, ?, ?)').run(
        'v1ledger:om_ret_old',
        1,
        'zombie-expired-body',
        now,
        now,
      );
      db.close();
      const v2 = await verifyViaCli(dataDir);
      expect(v2.status).toBe(1);
      expect(v2.report.errors.some((e) => e.includes('expired signal'))).toBe(true);
      const dbClean = new DatabaseSync(bodiesPath);
      dbClean.prepare('DELETE FROM bodies WHERE signal_id = ?').run('v1ledger:om_ret_old');
      dbClean.close();
    }

    // Negative verify case 3: orphan row in bodies.db
    {
      const db = new DatabaseSync(bodiesPath);
      db.prepare('INSERT INTO bodies (signal_id, rev, body, stored_at, sent_at) VALUES (?, ?, ?, ?, ?)').run(
        'v1ledger:om_unknown_orphan',
        1,
        'orphan',
        now,
        now,
      );
      db.close();
      const v3 = await verifyViaCli(dataDir);
      expect(v3.status).toBe(1);
      expect(v3.report.errors.some((e) => e.includes('orphan row'))).toBe(true);
      const dbClean = new DatabaseSync(bodiesPath);
      dbClean.prepare('DELETE FROM bodies WHERE signal_id = ?').run('v1ledger:om_unknown_orphan');
      dbClean.close();
    }

    // Negative verify case 4: missing active signal row in bodies.db
    {
      const db = new DatabaseSync(bodiesPath);
      db.prepare('DELETE FROM bodies WHERE signal_id = ?').run('v1ledger:om_ret_fresh');
      db.close();
      const v4 = await verifyViaCli(dataDir);
      expect(v4.status).toBe(1);
      expect(v4.report.errors.some((e) => e.includes('missing body'))).toBe(true);
    }

    // Also verify redacted row left in bodies.db fails verify on clean dir
    const redDir = makeTempDataDir();
    const redTok = await addTokenViaCli(redDir, 'system:redverify');
    const dRed = await spawnSd2dRun(redDir);
    const { connection: rc } = await connectDaemon({ dataDir: redDir, token: redTok });
    await rc.signalIngest(
      {
        id: 'sig:v1ledger:om_rv:rec',
        type: 'signal.record',
        actor: 'system',
        payload: { skeleton: makeSkeleton('om_rv', 'rv-body') },
      },
      'rv-body',
    );
    await rc.submit({
      id: 'sig:v1ledger:om_rv:red',
      type: 'signal.redact',
      actor: 'system',
      payload: { signalId: 'v1ledger:om_rv', reason: 'recalled_at_source' },
    });
    await rc.close();
    await dRed.stopGracefully();
    const redDb = new DatabaseSync(join(redDir, 'bodies.db'));
    redDb
      .prepare('INSERT INTO bodies (signal_id, rev, body, stored_at, sent_at) VALUES (?, ?, ?, ?, ?)')
      .run('v1ledger:om_rv', 1, 'rv-body', now, 1_700_000_000_000);
    redDb.close();
    const vRed = await verifyViaCli(redDir);
    expect(vRed.status).toBe(1);
    expect(vRed.report.errors.some((e) => e.includes('redacted signal'))).toBe(true);
    expect(existsSync(join(redDir, 'log.db'))).toBe(true);
  });

  it('deletes staged body when kernel rejects record/revise (Mutation #20), uses rollback journal on bodies.db and retries until redact deletes under reader lock (Mutation #19)', async () => {
    const dataDir = makeTempDataDir();
    const sysTok = await addTokenViaCli(dataDir, 'system:mutguards');
    const daemon = await spawnSd2dRun(dataDir);
    const { connection } = await connectDaemon({ dataDir, token: sysTok });

    // 1. Seed a valid active signal
    const activeBody = 'BODY_MARKER_CONCURRENT_991';
    const recOk = await connection.signalIngest(
      {
        id: 'sig:v1ledger:om_concurrent_1:rec',
        type: 'signal.record',
        actor: 'system',
        payload: { skeleton: makeSkeleton('om_concurrent_1', activeBody) },
      },
      activeBody,
    );
    expect(recOk.outcome).toBe('accepted');

    // bodies.db must be rollback journal (DELETE) -> never creates bodies.db-wal!
    expect(existsSync(join(dataDir, 'bodies.db-wal'))).toBe(false);
    const modeRo = new DatabaseSync(join(dataDir, 'bodies.db'), { readOnly: true });
    expect(modeRo.prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'delete' });
    modeRo.close();

    // 2. Rejected signal.record (e.g. invalid expectedRev on create -> invalid_payload) and rejected signal.revise (stale expectedRev -> stale)
    // MUST delete the staged row from bodies.db with secure_delete immediately before replying (Mutation #20)!
    const rejRecordMarker = 'BODY_MARKER_REJ_REC_771';
    const rejRec = await connection.signalIngest(
      {
        id: 'sig:v1ledger:om_rej_rec:rec',
        type: 'signal.record',
        actor: 'system',
        expectedRev: 1,
        payload: { skeleton: makeSkeleton('om_rej_rec', rejRecordMarker) },
      },
      rejRecordMarker,
    );
    expect(rejRec).toMatchObject({ outcome: 'rejected', rejection: { code: 'invalid_payload' } });
    // Inspect LIVE dataDir BEFORE daemon stops!
    expect(countMarkerOccurrencesInDir(dataDir, rejRecordMarker)).toBe(0);

    const rejReviseMarker = 'BODY_MARKER_REJ_REV_772';
    const rejRev = await connection.signalIngest(
      {
        id: 'sig:v1ledger:om_concurrent_1:rev:stale',
        type: 'signal.revise',
        actor: 'system',
        expectedRev: 99,
        payload: {
          signalId: 'v1ledger:om_concurrent_1',
          bodyHash: sha256HexStr(rejReviseMarker),
          bodyBytes: Buffer.byteLength(rejReviseMarker, 'utf8'),
        },
      },
      rejReviseMarker,
    );
    expect(rejRev).toMatchObject({ outcome: 'rejected', rejection: { code: 'stale' } });
    expect(countMarkerOccurrencesInDir(dataDir, rejReviseMarker)).toBe(0);
    expect((await verifyViaCli(dataDir)).status).toBe(0);

    // 3. Hold an external read transaction on bodies.db for 450ms while sending signal.redact.
    // Daemon MUST NOT reply accepted until delete succeeds, and right after reply resolves
    // (while daemon is still alive!), 0 raw bytes of activeBody may exist anywhere in dataDir (Mutation #19).
    const readerChild = await spawnBodiesReaderChild(join(dataDir, 'bodies.db'), 450);
    const tRedact0 = performance.now();
    const redRes = await connection.submit({
      id: 'sig:v1ledger:om_concurrent_1:red',
      type: 'signal.redact',
      actor: 'system',
      payload: { signalId: 'v1ledger:om_concurrent_1', reason: 'recalled_at_source' },
    });
    const redactWaitMs = performance.now() - tRedact0;
    expect(redRes.outcome).toBe('accepted');

    // Immediately after submit(redact) returns (BEFORE daemon stops, and in WAL mode while reader still holds 450ms lock):
    expect(existsSync(join(dataDir, 'bodies.db-wal'))).toBe(false);
    expect(countMarkerOccurrencesInDir(dataDir, activeBody)).toBe(0);
    expect(redactWaitMs).toBeGreaterThanOrEqual(200);
    expect(daemon.stderrLines.some((l) => l.includes('bodies_delete_busy_retry'))).toBe(true);

    await readerChild.waitForExit();
    await connection.close();
    await daemon.stopGracefully();

    // 4. Verify sd2d verify works read-only on 0o500 dir / 0o400 bodies.db + log.db without creating companion files
    chmodSync(join(dataDir, 'log.db'), 0o400);
    chmodSync(join(dataDir, 'bodies.db'), 0o400);
    chmodSync(dataDir, 0o500);
    try {
      const roVerify = await verifyViaCli(dataDir);
      expect(roVerify.status).toBe(0);
    } finally {
      chmodSync(dataDir, 0o700);
      chmodSync(join(dataDir, 'bodies.db'), 0o600);
      chmodSync(join(dataDir, 'log.db'), 0o600);
    }
  });

  it('keeps submit/events.read unblocked while signal.redact waits on a bodies.db reader lock, blocks duplicate/command.result until physical delete, throttles logs, and escalates prolonged lock (Spec 003 v3)', async () => {
    const dataDir = makeTempDataDir();
    const sysTok = await addTokenViaCli(dataDir, 'system:nonblock');
    const logs: string[] = [];
    const daemon = await startDaemon({
      dataDir,
      prolongedLockErrorMs: 250,
      logSink: (line) => logs.push(line),
    });

    const { connection: c1 } = await connectDaemon({ dataDir, token: sysTok });
    const { connection: c2 } = await connectDaemon({ dataDir, token: sysTok });
    const { connection: c3 } = await connectDaemon({ dataDir, token: sysTok });

    try {
      const marker1 = 'NONBLOCK_REDACT_TARGET_8841';
      const marker2 = 'NONBLOCK_ACTIVE_SIBLING_8842';
      expect(
        (
          await c1.signalIngest(
            {
              id: 'sig:v1ledger:om_nb_1:rec',
              type: 'signal.record',
              actor: 'system',
              payload: { skeleton: makeSkeleton('om_nb_1', marker1) },
            },
            marker1,
          )
        ).outcome,
      ).toBe('accepted');
      expect(
        (
          await c1.signalIngest(
            {
              id: 'sig:v1ledger:om_nb_2:rec',
              type: 'signal.record',
              actor: 'system',
              payload: { skeleton: makeSkeleton('om_nb_2', marker2) },
            },
            marker2,
          )
        ).outcome,
      ).toBe('accepted');

      // Hold a read lock on bodies.db for 1200ms in a separate child process
      const reader = await spawnBodiesReaderChild(join(dataDir, 'bodies.db'), 1200);
      const redactCmd = {
        id: 'sig:v1ledger:om_nb_1:red',
        type: 'signal.redact',
        actor: 'system',
        payload: { signalId: 'v1ledger:om_nb_1', reason: 'recalled_at_source' },
      };

      const t0 = performance.now();
      let redactSettledAt: number | null = null;
      let dupSettledAt: number | null = null;
      let cmdResSettledAt: number | null = null;

      const redactPromise = c1.submit(redactCmd).then((res) => {
        redactSettledAt = performance.now() - t0;
        return res;
      });

      // Give signal.redact a brief moment to commit to log.db and start retrying bodies.db
      await new Promise((r) => setTimeout(r, 80));

      // Duplicate submit and command.result on c3 MUST wait until physical deletion finishes
      const dupPromise = c3.submit(redactCmd).then((res) => {
        dupSettledAt = performance.now() - t0;
        return res;
      });
      const cmdResPromise = c3.commandResult(redactCmd.id).then((res) => {
        cmdResSettledAt = performance.now() - t0;
        return res;
      });

      // Meanwhile, unrelated submit, events.read, health, signal.get, and signal.body MUST NOT block!
      const tOther0 = performance.now();
      const regRes = await c2.submit({
        id: 'party-while-redact-locked',
        type: 'party.register',
        actor: 'system',
        payload: { partyId: 'owner_nb', kind: 'seat', roles: ['owner'] },
      });
      const eventsPage = await c2.readEvents(0, 100);
      const health = await c2.health();
      const sigGet = await c2.signalGet('v1ledger:om_nb_1');
      const siblingBody = await c2.signalBody('v1ledger:om_nb_2');
      const otherElapsedMs = performance.now() - tOther0;

      expect(regRes.outcome).toBe('accepted');
      expect(eventsPage.events.some((e) => e.event.type === 'signal.redacted')).toBe(true);
      expect(health.seq).toBeGreaterThanOrEqual(4);
      expect(sigGet.signal.redacted).toBe(true);
      expect(sigGet.signal.bodyAvailable).toBe(false);
      expect(siblingBody.body).toBe(marker2);
      expect(otherElapsedMs).toBeLessThan(600);
      expect(redactSettledAt).toBeNull();
      expect(dupSettledAt).toBeNull();
      expect(cmdResSettledAt).toBeNull();

      // Wait for reader to release and all three redact waiters to complete
      const [redRes, dupRes, cmdRes] = await Promise.all([redactPromise, dupPromise, cmdResPromise]);
      expect(redRes.outcome).toBe('accepted');
      expect(dupRes.outcome).toBe('accepted');
      expect(cmdRes.outcome).toBe('accepted');
      expect(redactSettledAt ?? 0).toBeGreaterThanOrEqual(800);
      expect(dupSettledAt ?? 0).toBeGreaterThanOrEqual(800);
      expect(cmdResSettledAt ?? 0).toBeGreaterThanOrEqual(800);
      expect(countMarkerOccurrencesInDir(dataDir, marker1)).toBe(0);
      expect(countMarkerOccurrencesInDir(dataDir, marker2)).toBeGreaterThan(0);

      // Verify retry logs were throttled and prolonged lock escalated exactly once to error
      const retryLogs = logs.filter((l) => l.includes('"bodies_delete_busy_retry"'));
      const prolongedLogs = logs.filter((l) => l.includes('"bodies_delete_reader_lock_prolonged"'));
      expect(retryLogs.length).toBeGreaterThanOrEqual(1);
      expect(retryLogs.length).toBeLessThanOrEqual(8);
      expect(prolongedLogs.length).toBe(1);
      expect(prolongedLogs[0]).toContain('"level":"error"');

      await reader.waitForExit();
    } finally {
      await c1.close().catch(() => undefined);
      await c2.close().catch(() => undefined);
      await c3.close().catch(() => undefined);
      await daemon.stop();
    }
  });

  it('interrupts pending bodies.db redaction immediately on SIGTERM (returning shutting_down, never accepted), retries startup under reader lock, and cleans redacted body on restart (Spec 003 v3)', async () => {
    const dataDir = makeTempDataDir();
    const sysTok = await addTokenViaCli(dataDir, 'system:sigterm');
    const d1 = await spawnSd2dRun(dataDir);
    const { connection } = await connectDaemon({ dataDir, token: sysTok });

    const marker = 'SIGTERM_REDACT_MARKER_9921';
    expect(
      (
        await connection.signalIngest(
          {
            id: 'sig:v1ledger:om_term_1:rec',
            type: 'signal.record',
            actor: 'system',
            payload: { skeleton: makeSkeleton('om_term_1', marker) },
          },
          marker,
        )
      ).outcome,
    ).toBe('accepted');

    // Hold a 4-second external read lock on bodies.db, then send signal.redact and SIGTERM sd2d
    const reader = await spawnBodiesReaderChild(join(dataDir, 'bodies.db'), 4000);
    const redactPromise = connection
      .submit({
        id: 'sig:v1ledger:om_term_1:red',
        type: 'signal.redact',
        actor: 'system',
        payload: { signalId: 'v1ledger:om_term_1', reason: 'recalled_at_source' },
      })
      .then(
        (res) => ({ ok: true as const, res }),
        (err: unknown) => ({ ok: false as const, err }),
      );

    // Wait briefly so signal.redact commits to log.db and enters busy retry
    await new Promise((r) => setTimeout(r, 150));

    const tTerm0 = performance.now();
    d1.child.kill('SIGTERM');
    const exitInfo = await d1.waitForExit();
    const termElapsedMs = performance.now() - tTerm0;

    // Must exit promptly (exit 0) without waiting 4 seconds for reader!
    expect(exitInfo.code).toBe(0);
    expect(termElapsedMs).toBeLessThan(1500);

    const redactOutcome = await redactPromise;
    expect(redactOutcome.ok).toBe(false);
    if (!redactOutcome.ok) {
      const isShuttingDownOrClosed =
        (redactOutcome.err instanceof SheepdogRpcError &&
          redactOutcome.err.code === 'shutting_down') ||
        (redactOutcome.err instanceof Error &&
          /closed|shutting_down/i.test(redactOutcome.err.message));
      expect(isShuttingDownOrClosed).toBe(true);
    }
    await connection.close().catch(() => undefined);
    await reader.waitForExit();

    // Now hold a 900ms reader lock across sd2d startup (exceeds old 500ms timeout!)
    const startupReader = await spawnBodiesReaderChild(join(dataDir, 'bodies.db'), 900);
    const d2 = await spawnSd2dRun(dataDir);
    await startupReader.waitForExit();

    // Startup reconciliation must have physically erased the redacted marker
    expect(countMarkerOccurrencesInDir(dataDir, marker)).toBe(0);
    await d2.stopGracefully();
    expect((await verifyViaCli(dataDir)).status).toBe(0);
  });
});
