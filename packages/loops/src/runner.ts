import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { killProcessGroup, spawnInProcessGroup } from '@sheepdog/process-utils';
import { discoverLoopManifests, loadLoopManifestFromDir } from './hash.js';
import {
  FORBIDDEN_LOOP_SECRET_RE,
  MAX_PROBE_STDOUT_BYTES,
  ProbeOutputV2Schema,
  isWithinActiveHours,
  renderFencedProbePayload,
  type LoadedLoopManifest,
  type LoopAutonomy,
  type LoopInputKind,
  type ProbeFinding,
  type ProbeInputV2,
  type ProbeOutputV2,
  type ProbeSnapshotInput,
} from './schema.js';
import { LoopStore, type LoopStateRow } from './store.js';

const SAFE_PROBE_ENV_KEYS = new Set([
  'PATH',
  'HOME',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TZ',
  'TMPDIR',
  'USER',
  'VIRTUAL_ENV',
]);

export interface LoopProbeExecutionResult {
  readonly ok: boolean;
  readonly output?: ProbeOutputV2;
  readonly error?: string;
  readonly timedOut?: boolean;
  readonly stdoutExceeded?: boolean;
  readonly exitCode?: number | null;
}

export interface LoopRunOutcome {
  readonly runId: string;
  readonly loopId: string;
  readonly status: 'empty' | 'dispatched' | 'shadow' | 'error' | 'skipped_paused' | 'skipped_hours';
  readonly findings: readonly ProbeFinding[];
  readonly fencedPayload?: string;
  readonly summary?: string;
  readonly error?: string;
}

export interface LoopEngineHooks {
  readonly buildSnapshot?: (
    loopId: string,
    requestedInputs: readonly LoopInputKind[],
  ) => Promise<ProbeSnapshotInput>;
  readonly onHashDrift?: (
    manifest: LoadedLoopManifest,
    reason: 'unapproved' | 'hash_drift',
    expectedHash: string | null,
  ) => Promise<void>;
  readonly onFindings?: (args: {
    readonly manifest: LoadedLoopManifest;
    readonly runId: string;
    readonly autonomy: LoopAutonomy;
    readonly findings: readonly ProbeFinding[];
    readonly fencedPayload: string;
    readonly summary?: string;
  }) => Promise<void>;
}

export interface LoopEngineOptions {
  readonly loopsDir: string;
  readonly db: DatabaseSync;
  readonly readOnly?: boolean;
  readonly secretEnv?: Readonly<Record<string, string | undefined>>;
  readonly clock?: () => number;
  readonly hooks?: LoopEngineHooks;
}

function buildScrubbedProbeEnv(
  sourceEnv: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const out: Record<string, string> = {
    PYTHONDONTWRITEBYTECODE: '1',
  };
  for (const key of SAFE_PROBE_ENV_KEYS) {
    const val = sourceEnv[key];
    if (val !== undefined) {
      out[key] = val;
    }
  }
  return out;
}

function collectApprovedSecrets(
  secretNames: readonly string[],
  sourceEnv: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of secretNames) {
    if (FORBIDDEN_LOOP_SECRET_RE.test(name)) {
      throw new Error(`Refused forbidden loop secret '${name}'`);
    }
    const val = sourceEnv[name];
    if (val !== undefined) {
      out[name] = val;
    }
  }
  return out;
}

/**
 * Executes a Probe Contract v2 binary/script via `argv` array (ZERO `sh -c`):
 * - Feeds JSON snapshot + whitelisted secrets over stdin
 * - Caps stdout strictly at `maxStdoutBytes` (<= 1 MiB)
 * - Kills entire process group and immediately destroys stdio pipes on timeout/overflow so
 *   grandchild processes holding inherited stdout open can NEVER hang the caller!
 * - Strictly validates stdout against `.strict()` `ProbeOutputV2Schema`
 */
