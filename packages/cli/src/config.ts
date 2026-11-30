import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { STARTER_PROFILE, type CompiledProfile } from '@sheepdog/profile';
import { loadProfileWithLastGood } from '@sheepdog/profile/loader';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { z } from 'zod';

const EnvRefSchema = z
  .string()
  .regex(/^env:[A-Z][A-Z0-9_]{1,63}$/, 'Secret references must use env:VAR_NAME (never raw tokens)');

export const CliConfigSchema = z
  .object({
    version: z.literal(1),
    ownerPartyId: z.string().min(1).default('owner'),
    locale: z.enum(['en', 'zh-CN']).optional(),
    profilePath: z.string().min(1).optional(),
    loopsDir: z.string().min(1).optional(),
    lambDir: z.string().min(1).optional(),
    alertChannelId: z.string().min(1).optional(),
    hubChannelId: z.string().min(1).optional(),
    defaultOwnerNoticeChannelId: z.string().min(1).optional(),
    ownerRoutingMode: z.enum(['source_follows', 'default_only']).optional(),
    observeFallbackWebhookUrl: z.string().url().optional(),
    extraOutboundGatesModule: z.string().min(1).optional(),
    extraOutboundGatesSha256: z
      .string()
      .regex(/^[0-9a-f]{64}$/i, 'extraOutboundGatesSha256 must be a 64-character SHA-256 hex digest')
      .optional(),
    enableExternalInbound: z.boolean().optional(),
    web: z
      .object({
        enabled: z.boolean().default(true),
        port: z.number().int().min(0).max(65535).default(0),
      })
      .strict()
      .default({ enabled: true, port: 0 }),
    approvalChannels: z.array(z.string().min(1)).default(['web:control']),
    channels: z
      .object({
        slack: z
          .object({
            enabled: z.boolean().default(false),
            botTokenRef: EnvRefSchema.default('env:SHEEPDOG2_SLACK_BOT_TOKEN'),
            userTokenRef: EnvRefSchema.optional(),
            appTokenRef: EnvRefSchema.default('env:SHEEPDOG2_SLACK_APP_TOKEN'),
            signingSecretRef: EnvRefSchema.optional(),
            ownerUserId: z.string().min(1).optional(),
            hubChannelId: z.string().min(1).optional(),
            alertChannelId: z.string().min(1).optional(),
            mediaDir: z.string().min(1).optional(),
            apiBaseUrl: z.string().url().optional(),
          })
          .strict()
          .optional(),
        telegram: z
          .object({
            enabled: z.boolean().default(false),
            botTokenRef: EnvRefSchema.default('env:SHEEPDOG2_TELEGRAM_BOT_TOKEN'),
            apiBaseUrl: z.string().url().optional(),
          })
          .strict()
          .optional(),
        lark: z
          .object({
            enabled: z.boolean().default(false),
            appIdRef: EnvRefSchema.default('env:SHEEPDOG2_LARK_APP_ID'),
            appSecretRef: EnvRefSchema.default('env:SHEEPDOG2_LARK_APP_SECRET'),
            encryptKeyRef: EnvRefSchema.optional(),
            verificationTokenRef: EnvRefSchema.optional(),
            ownerOpenId: z.string().min(1).optional(),
            ownerBotDmChannelId: z.string().min(1).optional(),
            topicGroupChannelId: z.string().min(1).optional(),
            userTransport: z.enum(['lark-cli', 'disabled']).optional(),
            larkCliBinary: z.string().min(1).optional(),
            inboundMode: z.enum(['dual', 'bot_ws_only', 'user_poll_shadow']).optional(),
            shadowOutbound: z.boolean().optional(),
            pollIntervalSeconds: z.number().int().min(5).max(3600).optional(),
            overlapSeconds: z.number().int().min(0).max(3600).optional(),
            ignoreMutedChats: z.boolean().optional(),
            replySuffix: z.string().optional(),
            mediaMaxBytes: z.number().int().min(1024).max(100 * 1024 * 1024).optional(),
            apiBaseUrl: z.string().url().optional(),
          })
          .strict()
          .optional(),
      })
      .strict()
      .default({}),
  })
  .strict();

export type CliConfig = z.infer<typeof CliConfigSchema>;

