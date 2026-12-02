import { randomBytes } from 'node:crypto';
import { spawn, type ChildProcessByStdio } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import type { SheepdogLocale } from '@sheepdog/channel';
import {
  buildChannelsWorkerEnv,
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
  readonly configDir?: string;
  /** Optional override for tests; by default rotated fresh per `sd2 up` boot in memory only (Spec 007 P0-A). */
  readonly channelToken?: string;
  /** Optional override for tests; by default rotated fresh per `sd2 up` boot in memory only (Spec 007 P0-A). */
  readonly orchestratorToken?: string;
  readonly ownerPartyId: string;
  readonly locale?: SheepdogLocale;
  readonly shadowMode: boolean;
  readonly webEnabled: boolean;
  readonly webPort: number;
  readonly approvalChannelIds: readonly string[];
  readonly alertChannelIds?: readonly string[];
  readonly loopsDir?: string;
  readonly lambDir?: string;
  readonly extraOutboundGatesModule?: string;
  readonly extraOutboundGatesSha256?: string;
  readonly ownerBotDmChannelId?: string | null;
  readonly ownerBotDmChannelIds?: readonly string[];
  readonly defaultOwnerNoticeChannelId?: string | null;
  readonly ownerRoutingMode?: 'source_follows' | 'default_only';
  readonly verifiedOwnerOnlyHubIds?: readonly string[];
  readonly alertChannelId?: string | null;
  readonly enableExternalInbound: boolean;
  readonly enableOrchestrator?: boolean;
  readonly channelsConfig?: CliConfig['channels'];
  readonly profilePath?: string;
  readonly slackInternalUserIds?: readonly string[];
}

