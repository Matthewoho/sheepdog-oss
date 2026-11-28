import { randomBytes } from 'node:crypto';
import { spawn, type ChildProcessByStdio } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import {
  buildScrubbedDaemonEnv,
  extractInternalSlackUserIds,
  loadConfiguredProfile,
  type CliConfig,
} from './config.js';

const THIS_DIR = dirname(fileURLToPath(import.meta.url));

function resolveWorkerScript(filename: string): string {
  const direct = join(THIS_DIR, filename);
  if (existsSync(direct)) {
    return direct;
  }
  const built = join(THIS_DIR, '..', 'dist', filename);
  if (existsSync(built)) {
    return built;
  }
  throw new Error(`Missing compiled worker script '${filename}'; run build first`);
}

export interface SupervisorOptions {
  readonly dataDir: string;
  /** Optional override for tests; by default rotated fresh per `sd2 up` boot in memory only (Spec 007 P0-A). */
  readonly channelToken?: string;
  readonly ownerPartyId: string;
  readonly shadowMode: boolean;
  readonly webEnabled: boolean;
  readonly webPort: number;
  readonly approvalChannelIds: readonly string[];
  readonly alertChannelIds?: readonly string[];
  readonly loopsDir?: string;
  readonly enableExternalInbound: boolean;
  readonly channelsConfig?: CliConfig['channels'];
  readonly profilePath?: string;
  readonly slackInternalUserIds?: readonly string[];
}

export interface SupervisedRuntimeHandle {
  readonly daemonPid: number;
  readonly channelsPid: number;
  readonly sockPath: string;
  readonly epoch: number;
  readonly webUrl: string | null;
  readonly bootstrapUrl: string | null;
  readonly webPort: number | null;
  /** Resolves with non-zero exit code if either supervised child crashes unexpectedly. */
  readonly unexpectedExit: Promise<number>;
  stop(): Promise<void>;
}

type ManagedChild = ChildProcessByStdio<Writable, Readable, Readable>;

function waitForReadyLine(child: ManagedChild, label: string, timeoutMs = 15_000): Promise<Record<string, unknown>> {
  return new Promise((resolveReady, rejectReady) => {
    let settled = false;
    const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
    const stderrChunks: string[] = [];

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        rl.close();
        rejectReady(new Error(`${label} timed out after ${String(timeoutMs)}ms: ${stderrChunks.join('')}`));
      }
    }, timeoutMs);

    child.stderr.on('data', (chunk: Buffer) => {
      if (stderrChunks.length < 32) {
        stderrChunks.push(chunk.toString('utf8'));
      }
    });

    child.once('exit', (code, sig) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        rl.close();
        rejectReady(
          new Error(
            `${label} exited early (code=${String(code)}, signal=${String(sig)}): ${stderrChunks.join('')}`,
          ),
        );
      }
    });

    rl.on('line', (line) => {
      if (settled) return;
      const trimmed = line.trim();
      if (trimmed.length === 0) return;
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (parsed !== null && typeof parsed === 'object' && Object.hasOwn(parsed, 'ready')) {
          settled = true;
          clearTimeout(timer);
          rl.close();
          const readyVal: unknown = Reflect.get(parsed, 'ready');
          if (readyVal !== true) {
            const errMsg: unknown = Reflect.get(parsed, 'error');
            rejectReady(
              new Error(`${label} startup failed: ${typeof errMsg === 'string' ? errMsg : trimmed}`),
            );
            return;
          }
          const out: Record<string, unknown> = {};
          for (const key of Object.keys(parsed)) {
            out[key] = Reflect.get(parsed, key);
          }
          resolveReady(out);
        }
      } catch {
        // ignore non-json stdout noise
      }
    });
  });
}

function stopChildOrderly(child: ManagedChild, timeoutMs = 8_000): Promise<void> {
  if (child.exitCode !== null || child.killed) {
    return Promise.resolve();
  }
  return new Promise((resolveStop) => {
    let done = false;
    const finish = (): void => {
      if (!done) {
        done = true;
        clearTimeout(timer);
        resolveStop();
      }
    };
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
      finish();
    }, timeoutMs);

    child.once('exit', finish);
    try {
      child.stdin.write(`${JSON.stringify({ cmd: 'stop' })}\n`);
      child.stdin.end();
    } catch {
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
    }
  });
}

/**
 * Two-process supervisor (Spec 006 §3.8):
 * 1. Spawns isolated `daemon-worker` (`sd2d`) in its own process group with scrubbed env (ZERO platform secrets).
 * 2. Spawns isolated `channels-worker` (`sd2-channels`) in its own process group, passing `system:channel` token via stdin.
 * 3. On `stop()`, shuts down in strict order: channels-worker (stop inbound -> drain/ack outbox -> stop Web) BEFORE `sd2d`.
 */
