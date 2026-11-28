import { cpSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { connectDaemon } from '@sheepdog/client';
import {
  EVENT_FORMAT_VERSION,
  KERNEL_VERSION,
  evolve,
  initialState,
  type Event,
  type State,
} from '@sheepdog/kernel';
import { openStore, sha256Hex, type StoredEventEnvelope } from '@sheepdog/store';
import { EXPECTED_SNAPSHOT_FINGERPRINT } from '../src/index.js';
import {
  addTokenViaCli,
  bootstrapLedger,
  cleanupHarness,
  makeTempDataDir,
  spawnSd2dRun,
} from './helpers/daemon-harness.js';

afterEach(async () => {
  await cleanupHarness();
});

interface SeedLedgerSpec {
  readonly distinctItems: number;
  readonly obligationCount: number;
  readonly pinCount: number;
  readonly snapshotAtSeq?: number;
}

function toEnvelope(ev: Event): StoredEventEnvelope {
  return {
    type: ev.type,
    v: ev.v,
    at: ev.at,
    causedBy: ev.causedBy,
    actor: ev.actor,
    payload: ev.payload,
  };
}

function seedRealisticLedger(dataDir: string, spec: SeedLedgerSpec): number {
  const store = openStore({ dataDir, now: () => 1 });
  const trackState = spec.snapshotAtSeq !== undefined;
  let state: State = initialState();
  let snapshotJson: string | undefined;
  let seq = 0;
  let batchIndex = 0;

  const baseAt = Math.max(1, Date.now() - 10_000);

  const commitBatch = (id: string, at: number, actor: string, events: Event[]): void => {
    const bodyBytes = Buffer.from(JSON.stringify({ id, actor, payload: {} }), 'utf8');
    store.appendCommand({
      outcome: 'accepted',
      id,
      bodyBytes,
      bodyHash: sha256Hex(bodyBytes),
      principal: actor === 'system' ? 'system:admin' : `party:${actor}`,
      at,
      events: events.map(toEnvelope),
    });
    if (trackState) {
      for (const ev of events) {
        state = evolve(state, ev);
      }
    }
    seq += events.length;
    if (spec.snapshotAtSeq !== undefined && seq === spec.snapshotAtSeq && snapshotJson === undefined) {
      snapshotJson = JSON.stringify(state);
    }
  };

  commitBatch('seed-policy', baseAt, 'system', [
    {
      type: 'policy.applied',
      v: EVENT_FORMAT_VERSION,
      at: baseAt,
      causedBy: 'seed-policy',
      actor: 'system',
      payload: {
        version: 'v1',
        params: {
          archiveAfterMs: 2_592_000_000,
          reopenWindowMs: 86_400_000,
          defaultClaimWindowMs: 60_000,
        },
      },
    },
  ]);

  commitBatch('seed-party-alice', baseAt, 'system', [
    {
      type: 'party.registered',
      v: EVENT_FORMAT_VERSION,
      at: baseAt,
      causedBy: 'seed-party-alice',
      actor: 'system',
      payload: { partyId: 'alice', kind: 'seat', roles: ['owner', 'triage'] },
    },
  ]);

  commitBatch('seed-party-bob', baseAt, 'system', [
    {
      type: 'party.registered',
      v: EVENT_FORMAT_VERSION,
      at: baseAt,
      causedBy: 'seed-party-bob',
      actor: 'system',
      payload: { partyId: 'bob', kind: 'seat', roles: [] },
    },
  ]);

  const flushChunked = (total: number, makeEvent: (index: number, cmdId: string) => Event): void => {
    let done = 0;
    const defaultChunk = 4000;
    while (done < total) {
      let chunk = Math.min(defaultChunk, total - done);
      if (
        spec.snapshotAtSeq !== undefined &&
        seq < spec.snapshotAtSeq &&
        seq + chunk > spec.snapshotAtSeq
      ) {
        chunk = spec.snapshotAtSeq - seq;
      }
      const cmdId = `seed-b-${String(batchIndex)}`;
      batchIndex += 1;
      const batch: Event[] = [];
      for (let i = 0; i < chunk; i += 1) {
        batch.push(makeEvent(done + i + 1, cmdId));
      }
      commitBatch(cmdId, baseAt, 'alice', batch);
      done += chunk;
    }
  };

  flushChunked(spec.distinctItems, (i, cmdId) => ({
    type: 'item.opened',
    v: EVENT_FORMAT_VERSION,
    at: baseAt,
    causedBy: cmdId,
    actor: 'alice',
    payload: {
      itemId: `item-${String(i)}`,
      title: `Item ${String(i)}`,
      responsible: 'alice',
      signals: [],
    },
  }));

  flushChunked(spec.obligationCount, (i, cmdId) => ({
    type: 'obligation.created',
    v: EVENT_FORMAT_VERSION,
    at: baseAt,
    causedBy: cmdId,
    actor: 'alice',
    payload: {
      obligationId: `ob-${String(i)}`,
      itemId: `item-${String(((i - 1) % spec.distinctItems) + 1)}`,
      debtor: 'bob',
      creditor: 'alice',
      owes: 'response',
      claimWindowMs: 60_000,
      ladder: [],
    },
  }));

  flushChunked(spec.pinCount, (i, cmdId) => ({
    type: 'item.pinned',
    v: EVENT_FORMAT_VERSION,
    at: baseAt,
    causedBy: cmdId,
    actor: 'alice',
    payload: {
      itemId: `item-${String(i)}`,
    },
  }));

  if (spec.snapshotAtSeq !== undefined) {
    if (snapshotJson === undefined) {
      throw new Error(`Did not reach snapshotAtSeq=${String(spec.snapshotAtSeq)} (ended at ${String(seq)})`);
    }
    store.writeSnapshot({
      seq: spec.snapshotAtSeq,
      fingerprint: EXPECTED_SNAPSHOT_FINGERPRINT,
      stateJson: snapshotJson,
      createdAt: baseAt,
    });
  }

  store.close();
  return seq;
}

const PERF_REPEAT_RUNS = 5;

describe('@sheepdog/daemon performance baselines (Section 7)', () => {
  it('1. processes 1000 sequential accepted commands on one socket connection within 10s (min of 5 runs)', async () => {
    const dataDir = makeTempDataDir();
    const sysTok = await addTokenViaCli(dataDir, 'system:admin');
    const aliceTok = await addTokenViaCli(dataDir, 'party:alice');

    const daemon = await spawnSd2dRun(dataDir);
    await bootstrapLedger(dataDir, sysTok, [
      { partyId: 'alice', kind: 'seat', roles: ['owner', 'triage'] },
    ]);

    const { connection } = await connectDaemon({ dataDir, token: aliceTok });
    const openRes = await connection.submit({
      id: 'perf-open',
      type: 'item.open',
      actor: 'alice',
      payload: { itemId: 'item-1', title: 'Throughput' },
    });
    expect(openRes.outcome).toBe('accepted');

    let expectedRev = 1;
    let cmdSeq = 0;
    const runTimingsMs: number[] = [];
    for (let attempt = 0; attempt < PERF_REPEAT_RUNS; attempt += 1) {
      const t0 = performance.now();
      for (let i = 1; i <= 1000; i += 1) {
        cmdSeq += 1;
        const type = cmdSeq % 2 === 1 ? 'item.pin' : 'item.unpin';
        const res = await connection.submit({
          id: `perf-cmd-${String(cmdSeq)}`,
          type,
          actor: 'alice',
          expectedRev,
          payload: { itemId: 'item-1' },
        });
        expect(res.outcome).toBe('accepted');
        expectedRev += 1;
      }
      runTimingsMs.push(performance.now() - t0);
    }
    const minElapsedMs = Math.min(...runTimingsMs);
    console.log(`[perf] 1000_sequential_commands_min_ms=${minElapsedMs.toFixed(1)}`);
    expect(minElapsedMs).toBeLessThan(10_000);

    await connection.close();
    await daemon.stopGracefully();
  });

  it('2. starts from 100k events across 60k distinct items with snapshot and accepts a command within 3s (min of 5 runs)', async () => {
    const templateDir = makeTempDataDir();
    const aliceTok = await addTokenViaCli(templateDir, 'party:alice');
    const seededSeq = seedRealisticLedger(templateDir, {
      distinctItems: 60_000,
      obligationCount: 25_000,
      pinCount: 14_997,
      snapshotAtSeq: 100_000,
    });
    expect(seededSeq).toBe(100_000);
    expect(EXPECTED_SNAPSHOT_FINGERPRINT).toBe(
      `@sheepdog/kernel@${KERNEL_VERSION}:event-v${String(EVENT_FORMAT_VERSION)}`,
    );

    const runTimingsMs: number[] = [];
    for (let attempt = 0; attempt < PERF_REPEAT_RUNS; attempt += 1) {
      const dataDir = makeTempDataDir();
      cpSync(templateDir, dataDir, { recursive: true });
      const t0 = performance.now();
      const daemon = await spawnSd2dRun(dataDir);
      const { connection } = await connectDaemon({ dataDir, token: aliceTok });
      const res = await connection.submit({
        id: 'after-100k-snap',
        type: 'item.unpin',
        actor: 'alice',
        expectedRev: 2,
        payload: { itemId: 'item-1' },
      });
      const elapsedMs = performance.now() - t0;
      expect(res.outcome).toBe('accepted');
      if (res.outcome === 'accepted') {
        expect(res.firstSeq).toBe(100_001);
      }
      runTimingsMs.push(elapsedMs);
      await connection.close();
      await daemon.stopGracefully();
    }

    const minElapsedMs = Math.min(...runTimingsMs);
    console.log(`[perf] startup_100k_60k_items_with_snapshot_min_ms=${minElapsedMs.toFixed(1)}`);
    expect(minElapsedMs).toBeLessThan(3_000);
  });

  it('3. replays 100k events across 60k distinct items without snapshot within 60s and scales roughly linearly (min of 5 runs)', async () => {
    const tpl20k = makeTempDataDir();
    await addTokenViaCli(tpl20k, 'system:admin');
    const seq20 = seedRealisticLedger(tpl20k, {
      distinctItems: 12_000,
      obligationCount: 5_000,
      pinCount: 2_997,
    });
    expect(seq20).toBe(20_000);

    const ms20kRuns: number[] = [];
    for (let attempt = 0; attempt < PERF_REPEAT_RUNS; attempt += 1) {
      const dir20k = makeTempDataDir();
      cpSync(tpl20k, dir20k, { recursive: true });
      const t20Start = performance.now();
      const d20 = await spawnSd2dRun(dir20k);
      ms20kRuns.push(performance.now() - t20Start);
      expect(d20.child.pid).toBeTypeOf('number');
      await d20.stopGracefully();
    }
    const minMs20k = Math.min(...ms20kRuns);

    const tpl100k = makeTempDataDir();
    const sysTok = await addTokenViaCli(tpl100k, 'system:admin');
    const seq100 = seedRealisticLedger(tpl100k, {
      distinctItems: 60_000,
      obligationCount: 25_000,
      pinCount: 14_997,
    });
    expect(seq100).toBe(100_000);

    const ms100kRuns: number[] = [];
    for (let attempt = 0; attempt < PERF_REPEAT_RUNS; attempt += 1) {
      const dir100k = makeTempDataDir();
      cpSync(tpl100k, dir100k, { recursive: true });
      const t100Start = performance.now();
      const d100 = await spawnSd2dRun(dir100k);
      ms100kRuns.push(performance.now() - t100Start);

      const { connection } = await connectDaemon({ dataDir: dir100k, token: sysTok });
      const qItem = await connection.queryItem('item-1');
      expect(qItem.seq).toBe(100_000);
      expect(qItem.item).toMatchObject({ rev: 2, pinned: true });
      const qItemTail = await connection.queryItem('item-60000');
      expect(qItemTail.item).toMatchObject({ rev: 1, pinned: false });
      await connection.close();
      await d100.stopGracefully();
    }
    const minMs100k = Math.min(...ms100kRuns);

    console.log(
      `[perf] replay_20k_12k_items_min_ms=${minMs20k.toFixed(1)} replay_100k_60k_items_min_ms=${minMs100k.toFixed(1)} ratio=${(minMs100k / Math.max(minMs20k, 1)).toFixed(2)}`,
    );
    expect(minMs100k).toBeLessThan(60_000);
    expect(minMs100k / Math.max(minMs20k, 1)).toBeLessThan(12);
  });

  it('4. caps periodic snapshot command wait under 1s with 100k distinct items in state (min of 5 runs, §3.5, §7)', async () => {
    const templateDir = makeTempDataDir();
    const aliceTok = await addTokenViaCli(templateDir, 'party:alice');
    const seededSeq = seedRealisticLedger(templateDir, {
      distinctItems: 100_000,
      obligationCount: 0,
      pinCount: 0,
      snapshotAtSeq: 90_053, // leaves 9,950 tail events so 50th submitted command triggers 10,000-event periodic snapshot
    });
    expect(seededSeq).toBe(100_003);

    const runResults: Array<{ readonly maxMs: number; readonly medianMs: number; readonly extraWaitMs: number; readonly bytes: number }> = [];
    for (let attempt = 0; attempt < PERF_REPEAT_RUNS; attempt += 1) {
      const dataDir = makeTempDataDir();
      cpSync(templateDir, dataDir, { recursive: true });
      const daemon = await spawnSd2dRun(dataDir);
      const { connection } = await connectDaemon({ dataDir, token: aliceTok });

      const latenciesMs: number[] = [];
      for (let i = 1; i <= 100; i += 1) {
        const t0 = performance.now();
        const res = await connection.submit({
          id: `snap-lat-${String(i)}`,
          type: 'item.pin',
          actor: 'alice',
          expectedRev: 1,
          payload: { itemId: `item-${String(i)}` },
        });
        const dt = performance.now() - t0;
        expect(res.outcome).toBe('accepted');
        latenciesMs.push(dt);
      }

      const roDb = new DatabaseSync(join(dataDir, 'log.db'), { readOnly: true });
      const snapRow = roDb.prepare('SELECT seq, length(state_json) AS bytes FROM snapshot WHERE id = 1').get();
      roDb.close();
      expect(snapRow?.seq).toBe(100_053);

      const sorted = [...latenciesMs].sort((a, b) => a - b);
      const medianMs = sorted[Math.floor(sorted.length / 2)] ?? 0;
      const maxMs = sorted[sorted.length - 1] ?? 0;
      const extraWaitMs = Math.max(0, maxMs - medianMs);
      runResults.push({
        maxMs,
        medianMs,
        extraWaitMs,
        bytes: Number(snapRow?.bytes ?? 0),
      });

      await connection.close();
      await daemon.stopGracefully();
    }

    const best = runResults.reduce((a, b) => (b.extraWaitMs < a.extraWaitMs ? b : a));
    console.log(
      `[perf] snapshot_pause_100k_items min_max_ms=${best.maxMs.toFixed(1)} median_ms=${best.medianMs.toFixed(1)} min_extra_wait_ms=${best.extraWaitMs.toFixed(1)} snapshot_bytes=${String(best.bytes)}`,
    );
    expect(best.maxMs).toBeLessThan(1_000);
    expect(best.extraWaitMs).toBeLessThan(1_000);
  });

  it('5. replays 200k signal.recorded events without snapshot and caps 200k-signal snapshot pause under 1s (§3.4)', async () => {
    const bodyText = 'perf_signal_body_payload_0123456789';
    const bodyBuf = Buffer.from(bodyText, 'utf8');
    const bodyHash = sha256Hex(bodyBuf);
    const bodyBytes = bodyBuf.byteLength;

    const seedSignalLedger = (dataDir: string, count: number, snapshotAtSeq?: number): number => {
      const store = openStore({ dataDir, now: () => 1 });
      let state: State = initialState();
      let snapshotJson: string | undefined;
      let seq = 0;
      let batchIndex = 0;
      const baseAt = Math.max(1, Date.now() - 10_000);
      const chunkSize = 4000;
      let done = 0;

      while (done < count) {
        let take = Math.min(chunkSize, count - done);
        if (snapshotAtSeq !== undefined && seq < snapshotAtSeq && seq + take > snapshotAtSeq) {
          take = snapshotAtSeq - seq;
        }
        const cmdId = `seed-sig-${String(batchIndex)}`;
        batchIndex += 1;
        const events: Event[] = [];
        for (let i = 0; i < take; i += 1) {
          const n = done + i + 1;
          events.push({
            type: 'signal.recorded',
            v: EVENT_FORMAT_VERSION,
            at: baseAt,
            causedBy: cmdId,
            actor: 'system',
            payload: {
              skeleton: {
                signalId: `v1ledger:om_test_${String(n)}`,
                source: 'v1ledger',
                sourceId: `om_test_${String(n)}`,
                channel: { id: 'oc_test_perf', kind: 'group' },
                sender: { ref: 'ou_test_perf', kind: 'human' },
                sentAt: baseAt,
                refs: { mentions: [] },
                contentType: 'text',
                bodyHash,
                bodyBytes,
              },
            },
          });
        }
        const cmdBodyBuf = Buffer.from(JSON.stringify({ id: cmdId, actor: 'system', payload: {} }), 'utf8');
        store.appendCommand({
          outcome: 'accepted',
          id: cmdId,
          bodyBytes: cmdBodyBuf,
          bodyHash: sha256Hex(cmdBodyBuf),
          principal: 'system:admin',
          at: baseAt,
          events: events.map(toEnvelope),
        });
        if (snapshotAtSeq !== undefined) {
          for (const ev of events) {
            state = evolve(state, ev);
          }
        }
        seq += events.length;
        if (snapshotAtSeq !== undefined && seq === snapshotAtSeq && snapshotJson === undefined) {
          snapshotJson = JSON.stringify(state);
        }
        done += take;
      }

      if (snapshotAtSeq !== undefined) {
        if (snapshotJson === undefined) {
          throw new Error(`Did not reach snapshotAtSeq=${String(snapshotAtSeq)}`);
        }
        store.writeSnapshot({
          seq: snapshotAtSeq,
          fingerprint: EXPECTED_SNAPSHOT_FINGERPRINT,
          stateJson: snapshotJson,
          createdAt: baseAt,
        });
      }
      store.close();
      return seq;
    };

    // Part A: 200k signal replay without snapshot (min of 5 runs)
    const tplReplayDir = makeTempDataDir();
    const replayTok = await addTokenViaCli(tplReplayDir, 'system:admin');
    expect(seedSignalLedger(tplReplayDir, 200_000)).toBe(200_000);

    const replayTimingsMs: number[] = [];
    for (let attempt = 0; attempt < PERF_REPEAT_RUNS; attempt += 1) {
      const replayDir = makeTempDataDir();
      cpSync(tplReplayDir, replayDir, { recursive: true });
      const tReplay0 = performance.now();
      const dReplay = await spawnSd2dRun(replayDir);
      const replayMs = performance.now() - tReplay0;
      replayTimingsMs.push(replayMs);
      const { connection: cReplay } = await connectDaemon({ dataDir: replayDir, token: replayTok });
      const sig1 = await cReplay.signalGet('v1ledger:om_test_1');
      const sigLast = await cReplay.signalGet('v1ledger:om_test_200000');
      expect(sig1.seq).toBe(200_000);
      expect(sigLast.signal.bodyHash).toBe(bodyHash);
      await cReplay.close();
      await dReplay.stopGracefully();
    }
    const minReplayMs = Math.min(...replayTimingsMs);
    console.log(`[perf] daemon_replay_200k_signals_min_ms=${minReplayMs.toFixed(1)}`);
    expect(minReplayMs).toBeLessThan(60_000);

    // Part B: 200k signals snapshot pause <= 1s (min of 5 runs)
    const tplSnapDir = makeTempDataDir();
    const snapTok = await addTokenViaCli(tplSnapDir, 'system:admin');
    expect(seedSignalLedger(tplSnapDir, 200_000, 190_050)).toBe(200_000);

    const newBody = 'SNAPSHOT_BODY_SECRET_MUST_NOT_APPEAR';
    const newBuf = Buffer.from(newBody, 'utf8');
    const newHash = sha256Hex(newBuf);

    const snapResults: Array<{ readonly maxMs: number; readonly medianMs: number; readonly extraWaitMs: number; readonly bytes: number }> = [];
    for (let attempt = 0; attempt < PERF_REPEAT_RUNS; attempt += 1) {
      const snapDir = makeTempDataDir();
      cpSync(tplSnapDir, snapDir, { recursive: true });
      const dSnap = await spawnSd2dRun(snapDir);
      const { connection: cSnap } = await connectDaemon({ dataDir: snapDir, token: snapTok });

      const latenciesMs: number[] = [];
      for (let i = 1; i <= 100; i += 1) {
        const n = 200_000 + i;
        const t0 = performance.now();
        const res = await cSnap.signalIngest(
          {
            id: `sig:v1ledger:om_test_${String(n)}:rec`,
            type: 'signal.record',
            actor: 'system',
            payload: {
              skeleton: {
                signalId: `v1ledger:om_test_${String(n)}`,
                source: 'v1ledger',
                sourceId: `om_test_${String(n)}`,
                channel: { id: 'oc_test_perf', kind: 'group' },
                sender: { ref: 'ou_test_perf', kind: 'human' },
                sentAt: 1_700_000_000_000,
                refs: { mentions: [] },
                contentType: 'text',
                bodyHash: newHash,
                bodyBytes: newBuf.byteLength,
              },
            },
          },
          newBody,
        );
        const dt = performance.now() - t0;
        expect(res.outcome).toBe('accepted');
        latenciesMs.push(dt);
      }

      const roDb = new DatabaseSync(join(snapDir, 'log.db'), { readOnly: true });
      const snapRow = roDb
        .prepare('SELECT seq, length(state_json) AS bytes, state_json FROM snapshot WHERE id = 1')
        .get();
      roDb.close();
      expect(snapRow?.seq).toBe(200_050);
      expect(String(snapRow?.state_json ?? '')).not.toContain(newBody);

      const sorted = [...latenciesMs].sort((a, b) => a - b);
      const medianMs = sorted[Math.floor(sorted.length / 2)] ?? 0;
      const maxMs = sorted[sorted.length - 1] ?? 0;
      const extraWaitMs = Math.max(0, maxMs - medianMs);
      snapResults.push({
        maxMs,
        medianMs,
        extraWaitMs,
        bytes: Number(snapRow?.bytes ?? 0),
      });

      await cSnap.close();
      await dSnap.stopGracefully();
    }

    const bestSnap = snapResults.reduce((a, b) => (b.extraWaitMs < a.extraWaitMs ? b : a));
    console.log(
      `[perf] snapshot_pause_200k_signals min_max_ms=${bestSnap.maxMs.toFixed(1)} median_ms=${bestSnap.medianMs.toFixed(1)} min_extra_wait_ms=${bestSnap.extraWaitMs.toFixed(1)} snapshot_bytes=${String(bestSnap.bytes)}`,
    );
    expect(bestSnap.maxMs).toBeLessThan(1_000);
    expect(bestSnap.extraWaitMs).toBeLessThan(1_000);
  });
});
