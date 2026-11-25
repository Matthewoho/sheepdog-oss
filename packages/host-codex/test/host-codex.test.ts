import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { HostPluginError } from '@sheepdog/delivery';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocketServer, type WebSocket } from 'ws';
import {
  CodexCliHost,
  CodexDesktopHost,
  verifyCodexItemsList,
  verifyCodexMcpConfigFile,
  verifyCodexRolloutInDirs,
} from '../src/index.js';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const FAKE_CODEX = resolve(TEST_DIR, 'fixtures/fake-codex.mjs');
chmodSync(FAKE_CODEX, 0o755);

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

interface FakeWsProxyHandle {
  readonly sockPath: string;
  readonly stats: {
    threadStarts: number;
    turnStarts: number;
    approvalResponses: Array<{ kind: string; decision: string }>;
  };
  readonly close: () => Promise<void>;
}

/**
 * Recorded behavior Unix-socket WebSocket server modeled on 2026-11-16 Codex Desktop
 * `codex app-server proxy` live test (§E).
 */
async function startFakeCodexWsProxy(opts: {
  readonly sockPath: string;
  readonly hookHash: string;
  readonly hookStatus?: string;
  readonly busyThreads?: ReadonlySet<string>;
  readonly triggerApproval?: boolean;
}): Promise<FakeWsProxyHandle> {
  const stats = {
    threadStarts: 0,
    turnStarts: 0,
    approvalResponses: [] as Array<{ kind: string; decision: string }>,
  };
  const threadItems = new Map<string, Array<{ turnId: string; item: Record<string, unknown> }>>();
  let threadSeq = 0;
  let turnSeq = 0;

  const httpServer = createHttpServer();
  const wss = new WebSocketServer({ server: httpServer });

  wss.on('connection', (ws: WebSocket) => {
    const pendingReqs = new Map<string, (res: Record<string, unknown>) => void>();
    let srvReqId = 1;

    const send = (obj: Record<string, unknown>): void => {
      if (ws.readyState === ws.OPEN) {
        ws.send(JSON.stringify(obj));
      }
    };

    const requestClient = (method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> => {
      const id = `ws-srv-${String(srvReqId++)}`;
      return new Promise((res) => {
        pendingReqs.set(id, res);
        send({ id, method, params });
      });
    };

    const asStr = (v: unknown): string => (typeof v === 'string' || typeof v === 'number' ? String(v) : '');

    ws.on('message', (raw) => {
      void (async () => {
        const textRaw =
          typeof raw === 'string'
            ? raw
            : Buffer.isBuffer(raw)
              ? raw.toString('utf8')
              : Array.isArray(raw)
                ? Buffer.concat(raw).toString('utf8')
                : Buffer.from(raw).toString('utf8');
        const msg = JSON.parse(textRaw) as Record<string, unknown>;
        if (msg.id !== undefined && msg.method === undefined) {
          const key = asStr(msg.id);
          const waiter = pendingReqs.get(key);
          if (waiter !== undefined) {
            pendingReqs.delete(key);
            waiter((msg.result as Record<string, unknown>) ?? {});
          }
          return;
        }
        const id = msg.id;
        const method = asStr(msg.method);
        const params = (msg.params as Record<string, unknown>) ?? {};

        if (method === 'initialize') {
          send({ id, result: { userAgent: 'fake-codex-desktop/0.169.0' } });
          return;
        }
        if (method === 'initialized') return;
        if (method === 'hooks/list') {
          send({
            id,
            result: {
              hooks: [
                {
                  key: 'pre-tool-use-sd2',
                  eventName: 'PreToolUse',
                  trustStatus: opts.hookStatus ?? 'trusted',
                  currentHash: opts.hookHash,
                },
              ],
            },
          });
          return;
        }
        if (method === 'thread/start') {
          stats.threadStarts += 1;
          threadSeq += 1;
          const tid = `desk-thr-${String(threadSeq)}`;
          threadItems.set(tid, []);
          send({ id, result: { thread: { id: tid }, sessionId: tid } });
          return;
        }
        if (method === 'thread/resume') {
          const tid = asStr(params.threadId);
          if (opts.busyThreads?.has(tid)) {
            send({
              id,
              error: { code: -32600, message: `thread ${tid} already has an active writer` },
            });
            return;
          }
          if (!threadItems.has(tid)) {
            threadItems.set(tid, []);
          }
          send({ id, result: { thread: { id: tid } } });
          return;
        }
        if (method === 'thread/items/list') {
          const tid = asStr(params.threadId);
          send({ id, result: { data: threadItems.get(tid) ?? [] } });
          return;
        }
        if (method === 'turn/start') {
          stats.turnStarts += 1;
          turnSeq += 1;
          const tid = asStr(params.threadId);
          const turnId = `desk-turn-${String(turnSeq)}`;
          const input = params.input as Array<{ text?: string }> | undefined;
          const text = input?.[0]?.text ?? '';
          const items = threadItems.get(tid) ?? [];
          items.push({ turnId, item: { type: 'userMessage', text } });
          items.push({
            turnId,
            item: { type: 'agentMessage', text: 'Assistant mention of [sd2:delivery=fake-assistant-only]' },
          });
          threadItems.set(tid, items);

          send({ id, result: { turn: { id: turnId, status: 'inProgress', items: [] } } });

          if (opts.triggerApproval) {
            const resp = await requestClient('item/commandExecution/requestApproval', {
              threadId: tid,
              turnId,
              itemId: 'ws-call-1',
              command: 'rm -rf /tmp/something',
            });
            stats.approvalResponses.push({
              kind: 'command',
              decision: asStr(resp.decision),
            });
          }

          setTimeout(() => {
            send({ method: 'turn/completed', params: { turn: { id: turnId, status: 'completed' } } });
          }, 20);
        }
      })();
    });
  });

  await new Promise<void>((res, rej) => {
    httpServer.once('error', rej);
    httpServer.listen(opts.sockPath, () => res());
  });

  return {
    sockPath: opts.sockPath,
    stats,
    close: async () => {
      for (const client of wss.clients) {
        client.terminate();
      }
      await new Promise<void>((res) => wss.close(() => res()));
      await new Promise<void>((res) => httpServer.close(() => res()));
    },
  };
}

afterEach(() => {
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('@sheepdog/host-codex', () => {
  it('supports Codex CLI app-server (E8/M16 hook_untrusted, command+file approval bridge, M8 user-only rollout verify, E4/M11 -pgid kill) and codex exec </dev/null', async () => {
    const root = makeTempDir('sd2-host-codex-cli-');
    const sessionsDir = join(root, 'sessions');
    mkdirSync(sessionsDir, { recursive: true });
    const goodHash = 'b'.repeat(64);
    const badHash = 'c'.repeat(64);

    // MCP config probe verification
    const fakeMcp = join(root, 'sd2-mcp.js');
    writeFileSync(fakeMcp, '#!/usr/bin/env node\n', { mode: 0o755 });
    const cfgToml = join(root, 'config.toml');
    writeFileSync(
      cfgToml,
      `[mcp_servers.sheepdog]\ncommand = "${process.execPath}"\nargs = ["${fakeMcp}"]\n`,
    );
    expect(verifyCodexMcpConfigFile({ configTomlPath: cfgToml, expectedBinaryPath: fakeMcp }).ok).toBe(true);

    // E8 / M16: Mismatched hook hash -> probe returns `hook_untrusted` and 0 turn/start issued!
    const untrustedRecord = join(root, 'untrusted-rec.json');
    const untrustedHost = new CodexCliHost({
      codexBinary: FAKE_CODEX,
      cliMode: 'app-server',
      sessionsDir,
      expectedHooks: [{ key: 'pre-tool-use-sd2', expectedHash: goodHash }],
      extraArgs: [
        '--sessions-dir',
        sessionsDir,
        '--record-file',
        untrustedRecord,
        '--hook-hash',
        badHash,
        '--hook-status',
        'modified',
      ],
    });
    const badProbe = await untrustedHost.probe();
    expect(badProbe.ok).toBe(false);
    expect(badProbe.errorCode).toBe('hook_untrusted');

    // Defense-in-depth: even direct dispatch refuses with hook_untrusted and 0 turn/start!
    await expect(
      untrustedHost.dispatch(
        {
          deliveryId: 'del-e8',
          partyId: 'worker-a',
          prompt: '[sd2:delivery=del-e8]\nshould never run',
          marker: '[sd2:delivery=del-e8]',
          cwd: root,
          mode: 'turn',
          managedEnv: {},
        },
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ code: 'hook_untrusted' });
    const untrustedRecData = JSON.parse(readFileSync(untrustedRecord, 'utf8')) as {
      turnStarts: unknown[];
    };
    expect(untrustedRecData.turnStarts.length).toBe(0);

    // Happy path: trusted hook + dual commandExecution & fileChange approval bridge!
    const okRecord = join(root, 'ok-rec.json');
    const cliHost = new CodexCliHost({
      codexBinary: FAKE_CODEX,
      cliMode: 'app-server',
      sessionsDir,
      expectedHooks: [{ key: 'pre-tool-use-sd2', expectedHash: goodHash }],
      mcpProbe: { configTomlPath: cfgToml, expectedBinaryPath: fakeMcp },
      extraArgs: [
        '--sessions-dir',
        sessionsDir,
        '--record-file',
        okRecord,
        '--hook-hash',
        goodHash,
        '--hook-status',
        'trusted',
        '--trigger-approvals',
      ],
    });
    expect((await cliHost.probe()).ok).toBe(true);

    const seenApprovals: string[] = [];
    const run = await cliHost.dispatch(
      {
        deliveryId: 'del-codex-1',
        partyId: 'worker-a',
        prompt: '[sd2:delivery=del-codex-1]\nrun work',
        marker: '[sd2:delivery=del-codex-1]',
        cwd: root,
        mode: 'turn',
        managedEnv: { SD2_PARTY: 'worker-a' },
        mcpServer: {
          serverName: 'sheepdog',
          command: process.execPath,
          args: [fakeMcp],
        },
        onApprovalRequest: (req) => {
          seenApprovals.push(req.toolCall.tool);
          if (req.toolCall.tool === 'shell') {
            return Promise.resolve({ decision: 'decline', reason: 'denied by test' });
          }
          return Promise.resolve({ decision: 'accept', reason: 'allowed file write' });
        },
      },
      new AbortController().signal,
    );
    const acc = await run.accepted;
    expect(acc.hostSessionRef).toBe('codex-thr-1');
    expect(acc.hostTurnRef).toMatch(/^codex-turn-\d+-1$/);
    expect((await run.finished).outcome).toBe('completed');
    expect(seenApprovals).toEqual(['shell', 'file_write']);

    const okRecData = JSON.parse(readFileSync(okRecord, 'utf8')) as {
      approvalResponses: Array<{ kind: string; response: { decision: string } }>;
    };
    expect(okRecData.approvalResponses).toEqual([
      { kind: 'command', response: { decision: 'decline' } },
      { kind: 'fileChange', response: { decision: 'accept' } },
    ]);

    // Rollout verify finds user-role marker
    expect(await cliHost.verify(acc.hostSessionRef, '[sd2:delivery=del-codex-1]')).toBe('present');

    // M8: Assistant-only marker in rollout MUST return `absent`!
    const m8Host = new CodexCliHost({
      codexBinary: FAKE_CODEX,
      cliMode: 'app-server',
      sessionsDir,
      expectedHooks: [{ key: 'pre-tool-use-sd2', expectedHash: goodHash }],
      extraArgs: [
        '--sessions-dir',
        sessionsDir,
        '--hook-hash',
        goodHash,
        '--assistant-only-marker',
        '[sd2:delivery=del-m8-fake]',
      ],
    });
    const m8Run = await m8Host.dispatch(
      {
        deliveryId: 'del-m8-fake',
        partyId: 'worker-a',
        prompt: 'plain prompt',
        marker: '[sd2:delivery=del-m8-fake]',
        cwd: root,
        mode: 'turn',
        managedEnv: {},
      },
      new AbortController().signal,
    );
    const m8Acc = await m8Run.accepted;
    await m8Run.finished;
    expect(verifyCodexRolloutInDirs([sessionsDir], m8Acc.hostSessionRef, '[sd2:delivery=del-m8-fake]')).toBe('absent');

    // E4 / M11: Real grandchild process killed via `-pgid` when cancel({ hard: true }) is called!
    const gcPidFile = join(root, 'codex-gc.pid');
    const killHost = new CodexCliHost({
      codexBinary: FAKE_CODEX,
      cliMode: 'app-server',
      sessionsDir,
      expectedHooks: [{ key: 'pre-tool-use-sd2', expectedHash: goodHash }],
      killGraceMs: 200,
      extraArgs: [
        '--sessions-dir',
        sessionsDir,
        '--hook-hash',
        goodHash,
        '--spawn-grandchild',
        gcPidFile,
        '--hold-ms',
        '15000',
      ],
    });
    const killRun = await killHost.dispatch(
      {
        deliveryId: 'del-codex-kill',
        partyId: 'worker-a',
        prompt: '[sd2:delivery=del-codex-kill]\nsleep long',
        marker: '[sd2:delivery=del-codex-kill]',
        cwd: root,
        mode: 'turn',
        managedEnv: {},
      },
      new AbortController().signal,
    );
    await killRun.accepted;
    const gcPid = Number.parseInt(await waitForFile(gcPidFile), 10);
    expect(isPidAlive(gcPid)).toBe(true);
    await killRun.cancel({ hard: true });
    await new Promise((r) => setTimeout(r, 150));
    expect(isPidAlive(gcPid)).toBe(false);
    expect((await killRun.finished).outcome).toBe('interrupted');

    // Mode 3b: `codex exec --json` MUST pass `stdio: ['ignore', ...]` (`</dev/null`), pass `-c hooks.state={...}`, and NOT hang!
    const execRecFile = join(root, 'exec-rec.json');
    const execHost = new CodexCliHost({
      codexBinary: FAKE_CODEX,
      cliMode: 'exec',
      sessionsDir,
      expectedHooks: [{ key: 'pre-tool-use-sd2', expectedHash: goodHash }],
      extraArgs: ['--sessions-dir', sessionsDir, '--hook-hash', goodHash, '--record-file', execRecFile],
    });
    expect((await execHost.probe()).ok).toBe(true);
    const execRun = await execHost.dispatch(
      {
        deliveryId: 'del-exec-1',
        partyId: 'worker-a',
        prompt: '[sd2:delivery=del-exec-1]\nbatch task',
        marker: '[sd2:delivery=del-exec-1]',
        cwd: root,
        mode: 'turn',
        managedEnv: {},
      },
      new AbortController().signal,
    );
    const execAcc = await execRun.accepted;
    expect(execAcc.hostSessionRef).toContain('codex-exec-');
    expect((await execRun.finished).outcome).toBe('completed');
    expect(await execHost.verify(execAcc.hostSessionRef, '[sd2:delivery=del-exec-1]')).toBe('present');
    // Assert `-c hooks.state={...}` was actually forwarded to `codex exec` argv!
    const execRec = JSON.parse(readFileSync(execRecFile, 'utf8')) as { mode: string; argv: string[] };
    expect(execRec.mode).toBe('exec');
    expect(execRec.argv).toContain('-c');
    expect(execRec.argv.some((a) => a.startsWith('hooks.state=') && a.includes(goodHash))).toBe(true);

    // Direct `codex exec` dispatch with mismatched hook hash MUST fail closed with `hook_untrusted` & 0 exec spawned!
    const badExecRec = join(root, 'bad-exec-rec.json');
    const badExecHost = new CodexCliHost({
      codexBinary: FAKE_CODEX,
      cliMode: 'exec',
      sessionsDir,
      expectedHooks: [{ key: 'pre-tool-use-sd2', expectedHash: goodHash }],
      extraArgs: ['--sessions-dir', sessionsDir, '--hook-hash', badHash, '--hook-status', 'modified', '--record-file', badExecRec],
    });
    await expect(
      badExecHost.dispatch(
        {
          deliveryId: 'del-exec-bad-hook',
          partyId: 'worker-a',
          prompt: 'must not execute',
          marker: '[sd2:delivery=del-exec-bad-hook]',
          cwd: root,
          mode: 'turn',
          managedEnv: {},
        },
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ code: 'hook_untrusted' });
    // Only the probe app-server ran (zero `mode: 'exec'` record written)!
    if (existsSync(badExecRec)) {
      const badRecData = JSON.parse(readFileSync(badExecRec, 'utf8')) as { mode?: string };
      expect(badRecData.mode).not.toBe('exec');
    }

    await cliHost.dispose();
    await killHost.dispose();
    await execHost.dispose();
  });

  it('enforces Codex Desktop allowUnverifiedHost default block, ws+unix: transport, E12/M13 writer_busy in prepareSession, and M8 user-only items verify', async () => {
    const root = makeTempDir('sd2-host-codex-desk-');
    const sockPath = join(root, 'codex-proxy.sock');
    const goodHash = 'd'.repeat(64);
    const proxy = await startFakeCodexWsProxy({
      sockPath,
      hookHash: goodHash,
      busyThreads: new Set(['desk-busy-thr']),
      triggerApproval: true,
    });

    try {
      // Spec 005 §5.2/§5.3: Default `allowUnverifiedHost` is FALSE -> probe refuses!
      const defaultBlocked = new CodexDesktopHost({ sockPath });
      const defaultProbe = await defaultBlocked.probe();
      expect(defaultProbe.ok).toBe(false);
      expect(defaultProbe.errorCode).toBe('unavailable');
      expect(defaultProbe.detail).toContain('allowUnverifiedHost');

      // Explicitly opted in -> connects over `ws+unix://`, verifies hook trust, dispatches & handles approval!
      const deskHost = new CodexDesktopHost({
        sockPath,
        allowUnverifiedHost: true,
        expectedHooks: [{ key: 'pre-tool-use-sd2', expectedHash: goodHash }],
      });
      expect((await deskHost.probe()).ok).toBe(true);

      // E12 / M13: `prepareSession` catches `already has an active writer` -> throws `writer_busy` with 0 new threads!
      let busyErr: unknown;
      try {
        await deskHost.prepareSession('desk-busy-thr');
      } catch (e) {
        busyErr = e;
      }
      expect(busyErr).toBeInstanceOf(HostPluginError);
      expect((busyErr as HostPluginError).code).toBe('writer_busy');
      expect(proxy.stats.threadStarts).toBe(0);

      // Normal WebSocket dispatch + approval bridge + user-only verify
      const run = await deskHost.dispatch(
        {
          deliveryId: 'del-desk-ws-1',
          partyId: 'worker-a',
          prompt: '[sd2:delivery=del-desk-ws-1]\nhello codex desktop',
          marker: '[sd2:delivery=del-desk-ws-1]',
          cwd: root,
          mode: 'turn',
          managedEnv: {},
          onApprovalRequest: () => Promise.resolve({ decision: 'decline', reason: 'blocked' }),
        },
        new AbortController().signal,
      );
      const acc = await run.accepted;
      expect(acc.hostSessionRef).toBe('desk-thr-1');
      expect((await run.finished).outcome).toBe('completed');
      expect(proxy.stats.approvalResponses).toEqual([{ kind: 'command', decision: 'decline' }]);

      // M8: User message marker -> `present`, assistant-only marker -> `absent`!
      expect(await deskHost.verify(acc.hostSessionRef, '[sd2:delivery=del-desk-ws-1]')).toBe('present');
      expect(await deskHost.verify(acc.hostSessionRef, '[sd2:delivery=fake-assistant-only]')).toBe('absent');

      // Direct unit check on verifyCodexItemsList
      expect(
        verifyCodexItemsList(
          [{ turnId: 't1', item: { type: 'agentMessage', text: '[sd2:delivery=x]' } }],
          '[sd2:delivery=x]',
        ),
      ).toBe('absent');

      await deskHost.dispose();
    } finally {
      await proxy.close();
    }
  });

  it('guards against P1-1 codex exec early-exit unhandledRejection, P1-2 invalid cwd spawn error, P1-3 empty expectedHooks fail-open, and P2-8 missing MCP binary', async () => {
    const root = makeTempDir('sd2-host-codex-rt-');
    const sessionsDir = join(root, 'sessions');
    mkdirSync(sessionsDir, { recursive: true });
    const goodHash = 'f'.repeat(64);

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
      // P1-3: Omitting expectedHooks MUST fail-closed with `hook_untrusted` on ALL Codex modes!
      for (const cliMode of ['app-server', 'exec'] as const) {
        const noHooksCli = new CodexCliHost({ codexBinary: '/bin/echo', cliMode, sessionsDir });
        const pRes = await noHooksCli.probe();
        expect(pRes.ok, cliMode).toBe(false);
        expect(pRes.errorCode, cliMode).toBe('hook_untrusted');
      }
      const noHooksExecDispatch = new CodexCliHost({ codexBinary: FAKE_CODEX, cliMode: 'exec', sessionsDir });
      await expect(
        noHooksExecDispatch.dispatch(
          {
            deliveryId: 'del-nohook-exec',
            partyId: 'worker-a',
            prompt: 'blocked',
            marker: '[sd2:delivery=del-nohook-exec]',
            cwd: root,
            mode: 'turn',
            managedEnv: {},
          },
          new AbortController().signal,
        ),
      ).rejects.toMatchObject({ code: 'hook_untrusted' });

      const noHooksDesk = new CodexDesktopHost({
        sockPath: join(root, 'unused.sock'),
        allowUnverifiedHost: true,
      });
      const deskProbe = await noHooksDesk.probe();
      expect(deskProbe.ok).toBe(false);
      expect(deskProbe.errorCode).toBe('hook_untrusted');

      // P2-8: verifyCodexMcpConfigFile rejects missing binary even if TOML string matches
      const missingBin = join(root, 'missing-sd2-mcp.js');
      const badToml = join(root, 'bad-config.toml');
      writeFileSync(badToml, `[mcp_servers.sheepdog]\ncommand = "${process.execPath}"\nargs = ["${missingBin}"]\n`);
      expect(verifyCodexMcpConfigFile({ configTomlPath: badToml, expectedBinaryPath: missingBin }).ok).toBe(false);

      // P1-1: `codex exec` exiting before thread.started (even after hook trust passes) MUST NOT produce unhandledRejection!
      const earlyExitExec = new CodexCliHost({
        codexBinary: FAKE_CODEX,
        cliMode: 'exec',
        sessionsDir,
        expectedHooks: [{ key: 'pre-tool-use-sd2', expectedHash: goodHash }],
        extraArgs: ['--sessions-dir', sessionsDir, '--hook-hash', goodHash, '--exec-exit-early'],
      });
      const earlyRun = await earlyExitExec.dispatch(
        {
          deliveryId: 'del-false-exec',
          partyId: 'worker-a',
          prompt: 'fail fast',
          marker: '[sd2:delivery=del-false-exec]',
          cwd: root,
          mode: 'turn',
          managedEnv: {},
        },
        new AbortController().signal,
      );
      await expect(earlyRun.accepted).rejects.toBeInstanceOf(HostPluginError);
      await new Promise((r) => setTimeout(r, 80));
      expect(unhandledRejections.length).toBe(0);

      // P1-1 also for `/usr/bin/false` failing right at pre-exec hook probe: rejects cleanly, 0 unhandledRejection
      const falseExec = new CodexCliHost({
        codexBinary: '/usr/bin/false',
        cliMode: 'exec',
        sessionsDir,
        expectedHooks: [{ key: 'pre-tool-use-sd2', expectedHash: goodHash }],
      });
      await expect(
        falseExec.dispatch(
          {
            deliveryId: 'del-false-exec-2',
            partyId: 'worker-a',
            prompt: 'fail fast',
            marker: '[sd2:delivery=del-false-exec-2]',
            cwd: root,
            mode: 'turn',
            managedEnv: {},
          },
          new AbortController().signal,
        ),
      ).rejects.toBeInstanceOf(HostPluginError);
      await new Promise((r) => setTimeout(r, 80));
      expect(unhandledRejections.length).toBe(0);

      // P1-2: Invalid cwd MUST reject with HostPluginError('unavailable') and ZERO uncaughtException!
      const badCwdExec = new CodexCliHost({
        codexBinary: FAKE_CODEX,
        cliMode: 'exec',
        sessionsDir,
        expectedHooks: [{ key: 'pre-tool-use-sd2', expectedHash: goodHash }],
      });
      await expect(
        Promise.resolve().then(() =>
          badCwdExec.dispatch(
            {
              deliveryId: 'del-badcwd-codex',
              partyId: 'worker-a',
              prompt: 'bad cwd',
              marker: '[sd2:delivery=del-badcwd-codex]',
              cwd: '/nonexistent-sd2-codex-dir-99999',
              mode: 'turn',
              managedEnv: {},
            },
            new AbortController().signal,
          ),
        ),
      ).rejects.toMatchObject({ code: 'unavailable' });
      await new Promise((r) => setTimeout(r, 80));
      expect(uncaughtErrors.length).toBe(0);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      process.off('uncaughtException', onUncaught);
    }
  });
});