export async function startSupervisedRuntime(
  options: SupervisorOptions,
): Promise<SupervisedRuntimeHandle> {
  const daemonScript = resolveWorkerScript('daemon-worker.js');
  const channelsScript = resolveWorkerScript('channels-worker.js');

  const resolvedProfile =
    options.profilePath !== undefined
      ? loadConfiguredProfile({
          profilePath: options.profilePath,
          stateDir: options.dataDir,
        })
      : undefined;
  const slackInternalUserIds =
    options.slackInternalUserIds ??
    (resolvedProfile !== undefined ? extractInternalSlackUserIds(resolvedProfile) : []);

  // Spec 007 P0-A: Rotate fresh 256-bit per-boot ephemeral tokens in memory (NEVER written to tokens.json!)
  const channelToken = options.channelToken ?? randomBytes(32).toString('hex');

  // Process #1: sd2d (scrubbed env — ZERO SLACK_*/LARK_*/TELEGRAM_* secrets!)
  const daemonChild = spawn(process.execPath, [daemonScript], {
    detached: true,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: buildScrubbedDaemonEnv(process.env),
  });

  let channelsChild: ManagedChild | null = null;
  try {
    const daemonBootstrap = {
      dataDir: options.dataDir,
      ...(options.profilePath !== undefined ? { profilePath: options.profilePath } : {}),
      approvalChannelIds: options.approvalChannelIds,
      ...(options.alertChannelIds !== undefined ? { alertChannelIds: options.alertChannelIds } : {}),
      ...(options.loopsDir !== undefined ? { loopsDir: options.loopsDir } : {}),
      ...(options.webEnabled && options.webPort > 0
        ? { protectedLoopbackPorts: [options.webPort] }
        : {}),
      ephemeralTokens: [{ token: channelToken, principal: 'system:channel' }],
    };
    daemonChild.stdin.write(`${JSON.stringify(daemonBootstrap)}\n`);
    const daemonReady = await waitForReadyLine(daemonChild, 'sd2d');
    const sockPath = typeof daemonReady.sockPath === 'string' ? daemonReady.sockPath : '';

    // Process #2: sd2-channels (receives ONLY least-privilege system:channel token via stdin!)
    channelsChild = spawn(process.execPath, [channelsScript], {
      detached: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env },
    });
    channelsChild.stdin.write(
      `${JSON.stringify({
        dataDir: options.dataDir,
        channelToken,
        ownerPartyId: options.ownerPartyId,
        shadowMode: options.shadowMode,
        webEnabled: options.webEnabled,
        webPort: options.webPort,
        enableExternalInbound: options.enableExternalInbound,
        channelsConfig: options.channelsConfig ?? {},
        slackInternalUserIds,
      })}\n`,
    );
    const chReady = await waitForReadyLine(channelsChild, 'sd2-channels');

    const epoch = typeof chReady.epoch === 'number' ? chReady.epoch : 0;
    const webUrl = typeof chReady.webUrl === 'string' ? chReady.webUrl : null;
    const bootstrapUrl = typeof chReady.bootstrapUrl === 'string' ? chReady.bootstrapUrl : null;
    const webPort = typeof chReady.webPort === 'number' ? chReady.webPort : null;

    let stopped = false;
    let resolveUnexpected: ((code: number) => void) | null = null;
    const unexpectedExit = new Promise<number>((res) => {
      resolveUnexpected = res;
    });

    const stopAll = async (): Promise<void> => {
      if (stopped) return;
      stopped = true;
      // Strict 3-stage orderly shutdown: channels worker drains & acks BEFORE daemon stops!
      if (channelsChild !== null) {
        await stopChildOrderly(channelsChild);
      }
      await stopChildOrderly(daemonChild);
    };

    // Crash supervision: if either child exits unexpectedly, cleanly stop sibling & resolve unexpectedExit!
    const handleChildCrash = (): void => {
      if (!stopped) {
        void stopAll().finally(() => {
          resolveUnexpected?.(1);
        });
      }
    };
    daemonChild.once('exit', handleChildCrash);
    channelsChild.once('exit', handleChildCrash);

    return {
      daemonPid: daemonChild.pid ?? -1,
      channelsPid: channelsChild.pid ?? -1,
      sockPath,
      epoch,
      webUrl,
      bootstrapUrl,
      webPort,
      unexpectedExit,
      stop: stopAll,
    };
  } catch (err) {
    if (channelsChild !== null) {
      await stopChildOrderly(channelsChild).catch(() => undefined);
    }
    await stopChildOrderly(daemonChild).catch(() => undefined);
    throw err;
  }
}
