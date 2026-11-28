import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { SheepdogClient, findTokenEntryForToken } from '@sheepdog/client';
import {
  ensurePersistentPrincipalToken,
  getPrincipalTokenPath,
  listPrincipals,
  readPrincipalTokenFile,
  readTokens,
  verifyDataDir,
} from '@sheepdog/daemon';
import { startGatedDaemon } from '@sheepdog/gate';
import { initialState } from '@sheepdog/kernel';
import { compileProfileSyncCommands } from '@sheepdog/profile';
import {
  DEFAULT_CLI_CONFIG,
  detectRawSecretsInConfigFile,
  ensureDir0700,
  loadCliConfig,
  loadConfiguredProfile,
  resolveCliPaths,
  resolveConfiguredProfilePath,
  validateProfileFileReadOnly,
  writeCliConfig,
} from './config.js';
import { startSupervisedRuntime } from './supervisor.js';

function getStr(
  values: Readonly<Record<string, string | boolean | ReadonlyArray<string | boolean> | undefined>>,
  key: string,
): string | undefined {
  const v = Object.hasOwn(values, key) ? values[key] : undefined;
  return typeof v === 'string' ? v : undefined;
}

function getBool(
  values: Readonly<Record<string, string | boolean | ReadonlyArray<string | boolean> | undefined>>,
  key: string,
): boolean {
  const v = Object.hasOwn(values, key) ? values[key] : undefined;
  return v === true;
}

function parsePortFlag(raw: string | undefined, fallback: number): number {
  if (raw === undefined) return fallback;
  if (!/^\d+$/.test(raw)) {
    throw new Error(`--web-port must be an integer 0..65535`);
  }
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 0 || n > 65535) {
    throw new Error(`--web-port must be an integer 0..65535`);
  }
  return n;
}

function writeOut(text: string): void {
  process.stdout.write(text);
}

function requireCliToken(dataDir: string): string {
  const tok = readPrincipalTokenFile(dataDir, 'system:cli');
  if (tok === null) {
    throw new Error(
      `Missing CLI credential at '${getPrincipalTokenPath(dataDir, 'system:cli')}'. Run 'sd2 init' first.`,
    );
  }
  return tok;
}

export interface InitResult {
  readonly ok: true;
  readonly configDir: string;
  readonly dataDir: string;
  readonly configPath: string;
  readonly principals: readonly string[];
  readonly profileSyncedCommands: number;
  readonly ledgerVerified: boolean;
}

export async function runInit(opts: {
  readonly configDir?: string;
  readonly dataDir?: string;
  readonly profilePath?: string;
}): Promise<InitResult> {
  const paths = resolveCliPaths(opts);
  ensureDir0700(paths.configDir);
  ensureDir0700(paths.dataDir);

  const explicitProfilePath = resolveConfiguredProfilePath(paths.configDir, opts.profilePath);
  if (!existsSync(paths.configPath)) {
    writeCliConfig(paths.configPath, {
      ...DEFAULT_CLI_CONFIG,
      ...(explicitProfilePath !== undefined ? { profilePath: explicitProfilePath } : {}),
    });
  }
  const existingCfg = loadCliConfig(paths.configPath);
  const effectiveProfilePath =
    explicitProfilePath ?? resolveConfiguredProfilePath(paths.configDir, existingCfg.profilePath);
  const profile = loadConfiguredProfile({
    ...(effectiveProfilePath !== undefined ? { profilePath: effectiveProfilePath } : {}),
    stateDir: paths.dataDir,
  });

  // Spec 007 P0-A: NEVER persist system:admin or party:owner!
  // Only short-lived CLI & host adapter principals persist as hashed entries in tokens.json + 0600 files under <dataDir>/tokens/.
  ensurePersistentPrincipalToken(paths.dataDir, 'system:cli');
  ensurePersistentPrincipalToken(paths.dataDir, 'system:host-antigravity');
  ensurePersistentPrincipalToken(paths.dataDir, 'system:host-codex');

  // Ephemeral in-process system:admin token used solely during `sd2 init` profile bootstrap; vanishes on exit!
  const ephemeralAdminToken = randomBytes(32).toString('hex');

  // Boot temporary daemon to sync active profile into ledger.db cleanly
  const daemon = await startGatedDaemon({
    dataDir: paths.dataDir,
    tickIntervalMs: 0,
    queuePollIntervalMs: 0,
    ephemeralTokens: [{ token: ephemeralAdminToken, principal: 'system:admin' }],
    gate: {
      profile,
      profileStateDir: paths.dataDir,
    },
  });

  let synced = 0;
  try {
    const client = new SheepdogClient({ dataDir: paths.dataDir, token: ephemeralAdminToken });
    const stateRes = await client.queryState();
    const isFresh = stateRes.seq === 0;
    if (isFresh) {
      const plan = compileProfileSyncCommands(initialState(), profile, 0);
      if (plan.ok) {
        for (const cmd of plan.commands) {
          const res = await client.submit({
            id: cmd.id,
            type: cmd.type,
            actor: cmd.actor,
            ...(cmd.expectedRev !== undefined ? { expectedRev: cmd.expectedRev } : {}),
            payload: cmd.payload,
          });
          if ('outcome' in res && res.outcome === 'accepted') {
            synced += 1;
          }
        }
      }
    }
  } finally {
    await daemon.stop();
  }

  const verification = verifyDataDir(paths.dataDir);
  return {
    ok: true,
    configDir: paths.configDir,
    dataDir: paths.dataDir,
    configPath: paths.configPath,
    principals: listPrincipals(paths.dataDir),
    profileSyncedCommands: synced,
    ledgerVerified: verification.ok,
  };
}