export const LARK_CHANNEL_DEFAULTS = {
  userTransport: 'disabled',
  larkCliBinary: 'lark-cli',
  inboundMode: 'bot_ws_only',
  shadowOutbound: false,
  pollIntervalSeconds: 25,
  overlapSeconds: 180,
  ignoreMutedChats: true,
  mediaMaxBytes: 20 * 1024 * 1024,
} as const;

export const DEFAULT_CLI_CONFIG: CliConfig = {
  version: 1,
  ownerPartyId: 'owner',
  web: {
    enabled: true,
    port: 0,
  },
  approvalChannels: ['web:control'],
  channels: {
    slack: {
      enabled: false,
      botTokenRef: 'env:SHEEPDOG2_SLACK_BOT_TOKEN',
      appTokenRef: 'env:SHEEPDOG2_SLACK_APP_TOKEN',
    },
    telegram: {
      enabled: false,
      botTokenRef: 'env:SHEEPDOG2_TELEGRAM_BOT_TOKEN',
    },
    lark: {
      enabled: false,
      appIdRef: 'env:SHEEPDOG2_LARK_APP_ID',
      appSecretRef: 'env:SHEEPDOG2_LARK_APP_SECRET',
    },
  },
};

export interface ResolvedCliPaths {
  readonly configDir: string;
  readonly dataDir: string;
  readonly configPath: string;
}

const RAW_SECRET_PATTERNS: readonly RegExp[] = [
  /xox[baprs]-[A-Za-z0-9-]{10,}/,
  /xapp-[0-9]+-[A-Za-z0-9-]+/,
  /\b\d{6,}:[A-Za-z0-9_-]{20,}\b/,
  /\bcli_[a-f0-9]{12,}\b/i,
];

function resolvePathForV1Check(rawPath: string): string {
  const abs = resolve(rawPath);
  if (existsSync(abs)) {
    try {
      return realpathSync(abs);
    } catch {
      return abs;
    }
  }
  // Walk up to deepest existing ancestor so symlinks inside parent dirs are resolved
  let cur = dirname(abs);
  let suffix = abs.slice(cur.length);
  while (cur !== dirname(cur)) {
    if (existsSync(cur)) {
      try {
        return resolve(realpathSync(cur), suffix.replace(/^\/+/, ''));
      } catch {
        return abs;
      }
    }
    const next = dirname(cur);
    suffix = `${cur.slice(next.length)}${suffix}`;
    cur = next;
  }
  return abs;
}

/**
 * Refuses live v1 default directories (`~/.config/sheepdog`, `~/.local/state/sheepdog`),
 * resolving symlinks and applying case-insensitive matching on macOS/Windows (Spec 006 §1.1 / E7).
 */
export function assertNotLiveV1Path(dirPath: string, home: string = homedir()): void {
  const ci = process.platform === 'darwin' || process.platform === 'win32';
  const norm = (p: string): string => (ci ? p.toLowerCase() : p);
  const abs = norm(resolvePathForV1Check(dirPath));
  const v1Config = norm(resolvePathForV1Check(join(home, '.config', 'sheepdog')));
  const v1State = norm(resolvePathForV1Check(join(home, '.local', 'state', 'sheepdog')));
  if (
    abs === v1Config ||
    abs.startsWith(`${v1Config}/`) ||
    abs === v1State ||
    abs.startsWith(`${v1State}/`)
  ) {
    throw new Error(
      `Refused path '${resolve(dirPath)}': overlaps with live Sheepdog v1 directory. Use ~/.config/sheepdog2 and ~/.local/share/sheepdog2 or an isolated temp directory.`,
    );
  }
}

export function resolveCliPaths(opts?: {
  readonly configDir?: string;
  readonly dataDir?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly home?: string;
}): ResolvedCliPaths {
  const env = opts?.env ?? process.env;
  const home = opts?.home ?? homedir();
  const xdgConfig = env.XDG_CONFIG_HOME ?? join(home, '.config');
  const xdgData = env.XDG_DATA_HOME ?? join(home, '.local', 'share');

  const configDir = resolve(opts?.configDir ?? env.SHEEPDOG2_CONFIG_DIR ?? join(xdgConfig, 'sheepdog2'));
  const dataDir = resolve(opts?.dataDir ?? env.SHEEPDOG2_DATA_DIR ?? join(xdgData, 'sheepdog2'));

  assertNotLiveV1Path(configDir, home);
  assertNotLiveV1Path(dataDir, home);

  return {
    configDir,
    dataDir,
    configPath: join(configDir, 'config.yaml'),
  };
}

