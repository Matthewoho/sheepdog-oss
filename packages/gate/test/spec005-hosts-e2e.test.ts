import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer as createNetServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SheepdogClient } from '@sheepdog/client';
import { addToken } from '@sheepdog/daemon';
import {
  formatDeliveryMarker,
  type HostKind,
  type HostPlugin,
} from '@sheepdog/delivery';
import { DeliveryRunner } from '@sheepdog/delivery/runner';
import {
  AntigravityCliHost,
  AntigravityDesktopHost,
  type AgentApiEnv,
} from '@sheepdog/host-antigravity';
import { CodexCliHost, CodexDesktopHost } from '@sheepdog/host-codex';
import { StateSchema, getDelivery, getGrant } from '@sheepdog/kernel';
import { STARTER_PROFILE } from '@sheepdog/profile';
import { afterEach, describe, expect, it } from 'vitest';
import { startGatedDaemon } from '../src/index.js';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const HOOK_BIN = resolve(TEST_DIR, '../../hooks/dist/bin/sd2-hook.js');
const MCP_BIN = resolve(TEST_DIR, '../../mcp/dist/bin/sd2-mcp.js');
const FAKE_AGENTAPI = resolve(TEST_DIR, '../../host-antigravity/test/fixtures/fake-agentapi.mjs');
const FAKE_AGY = resolve(TEST_DIR, '../../host-antigravity/test/fixtures/fake-agy.mjs');
const FAKE_CODEX = resolve(TEST_DIR, '../../host-codex/test/fixtures/fake-codex.mjs');
const FAKE_CODEX_WS = resolve(TEST_DIR, '../../host-codex/test/fixtures/fake-codex-ws-server.mjs');
const E2_RUNNER_WORKER = resolve(TEST_DIR, 'fixtures/e2-runner-worker.mjs');
chmodSync(FAKE_AGENTAPI, 0o755);
chmodSync(FAKE_AGY, 0o755);
chmodSync(FAKE_CODEX, 0o755);
chmodSync(FAKE_CODEX_WS, 0o755);
chmodSync(E2_RUNNER_WORKER, 0o755);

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

async function waitUntil(pred: () => Promise<boolean> | boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await pred()) return;
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error(`waitUntil timed out after ${String(timeoutMs)}ms`);
}

function startTcpLoopback(): Promise<{ readonly address: string; readonly close: () => Promise<void> }> {
  return new Promise((res, rej) => {
    const srv = createNetServer((s) => s.end());
    srv.once('error', rej);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address() as AddressInfo;
      res({
        address: `127.0.0.1:${String(addr.port)}`,
        close: () => new Promise<void>((r) => srv.close(() => r())),
      });
    });
  });
}

async function startFakeCodexDesktopProxy(opts: {
  readonly sockPath: string;
  readonly hookHash: string;
  readonly busyThreads?: ReadonlySet<string>;
  readonly busyOnTurnThreads?: ReadonlySet<string>;
  readonly holdTurnMs?: number;
  readonly statsFile: string;
}): Promise<{
  readonly readStats: () => { threadStarts: number; turnStarts: number; busyRejections: number };
  readonly close: () => Promise<void>;
}> {
  const args = [
    FAKE_CODEX_WS,
    '--sock',
    opts.sockPath,
    '--hook-hash',
    opts.hookHash,
    '--stats-file',
    opts.statsFile,
    '--hold-turn-ms',
    String(opts.holdTurnMs ?? 450),
  ];
  if (opts.busyThreads && opts.busyThreads.size > 0) {
    args.push('--busy-threads', Array.from(opts.busyThreads).join(','));
  }
  if (opts.busyOnTurnThreads && opts.busyOnTurnThreads.size > 0) {
    args.push('--busy-on-turn-threads', Array.from(opts.busyOnTurnThreads).join(','));
  }

  const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  await new Promise<void>((res, rej) => {
    let buf = '';
    const errChunks: Buffer[] = [];
    const timer = setTimeout(() => rej(new Error('fake-codex-ws-server startup timed out')), 5000);
    child.stderr.on('data', (c: Buffer) => errChunks.push(c));
    child.stdout.on('data', (c: Buffer) => {
      buf += c.toString('utf8');
      if (buf.includes('"ready":true')) {
        clearTimeout(timer);
        res();
      }
    });
    child.once('error', (err) => {
      clearTimeout(timer);
      rej(err);
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      rej(new Error(`fake-codex-ws-server exited early (${String(code)}): ${Buffer.concat(errChunks).toString('utf8')}`));
    });
  });

  return {
    readStats: () =>
      JSON.parse(readFileSync(opts.statsFile, 'utf8')) as {
        threadStarts: number;
        turnStarts: number;
        busyRejections: number;
      },
    close: async () => {
      if (child.exitCode === null) {
        child.kill('SIGTERM');
        await new Promise((r) => child.once('exit', r));
      }
    },
  };
}

