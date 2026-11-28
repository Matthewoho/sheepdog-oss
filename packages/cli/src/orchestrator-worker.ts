import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { SheepdogClient } from '@sheepdog/client';
import type { HostKind, HostPlugin } from '@sheepdog/delivery';
import { AntigravityDesktopHost } from '@sheepdog/host-antigravity';
import { SheepdogOrchestrator } from '@sheepdog/orchestrator';
import { loadConfiguredProfile } from './config.js';

interface OrchestratorWorkerBootstrap {
  readonly dataDir: string;
  readonly orchestratorToken: string;
  readonly profilePath?: string;
  readonly loopsDir?: string;
  readonly lambDir?: string;
  readonly ownerBotDmChannelId?: string | null;
  readonly verifiedOwnerOnlyHubIds?: readonly string[];
  readonly alertChannelId?: string | null;
}

function parseBootstrap(raw: string): OrchestratorWorkerBootstrap {
  const parsed: unknown = JSON.parse(raw);
  if (parsed === null || typeof parsed !== 'object') {
    throw new Error('Invalid orchestrator worker bootstrap payload');
  }
  const dataDir: unknown = Reflect.get(parsed, 'dataDir');
  const orchestratorToken: unknown = Reflect.get(parsed, 'orchestratorToken');
  if (
    typeof dataDir !== 'string' ||
    dataDir.trim().length === 0 ||
    typeof orchestratorToken !== 'string' ||
    orchestratorToken.trim().length === 0
  ) {
    throw new Error('dataDir and orchestratorToken are required in orchestrator bootstrap');
  }
  const profilePath: unknown = Reflect.get(parsed, 'profilePath');
  const loopsDir: unknown = Reflect.get(parsed, 'loopsDir');
  const lambDir: unknown = Reflect.get(parsed, 'lambDir');
  const ownerBotDmChannelId: unknown = Reflect.get(parsed, 'ownerBotDmChannelId');
  const verifiedOwnerOnlyHubIds: unknown = Reflect.get(parsed, 'verifiedOwnerOnlyHubIds');
  const alertChannelId: unknown = Reflect.get(parsed, 'alertChannelId');

  return {
    dataDir: dataDir.trim(),
    orchestratorToken: orchestratorToken.trim(),
    ...(typeof profilePath === 'string' && profilePath.trim().length > 0
      ? { profilePath: profilePath.trim() }
      : {}),
    ...(typeof loopsDir === 'string' && loopsDir.trim().length > 0
      ? { loopsDir: loopsDir.trim() }
      : {}),
    ...(typeof lambDir === 'string' && lambDir.trim().length > 0
      ? { lambDir: lambDir.trim() }
      : {}),
    ...(typeof ownerBotDmChannelId === 'string'
      ? { ownerBotDmChannelId }
      : ownerBotDmChannelId === null
        ? { ownerBotDmChannelId: null }
        : {}),
    ...(Array.isArray(verifiedOwnerOnlyHubIds)
      ? {
          verifiedOwnerOnlyHubIds: verifiedOwnerOnlyHubIds.filter(
            (s): s is string => typeof s === 'string' && s.length > 0,
          ),
        }
      : {}),
    ...(typeof alertChannelId === 'string'
      ? { alertChannelId }
      : alertChannelId === null
        ? { alertChannelId: null }
        : {}),
  };
}

/**
 * Isolated `sd2-orchestrator` worker child process (Process #3 in 3-process supervision, I-007-6).
 * - Holds ONLY the per-boot rotated `system:orchestrator` token received via stdin (ZERO disk persistence).
 * - Runs with scrubbed env (ZERO Slack, Lark, or Telegram platform credentials).
 * - Shuts down FIRST in strict 3-stage shutdown (`orchestrator -> channels -> sd2d`).
 */
async function main(): Promise<void> {
  const rootAc = new AbortController();
  let orchestrator: SheepdogOrchestrator | null = null;
  let stopping = false;

  const shutdown = async (exitCode: number): Promise<void> => {
    if (stopping) return;
    stopping = true;
    rootAc.abort();
    try {
      if (orchestrator !== null) {
        await orchestrator.stop();
        orchestrator = null;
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
        const client = new SheepdogClient({
          dataDir: cfg.dataDir,
          token: cfg.orchestratorToken,
        });

        const hosts = new Map<HostKind, HostPlugin>();
        hosts.set(
          'antigravity-desktop',
          new AntigravityDesktopHost({
            envCachePath: join(cfg.dataDir, 'agentapi-env.json'),
          }),
        );

        orchestrator = new SheepdogOrchestrator({
          dataDir: cfg.dataDir,
          client,
          profile,
          hosts,
          defaultHostKind: 'antigravity-desktop',
          ...(cfg.loopsDir !== undefined ? { loopsDir: cfg.loopsDir } : {}),
          ...(cfg.lambDir !== undefined ? { lambDir: cfg.lambDir } : {}),
          ...(cfg.ownerBotDmChannelId !== undefined
            ? { ownerBotDmChannelId: cfg.ownerBotDmChannelId }
            : {}),
          ...(cfg.verifiedOwnerOnlyHubIds !== undefined
            ? { verifiedOwnerOnlyHubIds: cfg.verifiedOwnerOnlyHubIds }
            : {}),
          ...(cfg.alertChannelId !== undefined ? { alertChannelId: cfg.alertChannelId } : {}),
        });

        await orchestrator.start(rootAc.signal);
        process.stdout.write(
          `${JSON.stringify({ ready: true, pid: process.pid, loopsEnabled: orchestrator.loopEngine !== null })}\n`,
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
