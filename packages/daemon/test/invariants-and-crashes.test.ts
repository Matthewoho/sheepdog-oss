import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import fc from 'fast-check';
import { afterEach, describe, expect, it } from 'vitest';
import {
  QUEUE_FILE_VERSION,
  computeQueueHmac,
  connectDaemon,
  enqueueCommandToDisk,
  hashToken,
} from '@sheepdog/client';
import { initialState } from '@sheepdog/kernel';
import { openStore } from '@sheepdog/store';
import {
  WriterLockBusyError,
  acquireWriterLock,
  deepEqualUnknown,
  verifyDataDir,
} from '../src/index.js';
import {
  SD2D_BIN_JS,
  addTokenViaCli,
  bootstrapLedger,
  cleanupHarness,
  createClient,
  makeTempDataDir,
  runSd2dCli,
  spawnCrashChild,
  spawnSd2dRaceContender,
  spawnSd2dRun,
  verifyViaCli,
  waitForProcessExit,
} from './helpers/daemon-harness.js';

afterEach(async () => {
  await cleanupHarness();
});

describe('@sheepdog/daemon invariants S1-S10, crash hooks, and 35-round SIGKILL recovery', () => {
  it('enforces S1 (append-only triggers), S2 (replay equivalence), and S9 (rejected command recorded with 0 events)', async () => {
    const dataDir = makeTempDataDir();
    const sysToken = await addTokenViaCli(dataDir, 'system:admin');
    const aliceToken = await addTokenViaCli(dataDir, 'party:alice');
    const daemon = await spawnSd2dRun(dataDir);

    await bootstrapLedger(dataDir, sysToken, [
      { partyId: 'alice', kind: 'seat', roles: ['owner', 'triage'] },
      { partyId: 'bob', kind: 'seat', roles: [] },
    ]);

    const { connection: aliceConn } = await connectDaemon({ dataDir, token: aliceToken });
    const { connection: sysConn } = await connectDaemon({ dataDir, token: sysToken });

    await aliceConn.submit({
      id: 's1-open',
      type: 'item.open',
      actor: 'alice',
      payload: { itemId: 'item-1', title: 'Item 1' },
    });
    await aliceConn.submit({
      id: 's1-ob',
      type: 'obligation.create',
      actor: 'alice',
      payload: {
        obligationId: 'ob-1',
        itemId: 'item-1',
        debtor: 'bob',
        creditor: 'alice',
        owes: 'response',
      },
    });

    // S9: Kernel rejection (closing item with open obligation)
    const rejRes = await aliceConn.submit({
      id: 's9-close-rej',
      type: 'item.close',
      actor: 'alice',
      expectedRev: 1,
      payload: { itemId: 'item-1' },
    });
    expect(rejRes.outcome).toBe('rejected');
    if (rejRes.outcome === 'rejected') {
      expect(rejRes.rejection.code).toBe('invalid_state');
    }

    // S2: Live query.state matches read-only verify while daemon is running!
    const liveState = await sysConn.queryState();
    const liveVerify = verifyDataDir(dataDir);
    expect(liveVerify.ok).toBe(true);
    expect(liveVerify.seq).toBe(liveState.seq);
    expect(deepEqualUnknown(liveState.state, liveVerify.state)).toBe(true);

    const cliVerify = await verifyViaCli(dataDir);
    expect(cliVerify.status).toBe(0);
    expect(cliVerify.report.seq).toBe(5);
    expect(cliVerify.report.commandCount).toBe(6);
    expect(deepEqualUnknown(cliVerify.report.state, liveState.state)).toBe(true);

    await aliceConn.close();
    await sysConn.close();
    await daemon.stopGracefully();

    // S1: Direct SQLite UPDATE/DELETE blocked by triggers on both tables
    const db = new DatabaseSync(join(dataDir, 'log.db'));
    expect(() => db.exec("UPDATE events SET actor = 'mallory' WHERE seq = 1")).toThrow(
      /append-only/i,
    );
    expect(() => db.exec('DELETE FROM events WHERE seq = 1')).toThrow(/append-only/i);
    expect(() =>
      db.exec("UPDATE commands SET outcome = 'accepted' WHERE id = 's9-close-rej'"),
    ).toThrow(/append-only/i);
    expect(() => db.exec("DELETE FROM commands WHERE id = 's9-close-rej'")).toThrow(
      /append-only/i,
    );

    const rejRow = db
      .prepare('SELECT outcome, first_seq, last_seq, rejection FROM commands WHERE id = ?')
      .get('s9-close-rej');
    expect(rejRow?.outcome).toBe('rejected');
    expect(rejRow?.first_seq).toBeNull();
    expect(rejRow?.last_seq).toBeNull();
    expect(typeof rejRow?.rejection).toBe('string');
    db.close();
  });

  it('enforces S4 (exact raw-byte dedup, no re-decide, and duplicate_id_mismatch)', async () => {
    const dataDir = makeTempDataDir();
    const sysToken = await addTokenViaCli(dataDir, 'system:admin');
    const aliceToken = await addTokenViaCli(dataDir, 'party:alice');
    const daemon = await spawnSd2dRun(dataDir);

    await bootstrapLedger(dataDir, sysToken, [
      { partyId: 'alice', kind: 'seat', roles: ['owner', 'triage'] },
      { partyId: 'bob', kind: 'seat', roles: [] },
    ]);

    const { connection: aliceConn } = await connectDaemon({ dataDir, token: aliceToken });
    const { connection: sysConn } = await connectDaemon({ dataDir, token: sysToken });

    // Submit one_off grant + intent.judge so re-deciding would yield a different decision
    const rawOpen =
      '{"id":"s4-open","type":"item.open","actor":"alice","payload":{"itemId":"item-s4","title":"S4"}}';
    const open1 = await aliceConn.submit({ raw: rawOpen });
    const open2 = await aliceConn.submit({ raw: rawOpen });
    const open3 = await aliceConn.submit({ raw: rawOpen });
    expect(open1.outcome).toBe('accepted');
    expect(open2).toEqual(open1);
    expect(open3).toEqual(open1);

    await aliceConn.submit({
      id: 's4-grant',
      type: 'grant.issue',
      actor: 'alice',
      payload: {
        grantId: 'g-once',
        kind: 'one_off',
        effect: 'allow',
        scope: { tags: ['prod_write'], itemId: 'item-s4' },
        usesLeft: 1,
        grantedBy: 'alice',
        origin: 'click',
      },
    });

    const rawJudge =
      '{"id":"s4-judge","type":"intent.judge","actor":"system","payload":{"intent":{"intentId":"int-1","actor":"bob","itemId":"item-s4","itemIdProvenance":"structural","kind":"do","resolution":"parsed","tags":[{"tag":"prod_write","provenance":"parsed"}],"enforcement":"pre_hook"}}}';
    const judge1 = await sysConn.submit({ raw: rawJudge });
    expect(judge1.outcome).toBe('accepted');
    if (judge1.outcome === 'accepted') {
      expect(judge1.events.map((e) => e.type)).toEqual(['intent.judged', 'grant.used']);
    }

    // Re-submitting identical raw bytes must NOT re-decide (which would return 'ask' without grant.used!)
    const judge2 = await sysConn.submit({ raw: rawJudge });
    expect(judge2).toEqual(judge1);

    // Same ID with different whitespace OR different payload -> duplicate_id_mismatch
    const diffWhitespace =
      '{ "id": "s4-open", "type": "item.open", "actor": "alice", "payload": { "itemId": "item-s4", "title": "S4" } }';
    await expect(aliceConn.submit({ raw: diffWhitespace })).rejects.toMatchObject({
      code: 'duplicate_id_mismatch',
    });

    const diffPayload =
      '{"id":"s4-open","type":"item.open","actor":"alice","payload":{"itemId":"item-s4","title":"Changed"}}';
    await expect(aliceConn.submit({ raw: diffPayload })).rejects.toMatchObject({
      code: 'duplicate_id_mismatch',
    });

    const h = await aliceConn.health();
    expect(h.seq).toBe(7);

    await aliceConn.close();
    await sysConn.close();
    await daemon.stopGracefully();
  });

  it('enforces S5 (single writer lock, contender error with holder PID, recovery after SIGKILL)', async () => {
    const dataDir = makeTempDataDir();
    const sysToken = await addTokenViaCli(dataDir, 'system:admin');
    const first = await spawnSd2dRun(dataDir);
    await bootstrapLedger(dataDir, sysToken, [
      { partyId: 'alice', kind: 'seat', roles: ['owner', 'triage'] },
    ]);

    // Second daemon must fail to acquire writer lock and name holder PID
    await expect(spawnSd2dRun(dataDir)).rejects.toThrow(
      new RegExp(`pid=${String(first.child.pid)}`),
    );

    // SIGKILL first daemon, leaving sock and writer.info behind
    const deadPid = first.child.pid;
    await first.killHard();
    expect(existsSync(join(dataDir, 'sock'))).toBe(true);
    expect(existsSync(join(dataDir, 'writer.info'))).toBe(true);

    // Hold writer.lock directly while stale writer.info carries confirmed deadPid -> must NOT name deadPid
    const blockerDb = new DatabaseSync(join(dataDir, 'writer.lock'));
    blockerDb.exec('PRAGMA busy_timeout = 0; PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE;');
    let lockErr: unknown;
    try {
      await acquireWriterLock(dataDir, Date.now(), { maxWaitMs: 60 });
    } catch (err) {
      lockErr = err;
    } finally {
      blockerDb.close();
    }
    expect(lockErr).toBeInstanceOf(WriterLockBusyError);
    if (lockErr instanceof WriterLockBusyError) {
      expect(lockErr.holderPid).toBeNull();
      if (deadPid !== undefined) {
        expect(lockErr.message).not.toContain(String(deadPid));
      }
    }

    // Next daemon starts automatically without manual cleanup
    const second = await spawnSd2dRun(dataDir);
    const { connection } = await connectDaemon({ dataDir, token: sysToken });
    const h = await connection.health();
    expect(h.seq).toBe(2);
    await connection.close();
    await second.stopGracefully();
  });

  it('retries writer lock acquisition and guarantees exactly 1 winner across 30 rounds of 3-way simultaneous startup after SIGKILL (S5, Mutation #19)', async () => {
    // 1. Deterministic lock-contention retry test (fails immediately if retry loop removed!)
    const retryDir = makeTempDataDir();
    const retrySysTok = await addTokenViaCli(retryDir, 'system:admin');
    const retryInit = await spawnSd2dRun(retryDir);
    await bootstrapLedger(retryDir, retrySysTok, [
      { partyId: 'alice', kind: 'seat', roles: ['owner', 'triage'] },
    ]);
    await retryInit.stopGracefully();

    await spawnCrashChild({
      dataDir: retryDir,
      holdLockOnlyMs: 140,
      waitForListening: true,
    });
    const tookOverAfterRetry = await spawnSd2dRun(retryDir);
    await tookOverAfterRetry.stopGracefully();

    // 2. 30 rounds of 3-way simultaneous startup immediately following SIGKILL
    const raceDir = makeTempDataDir();
    const raceSysTok = await addTokenViaCli(raceDir, 'system:admin');
    let currentWinner = await spawnSd2dRun(raceDir);
    await bootstrapLedger(raceDir, raceSysTok, [
      { partyId: 'alice', kind: 'seat', roles: ['owner', 'triage'] },
    ]);

    for (let round = 0; round < 30; round += 1) {
      const prevPid = currentWinner.child.pid;
      await currentWinner.killHard();

      const outcomes = await Promise.all([
        spawnSd2dRaceContender(raceDir),
        spawnSd2dRaceContender(raceDir),
        spawnSd2dRaceContender(raceDir),
      ]);

      const winners = outcomes.filter((o) => o.outcome === 'won');
      const losers = outcomes.filter((o) => o.outcome === 'exited');
      expect(winners.length, `Round ${String(round)}: expected exactly 1 winner`).toBe(1);
      expect(losers.length, `Round ${String(round)}: expected 2 losers`).toBe(2);

      for (const loser of losers) {
        expect(loser.code).not.toBe(0);
        if (prevPid !== undefined) {
          expect(loser.stderrLines.join('\n')).not.toContain(`pid=${String(prevPid)}`);
        }
      }

      const roundWinner = winners[0];
      if (roundWinner === undefined) {
        throw new Error(`Round ${String(round)} winner missing`);
      }
      currentWinner = roundWinner.daemon;
    }

    await currentWinner.stopGracefully();
    const raceVerify = await verifyViaCli(raceDir);
    expect(raceVerify.status).toBe(0);
    expect(raceVerify.report.ok).toBe(true);
  });

  it('keeps sd2d verify strictly read-only on missing, empty, or read-only ledgers and verifies triggers on open (§2.3.5, §3.7, X03b)', async () => {
    const base = makeTempDataDir();
    const nonExistent = join(base, 'does-not-exist');
    const missingRes = await runSd2dCli(['verify', '--data-dir', nonExistent]);
    expect(missingRes.status).toBe(1);
    expect(existsSync(nonExistent)).toBe(false);

    const emptyDir = makeTempDataDir();
    const emptyRes = await runSd2dCli(['verify', '--data-dir', emptyDir]);
    expect(emptyRes.status).toBe(1);
    expect(existsSync(join(emptyDir, 'log.db'))).toBe(false);

    const roDir = makeTempDataDir();
    const sysTok = await addTokenViaCli(roDir, 'system:admin');
    const d = await spawnSd2dRun(roDir);
    await bootstrapLedger(roDir, sysTok, [{ partyId: 'alice', kind: 'seat', roles: ['owner'] }]);
    await d.stopGracefully();

    const beforeFiles = readdirSync(roDir).sort();
    chmodSync(join(roDir, 'log.db'), 0o400);
    chmodSync(roDir, 0o500);
    try {
      const roVerify = await verifyViaCli(roDir);
      expect(roVerify.status).toBe(0);
      expect(roVerify.report.ok).toBe(true);
      expect(statSync(roDir).mode & 0o777).toBe(0o500);
      expect(readdirSync(roDir).sort()).toEqual(beforeFiles);
    } finally {
      chmodSync(roDir, 0o700);
      chmodSync(join(roDir, 'log.db'), 0o600);
    }

    // Dropping an append-only trigger must fail both daemon startup and sd2d verify (§2.3.5)
    const db = new DatabaseSync(join(roDir, 'log.db'));
    db.exec('DROP TRIGGER events_no_update;');
    db.close();
    await expect(spawnSd2dRun(roDir)).rejects.toThrow(/events_no_update/);
    const trigVerify = await verifyViaCli(roDir);
    expect(trigVerify.status).toBe(1);
    expect(trigVerify.report.ok).toBe(false);
    expect(trigVerify.report.errors.some((e) => e.includes('events_no_update'))).toBe(true);
  });

  it('flushes > 64 KiB sd2d verify JSON completely through a pipe and preserves log.db after SIGKILL WAL (§3.7, Mutation #22)', async () => {
    // 1. > 64 KiB verify JSON piped directly between sd2d verify and a downstream stdin consumer
    const pipeDir = makeTempDataDir();
    const pipeSysTok = await addTokenViaCli(pipeDir, 'system:admin');
    const pipeAliceTok = await addTokenViaCli(pipeDir, 'party:alice');
    const dPipe = await spawnSd2dRun(pipeDir);
    await bootstrapLedger(pipeDir, pipeSysTok, [
      { partyId: 'alice', kind: 'seat', roles: ['owner', 'triage'] },
    ]);

    const { connection: alicePipeConn } = await connectDaemon({ dataDir: pipeDir, token: pipeAliceTok });
    const titlePrefix = 'verify-pipe-payload-padding-'.repeat(4);
    for (let i = 0; i < 650; i += 1) {
      const res = await alicePipeConn.submit({
        id: `pipe-open-${String(i)}`,
        type: 'item.open',
        actor: 'alice',
        payload: { itemId: `pipe-item-${String(i)}`, title: `${titlePrefix}${String(i)}` },
      });
      expect(res.outcome).toBe('accepted');
    }
    await alicePipeConn.close();
    await dPipe.stopGracefully();

    const consumerScript = [
      "const chunks = [];",
      "process.stdin.on('data', (c) => chunks.push(c));",
      "process.stdin.on('end', () => {",
      "  const text = Buffer.concat(chunks).toString('utf8');",
      "  const parsed = JSON.parse(text);",
      "  process.stdout.write(JSON.stringify({ bytes: Buffer.byteLength(text), ok: parsed.ok, seq: parsed.seq }));",
      "});",
    ].join(' ');
    const producer = spawn(process.execPath, [SD2D_BIN_JS, 'verify', '--data-dir', pipeDir], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const consumer = spawn(process.execPath, ['-e', consumerScript], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    producer.stdout.pipe(consumer.stdin);

    let consumerOut = '';
    let consumerErr = '';
    consumer.stdout.setEncoding('utf8');
    consumer.stderr.setEncoding('utf8');
    consumer.stdout.on('data', (chunk: string) => {
      consumerOut += chunk;
    });
    consumer.stderr.on('data', (chunk: string) => {
      consumerErr += chunk;
    });

    const [prodExit, consExit] = await Promise.all([
      waitForProcessExit(producer),
      waitForProcessExit(consumer),
    ]);
    expect(prodExit.code).toBe(0);
    expect(consExit.code, `consumer stderr: ${consumerErr}`).toBe(0);
    const parsedSummary = JSON.parse(consumerOut.trim()) as {
      readonly bytes: number;
      readonly ok: boolean;
      readonly seq: number;
    };
    expect(parsedSummary.bytes).toBeGreaterThan(131_072);
    expect(parsedSummary.ok).toBe(true);
    expect(parsedSummary.seq).toBe(652);

    // 2. SIGKILL leaves uncheckpointed -wal; sd2d verify succeeds without mutating log.db or tokens.json
    const walDir = makeTempDataDir();
    const walSysTok = await addTokenViaCli(walDir, 'system:admin');
    const walAliceTok = await addTokenViaCli(walDir, 'party:alice');
    const dWal = await spawnSd2dRun(walDir);
    await bootstrapLedger(walDir, walSysTok, [
      { partyId: 'alice', kind: 'seat', roles: ['owner', 'triage'] },
    ]);
    const walAlice = createClient(walDir, walAliceTok);
    for (let i = 0; i < 5; i += 1) {
      await walAlice.submit({
        id: `wal-open-${String(i)}`,
        type: 'item.open',
        actor: 'alice',
        payload: { itemId: `wal-item-${String(i)}`, title: `WAL ${String(i)}` },
      });
    }
    await dWal.killHard();
    expect(existsSync(join(walDir, 'log.db-wal'))).toBe(true);

    const hashFile = (path: string): string => createHash('sha256').update(readFileSync(path)).digest('hex');
    const dbHashBefore = hashFile(join(walDir, 'log.db'));
    const tokensHashBefore = hashFile(join(walDir, 'tokens.json'));
    const walFilesBefore = readdirSync(walDir).sort();

    const walVerify = await verifyViaCli(walDir);
    expect(walVerify.status).toBe(0);
    expect(walVerify.report.ok).toBe(true);
    expect(walVerify.report.seq).toBe(7);
    expect(hashFile(join(walDir, 'log.db'))).toBe(dbHashBefore);
    expect(hashFile(join(walDir, 'tokens.json'))).toBe(tokensHashBefore);
    const walFilesAfter = readdirSync(walDir).sort();
    expect(
      walFilesAfter.every(
        (entry) => walFilesBefore.includes(entry) || entry === 'log.db-shm' || entry === 'log.db-wal',
      ),
    ).toBe(true);
    for (const entry of walFilesAfter) {
      expect([
        'log.db',
        'log.db-shm',
        'log.db-wal',
        'queue',
        'sock',
        'tokens.json',
        'writer.info',
        'writer.lock',
        'writer.lock-journal',
      ]).toContain(entry);
    }
  });

  it('enforces S6 (monotonic at even when clock jumps backwards) and startup daemon clock.tick (§3.5)', async () => {
    const dataDir = makeTempDataDir();
    const sysToken = await addTokenViaCli(dataDir, 'system:admin');
    const aliceToken = await addTokenViaCli(dataDir, 'party:alice');

    // Run 1: clock at 10000 -> 10000 -> 10000 -> 10000
    const d1 = await spawnCrashChild({
      dataDir,
      clockSequence: [10_000],
      tickIntervalMs: 0,
      queuePollIntervalMs: 0,
    });
    await bootstrapLedger(dataDir, sysToken, [
      { partyId: 'alice', kind: 'seat', roles: ['owner', 'triage'] },
      { partyId: 'bob', kind: 'seat', roles: [] },
    ]);
    const alice1 = createClient(dataDir, aliceToken);
    const obCreate = await alice1.submit({
      id: 's6-open',
      type: 'item.open',
      actor: 'alice',
      payload: { itemId: 'item-s6', title: 'S6' },
    });
    expect(obCreate).toMatchObject({ outcome: 'accepted', at: 10_000 });
    await alice1.submit({
      id: 's6-ob',
      type: 'obligation.create',
      actor: 'alice',
      payload: {
        obligationId: 'ob-s6',
        itemId: 'item-s6',
        debtor: 'bob',
        creditor: 'alice',
        owes: 'response',
        responseBudgetMs: 1000,
        outcomeBudgetMs: 2000,
      },
    });
    await d1.stopGracefully();

    // Run 2: clock jumps backwards to 4000, 2000, 1000 — must clamp to max(clock, lastAt = 10000)
    const d2 = await spawnCrashChild({
      dataDir,
      clockSequence: [4_000, 2_000, 1_000],
      tickIntervalMs: 0,
      queuePollIntervalMs: 0,
    });
    const alice2 = createClient(dataDir, aliceToken);
    const pinRes = await alice2.submit({
      id: 's6-pin',
      type: 'item.pin',
      actor: 'alice',
      expectedRev: 1,
      payload: { itemId: 'item-s6' },
    });
    expect(pinRes).toMatchObject({ outcome: 'accepted', at: 10_000 });
    await d2.stopGracefully();

    // Run 3: idle ticks must NOT add commands rows; advancing past budget triggers daemon tick
    const d3Idle = await spawnCrashChild({
      dataDir,
      clockSequence: [10_500],
      tickIntervalMs: 0,
      queuePollIntervalMs: 0,
    });
    await d3Idle.stopGracefully();
    const afterIdle = await verifyViaCli(dataDir);
    expect(afterIdle.report.commandCount).toBe(6);
    expect(afterIdle.report.seq).toBe(6);

    const d4Due = await spawnCrashChild({
      dataDir,
      clockSequence: [15_000],
      tickIntervalMs: 0,
      queuePollIntervalMs: 0,
    });
    const { connection: sysConn } = await connectDaemon({ dataDir, token: sysToken });
    const qOb = await sysConn.queryObligation('ob-s6');
    expect(qOb.obligation).toMatchObject({
      status: 'closed',
      outcome: { kind: 'expired' },
    });
    await sysConn.close();
    await d4Due.stopGracefully();

    const db = new DatabaseSync(join(dataDir, 'log.db'), { readOnly: true });
    const daemonCmd = db
      .prepare("SELECT principal, at FROM commands WHERE principal = 'daemon'")
      .get();
    expect(daemonCmd?.principal).toBe('daemon');
    expect(daemonCmd?.at).toBe(15_000);
    db.close();
  });

  it('clamps daemon clock.tick at to max(clock, lastAt) when clock jumps backwards (S6, X29, Mutation #18)', async () => {
    const dir = makeTempDataDir();
    const sysTok = await addTokenViaCli(dir, 'system:admin');
    const aliceTok = await addTokenViaCli(dir, 'party:alice');

    const d1 = await spawnCrashChild({
      dataDir: dir,
      clockSequence: [10_000],
      tickIntervalMs: 0,
      queuePollIntervalMs: 0,
    });
    await bootstrapLedger(dir, sysTok, [
      { partyId: 'alice', kind: 'seat', roles: ['owner', 'triage'] },
      { partyId: 'bob', kind: 'seat', roles: [] },
    ]);
    const alice1 = createClient(dir, aliceTok);
    await alice1.submit({
      id: 'x29-open',
      type: 'item.open',
      actor: 'alice',
      payload: { itemId: 'item-x29', title: 'X29' },
    });
    await alice1.submit({
      id: 'x29-ob-1',
      type: 'obligation.create',
      actor: 'alice',
      payload: {
        obligationId: 'ob-x29-1',
        itemId: 'item-x29',
        debtor: 'bob',
        creditor: 'alice',
        owes: 'response',
        outcomeBudgetMs: 1000,
      },
    });
    await d1.stopGracefully();

    // Run 2 advances state.lastTickAt to 11_500, then creates ob-2 with immediate 0ms outcome budget
    const d2 = await spawnCrashChild({
      dataDir: dir,
      clockSequence: [11_500],
      tickIntervalMs: 0,
      queuePollIntervalMs: 0,
    });
    const alice2 = createClient(dir, aliceTok);
    await alice2.submit({
      id: 'x29-ob-2',
      type: 'obligation.create',
      actor: 'alice',
      payload: {
        obligationId: 'ob-x29-2',
        itemId: 'item-x29',
        debtor: 'bob',
        creditor: 'alice',
        owes: 'response',
        outcomeBudgetMs: 0,
      },
    });
    await d2.stopGracefully();

    // Run 3 clock jumps backwards to 5_000 (< state.lastTickAt = 11_500); periodic ticks enabled
    const d3 = await spawnCrashChild({
      dataDir: dir,
      clockSequence: [5_000],
      tickIntervalMs: 30,
      queuePollIntervalMs: 0,
      maxConsecutiveStorageFailures: 1,
    });

    const { connection: sysConn } = await connectDaemon({ dataDir: dir, token: sysTok });
    const qOb2 = await sysConn.queryObligation('ob-x29-2');
    expect(qOb2.obligation).toMatchObject({
      status: 'closed',
      outcome: { kind: 'expired' },
    });
    expect(qOb2.seq).toBe(9);

    // Wait briefly so at least two periodic ticks run cleanly under the backwards clock
    await new Promise<void>((resolveTicks) => setTimeout(resolveTicks, 90));
    expect(d3.child.exitCode).toBeNull();
    expect(d3.stderrLines.some((l) => l.includes('daemon_tick_rejected'))).toBe(false);
    expect(d3.stderrLines.some((l) => l.includes('daemon_tick_storage_failed'))).toBe(false);
    await sysConn.close();
    await d3.stopGracefully();

    const db = new DatabaseSync(join(dir, 'log.db'), { readOnly: true });
    const tickRows = db
      .prepare("SELECT at FROM commands WHERE principal = 'daemon' ORDER BY rowid ASC")
      .all();
    expect(tickRows.map((r) => r.at)).toEqual([11_500, 11_500]);
    db.close();
  });

  it('enforces S8 (recover exact state when snapshot deleted, corrupt JSON, bad schema, seq>lastSeq, or wrong fingerprint) and refuses corrupt events', async () => {
    const dataDir = makeTempDataDir();
    const sysToken = await addTokenViaCli(dataDir, 'system:admin');
    const aliceToken = await addTokenViaCli(dataDir, 'party:alice');

    const d1 = await spawnSd2dRun(dataDir);
    await bootstrapLedger(dataDir, sysToken, [
      { partyId: 'alice', kind: 'seat', roles: ['owner', 'triage'] },
    ]);
    const alice = createClient(dataDir, aliceToken);
    await alice.submit({
      id: 's8-open',
      type: 'item.open',
      actor: 'alice',
      payload: { itemId: 'item-s8', title: 'Snapshot test' },
    });
    await d1.stopGracefully();

    const { connection: c0 } = await (async () => {
      const d = await spawnSd2dRun(dataDir);
      const conn = await connectDaemon({ dataDir, token: sysToken });
      const st = await conn.connection.queryState();
      await conn.connection.close();
      await d.stopGracefully();
      return { connection: st };
    })();
    const expectedState = c0.state;
    const expectedSeq = c0.seq;
    expect(expectedSeq).toBe(3);

    const corruptAndVerifyRecovery = async (
      mutateSnapshot: (db: DatabaseSync) => void,
      expectImmediateRepair = true,
    ): Promise<void> => {
      const db = new DatabaseSync(join(dataDir, 'log.db'));
      mutateSnapshot(db);
      db.close();

      const preVerify = await verifyViaCli(dataDir);
      if (expectImmediateRepair) {
        expect(preVerify.status).toBe(1);
      }

      const d = await spawnSd2dRun(dataDir);
      const { connection } = await connectDaemon({ dataDir, token: sysToken });
      const recovered = await connection.queryState();
      expect(recovered.seq).toBe(expectedSeq);
      expect(deepEqualUnknown(recovered.state, expectedState)).toBe(true);
      await connection.close();

      if (expectImmediateRepair) {
        expect(d.stderrLines.some((l) => l.includes('"event":"snapshot_ignored"'))).toBe(true);
        // Verify snapshot is already repaired cleanly right after startup BEFORE shutdown (§2.5, X08a)
        const midVerify = await verifyViaCli(dataDir);
        expect(midVerify.status).toBe(0);
        expect(midVerify.report.ok).toBe(true);
        expect(midVerify.report.snapshot).toMatchObject({
          present: true,
          seq: expectedSeq,
          valid: true,
        });
      }

      await d.stopGracefully();

      const postVerify = await verifyViaCli(dataDir);
      expect(postVerify.status).toBe(0);
    };

    // 1. Deleted snapshot
    await corruptAndVerifyRecovery(function deleteSnap(db) {
      db.exec('DELETE FROM snapshot WHERE id = 1');
    }, false);
    // 2. Truncated/corrupt JSON
    await corruptAndVerifyRecovery((db) => {
      db.prepare("UPDATE snapshot SET state_json = '{bad-json' WHERE id = 1").run();
    });
    // 3. Invalid StateSchema JSON
    await corruptAndVerifyRecovery((db) => {
      db.prepare("UPDATE snapshot SET state_json = '{\"bogus\":123}' WHERE id = 1").run();
    });
    // 4. Snapshot seq greater than ledger seq AND mismatched empty state (catches X08a & Mutation #16!)
    await corruptAndVerifyRecovery((db) => {
      db.prepare('UPDATE snapshot SET seq = 999999, state_json = ? WHERE id = 1').run(
        JSON.stringify(initialState()),
      );
    });
    // 5. Fingerprint mismatch with valid empty State at current seq (catches Mutation #8!)
    await corruptAndVerifyRecovery((db) => {
      db.prepare(
        "UPDATE snapshot SET fingerprint = '@sheepdog/kernel@0.0.0-old:event-v1', state_json = ? WHERE id = 1",
      ).run(JSON.stringify(initialState()));
    });

    // 6. Content mismatch with valid fingerprint and valid seq -> verify must catch while daemon ignores (§2.5)
    const dbMismatch = new DatabaseSync(join(dataDir, 'log.db'));
    dbMismatch
      .prepare('UPDATE snapshot SET seq = ?, state_json = ? WHERE id = 1')
      .run(expectedSeq, JSON.stringify(initialState()));
    dbMismatch.close();
    const contentVerify = await verifyViaCli(dataDir);
    expect(contentVerify.status).toBe(1);
    expect(contentVerify.report.ok).toBe(false);
    expect(contentVerify.report.snapshot.valid).toBe(false);
    expect(contentVerify.report.errors.some((e) => e.includes('diverges'))).toBe(true);

    // Startup refusal tests (§2.3.5, §2.3.6, §3.1.2)
    const badFormatDir = makeTempDataDir();
    const sFmt = openStore({ dataDir: badFormatDir });
    sFmt.close();
    const dbFmt = new DatabaseSync(join(badFormatDir, 'log.db'));
    dbFmt.exec('UPDATE meta SET format_version = 77 WHERE id = 1');
    dbFmt.close();
    await expect(spawnSd2dRun(badFormatDir)).rejects.toThrow(/format version/i);
  });

  it('refuses startup naming exact seq when event v is unknown or evolve throws', async () => {
    // 1. Unknown event version v=2 inserted directly
    const vDir = makeTempDataDir();
    const vTok = await addTokenViaCli(vDir, 'system:admin');
    const dv = await spawnSd2dRun(vDir);
    await bootstrapLedger(vDir, vTok, [{ partyId: 'alice', kind: 'seat', roles: ['owner'] }]);
    await dv.stopGracefully();
    const dbV = new DatabaseSync(join(vDir, 'log.db'));
    dbV.exec('DELETE FROM snapshot');
    dbV
      .prepare(
        'INSERT INTO events (seq, command_id, idx, type, v, at, actor, body) VALUES (3, ?, 0, ?, 2, 999, ?, ?)',
      )
      .run(
        'bad-v',
        'party.registered',
        'system',
        JSON.stringify({
          type: 'party.registered',
          v: 2,
          at: 999,
          causedBy: 'bad-v',
          actor: 'system',
          payload: { partyId: 'x', kind: 'seat', roles: [] },
        }),
      );
    dbV.close();
    await expect(spawnSd2dRun(vDir)).rejects.toThrow(/seq 3/);

    // 2. Corrupt domain event where kernel evolve throws (missing itemId)
    const evDir = makeTempDataDir();
    const evTok = await addTokenViaCli(evDir, 'system:admin');
    const dev = await spawnSd2dRun(evDir);
    await bootstrapLedger(evDir, evTok, [{ partyId: 'alice', kind: 'seat', roles: ['owner'] }]);
    await dev.stopGracefully();
    const dbEv = new DatabaseSync(join(evDir, 'log.db'));
    dbEv.exec('DELETE FROM snapshot');
    dbEv
      .prepare(
        'INSERT INTO events (seq, command_id, idx, type, v, at, actor, body) VALUES (3, ?, 0, ?, 1, 999, ?, ?)',
      )
      .run(
        'bad-evolve',
        'item.pinned',
        'alice',
        JSON.stringify({
          type: 'item.pinned',
          v: 1,
          at: 999,
          causedBy: 'bad-evolve',
          actor: 'alice',
          payload: { itemId: 'does-not-exist' },
        }),
      );
    dbEv.close();
    await expect(spawnSd2dRun(evDir)).rejects.toThrow(/seq 3/);
  });

  it('passes all 5 deterministic SIGKILL injection points, S7 post-reply SIGKILL, and S10 queue ordering + HMAC', async () => {
    // 1. onEventsHalfWritten (socket multi-event item.handOff)
    {
      const dir = makeTempDataDir();
      const sysTok = await addTokenViaCli(dir, 'system:admin');
      const aliceTok = await addTokenViaCli(dir, 'party:alice');
      const setup = await spawnSd2dRun(dir);
      await bootstrapLedger(dir, sysTok, [
        { partyId: 'alice', kind: 'seat', roles: ['owner', 'triage'] },
        { partyId: 'bob', kind: 'seat', roles: [] },
      ]);
      const alice = createClient(dir, aliceTok);
      await alice.submit({
        id: 'c-item',
        type: 'item.open',
        actor: 'alice',
        payload: { itemId: 'item-1', title: 'Handoff target' },
      });
      await setup.stopGracefully();

      const crash1 = await spawnCrashChild({
        dataDir: dir,
        hookName: 'onEventsHalfWritten',
        tickIntervalMs: 0,
        queuePollIntervalMs: 0,
      });
      const res1 = await alice.submit({
        id: 'c-handoff-crash',
        type: 'item.handOff',
        actor: 'alice',
        expectedRev: 1,
        payload: { itemId: 'item-1', to: 'bob', ackObligationId: 'ack-1' },
      });
      expect(res1).toEqual({ unknown: true, id: 'c-handoff-crash' });
      const exit1 = await crash1.waitForExit();
      expect(exit1.signal).toBe('SIGKILL');

      const recov1 = await spawnSd2dRun(dir);
      const { connection } = await connectDaemon({ dataDir: dir, token: sysTok });
      await expect(connection.commandResult('c-handoff-crash')).rejects.toMatchObject({
        code: 'not_found',
      });
      const qItem = await connection.queryItem('item-1');
      expect(qItem.item).toMatchObject({ responsible: 'alice', rev: 1 });
      expect(qItem.seq).toBe(4);
      await connection.close();
      await recov1.stopGracefully();
      expect((await verifyViaCli(dir)).status).toBe(0);
    }

    // 2. onBeforeCommit on both socket command and queued command (catches Mutation #10!)
    {
      const dir = makeTempDataDir();
      const sysTok = await addTokenViaCli(dir, 'system:admin');
      const aliceTok = await addTokenViaCli(dir, 'party:alice');
      const setup = await spawnSd2dRun(dir);
      await bootstrapLedger(dir, sysTok, [
        { partyId: 'alice', kind: 'seat', roles: ['owner', 'triage'] },
      ]);
      await setup.stopGracefully();

      // Queue one command while daemon is stopped
      const alice = createClient(dir, aliceTok, () => 2000);
      const qRes = await alice.submit({
        id: 'q-before-commit',
        type: 'item.open',
        actor: 'alice',
        payload: { itemId: 'item-q', title: 'Queued before commit' },
      });
      expect(qRes).toEqual({ queued: true, id: 'q-before-commit' });

      // Crash child dies BEFORE queue commit -> queue file MUST remain!
      const crashQ = await spawnCrashChild({
        dataDir: dir,
        hookName: 'onBeforeCommit',
        waitForListening: false,
        tickIntervalMs: 0,
        queuePollIntervalMs: 0,
      });
      const exitQ = await crashQ.waitForExit();
      expect(exitQ.signal).toBe('SIGKILL');
      expect(readdirSync(join(dir, 'queue')).filter((n) => n.endsWith('.json')).length).toBe(1);

      // Restart normally -> queued command is processed cleanly once and removed
      const recovQ = await spawnSd2dRun(dir);
      const { connection } = await connectDaemon({ dataDir: dir, token: sysTok });
      const resQ = await connection.commandResult('q-before-commit');
      expect(resQ.outcome).toBe('accepted');
      expect(readdirSync(join(dir, 'queue')).filter((n) => n.endsWith('.json')).length).toBe(0);
      await connection.close();
      await recovQ.stopGracefully();

      // Now test socket onBeforeCommit (client must NOT see accepted reply!)
      const crashSock = await spawnCrashChild({
        dataDir: dir,
        hookName: 'onBeforeCommit',
        tickIntervalMs: 0,
        queuePollIntervalMs: 0,
      });
      const resSock = await alice.submit({
        id: 'sock-before-commit',
        type: 'item.pin',
        actor: 'alice',
        expectedRev: 1,
        payload: { itemId: 'item-q' },
      });
      expect(resSock).toEqual({ unknown: true, id: 'sock-before-commit' });
      expect((await crashSock.waitForExit()).signal).toBe('SIGKILL');

      const recovSock = await spawnSd2dRun(dir);
      const { connection: c2 } = await connectDaemon({ dataDir: dir, token: sysTok });
      await expect(c2.commandResult('sock-before-commit')).rejects.toMatchObject({
        code: 'not_found',
      });
      await c2.close();
      await recovSock.stopGracefully();
      expect((await verifyViaCli(dir)).status).toBe(0);
    }

    // 3. onAfterCommitBeforeReply + client retry dedup
    {
      const dir = makeTempDataDir();
      const sysTok = await addTokenViaCli(dir, 'system:admin');
      const aliceTok = await addTokenViaCli(dir, 'party:alice');
      const setup = await spawnSd2dRun(dir);
      await bootstrapLedger(dir, sysTok, [
        { partyId: 'alice', kind: 'seat', roles: ['owner', 'triage'] },
      ]);
      await setup.stopGracefully();

      const crashReply = await spawnCrashChild({
        dataDir: dir,
        hookName: 'onAfterCommitBeforeReply',
        tickIntervalMs: 0,
        queuePollIntervalMs: 0,
      });
      const alice = createClient(dir, aliceTok);
      const rawCmd =
        '{"id":"c-after-commit","type":"item.open","actor":"alice","payload":{"itemId":"item-ac","title":"Committed"}}';
      const firstTry = await alice.submit({ raw: rawCmd });
      expect(firstTry).toEqual({ unknown: true, id: 'c-after-commit' });
      expect((await crashReply.waitForExit()).signal).toBe('SIGKILL');

      const recov = await spawnSd2dRun(dir);
      const retry = await alice.submit({ raw: rawCmd });
      expect(retry).toMatchObject({
        outcome: 'accepted',
        firstSeq: 3,
        lastSeq: 3,
      });
      const { connection } = await connectDaemon({ dataDir: dir, token: sysTok });
      expect((await connection.health()).seq).toBe(3);
      await connection.close();
      await recov.stopGracefully();
      expect((await verifyViaCli(dir)).status).toBe(0);
    }

    // 4. onAfterCommitBeforeQueueUnlink + queue replay dedup + S10 ordering & HMAC
    {
      const dir = makeTempDataDir();
      const sysTok = await addTokenViaCli(dir, 'system:admin');
      const aliceTok = await addTokenViaCli(dir, 'party:alice');
      const setup = await spawnSd2dRun(dir);
      await bootstrapLedger(dir, sysTok, [
        { partyId: 'alice', kind: 'seat', roles: ['owner', 'triage'] },
      ]);
      await setup.stopGracefully();

      const q1 = enqueueCommandToDisk({
        dataDir: dir,
        token: aliceTok,
        commandId: 'q-b',
        rawCommandText:
          '{"id":"q-b","type":"item.open","actor":"alice","payload":{"itemId":"item-qb","title":"B"}}',
        queuedAt: 1000,
      });
      expect(q1.queued).toBe(true);

      const crashUnlink = await spawnCrashChild({
        dataDir: dir,
        hookName: 'onAfterCommitBeforeQueueUnlink',
        waitForListening: false,
        tickIntervalMs: 0,
        queuePollIntervalMs: 0,
      });
      expect((await crashUnlink.waitForExit()).signal).toBe('SIGKILL');
      // File still exists in queue/ AND command was already committed
      expect(readdirSync(join(dir, 'queue')).filter((n) => n.endsWith('.json')).length).toBe(1);

      // Enqueue additional commands with tie-breaking queuedAt & tampered HMAC before restart
      enqueueCommandToDisk({
        dataDir: dir,
        token: aliceTok,
        commandId: 'q-a',
        rawCommandText:
          '{"id":"q-a","type":"item.open","actor":"alice","payload":{"itemId":"item-qa","title":"A"}}',
        queuedAt: 1000,
      });
      enqueueCommandToDisk({
        dataDir: dir,
        token: aliceTok,
        commandId: 'q-c',
        rawCommandText:
          '{"id":"q-c","type":"item.open","actor":"alice","payload":{"itemId":"item-qc","title":"C"}}',
        queuedAt: 2000,
      });
      enqueueCommandToDisk({
        dataDir: dir,
        token: randomBytes(16).toString('hex'),
        commandId: 'q-forged',
        rawCommandText:
          '{"id":"q-forged","type":"item.open","actor":"alice","payload":{"itemId":"item-bad","title":"Forged"}}',
        queuedAt: 500,
      });

      const recov = await spawnSd2dRun(dir);
      expect(readdirSync(join(dir, 'queue')).filter((n) => n.endsWith('.json')).length).toBe(0);
      expect(readdirSync(join(dir, 'queue', 'rejected')).length).toBe(1);

      const { connection } = await connectDaemon({ dataDir: dir, token: sysTok });
      const evs = await connection.readEvents(2, 20);
      expect(evs.events.map((e) => e.event.causedBy)).toEqual(['q-b', 'q-a', 'q-c']);
      await expect(connection.commandResult('q-forged')).rejects.toMatchObject({
        code: 'not_found',
      });
      await connection.close();
      await recov.stopGracefully();

      // Verify exact S10 tie-break order on a fresh queue batch (reverse filename order vs command.id),
      // queued_at persistence on both accepted and rejected queued commands (X07b, X26),
      // plus startup cleanup of queue/.tmp.* and symlinks (§2.1)
      const tieCases = [
        { fileName: '0001-first.json', id: 'ord-z', itemId: 'iz' },
        { fileName: '0002-second.json', id: 'ord-m', itemId: 'im' },
        { fileName: '0003-third.json', id: 'ord-a', itemId: 'ia' },
      ];
      for (const tc of tieCases) {
        const rawCmd = JSON.stringify({
          id: tc.id,
          type: 'item.open',
          actor: 'alice',
          payload: { itemId: tc.itemId, title: tc.id },
        });
        const rawBytes = Buffer.from(rawCmd, 'utf8');
        const hmac = computeQueueHmac(aliceTok, rawBytes, 2500);
        const hmacHashed = computeQueueHmac(hashToken(aliceTok), rawBytes, 2500);
        writeFileSync(
          join(dir, 'queue', tc.fileName),
          `${JSON.stringify({ v: QUEUE_FILE_VERSION, command: rawCmd, queuedAt: 2500, hmac, hmacHashed })}\n`,
          { encoding: 'utf8', mode: 0o600 },
        );
      }
      enqueueCommandToDisk({
        dataDir: dir,
        token: aliceTok,
        commandId: 'ord-stale',
        rawCommandText:
          '{"id":"ord-stale","type":"item.pin","actor":"alice","expectedRev":999,"payload":{"itemId":"item-qa"}}',
        queuedAt: 3000,
      });
      writeFileSync(join(dir, 'queue', '.tmp.999999.half'), '{"partial":true', 'utf8');
      symlinkSync('nonexistent-rel-target', join(dir, 'queue', 'bad-link.json'));

      const recov2 = await spawnSd2dRun(dir);
      expect(existsSync(join(dir, 'queue', '.tmp.999999.half'))).toBe(false);
      expect(existsSync(join(dir, 'queue', 'bad-link.json'))).toBe(false);
      expect(
        readdirSync(join(dir, 'queue', 'rejected')).some((n) => n.endsWith('bad-link.json')),
      ).toBe(true);

      const { connection: c2 } = await connectDaemon({ dataDir: dir, token: sysTok });
      const evs2 = await c2.readEvents(5, 20);
      expect(evs2.events.map((e) => e.event.causedBy)).toEqual(['ord-a', 'ord-m', 'ord-z']);
      const staleRec = await c2.commandResult('ord-stale');
      expect(staleRec.outcome).toBe('rejected');
      await c2.close();
      await recov2.stopGracefully();

      // Verify queued_at in SQLite commands table (X26)
      const qStore = openStore({ dataDir: dir, readOnly: true });
      expect(qStore.getCommand('boot-policy')?.queuedAt).toBeNull();
      expect(qStore.getCommand('ord-a')?.queuedAt).toBe(2500);
      expect(qStore.getCommand('ord-stale')?.queuedAt).toBe(3000);
      expect(qStore.getCommand('ord-stale')?.outcome).toBe('rejected');
      qStore.close();

      expect((await verifyViaCli(dir)).status).toBe(0);
    }

    // 4b. Dedicated single-seat queue HMAC test (Mutation #11: actor is an existing, permitted seat!)
    {
      const hmacDir = makeTempDataDir();
      const bootSysTok = await addTokenViaCli(hmacDir, 'system:admin');
      const aliceTok1 = await addTokenViaCli(hmacDir, 'party:alice');
      const setup = await spawnSd2dRun(hmacDir);
      await bootstrapLedger(hmacDir, bootSysTok, [
        { partyId: 'alice', kind: 'seat', roles: ['owner', 'triage'] },
      ]);
      await setup.stopGracefully();

      // Remove system:admin and rotate party:alice so tokens.json has ONLY party:alice (aliceTok2)
      const revokeSys = await runSd2dCli([
        'token',
        'revoke',
        '--data-dir',
        hmacDir,
        '--principal',
        'system:admin',
      ]);
      expect(revokeSys.status).toBe(0);
      const revokeAlice1 = await runSd2dCli([
        'token',
        'revoke',
        '--data-dir',
        hmacDir,
        '--principal',
        'party:alice',
      ]);
      expect(revokeAlice1.status).toBe(0);
      const aliceTok2 = await addTokenViaCli(hmacDir, 'party:alice');

      const queueDir = join(hmacDir, 'queue');
      // Case A: forged HMAC signed with random key (actor=alice, which would pass every other check!)
      enqueueCommandToDisk({
        dataDir: hmacDir,
        token: randomBytes(16).toString('hex'),
        commandId: 'hmac-forged',
        rawCommandText:
          '{"id":"hmac-forged","type":"item.open","actor":"alice","payload":{"itemId":"ih1","title":"H1"}}',
        queuedAt: 1000,
      });
      // Case B: valid HMAC for original text, then command bytes tampered (actor stays 'alice')
      const origRaw =
        '{"id":"hmac-tampered-cmd","type":"item.open","actor":"alice","payload":{"itemId":"ih2","title":"Clean"}}';
      const tamperedRaw =
        '{"id":"hmac-tampered-cmd","type":"item.open","actor":"alice","payload":{"itemId":"ih2","title":"Tampered"}}';
      writeFileSync(
        join(queueDir, '0002-tampered-cmd.json'),
        `${JSON.stringify({
          v: QUEUE_FILE_VERSION,
          command: tamperedRaw,
          queuedAt: 1001,
          hmac: computeQueueHmac(aliceTok2, Buffer.from(origRaw, 'utf8'), 1001),
        })}\n`,
        { encoding: 'utf8', mode: 0o600 },
      );
      // Case C: valid HMAC for queuedAt=1002, then queuedAt tampered to 1003
      const rawTs =
        '{"id":"hmac-tampered-ts","type":"item.open","actor":"alice","payload":{"itemId":"ih3","title":"TS"}}';
      writeFileSync(
        join(queueDir, '0003-tampered-ts.json'),
        `${JSON.stringify({
          v: QUEUE_FILE_VERSION,
          command: rawTs,
          queuedAt: 1003,
          hmac: computeQueueHmac(aliceTok2, Buffer.from(rawTs, 'utf8'), 1002),
        })}\n`,
        { encoding: 'utf8', mode: 0o600 },
      );
      // Case D: signed with revoked aliceTok1 (actor=alice)
      enqueueCommandToDisk({
        dataDir: hmacDir,
        token: aliceTok1,
        commandId: 'hmac-revoked-tok',
        rawCommandText:
          '{"id":"hmac-revoked-tok","type":"item.open","actor":"alice","payload":{"itemId":"ih4","title":"Rev"}}',
        queuedAt: 1004,
      });

      const dHmac = await spawnSd2dRun(hmacDir);
      expect(readdirSync(queueDir).filter((n) => n.endsWith('.json')).length).toBe(0);
      expect(readdirSync(join(queueDir, 'rejected')).length).toBe(4);
      expect(
        dHmac.stderrLines.filter((l) => l.includes('"event":"queue_hmac_invalid"')).length,
      ).toBe(4);

      const { connection: cHmac } = await connectDaemon({ dataDir: hmacDir, token: aliceTok2 });
      for (const badId of ['hmac-forged', 'hmac-tampered-cmd', 'hmac-tampered-ts', 'hmac-revoked-tok']) {
        await expect(cHmac.commandResult(badId)).rejects.toMatchObject({ code: 'not_found' });
      }
      await cHmac.close();
      await dHmac.stopGracefully();
    }

    // 5. onSnapshotHalfWritten + S7 immediate SIGKILL after accepted reply
    {
      const dir = makeTempDataDir();
      const sysTok = await addTokenViaCli(dir, 'system:admin');
      const aliceTok = await addTokenViaCli(dir, 'party:alice');
      const setup = await spawnSd2dRun(dir);
      await bootstrapLedger(dir, sysTok, [
        { partyId: 'alice', kind: 'seat', roles: ['owner', 'triage'] },
      ]);
      await setup.stopGracefully();

      const crashSnap = await spawnCrashChild({
        dataDir: dir,
        hookName: 'onSnapshotHalfWritten',
        snapshotEveryEvents: 1,
        tickIntervalMs: 0,
        queuePollIntervalMs: 0,
      });
      const alice = createClient(dir, aliceTok);
      // Reply comes after commit, wait: snapshot runs before reply in daemon.ts!
      // Wait: if snapshot triggers before reply, client gets { unknown: true } and SIGKILL occurs mid-snapshot!
      const res = await alice.submit({
        id: 'c-snap-crash',
        type: 'item.open',
        actor: 'alice',
        payload: { itemId: 'item-snap', title: 'Snap crash' },
      });
      expect(res).toEqual({ unknown: true, id: 'c-snap-crash' });
      expect((await crashSnap.waitForExit()).signal).toBe('SIGKILL');

      // S7: Normal daemon receives command -> client gets accepted -> immediate SIGKILL -> durable on restart!
      const liveDaemon = await spawnSd2dRun(dir);
      const acked = await alice.submit({
        id: 's7-acked',
        type: 'item.pin',
        actor: 'alice',
        expectedRev: 1,
        payload: { itemId: 'item-snap' },
      });
      expect(acked).toMatchObject({ outcome: 'accepted', firstSeq: 4, lastSeq: 4 });
      await liveDaemon.killHard();

      const afterS7 = await spawnSd2dRun(dir);
      const { connection } = await connectDaemon({ dataDir: dir, token: sysTok });
      expect(await connection.commandResult('s7-acked')).toMatchObject({
        outcome: 'accepted',
        firstSeq: 4,
        lastSeq: 4,
      });
      expect((await connection.queryItem('item-snap')).item).toMatchObject({
        pinned: true,
        rev: 2,
      });
      await connection.close();
      await afterS7.stopGracefully();
      expect((await verifyViaCli(dir)).status).toBe(0);
    }
  });

  it('survives 35 rounds of randomized command sequences with random-moment SIGKILL and offline queueing', async () => {
    const dir = makeTempDataDir();
    const sysTok = await addTokenViaCli(dir, 'system:admin');
    const aliceTok = await addTokenViaCli(dir, 'party:alice');
    const bobTok = await addTokenViaCli(dir, 'party:bob');

    const dInit = await spawnSd2dRun(dir);
    await bootstrapLedger(dir, sysTok, [
      { partyId: 'alice', kind: 'seat', roles: ['owner', 'triage'] },
      { partyId: 'bob', kind: 'seat', roles: [] },
    ]);
    await dInit.stopGracefully();

    const alice = createClient(dir, aliceTok);
    const bob = createClient(dir, bobTok);
    const sys = createClient(dir, sysTok);

    const seed = Date.now() ^ (process.pid << 16);
    const prng = fc.sample(fc.integer({ min: 0, max: 1_000_000 }), {
      seed,
      numRuns: 200,
    });
    let rngCursor = 0;
    const nextInt = (mod: number): number => {
      const val = prng[rngCursor % prng.length] ?? 0;
      rngCursor += 1;
      return val % mod;
    };

    const durableAcceptedIds = new Set<string>(['boot-policy', 'boot-party-alice', 'boot-party-bob']);
    const queuedCommands: Array<{ readonly id: string; readonly raw: string }> = [];
    const acceptedPayloads = new Map<string, { readonly raw: string; readonly actor: 'alice' | 'bob' | 'system' }>();
    let cmdSeq = 0;

    try {
      for (let round = 0; round < 35; round += 1) {
        const daemon = await spawnSd2dRun(dir);

        // First verify any offline-queued commands created while daemon was down
        if (queuedCommands.length > 0) {
          const { connection: qCheckConn } = await connectDaemon({ dataDir: dir, token: sysTok });
          for (const qc of queuedCommands) {
            const qRes = await qCheckConn.commandResult(qc.id);
            expect(['accepted', 'rejected']).toContain(qRes.outcome);
            durableAcceptedIds.add(qc.id);
          }
          await qCheckConn.close();
          queuedCommands.length = 0;
        }

        const opsInRound = 2 + nextInt(4);
        const itemId = `item-r-${String(round)}`;
        const shouldKillMidBurst = round % 2 === 0;

        // Open an item in each round
        cmdSeq += 1;
        const openId = `r${String(round)}-c${String(cmdSeq)}`;
        const openRaw = JSON.stringify({
          id: openId,
          type: 'item.open',
          actor: 'alice',
          payload: { itemId, title: `Round ${String(round)}` },
        });
        const openRes = await alice.submit({ raw: openRaw });
        if ('outcome' in openRes) {
          durableAcceptedIds.add(openId);
          acceptedPayloads.set(openId, { raw: openRaw, actor: 'alice' });
        }

        const inFlight: Array<Promise<void>> = [];
        for (let k = 0; k < opsInRound; k += 1) {
          cmdSeq += 1;
          const opKind = nextInt(5);
          const cid = `r${String(round)}-k${String(k)}-${String(cmdSeq)}`;
          let raw: string;
          let actor: 'alice' | 'bob' | 'system' = 'alice';
          let clientToUse = alice;
          if (opKind === 0) {
            raw = JSON.stringify({
              id: cid,
              type: 'item.handOff',
              actor: 'alice',
              expectedRev: 1,
              payload: { itemId, to: 'bob', ackObligationId: `ack-${cid}` },
            });
          } else if (opKind === 1) {
            raw = JSON.stringify({
              id: cid,
              type: 'obligation.create',
              actor: 'bob',
              payload: {
                obligationId: `ob-${cid}`,
                itemId,
                debtor: 'bob',
                creditor: 'alice',
                owes: 'response',
              },
            });
            actor = 'bob';
            clientToUse = bob;
          } else if (opKind === 2) {
            // Intentional kernel rejection (stale expectedRev)
            raw = JSON.stringify({
              id: cid,
              type: 'item.pin',
              actor: 'alice',
              expectedRev: 999,
              payload: { itemId },
            });
          } else if (opKind === 3) {
            // Duplicate retry of previously accepted command using its matching actor client
            const prev = Array.from(acceptedPayloads.entries())[0];
            if (prev !== undefined) {
              const dupClient =
                prev[1].actor === 'bob' ? bob : prev[1].actor === 'system' ? sys : alice;
              inFlight.push(
                dupClient.submit({ raw: prev[1].raw }).then((res) => {
                  if ('outcome' in res) {
                    expect(res.outcome).toBe('accepted');
                  }
                }),
              );
              continue;
            }
            raw = JSON.stringify({
              id: cid,
              type: 'item.pin',
              actor: 'alice',
              expectedRev: 1,
              payload: { itemId },
            });
          } else {
            // System command
            raw = JSON.stringify({
              id: cid,
              type: 'item.attachSignal',
              actor: 'system',
              payload: { itemId, signal: `sig-${cid}` },
            });
            actor = 'system';
            clientToUse = sys;
          }

          const cmdActor = actor;
          const cmdRaw = raw;
          inFlight.push(
            clientToUse.submit({ raw: cmdRaw }).then((res) => {
              if ('outcome' in res) {
                durableAcceptedIds.add(cid);
                acceptedPayloads.set(cid, { raw: cmdRaw, actor: cmdActor });
              } else if ('queued' in res) {
                queuedCommands.push({ id: cid, raw: cmdRaw });
              }
            }),
          );
        }

        if (shouldKillMidBurst) {
          await new Promise<void>((resolveDelay) => setTimeout(resolveDelay, nextInt(4)));
          await daemon.killHard();
        } else {
          await Promise.all(inFlight);
          await daemon.killHard();
        }
        await Promise.allSettled(inFlight);

        // Queue a command while daemon is dead on every 3rd round (S10)
        if (round % 3 === 0) {
          cmdSeq += 1;
          const qid = `r${String(round)}-queued-${String(cmdSeq)}`;
          const qraw = JSON.stringify({
            id: qid,
            type: 'item.open',
            actor: 'alice',
            payload: { itemId: `qitem-${qid}`, title: 'Queued during crash loop' },
          });
          const qSubmit = await alice.submit({ raw: qraw });
          expect(qSubmit).toEqual({ queued: true, id: qid });
          queuedCommands.push({ id: qid, raw: qraw });
        }
      }

      // Final startup & verification after all 35 rounds
      const finalDaemon = await spawnSd2dRun(dir);
      const { connection: finalSys } = await connectDaemon({ dataDir: dir, token: sysTok });
      for (const qc of queuedCommands) {
        await finalSys.commandResult(qc.id);
        durableAcceptedIds.add(qc.id);
      }
      for (const id of durableAcceptedIds) {
        const res = await finalSys.commandResult(id);
        expect(['accepted', 'rejected']).toContain(res.outcome);
      }

      const liveState = await finalSys.queryState();
      const liveVerify = verifyDataDir(dir);
      expect(liveVerify.ok, `seed=${String(seed)} errors=${liveVerify.errors.join('; ')}`).toBe(
        true,
      );
      expect(liveVerify.seq).toBe(liveState.seq);
      expect(deepEqualUnknown(liveState.state, liveVerify.state)).toBe(true);

      await finalSys.close();
      await finalDaemon.stopGracefully();
      expect((await verifyViaCli(dir)).status).toBe(0);
    } catch (err) {
      throw new Error(
        `35-round SIGKILL invariant test failed (seed=${String(seed)}): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  });
});