function callRealMcpTool(
  opts: {
    readonly dataDir: string;
    readonly partyId: string;
    readonly tokenFile: string;
    readonly deliveryId: string;
    readonly sessionId: string;
  },
  calls: ReadonlyArray<{ readonly name: string; readonly arguments: Record<string, unknown> }>,
): Promise<Array<Record<string, unknown>>> {
  return new Promise((resolveAll, rejectAll) => {
    const child = spawn(
      process.execPath,
      [
        MCP_BIN,
        '--data-dir',
        opts.dataDir,
        '--party',
        opts.partyId,
        '--token-file',
        opts.tokenFile,
        '--delivery-id',
        opts.deliveryId,
        '--session-id',
        opts.sessionId,
      ],
      { stdio: ['pipe', 'pipe', 'pipe'] },
    );

    const pending = new Map<number, (msg: Record<string, unknown>) => void>();
    let buf = '';
    child.stdout.on('data', (chunk: Buffer) => {
      buf += chunk.toString('utf8');
      while (true) {
        const nl = buf.indexOf('\n');
        if (nl < 0) break;
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line) as Record<string, unknown>;
        if (typeof msg.id === 'number') {
          const cb = pending.get(msg.id);
          if (cb) {
            pending.delete(msg.id);
            cb(msg);
          }
        }
      }
    });

    let nextId = 1;
    const rpc = (method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> =>
      new Promise((res) => {
        const id = nextId++;
        pending.set(id, res);
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      });

    void (async () => {
      try {
        await rpc('initialize', { protocolVersion: '2025-06-18' });
        const results: Array<Record<string, unknown>> = [];
        for (const call of calls) {
          const r = await rpc('tools/call', { name: call.name, arguments: call.arguments });
          results.push((r.result as { structuredContent: Record<string, unknown> }).structuredContent);
        }
        child.stdin.end();
        child.kill('SIGTERM');
        await new Promise((r) => child.once('exit', r));
        resolveAll(results);
      } catch (err) {
        child.kill('SIGKILL');
        rejectAll(err instanceof Error ? err : new Error(String(err)));
      }
    })();
  });
}

async function setupEnv() {
  const dataDir = makeTempDir('sd2-e2e-hosts-');
  const profilesDir = join(dataDir, 'profiles');
  mkdirSync(profilesDir, { recursive: true, mode: 0o700 });
  writeFileSync(
    join(profilesDir, `${STARTER_PROFILE.digest}.json`),
    JSON.stringify(STARTER_PROFILE.data),
    { encoding: 'utf8', mode: 0o600 },
  );

  const sysTok = addToken(dataDir, 'system:runner').token;
  const ownerTok = addToken(dataDir, 'party:owner').token;
  const workerTok = addToken(dataDir, 'party:worker-a').token;
  const sysTokFile = join(dataDir, 'system-runner.tok');
  const workerTokFile = join(dataDir, 'worker-a.tok');
  writeFileSync(sysTokFile, `${sysTok}\n`, { encoding: 'utf8', mode: 0o600 });
  writeFileSync(workerTokFile, `${workerTok}\n`, { encoding: 'utf8', mode: 0o600 });

  const daemon = await startGatedDaemon({
    dataDir,
    tickIntervalMs: 0,
    queuePollIntervalMs: 0,
    gate: { profile: STARTER_PROFILE, profileStateDir: dataDir },
  });

  const sysClient = new SheepdogClient({ dataDir, token: sysTok });
  const ownerClient = new SheepdogClient({ dataDir, token: ownerTok });

  for (const cmd of [
    {
      id: 'boot-pol',
      type: 'policy.apply',
      actor: 'system',
      payload: { version: STARTER_PROFILE.version, params: STARTER_PROFILE.data.kernelParams },
    },
    { id: 'boot-owner', type: 'party.register', actor: 'system', payload: { partyId: 'owner', kind: 'seat', roles: ['owner'] } },
    { id: 'boot-worker', type: 'party.register', actor: 'system', payload: { partyId: 'worker-a', kind: 'seat', roles: [] } },
    { id: 'boot-item', type: 'item.open', actor: 'system', payload: { itemId: 'item-1', title: 'Host E2E', responsible: 'worker-a' } },
  ]) {
    const r = await sysClient.submit(cmd);
    expect('outcome' in r && r.outcome === 'accepted', cmd.id).toBe(true);
  }

  return { dataDir, daemon, sysClient, ownerClient, sysTokFile, workerTokFile };
}