export function ensureDir0700(dirPath: string): void {
  mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  const st = statSync(dirPath);
  if ((st.mode & 0o777) !== 0o700) {
    chmodSync(dirPath, 0o700);
  }
}

export function writeCliConfig(configPath: string, config: CliConfig): void {
  const checked = CliConfigSchema.parse(config);
  const yamlText = `# Sheepdog 2.0 CLI configuration (secrets must use env:VAR_NAME references only)\n${stringifyYaml(checked)}`;
  writeFileSync(configPath, yamlText, { encoding: 'utf8', mode: 0o600 });
  chmodSync(configPath, 0o600);
}

export function loadCliConfig(configPath: string): CliConfig {
  if (!existsSync(configPath)) {
    return DEFAULT_CLI_CONFIG;
  }
  const rawText = readFileSync(configPath, 'utf8');
  const parsedYaml: unknown = parseYaml(rawText);
  return CliConfigSchema.parse(parsedYaml);
}

export function detectRawSecretsInConfigFile(configPath: string): readonly string[] {
  if (!existsSync(configPath)) return [];
  const rawText = readFileSync(configPath, 'utf8');
  const hits: string[] = [];
  for (const pat of RAW_SECRET_PATTERNS) {
    if (pat.test(rawText)) {
      hits.push(pat.source);
    }
  }
  return hits;
}

const SCRUBBED_ENV_PREFIXES: readonly string[] = [
  'SLACK_',
  'LARK_',
  'FEISHU_',
  'TELEGRAM_',
  'SHEEPDOG2_SLACK_',
  'SHEEPDOG2_LARK_',
  'SHEEPDOG2_TELEGRAM_',
  'SHEEPDOG_CHANNEL_',
];

/**
 * Scrubs all platform channel credentials from the environment passed to `sd2d`
 * so the single-writer daemon and any managed subprocess never inherit external chat secrets (Spec 006 §3.8).
 */
export function resolveConfiguredProfilePath(
  configDir: string,
  rawProfilePath: string | undefined,
): string | undefined {
  if (rawProfilePath === undefined) return undefined;
  const trimmed = rawProfilePath.trim();
  if (trimmed.length === 0) return undefined;
  return isAbsolute(trimmed) ? resolve(trimmed) : resolve(configDir, trimmed);
}

/**
 * Loads the configured YAML/JSON profile (failing closed if an explicit `profilePath` cannot compile
 * and has no `last_good` snapshot), or returns the built-in `STARTER_PROFILE` when none is configured.
 */
export function loadConfiguredProfile(options: {
  readonly profilePath?: string;
  readonly stateDir: string;
}): CompiledProfile {
  if (options.profilePath === undefined) {
    return STARTER_PROFILE;
  }
  const res = loadProfileWithLastGood({
    profileFile: options.profilePath,
    stateDir: options.stateDir,
  });
  if (!res.ok) {
    throw new Error(`Failed to load profile '${options.profilePath}': ${res.errorMessage}`);
  }
  return res.profile;
}

/**
 * Validates a profile file strictly read-only without mutating `dataDir` (used by `sd2 doctor`).
 */
export function validateProfileFileReadOnly(
  profilePath: string,
): { readonly ok: true; readonly profile: CompiledProfile } | { readonly ok: false; readonly error: string } {
  const scratchDir = mkdtempSync(join(tmpdir(), 'sd2-doctor-profile-'));
  try {
    const res = loadProfileWithLastGood({
      profileFile: profilePath,
      stateDir: scratchDir,
    });
    if (!res.ok) {
      return { ok: false, error: res.errorMessage };
    }
    return { ok: true, profile: res.profile };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  } finally {
    rmSync(scratchDir, { recursive: true, force: true });
  }
}

/**
 * Derives internal Slack user IDs directly from non-external profile parties (Single Source of Truth).
 */
export function extractInternalSlackUserIds(profile: CompiledProfile): readonly string[] {
  const ids = new Set<string>();
  for (const party of profile.data.lexicon.parties) {
    if (party.kind === 'external') continue;
    for (const binding of party.senderRefs ?? []) {
      if (binding.source === 'slack' && /^[UW][A-Z0-9]{4,32}$/.test(binding.ref)) {
        ids.add(binding.ref);
      }
    }
  }
  return Array.from(ids).sort();
}