export async function executeProbeContractV2(options: {
  readonly manifest: LoadedLoopManifest;
  readonly input: ProbeInputV2;
  readonly sourceEnv?: Readonly<Record<string, string | undefined>>;
}): Promise<LoopProbeExecutionResult> {
  const { manifest, input } = options;
  const argv = manifest.frontmatter.probe.argv;
  const command = argv[0];
  if (command === undefined) {
    return { ok: false, error: 'Empty probe.argv' };
  }
  const timeoutMs = manifest.frontmatter.probe.timeoutMs;
  const maxStdoutBytes = Math.min(
    manifest.frontmatter.probe.maxStdoutBytes,
    MAX_PROBE_STDOUT_BYTES,
  );
  const env = buildScrubbedProbeEnv(options.sourceEnv ?? process.env);

  const spawned = spawnInProcessGroup(command, argv.slice(1), {
    cwd: manifest.dirPath,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const child = spawned.child;

  return new Promise<LoopProbeExecutionResult>((resolveResult) => {
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;
    let aborting = false;
    let timedOut = false;
    let stdoutExceeded = false;

    const finish = (res: LoopProbeExecutionResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveResult(res);
    };

    const abortRun = (reason: 'timeout' | 'stdout_overflow'): void => {
      if (settled || aborting) return;
      aborting = true;
      if (reason === 'timeout') timedOut = true;
      if (reason === 'stdout_overflow') stdoutExceeded = true;
      clearTimeout(timer);
      void killProcessGroup(spawned.pgid, 1_500, child).finally(() => {
        finish({
          ok: false,
          timedOut,
          stdoutExceeded,
          error:
            reason === 'timeout'
              ? `Probe timed out after ${String(timeoutMs)}ms (process group killed)`
              : `Probe stdout exceeded limit (${String(maxStdoutBytes)} bytes)`,
        });
      });
    };

    const timer = setTimeout(() => {
      abortRun('timeout');
    }, timeoutMs);
    timer.unref();

    child.stdout?.on('data', (chunk: Buffer) => {
      if (settled || aborting) return;
      stdoutBytes += chunk.byteLength;
      if (stdoutBytes > maxStdoutBytes) {
        abortRun('stdout_overflow');
        return;
      }
      stdoutChunks.push(chunk);
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderrBytes < 16_384) {
        stderrChunks.push(chunk);
        stderrBytes += chunk.byteLength;
      }
    });

    child.once('error', (err: Error) => {
      finish({ ok: false, error: `Probe spawn failed: ${err.message}` });
    });

    child.once('close', (code) => {
      if (settled || aborting || timedOut || stdoutExceeded) return;
      const stderrText = Buffer.concat(stderrChunks).toString('utf8').trim();
      if (code !== 0) {
        finish({
          ok: false,
          exitCode: code,
          error: `Probe exited with code ${String(code)}${stderrText.length > 0 ? `: ${stderrText.slice(0, 500)}` : ''}`,
        });
        return;
      }
      const stdoutText = Buffer.concat(stdoutChunks).toString('utf8').trim();
      if (stdoutText.length === 0) {
        finish({ ok: false, exitCode: code, error: 'Probe returned empty stdout (expected ProbeOutputV2 JSON)' });
        return;
      }
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(stdoutText);
      } catch (err) {
        finish({
          ok: false,
          exitCode: code,
          error: `Probe stdout is not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
        });
        return;
      }
      const validated = ProbeOutputV2Schema.safeParse(parsedJson);
      if (!validated.success) {
        const first = validated.error.issues[0];
        finish({
          ok: false,
          exitCode: code,
          error: `ProbeOutputV2 schema violation at '${first?.path.join('.') ?? ''}': ${first?.message ?? 'invalid'}`,
        });
        return;
      }
      finish({ ok: true, output: validated.data, exitCode: code });
    });

    try {
      child.stdin?.on('error', () => undefined);
      child.stdin?.end(`${JSON.stringify(input)}\n`, 'utf8');
    } catch {
      // ignore broken pipe if probe exited before reading stdin
    }
  });
}

export class LoopEngine {
  readonly store: LoopStore;
  private readonly loopsDir: string;
  private readonly secretEnv: Readonly<Record<string, string | undefined>>;
  private readonly clock: () => number;
  private readonly hooks: LoopEngineHooks;

  constructor(options: LoopEngineOptions) {
    this.loopsDir = options.loopsDir;
    this.store = new LoopStore(options.db, { ...(options.readOnly === true ? { readOnly: true } : {}) });
    this.secretEnv = options.secretEnv ?? process.env;
    this.clock = options.clock ?? (() => Date.now());
    this.hooks = options.hooks ?? {};
  }

  discover(): {
    readonly manifests: readonly LoadedLoopManifest[];
    readonly errors: readonly { readonly dirName: string; readonly error: string }[];
  } {
    const res = discoverLoopManifests(this.loopsDir);
    if (!this.store.readOnly) {
      const now = this.clock();
      for (const m of res.manifests) {
        this.store.ensureLoopState(m.id, m.frontmatter.autonomy, now);
      }
    }
    return res;
  }

  loadOne(loopId: string): LoadedLoopManifest {
    const found = this.discover().manifests.find((m) => m.id === loopId);
    if (found !== undefined) return found;
    return loadLoopManifestFromDir(`${this.loopsDir}/${loopId}`);
  }

  approveLoop(loopId: string, approvedBy = 'owner'): { readonly loopId: string; readonly sha256: string } {
    const manifest = this.loadOne(loopId);
    const now = this.clock();
    this.store.ensureLoopState(manifest.id, manifest.frontmatter.autonomy, now);
    this.store.approveHash(manifest.id, manifest.dirSha256, approvedBy, now);
    return { loopId: manifest.id, sha256: manifest.dirSha256 };
  }

  pauseLoop(loopId: string): void {
    this.store.setPaused(loopId, true, 'manual', this.clock());
  }

  resumeLoop(loopId: string): void {
    this.store.setPaused(loopId, false, null, this.clock());
  }

  setAutonomy(loopId: string, autonomy: LoopAutonomy): void {
    this.store.setAutonomy(loopId, autonomy, this.clock());
  }

  clearLoop(loopId: string): void {
    this.store.clearLoopState(loopId, this.clock());
  }

  listSummaries(): readonly {
    readonly manifest: LoadedLoopManifest;
    readonly state: LoopStateRow;
    readonly hashApproved: boolean;
    readonly activeItemsCount: number;
  }[] {
    const { manifests } = this.discover();
    const now = this.clock();
    return manifests.map((manifest) => {
      const state: LoopStateRow = this.store.readOnly
        ? (this.store.getLoopState(manifest.id) ?? {
            loopId: manifest.id,
            autonomy: manifest.frontmatter.autonomy,
            paused: false,
            pauseReason: null,
            lastRunAt: null,
            lastSuccessAt: null,
            lastFindingAt: null,
            nextDueAt: null,
            consecutiveEmpty: 0,
            consecutiveErrors: 0,
            lastError: null,
            updatedAt: now,
          })
        : this.store.ensureLoopState(manifest.id, manifest.frontmatter.autonomy, now);
      const approved = this.store.getApprovedHash(manifest.id);
      const hashApproved = approved !== undefined && approved.approvedSha256 === manifest.dirSha256;
      const activeItemsCount = this.store.listLoopItems(manifest.id, 'active').length;
      return { manifest, state, hashApproved, activeItemsCount };
    });
  }

  /**
   * Executes one loop cycle with full security invariants:
   * 1. Whole-directory + canonical frontmatter SHA-256 verification (pauses on 1-byte drift!)
   * 2. Active-hours check (unless `force === true`)
   * 3. Probe Contract v2 stdin/stdout execution with process-group kill & 1 MiB cap
   * 4. Persists `itemUpdates` & `memoryWrites` (single-writer + read-only `MEMORY.md` export)
   * 5. Scales next due time (`activeMs` on findings vs `idleMs` when empty)
   */
  async runLoop(
    loopId: string,
    opts: { readonly force?: boolean; readonly runId?: string } = {},
  ): Promise<LoopRunOutcome> {
    const now = this.clock();
    const manifest = this.loadOne(loopId);
    const state = this.store.ensureLoopState(manifest.id, manifest.frontmatter.autonomy, now);
    const runId = opts.runId ?? `looprun:${manifest.id}:${String(now)}:${randomUUID().slice(0, 8)}`;

    // 1. Whole-directory SHA-256 hash lock (I-007-11) — enforced even when force=true!
    const approved = this.store.getApprovedHash(manifest.id);
    if (approved === undefined || approved.approvedSha256 !== manifest.dirSha256) {
      const reason = approved === undefined ? 'unapproved' : 'hash_drift';
      this.store.setPaused(manifest.id, true, reason, now);
      this.store.recordRunStart(runId, manifest.id, now);
      this.store.recordRunFinish({
        runId,
        finishedAt: now,
        status: 'skipped_paused',
        findingsCount: 0,
        errorMessage: `Loop '${manifest.id}' paused (${reason}); run 'sd2 loop approve ${manifest.id}'`,
      });
      await this.hooks.onHashDrift?.(manifest, reason, approved?.approvedSha256 ?? null);
      return {
        runId,
        loopId: manifest.id,
        status: 'skipped_paused',
        findings: [],
        error: `Loop paused due to ${reason}`,
      };
    }

    if (!opts.force && (!manifest.frontmatter.enabled || state.paused)) {
      return {
        runId,
        loopId: manifest.id,
        status: 'skipped_paused',
        findings: [],
      };
    }

    // 2. Active hours gate (supports cross-midnight + DST)
    if (
      !opts.force &&
      !isWithinActiveHours(now, manifest.frontmatter.cadence.activeHours, manifest.frontmatter.cadence.timezone)
    ) {
      return {
        runId,
        loopId: manifest.id,
        status: 'skipped_hours',
        findings: [],
      };
    }

    // 3. Build read-only snapshot + whitelisted secrets
    const externalSnap =
      this.hooks.buildSnapshot !== undefined
        ? await this.hooks.buildSnapshot(manifest.id, manifest.frontmatter.probe.inputs)
        : {};
    const snapshot: ProbeSnapshotInput = {
      ...externalSnap,
      ...(manifest.frontmatter.probe.inputs.includes('loop_items')
        ? {
            loop_items: this.store.listLoopItems(manifest.id).map((it) => ({
              itemKey: it.itemKey,
              status: it.status,
              stage: it.stage,
              summary: it.summary,
              metadataJson: it.metadataJson,
              nextCheckAt: it.nextCheckAt,
              updatedAt: it.updatedAt,
            })),
          }
        : {}),
      ...(manifest.frontmatter.probe.inputs.includes('loop_memory')
        ? {
            loop_memory: this.store.listMemory(manifest.id).map((m) => ({
              key: m.memKey,
              category: m.category,
              value: m.value,
              updatedAt: m.updatedAt,
            })),
          }
        : {}),
    };

    const secrets = collectApprovedSecrets(manifest.frontmatter.probe.secrets, this.secretEnv);
    const probeInput: ProbeInputV2 = {
      version: 2,
      loopId: manifest.id,
      runId,
      now,
      timezone: manifest.frontmatter.cadence.timezone,
      state: {
        lastRunAt: state.lastRunAt,
        consecutiveEmpty: state.consecutiveEmpty,
        autonomy: state.autonomy,
      },
      snapshot,
      secrets,
    };

    this.store.recordRunStart(runId, manifest.id, now);
    const execRes = await executeProbeContractV2({
      manifest,
      input: probeInput,
      sourceEnv: this.secretEnv,
    });
    const finishNow = this.clock();

    if (!execRes.ok || execRes.output === undefined) {
      const errMsg = execRes.error ?? 'Unknown probe error';
      const backoffMs = Math.min(
        manifest.frontmatter.cadence.activeMs * Math.pow(2, Math.min(state.consecutiveErrors, 4)),
        3_600_000,
      );
      this.store.recordRunFinish({
        runId,
        finishedAt: finishNow,
        status: 'error',
        findingsCount: 0,
        errorMessage: errMsg,
      });
      this.store.updateRunOutcome({
        loopId: manifest.id,
        now: finishNow,
        nextDueAt: finishNow + backoffMs,
        hasFindings: false,
        errorMessage: errMsg,
      });
      return {
        runId,
        loopId: manifest.id,
        status: 'error',
        findings: [],
        error: errMsg,
      };
    }

    const output = execRes.output;
    // Apply itemUpdates and memoryWrites deterministically via single writer
    for (const upd of output.itemUpdates ?? []) {
      this.store.upsertLoopItem({
        loopId: manifest.id,
        itemKey: upd.itemKey,
        status: upd.status,
        ...(upd.stage !== undefined ? { stage: upd.stage } : {}),
        ...(upd.summary !== undefined ? { summary: upd.summary } : {}),
        ...(upd.metadata !== undefined ? { metadataJson: JSON.stringify(upd.metadata) } : {}),
        ...(upd.nextCheckAt !== undefined ? { nextCheckAt: upd.nextCheckAt } : {}),
        now: finishNow,
      });
    }
    for (const mem of output.memoryWrites ?? []) {
      this.store.upsertMemory(
        manifest.id,
        mem.key,
        mem.value,
        mem.category,
        finishNow,
        manifest.dirPath,
      );
    }

    const boundedFindings = output.items.slice(0, manifest.frontmatter.limits.maxFindingsPerRun);
    for (const f of boundedFindings) {
      this.store.upsertLoopItem({
        loopId: manifest.id,
        itemKey: f.itemKey,
        status: 'active',
        ...(f.stage !== undefined ? { stage: f.stage } : {}),
        summary: f.summary,
        ...(f.metadata !== undefined ? { metadataJson: JSON.stringify(f.metadata) } : {}),
        ...(f.nextCheckAt !== undefined ? { nextCheckAt: f.nextCheckAt } : {}),
        now: finishNow,
      });
    }

    const hasFindings = boundedFindings.length > 0;
    const nextInterval = hasFindings
      ? manifest.frontmatter.cadence.activeMs
      : manifest.frontmatter.cadence.idleMs;

    if (!hasFindings) {
      this.store.recordRunFinish({
        runId,
        finishedAt: finishNow,
        status: 'empty',
        findingsCount: 0,
        ...(output.summary !== undefined ? { summary: output.summary } : {}),
      });
      this.store.updateRunOutcome({
        loopId: manifest.id,
        now: finishNow,
        nextDueAt: finishNow + nextInterval,
        hasFindings: false,
      });
      return {
        runId,
        loopId: manifest.id,
        status: 'empty',
        findings: [],
        ...(output.summary !== undefined ? { summary: output.summary } : {}),
      };
    }

    const fencedPayload = renderFencedProbePayload(
      manifest.id,
      runId,
      boundedFindings,
      output.summary,
    );
    const runStatus = state.autonomy === 'shadow' ? 'shadow' : 'dispatched';
    this.store.recordRunFinish({
      runId,
      finishedAt: finishNow,
      status: runStatus,
      findingsCount: boundedFindings.length,
      ...(output.summary !== undefined ? { summary: output.summary } : {}),
    });
    this.store.updateRunOutcome({
      loopId: manifest.id,
      now: finishNow,
      nextDueAt: finishNow + nextInterval,
      hasFindings: true,
    });

    await this.hooks.onFindings?.({
      manifest,
      runId,
      autonomy: state.autonomy,
      findings: boundedFindings,
      fencedPayload,
      ...(output.summary !== undefined ? { summary: output.summary } : {}),
    });

    return {
      runId,
      loopId: manifest.id,
      status: runStatus,
      findings: boundedFindings,
      fencedPayload,
      ...(output.summary !== undefined ? { summary: output.summary } : {}),
    };
  }

  /**
   * Scans all discovered loops and runs every enabled, unpaused loop whose `nextDueAt <= now`.
   */
  async tickDueLoops(): Promise<readonly LoopRunOutcome[]> {
    const now = this.clock();
    const { manifests } = this.discover();
    const outcomes: LoopRunOutcome[] = [];
    for (const m of manifests) {
      if (!m.frontmatter.enabled) continue;
      const st = this.store.ensureLoopState(m.id, m.frontmatter.autonomy, now);
      if (st.paused) continue;
      if (st.nextDueAt !== null && st.nextDueAt > now) continue;
      outcomes.push(await this.runLoop(m.id));
    }
    return outcomes;
  }
}