export interface SupervisedRuntimeHandle {
  readonly daemonPid: number;
  readonly channelsPid: number;
  readonly orchestratorPid: number | null;
  readonly sockPath: string;
  readonly epoch: number;
  readonly webUrl: string | null;
  /** Retained internally for tests only; NEVER printed by `sd2 up` stdout (use `sd2 web-link`). */
  readonly bootstrapUrl: string | null;
  readonly webPort: number | null;
  /** Resolves with non-zero exit code if any supervised child crashes unexpectedly. */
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
      if (!child.stdin.destroyed && child.stdin.writable) {
        child.stdin.write(`${JSON.stringify({ cmd: 'stop' })}\n`, (err) => {
          if (err) {
            try {
              child.kill('SIGTERM');
            } catch {
              // ignore
            }
          }
        });
        child.stdin.end();
      } else {
        child.kill('SIGTERM');
      }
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
 * Three-process supervisor (Spec 007 I-007-6):
 * 1. Spawns isolated `daemon-worker` (`sd2d`) with scrubbed env (ZERO platform secrets).
 * 2. Spawns isolated `channels-worker` (`sd2-channels`) with per-boot rotated `system:channel` token via stdin.
 * 3. Spawns isolated `orchestrator-worker` (`sd2-orchestrator`) with scrubbed env + per-boot rotated `system:orchestrator` token via stdin.
 * 4. On `stop()`, shuts down in strict 3-stage order: `orchestrator -> channels -> sd2d`.
 */
export async function startSupervisedRuntime(
  options: SupervisorOptions,
): Promise<SupervisedRuntimeHandle> {
  const daemonScript = resolveWorkerScript('daemon-worker.js');
  const channelsScript = resolveWorkerScript('channels-worker.js');
  const orchestratorScript = resolveWorkerScript('orchestrator-worker.js');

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
  const orchestratorToken = options.orchestratorToken ?? randomBytes(32).toString('hex');
  const enableOrchestrator = options.enableOrchestrator ?? true;

  // Process #1: sd2d (scrubbed env — ZERO SLACK_*/LARK_*/TELEGRAM_* secrets!)
  const daemonChild = spawn(process.execPath, [daemonScript], {
    detached: true,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: buildScrubbedDaemonEnv(process.env),
  });
  daemonChild.stdin.on('error', () => undefined);

  let channelsChild: ManagedChild | null = null;
  let orchestratorChild: ManagedChild | null = null;

  try {
    const daemonBootstrap = {
      dataDir: options.dataDir,
      ...(options.configDir !== undefined ? { configDir: options.configDir } : {}),
      ...(options.profilePath !== undefined ? { profilePath: options.profilePath } : {}),
      ...(options.locale !== undefined ? { locale: options.locale } : {}),
      approvalChannelIds: options.approvalChannelIds,
      ...(options.alertChannelIds !== undefined ? { alertChannelIds: options.alertChannelIds } : {}),
      ...(options.loopsDir !== undefined ? { loopsDir: options.loopsDir } : {}),
      ...(options.extraOutboundGatesModule !== undefined
        ? { extraOutboundGatesModule: options.extraOutboundGatesModule }
        : {}),
      ...(options.extraOutboundGatesSha256 !== undefined
        ? { extraOutboundGatesSha256: options.extraOutboundGatesSha256 }
        : {}),
      ...(options.webEnabled && options.webPort > 0
        ? { protectedLoopbackPorts: [options.webPort] }
        : {}),
      ephemeralTokens: [
        { token: channelToken, principal: 'system:channel' },
        { token: orchestratorToken, principal: 'system:orchestrator' },
      ],
    };
    daemonChild.stdin.write(`${JSON.stringify(daemonBootstrap)}\n`);
    const daemonReady = await waitForReadyLine(daemonChild, 'sd2d');
    const sockPath = typeof daemonReady.sockPath === 'string' ? daemonReady.sockPath : '';

    // Process #2: sd2-channels (receives ONLY least-privilege system:channel token via stdin +
    // optional 0600 <configDir>/slack.env credentials, strictly isolated from sd2d & orchestrator!)
    channelsChild = spawn(process.execPath, [channelsScript], {
      detached: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: buildChannelsWorkerEnv(options.configDir, process.env),
    });
    channelsChild.stdin.on('error', () => undefined);
    channelsChild.stdin.write(
      `${JSON.stringify({
        dataDir: options.dataDir,
        channelToken,
        ownerPartyId: options.ownerPartyId,
        ...(options.locale !== undefined ? { locale: options.locale } : {}),
        shadowMode: options.shadowMode,
        webEnabled: options.webEnabled,
        webPort: options.webPort,
        enableExternalInbound: options.enableExternalInbound,
        channelsConfig: options.channelsConfig ?? {},
        slackInternalUserIds,
      })}\n`,
    );
    const chReady = await waitForReadyLine(channelsChild, 'sd2-channels', 30_000);

    const epoch = typeof chReady.epoch === 'number' ? chReady.epoch : 0;
    const webUrl = typeof chReady.webUrl === 'string' ? chReady.webUrl : null;
    const bootstrapUrl = typeof chReady.bootstrapUrl === 'string' ? chReady.bootstrapUrl : null;
    const webPort = typeof chReady.webPort === 'number' ? chReady.webPort : null;
    const resolvedOwnerDmSet = new Set<string>();
    if (Array.isArray(chReady.ownerBotDmChannelIds)) {
      for (const id of chReady.ownerBotDmChannelIds) {
        if (typeof id === 'string' && id.trim().length > 0) {
          resolvedOwnerDmSet.add(id.trim());
        }
      }
    }
    if (typeof chReady.ownerBotDmChannelId === 'string' && chReady.ownerBotDmChannelId.trim().length > 0) {
      resolvedOwnerDmSet.add(chReady.ownerBotDmChannelId.trim());
    }
    for (const id of options.ownerBotDmChannelIds ?? []) {
      if (id.trim().length > 0) resolvedOwnerDmSet.add(id.trim());
    }
    if (
      options.ownerBotDmChannelId !== undefined &&
      options.ownerBotDmChannelId !== null &&
      options.ownerBotDmChannelId.trim().length > 0
    ) {
      resolvedOwnerDmSet.add(options.ownerBotDmChannelId.trim());
    }
    const resolvedOwnerDms = Array.from(resolvedOwnerDmSet);
    const resolvedOwnerDm = resolvedOwnerDms[0] ?? null;

    // Process #3: sd2-orchestrator (scrubbed env + per-boot rotated system:orchestrator token via stdin!)
    if (enableOrchestrator) {
      orchestratorChild = spawn(process.execPath, [orchestratorScript], {
        detached: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: buildScrubbedDaemonEnv(process.env),
      });
      orchestratorChild.stdin.on('error', () => undefined);
      orchestratorChild.stdin.write(
        `${JSON.stringify({
          dataDir: options.dataDir,
          orchestratorToken,
          ...(options.locale !== undefined ? { locale: options.locale } : {}),
          ...(options.profilePath !== undefined ? { profilePath: options.profilePath } : {}),
          ...(options.loopsDir !== undefined ? { loopsDir: options.loopsDir } : {}),
          ...(options.lambDir !== undefined ? { lambDir: options.lambDir } : {}),
          ownerBotDmChannelId: resolvedOwnerDm,
          ...(resolvedOwnerDms.length > 0 ? { ownerBotDmChannelIds: resolvedOwnerDms } : {}),
          ...(options.defaultOwnerNoticeChannelId !== undefined
            ? { defaultOwnerNoticeChannelId: options.defaultOwnerNoticeChannelId }
            : {}),
          ...(options.ownerRoutingMode !== undefined
            ? { ownerRoutingMode: options.ownerRoutingMode }
            : {}),
          ...(options.verifiedOwnerOnlyHubIds !== undefined
            ? { verifiedOwnerOnlyHubIds: options.verifiedOwnerOnlyHubIds }
            : {}),
          ...(options.alertChannelId !== undefined ? { alertChannelId: options.alertChannelId } : {}),
        })}\n`,
      );
      await waitForReadyLine(orchestratorChild, 'sd2-orchestrator');
    }

    let stopped = false;
    let resolveUnexpected: ((code: number) => void) | null = null;
    const unexpectedExit = new Promise<number>((res) => {
      resolveUnexpected = res;
    });

    const stopAll = async (): Promise<void> => {
      if (stopped) return;
      stopped = true;
      // Strict 3-stage orderly shutdown (I-007-6): orchestrator -> channels -> sd2d!
      if (orchestratorChild !== null) {
        await stopChildOrderly(orchestratorChild);
      }
      if (channelsChild !== null) {
        await stopChildOrderly(channelsChild);
      }
      await stopChildOrderly(daemonChild);
    };

    const handleChildCrash = (): void => {
      if (!stopped) {
        void stopAll().finally(() => {
          resolveUnexpected?.(1);
        });
      }
    };
    daemonChild.once('exit', handleChildCrash);
    channelsChild.once('exit', handleChildCrash);
    orchestratorChild?.once('exit', handleChildCrash);

    return {
      daemonPid: daemonChild.pid ?? -1,
      channelsPid: channelsChild.pid ?? -1,
      orchestratorPid: orchestratorChild?.pid ?? null,
      sockPath,
      epoch,
      webUrl,
      bootstrapUrl,
      webPort,
      unexpectedExit,
      stop: stopAll,
    };
  } catch (err) {
    if (orchestratorChild !== null) {
      await stopChildOrderly(orchestratorChild).catch(() => undefined);
    }
    if (channelsChild !== null) {
      await stopChildOrderly(channelsChild).catch(() => undefined);
    }
    await stopChildOrderly(daemonChild).catch(() => undefined);
    throw err;
  }
}
