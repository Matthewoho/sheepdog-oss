import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import type { DaemonHandle, EphemeralTokenRegistration } from '@sheepdog/daemon';
import { startGatedDaemon, type GateLocale } from '@sheepdog/gate';
import type { OutboundGate, OutboundGateFinding } from '@sheepdog/policy';
import { loadConfiguredProfile } from './config.js';

interface DaemonWorkerBootstrap {
  readonly dataDir: string;
  readonly configDir?: string;
  readonly profilePath?: string;
  readonly locale?: GateLocale;
  readonly approvalChannelIds?: readonly string[];
  readonly alertChannelIds?: readonly string[];
  readonly loopsDir?: string;
  readonly extraOutboundGatesModule?: string;
  readonly extraOutboundGatesSha256?: string;
  readonly protectedLoopbackPorts?: readonly number[];
  readonly ephemeralTokens?: readonly EphemeralTokenRegistration[];
}

function parseGateFinding(raw: unknown): OutboundGateFinding | null {
  if (raw === null || typeof raw !== 'object') return null;
  const gateId: unknown = Reflect.get(raw, 'gateId');
  const severity: unknown = Reflect.get(raw, 'severity');
  const code: unknown = Reflect.get(raw, 'code');
  const message: unknown = Reflect.get(raw, 'message');
  const fixHint: unknown = Reflect.get(raw, 'fixHint');
  if (
    typeof gateId === 'string' &&
    (severity === 'reject' || severity === 'warn') &&
    typeof code === 'string' &&
    typeof message === 'string' &&
    typeof fixHint === 'string'
  ) {
    return { gateId, severity, code, message, fixHint };
  }
  return null;
}

