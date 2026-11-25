import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SheepdogClient } from '@sheepdog/client';
import { addToken, startDaemon } from '@sheepdog/daemon';
import { StateSchema, getDelivery } from '@sheepdog/kernel';
import { afterEach, describe, expect, it } from 'vitest';
import {
  HostPluginError,
  type DispatchRequest,
  type HostCapabilities,
  type HostHealth,
  type HostPlugin,
  type Run,
  type VerifyResult,
} from '../src/host-contract.js';
import {
  DeliveryRunner,
  isProcessGroupAlive,
  killProcessGroup,
  listRunPidRecords,
  reconcileOrphanRunPids,
  spawnInProcessGroup,
  writeRunPidRecord,
} from '../src/runner/index.js';

const cleanupDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  chmodSync(dir, 0o700);
  cleanupDirs.push(dir);
  return dir;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForFile(path: string, timeoutMs = 4000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(path)) {
      const content = readFileSync(path, 'utf8').trim();
      if (content.length > 0) return content;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for file: ${path}`);
}

async function waitUntil(pred: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('Timed out waiting for condition');
}

const DEFAULT_CAPS: HostCapabilities = {
  steer: true,
  interrupt: 'process_group',
  ownsProcess: true,
  perSessionMcp: true,
  nativeApproval: false,
  sessionRefBeforeSend: true,
  hookFailureMode: 'closed',
  transcriptVerify: true,
};

afterEach(() => {
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('@sheepdog/delivery/runner process-group isolation & DeliveryRunner recovery (P1-5, P1-6, P1-7, M11, M13)', () => {
  it('kills detached leader AND grandchild processes together via killProcessGroup(-pgid) (M11) and reconciles orphans safely', async () => {
    const dir = makeTempDir('sd2-pgid-');
    const grandchildPidFile = join(dir, 'grandchild.pid');

    const leaderScript = [
      "const { spawn } = require('node:child_process');",
      "const { writeFileSync } = require('node:fs');",
      "const gc = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });",
      `writeFileSync(${JSON.stringify(grandchildPidFile)}, String(gc.pid));`,
      'setTimeout(() => {}, 30000);',
    ].join('\n');

    const { child, pid, pgid } = spawnInProcessGroup(process.execPath, ['-e', leaderScript], {
      stdio: 'ignore',
    });

    try {
      const gcPidStr = await waitForFile(grandchildPidFile);
      const gcPid = Number(gcPidStr);
      expect(Number.isSafeInteger(gcPid) && gcPid > 1).toBe(true);
      expect(isPidAlive(pid)).toBe(true);
      expect(isPidAlive(gcPid)).toBe(true);
      expect(isProcessGroupAlive(pgid)).toBe(true);

      await killProcessGroup(pgid, 1000);
      await waitUntil(() => !isPidAlive(pid) && !isPidAlive(gcPid), 3000);
      expect(isPidAlive(pid)).toBe(false);
      expect(isPidAlive(gcPid)).toBe(false);
      expect(isProcessGroupAlive(pgid)).toBe(false);
    } finally {
      child.kill('SIGKILL');
    }

    const orphanSpawn = spawnInProcessGroup(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], {
      stdio: 'ignore',
    });
    const bystanderSpawn = spawnInProcessGroup(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], {
      stdio: 'ignore',
    });
    try {
      writeRunPidRecord(dir, {
        deliveryId: 'del-verified-orphan',
        pid: orphanSpawn.pid,
        pgid: orphanSpawn.pgid,
        startedAt: 1000,
        hostKind: 'antigravity-cli',
      });
      writeRunPidRecord(dir, {
        deliveryId: 'del-unverified-bystander',
        pid: bystanderSpawn.pid,
        pgid: bystanderSpawn.pgid,
        startedAt: 1000,
        hostKind: 'antigravity-cli',
      });
      writeRunPidRecord(dir, {
        deliveryId: 'del-already-dead',
        pid: 9999999,
        pgid: 9999999,
        startedAt: 1000,
        hostKind: 'antigravity-cli',
      });

      expect(listRunPidRecords(dir)).toHaveLength(3);
      const recRes = await reconcileOrphanRunPids(
        dir,
        (rec) => Promise.resolve(rec.deliveryId === 'del-verified-orphan'),
        500,
      );
      expect(recRes.killed).toEqual(['del-verified-orphan']);
      expect(recRes.skippedUnverified).toEqual(['del-unverified-bystander']);
      expect(recRes.cleanedDead).toEqual(['del-already-dead']);
      await waitUntil(() => !isPidAlive(orphanSpawn.pid), 2000);
      expect(isPidAlive(bystanderSpawn.pid)).toBe(true);
    } finally {
      await killProcessGroup(orphanSpawn.pgid, 300);
      await killProcessGroup(bystanderSpawn.pgid, 300);
    }
  });

  it('enforces writer_busy (M13 / P1-5), unavailable, timeout_ambiguous verify, hook_untrusted quarantine, and item.stop race/watcher cancellation (P1-6) on a real daemon', async () => {
    const dataDir = makeTempDir('sd2-runner-e2e-');
    const sysTok = addToken(dataDir, 'system:runner').token;
    const ownerTok = addToken(dataDir, 'party:owner').token;

    const daemon = await startDaemon({ dataDir, tickIntervalMs: 0, queuePollIntervalMs: 0 });
    const sysClient = new SheepdogClient({ dataDir, token: sysTok });
    const ownerClient = new SheepdogClient({ dataDir, token: ownerTok });

    try {
      for (const cmd of [
        {
          id: 'p1',
          type: 'policy.apply',
          actor: 'system',
          payload: {
            version: 'v1',
            params: { archiveAfterMs: 600_000, reopenWindowMs: 60_000, defaultClaimWindowMs: 60_000 },
          },
        },
        {
          id: 'p2',
          type: 'party.register',
          actor: 'system',
          payload: { partyId: 'owner', kind: 'seat', roles: ['owner'] },
        },
        {
          id: 'p3',
          type: 'party.register',
          actor: 'system',
          payload: { partyId: 'worker-a', kind: 'seat', roles: [] },
        },
        {
          id: 'i1',
          type: 'item.open',
          actor: 'system',
          payload: { itemId: 'item-1', title: 'Runner test item', responsible: 'worker-a' },
        },
        {
          id: 'i2',
          type: 'item.open',
          actor: 'system',
          payload: { itemId: 'item-stop-race', title: 'Stop race item', responsible: 'worker-a' },
        },
        {
          id: 'i3',
          type: 'item.open',
          actor: 'system',
          payload: { itemId: 'item-watcher', title: 'Watcher stop item', responsible: 'worker-a' },
        },
      ]) {
        const res = await sysClient.submit(cmd);
        expect('outcome' in res ? res.outcome : 'queued', cmd.id).toBe('accepted');
      }

      // 1. Pre-dispatch prepareSession writer_busy -> stays queued, attempt MUST stay 0 (M13 / E12)!
      await sysClient.submit({
        id: 'plan-busy-pre',
        type: 'delivery.plan',
        actor: 'system',
        payload: {
          deliveryId: 'del-busy-pre',
          targetParty: 'worker-a',
          itemId: 'item-1',
          priority: 'normal',
          receiptRequired: false,
        },
      });
      let preDispatchCalls = 0;
      const busyPreHost: HostPlugin = {
        kind: 'codex-desktop',
        dialect: 'codex',
        capabilities: DEFAULT_CAPS,
        probe: (): Promise<HostHealth> => Promise.resolve({ ok: true, detail: 'ok', checkedAt: Date.now() }),
        prepareSession: (): Promise<void> =>
          Promise.reject(new HostPluginError('writer_busy', 'already has an active writer')),
        dispatch: (): Promise<Run> => {
          preDispatchCalls += 1;
          return Promise.reject(new Error('should not be called'));
        },
        verify: (): Promise<VerifyResult> => Promise.resolve('absent'),
      };

      const runner1 = new DeliveryRunner({
        client: sysClient,
        dataDir,
        hosts: new Map([['codex-desktop', busyPreHost]]),
      });
      const busyPreOut = await runner1.dispatchDelivery({
        hostKind: 'codex-desktop',
        hostSessionRef: 'thread-desktop-1',
        promptInput: {
          deliveryId: 'del-busy-pre',
          targetParty: 'worker-a',
          itemId: 'item-1',
          priority: 'normal',
          receiptRequired: false,
          signals: [],
        },
      });
      expect(busyPreOut.status).toBe('queued_wait_idle');
      expect(preDispatchCalls).toBe(0);
      const stBusyPre = StateSchema.parse((await sysClient.queryState()).state);
      expect(getDelivery(stBusyPre, 'del-busy-pre')?.status).toBe('queued');
      expect(getDelivery(stBusyPre, 'del-busy-pre')?.attempt).toBe(0);

      // 2. Post-dispatch writer_busy & unavailable -> verify(absent) back to queued (P1-5, NEVER failed!)
      const postBusyHost: HostPlugin = {
        kind: 'codex-cli',
        dialect: 'codex',
        capabilities: DEFAULT_CAPS,
        probe: (): Promise<HostHealth> => Promise.resolve({ ok: true, detail: 'ok', checkedAt: Date.now() }),
        dispatch: (): Promise<Run> =>
          Promise.reject(new HostPluginError('writer_busy', 'already has an active writer')),
        verify: (): Promise<VerifyResult> => Promise.resolve('absent'),
      };
      const runner2 = new DeliveryRunner({
        client: sysClient,
        dataDir,
        hosts: new Map([['codex-cli', postBusyHost]]),
      });
      const busyPostOut = await runner2.dispatchDelivery({
        hostKind: 'codex-cli',
        promptInput: {
          deliveryId: 'del-busy-pre',
          targetParty: 'worker-a',
          itemId: 'item-1',
          priority: 'normal',
          receiptRequired: false,
          signals: [],
        },
      });
      expect(busyPostOut.status).toBe('queued_wait_idle');
      const stBusyPost = StateSchema.parse((await sysClient.queryState()).state);
      expect(getDelivery(stBusyPost, 'del-busy-pre')?.status).toBe('queued');

      // 3. timeout_ambiguous -> verify(present) moves to started WITHOUT redelivering (E3!)
      const timeoutHost: HostPlugin = {
        kind: 'antigravity-desktop',
        dialect: 'antigravity',
        capabilities: DEFAULT_CAPS,
        probe: (): Promise<HostHealth> => Promise.resolve({ ok: true, detail: 'ok', checkedAt: Date.now() }),
        dispatch: (): Promise<Run> =>
          Promise.reject(new HostPluginError('timeout_ambiguous', 'agentapi 60s timeout', 'conv-to-1')),
        verify: (sessionRef, marker): Promise<VerifyResult> =>
          Promise.resolve(
            sessionRef === 'conv-to-1' && marker.includes('del-busy-pre') ? 'present' : 'absent',
          ),
      };
      const runner3 = new DeliveryRunner({
        client: sysClient,
        dataDir,
        hosts: new Map([['antigravity-desktop', timeoutHost]]),
      });
      const toOut = await runner3.dispatchDelivery({
        hostKind: 'antigravity-desktop',
        promptInput: {
          deliveryId: 'del-busy-pre',
          targetParty: 'worker-a',
          itemId: 'item-1',
          priority: 'normal',
          receiptRequired: false,
          signals: [],
        },
      });
      expect(toOut.status).toBe('started');
      const stTo = StateSchema.parse((await sysClient.queryState()).state);
      expect(getDelivery(stTo, 'del-busy-pre')?.status).toBe('started');
      expect(getDelivery(stTo, 'del-busy-pre')?.hostSessionRef).toBe('conv-to-1');

      // 4. hook_untrusted -> quarantines host and blocks subsequent dispatches (E8 / M16!)
      let quarantineAlerted = '';
      const untrustedHost: HostPlugin = {
        kind: 'codex-cli',
        dialect: 'codex',
        capabilities: DEFAULT_CAPS,
        probe: (): Promise<HostHealth> =>
          Promise.resolve({ ok: false, errorCode: 'hook_untrusted', detail: 'hash mismatch', checkedAt: Date.now() }),
        dispatch: (): Promise<Run> => Promise.reject(new Error('must never dispatch on untrusted hook')),
        verify: (): Promise<VerifyResult> => Promise.resolve('absent'),
      };
      const runner4 = new DeliveryRunner({
        client: sysClient,
        dataDir,
        hosts: new Map([['codex-cli', untrustedHost]]),
        onHostQuarantined: (kind, reason) => {
          quarantineAlerted = `${kind}:${reason}`;
        },
      });
      const untrustedOut = await runner4.dispatchDelivery({
        hostKind: 'codex-cli',
        promptInput: {
          deliveryId: 'del-busy-pre',
          targetParty: 'worker-a',
          itemId: 'item-1',
          priority: 'normal',
          receiptRequired: false,
          signals: [],
        },
      });
      expect(untrustedOut.status).toBe('quarantined');
      expect(runner4.isHostQuarantined('codex-cli')).toBe(true);
      expect(quarantineAlerted).toContain('hash mismatch');

      // 5. P1-6a: item.stop race between delivery.dispatch and delivery.start MUST cancel host Run & clean activeRuns!
      await sysClient.submit({
        id: 'plan-race',
        type: 'delivery.plan',
        actor: 'system',
        payload: {
          deliveryId: 'del-stop-race',
          targetParty: 'worker-a',
          itemId: 'item-stop-race',
          priority: 'normal',
          receiptRequired: false,
        },
      });
      let raceRunCancelledHard = false;
      const raceHost: HostPlugin = {
        kind: 'antigravity-cli',
        dialect: 'antigravity',
        capabilities: DEFAULT_CAPS,
        probe: (): Promise<HostHealth> => Promise.resolve({ ok: true, detail: 'ok', checkedAt: Date.now() }),
        async dispatch(_req: DispatchRequest): Promise<Run> {
          await ownerClient.submit({
            id: 'stop-race-cmd',
            type: 'item.stop',
            actor: 'owner',
            expectedRev: 1,
            payload: { itemId: 'item-stop-race', reasonCode: 'owner_stop' },
          });
          return {
            accepted: Promise.resolve({ hostSessionRef: 'sess-race-1' }),
            finished: new Promise(() => undefined),
            cancel: ({ hard }): Promise<void> => {
              raceRunCancelledHard = hard;
              return Promise.resolve();
            },
          };
        },
        verify: (): Promise<VerifyResult> => Promise.resolve('absent'),
      };
      const runner5 = new DeliveryRunner({
        client: sysClient,
        dataDir,
        hosts: new Map([['antigravity-cli', raceHost]]),
      });
      const raceOut = await runner5.dispatchDelivery({
        hostKind: 'antigravity-cli',
        promptInput: {
          deliveryId: 'del-stop-race',
          targetParty: 'worker-a',
          itemId: 'item-stop-race',
          priority: 'normal',
          receiptRequired: false,
          signals: [],
        },
      });
      expect(raceOut.status).toBe('cancelled');
      expect(raceRunCancelledHard).toBe(true);
      expect(runner5.getActiveRun('del-stop-race')).toBeUndefined();

      // 6. P1-6b: Live event watcher catches item.stopped and cancels running host Run automatically!
      await sysClient.submit({
        id: 'plan-watch',
        type: 'delivery.plan',
        actor: 'system',
        payload: {
          deliveryId: 'del-watch',
          targetParty: 'worker-a',
          itemId: 'item-watcher',
          priority: 'normal',
          receiptRequired: false,
        },
      });
      let watcherCancelledHard = false;
      const watchHost: HostPlugin = {
        kind: 'antigravity-cli',
        dialect: 'antigravity',
        capabilities: DEFAULT_CAPS,
        probe: (): Promise<HostHealth> => Promise.resolve({ ok: true, detail: 'ok', checkedAt: Date.now() }),
        dispatch: (): Promise<Run> =>
          Promise.resolve({
            accepted: Promise.resolve({ hostSessionRef: 'sess-watch-1' }),
            finished: new Promise(() => undefined),
            cancel: ({ hard }): Promise<void> => {
              watcherCancelledHard = hard;
              return Promise.resolve();
            },
          }),
        verify: (): Promise<VerifyResult> => Promise.resolve('absent'),
      };
      const runner6 = new DeliveryRunner({
        client: sysClient,
        dataDir,
        hosts: new Map([['antigravity-cli', watchHost]]),
      });
      await runner6.startEventWatcher(40);
      try {
        const wOut = await runner6.dispatchDelivery({
          hostKind: 'antigravity-cli',
          promptInput: {
            deliveryId: 'del-watch',
            targetParty: 'worker-a',
            itemId: 'item-watcher',
            priority: 'normal',
            receiptRequired: false,
            signals: [],
          },
        });
        expect(wOut.status).toBe('started');
        expect(runner6.getActiveRun('del-watch')).toBeDefined();

        await ownerClient.submit({
          id: 'stop-watch-cmd',
          type: 'item.stop',
          actor: 'owner',
          expectedRev: 1,
          payload: { itemId: 'item-watcher', reasonCode: 'owner_stop' },
        });
        await waitUntil(() => watcherCancelledHard && runner6.getActiveRun('del-watch') === undefined, 3000);
        expect(watcherCancelledHard).toBe(true);
      } finally {
        runner6.stopEventWatcher();
      }
    } finally {
      await daemon.stop();
    }
  });
});
