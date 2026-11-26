import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { z } from 'zod';

const EnvRefSchema = z
  .string()
  .regex(/^env:[A-Z][A-Z0-9_]{1,63}$/, 'Secret references must use env:VAR_NAME (never raw tokens)');

export const CliConfigSchema = z
  .object({
    version: z.literal(1),
    ownerPartyId: z.string().min(1).default('owner'),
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
            appTokenRef: EnvRefSchema.default('env:SHEEPDOG2_SLACK_APP_TOKEN'),
            signingSecretRef: EnvRefSchema.optional(),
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
