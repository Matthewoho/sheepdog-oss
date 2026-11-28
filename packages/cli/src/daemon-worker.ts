import { createInterface } from 'node:readline';
import type { DaemonHandle, EphemeralTokenRegistration } from '@sheepdog/daemon';
import { startGatedDaemon } from '@sheepdog/gate';
import { loadConfiguredProfile } from './config.js';

interface DaemonWorkerBootstrap {
  readonly dataDir: string;
  readonly profilePath?: string;
  readonly approvalChannelIds?: readonly string[];
  readonly alertChannelIds?: readonly string[];
  readonly loopsDir?: string;
  readonly protectedLoopbackPorts?: readonly number[];
  readonly ephemeralTokens?: readonly EphemeralTokenRegistration[];
}

function parseEphemeralTokens(raw: unknown): readonly EphemeralTokenRegistration[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: EphemeralTokenRegistration[] = [];
  for (const item of raw) {
    if (item === null || typeof item !== 'object') continue;
    const token: unknown = Reflect.get(item, 'token');
    const principal: unknown = Reflect.get(item, 'principal');
    if (typeof token === 'string' && token.length > 0 && typeof principal === 'string' && principal.length > 0) {
      out.push({ token, principal });
    }
  }
  return out;
}

function parseBootstrap(raw: string): DaemonWorkerBootstrap {
  const parsed: unknown = JSON.parse(raw);
  if (parsed === null || typeof parsed !== 'object') {
    throw new Error('Invalid daemon worker bootstrap payload');
  }
  const dataDir: unknown = Reflect.get(parsed, 'dataDir');
  if (typeof dataDir !== 'string' || dataDir.trim().length === 0) {
    throw new Error('dataDir is required in daemon worker bootstrap');
  }
  const profilePath: unknown = Reflect.get(parsed, 'profilePath');
  const approvalChannelIds: unknown = Reflect.get(parsed, 'approvalChannelIds');
  const alertChannelIds: unknown = Reflect.get(parsed, 'alertChannelIds');
  const loopsDir: unknown = Reflect.get(parsed, 'loopsDir');
  const protectedLoopbackPorts: unknown = Reflect.get(parsed, 'protectedLoopbackPorts');
  const ephemeralTokens = parseEphemeralTokens(Reflect.get(parsed, 'ephemeralTokens'));
  return {
    dataDir,
    ...(typeof profilePath === 'string' && profilePath.trim().length > 0
      ? { profilePath: profilePath.trim() }
      : {}),
    ...(Array.isArray(approvalChannelIds)
      ? { approvalChannelIds: approvalChannelIds.filter((s): s is string => typeof s === 'string') }
      : {}),
    ...(Array.isArray(alertChannelIds)
      ? { alertChannelIds: alertChannelIds.filter((s): s is string => typeof s === 'string') }
      : {}),
    ...(typeof loopsDir === 'string' && loopsDir.trim().length > 0
      ? { loopsDir: loopsDir.trim() }
      : {}),
    ...(Array.isArray(protectedLoopbackPorts)
      ? {
          protectedLoopbackPorts: protectedLoopbackPorts.filter(
            (n): n is number => typeof n === 'number' && Number.isSafeInteger(n),
          ),
        }
      : {}),
    ...(ephemeralTokens !== undefined ? { ephemeralTokens } : {}),
  };
}

/**
 * Isolated `sd2d` daemon child process entry (Process #1 in two-process supervision).
 * Runs with scrubbed env (ZERO Slack/Lark/Telegram credentials), receives bootstrap JSON on stdin,
 * and self-terminates cleanly if parent dies (stdin EOF) or sends `{"cmd":"stop"}`.
 */
async function main(): Promise<void> {
  let daemon: DaemonHandle | null = null;
  let stopping = false;

  const shutdown = async (exitCode: number): Promise<void> => {
    if (stopping) return;
    stopping = true;
    try {
      if (daemon !== null) {
        await daemon.stop();
        daemon = null;
      }
    } catch {
      exitCode = 1;
    }
    process.exit(exitCode);
  };

  process.on('SIGTERM', () => {
    void shutdown(0);
  });
  process.on('SIGINT', () => {
    void shutdown(0);
  });

  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  let booted = false;

  rl.on('close', () => {
    // Parent supervisor died (including kill -9) -> clean orphan self-termination!
    void shutdown(0);
  });

  for await (const line of rl) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    if (!booted) {
      booted = true;
      try {
        const cfg = parseBootstrap(trimmed);
        const profile = loadConfiguredProfile({
          ...(cfg.profilePath !== undefined ? { profilePath: cfg.profilePath } : {}),
          stateDir: cfg.dataDir,
        });
        daemon = await startGatedDaemon({
          dataDir: cfg.dataDir,
          tickIntervalMs: 1000,
          queuePollIntervalMs: 250,
          ...(cfg.ephemeralTokens !== undefined ? { ephemeralTokens: cfg.ephemeralTokens } : {}),
          gate: {
            profile,
            profileStateDir: cfg.dataDir,
            ...(cfg.approvalChannelIds !== undefined
              ? { approvalChannelIds: cfg.approvalChannelIds }
              : {}),
            ...(cfg.alertChannelIds !== undefined
              ? { alertChannelIds: cfg.alertChannelIds }
              : {}),
            ...(cfg.loopsDir !== undefined ? { loopsDir: cfg.loopsDir } : {}),
            ...(cfg.protectedLoopbackPorts !== undefined
              ? { protectedLoopbackPorts: cfg.protectedLoopbackPorts }
              : {}),
          },
        });
        process.stdout.write(
          `${JSON.stringify({ ready: true, pid: process.pid, sockPath: daemon.sockPath })}\n`,
        );
      } catch (err) {
        process.stdout.write(
          `${JSON.stringify({ ready: false, error: err instanceof Error ? err.message : String(err) })}\n`,
        );
        await shutdown(1);
        return;
      }
      continue;
    }

    try {
      const msg: unknown = JSON.parse(trimmed);
      if (msg !== null && typeof msg === 'object' && Reflect.get(msg, 'cmd') === 'stop') {
        await shutdown(0);
        return;
      }
    } catch {
      // ignore malformed control line
    }
  }
}

void main();
