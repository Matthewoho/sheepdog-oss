import { chmodSync, existsSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import {
  FormatVersionMismatchError,
  MissingDataDirError,
  StoreError,
  UnsupportedEventVersionError,
  openStore,
  sha256Hex,
  type StoredEventEnvelope,
} from '../src/index.js';

const createdDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'sd2-store-'));
  createdDirs.push(dir);
  return dir;
}

function makeRawBytes(cmd: Record<string, unknown>): Uint8Array {
  return Buffer.from(JSON.stringify(cmd), 'utf8');
}

function makeEvent(
  causedBy: string,
  at: number,
  type: string,
  payload: Record<string, unknown>,
  v = 1,
): StoredEventEnvelope {
  return {
    type,
    v,
    at,
    causedBy,
    actor: 'system',
    payload,
  };
}

afterEach(() => {
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('@sheepdog/store rules and invariants (Section 2)', () => {
  it('requires explicit non-blank dataDir with no default', () => {
    expect(() => openStore({ dataDir: '' })).toThrow(MissingDataDirError);
    expect(() => openStore({ dataDir: '   ' })).toThrow(MissingDataDirError);
  });

  it('creates 0700 directory, 0600 files, WAL mode, and synchronous=FULL', () => {
    const root = makeTempDir();
    const dataDir = join(root, 'ledger');
    const store = openStore({ dataDir, now: () => 1000 });
    expect(store.getPragmas()).toEqual({
      journalMode: 'wal',
      synchronous: 2,
      foreignKeys: 1,
      busyTimeout: 0,
    });

    const cmdBytes = makeRawBytes({ id: 'c1', type: 'policy.apply', actor: 'system', payload: {} });
    store.appendCommand({
      outcome: 'accepted',
      id: 'c1',
      bodyBytes: cmdBytes,
      bodyHash: sha256Hex(cmdBytes),
      principal: 'system:init',
      at: 1000,
      events: [makeEvent('c1', 1000, 'policy.applied', { version: 'v1' })],
    });
    store.close();

    expect(statSync(dataDir).mode & 0o777).toBe(0o700);
    for (const entry of readdirSync(dataDir)) {
      expect(statSync(join(dataDir, entry)).mode & 0o777).toBe(0o600);
    }
  });

  it('blocks direct SQL UPDATE and DELETE on both events and commands via triggers (S1)', () => {
    const dataDir = makeTempDir();
    const store = openStore({ dataDir, now: () => 100 });
    const bytes = makeRawBytes({ id: 'c1', type: 'policy.apply', actor: 'system', payload: {} });
    store.appendCommand({
      outcome: 'accepted',
      id: 'c1',
      bodyBytes: bytes,
      bodyHash: sha256Hex(bytes),
      principal: 'system:cli',
      at: 100,
      events: [makeEvent('c1', 100, 'policy.applied', { version: 'v1' })],
    });
    store.close();

    const db = new DatabaseSync(join(dataDir, 'log.db'));
    expect(() => db.exec("UPDATE events SET actor = 'mallory' WHERE seq = 1")).toThrow(
      /append-only/i,
    );
    expect(() => db.exec('DELETE FROM events WHERE seq = 1')).toThrow(/append-only/i);
    expect(() => db.exec("UPDATE commands SET principal = 'mallory' WHERE id = 'c1'")).toThrow(
      /append-only/i,
    );
    expect(() => db.exec("DELETE FROM commands WHERE id = 'c1'")).toThrow(/append-only/i);
    db.close();
  });

  it('commits command record and all events in a single atomic transaction (S3)', () => {
    const dataDir = makeTempDir();
    const bytes = makeRawBytes({ id: 'c-multi', type: 'item.handOff', actor: 'alice', payload: {} });

    const storeFailHalf = openStore({
      dataDir,
      hooks: {
        onEventsHalfWritten() {
          throw new Error('simulated crash mid-events');
        },
      },
    });

    expect(() =>
      storeFailHalf.appendCommand({
        outcome: 'accepted',
        id: 'c-multi',
        bodyBytes: bytes,
        bodyHash: sha256Hex(bytes),
        principal: 'party:alice',
        at: 200,
        events: [
          makeEvent('c-multi', 200, 'item.handedOff', { itemId: 'i1' }),
          makeEvent('c-multi', 200, 'obligation.created', { obligationId: 'o1' }),
        ],
      }),
    ).toThrow('simulated crash mid-events');
    expect(storeFailHalf.getHead()).toEqual({ lastSeq: 0, lastAt: 0, commandCount: 0 });
    expect(storeFailHalf.getCommand('c-multi')).toBeUndefined();
    storeFailHalf.close();

    const storeFailBeforeCommit = openStore({
      dataDir,
      hooks: {
        onBeforeCommit() {
          throw new Error('simulated crash before commit');
        },
      },
    });
    expect(() =>
      storeFailBeforeCommit.appendCommand({
        outcome: 'accepted',
        id: 'c-multi',
        bodyBytes: bytes,
        bodyHash: sha256Hex(bytes),
        principal: 'party:alice',
        at: 200,
        events: [
          makeEvent('c-multi', 200, 'item.handedOff', { itemId: 'i1' }),
          makeEvent('c-multi', 200, 'obligation.created', { obligationId: 'o1' }),
        ],
      }),
    ).toThrow('simulated crash before commit');
    storeFailBeforeCommit.close();

    const cleanStore = openStore({ dataDir });
    expect(cleanStore.getHead()).toEqual({ lastSeq: 0, lastAt: 0, commandCount: 0 });
    expect(cleanStore.readEventsAfter(0, 10)).toEqual({ events: [], lastSeq: 0 });
    expect(cleanStore.verifyStructural().ok).toBe(true);
    cleanStore.close();
  });

  it('records rejected commands with null seq bounds and zero events (S9)', () => {
    const dataDir = makeTempDir();
    const store = openStore({ dataDir });
    const bytes = makeRawBytes({ id: 'c-rej', type: 'item.close', actor: 'alice', payload: {} });

    const rec = store.appendCommand({
      outcome: 'rejected',
      id: 'c-rej',
      bodyBytes: bytes,
      bodyHash: sha256Hex(bytes),
      principal: 'party:alice',
      at: 500,
      queuedAt: 450,
      rejection: {
        code: 'invalid_state',
        message: 'Open obligations remain',
        details: { openObligations: ['o1'] },
      },
    });

    expect(rec.outcome).toBe('rejected');
    expect(rec.queuedAt).toBe(450);
    expect(rec.firstSeq).toBeNull();
    expect(rec.lastSeq).toBeNull();
    expect(rec.events).toEqual([]);
    expect(store.readEventsAfter(0, 10)).toEqual({ events: [], lastSeq: 0 });
    expect(store.getCommand('c-rej')?.rejection?.code).toBe('invalid_state');
    expect(store.verifyStructural().ok).toBe(true);
    store.close();
  });

  it('enforces monotonic timestamps and contiguous seq starting at 1', () => {
    const dataDir = makeTempDir();
    const store = openStore({ dataDir });
    const b1 = makeRawBytes({ id: 'c1', type: 'policy.apply', actor: 'system', payload: {} });
    const rec1 = store.appendCommand({
      outcome: 'accepted',
      id: 'c1',
      bodyBytes: b1,
      bodyHash: sha256Hex(b1),
      principal: 'system:cli',
      at: 1000,
      events: [
        makeEvent('c1', 1000, 'policy.applied', { version: 'v1' }),
        makeEvent('c1', 1000, 'party.registered', { partyId: 'a' }),
      ],
    });
    expect(rec1.firstSeq).toBe(1);
    expect(rec1.lastSeq).toBe(2);

    const b2 = makeRawBytes({ id: 'c2', type: 'item.open', actor: 'a', payload: {} });
    expect(() =>
      store.appendCommand({
        outcome: 'accepted',
        id: 'c2',
        bodyBytes: b2,
        bodyHash: sha256Hex(b2),
        principal: 'party:a',
        at: 999,
        events: [makeEvent('c2', 999, 'item.opened', { itemId: 'i1' })],
      }),
    ).toThrow(StoreError);

    expect(() =>
      store.appendCommand({
        outcome: 'accepted',
        id: 'c2',
        bodyBytes: b2,
        bodyHash: 'deadbeef',
        principal: 'party:a',
        at: 1000,
        events: [makeEvent('c2', 1000, 'item.opened', { itemId: 'i1' })],
      }),
    ).toThrow(/bodyHash/i);
    store.close();
  });

  it('refuses unknown meta.format_version on open without migrating', () => {
    const dataDir = makeTempDir();
    const store = openStore({ dataDir });
    store.close();

    const db = new DatabaseSync(join(dataDir, 'log.db'));
    db.exec('UPDATE meta SET format_version = 99 WHERE id = 1');
    db.close();

    expect(() => openStore({ dataDir })).toThrow(FormatVersionMismatchError);
    expect(() => openStore({ dataDir, readOnly: true })).toThrow(FormatVersionMismatchError);
  });

  it('refuses unknown event version v and reports exact seq', () => {
    const dataDir = makeTempDir();
    const store = openStore({ dataDir });
    const b1 = makeRawBytes({ id: 'c1', type: 'policy.apply', actor: 'system', payload: {} });
    store.appendCommand({
      outcome: 'accepted',
      id: 'c1',
      bodyBytes: b1,
      bodyHash: sha256Hex(b1),
      principal: 'system:cli',
      at: 100,
      events: [makeEvent('c1', 100, 'policy.applied', { version: 'v1' })],
    });

    const b2 = makeRawBytes({ id: 'c2', type: 'party.register', actor: 'system', payload: {} });
    expect(() =>
      store.appendCommand({
        outcome: 'accepted',
        id: 'c2',
        bodyBytes: b2,
        bodyHash: sha256Hex(b2),
        principal: 'system:cli',
        at: 200,
        events: [makeEvent('c2', 200, 'party.registered', { partyId: 'a' }, 2)],
      }),
    ).toThrowError(UnsupportedEventVersionError);

    store.close();

    const db = new DatabaseSync(join(dataDir, 'log.db'));
    const badEv = makeEvent('c2', 200, 'party.registered', { partyId: 'a' }, 2);
    db.prepare(
      'INSERT INTO events (seq, command_id, idx, type, v, at, actor, body) VALUES (2, ?, 0, ?, 2, 200, ?, ?)',
    ).run('c2', 'party.registered', 'system', JSON.stringify(badEv));
    db.close();

    const ro = openStore({ dataDir, readOnly: true });
    let caught: unknown;
    try {
      ro.readEventsAfter(0, 10);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(UnsupportedEventVersionError);
    if (caught instanceof UnsupportedEventVersionError) {
      expect(caught.seq).toBe(2);
      expect(caught.message).toContain('2');
    }
    const verifyRes = ro.verifyStructural();
    expect(verifyRes.ok).toBe(false);
    expect(verifyRes.errors.some((e) => e.includes('seq 2'))).toBe(true);
    ro.close();
  });

  it('stores only latest snapshot, supports deletion, and allows read-only verify without creating files', () => {
    const root = makeTempDir();
    const missingDir = join(root, 'missing');
    expect(() => openStore({ dataDir: missingDir, readOnly: true })).toThrow(StoreError);
    expect(existsSync(missingDir)).toBe(false);

    const dataDir = makeTempDir();
    const store = openStore({ dataDir });
    expect(store.readSnapshot()).toBeUndefined();

    store.writeSnapshot({
      seq: 0,
      fingerprint: '@sheepdog/kernel@0.1.0:event-v1',
      stateJson: '{"v":1}',
      createdAt: 100,
    });
    store.writeSnapshot({
      seq: 5,
      fingerprint: '@sheepdog/kernel@0.1.0:event-v1',
      stateJson: '{"v":2}',
      createdAt: 200,
    });
    expect(store.readSnapshot()).toEqual({
      seq: 5,
      fingerprint: '@sheepdog/kernel@0.1.0:event-v1',
      stateJson: '{"v":2}',
      createdAt: 200,
    });

    store.deleteSnapshot();
    expect(store.readSnapshot()).toBeUndefined();
    store.close();

    // Opening a closed ledger read-only creates zero WAL/SHM files even on 0500 dir / 0400 db
    const beforeRo = readdirSync(dataDir).sort();
    chmodSync(join(dataDir, 'log.db'), 0o400);
    chmodSync(dataDir, 0o500);
    try {
      const ro = openStore({ dataDir, readOnly: true });
      expect(ro.verifyStructural().ok).toBe(true);
      ro.close();
      expect(readdirSync(dataDir).sort()).toEqual(beforeRo);
    } finally {
      chmodSync(dataDir, 0o700);
      chmodSync(join(dataDir, 'log.db'), 0o600);
    }
  });

  it('refuses to open ledger when any append-only trigger is missing or altered (§2.3.5)', () => {
    const triggerNames = [
      'events_no_update',
      'events_no_delete',
      'commands_no_update',
      'commands_no_delete',
    ] as const;

    for (const triggerName of triggerNames) {
      const dataDir = makeTempDir();
      const s = openStore({ dataDir });
      s.close();

      const db = new DatabaseSync(join(dataDir, 'log.db'));
      db.exec(`DROP TRIGGER ${triggerName};`);
      db.close();

      expect(() => openStore({ dataDir })).toThrow(new RegExp(triggerName));
      expect(() => openStore({ dataDir, readOnly: true })).toThrow(new RegExp(triggerName));
    }

    // Altered trigger without RAISE(ABORT...) or disabled via WHEN 0 must also be refused
    const alteredDir = makeTempDir();
    const s2 = openStore({ dataDir: alteredDir });
    s2.close();
    const db2 = new DatabaseSync(join(alteredDir, 'log.db'));
    db2.exec('DROP TRIGGER events_no_update;');
    db2.exec('CREATE TRIGGER events_no_update BEFORE UPDATE ON events BEGIN SELECT 1; END;');
    db2.close();
    expect(() => openStore({ dataDir: alteredDir })).toThrow(/events_no_update/);
    expect(() => openStore({ dataDir: alteredDir, readOnly: true })).toThrow(/events_no_update/);

    const dbWhen0 = new DatabaseSync(join(alteredDir, 'log.db'));
    dbWhen0.exec('DROP TRIGGER events_no_update;');
    dbWhen0.exec(
      "CREATE TRIGGER events_no_update BEFORE UPDATE ON events WHEN 0 BEGIN SELECT RAISE(ABORT, 'events table is append-only: UPDATE is forbidden'); END;",
    );
    dbWhen0.close();
    expect(() => openStore({ dataDir: alteredDir })).toThrow(/events_no_update/);
    expect(() => openStore({ dataDir: alteredDir, readOnly: true })).toThrow(/events_no_update/);
  });

  it('enforces monotonic at on rejected commands and catches body.v mismatch in parseEventRow', () => {
    const dataDir = makeTempDir();
    const store = openStore({ dataDir });
    const b1 = makeRawBytes({ id: 'c1', type: 'policy.apply', actor: 'system', payload: {} });
    store.appendCommand({
      outcome: 'accepted',
      id: 'c1',
      bodyBytes: b1,
      bodyHash: sha256Hex(b1),
      principal: 'system:cli',
      at: 500,
      events: [makeEvent('c1', 500, 'policy.applied', { version: 'v1' })],
    });

    const b2 = makeRawBytes({ id: 'c2', type: 'item.pin', actor: 'alice', payload: {} });
    expect(() =>
      store.appendCommand({
        outcome: 'rejected',
        id: 'c2',
        bodyBytes: b2,
        bodyHash: sha256Hex(b2),
        principal: 'party:alice',
        at: 499,
        rejection: { code: 'not_found', message: 'missing' },
      }),
    ).toThrow(StoreError);
    store.close();

    // Row column v=1 while JSON body.v=2
    const db = new DatabaseSync(join(dataDir, 'log.db'));
    const badJsonEv = makeEvent('c3', 600, 'party.registered', { partyId: 'a' }, 2);
    db.prepare(
      'INSERT INTO events (seq, command_id, idx, type, v, at, actor, body) VALUES (2, ?, 0, ?, 1, 600, ?, ?)',
    ).run('c3', 'party.registered', 'system', JSON.stringify(badJsonEv));
    db.close();

    const ro = openStore({ dataDir, readOnly: true });
    expect(() => ro.readEventsAfter(0, 10)).toThrow(UnsupportedEventVersionError);
    ro.close();
  });
});