async function loadExtraOutboundGates(
  modulePath: string,
  expectedSha256?: string,
): Promise<readonly OutboundGate[]> {
  const absPath = resolve(modulePath);
  if (expectedSha256 !== undefined && expectedSha256.trim().length > 0) {
    const actualSha256 = createHash('sha256').update(readFileSync(absPath)).digest('hex');
    if (actualSha256.toLowerCase() !== expectedSha256.trim().toLowerCase()) {
      throw new Error(
        `extraOutboundGatesModule SHA-256 mismatch for '${absPath}': expected ${expectedSha256}, got ${actualSha256}`,
      );
    }
  }
  const url = pathToFileURL(absPath).href;
  const mod: unknown = await import(url);
  if (mod === null || typeof mod !== 'object') {
    throw new Error(`extraOutboundGatesModule '${modulePath}' did not export an object`);
  }
  const candidate: unknown = Object.hasOwn(mod, 'extraOutboundGates')
    ? Reflect.get(mod, 'extraOutboundGates')
    : Reflect.get(mod, 'default');
  if (!Array.isArray(candidate)) {
    throw new Error(`extraOutboundGatesModule '${modulePath}' must export an array of OutboundGate`);
  }
  const plugins: OutboundGate[] = [];
  for (const item of candidate) {
    if (item === null || typeof item !== 'object') continue;
    const idVal: unknown = Reflect.get(item, 'id');
    const checkFn: unknown = Reflect.get(item, 'check');
    if (typeof idVal === 'string' && typeof checkFn === 'function') {
      plugins.push({
        id: idVal,
        check(req, profile): readonly OutboundGateFinding[] {
          const rawRes: unknown = Reflect.apply(checkFn, item, [req, profile]);
          if (!Array.isArray(rawRes)) return [];
          const findings: OutboundGateFinding[] = [];
          for (const f of rawRes) {
            const parsed = parseGateFinding(f);
            if (parsed !== null) findings.push(parsed);
          }
          return findings;
        },
      });
    }
  }
  return plugins;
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
  const configDir: unknown = Reflect.get(parsed, 'configDir');
  const profilePath: unknown = Reflect.get(parsed, 'profilePath');
  const localeVal: unknown = Reflect.get(parsed, 'locale');
  const approvalChannelIds: unknown = Reflect.get(parsed, 'approvalChannelIds');
  const alertChannelIds: unknown = Reflect.get(parsed, 'alertChannelIds');
  const loopsDir: unknown = Reflect.get(parsed, 'loopsDir');
  const extraOutboundGatesModule: unknown = Reflect.get(parsed, 'extraOutboundGatesModule');
  const extraOutboundGatesSha256: unknown = Reflect.get(parsed, 'extraOutboundGatesSha256');
  const protectedLoopbackPorts: unknown = Reflect.get(parsed, 'protectedLoopbackPorts');
  const ephemeralTokens = parseEphemeralTokens(Reflect.get(parsed, 'ephemeralTokens'));
  return {
    dataDir,
    ...(typeof configDir === 'string' && configDir.trim().length > 0
      ? { configDir: configDir.trim() }
      : {}),
    ...(typeof profilePath === 'string' && profilePath.trim().length > 0
      ? { profilePath: profilePath.trim() }
      : {}),
    ...(localeVal === 'en' || localeVal === 'zh-CN' ? { locale: localeVal } : {}),
    ...(Array.isArray(approvalChannelIds)
      ? { approvalChannelIds: approvalChannelIds.filter((s): s is string => typeof s === 'string') }
      : {}),
    ...(Array.isArray(alertChannelIds)
      ? { alertChannelIds: alertChannelIds.filter((s): s is string => typeof s === 'string') }
      : {}),
    ...(typeof loopsDir === 'string' && loopsDir.trim().length > 0
      ? { loopsDir: loopsDir.trim() }
      : {}),
    ...(typeof extraOutboundGatesModule === 'string' && extraOutboundGatesModule.trim().length > 0
      ? { extraOutboundGatesModule: extraOutboundGatesModule.trim() }
      : {}),
    ...(typeof extraOutboundGatesSha256 === 'string' && extraOutboundGatesSha256.trim().length > 0
      ? { extraOutboundGatesSha256: extraOutboundGatesSha256.trim() }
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
        const extraOutboundGates =
          cfg.extraOutboundGatesModule !== undefined
            ? await loadExtraOutboundGates(
                cfg.extraOutboundGatesModule,
                cfg.extraOutboundGatesSha256,
              )
            : undefined;
        // Claude P1-4: Protect ALL privileged trust-chain roots (configDir/slack.env, profilePath,
        // extraOutboundGatesModule + dist dir, loopsDir) inside sd2d self_protection!
        const extraProtectedRoots: string[] = [];
        if (cfg.configDir !== undefined) extraProtectedRoots.push(resolve(cfg.configDir));
        if (cfg.profilePath !== undefined) extraProtectedRoots.push(resolve(cfg.profilePath));
        if (cfg.extraOutboundGatesModule !== undefined) {
          const absMod = resolve(cfg.extraOutboundGatesModule);
          extraProtectedRoots.push(absMod, dirname(absMod));
        }
        if (cfg.loopsDir !== undefined) extraProtectedRoots.push(resolve(cfg.loopsDir));
        daemon = await startGatedDaemon({
          dataDir: cfg.dataDir,
          tickIntervalMs: 1000,
          queuePollIntervalMs: 250,
          bodyRetentionMs: 7 * 24 * 60 * 60 * 1000,
          ...(cfg.ephemeralTokens !== undefined ? { ephemeralTokens: cfg.ephemeralTokens } : {}),
          gate: {
            profile,
            profileStateDir: cfg.dataDir,
            ...(cfg.locale !== undefined ? { locale: cfg.locale } : {}),
            ...(cfg.approvalChannelIds !== undefined
              ? { approvalChannelIds: cfg.approvalChannelIds }
              : {}),
            ...(cfg.alertChannelIds !== undefined
              ? { alertChannelIds: cfg.alertChannelIds }
              : {}),
            ...(cfg.loopsDir !== undefined ? { loopsDir: cfg.loopsDir } : {}),
            ...(extraProtectedRoots.length > 0 ? { extraProtectedRoots } : {}),
            ...(extraOutboundGates !== undefined ? { extraOutboundGates } : {}),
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
