import { execFileSync } from 'node:child_process';
import { accessSync, constants, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { SheepdogClient } from '@sheepdog/client';
import type { HostKind, HostPlugin } from '@sheepdog/delivery';
import { AntigravityDesktopHost, type AgentApiEnv } from '@sheepdog/host-antigravity';
import { SheepdogOrchestrator, type OrchestratorLocale } from '@sheepdog/orchestrator';
import { loadConfiguredProfile } from './config.js';

function isExecutable(p: string): boolean {
  try {
    accessSync(p, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function resolveAgentApiBinary(): string | undefined {
  const fromEnv = process.env.ANTIGRAVITY_AGENTAPI_EXE?.trim();
  if (fromEnv !== undefined && fromEnv.length > 0 && isExecutable(fromEnv)) {
    return fromEnv;
  }
  const candidates = [
    '/Applications/Antigravity.app/Contents/Resources/app/bin/agentapi',
    '/Applications/Antigravity.app/Contents/Resources/app/extensions/antigravity/bin/agentapi',
    join(homedir(), '.local', 'bin', 'agentapi'),
  ];
  for (const c of candidates) {
    if (isExecutable(c)) return c;
  }
  try {
    const found = execFileSync('which', ['agentapi'], {
      encoding: 'utf8',
      timeout: 2_000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (found.length > 0 && isExecutable(found)) return found;
  } catch {
    // not in PATH
  }
  return undefined;
}

/**
 * Discovers live Antigravity Desktop Language Server & `agentapi` environment:
 * 1. Prefers live `ANTIGRAVITY_*` env vars injected by Antigravity sidecar runtime.
 * 2. Falls back to read-only local process inspection (`ps` + `lsof`) on macOS.
 */
function discoverAntigravityDesktopEnv(): Promise<AgentApiEnv> {
  const exe = resolveAgentApiBinary();
  const appDataDir =
    process.env.ANTIGRAVITY_APP_DATA_DIR?.trim() || join(homedir(), '.gemini', 'antigravity');
  const envAddr = process.env.ANTIGRAVITY_LS_ADDRESS?.trim();
  const envCsrf = process.env.ANTIGRAVITY_CSRF_TOKEN?.trim();
  const projectId = process.env.ANTIGRAVITY_PROJECT_ID?.trim();
  const sourceMetadata = process.env.ANTIGRAVITY_SOURCE_METADATA?.trim();

  if (exe !== undefined && envAddr !== undefined && envAddr.length > 0 && envCsrf !== undefined && envCsrf.length > 0) {
    return Promise.resolve({
      ANTIGRAVITY_AGENTAPI_EXE: exe,
      ANTIGRAVITY_LS_ADDRESS: envAddr,
      ANTIGRAVITY_CSRF_TOKEN: envCsrf,
      ANTIGRAVITY_APP_DATA_DIR: appDataDir,
      ...(projectId !== undefined && projectId.length > 0 ? { ANTIGRAVITY_PROJECT_ID: projectId } : {}),
      ...(sourceMetadata !== undefined && sourceMetadata.length > 0
        ? { ANTIGRAVITY_SOURCE_METADATA: sourceMetadata }
        : {}),
    });
  }

  // Fallback: discover live language_server process CSRF token & listening loopback port
  if (exe !== undefined) {
    try {
      const psOut = execFileSync('ps', ['-eo', 'pid=,command='], {
        encoding: 'utf8',
        timeout: 3_000,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      for (const line of psOut.split('\n')) {
        if (!line.includes('language_server') || !line.includes('--csrf_token')) continue;
        const mPid = /^\s*(\d+)\s+/.exec(line);
        const mCsrf = /--csrf_token(?:=|\s+)([^\s]+)/.exec(line);
        if (mPid?.[1] === undefined || mCsrf?.[1] === undefined) continue;
        const pid = mPid[1];
        const csrf = mCsrf[1];
        const lsofOut = execFileSync('lsof', ['-a', '-p', pid, '-iTCP', '-sTCP:LISTEN', '-P', '-n'], {
          encoding: 'utf8',
          timeout: 3_000,
          stdio: ['ignore', 'pipe', 'ignore'],
        });
        const mPort = /127\.0\.0\.1:(\d+)\s+\(LISTEN\)/.exec(lsofOut);
        if (mPort?.[1] !== undefined) {
          return Promise.resolve({
            ANTIGRAVITY_AGENTAPI_EXE: exe,
            ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${mPort[1]}`,
            ANTIGRAVITY_CSRF_TOKEN: csrf,
            ANTIGRAVITY_APP_DATA_DIR: appDataDir,
          });
        }
      }
    } catch {
      // fall through to explicit error
    }
  }

  return Promise.reject(
    new Error(
      'Unable to discover live Antigravity Desktop environment (ANTIGRAVITY_AGENTAPI_EXE / ANTIGRAVITY_LS_ADDRESS / ANTIGRAVITY_CSRF_TOKEN)',
    ),
  );
}

interface OrchestratorWorkerBootstrap {
  readonly dataDir: string;
  readonly orchestratorToken: string;
  readonly locale?: OrchestratorLocale;
  readonly profilePath?: string;
  readonly loopsDir?: string;
  readonly lambDir?: string;
  readonly ownerBotDmChannelId?: string | null;
  readonly ownerBotDmChannelIds?: readonly string[];
  readonly defaultOwnerNoticeChannelId?: string | null;
  readonly ownerRoutingMode?: 'source_follows' | 'default_only';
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
  const localeVal: unknown = Reflect.get(parsed, 'locale');
  const loopsDir: unknown = Reflect.get(parsed, 'loopsDir');
  const lambDir: unknown = Reflect.get(parsed, 'lambDir');
  const ownerBotDmChannelId: unknown = Reflect.get(parsed, 'ownerBotDmChannelId');
  const ownerBotDmChannelIds: unknown = Reflect.get(parsed, 'ownerBotDmChannelIds');
  const defaultOwnerNoticeChannelId: unknown = Reflect.get(parsed, 'defaultOwnerNoticeChannelId');
  const ownerRoutingMode: unknown = Reflect.get(parsed, 'ownerRoutingMode');
  const verifiedOwnerOnlyHubIds: unknown = Reflect.get(parsed, 'verifiedOwnerOnlyHubIds');
  const alertChannelId: unknown = Reflect.get(parsed, 'alertChannelId');

  return {
    dataDir: dataDir.trim(),
    orchestratorToken: orchestratorToken.trim(),
    ...(localeVal === 'en' || localeVal === 'zh-CN' ? { locale: localeVal } : {}),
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
    ...(Array.isArray(ownerBotDmChannelIds)
      ? {
          ownerBotDmChannelIds: ownerBotDmChannelIds.filter(
            (s): s is string => typeof s === 'string' && s.trim().length > 0,
          ),
        }
      : {}),
    ...(typeof defaultOwnerNoticeChannelId === 'string'
      ? { defaultOwnerNoticeChannelId }
      : defaultOwnerNoticeChannelId === null
        ? { defaultOwnerNoticeChannelId: null }
        : {}),
    ...(ownerRoutingMode === 'source_follows' || ownerRoutingMode === 'default_only'
      ? { ownerRoutingMode }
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

        const mcpConfigPath = join(homedir(), '.gemini', 'antigravity', 'mcp_config.json');
        const expectedMcpBin = resolve(
          dirname(fileURLToPath(import.meta.url)),
          '..',
          '..',
          'mcp',
          'dist',
          'bin',
          'sd2-mcp.js',
        );
        const hosts = new Map<HostKind, HostPlugin>();
        hosts.set(
          'antigravity-desktop',
          new AntigravityDesktopHost({
            envCachePath: join(cfg.dataDir, 'agentapi-env.json'),
            discoverEnv: discoverAntigravityDesktopEnv,
            ...(existsSync(mcpConfigPath) && existsSync(expectedMcpBin)
              ? {
                  mcpProbe: {
                    mcpConfigPath,
                    serverName: 'sheepdog',
                    expectedBinaryPath: expectedMcpBin,
                  },
                }
              : {}),
          }),
        );

        orchestrator = new SheepdogOrchestrator({
          dataDir: cfg.dataDir,
          client,
          profile,
          hosts,
          defaultHostKind: 'antigravity-desktop',
          ...(cfg.locale !== undefined ? { locale: cfg.locale } : {}),
          ...(cfg.loopsDir !== undefined ? { loopsDir: cfg.loopsDir } : {}),
          ...(cfg.lambDir !== undefined ? { lambDir: cfg.lambDir } : {}),
          ...(cfg.ownerBotDmChannelId !== undefined
            ? { ownerBotDmChannelId: cfg.ownerBotDmChannelId }
            : {}),
          ...(cfg.ownerBotDmChannelIds !== undefined
            ? { ownerBotDmChannelIds: cfg.ownerBotDmChannelIds }
            : {}),
          ...(cfg.defaultOwnerNoticeChannelId !== undefined
            ? { defaultOwnerNoticeChannelId: cfg.defaultOwnerNoticeChannelId }
            : {}),
          ...(cfg.ownerRoutingMode !== undefined
            ? { ownerRoutingMode: cfg.ownerRoutingMode }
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
