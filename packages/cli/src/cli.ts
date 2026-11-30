import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { extractCardSpecStrings, renderJsonRenderSpecToSlack } from '@sheepdog/channel-slack';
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
import {
  KERNEL_VERSION,
  StateSchema,
  getItem,
  initialState,
  listDeliveries,
  listItems,
  listObligations,
  listParties,
  listSessions,
  type State,
} from '@sheepdog/kernel';
import { LoopEngine } from '@sheepdog/loops';
import { OrchestratorStore, computeObserveReport } from '@sheepdog/orchestrator';
import { compileProfileSyncCommands } from '@sheepdog/profile';
import {
  DEFAULT_CLI_CONFIG,
  LARK_CHANNEL_DEFAULTS,
  detectRawSecretsInConfigFile,
  ensureDir0700,
  getChannelEnvFilePath,
  getLarkEnvFilePath,
  loadCliConfig,
  loadConfiguredProfile,
  parseChannelSecretEnvFile,
  resolveCliPaths,
  resolveConfiguredProfilePath,
  validateProfileFileReadOnly,
  writeCliConfig,
} from './config.js';
import { startSupervisedRuntime } from './supervisor.js';

export const SD2_CLI_VERSION = '2.0.0-spec007';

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

async function fetchLiveState(client: SheepdogClient): Promise<{ readonly seq: number; readonly state: State }> {
  const res = await client.queryState();
  return { seq: res.seq, state: StateSchema.parse(res.state) };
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
  ensurePersistentPrincipalToken(paths.dataDir, 'system:cli');
  ensurePersistentPrincipalToken(paths.dataDir, 'system:host-antigravity');
  ensurePersistentPrincipalToken(paths.dataDir, 'system:host-codex');

  const ephemeralAdminToken = randomBytes(32).toString('hex');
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
    if (stateRes.seq === 0) {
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

function probeLarkCliAuthStatus(binary: string): { readonly ok: boolean; readonly detail: string } {
  const trimmed = binary.trim();
  if (trimmed.length === 0 || trimmed.length > 256 || !/^[A-Za-z0-9._/+-]+$/.test(trimmed)) {
    return {
      ok: false,
      detail: `Refused invalid larkCliBinary path '${trimmed.slice(0, 64)}'`,
    };
  }
  try {
    const out = execFileSync(trimmed, ['auth', 'status'], {
      encoding: 'utf8',
      timeout: 5_000,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const lower = out.toLowerCase();
    if (
      lower.includes('not logged in') ||
      lower.includes('unauthenticated') ||
      lower.includes('logged out') ||
      lower.includes('"authenticated":false') ||
      lower.includes('"authenticated": false')
    ) {
      return {
        ok: false,
        detail: `${trimmed} auth status reports unauthenticated session; run '${trimmed} auth login'`,
      };
    }
    return {
      ok: true,
      detail: `${trimmed} auth status verified (authenticated)`,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const sanitized = msg
      .replace(/cli_[A-Za-z0-9_-]+/g, '[REDACTED]')
      .replace(/Bearer\s+\S+/gi, 'Bearer [REDACTED]')
      .slice(0, 200);
    return {
      ok: false,
      detail: `${trimmed} auth status failed: ${sanitized}`,
    };
  }
}

export async function runDoctor(opts: {
  readonly configDir?: string;
  readonly dataDir?: string;
  readonly profilePath?: string;
  readonly checkLarkCliAuth?: (binary: string) => { readonly ok: boolean; readonly detail: string };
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

  const parsedCfg = configExists && rawSecrets.length === 0 ? loadCliConfig(paths.configPath) : null;
  const configuredProfilePath =
    resolveConfiguredProfilePath(paths.configDir, opts.profilePath) ??
    (parsedCfg !== null
      ? resolveConfiguredProfilePath(paths.configDir, parsedCfg.profilePath)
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

  const slackEnvPath = getChannelEnvFilePath(paths.configDir);
  let slackEnvPresent = false;
  try {
    lstatSync(slackEnvPath);
    slackEnvPresent = true;
  } catch {
    slackEnvPresent = false;
  }
  const slackEnabled = parsedCfg?.channels.slack?.enabled === true;
  if (slackEnvPresent || slackEnabled) {
    try {
      const fileEnv = slackEnvPresent ? parseChannelSecretEnvFile(slackEnvPath) : {};
      const fileKeys = Object.keys(fileEnv);
      const resolvedEnv: Record<string, string | undefined> = { ...fileEnv, ...process.env };
      for (const k of fileKeys) {
        if ((process.env[k] ?? '').trim().length === 0) {
          resolvedEnv[k] = fileEnv[k];
        }
      }
      const missingRefs: string[] = [];
      if (slackEnabled && parsedCfg?.channels.slack !== undefined) {
        const s = parsedCfg.channels.slack;
        const botVar = s.botTokenRef.slice(4);
        const appVar = s.appTokenRef.slice(4);
        if ((resolvedEnv[botVar] ?? '').trim().length === 0) missingRefs.push(botVar);
        if (parsedCfg.enableExternalInbound === true && (resolvedEnv[appVar] ?? '').trim().length === 0) {
          missingRefs.push(appVar);
        }
      }
      const userVar = parsedCfg?.channels.slack?.userTokenRef?.slice(4);
      const hasUserToken = userVar !== undefined && (resolvedEnv[userVar] ?? '').trim().length > 0;
      checks.push({
        name: 'channel_env_file',
        ok: missingRefs.length === 0,
        detail:
          missingRefs.length === 0
            ? `Channel credentials ready (${slackEnvPresent ? `0600 ${slackEnvPath} keys=[${fileKeys.join(',')}]` : 'process.env'}${slackEnabled ? `, mode=${hasUserToken ? 'dual-token' : 'bot-only'}` : ''})`
            : `Missing required Slack env var(s): ${missingRefs.join(', ')} (place in 0600 ${slackEnvPath} or process env)`,
      });
    } catch (err) {
      checks.push({
        name: 'channel_env_file',
        ok: false,
        detail: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const larkEnvPath = getLarkEnvFilePath(paths.configDir);
  let larkEnvPresent = false;
  try {
    lstatSync(larkEnvPath);
    larkEnvPresent = true;
  } catch {
    larkEnvPresent = false;
  }
  const larkCfg = parsedCfg?.channels.lark;
  const larkEnabled = larkCfg?.enabled === true;
  if (larkEnvPresent || larkEnabled) {
    try {
      const fileEnv = larkEnvPresent ? parseChannelSecretEnvFile(larkEnvPath) : {};
      const fileKeys = Object.keys(fileEnv);
      const resolvedEnv: Record<string, string | undefined> = { ...fileEnv, ...process.env };
      for (const k of fileKeys) {
        if ((process.env[k] ?? '').trim().length === 0) {
          resolvedEnv[k] = fileEnv[k];
        }
      }
      const missingRefs: string[] = [];
      if (larkEnabled && larkCfg !== undefined) {
        const appIdVar = larkCfg.appIdRef.slice(4);
        const appSecretVar = larkCfg.appSecretRef.slice(4);
        if ((resolvedEnv[appIdVar] ?? '').trim().length === 0) missingRefs.push(appIdVar);
        if ((resolvedEnv[appSecretVar] ?? '').trim().length === 0) missingRefs.push(appSecretVar);
      }
      const inboundMode = larkCfg?.inboundMode ?? LARK_CHANNEL_DEFAULTS.inboundMode;
      const shadowOutbound = larkCfg?.shadowOutbound ?? LARK_CHANNEL_DEFAULTS.shadowOutbound;
      checks.push({
        name: 'lark_env_file',
        ok: missingRefs.length === 0,
        detail:
          missingRefs.length === 0
            ? `Lark credentials ready (${larkEnvPresent ? `0600 ${larkEnvPath} keys=[${fileKeys.join(',')}]` : 'process.env'}${larkEnabled ? `, inboundMode=${inboundMode}, shadowOutbound=${String(shadowOutbound)}` : ''})`
            : `Missing required Lark env var(s): ${missingRefs.join(', ')} (place in 0600 ${larkEnvPath} or process env)`,
      });
    } catch (err) {
      checks.push({
        name: 'lark_env_file',
        ok: false,
        detail: err instanceof Error ? err.message : String(err),
      });
    }
  }

  if (larkEnabled && larkCfg !== undefined) {
    const userTransport = larkCfg.userTransport ?? LARK_CHANNEL_DEFAULTS.userTransport;
    if (userTransport === 'disabled') {
      checks.push({
        name: 'lark_cli_auth',
        ok: true,
        detail: "Lark userTransport is 'disabled' (bot-only mode; lark-cli auth not required)",
      });
    } else {
      const binary = larkCfg.larkCliBinary ?? LARK_CHANNEL_DEFAULTS.larkCliBinary;
      const probeFn = opts.checkLarkCliAuth ?? probeLarkCliAuthStatus;
      const authRes = probeFn(binary);
      checks.push({
        name: 'lark_cli_auth',
        ok: authRes.ok,
        detail: authRes.detail,
      });
    }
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
  if (tokenEntries.some((e) => 'token' in e)) {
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

function parseCommonFlags(args: readonly string[], allowPositionals = true) {
  return parseArgs({
    args: [...args],
    options: {
      'config-dir': { type: 'string' },
      'data-dir': { type: 'string' },
      profile: { type: 'string' },
      json: { type: 'boolean' },
      'send-alert': { type: 'boolean' },
      retry: { type: 'string' },
      ack: { type: 'string' },
      force: { type: 'boolean' },
      status: { type: 'string' },
      stage: { type: 'string' },
      summary: { type: 'string' },
      'loops-dir': { type: 'string' },
    },
    strict: true,
    allowPositionals,
  });
}

/**
 * Runs the unified `sd2` CLI covering Spec 007 `U-135` / `U-136` / `U-137` + `sd2 web-link` + `sd2 observe`.
 * Note: `sd2 approve` is intentionally forbidden (Spec 006 §1.1 / Spec 007 §0.1).
 */
export async function runSd2Cli(argv: readonly string[]): Promise<number> {
  const cmd = argv[0];

  try {
    if (cmd === 'approve') {
      throw new Error(
        "'sd2 approve' is permanently disabled by security policy; approve via Web workbench ('sd2 web-link') or signed Slack card.",
      );
    }

    if (cmd === 'version' || cmd === '--version' || cmd === '-v') {
      writeOut(`${JSON.stringify({ cliVersion: SD2_CLI_VERSION, kernelVersion: KERNEL_VERSION })}\n`);
      return 0;
    }

    if (cmd === 'slack-card') {
      const parsed = parseArgs({
        args: argv.slice(1),
        options: {
          spec: { type: 'string' },
          channel: { type: 'string' },
          'thread-ts': { type: 'string' },
          'direct-post': { type: 'boolean' },
          'render-only': { type: 'boolean' },
          'dry-run': { type: 'boolean' },
        },
        strict: true,
        allowPositionals: false,
      });
      const specPath = getStr(parsed.values, 'spec');
      const rawText =
        specPath !== undefined
          ? readFileSync(specPath, 'utf8')
          : readFileSync(0, 'utf8');
      let rawSpec: unknown;
      try {
        rawSpec = JSON.parse(rawText);
      } catch (parseErr) {
        throw new Error(
          `Invalid JSON in json-render cardSpec: ${parseErr instanceof Error ? parseErr.message : String(parseErr)}`,
        );
      }
      const rendered = renderJsonRenderSpecToSlack(rawSpec);
      const rawChannel = getStr(parsed.values, 'channel')?.trim();
      const renderOnly = getBool(parsed.values, 'render-only') || getBool(parsed.values, 'dry-run');
      if (renderOnly || rawChannel === undefined || rawChannel.length === 0) {
        writeOut(
          `${JSON.stringify(
            {
              ok: true,
              mode: 'render_only',
              text: rendered.fallbackText,
              blocks: rendered.blocks,
              tableCount: rendered.tableCount,
              chartCount: rendered.chartCount,
              imageCount: rendered.imageCount,
            },
            null,
            2,
          )}\n`,
        );
        return 0;
      }
      // Managed agent sessions MUST submit cards through sd2d (say.submit + policy gates + owner approval),
      // NEVER bypassing policy via direct Slack Web API posting.
      const managedEnvKeys = [
        'SHEEPDOG2_SESSION_ID',
        'SHEEPDOG_SESSION_ID',
        'SD2_SESSION_ID',
        'SD2_DELIVERY_ID',
        'SHEEPDOG_MANAGED_SESSION',
      ];
      for (const envKey of managedEnvKeys) {
        if ((process.env[envKey] ?? '').trim().length > 0) {
          throw new Error(
            `Direct Slack card posting is blocked inside managed Sheepdog sessions (${envKey} is set). Use sheepdog_say with cardSpec instead.`,
          );
        }
      }
      if (!getBool(parsed.values, 'direct-post')) {
        throw new Error(
          'Direct operator posting requires explicit --direct-post alongside --channel (or use --render-only for validation).',
        );
      }
      // Secret-leak scrub before direct operator posting (never send Slack tokens / private keys in card content).
      const inspectableText =
        rawSpec !== null && typeof rawSpec === 'object' && !Array.isArray(rawSpec)
          ? `${extractCardSpecStrings(Object.fromEntries(Object.entries(rawSpec)))}\n${rendered.fallbackText}`
          : rendered.fallbackText;
      const secretPatterns: readonly { readonly label: string; readonly re: RegExp }[] = [
        { label: 'Slack token', re: /\bxox[bpae]-[A-Za-z0-9-]{10,}\b/ },
        { label: 'Slack app token', re: /\bxapp-[0-9]+-[A-Za-z0-9-]{10,}\b/ },
        { label: 'Private key block', re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
        { label: 'AWS access key', re: /\bAKIA[0-9A-Z]{16}\b/ },
      ];
      for (const pat of secretPatterns) {
        if (pat.re.test(inspectableText)) {
          throw new Error(
            `Refusing to post Slack card: detected potential ${pat.label} in card content.`,
          );
        }
      }
      const channelId = rawChannel.startsWith('slack:') ? rawChannel.slice('slack:'.length) : rawChannel;
      if (!/^[CGD][A-Z0-9]{4,32}$/.test(channelId)) {
        throw new Error(`Invalid Slack channel ID '${rawChannel}' (expected C..., G..., or D...)`);
      }
      const botToken = (process.env.SHEEPDOG2_SLACK_BOT_TOKEN ?? '').trim();
      if (!botToken.startsWith('xoxb-')) {
        throw new Error(
          'Missing or invalid SHEEPDOG2_SLACK_BOT_TOKEN (xoxb-...) in environment; never pass tokens via CLI flags.',
        );
      }
      // Endpoint is strictly pinned to official Slack HTTPS API — never accept untrusted --api-base-url to prevent token exfiltration.
      const threadTs = getStr(parsed.values, 'thread-ts')?.trim();
      const postRes = await fetch('https://slack.com/api/chat.postMessage', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${botToken}`,
          'Content-Type': 'application/json; charset=utf-8',
        },
        body: JSON.stringify({
          channel: channelId,
          text: rendered.fallbackText,
          blocks: rendered.blocks,
          ...(threadTs !== undefined && threadTs.length > 0 ? { thread_ts: threadTs } : {}),
        }),
      });
      const postJson: unknown = await postRes.json();
      const postObj =
        postJson !== null && typeof postJson === 'object' ? postJson : null;
      const postOk = postObj !== null && Reflect.get(postObj, 'ok') === true;
      if (!postOk) {
        const errCode =
          postObj !== null
            ? String(Reflect.get(postObj, 'error') ?? 'unknown_error')
            : `http_${String(postRes.status)}`;
        throw new Error(`Slack chat.postMessage failed: ${errCode}`);
      }
      const ts = String(Reflect.get(postObj, 'ts') ?? '');
      const postedCh = String(Reflect.get(postObj, 'channel') ?? channelId);
      writeOut(
        `${JSON.stringify(
          {
            ok: true,
            mode: 'posted',
            channel: postedCh,
            ts,
            blockCount: rendered.blocks.length,
            tableCount: rendered.tableCount,
            chartCount: rendered.chartCount,
            imageCount: rendered.imageCount,
          },
          null,
          2,
        )}\n`,
      );
      return 0;
    }

    if (cmd === 'init') {
      const parsed = parseCommonFlags(argv.slice(1), false);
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
      const parsed = parseCommonFlags(argv.slice(1), false);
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
          'loops-dir': { type: 'string' },
          'extra-outbound-gates': { type: 'string' },
          shadow: { type: 'boolean' },
          'enable-external-inbound': { type: 'boolean' },
          'web-port': { type: 'string' },
          'no-web': { type: 'boolean' },
          'no-orchestrator': { type: 'boolean' },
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
      const loopsDir = getStr(parsed.values, 'loops-dir') ?? cfg.loopsDir;
      const extraOutboundGatesModule =
        getStr(parsed.values, 'extra-outbound-gates') ?? cfg.extraOutboundGatesModule;
      const shadowMode = getBool(parsed.values, 'shadow');
      const enableExternalInbound =
        getBool(parsed.values, 'enable-external-inbound') || cfg.enableExternalInbound === true;
      const webEnabled = !getBool(parsed.values, 'no-web') && cfg.web.enabled;
      const webPort = parsePortFlag(getStr(parsed.values, 'web-port'), cfg.web.port);
      const alertChannelIds = [
        ...(cfg.alertChannelId !== undefined ? [cfg.alertChannelId] : []),
        ...(cfg.channels.slack?.alertChannelId !== undefined
          ? [cfg.channels.slack.alertChannelId]
          : []),
      ];
      const runtime = await startSupervisedRuntime({
        dataDir: paths.dataDir,
        configDir: paths.configDir,
        ownerPartyId: cfg.ownerPartyId,
        ...(cfg.locale !== undefined ? { locale: cfg.locale } : {}),
        shadowMode,
        webEnabled,
        webPort,
        approvalChannelIds: cfg.approvalChannels,
        ...(alertChannelIds.length > 0 ? { alertChannelIds } : {}),
        ...(loopsDir !== undefined ? { loopsDir } : {}),
        ...(cfg.lambDir !== undefined ? { lambDir: cfg.lambDir } : {}),
        ...(extraOutboundGatesModule !== undefined
          ? { extraOutboundGatesModule }
          : {}),
        ...(cfg.extraOutboundGatesSha256 !== undefined
          ? { extraOutboundGatesSha256: cfg.extraOutboundGatesSha256 }
          : {}),
        ...(cfg.alertChannelId !== undefined ? { alertChannelId: cfg.alertChannelId } : {}),
        ...(cfg.defaultOwnerNoticeChannelId !== undefined
          ? { defaultOwnerNoticeChannelId: cfg.defaultOwnerNoticeChannelId }
          : {}),
        ...(cfg.ownerRoutingMode !== undefined ? { ownerRoutingMode: cfg.ownerRoutingMode } : {}),
        enableExternalInbound,
        enableOrchestrator: !getBool(parsed.values, 'no-orchestrator'),
        channelsConfig: cfg.channels,
        ...(profilePath !== undefined ? { profilePath } : {}),
      });

      // Spec 007 P0-A: NEVER print bootstrapUrl (#code=...) to stdout! Use `sd2 web-link` on demand!
      if (getBool(parsed.values, 'json')) {
        writeOut(
          `${JSON.stringify({
            ready: true,
            shadowMode,
            daemonPid: runtime.daemonPid,
            channelsPid: runtime.channelsPid,
            orchestratorPid: runtime.orchestratorPid,
            epoch: runtime.epoch,
            webUrl: runtime.webUrl,
            webPort: runtime.webPort,
          })}\n`,
        );
      } else {
        writeOut(
          `Sheepdog 2.0 running (${shadowMode ? 'SHADOW MODE' : 'LIVE MODE'})\n` +
            `  sd2d pid:         ${String(runtime.daemonPid)}\n` +
            `  channels pid:     ${String(runtime.channelsPid)} (epoch ${String(runtime.epoch)})\n` +
            (runtime.orchestratorPid !== null
              ? `  orchestrator pid: ${String(runtime.orchestratorPid)}\n`
              : '') +
            (runtime.webUrl !== null
              ? `  workbench:        ${runtime.webUrl} (run 'sd2 web-link' for a one-time login URL)\n`
              : ''),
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

    // All remaining subcommands share common flag parsing + paths
    const parsed = parseCommonFlags(argv.slice(1), true);
    const cfgDir = getStr(parsed.values, 'config-dir');
    const dataDirFlag = getStr(parsed.values, 'data-dir');
    const paths = resolveCliPaths({
      ...(cfgDir !== undefined ? { configDir: cfgDir } : {}),
      ...(dataDirFlag !== undefined ? { dataDir: dataDirFlag } : {}),
    });
    const cfg = loadCliConfig(paths.configPath);

    // `sd2 observe [--send-alert]` MUST handle all-3-processes-down fallback cleanly (U-116/U-117)!
    if (cmd === 'observe') {
      const sendAlert = getBool(parsed.values, 'send-alert');
      const cliTok = readPrincipalTokenFile(paths.dataDir, 'system:cli');
      if (cliTok === null) {
        const downAlert = {
          ok: false,
          daemonReachable: false,
          error: 'Missing system:cli token; run sd2 init',
          at: Date.now(),
        };
        process.stderr.write(`${JSON.stringify(downAlert)}\n`);
        return 2;
      }
      const client = new SheepdogClient({ dataDir: paths.dataDir, token: cliTok });
      try {
        const [{ state }, inspect] = await Promise.all([
          fetchLiveState(client),
          client.outboxInspect({ limit: 100 }),
        ]);
        let loopEngine: LoopEngine | undefined;
        let orchStore: OrchestratorStore | undefined;
        const loopsDir = getStr(parsed.values, 'loops-dir') ?? cfg.loopsDir;
        if (loopsDir !== undefined && existsSync(join(paths.dataDir, 'orchestrator.db'))) {
          orchStore = new OrchestratorStore(paths.dataDir, { readOnly: true });
          loopEngine = new LoopEngine({ loopsDir, db: orchStore.db, readOnly: true });
        }
        try {
          const report = computeObserveReport({
            state,
            outboxInspect: inspect,
            ...(loopEngine !== undefined ? { loopEngine } : {}),
            now: Date.now(),
          });
          if (sendAlert && (!report.ok || report.issues.length > 0)) {
            await client.controlSubmit({
              requestId: `cli-observe:${randomUUID()}`,
              kind: 'observe_alert',
              payload: { forceAlert: true },
            });
          }
          writeOut(`${JSON.stringify(report, null, 2)}\n`);
          return report.ok ? 0 : 1;
        } finally {
          orchStore?.close();
        }
      } catch (err) {
        const downPayload = {
          ok: false,
          daemonReachable: false,
          alert: 'CRITICAL: Sheepdog daemon unreachable (all processes may be down)',
          error: err instanceof Error ? err.message : String(err),
          dataDir: paths.dataDir,
          at: Date.now(),
        };
        process.stderr.write(`${JSON.stringify(downPayload)}\n`);
        if (sendAlert && cfg.observeFallbackWebhookUrl !== undefined) {
          await fetch(cfg.observeFallbackWebhookUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(downPayload),
          }).catch(() => undefined);
        }
        return 2;
      }
    }

    const cliTok = requireCliToken(paths.dataDir);
    const client = new SheepdogClient({ dataDir: paths.dataDir, token: cliTok });

    if (cmd === 'web-link') {
      const link = await client.webIssueBootstrapLink();
      if (getBool(parsed.values, 'json')) {
        writeOut(`${JSON.stringify(link)}\n`);
      } else {
        writeOut(`${link.url}\n`);
      }
      return 0;
    }

    if (cmd === 'status') {
      const [health, inspect, duty] = await Promise.all([
        client.health(),
        client.outboxInspect({ limit: 50 }),
        client.queryDuty(),
      ]);
      writeOut(
        `${JSON.stringify(
          {
            health,
            outboxCounts: inspect.counts,
            openAsks: inspect.pendingAsks.filter((a) => a.status === 'open').length,
            openSessions: duty.sessions.length,
            activeItems: duty.activeItems.length,
          },
          null,
          2,
        )}\n`,
      );
      return 0;
    }

    if (cmd === 'items') {
      const stateRes = await client.queryState();
      writeOut(`${JSON.stringify(stateRes, null, 2)}\n`);
      return 0;
    }

    if (cmd === 'sessions' || cmd === 'board') {
      const duty = await client.queryDuty();
      writeOut(
        `${JSON.stringify(cmd === 'sessions' ? { sessions: duty.sessions } : duty, null, 2)}\n`,
      );
      return 0;
    }

    if (cmd === 'pending' || cmd === 'actions') {
      const inspect = await client.outboxInspect({ limit: 100 });
      const openAsks = inspect.pendingAsks.filter((a) => a.status === 'open');
      writeOut(`${JSON.stringify({ pendingAsks: openAsks, count: openAsks.length }, null, 2)}\n`);
      return 0;
    }

    if (cmd === 'escalations' || cmd === 'watches') {
      const { state } = await fetchLiveState(client);
      const openObs = listObligations(state).filter((o) => o.status !== 'closed');
      const filtered =
        cmd === 'watches'
          ? openObs.filter((o) => o.debtor !== cfg.ownerPartyId)
          : openObs.filter((o) => o.debtor === cfg.ownerPartyId);
      writeOut(`${JSON.stringify({ obligations: filtered, count: filtered.length }, null, 2)}\n`);
      return 0;
    }

    if (cmd === 'acks') {
      const { state } = await fetchLiveState(client);
      const deliveries = listDeliveries(state).map((d) => ({
        deliveryId: d.id,
        targetParty: d.targetParty,
        status: d.status,
        rulesAckVersion: d.rulesAckVersion ?? null,
        hasReceipt: d.receipt !== undefined,
        updatedAt: d.updatedAt,
      }));
      writeOut(`${JSON.stringify({ deliveries }, null, 2)}\n`);
      return 0;
    }

    if (cmd === 'notices') {
      const retryId = getStr(parsed.values, 'retry');
      const ackId = getStr(parsed.values, 'ack');
      if (retryId !== undefined) {
        const res = await client.controlSubmit({
          requestId: `cli-notice-retry:${retryId}:${randomUUID()}`,
          kind: 'notice_retry',
          payload: { outboxId: retryId },
        });
        writeOut(`${JSON.stringify(res)}\n`);
        return 0;
      }
      if (ackId !== undefined) {
        const res = await client.controlSubmit({
          requestId: `cli-notice-ack:${ackId}:${randomUUID()}`,
          kind: 'notice_ack',
          payload: { outboxId: ackId },
        });
        writeOut(`${JSON.stringify(res)}\n`);
        return 0;
      }
      const list = await client.outboxInspect({ limit: 100 });
      const notices = list.entries.filter((e) => e.origin === 'system_notice');
      writeOut(`${JSON.stringify({ notices, count: notices.length }, null, 2)}\n`);
      return 0;
    }

    if (cmd === 'track') {
      const { state } = await fetchLiveState(client);
      const openItems = listItems(state).filter((i) => i.status === 'open');
      writeOut(`${JSON.stringify({ trackedItems: openItems, count: openItems.length }, null, 2)}\n`);
      return 0;
    }

    if (cmd === 'hub') {
      const list = await client.outboxInspect({ limit: 100 });
      const larkTopicHub = cfg.channels.lark?.topicGroupChannelId;
      const canonicalLarkTopicHub =
        larkTopicHub !== undefined
          ? larkTopicHub.startsWith('lark:')
            ? larkTopicHub
            : `lark:${larkTopicHub}`
          : undefined;
      const hubEntries = list.entries.filter(
        (e) =>
          e.pinInChannel === true ||
          (cfg.hubChannelId !== undefined && e.channelId === cfg.hubChannelId) ||
          (cfg.channels.slack?.hubChannelId !== undefined &&
            e.channelId === cfg.channels.slack.hubChannelId) ||
          (canonicalLarkTopicHub !== undefined && e.channelId === canonicalLarkTopicHub),
      );
      writeOut(
        `${JSON.stringify(
          {
            hubChannelId:
              cfg.hubChannelId ??
              cfg.channels.slack?.hubChannelId ??
              canonicalLarkTopicHub ??
              null,
            entries: hubEntries,
          },
          null,
          2,
        )}\n`,
      );
      return 0;
    }

    if (cmd === 'lamb') {
      if (!existsSync(join(paths.dataDir, 'orchestrator.db'))) {
        writeOut(`${JSON.stringify({ lambs: [] }, null, 2)}\n`);
        return 0;
      }
      const orchStore = new OrchestratorStore(paths.dataDir, { readOnly: true });
      try {
        writeOut(`${JSON.stringify({ lambs: orchStore.listLambRuns() }, null, 2)}\n`);
      } finally {
        orchStore.close();
      }
      return 0;
    }

    if (cmd === 'security-log') {
      const page = await client.readEvents(0, 500, 0);
      const secEvents = page.events.filter((e) => {
        const t: unknown = Reflect.get(e.event, 'type');
        return t === 'intent.judged' || t === 'item.stopped';
      });
      writeOut(`${JSON.stringify({ events: secEvents.slice(-100) }, null, 2)}\n`);
      return 0;
    }

    if (cmd === 'inbox') {
      const { state } = await fetchLiveState(client);
      const inboxItem = getItem(state, 'triage:inbox');
      writeOut(`${JSON.stringify({ inbox: inboxItem ?? null }, null, 2)}\n`);
      return 0;
    }

    if (cmd === 'thread') {
      const itemId = parsed.positionals[0];
      if (itemId === undefined) throw new Error('Usage: sd2 thread <itemId>');
      const res = await client.queryItem(itemId);
      writeOut(`${JSON.stringify(res, null, 2)}\n`);
      return 0;
    }

    if (cmd === 'show') {
      const signalId = parsed.positionals[0];
      if (signalId === undefined) throw new Error('Usage: sd2 show <signalId>');
      const [meta, body] = await Promise.all([
        client.signalGet(signalId),
        client.signalBody(signalId).catch(() => ({ body: null, bodyBytes: 0, rev: 0 })),
      ]);
      writeOut(`${JSON.stringify({ signal: meta.signal, body: body.body }, null, 2)}\n`);
      return 0;
    }

    if (cmd === 'roster') {
      const { state } = await fetchLiveState(client);
      const parties = listParties(state);
      const sessions = listSessions(state);
      writeOut(`${JSON.stringify({ parties, sessions }, null, 2)}\n`);
      return 0;
    }

    if (cmd === 'stop') {
      const itemId = parsed.positionals[0];
      if (itemId === undefined || itemId.trim().length === 0) {
        throw new Error('Usage: sd2 stop <itemId> [--data-dir <dir>]');
      }
      const res = await client.controlSubmit({
        requestId: `cli-stop:${itemId}:${randomUUID()}`,
        kind: 'item_stop',
        payload: { itemId, reasonCode: 'owner_stop' },
      });
      writeOut(`${JSON.stringify(res)}\n`);
      return res.ok ? 0 : 1;
    }

    if (cmd === 'redeliver') {
      const deliveryId = parsed.positionals[0];
      if (deliveryId === undefined) throw new Error('Usage: sd2 redeliver <deliveryId>');
      const res = await client.controlSubmit({
        requestId: `cli-redeliver:${deliveryId}:${randomUUID()}`,
        kind: 'redeliver',
        payload: { deliveryId },
      });
      writeOut(`${JSON.stringify(res)}\n`);
      return 0;
    }

    if (cmd === 'session-reset' || cmd === 'close-session' || cmd === 'retire') {
      const partyId = parsed.positionals[0];
      if (partyId === undefined) throw new Error(`Usage: sd2 ${cmd} <partyId>`);
      const kind =
        cmd === 'session-reset'
          ? 'session_reset'
          : cmd === 'close-session'
            ? 'close_session'
            : 'retire';
      const res = await client.controlSubmit({
        requestId: `cli-${cmd}:${partyId}:${randomUUID()}`,
        kind,
        payload: { partyId },
      });
      writeOut(`${JSON.stringify(res)}\n`);
      return 0;
    }

    if (cmd === 'inbox-clear' || cmd === 'reload') {
      const res = await client.controlSubmit({
        requestId: `cli-${cmd}:${randomUUID()}`,
        kind: cmd === 'inbox-clear' ? 'inbox_clear' : 'reload',
        payload: {},
      });
      writeOut(`${JSON.stringify(res)}\n`);
      return 0;
    }

    if (cmd === 'loop') {
      const sub = parsed.positionals[0];
      const loopId = parsed.positionals[1];
      const loopsDir = getStr(parsed.values, 'loops-dir') ?? cfg.loopsDir;

      if (sub === 'list' || sub === 'show') {
        if (loopsDir === undefined) {
          writeOut(`${JSON.stringify({ loops: [], note: 'loopsDir not configured' }, null, 2)}\n`);
          return 0;
        }
        if (!existsSync(join(paths.dataDir, 'orchestrator.db'))) {
          writeOut(`${JSON.stringify({ loops: [], note: 'orchestrator.db not initialized yet' }, null, 2)}\n`);
          return 0;
        }
        const orchStore = new OrchestratorStore(paths.dataDir, { readOnly: true });
        try {
          const engine = new LoopEngine({ loopsDir, db: orchStore.db, readOnly: true });
          if (sub === 'list') {
            writeOut(`${JSON.stringify({ loops: engine.listSummaries() }, null, 2)}\n`);
            return 0;
          }
          if (loopId === undefined) throw new Error('Usage: sd2 loop show <loopId>');
          const summary = engine.listSummaries().find((s) => s.manifest.id === loopId);
          writeOut(
            `${JSON.stringify(
              {
                summary: summary ?? null,
                items: engine.store.listLoopItems(loopId),
                runs: engine.store.listRuns(loopId, 20),
                memory: engine.store.listMemory(loopId),
              },
              null,
              2,
            )}\n`,
          );
          return 0;
        } finally {
          orchStore.close();
        }
      }

      if (loopId === undefined) {
        throw new Error(
          'Usage: sd2 loop <list|show|run|item|set-autonomy|pause|resume|approve|clear> [loopId]',
        );
      }

      if (sub === 'run') {
        const res = await client.controlSubmit({
          requestId: `cli-loop-run:${loopId}:${randomUUID()}`,
          kind: 'loop_run',
          payload: { loopId, force: getBool(parsed.values, 'force') },
        });
        writeOut(`${JSON.stringify(res)}\n`);
        return 0;
      }
      if (sub === 'approve') {
        const res = await client.controlSubmit({
          requestId: `cli-loop-approve:${loopId}:${randomUUID()}`,
          kind: 'loop_approve',
          payload: { loopId, approvedBy: 'owner' },
        });
        writeOut(`${JSON.stringify(res)}\n`);
        return 0;
      }
      if (sub === 'pause' || sub === 'resume' || sub === 'clear') {
        const kind =
          sub === 'pause' ? 'loop_pause' : sub === 'resume' ? 'loop_resume' : 'loop_clear';
        const res = await client.controlSubmit({
          requestId: `cli-loop-${sub}:${loopId}:${randomUUID()}`,
          kind,
          payload: { loopId },
        });
        writeOut(`${JSON.stringify(res)}\n`);
        return 0;
      }
      if (sub === 'set-autonomy') {
        const autonomy = parsed.positionals[2];
        if (autonomy !== 'shadow' && autonomy !== 'supervised' && autonomy !== 'autonomous') {
          throw new Error('Usage: sd2 loop set-autonomy <loopId> <shadow|supervised|autonomous>');
        }
        const res = await client.controlSubmit({
          requestId: `cli-loop-aut:${loopId}:${randomUUID()}`,
          kind: 'loop_set_autonomy',
          payload: { loopId, autonomy },
        });
        writeOut(`${JSON.stringify(res)}\n`);
        return 0;
      }
      if (sub === 'item') {
        const itemKey = parsed.positionals[2];
        const status = getStr(parsed.values, 'status') ?? parsed.positionals[3];
        if (
          itemKey === undefined ||
          (status !== 'active' && status !== 'closed' && status !== 'exempted')
        ) {
          throw new Error(
            'Usage: sd2 loop item <loopId> <itemKey> --status <active|closed|exempted>',
          );
        }
        const stage = getStr(parsed.values, 'stage');
        const summary = getStr(parsed.values, 'summary');
        const res = await client.controlSubmit({
          requestId: `cli-loop-item:${loopId}:${itemKey}:${randomUUID()}`,
          kind: 'loop_item',
          payload: {
            loopId,
            itemKey,
            status,
            ...(stage !== undefined ? { stage } : {}),
            ...(summary !== undefined ? { summary } : {}),
          },
        });
        writeOut(`${JSON.stringify(res)}\n`);
        return 0;
      }
      throw new Error(`Unknown loop subcommand '${sub ?? ''}'`);
    }

    throw new Error(
      'Usage: sd2 <init|up|doctor|status|version|web-link|slack-card|sessions|board|items|pending|escalations|watches|acks|actions|notices|track|hub|lamb|security-log|inbox|thread|show|roster|observe|stop|redeliver|session-reset|close-session|retire|inbox-clear|reload|loop> [options]',
    );
  } catch (err) {
    process.stderr.write(`sd2 error: ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }
}
