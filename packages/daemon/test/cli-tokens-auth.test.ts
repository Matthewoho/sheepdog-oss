import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import {
  connectDaemon,
  connectSocket,
  enqueueCommandToDisk,
  validateSocketPath,
} from '@sheepdog/client';
import { deepEqualUnknown, startDaemon } from '../src/index.js';
import {
  addTokenViaCli,
  bootstrapLedger,
  cleanupHarness,
  createClient,
  makeTempDataDir,
  runSd2dCli,
  spawnCrashChild,
  spawnSd2dRun,
  verifyViaCli,
  waitForProcessExit,
} from './helpers/daemon-harness.js';

function sendRawSocketLines(
  sockPath: string,
  lines: readonly string[],
  expectedReplies: number,
): Promise<Array<{ id: string; ok: boolean; error?: { code: string; message?: string }; result?: unknown }>> {
  return new Promise((resolveWire, rejectWire) => {
    const sock = createConnection(sockPath);
    let buf = '';
    const replies: Array<{
      id: string;
      ok: boolean;
      error?: { code: string; message?: string };
      result?: unknown;
    }> = [];
    sock.once('error', rejectWire);
    sock.on('connect', () => {
      for (const line of lines) {
        sock.write(`${line}\n`);
      }
    });
    sock.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let nl = buf.indexOf('\n');
      while (nl !== -1) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (line.trim().length > 0) {
          replies.push(
            JSON.parse(line) as {
              id: string;
              ok: boolean;
              error?: { code: string; message?: string };
              result?: unknown;
            },
          );
          if (replies.length >= expectedReplies) {
            sock.end();
            resolveWire(replies);
          }
        }
        nl = buf.indexOf('\n');
      }
    });
  });
}

async function waitUntilCondition(
  predicate: () => Promise<boolean> | boolean,
  timeoutMs = 5000,
  stepMs = 20,
): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (await predicate()) {
      return;
    }
    await new Promise<void>((resolveWait) => setTimeout(resolveWait, stepMs));
  }
  throw new Error(`Condition not met within ${String(timeoutMs)}ms`);
}

afterEach(async () => {
  await cleanupHarness();
});