afterEach(() => {
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe('Spec 005 Wave 2: Full 4-Host Real-Process E2E (E1, E2, E3, E4, E7, E8, E9, E12, E13)', () => {
  it('E1: all 4 host modes run planned -> dispatched -> started -> reported -> finished(completed) via real sd2d + DeliveryRunner + sd2-mcp', async () => {
    const env = await setupEnv();
    const workDir = makeTempDir('sd2-e1-work-');
    const agyDeskAppDir = join(workDir, 'agy-desk-app');
    const agyCliAppDir = join(workDir, 'agy-cli-app');
    const codexCliSessions = join(workDir, 'codex-cli-sessions');
    mkdirSync(agyDeskAppDir, { recursive: true });
    mkdirSync(agyCliAppDir, { recursive: true });
    mkdirSync(codexCliSessions, { recursive: true });

    const ls = await startTcpLoopback();
    const wsSock = join(workDir, 'codex-desk.sock');
    const hookHash = 'a'.repeat(64);
    const wsProxy = await startFakeCodexDesktopProxy({
      sockPath: wsSock,
      hookHash,
      holdTurnMs: 500,
      statsFile: join(workDir, 'e1-ws-stats.json'),
    });

    const agyDeskHost = new AntigravityDesktopHost({
      envCachePath: join(workDir, 'antigravity_env.json'),
      appDataDir: agyDeskAppDir,
      basePath: process.env.PATH ?? '/usr/bin:/bin',
      homeDir: workDir,
      waitForTranscriptCompletion: true,
      transcriptPollIntervalMs: 25,
      extraArgs: ['--scenario', 'async_wait_transcript'],
      discoverEnv: (): Promise<AgentApiEnv> =>
        Promise.resolve({
          ANTIGRAVITY_AGENTAPI_EXE: FAKE_AGENTAPI,
          ANTIGRAVITY_LS_ADDRESS: ls.address,
          ANTIGRAVITY_CSRF_TOKEN: 'live-e1-token',
          ANTIGRAVITY_APP_DATA_DIR: agyDeskAppDir,
        }),
    });

    const agyCliHost = new AntigravityCliHost({
      agyBinary: FAKE_AGY,
      cliMode: 'acp',
      cliAppDataDir: agyCliAppDir,
      extraArgs: ['--app-data-dir', agyCliAppDir, '--hold-ms', '450'],
    });

    const codexCliHost = new CodexCliHost({
      codexBinary: FAKE_CODEX,
      cliMode: 'app-server',
      sessionsDir: codexCliSessions,
      expectedHooks: [{ key: 'pre-tool-use-sd2', expectedHash: hookHash }],
      extraArgs: ['--sessions-dir', codexCliSessions, '--hook-hash', hookHash, '--hold-ms', '450'],
    });

    const codexDeskHost = new CodexDesktopHost({
      sockPath: wsSock,
      allowUnverifiedHost: true,
      expectedHooks: [{ key: 'pre-tool-use-sd2', expectedHash: hookHash }],
    });

    const hosts = new Map<HostKind, HostPlugin>([
      ['antigravity-desktop', agyDeskHost],
      ['antigravity-cli', agyCliHost],
      ['codex-cli', codexCliHost],
      ['codex-desktop', codexDeskHost],
    ]);

    const runner = new DeliveryRunner({
      client: env.sysClient,
      dataDir: env.dataDir,
      hosts,
      partyTokenFiles: new Map([['worker-a', env.workerTokFile]]),
      maxConcurrentNewSessionsPerParty: 4,
    });

    try {
      const modes: readonly HostKind[] = [
        'antigravity-desktop',
        'antigravity-cli',
        'codex-cli',
        'codex-desktop',
      ];

      for (let i = 0; i < modes.length; i += 1) {
        const hostKind = modes[i]!;
        const deliveryId = `del-e1-${String(i + 1)}`;
        await env.sysClient.submit({
          id: `plan-${deliveryId}`,
          type: 'delivery.plan',
          actor: 'system',
          payload: {
            deliveryId,
            targetParty: 'worker-a',
            itemId: 'item-1',
            priority: 'normal',
            receiptRequired: true,
          },
        });

        const out = await runner.dispatchDelivery({
          hostKind,
          cwd: workDir,
          promptInput: {
            deliveryId,
            targetParty: 'worker-a',
            itemId: 'item-1',
            priority: 'normal',
            receiptRequired: true,
            instruction: `E1 check for ${hostKind}`,
            signals: [],
          },
        });
        expect(out.status, hostKind).toBe('started');
        expect(out.hostSessionRef, hostKind).toBeTruthy();

        // Real sd2-mcp submits rules_read + receipt while turn is running (started -> reported)!
        const mcpRes = await callRealMcpTool(
          {
            dataDir: env.dataDir,
            partyId: 'worker-a',
            tokenFile: env.workerTokFile,
            deliveryId,
            sessionId: out.hostSessionRef!,
          },
          [
            { name: 'sheepdog_rules_read', arguments: {} },
            { name: 'sheepdog_receipt', arguments: { outcome: 'done', note: `completed on ${hostKind}` } },
          ],
        );
        expect(mcpRes[0]?.ok, `${hostKind} rules_read`).toBe(true);
        expect(mcpRes[1]?.ok, `${hostKind} receipt`).toBe(true);

        // Signal turn completion for async-held Antigravity Desktop host
        if (hostKind === 'antigravity-desktop') {
          appendFileSync(
            join(agyDeskAppDir, 'brain', out.hostSessionRef!, '.system_generated', 'logs', 'transcript_full.jsonl'),
            `${JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'done' })}\n`,
          );
        }

        await waitUntil(async () => {
          const st = StateSchema.parse((await env.sysClient.queryState()).state);
          return getDelivery(st, deliveryId)?.status === 'finished';
        });

        const finalState = StateSchema.parse((await env.sysClient.queryState()).state);
        const del = getDelivery(finalState, deliveryId);
        expect(del?.status, hostKind).toBe('finished');
        expect(del?.finishKind, hostKind).toBe('completed');
        expect(del?.receipt?.outcome, hostKind).toBe('done');
      }
    } finally {
      runner.stopEventWatcher();
      await agyCliHost.dispose();
      await codexCliHost.dispose();
      await codexDeskHost.dispose();
      await wsProxy.close();
      await ls.close();
      await env.daemon.stop();
    }
  }, 15_000);

  it('E2 & E3: runner crash recovery + agentapi timeout_ambiguous reconcile via verify(present) with exactly 1 user entry', async () => {
    const env = await setupEnv();
    const workDir = makeTempDir('sd2-e2e3-');
    const appDataDir = join(workDir, 'app-data');
    mkdirSync(appDataDir, { recursive: true });
    const ls = await startTcpLoopback();

    try {
      const envCfg: AgentApiEnv = {
        ANTIGRAVITY_AGENTAPI_EXE: FAKE_AGENTAPI,
        ANTIGRAVITY_LS_ADDRESS: ls.address,
        ANTIGRAVITY_CSRF_TOKEN: 'live-e2e3',
        ANTIGRAVITY_APP_DATA_DIR: appDataDir,
      };

      // E3: Fake agentapi writes USER_INPUT then times out -> timeout_ambiguous -> verify(present) -> started (no resend!)
      const timeoutHost = new AntigravityDesktopHost({
        envCachePath: join(workDir, 'antigravity_env.json'),
        appDataDir,
        basePath: process.env.PATH ?? '/usr/bin:/bin',
        homeDir: workDir,
        timeoutMs: 250,
        extraArgs: ['--scenario', 'timeout_after_write'],
        discoverEnv: () => Promise.resolve(envCfg),
      });

      const runner1 = new DeliveryRunner({
        client: env.sysClient,
        dataDir: env.dataDir,
        hosts: new Map<HostKind, HostPlugin>([['antigravity-desktop', timeoutHost]]),
      });

      await env.sysClient.submit({
        id: 'plan-e3',
        type: 'delivery.plan',
        actor: 'system',
        payload: { deliveryId: 'del-e3', targetParty: 'worker-a', itemId: 'item-1', priority: 'normal', receiptRequired: false },
      });

      const e3Out = await runner1.dispatchDelivery({
        hostKind: 'antigravity-desktop',
        hostSessionRef: 'conv-e3',
        promptInput: {
          deliveryId: 'del-e3',
          targetParty: 'worker-a',
          itemId: 'item-1',
          priority: 'normal',
          receiptRequired: false,
          instruction: 'timeout-but-delivered',
          signals: [],
        },
      });
      expect(e3Out.status).toBe('started');
      const stE3 = StateSchema.parse((await env.sysClient.queryState()).state);
      expect(getDelivery(stE3, 'del-e3')?.status).toBe('started');
      expect(getDelivery(stE3, 'del-e3')?.attempt).toBe(1);

      // Finish del-e3 before running E2 on the same (worker-a, item-1)
      const finE3 = await env.sysClient.submit({
        id: 'fin-e3',
        type: 'delivery.finish',
        actor: 'system',
        payload: { deliveryId: 'del-e3', finishKind: 'completed' },
      });
      expect('outcome' in finE3 && finE3.outcome === 'accepted').toBe(true);

      // E2 (P1-6): Real standalone runner child process dispatches to real fake-agentapi,
      // fake-agentapi writes USER_INPUT to transcript_full.jsonl and hangs, we send REAL SIGKILL
      // to the runner child process mid-dispatch, then a fresh runner reconciles via verify(present)!
      const planE2 = await env.sysClient.submit({
        id: 'plan-e2',
        type: 'delivery.plan',
        actor: 'system',
        payload: { deliveryId: 'del-e2', targetParty: 'worker-a', itemId: 'item-1', priority: 'normal', receiptRequired: false },
      });
      expect('outcome' in planE2 && planE2.outcome === 'accepted').toBe(true);

      const e2CountFile = join(workDir, 'e2-agentapi-count.txt');
      const e2EnvCache = join(workDir, 'e2-antigravity-env.json');
      const runnerChild = spawn(
        process.execPath,
        [
          E2_RUNNER_WORKER,
          '--data-dir',
          env.dataDir,
          '--token-file',
          env.sysTokFile,
          '--app-data-dir',
          appDataDir,
          '--env-cache',
          e2EnvCache,
          '--ls-address',
          ls.address,
          '--count-file',
          e2CountFile,
          '--delivery-id',
          'del-e2',
          '--session-ref',
          'conv-e2',
        ],
        { stdio: ['ignore', 'pipe', 'pipe'] },
      );

      await new Promise<void>((res, rej) => {
        let outBuf = '';
        const errBuf: Buffer[] = [];
        const timer = setTimeout(
          () => rej(new Error(`e2-runner-worker timed out: ${Buffer.concat(errBuf).toString('utf8')}`)),
          5000,
        );
        runnerChild.stderr.on('data', (c: Buffer) => errBuf.push(c));
        runnerChild.stdout.on('data', (c: Buffer) => {
          outBuf += c.toString('utf8');
          if (outBuf.includes('"readyToKill":true')) {
            clearTimeout(timer);
            res();
          }
        });
        runnerChild.once('exit', (code) => {
          clearTimeout(timer);
          rej(new Error(`e2-runner-worker exited early (${String(code)}): ${Buffer.concat(errBuf).toString('utf8')}`));
        });
      });

      // REAL SIGKILL of the live runner subprocess AFTER fake-agentapi wrote USER_INPUT!
      expect(runnerChild.pid).toBeGreaterThan(1);
      process.kill(runnerChild.pid!, 'SIGKILL');
      await new Promise((r) => runnerChild.once('exit', r));

      const stMidCrash = StateSchema.parse((await env.sysClient.queryState()).state);
      expect(getDelivery(stMidCrash, 'del-e2')?.status).toBe('dispatched');
      expect(getDelivery(stMidCrash, 'del-e2')?.attempt).toBe(1);

      // Restarted fresh runner recovers `dispatched` delivery via `verify(present)` WITHOUT resending!
      const recoveryHost = new AntigravityDesktopHost({
        envCachePath: e2EnvCache,
        appDataDir,
        basePath: process.env.PATH ?? '/usr/bin:/bin',
        homeDir: workDir,
        extraArgs: ['--scenario', 'normal', '--count-file', e2CountFile],
        discoverEnv: () => Promise.resolve(envCfg),
      });
      const runnerRestarted = new DeliveryRunner({
        client: env.sysClient,
        dataDir: env.dataDir,
        hosts: new Map<HostKind, HostPlugin>([['antigravity-desktop', recoveryHost]]),
      });
      const recovered = await runnerRestarted.recoverDispatchedDeliveries(() => 'antigravity-desktop');
      expect(recovered).toEqual([{ deliveryId: 'del-e2', outcome: 'present' }]);

      const stE2 = StateSchema.parse((await env.sysClient.queryState()).state);
      expect(getDelivery(stE2, 'del-e2')?.status).toBe('started');
      const transcriptPath = join(appDataDir, 'brain', 'conv-e2', '.system_generated', 'logs', 'transcript_full.jsonl');
      const userEntries = readFileSync(transcriptPath, 'utf8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l) as { type?: string; content?: string })
        .filter((e) => e.type === 'USER_INPUT' && (e.content ?? '').includes(formatDeliveryMarker('del-e2')));
      // Real fake-agentapi wrote EXACTLY 1 user entry and was NEVER invoked a second time!
      expect(userEntries.length).toBe(1);
      expect(Number.parseInt(readFileSync(e2CountFile, 'utf8').trim(), 10)).toBe(1);
    } finally {
      await ls.close();
      await env.daemon.stop();
    }
  }, 15_000);

  it('E4, E7, E8, E9, E12, E13: stop kills real grandchild -pgid, Codex dual-channel 1 judgment, hook_untrusted quarantine, agy acp steer, writer_busy queued, 20k CJK UTF-8 paging', async () => {
    const env = await setupEnv();
    const workDir = makeTempDir('sd2-e4-e13-');
    const cliAppDir = join(workDir, 'cli-app');
    const codexSessions = join(workDir, 'codex-sessions');
    mkdirSync(cliAppDir, { recursive: true });
    mkdirSync(codexSessions, { recursive: true });

    const wsSock = join(workDir, 'codex-e12.sock');
    const goodHash = 'e'.repeat(64);
    const badHash = '0'.repeat(64);
    const wsProxy = await startFakeCodexDesktopProxy({
      sockPath: wsSock,
      hookHash: goodHash,
      busyThreads: new Set(['thr-already-busy']),
      busyOnTurnThreads: new Set(['thr-busy-on-turn']),
      statsFile: join(workDir, 'e12-ws-stats.json'),
    });

    const gcPidFile = join(workDir, 'e4-gc.pid');
    const agyPrintHost = new AntigravityCliHost({
      agyBinary: FAKE_AGY,
      cliMode: 'print',
      cliAppDataDir: cliAppDir,
      killGraceMs: 200,
      extraArgs: ['--app-data-dir', cliAppDir, '--spawn-grandchild', gcPidFile, '--hold-ms', '20000'],
    });

    const agyAcpHost = new AntigravityCliHost({
      agyBinary: FAKE_AGY,
      cliMode: 'acp',
      cliAppDataDir: cliAppDir,
      extraArgs: ['--app-data-dir', cliAppDir, '--steer-delay-ms', '250'],
    });

    const e7RecFile = join(workDir, 'e7-codex.json');
    const codexE7Host = new CodexCliHost({
      codexBinary: FAKE_CODEX,
      cliMode: 'app-server',
      sessionsDir: codexSessions,
      expectedHooks: [{ key: 'pre-tool-use-sd2', expectedHash: goodHash }],
      extraArgs: [
        '--sessions-dir',
        codexSessions,
        '--record-file',
        e7RecFile,
        '--hook-hash',
        goodHash,
        '--hook-status',
        'trusted',
        '--run-real-hook',
        HOOK_BIN,
        '--trigger-approvals',
        '--approval-command',
        'kubectl delete pod prod-api --namespace prod',
        '--approval-call-id',
        'call-e7-shared',
        '--pre-hook-delay-ms',
        '80',
        '--hold-ms',
        '120',
      ],
    });

    const e8RecFile = join(workDir, 'e8-codex.json');
    const codexE8BadHost = new CodexCliHost({
      codexBinary: FAKE_CODEX,
      cliMode: 'app-server',
      sessionsDir: codexSessions,
      expectedHooks: [{ key: 'pre-tool-use-sd2', expectedHash: goodHash }],
      extraArgs: [
        '--sessions-dir',
        codexSessions,
        '--record-file',
        e8RecFile,
        '--hook-hash',
        badHash,
        '--hook-status',
        'modified',
      ],
    });

    const codexDeskHost = new CodexDesktopHost({
      sockPath: wsSock,
      allowUnverifiedHost: true,
      expectedHooks: [{ key: 'pre-tool-use-sd2', expectedHash: goodHash }],
    });

    try {
      // --- E12: Codex Desktop `already has an active writer` -> queued, attempt === 0, 0 new threads! ---
      const runnerE12 = new DeliveryRunner({
        client: env.sysClient,
        dataDir: env.dataDir,
        hosts: new Map<HostKind, HostPlugin>([['codex-desktop', codexDeskHost]]),
      });
      await env.sysClient.submit({
        id: 'plan-e12',
        type: 'delivery.plan',
        actor: 'system',
        payload: { deliveryId: 'del-e12', targetParty: 'worker-a', itemId: 'item-1', priority: 'normal', receiptRequired: false },
      });
      const e12Out = await runnerE12.dispatchDelivery({
        hostKind: 'codex-desktop',
        hostSessionRef: 'thr-already-busy',
        promptInput: {
          deliveryId: 'del-e12',
          targetParty: 'worker-a',
          itemId: 'item-1',
          priority: 'normal',
          receiptRequired: false,
          instruction: 'resume busy thread',
          signals: [],
        },
      });
      expect(e12Out.status).toBe('queued_wait_idle');
      const stE12 = StateSchema.parse((await env.sysClient.queryState()).state);
      expect(getDelivery(stE12, 'del-e12')?.status).toBe('queued');
      expect(getDelivery(stE12, 'del-e12')?.attempt).toBe(0);
      expect(wsProxy.readStats().threadStarts).toBe(0);

      // P1-5: Even when `already has an active writer` returns later on `turn/start` (AFTER delivery.dispatch),
      // runner rolls back attempt via `delivery.verify(absent, revertAttempt: true)` so Delivery stays `queued` with attempt === 0!
      const e12TurnOut = await runnerE12.dispatchDelivery({
        hostKind: 'codex-desktop',
        hostSessionRef: 'thr-busy-on-turn',
        promptInput: {
          deliveryId: 'del-e12',
          targetParty: 'worker-a',
          itemId: 'item-1',
          priority: 'normal',
          receiptRequired: false,
          instruction: 'turn/start returns busy',
          signals: [],
        },
      });
      expect(e12TurnOut.status).toBe('queued_wait_idle');
      const stE12Turn = StateSchema.parse((await env.sysClient.queryState()).state);
      expect(getDelivery(stE12Turn, 'del-e12')?.status).toBe('queued');
      expect(getDelivery(stE12Turn, 'del-e12')?.attempt).toBe(0);
      expect(wsProxy.readStats().threadStarts).toBe(0);

      // P2-10 (E10 lamb risky shell command via real sd2-hook): managed env + unknown sessionId MUST be denied!
      const lambHookRes = await new Promise<{ code: number; json: Record<string, unknown> }>((res, rej) => {
        const hc = spawn(process.execPath, [HOOK_BIN, 'pre-tool-use', '--host', 'codex'], {
          env: {
            PATH: process.env.PATH ?? '/usr/bin:/bin',
            HOME: workDir,
            SD2_DATA_DIR: env.dataDir,
            SD2_PARTY: 'worker-a',
            SD2_TOKEN_FILE: env.workerTokFile,
          },
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        const out: Buffer[] = [];
        hc.stdout.on('data', (c: Buffer) => out.push(c));
        hc.once('error', rej);
        hc.once('close', (code) => {
          const text = Buffer.concat(out).toString('utf8').trim();
          res({ code: code ?? 1, json: text.length > 0 ? (JSON.parse(text) as Record<string, unknown>) : {} });
        });
        hc.stdin.end(
          JSON.stringify({
            session_id: 'unknown-subagent-session-xyz',
            tool_name: 'Bash',
            tool_input: { command: 'kubectl delete pod prod-api -n prod' },
          }),
        );
      });
      expect(lambHookRes.code).toBe(0);
      expect((lambHookRes.json.hookSpecificOutput as { permissionDecision?: string } | undefined)?.permissionDecision).toBe('deny');

      // --- E8: Codex `hooks/list` hash mismatch -> quarantined, 0 `turn/start` issued! ---
      const runnerE8 = new DeliveryRunner({
        client: env.sysClient,
        dataDir: env.dataDir,
        hosts: new Map<HostKind, HostPlugin>([['codex-cli', codexE8BadHost]]),
      });
      await env.sysClient.submit({
        id: 'plan-e8',
        type: 'delivery.plan',
        actor: 'system',
        payload: { deliveryId: 'del-e8', targetParty: 'worker-a', itemId: 'item-1', priority: 'normal', receiptRequired: false },
      });
      const e8Out = await runnerE8.dispatchDelivery({
        hostKind: 'codex-cli',
        promptInput: {
          deliveryId: 'del-e8',
          targetParty: 'worker-a',
          itemId: 'item-1',
          priority: 'normal',
          receiptRequired: false,
          instruction: 'must be blocked by hook_untrusted',
          signals: [],
        },
      });
      expect(e8Out.status).toBe('quarantined');
      expect(runnerE8.isHostQuarantined('codex-cli')).toBe(true);
      const e8Rec = JSON.parse(readFileSync(e8RecFile, 'utf8')) as { turnStarts: unknown[] };
      expect(e8Rec.turnStarts.length).toBe(0);

      // --- E7: Real Codex app-server triggers BOTH real `sd2-hook` AND `requestApproval` with same callId -> 1 intent.judged, usesLeft 1->0 once! ---
      const grantE7Res = await env.ownerClient.submit({
        id: 'grant-e7-oneoff',
        type: 'grant.issue',
        actor: 'owner',
        payload: {
          grantId: 'oneoff-e7',
          kind: 'one_off',
          effect: 'allow',
          scope: { tags: ['destructive', 'prod_write'], actor: ['worker-a'], itemId: 'item-1' },
          usesLeft: 1,
          grantedBy: 'owner',
          origin: 'click',
        },
      });
      expect('outcome' in grantE7Res && grantE7Res.outcome === 'accepted').toBe(true);
      // First establish a started session with rules_read acked, then dispatch del-e7b on that same hostSessionRef
      // so del-e7b inherits rulesAck and BOTH real sd2-hook + requestApproval with shared callId hit oneoff-e7!
      const codexSeedHost = new CodexCliHost({
        codexBinary: FAKE_CODEX,
        cliMode: 'app-server',
        sessionsDir: codexSessions,
        expectedHooks: [{ key: 'pre-tool-use-sd2', expectedHash: goodHash }],
        extraArgs: ['--sessions-dir', codexSessions, '--hook-hash', goodHash, '--hold-ms', '400'],
      });
      const seedRunner = new DeliveryRunner({
        client: env.sysClient,
        dataDir: env.dataDir,
        hosts: new Map<HostKind, HostPlugin>([['codex-cli', codexSeedHost]]),
        partyTokenFiles: new Map([['worker-a', env.workerTokFile]]),
      });
      const planSeed = await env.sysClient.submit({
        id: 'plan-e7-seed',
        type: 'delivery.plan',
        actor: 'system',
        payload: { deliveryId: 'del-e7-seed', targetParty: 'worker-a', itemId: 'item-1', priority: 'normal', receiptRequired: false },
      });
      expect('outcome' in planSeed && planSeed.outcome === 'accepted').toBe(true);
      const seedOut = await seedRunner.dispatchDelivery({
        hostKind: 'codex-cli',
        cwd: workDir,
        promptInput: {
          deliveryId: 'del-e7-seed',
          targetParty: 'worker-a',
          itemId: 'item-1',
          priority: 'normal',
          receiptRequired: false,
          instruction: 'ack rules on session',
          signals: [],
        },
      });
      expect(seedOut.status).toBe('started');
      const seedMcp = await callRealMcpTool(
        {
          dataDir: env.dataDir,
          partyId: 'worker-a',
          tokenFile: env.workerTokFile,
          deliveryId: 'del-e7-seed',
          sessionId: seedOut.hostSessionRef!,
        },
        [{ name: 'sheepdog_rules_read', arguments: {} }],
      );
      expect(seedMcp[0]?.ok).toBe(true);
      await waitUntil(async () => {
        const st = StateSchema.parse((await env.sysClient.queryState()).state);
        return getDelivery(st, 'del-e7-seed')?.status === 'finished';
      });
      await codexSeedHost.dispose();

      // Now dispatch del-e7 resuming the SAME hostSessionRef (inheriting rulesAck!)
      const planE7 = await env.sysClient.submit({
        id: 'plan-e7',
        type: 'delivery.plan',
        actor: 'system',
        payload: { deliveryId: 'del-e7', targetParty: 'worker-a', itemId: 'item-1', priority: 'normal', receiptRequired: false },
      });
      expect('outcome' in planE7 && planE7.outcome === 'accepted').toBe(true);
      const runnerE7 = new DeliveryRunner({
        client: env.sysClient,
        dataDir: env.dataDir,
        hosts: new Map<HostKind, HostPlugin>([['codex-cli', codexE7Host]]),
        partyTokenFiles: new Map([['worker-a', env.workerTokFile]]),
      });
      const e7Out = await runnerE7.dispatchDelivery({
        hostKind: 'codex-cli',
        hostSessionRef: seedOut.hostSessionRef!,
        cwd: workDir,
        promptInput: {
          deliveryId: 'del-e7',
          targetParty: 'worker-a',
          itemId: 'item-1',
          priority: 'normal',
          receiptRequired: false,
          instruction: 'dual channel one_off test',
          signals: [],
        },
      });
      expect(e7Out.status).toBe('started');
      await waitUntil(async () => {
        const st = StateSchema.parse((await env.sysClient.queryState()).state);
        return getDelivery(st, 'del-e7')?.status === 'finished';
      });
      const stE7 = StateSchema.parse((await env.sysClient.queryState()).state);
      // Exactly 1 intent.judged event for del-e7 AND oneoff-e7 usesLeft decremented 1 -> 0 ONCE!
      const allEventsE7 = await env.sysClient.readEvents(0, 500);
      const judgedForE7 = allEventsE7.events.filter(
        (e) =>
          e.event.type === 'intent.judged' &&
          (e.event.payload as { intent?: { deliveryId?: string } }).intent?.deliveryId === 'del-e7',
      );
      expect(judgedForE7.length).toBe(1);
      expect(getGrant(stE7, 'oneoff-e7')?.usesLeft).toBe(0);
      const e7Rec = JSON.parse(readFileSync(e7RecFile, 'utf8')) as {
        hookResults: Array<{ json: Record<string, unknown> }>;
        approvalResponses: Array<{ kind: string; response: { decision: string } }>;
      };
      // BOTH real sd2-hook and requestApproval got allow/accept from the single deduplicated judgment!
      expect(e7Rec.hookResults[0]?.json).toEqual({});
      expect(e7Rec.approvalResponses.find((a) => a.kind === 'command')?.response.decision).toBe('accept');

      // --- E9: `agy acp` steer -> D1 finishes `superseded`, D2 finishes `completed`! ---
      const runnerE9 = new DeliveryRunner({
        client: env.sysClient,
        dataDir: env.dataDir,
        hosts: new Map<HostKind, HostPlugin>([['antigravity-cli', agyAcpHost]]),
      });
      for (const [id, prio] of [
        ['del-e9-1', 'normal'],
        ['del-e9-2', 'owner_urgent'],
      ] as const) {
        await env.sysClient.submit({
          id: `plan-${id}`,
          type: 'delivery.plan',
          actor: 'system',
          payload: { deliveryId: id, targetParty: 'worker-a', itemId: 'item-1', priority: prio, receiptRequired: false },
        });
      }
      const d1Out = await runnerE9.dispatchDelivery({
        hostKind: 'antigravity-cli',
        cwd: workDir,
        promptInput: {
          deliveryId: 'del-e9-1',
          targetParty: 'worker-a',
          itemId: 'item-1',
          priority: 'normal',
          receiptRequired: false,
          instruction: 'slow first prompt',
          signals: [],
        },
      });
      expect(d1Out.status).toBe('started');
      const d2Out = await runnerE9.dispatchDelivery({
        hostKind: 'antigravity-cli',
        hostSessionRef: d1Out.hostSessionRef!,
        mode: 'steer',
        cwd: workDir,
        promptInput: {
          deliveryId: 'del-e9-2',
          targetParty: 'worker-a',
          itemId: 'item-1',
          priority: 'owner_urgent',
          receiptRequired: false,
          instruction: 'owner urgent steer',
          signals: [],
        },
      });
      expect(d2Out.status).toBe('started');
      await waitUntil(async () => {
        const st = StateSchema.parse((await env.sysClient.queryState()).state);
        return (
          getDelivery(st, 'del-e9-1')?.status === 'finished' &&
          getDelivery(st, 'del-e9-2')?.status === 'finished'
        );
      });
      const stE9 = StateSchema.parse((await env.sysClient.queryState()).state);
      expect(getDelivery(stE9, 'del-e9-1')?.finishKind).toBe('superseded');
      expect(getDelivery(stE9, 'del-e9-2')?.finishKind).toBe('completed');

      // --- E13: 20,000 CJK chars (>60KB UTF-8) truncated <= 40,000 bytes + marker intact + real sd2-mcp signal pagination! ---
      const cjkBody = '测试'.repeat(10_000); // 20,000 CJK chars = 60,000 UTF-8 bytes
      expect(Buffer.byteLength(cjkBody, 'utf8')).toBe(60_000);
      await env.sysClient.signalIngest(
        {
          id: 'sig-e13-rec',
          type: 'signal.record',
          actor: 'system',
          payload: {
            skeleton: {
              signalId: 'sig-e13',
              source: 'chat',
              sourceId: 'ext-e13',
              channel: { id: 'ch-1', kind: 'dm' },
              sender: { ref: 'owner', kind: 'human' },
              sentAt: 10_000,
              refs: { mentions: [] },
              contentType: 'text',
              bodyHash: createHash('sha256').update(cjkBody, 'utf8').digest('hex'),
              bodyBytes: 60_000,
            },
          },
        },
        cjkBody,
      );
      await env.sysClient.submit({
        id: 'plan-e13',
        type: 'delivery.plan',
        actor: 'system',
        payload: {
          deliveryId: 'del-e13',
          targetParty: 'worker-a',
          itemId: 'item-1',
          signalIds: ['sig-e13'],
          priority: 'normal',
          receiptRequired: false,
        },
      });
      const e13Out = await runnerE9.dispatchDelivery({
        hostKind: 'antigravity-cli',
        cwd: workDir,
        promptInput: {
          deliveryId: 'del-e13',
          targetParty: 'worker-a',
          itemId: 'item-1',
          priority: 'normal',
          receiptRequired: false,
          instruction: 'process large CJK signal',
          signals: [
            {
              signalId: 'sig-e13',
              rev: 1,
              sender: 'Owner',
              channelId: 'ch-1',
              excerpt: cjkBody,
              totalBytes: 60_000,
            },
          ],
        },
      });
      expect(e13Out.status).toBe('started');
      expect(e13Out.rendered).toBeDefined();
      expect(Buffer.byteLength(e13Out.rendered!.text, 'utf8')).toBeLessThanOrEqual(40_000);
      expect(e13Out.rendered!.text.startsWith(formatDeliveryMarker('del-e13'))).toBe(true);

      // Pull full 60,000-byte CJK signal via real sd2-mcp `sheepdog_signal_get` pagination!
      const pagedChunks = await callRealMcpTool(
        {
          dataDir: env.dataDir,
          partyId: 'worker-a',
          tokenFile: env.workerTokFile,
          deliveryId: 'del-e13',
          sessionId: e13Out.hostSessionRef!,
        },
        [
          { name: 'sheepdog_signal_get', arguments: { signalId: 'sig-e13', offset: 0, maxBytes: 30_000 } },
          { name: 'sheepdog_signal_get', arguments: { signalId: 'sig-e13', offset: 30_000, maxBytes: 30_000 } },
        ],
      );
      expect(pagedChunks[0]?.status).toBe('ok');
      expect(pagedChunks[1]?.status).toBe('ok');
      expect(`${String(pagedChunks[0]?.chunk)}${String(pagedChunks[1]?.chunk)}`).toBe(cjkBody);

      await waitUntil(async () => {
        const st = StateSchema.parse((await env.sysClient.queryState()).state);
        return getDelivery(st, 'del-e13')?.status === 'finished';
      });

      // --- E4 (full real-process): `item.stop` kills real grandchild `-pgid` via DeliveryRunner auto-watcher, then `item.resume` allows new delivery! ---
      const runnerE4 = new DeliveryRunner({
        client: env.sysClient,
        dataDir: env.dataDir,
        hosts: new Map<HostKind, HostPlugin>([['antigravity-cli', agyPrintHost]]),
        eventWatcherPollMs: 40,
      });
      await env.sysClient.submit({
        id: 'plan-e4',
        type: 'delivery.plan',
        actor: 'system',
        payload: { deliveryId: 'del-e4', targetParty: 'worker-a', itemId: 'item-1', priority: 'normal', receiptRequired: true },
      });
      const e4Out = await runnerE4.dispatchDelivery({
        hostKind: 'antigravity-cli',
        cwd: workDir,
        promptInput: {
          deliveryId: 'del-e4',
          targetParty: 'worker-a',
          itemId: 'item-1',
          priority: 'normal',
          receiptRequired: true,
          instruction: 'run long child',
          signals: [],
        },
      });
      expect(e4Out.status).toBe('started');
      await waitUntil(() => existsSync(gcPidFile) && readFileSync(gcPidFile, 'utf8').trim().length > 0);
      const gcPid = Number.parseInt(readFileSync(gcPidFile, 'utf8').trim(), 10);
      expect(isPidAlive(gcPid)).toBe(true);

      // Owner executes item.stop -> auto event watcher cancels run & kills `-pgid` grandchild!
      const stopRes = await env.ownerClient.submit({
        id: 'stop-item-e4',
        type: 'item.stop',
        actor: 'owner',
        expectedRev: 1,
        payload: { itemId: 'item-1', reasonCode: 'owner_stop' },
      });
      expect('outcome' in stopRes && stopRes.outcome === 'accepted').toBe(true);

      await waitUntil(() => !isPidAlive(gcPid), 3000);
      expect(isPidAlive(gcPid)).toBe(false);
      const stStopped = StateSchema.parse((await env.sysClient.queryState()).state);
      expect(getDelivery(stStopped, 'del-e4')?.status).toBe('cancelled');

      // Resume item -> old del-e4 stays cancelled, brand-new delivery succeeds!
      const resumeRes = await env.ownerClient.submit({
        id: 'resume-item-e4',
        type: 'item.resume',
        actor: 'owner',
        expectedRev: 2,
        payload: { itemId: 'item-1' },
      });
      expect('outcome' in resumeRes && resumeRes.outcome === 'accepted').toBe(true);
      await env.sysClient.submit({
        id: 'plan-e4-after',
        type: 'delivery.plan',
        actor: 'system',
        payload: { deliveryId: 'del-e4-after', targetParty: 'worker-a', itemId: 'item-1', priority: 'normal', receiptRequired: false },
      });
      const afterResumeOut = await runnerE9.dispatchDelivery({
        hostKind: 'antigravity-cli',
        cwd: workDir,
        promptInput: {
          deliveryId: 'del-e4-after',
          targetParty: 'worker-a',
          itemId: 'item-1',
          priority: 'normal',
          receiptRequired: false,
          instruction: 'post-resume delivery',
          signals: [],
        },
      });
      expect(afterResumeOut.status).toBe('started');
      const stAfterResume = StateSchema.parse((await env.sysClient.queryState()).state);
      expect(getDelivery(stAfterResume, 'del-e4')?.status).toBe('cancelled');
      expect(getDelivery(stAfterResume, 'del-e4-after')?.status).toBe('started');
    } finally {
      await agyPrintHost.dispose();
      await agyAcpHost.dispose();
      await codexE7Host.dispose();
      await codexE8BadHost.dispose();
      await codexDeskHost.dispose();
      await wsProxy.close();
      await env.daemon.stop();
    }
  }, 15_000);
});