export function buildScrubbedDaemonEnv(
  sourceEnv: Readonly<Record<string, string | undefined>> = process.env,
): Record<string, string> {
  const clean: Record<string, string> = {};
  for (const key of Object.keys(sourceEnv)) {
    const val = sourceEnv[key];
    if (val === undefined) continue;
    const upper = key.toUpperCase();
    const isChannelSecret = SCRUBBED_ENV_PREFIXES.some((pfx) => upper.startsWith(pfx));
    if (isChannelSecret) continue;
    clean[key] = val;
  }
  return clean;
}

const CHANNEL_ENV_KEY_RE = /^[A-Z][A-Z0-9_]{1,63}$/;

export function isAllowedChannelEnvKey(key: string): boolean {
  return (
    CHANNEL_ENV_KEY_RE.test(key) &&
    SCRUBBED_ENV_PREFIXES.some((pfx) => key.startsWith(pfx))
  );
}

/**
 * Loads an optional `0600` regular channel-secret env file (e.g. `<configDir>/slack.env`).
 * - Rejects symlinks, non-regular files, group/other-readable permissions, and any non-channel keys
 *   (prevents `PATH` / `NODE_OPTIONS` / `DYLD_*` injection into `sd2-channels`).
 * - NEVER leaks secret values in error messages.
 */
export function parseChannelSecretEnvFile(envPath: string): Record<string, string> {
  const st = lstatSync(envPath);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`Refused channel env file '${envPath}': must be a regular non-symlink file`);
  }
  if (process.platform !== 'win32' && (st.mode & 0o077) !== 0) {
    const modeOctal = (st.mode & 0o777).toString(8).padStart(4, '0');
    throw new Error(
      `Refused insecure channel env file '${envPath}': mode ${modeOctal} exposes secrets to group/other (expected 0600)`,
    );
  }
  const raw = readFileSync(envPath, 'utf8');
  const out: Record<string, string> = {};
  const lines = raw.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = (lines[i] ?? '').trim();
    if (line.length === 0 || line.startsWith('#')) continue;
    const body = line.startsWith('export ') ? line.slice(7).trim() : line;
    const eq = body.indexOf('=');
    if (eq <= 0) {
      throw new Error(`Invalid syntax at ${envPath}:${String(i + 1)}: expected KEY=VALUE`);
    }
    const key = body.slice(0, eq).trim();
    if (!isAllowedChannelEnvKey(key)) {
      throw new Error(
        `Refused disallowed key '${key}' at ${envPath}:${String(i + 1)}: only channel credential variables are permitted`,
      );
    }
    let val = body.slice(eq + 1).trim();
    if (
      val.length >= 2 &&
      ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'")))
    ) {
      val = val.slice(1, -1);
    }
    if (val.length > 0) {
      out[key] = val;
    }
  }
  return out;
}

export function getChannelEnvFilePath(configDir: string): string {
  return join(configDir, 'slack.env');
}

export function getLarkEnvFilePath(configDir: string): string {
  return join(configDir, 'lark.env');
}

function isEnoentError(err: unknown): boolean {
  if (err === null || typeof err !== 'object') return false;
  return Reflect.get(err, 'code') === 'ENOENT';
}

/**
 * Builds the environment passed EXCLUSIVELY to `sd2-channels` (`sd2d` and `sd2-orchestrator`
 * always receive `buildScrubbedDaemonEnv`). Loads `<configDir>/slack.env` and `<configDir>/lark.env`
 * when present without overriding explicitly set process environment variables.
 */
export function buildChannelsWorkerEnv(
  configDir: string | undefined,
  baseEnv: Readonly<Record<string, string | undefined>> = process.env,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of Object.keys(baseEnv)) {
    const val = baseEnv[key];
    if (val !== undefined) {
      out[key] = val;
    }
  }
  if (configDir !== undefined) {
    for (const envPath of [getChannelEnvFilePath(configDir), getLarkEnvFilePath(configDir)]) {
      let loaded: Record<string, string> | null = null;
      try {
        loaded = parseChannelSecretEnvFile(envPath);
      } catch (err) {
        if (!isEnoentError(err)) {
          throw err;
        }
      }
      if (loaded !== null) {
        for (const key of Object.keys(loaded)) {
          const val = loaded[key];
          const existing = out[key];
          if (val !== undefined && (existing === undefined || existing.trim().length === 0)) {
            out[key] = val;
          }
        }
      }
    }
  }
  return out;
}