describe('@sheepdog/daemon CLI, tokens, IPC methods, S11, and S12', () => {
  it('requires explicit --data-dir across run, verify, and token subcommands', async () => {
    for (const args of [
      ['run'],
      ['verify'],
      ['token', 'add', '--principal', 'party:alice'],
      ['token', 'list'],
      ['token', 'revoke', '--principal', 'party:alice'],
    ]) {
      const res = await runSd2dCli(args);
      expect(res.status, `Expected non-zero exit for: ${args.join(' ')}`).not.toBe(0);
    }
  });

  it('rejects overlong Unix socket path on startup without truncation', async () => {
    const base = makeTempDataDir();
    const longDir = join(base, 'd'.repeat(90));
    mkdirSync(longDir, { recursive: true, mode: 0o700 });

    await expect(startDaemon({ dataDir: longDir })).rejects.toThrow(/exceeds platform limit/i);

    const res = await runSd2dCli(['run', '--data-dir', longDir]);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('exceeds platform limit');
    expect(existsSync(join(longDir, 'log.db'))).toBe(false);
    expect(() => validateSocketPath(join(longDir, 'sock'))).toThrow();
  });

  it('manages tokens via sd2d token add/list/revoke with live effect on new and open connections (S12)', async () => {
    const dataDir = makeTempDataDir();
    const sysToken = await addTokenViaCli(dataDir, 'system:admin');
    const aliceToken = await addTokenViaCli(dataDir, 'party:alice');
    const bobToken = await addTokenViaCli(dataDir, 'party:bob');

    expect(sysToken.length).toBe(64);
    expect(statSync(join(dataDir, 'tokens.json')).mode & 0o777).toBe(0o600);

    const listRes = await runSd2dCli(['token', 'list', '--data-dir', dataDir]);
    expect(listRes.status).toBe(0);
    expect(listRes.stdout.trim().split('\n')).toEqual([
      'system:admin',
      'party:alice',
      'party:bob',
    ]);
    expect(listRes.stdout).not.toContain(sysToken);
    expect(listRes.stdout).not.toContain(aliceToken);
    expect(listRes.stdout).not.toContain(bobToken);

    const daemon = await spawnSd2dRun(dataDir);
    await bootstrapLedger(dataDir, sysToken, [
      { partyId: 'alice', kind: 'seat', roles: ['owner', 'triage'] },
      { partyId: 'bob', kind: 'seat', roles: [] },
    ]);

    // Open connection authenticated as bob before revocation
    const { connection: bobOpenConn } = await connectDaemon({ dataDir, token: bobToken });
    const okItem = await bobOpenConn.submit({
      id: 'c-bob-1',
      type: 'item.open',
      actor: 'bob',
      payload: { itemId: 'item-1', title: 'Before revoke' },
    });
    expect(okItem.outcome).toBe('accepted');

    // Revoke bob live while daemon is running
    const revokeRes = await runSd2dCli([
      'token',
      'revoke',
      '--data-dir',
      dataDir,
      '--principal',
      'party:bob',
    ]);
    expect(revokeRes.status).toBe(0);

    // Revoking non-existent principal returns non-zero
    const revokeMissing = await runSd2dCli([
      'token',
      'revoke',
      '--data-dir',
      dataDir,
      '--principal',
      'party:nobody',
    ]);
    expect(revokeMissing.status).toBe(1);

    // Existing open bob connection immediately gets unauthenticated on next call
    await expect(
      bobOpenConn.submit({
        id: 'c-bob-2',
        type: 'item.open',
        actor: 'bob',
        payload: { itemId: 'item-2', title: 'After revoke' },
      }),
    ).rejects.toMatchObject({ code: 'unauthenticated' });
    await bobOpenConn.close();

    // New connection with revoked token fails
    await expect(connectDaemon({ dataDir, token: bobToken })).rejects.toMatchObject({
      code: 'unauthenticated',
    });

    // Newly added token while daemon is running works immediately
    const bobToken2 = await addTokenViaCli(dataDir, 'party:bob');
    const bobClient2 = createClient(dataDir, bobToken2);
    const afterReAdd = await bobClient2.submit({
      id: 'c-bob-3',
      type: 'item.open',
      actor: 'bob',
      payload: { itemId: 'item-3', title: 'After re-add' },
    });
    expect(afterReAdd).toMatchObject({ outcome: 'accepted' });

    // Concurrent sd2d token add calls must not overwrite each other (§4.2)
    const concurrentTokens = await Promise.all(
      Array.from({ length: 8 }, (_, idx) =>
        addTokenViaCli(dataDir, `party:conc-${String(idx)}`),
      ),
    );
    expect(concurrentTokens.length).toBe(8);
    expect(new Set(concurrentTokens).size).toBe(8);
    const listAfterConc = await runSd2dCli(['token', 'list', '--data-dir', dataDir]);
    expect(listAfterConc.status).toBe(0);
    const listedPrincipals = listAfterConc.stdout.trim().split('\n');
    for (let idx = 0; idx < 8; idx += 1) {
      expect(listedPrincipals).toContain(`party:conc-${String(idx)}`);
    }

    // Stale dead-PID .tokens.lock and dead-PID .tokens.json.tmp.* cleanup (Y19, Y20)
    const deadLockerChild = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
    const deadLockPid = deadLockerChild.pid;
    expect(typeof deadLockPid).toBe('number');
    await waitForProcessExit(deadLockerChild);

    const staleLockDir = makeTempDataDir();
    writeFileSync(join(staleLockDir, '.tokens.lock'), JSON.stringify({ pid: deadLockPid }), {
      encoding: 'utf8',
      mode: 0o600,
    });
    const staleRecoverToken = await addTokenViaCli(staleLockDir, 'system:admin');
    expect(staleRecoverToken.length).toBe(64);
    expect(existsSync(join(staleLockDir, '.tokens.lock'))).toBe(false);

    const orphanTmpPath = join(staleLockDir, `.tokens.json.tmp.${String(deadLockPid)}.orphan`);
    writeFileSync(orphanTmpPath, '{"partial":true', { encoding: 'utf8', mode: 0o600 });
    const cleanBootDaemon = await spawnSd2dRun(staleLockDir);
    expect(existsSync(orphanTmpPath)).toBe(false);
    await cleanBootDaemon.stopGracefully();

    // Revoke CLI must reject --token argument and never echo credential to stderr (§4.2)
    const cliCredProbe = randomBytes(16).toString('hex');
    const badRevokeFlag = await runSd2dCli([
      'token',
      'revoke',
      '--data-dir',
      dataDir,
      '--token',
      cliCredProbe,
    ]);
    expect(badRevokeFlag.status).not.toBe(0);
    expect(badRevokeFlag.stderr).not.toContain(cliCredProbe);

    const badRevokeEq = await runSd2dCli([
      'token',
      'revoke',
      '--data-dir',
      dataDir,
      `--token=${cliCredProbe}`,
    ]);
    expect(badRevokeEq.status).not.toBe(0);
    expect(badRevokeEq.stderr).not.toContain(cliCredProbe);

    // Check Spec §2.1 directory cleanliness & 0600 file permissions while daemon runs
    const allowedDataDirName = (name: string): boolean =>
      name === 'log.db' ||
      name === 'log.db-wal' ||
      name === 'log.db-shm' ||
      name === 'sock' ||
      name === 'queue' ||
      name === 'tokens.json' ||
      name.startsWith('writer.');
    for (const entry of readdirSync(dataDir, { withFileTypes: true })) {
      expect(allowedDataDirName(entry.name), `Unexpected dataDir entry '${entry.name}'`).toBe(
        true,
      );
      if (entry.isFile() || entry.isSocket()) {
        expect(statSync(join(dataDir, entry.name)).mode & 0o777).toBe(0o600);
      }
    }

    const code = await daemon.stopGracefully();
    expect(code).toBe(0);

    // Enqueue an offline command with bobToken2 so queue files are also scanned for S12
    const offlineRes = await bobClient2.submit({
      id: 'c-bob-queued-s12',
      type: 'item.open',
      actor: 'bob',
      payload: { itemId: 'item-queued-s12', title: 'Queued S12' },
    });
    expect(offlineRes).toEqual({ queued: true, id: 'c-bob-queued-s12' });

    // S12: Verify no secret token appears in log.db, daemon stderr logs, or queue files
    const dbBytes = readFileSync(join(dataDir, 'log.db'));
    const stderrText = daemon.stderrLines.join('\n');
    const queueFilesText = readdirSync(join(dataDir, 'queue'))
      .filter((name) => name.endsWith('.json'))
      .map((name) => readFileSync(join(dataDir, 'queue', name), 'utf8'))
      .join('\n');
    expect(queueFilesText.length).toBeGreaterThan(0);

    for (const secret of [sysToken, aliceToken, bobToken, bobToken2, ...concurrentTokens]) {
      expect(dbBytes.indexOf(Buffer.from(secret, 'utf8'))).toBe(-1);
      expect(stderrText).not.toContain(secret);
      expect(queueFilesText).not.toContain(secret);
    }
  });

  it('enforces unauthenticated health-only rule across all 8 methods, strict keys, S11 actor binding, and query.state restriction', async () => {
    const dataDir = makeTempDataDir();
    const sysToken = await addTokenViaCli(dataDir, 'system:admin');
    const aliceToken = await addTokenViaCli(dataDir, 'party:alice');

    const daemon = await spawnSd2dRun(dataDir);
    await bootstrapLedger(dataDir, sysToken, [
      { partyId: 'alice', kind: 'seat', roles: ['owner', 'triage'] },
      { partyId: 'bob', kind: 'seat', roles: [] },
    ]);

    // Seed an item and obligation so pre-hello queries target real existing entities
    const { connection: seedConn } = await connectDaemon({ dataDir, token: aliceToken });
    await seedConn.submit({
      id: 'pre-open',
      type: 'item.open',
      actor: 'alice',
      payload: { itemId: 'item-1', title: 'Pre-existing item' },
    });
    await seedConn.submit({
      id: 'pre-ob',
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
    await seedConn.close();

    // Unauthenticated connection may only call health; all 6 other post-hello methods reject
    const unauthConn = await connectSocket(dataDir);
    const health0 = await unauthConn.health();
    expect(health0.seq).toBe(5);
    expect(health0.lastAt).not.toBeNull();
    expect(health0.queueDepth).toBe(0);

    for (const call of [
      () => unauthConn.queryState(),
      () => unauthConn.readEvents(0, 10),
      () => unauthConn.commandResult('boot-policy'),
      () => unauthConn.queryItem('item-1'),
      () => unauthConn.queryObligation('ob-1'),
      () =>
        unauthConn.submit({
          id: 'unauth-cmd',
          type: 'item.open',
          actor: 'alice',
          payload: { itemId: 'i1', title: 'x' },
        }),
    ]) {
      await expect(call()).rejects.toMatchObject({ code: 'unauthenticated' });
    }

    // Wrong token fails hello with unauthenticated; blank token fails with bad_request
    await expect(unauthConn.hello(randomBytes(16).toString('hex'))).rejects.toMatchObject({
      code: 'unauthenticated',
    });
    await expect(unauthConn.hello('   ')).rejects.toMatchObject({ code: 'bad_request' });

    // Strict schema check across all 8 methods: extra top-level keys AND extra params keys -> bad_request
    const sockPath = join(dataDir, 'sock');
    const preHelloStrict = await sendRawSocketLines(
      sockPath,
      [
        JSON.stringify({ id: 'h-extra-top', method: 'health', params: {}, extra: 1 }),
        JSON.stringify({ id: 'h-extra-par', method: 'health', params: { extra: 1 } }),
        JSON.stringify({ id: 'hi-extra-top', method: 'hello', params: { token: aliceToken }, extra: 1 }),
        JSON.stringify({ id: 'hi-extra-par', method: 'hello', params: { token: aliceToken, extra: 1 } }),
      ],
      4,
    );
    for (const rep of preHelloStrict) {
      expect(rep).toMatchObject({ ok: false, error: { code: 'bad_request' } });
    }

    const postHelloStrict = await sendRawSocketLines(
      sockPath,
      [
        JSON.stringify({ id: 'auth', method: 'hello', params: { token: sysToken } }),
        JSON.stringify({
          id: 'sub-top',
          method: 'submit',
          params: { command: { id: 'x1', type: 'item.pin', actor: 'system', payload: { itemId: 'item-1' } } },
          extra: 1,
        }),
        JSON.stringify({
          id: 'sub-par',
          method: 'submit',
          params: {
            command: { id: 'x2', type: 'item.pin', actor: 'system', payload: { itemId: 'item-1' } },
            extra: 1,
          },
        }),
        JSON.stringify({ id: 'cr-top', method: 'command.result', params: { id: 'boot-policy' }, extra: 1 }),
        JSON.stringify({ id: 'cr-par', method: 'command.result', params: { id: 'boot-policy', extra: 1 } }),
        JSON.stringify({ id: 'ev-top', method: 'events.read', params: { afterSeq: 0, limit: 5 }, extra: 1 }),
        JSON.stringify({ id: 'ev-par', method: 'events.read', params: { afterSeq: 0, limit: 5, extra: 1 } }),
        JSON.stringify({ id: 'qi-top', method: 'query.item', params: { id: 'item-1' }, extra: 1 }),
        JSON.stringify({ id: 'qi-par', method: 'query.item', params: { id: 'item-1', extra: 1 } }),
        JSON.stringify({ id: 'qo-top', method: 'query.obligation', params: { id: 'ob-1' }, extra: 1 }),
        JSON.stringify({ id: 'qo-par', method: 'query.obligation', params: { id: 'ob-1', extra: 1 } }),
        JSON.stringify({ id: 'qs-top', method: 'query.state', params: {}, extra: 1 }),
        JSON.stringify({ id: 'qs-par', method: 'query.state', params: { extra: 1 } }),
      ],
      13,
    );
    expect(postHelloStrict[0]).toMatchObject({ id: 'auth', ok: true });
    for (const rep of postHelloStrict.slice(1)) {
      expect(rep, `Expected bad_request for ${rep.id}`).toMatchObject({
        ok: false,
        error: { code: 'bad_request' },
      });
    }

    // Authenticate as alice, then check double-hello fails with bad_request
    expect(await unauthConn.hello(aliceToken)).toEqual({ principal: 'party:alice' });
    await expect(unauthConn.hello(aliceToken)).rejects.toMatchObject({ code: 'bad_request' });

    // S11: party:alice cannot submit as bob or system
    await expect(
      unauthConn.submit({
        id: 'forbid-bob',
        type: 'item.open',
        actor: 'bob',
        payload: { itemId: 'i-forbid', title: 'no' },
      }),
    ).rejects.toMatchObject({ code: 'forbidden_actor' });

    await expect(
      unauthConn.submit({
        id: 'forbid-sys',
        type: 'policy.apply',
        actor: 'system',
        payload: {
          version: 'v2',
          params: { archiveAfterMs: 1, reopenWindowMs: 1, defaultClaimWindowMs: 1 },
        },
      }),
    ).rejects.toMatchObject({ code: 'forbidden_actor' });

    // party:alice cannot call query.state
    await expect(unauthConn.queryState()).rejects.toMatchObject({ code: 'forbidden_method' });
    await unauthConn.close();

    // system:* cannot submit as party:alice
    const { connection: sysConn } = await connectDaemon({ dataDir, token: sysToken });
    await expect(
      sysConn.submit({
        id: 'sys-as-alice',
        type: 'item.open',
        actor: 'alice',
        payload: { itemId: 'i-forbid-2', title: 'no' },
      }),
    ).rejects.toMatchObject({ code: 'forbidden_actor' });

    // forbidden_actor must NOT be recorded in commands
    await expect(sysConn.commandResult('forbid-bob')).rejects.toMatchObject({ code: 'not_found' });
    await expect(sysConn.commandResult('forbid-sys')).rejects.toMatchObject({ code: 'not_found' });
    await expect(sysConn.commandResult('sys-as-alice')).rejects.toMatchObject({
      code: 'not_found',
    });

    const fullState = await sysConn.queryState();
    expect(fullState.seq).toBe(5);

    await sysConn.close();
    await daemon.stopGracefully();

    const verifyRes = await verifyViaCli(dataDir);
    expect(verifyRes.status).toBe(0);
    expect(verifyRes.report.ok).toBe(true);
    expect(verifyRes.report.commandCount).toBe(5);
  });

  it('supports all 8 IPC methods, waitMs long-poll wakeup, bad_request, internal, and shutting_down', async () => {
    const dataDir = makeTempDataDir();
    const sysToken = await addTokenViaCli(dataDir, 'system:admin');
    const aliceToken = await addTokenViaCli(dataDir, 'party:alice');

    const daemon = await spawnSd2dRun(dataDir);
    await bootstrapLedger(dataDir, sysToken, [
      { partyId: 'alice', kind: 'seat', roles: ['owner', 'triage'] },
      { partyId: 'bob', kind: 'seat', roles: [] },
    ]);

    const { connection: aliceConn } = await connectDaemon({ dataDir, token: aliceToken });
    const { connection: waiterConn } = await connectDaemon({ dataDir, token: aliceToken });

    // Create item + obligation
    const openRes = await aliceConn.submit({
      id: 'c-open',
      type: 'item.open',
      actor: 'alice',
      payload: { itemId: 'item-1', title: 'Test item' },
    });
    expect(openRes.outcome).toBe('accepted');

    const obRes = await aliceConn.submit({
      id: 'c-ob',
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
    expect(obRes.outcome).toBe('accepted');

    // query.item & query.obligation & not_found
    const qItem = await aliceConn.queryItem('item-1');
    expect(qItem.progress).toEqual({
      phase: 'active',
      waitingOn: ['bob'],
      openObligations: ['ob-1'],
    });
    expect(qItem.seq).toBe(5);
    await expect(aliceConn.queryItem('missing-item')).rejects.toMatchObject({ code: 'not_found' });

    const qOb = await aliceConn.queryObligation('ob-1');
    expect(qOb.holders).toEqual(['bob']);
    expect(qOb.seq).toBe(5);
    await expect(aliceConn.queryObligation('missing-ob')).rejects.toMatchObject({
      code: 'not_found',
    });

    // command.result matches submit reply
    const cmdRes = await aliceConn.commandResult('c-ob');
    expect(cmdRes).toEqual(obRes);

    // events.read waitMs returns empty on timeout
    const tEmpty0 = performance.now();
    const emptyRead = await waiterConn.readEvents(5, 10, 60);
    expect(emptyRead).toEqual({ events: [], lastSeq: 5 });
    expect(performance.now() - tEmpty0).toBeGreaterThanOrEqual(45);

    // events.read waitMs wakes immediately when new event commits
    const waitPromise = waiterConn.readEvents(5, 10, 5000);
    const pinRes = await aliceConn.submit({
      id: 'c-pin',
      type: 'item.pin',
      actor: 'alice',
      expectedRev: 1,
      payload: { itemId: 'item-1' },
    });
    expect(pinRes.outcome).toBe('accepted');
    const wokeRead = await waitPromise;
    expect(wokeRead.lastSeq).toBe(6);
    expect(wokeRead.events.length).toBe(1);
    expect(wokeRead.events[0]?.event.type).toBe('item.pinned');

    // Caller-supplied `at` is rejected on wire with bad_request (and malformed JSON too)
    const wireErrors = await new Promise<Array<{ id: string; ok: boolean; error?: { code: string } }>>(
      (resolveWire, rejectWire) => {
        const sock = createConnection(join(dataDir, 'sock'));
        let buf = '';
        const replies: Array<{ id: string; ok: boolean; error?: { code: string } }> = [];
        sock.once('error', rejectWire);
        sock.on('connect', () => {
          sock.write(
            `${JSON.stringify({ id: 'h1', method: 'hello', params: { token: aliceToken } })}\n`,
          );
          sock.write(
            `${JSON.stringify({
              id: 'w-at',
              method: 'submit',
              params: {
                command: {
                  id: 'c-with-at',
                  type: 'item.unpin',
                  actor: 'alice',
                  at: 99999,
                  expectedRev: 2,
                  payload: { itemId: 'item-1' },
                },
              },
            })}\n`,
          );
          sock.write('{not-valid-json\n');
        });
        sock.on('data', (chunk) => {
          buf += chunk.toString('utf8');
          let nl = buf.indexOf('\n');
          while (nl !== -1) {
            const line = buf.slice(0, nl);
            buf = buf.slice(nl + 1);
            if (line.trim().length > 0) {
              replies.push(
                JSON.parse(line) as { id: string; ok: boolean; error?: { code: string } },
              );
              if (replies.length >= 3) {
                sock.end();
                resolveWire(replies);
              }
            }
            nl = buf.indexOf('\n');
          }
        });
      },
    );
    expect(wireErrors[0]).toMatchObject({ id: 'h1', ok: true });
    expect(wireErrors[1]).toMatchObject({ id: 'w-at', ok: false, error: { code: 'bad_request' } });
    expect(wireErrors[2]).toMatchObject({ ok: false, error: { code: 'bad_request' } });

    await aliceConn.close();
    await waiterConn.close();
    await daemon.stopGracefully();

    // Test consecutive storage failures -> internal error (no evolve) -> exit 1 on 3rd failure
    const failDir = makeTempDataDir();
    const failSysTok = await addTokenViaCli(failDir, 'system:admin');
    const setupDaemon = await spawnSd2dRun(failDir);
    await bootstrapLedger(failDir, failSysTok, [
      { partyId: 'alice', kind: 'seat', roles: ['owner', 'triage'] },
    ]);
    await setupDaemon.stopGracefully();

    const failChild = await spawnCrashChild({
      dataDir: failDir,
      maxConsecutiveStorageFailures: 3,
      tickIntervalMs: 0,
      queuePollIntervalMs: 0,
    });

    // Inject SQLite write failure via a trigger on commands table while daemon runs
    const rawDb = new DatabaseSync(join(failDir, 'log.db'));
    rawDb.exec(
      "CREATE TRIGGER test_fail_insert BEFORE INSERT ON commands BEGIN SELECT RAISE(ABORT, 'simulated disk full'); END;",
    );
    rawDb.close();

    const { connection: failConn } = await connectDaemon({ dataDir: failDir, token: failSysTok });
    const stateBeforeStorageFail = await failConn.queryState();
    for (let i = 1; i <= 3; i += 1) {
      await expect(
        failConn.submit({
          id: `fail-cmd-${String(i)}`,
          type: 'item.open',
          actor: 'system',
          payload: { itemId: `i-${String(i)}`, title: 'should fail persist' },
        }),
      ).rejects.toMatchObject({ code: 'internal' });
      if (i < 3) {
        const stateAfterFail = await failConn.queryState();
        expect(deepEqualUnknown(stateAfterFail.state, stateBeforeStorageFail.state)).toBe(true);
        expect(stateAfterFail.seq).toBe(stateBeforeStorageFail.seq);
        await expect(failConn.queryItem(`i-${String(i)}`)).rejects.toMatchObject({
          code: 'not_found',
        });
      }
    }
    const exitInfo = await failChild.waitForExit();
    expect(exitInfo.code).toBe(1);
    expect(failChild.stderrLines.some((l) => l.includes('"event":"storage_append_failed"'))).toBe(
      true,
    );
    await failConn.close().catch(() => undefined);

    // Ensure no leaked commands or evolved state in log.db
    const checkDb = new DatabaseSync(join(failDir, 'log.db'));
    checkDb.exec('DROP TRIGGER test_fail_insert;');
    checkDb.close();
    const postFailVerify = await verifyViaCli(failDir);
    expect(postFailVerify.status).toBe(0);
    expect(postFailVerify.report.seq).toBe(2);
    expect(postFailVerify.report.commandCount).toBe(2);

    // Also test shutting_down IPC error AND SheepdogClient queue fallback during daemon.stop() (§5.2)
    const shutDir = makeTempDataDir();
    const shutTok = await addTokenViaCli(shutDir, 'system:admin');
    const stopHolder: { fn?: () => Promise<void> } = {};
    let signalBeforeCommit: (() => void) | undefined;
    const beforeCommitPromise = new Promise<void>((resolveHook) => {
      signalBeforeCommit = resolveHook;
    });
    const handle = await startDaemon({
      dataDir: shutDir,
      tickIntervalMs: 0,
      queuePollIntervalMs: 0,
      logSink: () => undefined,
      hooks: {
        onBeforeCommit() {
          if (stopHolder.fn !== undefined) {
            void stopHolder.fn();
          }
          signalBeforeCommit?.();
        },
      },
    });
    stopHolder.fn = () => handle.stop();

    const { connection: shutConn } = await connectDaemon({ dataDir: shutDir, token: shutTok });
    const p1 = shutConn.submit({
      id: 'shut-1',
      type: 'policy.apply',
      actor: 'system',
      payload: {
        version: 'v1',
        params: { archiveAfterMs: 1000, reopenWindowMs: 1000, defaultClaimWindowMs: 1000 },
      },
    });
    const p2 = shutConn.submit({
      id: 'shut-2',
      type: 'party.register',
      actor: 'system',
      payload: { partyId: 'alice', kind: 'seat', roles: ['owner'] },
    });
    const shutClient = createClient(shutDir, shutTok);
    const p2Expect = expect(p2).rejects.toMatchObject({ code: 'shutting_down' });
    await beforeCommitPromise;
    const p3 = shutClient.submit({
      id: 'shut-3-client-queued',
      type: 'party.register',
      actor: 'system',
      payload: { partyId: 'bob', kind: 'seat', roles: ['triage'] },
    });
    const r1 = await p1;
    expect(r1.outcome).toBe('accepted');
    await p2Expect;
    expect(await p3).toEqual({ queued: true, id: 'shut-3-client-queued' });
    await shutConn.close().catch(() => undefined);
    await handle.stop();

    expect(readdirSync(join(shutDir, 'queue')).filter((n) => n.endsWith('.json')).length).toBe(1);
    const afterShutDaemon = await spawnSd2dRun(shutDir);
    const { connection: afterShutConn } = await connectDaemon({ dataDir: shutDir, token: shutTok });
    expect((await afterShutConn.commandResult('shut-3-client-queued')).outcome).toBe('accepted');
    await afterShutConn.close();
    await afterShutDaemon.stopGracefully();

    expect(readdirSync(join(dataDir, 'queue'))).toEqual(['rejected']);
  });

  it('exits fatal non-zero on post-commit evolve failure without replying accepted (§3.3)', async () => {
    const dir = makeTempDataDir();
    const sysTok = await addTokenViaCli(dir, 'system:admin');
    const aliceTok = await addTokenViaCli(dir, 'party:alice');
    const setup = await spawnSd2dRun(dir);
    await bootstrapLedger(dir, sysTok, [{ partyId: 'alice', kind: 'seat', roles: ['owner', 'triage'] }]);
    await setup.stopGracefully();

    const child = await spawnCrashChild({
      dataDir: dir,
      throwOnPostCommitEvolve: true,
      tickIntervalMs: 0,
      queuePollIntervalMs: 0,
    });
    const alice = createClient(dir, aliceTok);
    const res = await alice.submit({
      id: 'c-post-evolve-throw',
      type: 'item.open',
      actor: 'alice',
      payload: { itemId: 'item-post-evolve', title: 'Should commit then exit before reply' },
    });
    expect(res).toEqual({ unknown: true, id: 'c-post-evolve-throw' });
    const exitInfo = await child.waitForExit();
    expect(exitInfo.code).toBe(1);

    const fatalLogs = child.stderrLines
      .map((l) => JSON.parse(l) as { event?: string; seq?: number })
      .filter((entry) => entry.event === 'fatal_post_commit_evolve_failed');
    expect(fatalLogs.length).toBe(1);
    expect(fatalLogs[0]?.seq).toBe(3);

    // Command was committed cleanly before exit, so normal reboot finds it without corruption
    const reboot = await spawnSd2dRun(dir);
    const { connection } = await connectDaemon({ dataDir: dir, token: sysTok });
    expect((await connection.commandResult('c-post-evolve-throw')).outcome).toBe('accepted');
    await connection.close();
    await reboot.stopGracefully();
  });

  it('logs background queue errors on corrupt tokens.json and recovers automatically once fixed (§3.3)', async () => {
    const dir = makeTempDataDir();
    const sysTok = await addTokenViaCli(dir, 'system:admin');
    const aliceTok = await addTokenViaCli(dir, 'party:alice');
    const setup = await spawnSd2dRun(dir);
    await bootstrapLedger(dir, sysTok, [{ partyId: 'alice', kind: 'seat', roles: ['owner', 'triage'] }]);
    await setup.stopGracefully();

    const tokensPath = join(dir, 'tokens.json');
    const validTokensJson = readFileSync(tokensPath, 'utf8');

    const child = await spawnCrashChild({
      dataDir: dir,
      tickIntervalMs: 0,
      queuePollIntervalMs: 50,
    });

    writeFileSync(tokensPath, '{broken-tokens-json', 'utf8');
    const queued = enqueueCommandToDisk({
      dataDir: dir,
      token: aliceTok,
      commandId: 'bg-recover-1',
      rawCommandText:
        '{"id":"bg-recover-1","type":"item.open","actor":"alice","payload":{"itemId":"item-bg","title":"Recover"}}',
      queuedAt: 1000,
    });
    expect(queued.queued).toBe(true);

    // Wait via stderr signal (not blind sleep) until background queue failure is logged twice
    await waitUntilCondition(
      () =>
        child.stderrLines.filter((l) => l.includes('"event":"background_queue_failed"')).length >= 2,
    );

    // Queue file MUST remain in queue/ and NOT be moved to rejected/ while tokens.json is corrupt
    expect(readdirSync(join(dir, 'queue')).filter((n) => n.endsWith('.json')).length).toBe(1);
    expect(readdirSync(join(dir, 'queue', 'rejected')).length).toBe(0);

    // Repair tokens.json -> daemon must recover automatically and process queued file
    writeFileSync(tokensPath, validTokensJson, { encoding: 'utf8', mode: 0o600 });
    const unauthProbe = await connectSocket(dir);
    await waitUntilCondition(async () => (await unauthProbe.health()).queueDepth === 0);
    await unauthProbe.close();

    // Runtime symlink inside queue/ must be rejected and moved into queue/rejected/ without following (Y13)
    const runtimeLinkPath = join(dir, 'queue', 'runtime-link.json');
    symlinkSync('nonexistent-rel-target', runtimeLinkPath);
    await waitUntilCondition(
      () =>
        !existsSync(runtimeLinkPath) &&
        readdirSync(join(dir, 'queue', 'rejected')).some((n) => n.endsWith('runtime-link.json')),
    );

    const { connection } = await connectDaemon({ dataDir: dir, token: sysTok });
    const res = await connection.commandResult('bg-recover-1');
    expect(res.outcome).toBe('accepted');
    await connection.close();
    await child.stopGracefully();
  });

  it('logs background tick errors on storage failure or clock failure and recovers (§3.3, Mutation #21)', async () => {
    // 1. Background tick SQLite storage error -> daemon_tick_storage_failed logged -> recovers when fixed
    const dirA = makeTempDataDir();
    const sysTok = await addTokenViaCli(dirA, 'system:admin');
    const aliceTok = await addTokenViaCli(dirA, 'party:alice');
    const setupA = await spawnSd2dRun(dirA);
    await bootstrapLedger(dirA, sysTok, [
      { partyId: 'alice', kind: 'seat', roles: ['owner', 'triage'] },
      { partyId: 'bob', kind: 'seat', roles: [] },
    ]);
    await setupA.stopGracefully();

    const tickChild = await spawnCrashChild({
      dataDir: dirA,
      tickIntervalMs: 25,
      queuePollIntervalMs: 0,
      maxConsecutiveStorageFailures: 50,
    });

    const rawDb = new DatabaseSync(join(dirA, 'log.db'));
    rawDb.exec(
      "CREATE TRIGGER test_fail_daemon_tick BEFORE INSERT ON commands WHEN NEW.principal = 'daemon' BEGIN SELECT RAISE(ABORT, 'simulated background tick disk full'); END;",
    );
    rawDb.close();

    const { connection: connA } = await connectDaemon({ dataDir: dirA, token: sysTok });
    const { connection: aliceA } = await connectDaemon({ dataDir: dirA, token: aliceTok });
    expect(
      (
        await aliceA.submit({
          id: 'bg-tick-open',
          type: 'item.open',
          actor: 'alice',
          payload: { itemId: 'item-bg-tick', title: 'Tick fail test' },
        })
      ).outcome,
    ).toBe('accepted');
    expect(
      (
        await aliceA.submit({
          id: 'bg-tick-ob',
          type: 'obligation.create',
          actor: 'alice',
          payload: {
            obligationId: 'ob-bg-tick',
            itemId: 'item-bg-tick',
            debtor: 'bob',
            creditor: 'alice',
            owes: 'response',
            outcomeBudgetMs: 1,
          },
        })
      ).outcome,
    ).toBe('accepted');

    await waitUntilCondition(
      () => tickChild.stderrLines.filter((l) => l.includes('"event":"daemon_tick_storage_failed"')).length >= 2,
    );

    const dropDb = new DatabaseSync(join(dirA, 'log.db'));
    dropDb.exec('DROP TRIGGER test_fail_daemon_tick;');
    dropDb.close();

    await waitUntilCondition(async () => {
      const q = await connA.queryObligation('ob-bg-tick');
      return (
        q.obligation !== null &&
        typeof q.obligation === 'object' &&
        'status' in q.obligation &&
        q.obligation.status === 'closed'
      );
    });

    await aliceA.close();
    await connA.close();
    await tickChild.stopGracefully();

    // 2. Background tick uncaught exception (clock throw) -> background_tick_failed logged via runExclusive.catch
    const dirB = makeTempDataDir();
    const sysTokB = await addTokenViaCli(dirB, 'system:admin');
    const sinkLines: string[] = [];
    let isListening = false;
    let clockThrewOnce = false;
    const baseTime = 1_000_000;
    const handle = await startDaemon({
      dataDir: dirB,
      tickIntervalMs: 25,
      queuePollIntervalMs: 0,
      logSink: (line) => {
        sinkLines.push(line);
      },
      clock: () => {
        if (isListening && !clockThrewOnce) {
          clockThrewOnce = true;
          throw new Error('simulated background clock fault');
        }
        return baseTime + 50;
      },
    });
    const { connection: bootB } = await connectDaemon({ dataDir: dirB, token: sysTokB });
    await bootB.submit({
      id: 'b-policy',
      type: 'policy.apply',
      actor: 'system',
      payload: {
        version: 'v1',
        params: { archiveAfterMs: 60_000, reopenWindowMs: 30_000, defaultClaimWindowMs: 10_000 },
      },
    });
    isListening = true;

    await waitUntilCondition(() =>
      sinkLines.some((l) => l.includes('"event":"background_tick_failed"')),
    );
    const h = await bootB.health();
    expect(h.seq).toBe(1);
    await bootB.close();
    await handle.stop();
  });
});
