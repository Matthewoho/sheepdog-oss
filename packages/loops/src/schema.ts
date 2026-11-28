import { z } from 'zod';

export const MAX_PROBE_STDOUT_BYTES = 1024 * 1024; // 1 MiB
export const DEFAULT_PROBE_TIMEOUT_MS = 30_000;
export const MAX_PROBE_TIMEOUT_MS = 300_000;

export const FORBIDDEN_LOOP_SECRET_RE =
  /^(SHEEPDOG2_|SHEEPDOG_|SLACK_|LARK_|FEISHU_|TELEGRAM_|SD2_)/i;

const FORBIDDEN_PLAIN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export const PlainJsonMapSchema = z.unknown().transform((val, ctx): Record<string, unknown> => {
  if (val === null || typeof val !== 'object' || Array.isArray(val)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Expected a plain JSON object',
    });
    return z.NEVER;
  }
  const proto: unknown = Object.getPrototypeOf(val);
  if (proto !== Object.prototype && proto !== null) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Expected a plain JSON object',
    });
    return z.NEVER;
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(val)) {
    if (FORBIDDEN_PLAIN_KEYS.has(k)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Forbidden object key '${k}'`,
        path: [k],
      });
      return z.NEVER;
    }
    Object.defineProperty(out, k, {
      value: v,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return out;
});

export const LoopIdSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9_-]{0,63}$/, 'Loop id must be lowercase slug [a-z0-9_-]');

export const LoopAutonomySchema = z.enum(['shadow', 'supervised', 'autonomous']);
export type LoopAutonomy = z.infer<typeof LoopAutonomySchema>;

export const LoopInputKindSchema = z.enum([
  'signals',
  'items',
  'obligations',
  'sessions',
  'loop_items',
  'loop_memory',
]);
export type LoopInputKind = z.infer<typeof LoopInputKindSchema>;

export const LoopSecretNameSchema = z
  .string()
  .regex(/^[A-Z][A-Z0-9_]{1,63}$/, 'Secret env var name must be UPPER_SNAKE_CASE')
  .refine(
    (name) => !FORBIDDEN_LOOP_SECRET_RE.test(name),
    'Secret name uses a forbidden Sheepdog/channel credential prefix',
  );

export const ActiveHoursWindowSchema = z
  .string()
  .regex(
    /^\d{2}:\d{2}-\d{2}:\d{2}(,\s*\d{2}:\d{2}-\d{2}:\d{2})*$/,
    'activeHours must be HH:MM-HH:MM (comma-separated)',
  );

export const LoopCadenceSchema = z
  .object({
    activeMs: z.number().int().min(1_000).max(86_400_000).default(300_000),
    idleMs: z.number().int().min(1_000).max(86_400_000).default(1_800_000),
    activeHours: ActiveHoursWindowSchema.optional(),
    timezone: z.string().min(1).default('Asia/Shanghai'),
  })
  .strict();

export const LoopProbeConfigSchema = z
  .object({
    argv: z
      .array(z.string().min(1))
      .min(1, 'probe.argv must be a non-empty command array')
      .max(32)
      .refine((arr) => {
        const bin = (arr[0] ?? '').split('/').pop() ?? '';
        const isShell = bin === 'sh' || bin === 'bash' || bin === 'zsh' || bin === 'dash';
        return !(isShell && arr.includes('-c'));
      }, 'probe.argv must not invoke sh/bash/zsh -c'),
    timeoutMs: z
      .number()
      .int()
      .min(500)
      .max(MAX_PROBE_TIMEOUT_MS)
      .default(DEFAULT_PROBE_TIMEOUT_MS),
    inputs: z.array(LoopInputKindSchema).max(16).default(['loop_items', 'loop_memory']),
    secrets: z.array(LoopSecretNameSchema).max(16).default([]),
    maxStdoutBytes: z
      .number()
      .int()
      .min(1024)
      .max(MAX_PROBE_STDOUT_BYTES)
      .default(MAX_PROBE_STDOUT_BYTES),
  })
  .strict();

export const LoopLimitsSchema = z
  .object({
    maxFindingsPerRun: z.number().int().min(1).max(100).default(20),
    cooldownMs: z.number().int().min(0).max(86_400_000).default(0),
  })
  .strict();

export const LoopFrontmatterSchema = z
  .object({
    id: LoopIdSchema,
    name: z.string().min(1).max(128),
    description: z.string().max(1024).optional(),
    enabled: z.boolean().default(true),
    targetPartyId: z.string().min(1).max(128),
    autonomy: LoopAutonomySchema.default('supervised'),
    cadence: LoopCadenceSchema.default({
      activeMs: 300_000,
      idleMs: 1_800_000,
      timezone: 'Asia/Shanghai',
    }),
    probe: LoopProbeConfigSchema,
    limits: LoopLimitsSchema.default({
      maxFindingsPerRun: 20,
      cooldownMs: 0,
    }),
  })
  .strict();

export type LoopFrontmatter = z.infer<typeof LoopFrontmatterSchema>;

export interface LoadedLoopManifest {
  readonly id: string;
  readonly dirPath: string;
  readonly manifestPath: string;
  readonly frontmatter: LoopFrontmatter;
  readonly promptBody: string;
  readonly dirSha256: string;
}

export const ProbeFindingSchema = z
  .object({
    itemKey: z.string().min(1).max(256),
    title: z.string().min(1).max(256),
    severity: z.enum(['info', 'warn', 'high', 'critical']).default('info'),
    stage: z.string().min(1).max(64).optional(),
    summary: z.string().min(1).max(4000),
    nextCheckAt: z.number().int().min(0).optional(),
    metadata: PlainJsonMapSchema.optional(),
  })
  .strict();
export type ProbeFinding = z.infer<typeof ProbeFindingSchema>;

export const ProbeItemUpdateSchema = z
  .object({
    itemKey: z.string().min(1).max(256),
    status: z.enum(['active', 'closed', 'exempted']),
    stage: z.string().min(1).max(64).optional(),
    summary: z.string().max(4000).optional(),
    nextCheckAt: z.number().int().min(0).nullable().optional(),
    metadata: PlainJsonMapSchema.optional(),
  })
  .strict();
export type ProbeItemUpdate = z.infer<typeof ProbeItemUpdateSchema>;

export const ProbeMemoryWriteSchema = z
  .object({
    key: z.string().min(1).max(128),
    value: z.string().min(1).max(4000),
    category: z.enum(['lesson', 'state', 'feedback', 'exemption']).default('state'),
  })
  .strict();
export type ProbeMemoryWrite = z.infer<typeof ProbeMemoryWriteSchema>;

export const ProbeOutputV2Schema = z
  .object({
    version: z.literal(2),
    items: z.array(ProbeFindingSchema).max(200),
    itemUpdates: z.array(ProbeItemUpdateSchema).max(500).optional(),
    memoryWrites: z.array(ProbeMemoryWriteSchema).max(50).optional(),
    summary: z.string().max(2000).optional(),
  })
  .strict();
export type ProbeOutputV2 = z.infer<typeof ProbeOutputV2Schema>;

export interface ProbeSnapshotInput {
  readonly signals?: readonly Record<string, unknown>[];
  readonly items?: readonly Record<string, unknown>[];
  readonly obligations?: readonly Record<string, unknown>[];
  readonly sessions?: readonly Record<string, unknown>[];
  readonly loop_items?: readonly Record<string, unknown>[];
  readonly loop_memory?: readonly Record<string, unknown>[];
}

export interface ProbeInputV2 {
  readonly version: 2;
  readonly loopId: string;
  readonly runId: string;
  readonly now: number;
  readonly timezone: string;
  readonly state: {
    readonly lastRunAt: number | null;
    readonly consecutiveEmpty: number;
    readonly autonomy: LoopAutonomy;
  };
  readonly snapshot: ProbeSnapshotInput;
  readonly secrets: Readonly<Record<string, string>>;
}

function parseHhMmToMinutes(raw: string): number {
  const parts = raw.split(':');
  const h = Number(parts[0]);
  const m = Number(parts[1]);
  if (!Number.isSafeInteger(h) || !Number.isSafeInteger(m) || h < 0 || h > 23 || m < 0 || m > 59) {
    throw new Error(`Invalid HH:MM time '${raw}'`);
  }
  return h * 60 + m;
}

/**
 * Evaluates half-open `[start, end)` active-hours windows in the specified IANA timezone,
 * supporting cross-midnight windows (e.g., `22:00-02:00`) and DST shifts safely.
 */
export function isWithinActiveHours(
  nowMs: number,
  activeHours: string | undefined,
  timezone = 'Asia/Shanghai',
): boolean {
  if (activeHours === undefined || activeHours.trim().length === 0) {
    return true;
  }
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  const parts = formatter.formatToParts(new Date(nowMs));
  const hourStr = parts.find((p) => p.type === 'hour')?.value ?? '00';
  const minStr = parts.find((p) => p.type === 'minute')?.value ?? '00';
  const currentMin = (Number(hourStr) % 24) * 60 + Number(minStr);

  const windows = activeHours
    .split(',')
    .map((w) => w.trim())
    .filter((w) => w.length > 0);

  for (const win of windows) {
    const [startRaw, endRaw] = win.split('-');
    if (startRaw === undefined || endRaw === undefined) continue;
    const startMin = parseHhMmToMinutes(startRaw.trim());
    const endMin = parseHhMmToMinutes(endRaw.trim());
    if (startMin === endMin) {
      // Full 24h window (e.g. 00:00-00:00)
      return true;
    }
    if (startMin < endMin) {
      if (currentMin >= startMin && currentMin < endMin) {
        return true;
      }
    } else {
      // Cross-midnight half-open: [start, 1440) U [0, end)
      if (currentMin >= startMin || currentMin < endMin) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Fences untrusted probe output so prompt-injection tags cannot escape `<untrusted_probe_data>`.
 */
export function renderFencedProbePayload(
  loopId: string,
  runId: string,
  findings: readonly ProbeFinding[],
  summary?: string,
): string {
  const payload = JSON.stringify(
    {
      loopId,
      runId,
      ...(summary !== undefined ? { summary } : {}),
      findings,
    },
    null,
    2,
  );
  const escaped = payload.replace(/<\/?untrusted_probe_data\b/gi, (m) => `[escaped:${m.slice(1)}]`);
  return `<untrusted_probe_data loop="${loopId}" run="${runId}">\n${escaped}\n</untrusted_probe_data>`;
}