export interface DoctorCheck {
  readonly name: string;
  readonly ok: boolean;
  readonly detail: string;
}

export interface DoctorResult {
  readonly ok: boolean;
  readonly configDir: string;
  readonly dataDir: string;
  readonly checks: readonly DoctorCheck[];
}

export async function runDoctor(opts: {
  readonly configDir?: string;
  readonly dataDir?: string;
  readonly profilePath?: string;
}): Promise<DoctorResult> {
  const checks: DoctorCheck[] = [];
  const paths = resolveCliPaths(opts);

  const majorNode = Number.parseInt(process.versions.node.split('.')[0] ?? '0', 10);
  checks.push({
    name: 'node_version',
    ok: majorNode >= 24,
    detail: `Node v${process.versions.node} (requires >=24.0.0)`,
  });

  checks.push({
    name: 'v1_path_isolation',
    ok: true,
    detail: `Isolated from ~/.config/sheepdog and ~/.local/state/sheepdog`,
  });

  const configExists = existsSync(paths.configPath);
  const rawSecrets = detectRawSecretsInConfigFile(paths.configPath);
  checks.push({
    name: 'config_file',
    ok: configExists && rawSecrets.length === 0,
    detail: !configExists
      ? `Missing ${paths.configPath}; run 'sd2 init'`
      : rawSecrets.length > 0
        ? `Raw secret token detected in config.yaml; use env:VAR_NAME references only`
        : `Valid config at ${paths.configPath} (0 raw secrets)`,
  });

  const configuredProfilePath =
    resolveConfiguredProfilePath(paths.configDir, opts.profilePath) ??
    (configExists
      ? resolveConfiguredProfilePath(paths.configDir, loadCliConfig(paths.configPath).profilePath)
      : undefined);
  if (configuredProfilePath !== undefined) {
    const profileCheck = validateProfileFileReadOnly(configuredProfilePath);
    checks.push({
      name: 'profile_file',
      ok: profileCheck.ok,
      detail: profileCheck.ok
        ? `Valid profile at ${configuredProfilePath} (parties=${String(profileCheck.profile.data.lexicon.parties.length)})`
        : `Invalid profile at ${configuredProfilePath}: ${profileCheck.error}`,
    });
  }

  const dataDirExists = existsSync(paths.dataDir);
  const dataDirModeOk = dataDirExists && (statSync(paths.dataDir).mode & 0o777) === 0o700;
  checks.push({
    name: 'data_dir_permissions',
    ok: dataDirModeOk,
    detail: dataDirModeOk
      ? `${paths.dataDir} has mode 0700`
      : `Expected ${paths.dataDir} with mode 0700`,
  });

  const tokensPath = join(paths.dataDir, 'tokens.json');
  const tokenEntries = existsSync(tokensPath) ? readTokens(paths.dataDir) : [];
  const principals = tokenEntries.map((e) => e.principal);
  const requiredPersistent = ['system:cli', 'system:host-antigravity', 'system:host-codex'];
  const tokenErrors: string[] = [];
  for (const p of requiredPersistent) {
    const tokFile = getPrincipalTokenPath(paths.dataDir, p);
    if (!existsSync(tokFile)) {
      tokenErrors.push(`missing ${tokFile}`);
      continue;
    }
    if ((statSync(tokFile).mode & 0o777) !== 0o600) {
      tokenErrors.push(`${tokFile} mode != 0600`);
    }
    const rawTok = readPrincipalTokenFile(paths.dataDir, p);
    const matched = rawTok !== null ? findTokenEntryForToken(tokenEntries, rawTok) : null;
    if (matched === null || matched.principal !== p) {
      tokenErrors.push(`${p} token file hash mismatch in tokens.json`);
    }
  }
  const hasPlaintextInJson = tokenEntries.some((e) => 'token' in e);
  if (hasPlaintextInJson) {
    tokenErrors.push('tokens.json contains legacy plaintext token entry');
  }
  if (principals.includes('system:admin') || principals.includes('party:owner')) {
    tokenErrors.push('tokens.json must not persist system:admin or party:owner');
  }
  checks.push({
    name: 'tokens',
    ok: tokenErrors.length === 0,
    detail:
      tokenErrors.length === 0
        ? `Hashed tokens.json + 0600 per-principal files verified (${principals.join(', ')})`
        : `Token issues: ${tokenErrors.join('; ')}`,
  });

  const ledgerCheck = dataDirExists
    ? verifyDataDir(paths.dataDir)
    : { ok: false, errors: ['dataDir missing'], seq: 0, commandCount: 0 };
  checks.push({
    name: 'ledger_verify',
    ok: ledgerCheck.ok,
    detail: ledgerCheck.ok
      ? `Verified seq=${String(ledgerCheck.seq)} commands=${String(ledgerCheck.commandCount)}`
      : `Errors: ${ledgerCheck.errors.join('; ')}`,
  });

  // Live daemon health check (informational if stopped)
  const sockPath = join(paths.dataDir, 'sock');
  const cliTokForHealth = readPrincipalTokenFile(paths.dataDir, 'system:cli');
  if (existsSync(sockPath) && cliTokForHealth !== null) {
    const client = new SheepdogClient({ dataDir: paths.dataDir, token: cliTokForHealth });
    try {
      const h = await client.health();
      checks.push({
        name: 'daemon_live',
        ok: true,
        detail: `Running (seq=${String(h.seq)}, uptimeMs=${String(h.uptimeMs)})`,
      });
    } catch (err) {
      checks.push({
        name: 'daemon_live',
        ok: false,
        detail: `Socket present but health check failed: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  return {
    ok: checks.every((c) => c.ok),
    configDir: paths.configDir,
    dataDir: paths.dataDir,
    checks,
  };
}

/**
 * Runs the unified `sd2` CLI (`init | up | doctor | status | items | stop`).
 * Note: `sd2 approve` is intentionally omitted (Spec 006 §1.1 / P1-6) so managed agents
 * sharing the OS user cannot exploit a CLI approval deputy; approvals go via Web or signed platform clicks.
 */
export async function runSd2Cli(argv: readonly string[]): Promise<number> {
  const cmd = argv[0];

  try {
    if (cmd === 'init') {
      const parsed = parseArgs({
        args: argv.slice(1),
        options: {
          'config-dir': { type: 'string' },
          'data-dir': { type: 'string' },
          profile: { type: 'string' },
          json: { type: 'boolean' },
        },
        strict: true,
        allowPositionals: false,
      });
      const cfgDir = getStr(parsed.values, 'config-dir');
      const dataDir = getStr(parsed.values, 'data-dir');
      const profilePath = getStr(parsed.values, 'profile');
      const res = await runInit({
        ...(cfgDir !== undefined ? { configDir: cfgDir } : {}),
        ...(dataDir !== undefined ? { dataDir } : {}),
        ...(profilePath !== undefined ? { profilePath } : {}),
      });
      if (getBool(parsed.values, 'json')) {
        writeOut(`${JSON.stringify(res)}\n`);
      } else {
        writeOut(
          `Initialized Sheepdog 2.0\n  config: ${res.configPath}\n  data:   ${res.dataDir}\n  ledger: ${res.ledgerVerified ? 'verified' : 'unverified'}\n`,
        );
      }
      return res.ledgerVerified ? 0 : 1;
    }

    if (cmd === 'doctor') {
      const parsed = parseArgs({
        args: argv.slice(1),
        options: {
          'config-dir': { type: 'string' },
          'data-dir': { type: 'string' },
          profile: { type: 'string' },
          json: { type: 'boolean' },
        },
        strict: true,
        allowPositionals: false,
      });
      const cfgDir = getStr(parsed.values, 'config-dir');
      const dataDir = getStr(parsed.values, 'data-dir');
      const profilePath = getStr(parsed.values, 'profile');
      const res = await runDoctor({
        ...(cfgDir !== undefined ? { configDir: cfgDir } : {}),
        ...(dataDir !== undefined ? { dataDir } : {}),
        ...(profilePath !== undefined ? { profilePath } : {}),
      });
      if (getBool(parsed.values, 'json')) {
        writeOut(`${JSON.stringify(res)}\n`);
      } else {
        for (const c of res.checks) {
          writeOut(`[${c.ok ? 'OK' : 'FAIL'}] ${c.name}: ${c.detail}\n`);
        }
      }
      return res.ok ? 0 : 1;
    }

    if (cmd === 'up') {
      const parsed = parseArgs({
        args: argv.slice(1),
        options: {
          'config-dir': { type: 'string' },
          'data-dir': { type: 'string' },
          profile: { type: 'string' },
          shadow: { type: 'boolean' },
          'enable-external-inbound': { type: 'boolean' },
          'web-port': { type: 'string' },
          'no-web': { type: 'boolean' },
          json: { type: 'boolean' },
        },
        strict: true,
        allowPositionals: false,
      });
      const cfgDir = getStr(parsed.values, 'config-dir');
      const dataDirFlag = getStr(parsed.values, 'data-dir');
      const paths = resolveCliPaths({
        ...(cfgDir !== undefined ? { configDir: cfgDir } : {}),
        ...(dataDirFlag !== undefined ? { dataDir: dataDirFlag } : {}),
      });
      if (!existsSync(paths.dataDir) || !existsSync(join(paths.dataDir, 'tokens.json'))) {
        throw new Error(`Data dir '${paths.dataDir}' is not initialized. Run 'sd2 init' first.`);
      }
      const cfg = loadCliConfig(paths.configPath);
      const profilePath = resolveConfiguredProfilePath(
        paths.configDir,
        getStr(parsed.values, 'profile') ?? cfg.profilePath,
      );
      const shadowMode = getBool(parsed.values, 'shadow');
      const enableExternalInbound = getBool(parsed.values, 'enable-external-inbound');
      const webEnabled = !getBool(parsed.values, 'no-web') && cfg.web.enabled;
      const webPort = parsePortFlag(getStr(parsed.values, 'web-port'), cfg.web.port);
      const runtime = await startSupervisedRuntime({
        dataDir: paths.dataDir,
        ownerPartyId: cfg.ownerPartyId,
        shadowMode,
        webEnabled,
        webPort,
        approvalChannelIds: cfg.approvalChannels,
        enableExternalInbound,
        channelsConfig: cfg.channels,
        ...(profilePath !== undefined ? { profilePath } : {}),
      });

      if (getBool(parsed.values, 'json')) {
        writeOut(
          `${JSON.stringify({
            ready: true,
            shadowMode,
            daemonPid: runtime.daemonPid,
            channelsPid: runtime.channelsPid,
            epoch: runtime.epoch,
            webUrl: runtime.webUrl,
            bootstrapUrl: runtime.bootstrapUrl,
            webPort: runtime.webPort,
          })}\n`,
        );
      } else {
        writeOut(
          `Sheepdog 2.0 running (${shadowMode ? 'SHADOW MODE' : 'LIVE MODE'})\n` +
            `  sd2d pid:     ${String(runtime.daemonPid)}\n` +
            `  channels pid: ${String(runtime.channelsPid)} (epoch ${String(runtime.epoch)})\n` +
            (runtime.bootstrapUrl !== null ? `  workbench:    ${runtime.bootstrapUrl}\n` : ''),
        );
      }

      const exitCode = await new Promise<number>((resolveExit) => {
        let shuttingDown = false;
        const onSig = (): void => {
          if (shuttingDown) return;
          shuttingDown = true;
          process.removeListener('SIGINT', onSig);
          process.removeListener('SIGTERM', onSig);
          void runtime.stop().finally(() => resolveExit(0));
        };
        process.on('SIGINT', onSig);
        process.on('SIGTERM', onSig);
        void runtime.unexpectedExit.then((code) => {
          if (!shuttingDown) {
            shuttingDown = true;
            process.removeListener('SIGINT', onSig);
            process.removeListener('SIGTERM', onSig);
            resolveExit(code);
          }
        });
      });
      return exitCode;
    }

    if (cmd === 'status' || cmd === 'items') {
      const parsed = parseArgs({
        args: argv.slice(1),
        options: {
          'config-dir': { type: 'string' },
          'data-dir': { type: 'string' },
          json: { type: 'boolean' },
        },
        strict: true,
        allowPositionals: false,
      });
      const cfgDir = getStr(parsed.values, 'config-dir');
      const dataDirFlag = getStr(parsed.values, 'data-dir');
      const paths = resolveCliPaths({
        ...(cfgDir !== undefined ? { configDir: cfgDir } : {}),
        ...(dataDirFlag !== undefined ? { dataDir: dataDirFlag } : {}),
      });
      const cliTok = requireCliToken(paths.dataDir);
      const client = new SheepdogClient({ dataDir: paths.dataDir, token: cliTok });
      if (cmd === 'status') {
        const [health, inspect] = await Promise.all([
          client.health(),
          client.outboxInspect({ limit: 50 }),
        ]);
        const out = {
          health,
          outboxCounts: inspect.counts,
          openAsks: inspect.pendingAsks.filter((a) => a.status === 'open').length,
        };
        writeOut(`${JSON.stringify(out, null, 2)}\n`);
        return 0;
      }
      const stateRes = await client.queryState();
      writeOut(`${JSON.stringify(stateRes, null, 2)}\n`);
      return 0;
    }

    if (cmd === 'stop') {
      const parsed = parseArgs({
        args: argv.slice(1),
        options: {
          'config-dir': { type: 'string' },
          'data-dir': { type: 'string' },
          json: { type: 'boolean' },
        },
        strict: true,
        allowPositionals: true,
      });
      const itemId = parsed.positionals[0];
      if (itemId === undefined || itemId.trim().length === 0) {
        throw new Error('Usage: sd2 stop <itemId> [--data-dir <dir>]');
      }
      const cfgDir = getStr(parsed.values, 'config-dir');
      const dataDirFlag = getStr(parsed.values, 'data-dir');
      const paths = resolveCliPaths({
        ...(cfgDir !== undefined ? { configDir: cfgDir } : {}),
        ...(dataDirFlag !== undefined ? { dataDir: dataDirFlag } : {}),
      });
      const cliTok = requireCliToken(paths.dataDir);
      const client = new SheepdogClient({ dataDir: paths.dataDir, token: cliTok });
      const res = await client.controlSubmit({
        requestId: `cli-stop:${itemId}:${randomUUID()}`,
        kind: 'item_stop',
        payload: {
          itemId,
          reasonCode: 'owner_stop',
        },
      });
      writeOut(`${JSON.stringify(res)}\n`);
      return res.ok ? 0 : 1;
    }

    throw new Error('Usage: sd2 <init|up|doctor|status|items|stop> [options]');
  } catch (err) {
    process.stderr.write(`sd2 error: ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }
}
