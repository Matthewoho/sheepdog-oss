import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { HostPluginError } from '@sheepdog/delivery';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AntigravityCliHost,
  AntigravityDesktopHost,
  DEFAULT_AGENTAPI_TIMEOUT_MS,
  buildAgentApiEnv,
  verifyAntigravityMcpConfig,
  verifyAntigravityTranscript,
  type AgentApiEnv,
} from '../src/index.js';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const FAKE_AGENTAPI = resolve(TEST_DIR, 'fixtures/fake-agentapi.mjs');
const FAKE_AGY = resolve(TEST_DIR, 'fixtures/fake-agy.mjs');
chmodSync(FAKE_AGENTAPI, 0o755);
chmodSync(FAKE_AGY, 0o755);

const cleanupDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  chmodSync(dir, 0o700);
  cleanupDirs.push(dir);
  return dir;
}

function startLoopbackServer(): Promise<{ readonly address: string; readonly close: () => Promise<void> }> {
  return new Promise((resolveStart, rejectStart) => {
    const server = createServer((sock) => {
      sock.end();
    });
    server.once('error', rejectStart);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as AddressInfo;
      resolveStart({
        address: `127.0.0.1:${String(addr.port)}`,
        close: () => new Promise<void>((r) => server.close(() => r())),
      });
    });
  });
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForFile(filePath: string, timeoutMs = 3000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(filePath)) {
      const txt = readFileSync(filePath, 'utf8').trim();
      if (txt.length > 0) return txt;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for file '${filePath}'`);
}

afterEach(() => {
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('@sheepdog/host-antigravity', () => {
  it('enforces M15 verb-scoped env isolation, 0600 env cache, CSRF cache invalidation retry, timeout_ambiguous + M8 user-only verify, and MCP probe', async () => {
    const root = makeTempDir('sd2-host-agy-desk-');
    const appDataDir = join(root, 'app-data');
    mkdirSync(appDataDir, { recursive: true });
    const cachePath = join(root, 'antigravity_env.json');
    const dumpSendPath = join(root, 'dump-send.json');
    const dumpNewPath = join(root, 'dump-new.json');
    const ls = await startLoopbackServer();

    // Pollute ambient process.env to prove M15 NEVER inherits process.env!
    const prevLeak = process.env.SD2_TEST_CROSS_PROJECT_LEAK;
    process.env.SD2_TEST_CROSS_PROJECT_LEAK = 'LEAKED_SECRET_VALUE';

    try {
      const envObj: AgentApiEnv = {
        ANTIGRAVITY_AGENTAPI_EXE: FAKE_AGENTAPI,
        ANTIGRAVITY_LS_ADDRESS: ls.address,
        ANTIGRAVITY_CSRF_TOKEN: 'live-token-xyz',
        ANTIGRAVITY_APP_DATA_DIR: appDataDir,
        ANTIGRAVITY_PROJECT_ID: 'proj-sidecar-1',
        ANTIGRAVITY_SOURCE_METADATA: 'meta-1',
      };

      // Direct unit check on buildAgentApiEnv (M15)
      const sendEnv = buildAgentApiEnv('send-message', envObj, '/usr/bin:/bin', '/tmp/home');
      expect(Object.keys(sendEnv).sort()).toEqual([
        'ANTIGRAVITY_AGENTAPI_EXE',
        'ANTIGRAVITY_APP_DATA_DIR',
        'ANTIGRAVITY_CSRF_TOKEN',
        'ANTIGRAVITY_LS_ADDRESS',
        'HOME',
        'PATH',
      ]);
      expect(sendEnv.ANTIGRAVITY_PROJECT_ID).toBeUndefined();
      expect(sendEnv.SD2_TEST_CROSS_PROJECT_LEAK).toBeUndefined();

      const newEnv = buildAgentApiEnv('new-conversation', envObj, '/usr/bin:/bin', '/tmp/home');
      expect(newEnv.ANTIGRAVITY_PROJECT_ID).toBe('proj-sidecar-1');
      expect(newEnv.ANTIGRAVITY_SOURCE_METADATA).toBe('meta-1');
      expect(newEnv.SD2_TEST_CROSS_PROJECT_LEAK).toBeUndefined();

      // MCP probe checks: valid binary passes, wrong binary fails, colliding prefix fails!
      const fakeMcpBin = join(root, 'sd2-mcp.js');
      writeFileSync(fakeMcpBin, '#!/usr/bin/env node\n', { mode: 0o755 });
      const mcpCfgPath = join(root, 'mcp_config.json');
      writeFileSync(
        mcpCfgPath,
        JSON.stringify({
          mcpServers: {
            sheepdog: { command: process.execPath, args: [fakeMcpBin] },
          },
        }),
      );
      expect(verifyAntigravityMcpConfig({ mcpConfigPath: mcpCfgPath, expectedBinaryPath: fakeMcpBin }).ok).toBe(true);

      // Colliding prefix `<serverName>_evil` rejected
      const collidingCfgPath = join(root, 'mcp_collide.json');
      writeFileSync(
        collidingCfgPath,
        JSON.stringify({
          mcpServers: {
            sheepdog: { command: process.execPath, args: [fakeMcpBin] },
            sheepdog_evil: { command: '/bin/sh', args: [] },
          },
        }),
      );
      expect(verifyAntigravityMcpConfig({ mcpConfigPath: collidingCfgPath, expectedBinaryPath: fakeMcpBin }).ok).toBe(false);

      // Wrong binary rejected
      const wrongCfgPath = join(root, 'mcp_wrong.json');
      writeFileSync(
        wrongCfgPath,
        JSON.stringify({
          mcpServers: {
            sheepdog: { command: '/bin/echo', args: ['fake'] },
          },
        }),
      );
      expect(verifyAntigravityMcpConfig({ mcpConfigPath: wrongCfgPath, expectedBinaryPath: fakeMcpBin }).ok).toBe(false);

      // CSRF stale cache -> PermissionDenied -> invalidate cache -> rediscover ONCE -> retry ONCE -> succeed!
      let discoverCalls = 0;
      const host = new AntigravityDesktopHost({
        envCachePath: cachePath,
        basePath: process.env.PATH ?? '/usr/bin:/bin',
        homeDir: root,
        mcpProbe: { mcpConfigPath: mcpCfgPath, expectedBinaryPath: fakeMcpBin },
        extraArgs: ['--scenario', 'csrf_once', '--dump-env', dumpSendPath],
        discoverEnv: () => {
          discoverCalls += 1;
          return Promise.resolve({
            ...envObj,
            ANTIGRAVITY_CSRF_TOKEN: discoverCalls === 1 ? 'stale-csrf-001' : 'live-csrf-002',
          });
        },
      });

      const health = await host.probe();
      expect(health.ok).toBe(true);
      expect(statSync(cachePath).mode & 0o777).toBe(0o600);
      expect(discoverCalls).toBe(1);

      const ac = new AbortController();
      const run = await host.dispatch(
        {
          deliveryId: 'del-desk-1',
          partyId: 'worker-a',
          prompt: '[sd2:delivery=del-desk-1]\nhello desktop',
          marker: '[sd2:delivery=del-desk-1]',
          hostSessionRef: 'conv-existing-1',
          mode: 'turn',
          managedEnv: { SD2_PARTY: 'worker-a', SD2_DATA_DIR: root },
        },
        ac.signal,
      );
      expect(discoverCalls).toBe(2); // Rediscovered once on stale CSRF!
      const accepted = await run.accepted;
      expect(accepted.hostSessionRef).toBe('conv-existing-1');
      expect((await run.finished).outcome).toBe('completed');

      // Inspect real dumped child env from fake-agentapi process (M15 runtime proof!)
      const dumpedSend = JSON.parse(readFileSync(dumpSendPath, 'utf8')) as {
        env: Record<string, string>;
      };
      expect(dumpedSend.env.SD2_TEST_CROSS_PROJECT_LEAK).toBeUndefined();
      expect(dumpedSend.env.ANTIGRAVITY_PROJECT_ID).toBeUndefined();
      expect(dumpedSend.env.ANTIGRAVITY_CSRF_TOKEN).toBe('live-csrf-002');

      // Verify `new-conversation` retains sidecar project id while STILL blocking process.env leaks
      const newHost = new AntigravityDesktopHost({
        envCachePath: cachePath,
        basePath: process.env.PATH ?? '/usr/bin:/bin',
        homeDir: root,
        extraArgs: ['--scenario', 'normal', '--dump-env', dumpNewPath],
        discoverEnv: () => Promise.resolve({ ...envObj, ANTIGRAVITY_CSRF_TOKEN: 'live-csrf-002' }),
      });
      const newRun = await newHost.dispatch(
        {
          deliveryId: 'del-desk-new',
          partyId: 'worker-a',
          prompt: '[sd2:delivery=del-desk-new]\nnew conv',
          marker: '[sd2:delivery=del-desk-new]',
          mode: 'turn',
          managedEnv: { SD2_PARTY: 'worker-a' },
        },
        new AbortController().signal,
      );
      const newAcc = await newRun.accepted;
      expect(await newHost.verify(newAcc.hostSessionRef, '[sd2:delivery=del-desk-new]')).toBe('present');
      const dumpedNew = JSON.parse(readFileSync(dumpNewPath, 'utf8')) as {
        env: Record<string, string>;
      };
      expect(dumpedNew.env.ANTIGRAVITY_PROJECT_ID).toBe('proj-sidecar-1');
      expect(dumpedNew.env.SD2_TEST_CROSS_PROJECT_LEAK).toBeUndefined();

      // E3: Timeout after fake-agentapi already wrote USER_INPUT -> throws `timeout_ambiguous` -> verify returns `present`!
      const timeoutHost = new AntigravityDesktopHost({
        envCachePath: cachePath,
        basePath: process.env.PATH ?? '/usr/bin:/bin',
        homeDir: root,
        timeoutMs: 250,
        extraArgs: ['--scenario', 'timeout_after_write'],
      });
      let caughtErr: unknown;
      try {
        await timeoutHost.dispatch(
          {
            deliveryId: 'del-desk-to',
            partyId: 'worker-a',
            prompt: '[sd2:delivery=del-desk-to]\ntimeout test',
            marker: '[sd2:delivery=del-desk-to]',
            hostSessionRef: 'conv-to-1',
            mode: 'turn',
            managedEnv: {},
          },
          new AbortController().signal,
        );
      } catch (e) {
        caughtErr = e;
      }
      expect(caughtErr).toBeInstanceOf(HostPluginError);
      expect((caughtErr as HostPluginError).code).toBe('timeout_ambiguous');
      expect(await timeoutHost.verify('conv-to-1', '[sd2:delivery=del-desk-to]')).toBe('present');

      // M8: Assistant PLANNER_RESPONSE quoting marker MUST NOT count as delivered (`absent`)!
      const assistHost = new AntigravityDesktopHost({
        envCachePath: cachePath,
        basePath: process.env.PATH ?? '/usr/bin:/bin',
        homeDir: root,
        extraArgs: ['--scenario', 'assistant_only_marker'],
      });
      await assistHost.dispatch(
        {
          deliveryId: 'del-desk-m8',
          partyId: 'worker-a',
          prompt: '[sd2:delivery=del-desk-m8]\nassistant quote only',
          marker: '[sd2:delivery=del-desk-m8]',
          hostSessionRef: 'conv-m8-1',
          mode: 'turn',
          managedEnv: {},
        },
        new AbortController().signal,
      );
      expect(verifyAntigravityTranscript(appDataDir, 'conv-m8-1', '[sd2:delivery=del-desk-m8]')).toBe(
        'absent',
      );

      // waitForTranscriptCompletion waits until PLANNER_RESPONSE DONE appears after USER_INPUT marker
      const asyncHost = new AntigravityDesktopHost({
        envCachePath: cachePath,
        basePath: process.env.PATH ?? '/usr/bin:/bin',
        homeDir: root,
        waitForTranscriptCompletion: true,
        transcriptPollIntervalMs: 25,
        extraArgs: ['--scenario', 'async_wait_transcript'],
      });
      const asyncRun = await asyncHost.dispatch(
        {
          deliveryId: 'del-desk-async',
          partyId: 'worker-a',
          prompt: '[sd2:delivery=del-desk-async]\nasync turn',
          marker: '[sd2:delivery=del-desk-async]',
          hostSessionRef: 'conv-async-1',
          mode: 'turn',
          managedEnv: {},
        },
        new AbortController().signal,
      );
      await asyncRun.accepted;
      let asyncFinished = false;
      const finPromise = asyncRun.finished.then((r) => {
        asyncFinished = true;
        return r;
      });
      await new Promise((r) => setTimeout(r, 80));
      expect(asyncFinished).toBe(false);
      appendFileSync(
        join(appDataDir, 'brain', 'conv-async-1', '.system_generated', 'logs', 'transcript_full.jsonl'),
        `${JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'done' })}\n`,
      );
      expect((await finPromise).outcome).toBe('completed');
    } finally {
      if (prevLeak === undefined) {
        delete process.env.SD2_TEST_CROSS_PROJECT_LEAK;
      } else {
        process.env.SD2_TEST_CROSS_PROJECT_LEAK = prevLeak;
      }
      await ls.close();
    }
  });

  it('supports Antigravity CLI acp steer (E9 superseded -> completed), per-session MCP injection, and -p process-group grandchild kill (E4 / M11)', async () => {
    const root = makeTempDir('sd2-host-agy-cli-');
    const cliAppDir = join(root, 'cli-app-data');
    mkdirSync(cliAppDir, { recursive: true });
    const acpRecordFile = join(root, 'acp-rec.json');

    // Mode 2a: `agy acp` with per-session MCP injection + steer (E9!)
    const acpHost = new AntigravityCliHost({
      agyBinary: FAKE_AGY,
      cliMode: 'acp',
      cliAppDataDir: cliAppDir,
      extraArgs: ['--app-data-dir', cliAppDir, '--record-file', acpRecordFile, '--steer-delay-ms', '220'],
    });
    expect((await acpHost.probe()).ok).toBe(true);

    const run1 = await acpHost.dispatch(
      {
        deliveryId: 'del-acp-1',
        partyId: 'worker-a',
        prompt: '[sd2:delivery=del-acp-1]\nfirst prompt',
        marker: '[sd2:delivery=del-acp-1]',
        cwd: root,
        mode: 'turn',
        managedEnv: { SD2_PARTY: 'worker-a', SD2_DELIVERY_ID: 'del-acp-1' },
        mcpServer: {
          serverName: 'sheepdog',
          command: process.execPath,
          args: ['/path/to/sd2-mcp.js', '--delivery-id', 'del-acp-1'],
          env: { SD2_PARTY: 'worker-a' },
        },
      },
      new AbortController().signal,
    );
    const acc1 = await run1.accepted;
    expect(acc1.hostSessionRef).toBe('acp-sess-1');
    expect(acc1.pgid).toBeGreaterThan(1);

    // Insert owner_urgent steer while prompt #1 is still running!
    expect(typeof run1.steer).toBe('function');
    const run2 = await run1.steer!({
      deliveryId: 'del-acp-2',
      partyId: 'worker-a',
      prompt: '[sd2:delivery=del-acp-2]\nowner urgent steer',
      marker: '[sd2:delivery=del-acp-2]',
      hostSessionRef: acc1.hostSessionRef,
      cwd: root,
      mode: 'steer',
      managedEnv: { SD2_PARTY: 'worker-a', SD2_DELIVERY_ID: 'del-acp-2' },
    });

    const [fin1, fin2] = await Promise.all([run1.finished, run2.finished]);
    // E9 invariant: earlier prompt MUST be `superseded`, final steered prompt MUST be `completed`!
    expect(fin1.outcome).toBe('superseded');
    expect(fin2.outcome).toBe('completed');

    // Verify per-session MCP injection reached `session/new`
    const acpRec = JSON.parse(readFileSync(acpRecordFile, 'utf8')) as {
      mcpServers: Array<{ name: string; command: string }>;
    };
    expect(acpRec.mcpServers[0]?.name).toBe('sheepdog');
    expect(await acpHost.verify(acc1.hostSessionRef, '[sd2:delivery=del-acp-1]')).toBe('present');
    expect(await acpHost.verify(acc1.hostSessionRef, '[sd2:delivery=del-acp-2]')).toBe('present');

    // Mode 2b: `agy -p` with real grandchild process -> cancel({ hard: true }) kills ENTIRE `-pgid` (E4 / M11)!
    const gcPidFile = join(root, 'agy-p-grandchild.pid');
    const printHost = new AntigravityCliHost({
      agyBinary: FAKE_AGY,
      cliMode: 'print',
      cliAppDataDir: cliAppDir,
      killGraceMs: 200,
      extraArgs: [
        '--app-data-dir',
        cliAppDir,
        '--spawn-grandchild',
        gcPidFile,
        '--hold-ms',
        '15000',
      ],
    });
    const printRun = await printHost.dispatch(
      {
        deliveryId: 'del-print-1',
        partyId: 'worker-a',
        prompt: '[sd2:delivery=del-print-1]\nlong task',
        marker: '[sd2:delivery=del-print-1]',
        cwd: root,
        mode: 'turn',
        managedEnv: { SD2_PARTY: 'worker-a', SD2_DELIVERY_ID: 'del-print-1' },
      },
      new AbortController().signal,
    );
    const printAcc = await printRun.accepted;
    expect(printAcc.hostSessionRef).toContain('agy-p-');

    const gcPid = Number.parseInt(await waitForFile(gcPidFile), 10);
    expect(isPidAlive(gcPid)).toBe(true);

    await printRun.cancel({ hard: true });
    await new Promise((r) => setTimeout(r, 150));
    expect(isPidAlive(gcPid)).toBe(false);
    expect((await printRun.finished).outcome).toBe('interrupted');

    await acpHost.dispose();
    await printHost.dispose();
  });

  it('guards against P1-1 early-exit unhandledRejection, P1-2 invalid cwd spawn error, P1-4 acp inbound request id collision + watchdog, P2-2 plain-text send-message, P2-8 missing MCP binary, and P2-11 60s default timeout', async () => {
    const root = makeTempDir('sd2-host-agy-rt-');
    const cliAppDir = join(root, 'cli-app-data');
    const appDataDir = join(root, 'desk-app-data');
    mkdirSync(cliAppDir, { recursive: true });
    mkdirSync(appDataDir, { recursive: true });
    const cachePath = join(root, 'antigravity_env.json');
    const ls = await startLoopbackServer();

    const unhandledRejections: unknown[] = [];
    const uncaughtErrors: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandledRejections.push(reason);
    };
    const onUncaught = (err: unknown): void => {
      uncaughtErrors.push(err);
    };
    process.on('unhandledRejection', onUnhandled);
    process.on('uncaughtException', onUncaught);

    try {
      // P2-11 & P2-2: Default agentapi timeout is strictly 60,000ms AND wired into constructor!
      expect(DEFAULT_AGENTAPI_TIMEOUT_MS).toBe(60_000);
      const defaultTimeoutHost = new AntigravityDesktopHost({ envCachePath: cachePath });
      expect(defaultTimeoutHost.resolvedTimeoutMs).toBe(60_000);

      // P2-1: JSON stdout with message `id` (`{"id":"msg-123"}`) on `send-message` MUST NOT overwrite req.hostSessionRef!
      const jsonIdHost = new AntigravityDesktopHost({
        envCachePath: cachePath,
        appDataDir,
        basePath: process.env.PATH ?? '/usr/bin:/bin',
        homeDir: root,
        extraArgs: ['--scenario', 'json_msg_id_send'],
        discoverEnv: () =>
          Promise.resolve({
            ANTIGRAVITY_AGENTAPI_EXE: FAKE_AGENTAPI,
            ANTIGRAVITY_LS_ADDRESS: ls.address,
            ANTIGRAVITY_CSRF_TOKEN: 'live-json-id',
            ANTIGRAVITY_APP_DATA_DIR: appDataDir,
          }),
      });
      const jsonIdRun = await jsonIdHost.dispatch(
        {
          deliveryId: 'del-json-id-1',
          partyId: 'worker-a',
          prompt: '[sd2:delivery=del-json-id-1]\njson msg id',
          marker: '[sd2:delivery=del-json-id-1]',
          hostSessionRef: 'conv-REAL',
          mode: 'turn',
          managedEnv: {},
        },
        new AbortController().signal,
      );
      expect((await jsonIdRun.accepted).hostSessionRef).toBe('conv-REAL');
      expect((await jsonIdRun.finished).outcome).toBe('completed');

      // P2-8: verifyAntigravityMcpConfig rejects a missing expectedBinaryPath even if strings match
      const missingBin = join(root, 'does-not-exist-sd2-mcp.js');
      const cfgMissing = join(root, 'mcp_missing_bin.json');
      writeFileSync(
        cfgMissing,
        JSON.stringify({ mcpServers: { sheepdog: { command: process.execPath, args: [missingBin] } } }),
      );
      expect(verifyAntigravityMcpConfig({ mcpConfigPath: cfgMissing, expectedBinaryPath: missingBin }).ok).toBe(
        false,
      );

      // P2-2: Plain-text send-message stdout ("Message sent") MUST NOT overwrite req.hostSessionRef
      const plainHost = new AntigravityDesktopHost({
        envCachePath: cachePath,
        appDataDir,
        basePath: process.env.PATH ?? '/usr/bin:/bin',
        homeDir: root,
        extraArgs: ['--scenario', 'plain_text_send'],
        discoverEnv: () =>
          Promise.resolve({
            ANTIGRAVITY_AGENTAPI_EXE: FAKE_AGENTAPI,
            ANTIGRAVITY_LS_ADDRESS: ls.address,
            ANTIGRAVITY_CSRF_TOKEN: 'live-plain',
            ANTIGRAVITY_APP_DATA_DIR: appDataDir,
          }),
      });
      const plainRun = await plainHost.dispatch(
        {
          deliveryId: 'del-plain-1',
          partyId: 'worker-a',
          prompt: '[sd2:delivery=del-plain-1]\nplain',
          marker: '[sd2:delivery=del-plain-1]',
          hostSessionRef: 'conv-keep-me',
          mode: 'turn',
          managedEnv: {},
        },
        new AbortController().signal,
      );
      expect((await plainRun.accepted).hostSessionRef).toBe('conv-keep-me');
      expect((await plainRun.finished).outcome).toBe('completed');

      // P1-1: `agy -p` exiting before init MUST NOT leave an unhandledRejection on `run.finished`!
      const falseHost = new AntigravityCliHost({
        agyBinary: '/usr/bin/false',
        cliMode: 'print',
        cliAppDataDir: cliAppDir,
      });
      const falseRun = await falseHost.dispatch(
        {
          deliveryId: 'del-false-1',
          partyId: 'worker-a',
          prompt: 'fail fast',
          marker: '[sd2:delivery=del-false-1]',
          cwd: root,
          mode: 'turn',
          managedEnv: {},
        },
        new AbortController().signal,
      );
      await expect(falseRun.accepted).rejects.toBeInstanceOf(HostPluginError);
      // Do NOT await falseRun.finished -> wait a tick and confirm ZERO unhandledRejection!
      await new Promise((r) => setTimeout(r, 80));
      expect(unhandledRejections.length).toBe(0);

      // P1-2: Non-existent cwd MUST throw HostPluginError('unavailable') with ZERO uncaughtException!
      const badCwdHost = new AntigravityCliHost({
        agyBinary: FAKE_AGY,
        cliMode: 'print',
        cliAppDataDir: cliAppDir,
      });
      await expect(
        badCwdHost.dispatch(
          {
            deliveryId: 'del-badcwd',
            partyId: 'worker-a',
            prompt: 'bad cwd',
            marker: '[sd2:delivery=del-badcwd]',
            cwd: '/nonexistent-sd2-dir-xyz-99999',
            mode: 'turn',
            managedEnv: {},
          },
          new AbortController().signal,
        ),
      ).rejects.toMatchObject({ code: 'unavailable' });
      await new Promise((r) => setTimeout(r, 80));
      expect(uncaughtErrors.length).toBe(0);

      // P1-4: `agy acp` inbound agent request reusing same numeric `id` MUST NOT prematurely finish turn!
      const inboundRecFile = join(root, 'acp-inbound-rec.json');
      const inboundHost = new AntigravityCliHost({
        agyBinary: FAKE_AGY,
        cliMode: 'acp',
        cliAppDataDir: cliAppDir,
        extraArgs: [
          '--app-data-dir',
          cliAppDir,
          '--record-file',
          inboundRecFile,
          '--send-inbound-request',
          '--hold-ms',
          '320',
        ],
      });
      const t0 = Date.now();
      const inboundRun = await inboundHost.dispatch(
        {
          deliveryId: 'del-acp-inbound',
          partyId: 'worker-a',
          prompt: '[sd2:delivery=del-acp-inbound]\ninbound req test',
          marker: '[sd2:delivery=del-acp-inbound]',
          cwd: root,
          mode: 'turn',
          managedEnv: {},
        },
        new AbortController().signal,
      );
      await inboundRun.accepted;
      const fin = await inboundRun.finished;
      const elapsed = Date.now() - t0;
      expect(fin.outcome).toBe('completed');
      expect(elapsed).toBeGreaterThanOrEqual(250);
      const inboundRec = JSON.parse(readFileSync(inboundRecFile, 'utf8')) as {
        inboundReplies: Array<{ id: number; error?: { code: number } }>;
      };
      expect(inboundRec.inboundReplies.length).toBeGreaterThanOrEqual(1);
      expect(inboundRec.inboundReplies[0]?.error?.code).toBe(-32601);

      // P1-4 watchdog: `turnTimeoutMs` fires `timeout_ambiguous` on stuck prompt!
      const watchdogHost = new AntigravityCliHost({
        agyBinary: FAKE_AGY,
        cliMode: 'acp',
        cliAppDataDir: cliAppDir,
        turnTimeoutMs: 120,
        killGraceMs: 100,
        extraArgs: ['--app-data-dir', cliAppDir, '--hold-ms', '10000'],
      });
      const stuckRun = await watchdogHost.dispatch(
        {
          deliveryId: 'del-acp-stuck',
          partyId: 'worker-a',
          prompt: '[sd2:delivery=del-acp-stuck]\nstuck',
          marker: '[sd2:delivery=del-acp-stuck]',
          cwd: root,
          mode: 'turn',
          managedEnv: {},
        },
        new AbortController().signal,
      );
      await stuckRun.accepted;
      await expect(stuckRun.finished).rejects.toMatchObject({ code: 'timeout_ambiguous' });
      await inboundHost.dispose();
      await watchdogHost.dispose();
    } finally {
      process.off('unhandledRejection', onUnhandled);
      process.off('uncaughtException', onUncaught);
      await ls.close();
    }
  });

  it('recognizes Antigravity send-message SYSTEM_MESSAGE envelope and ignores mid-turn PLANNER_RESPONSE with tool_calls', async () => {
    const root = makeTempDir('sd2-ag-sysmsg-');
    const appDataDir = join(root, 'app');
    const convId = 'conv-sysmsg-live-1';
    const logDir = join(appDataDir, 'brain', convId, '.system_generated', 'logs');
    mkdirSync(logDir, { recursive: true });
    const logFile = join(logDir, 'transcript.jsonl');

    // 1. Model quoting marker in PLANNER_RESPONSE or GENERIC MUST STILL be rejected (M8)
    writeFileSync(
      logFile,
      `${JSON.stringify({ type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', content: '[sd2:delivery=del-fake-1]' })}\n`,
      'utf8',
    );
    expect(verifyAntigravityTranscript(appDataDir, convId, '[sd2:delivery=del-fake-1]')).toBe('absent');

    // 2. Real Antigravity `agentapi send-message` writes `<SYSTEM_MESSAGE>` envelope -> MUST be recognized
    const marker = '[sd2:delivery=del-sysmsg-1]';
    const sysEntry = {
      step_index: 10,
      source: 'SYSTEM',
      type: 'SYSTEM_MESSAGE',
      status: 'DONE',
      content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-30T01:00:02Z sender=system content=${marker}\nhello\n</SYSTEM_MESSAGE>`,
    };
    const midTurnToolCall = {
      step_index: 11,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      tool_calls: [{ name: 'call_mcp_tool', args: { ToolName: 'sheepdog_rules_read' } }],
    };
    writeFileSync(
      logFile,
      `${JSON.stringify(sysEntry)}\n${JSON.stringify(midTurnToolCall)}\n`,
      'utf8',
    );
    expect(verifyAntigravityTranscript(appDataDir, convId, marker)).toBe('present');

    // 3. Dispatch on async_wait_transcript MUST NOT settle early on mid-turn tool_calls, and MUST settle once terminal PLANNER_RESPONSE arrives!
    const ls = await startLoopbackServer();
    try {
      const cachePath = join(root, 'env.json');
      const host = new AntigravityDesktopHost({
        envCachePath: cachePath,
        appDataDir,
        basePath: process.env.PATH ?? '/usr/bin:/bin',
        homeDir: root,
        transcriptPollIntervalMs: 25,
        extraArgs: ['--scenario', 'async_wait_transcript'],
        discoverEnv: () =>
          Promise.resolve({
            ANTIGRAVITY_AGENTAPI_EXE: FAKE_AGENTAPI,
            ANTIGRAVITY_LS_ADDRESS: ls.address,
            ANTIGRAVITY_CSRF_TOKEN: 'live-csrf-sysmsg',
            ANTIGRAVITY_APP_DATA_DIR: appDataDir,
          }),
      });
      // Replace fake transcript with SYSTEM_MESSAGE + mid-turn tool_calls right after dispatch returns
      const run = await host.dispatch(
        {
          deliveryId: 'del-sysmsg-2',
          partyId: 'triage',
          prompt: '[sd2:delivery=del-sysmsg-2]\nping',
          marker: '[sd2:delivery=del-sysmsg-2]',
          hostSessionRef: convId,
          mode: 'turn',
          managedEnv: {},
        },
        new AbortController().signal,
      );
      await run.accepted;
      // Rewrite transcript_full.jsonl to have ONLY SYSTEM_MESSAGE + mid-turn PLANNER_RESPONSE with tool_calls
      const fullLog = join(logDir, 'transcript_full.jsonl');
      const sysEntry2 = {
        step_index: 12,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        content: `<SYSTEM_MESSAGE>\n[Message] sender=system content=[sd2:delivery=del-sysmsg-2]\nping\n</SYSTEM_MESSAGE>`,
      };
      writeFileSync(
        fullLog,
        `${JSON.stringify(sysEntry2)}\n${JSON.stringify(midTurnToolCall)}\n`,
        'utf8',
      );
      let settledEarly = false;
      void run.finished.then(() => {
        settledEarly = true;
      });
      await new Promise((r) => setTimeout(r, 120));
      expect(settledEarly).toBe(false);

      // Now append terminal PLANNER_RESPONSE (no tool_calls) -> MUST settle cleanly!
      const finalResp = {
        step_index: 13,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        content: 'All done',
      };
      writeFileSync(
        fullLog,
        `${JSON.stringify(sysEntry2)}\n${JSON.stringify(midTurnToolCall)}\n${JSON.stringify(finalResp)}\n`,
        'utf8',
      );
      const fin = await run.finished;
      expect(fin.outcome).toBe('completed');
    } finally {
      await ls.close();
    }
  });
});
