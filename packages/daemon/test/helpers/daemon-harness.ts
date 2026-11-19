import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SheepdogClient, connectDaemon } from '@sheepdog/client';

const HELPERS_DIR = dirname(fileURLToPath(import.meta.url));
export const DAEMON_PKG_ROOT = resolve(HELPERS_DIR, '..', '..');
export const SD2D_BIN_JS = join(DAEMON_PKG_ROOT, 'dist', 'bin', 'sd2d.js');
export const CRASH_CHILD_TS = join(HELPERS_DIR, 'crash-child.ts');

export interface SpawnedDaemon {
  readonly child: ChildProcess;
  readonly dataDir: string;
  readonly stdoutLines: string[];
  readonly stderrLines: string[];
  waitForExit(): Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }>;
  stopGracefully(): Promise<number | null>;
  killHard(): Promise<void>;
}

export type RaceContenderResult =
  | { readonly outcome: 'won'; readonly daemon: SpawnedDaemon }
  | {
      readonly outcome: 'exited';
      readonly code: number | null;
      readonly signal: NodeJS.Signals | null;
      readonly stderrLines: string[];
    };

const trackedDirs: string[] = [];
const trackedChildren = new Set<ChildProcess>();

export function makeTempDataDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'sd2-'));
  trackedDirs.push(dir);
  return dir;
}

export function trackTempDir(dir: string): void {
  trackedDirs.push(dir);
}

export async function waitForProcessExit(
  child: ChildProcess,
): Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return { code: child.exitCode, signal: child.signalCode };
  }
  const [code, signal] = (await once(child, 'exit')) as [
    number | null,
    NodeJS.Signals | null,
  ];
  return { code, signal };
}

export async function cleanupHarness(): Promise<void> {
  const children = Array.from(trackedChildren);
  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore if already exited
      }
      await waitForProcessExit(child).catch(() => undefined);
    }
    trackedChildren.delete(child);
  }
  while (trackedDirs.length > 0) {
    const dir = trackedDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}

export async function runSd2dCli(
  args: readonly string[],
): Promise<{ readonly status: number | null; readonly stdout: string; readonly stderr: string }> {
  const child = spawn(process.execPath, [SD2D_BIN_JS, ...args], {
    cwd: DAEMON_PKG_ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  trackedChildren.add(child);
  const closed = once(child, 'close');
  let stdout = '';
  let stderr = '';
  child.stdout?.setEncoding('utf8');
  child.stderr?.setEncoding('utf8');
  child.stdout?.on('data', (chunk) => {
    stdout += chunk;
  });
  child.stderr?.on('data', (chunk) => {
    stderr += chunk;
  });
  const [code] = (await closed) as [number | null, NodeJS.Signals | null];
  trackedChildren.delete(child);
  return { status: code, stdout, stderr };
}

function createLineCollector(
  stream: NodeJS.ReadableStream | null,
  lines: string[],
  onLine: (line: string) => void,
): void {
  if (stream === null) {
    return;
  }
  let buf = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk) => {
    buf += chunk;
    let idx = buf.indexOf('\n');
    while (idx !== -1) {
      const line = buf.slice(0, idx);
      buf = buf.slice(idx + 1);
      if (line.length > 0) {
        lines.push(line);
        onLine(line);
      }
      idx = buf.indexOf('\n');
    }
  });
}

function makeSpawnedDaemonHandle(
  child: ChildProcess,
  dataDir: string,
  stdoutLines: string[],
  stderrLines: string[],
): SpawnedDaemon {
  return {
    child,
    dataDir,
    stdoutLines,
    stderrLines,
    waitForExit: () => waitForProcessExit(child),
    async stopGracefully(): Promise<number | null> {
      if (child.exitCode !== null || child.signalCode !== null) {
        trackedChildren.delete(child);
        return child.exitCode;
      }
      child.kill('SIGTERM');
      const { code } = await waitForProcessExit(child);
      trackedChildren.delete(child);
      return code;
    },
    async killHard(): Promise<void> {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
        await waitForProcessExit(child);
      }
      trackedChildren.delete(child);
    },
  };
}

function wrapChildProcess(
  child: ChildProcess,
  dataDir: string,
  waitListening: boolean,
  readyEvent = 'daemon_listening',
): Promise<SpawnedDaemon> {
  trackedChildren.add(child);
  const stdoutLines: string[] = [];
  const stderrLines: string[] = [];

  return new Promise((resolveReady, rejectReady) => {
    let settled = false;

    const finishReady = (): void => {
      if (!settled) {
        settled = true;
        resolveReady(makeSpawnedDaemonHandle(child, dataDir, stdoutLines, stderrLines));
      }
    };

    createLineCollector(child.stdout, stdoutLines, () => undefined);
    createLineCollector(child.stderr, stderrLines, (line) => {
      if (!waitListening || settled) {
        return;
      }
      try {
        const parsed = JSON.parse(line) as { event?: string };
        if (parsed.event === readyEvent) {
          finishReady();
        }
      } catch {
        // ignore non-JSON line
      }
    });

    child.once('error', (err) => {
      if (!settled) {
        settled = true;
        rejectReady(err);
      }
    });

    child.once('exit', (code, signal) => {
      trackedChildren.delete(child);
      if (waitListening && !settled) {
        settled = true;
        rejectReady(
          new Error(
            `Daemon exited before ${readyEvent} (code=${String(code)}, signal=${String(signal)}): ${stderrLines.join('\n')}`,
          ),
        );
      }
    });

    if (!waitListening) {
      finishReady();
    }
  });
}

export function spawnSd2dRun(
  dataDir: string,
  options?: {
    readonly waitForListening?: boolean;
    readonly bodyRetentionMs?: number;
    readonly bodyRetentionIntervalMs?: number;
  },
): Promise<SpawnedDaemon> {
  const args = ['run', '--data-dir', dataDir];
  if (options?.bodyRetentionMs !== undefined) {
    args.push('--body-retention-ms', String(options.bodyRetentionMs));
  }
  if (options?.bodyRetentionIntervalMs !== undefined) {
    args.push('--body-retention-interval-ms', String(options.bodyRetentionIntervalMs));
  }
  const child = spawn(process.execPath, [SD2D_BIN_JS, ...args], {
    cwd: DAEMON_PKG_ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return wrapChildProcess(child, dataDir, options?.waitForListening ?? true);
}

/** Spawns a `sd2d run` contender and resolves to either `'won'` (listening) or `'exited'`. */
export function spawnSd2dRaceContender(dataDir: string): Promise<RaceContenderResult> {
  const child = spawn(process.execPath, [SD2D_BIN_JS, 'run', '--data-dir', dataDir], {
    cwd: DAEMON_PKG_ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  trackedChildren.add(child);
  const stdoutLines: string[] = [];
  const stderrLines: string[] = [];

  return new Promise((resolveOutcome, rejectOutcome) => {
    let settled = false;
    createLineCollector(child.stdout, stdoutLines, () => undefined);
    createLineCollector(child.stderr, stderrLines, (line) => {
      if (settled) {
        return;
      }
      try {
        const parsed = JSON.parse(line) as { event?: string };
        if (parsed.event === 'daemon_listening') {
          settled = true;
          resolveOutcome({
            outcome: 'won',
            daemon: makeSpawnedDaemonHandle(child, dataDir, stdoutLines, stderrLines),
          });
        }
      } catch {
        // ignore non-JSON line
      }
    });

    child.once('error', (err) => {
      if (!settled) {
        settled = true;
        rejectOutcome(err);
      }
    });

    child.once('exit', (code, signal) => {
      trackedChildren.delete(child);
      if (!settled) {
        settled = true;
        resolveOutcome({
          outcome: 'exited',
          code,
          signal,
          stderrLines,
        });
      }
    });
  });
}

export function spawnCrashChild(config: {
  readonly dataDir: string;
  readonly hookName?:
    | 'onEventsHalfWritten'
    | 'onBeforeCommit'
    | 'onAfterCommitBeforeReply'
    | 'onAfterCommitBeforeQueueUnlink'
    | 'onSnapshotHalfWritten'
    | 'onAfterBodyWriteBeforeCommit'
    | 'onAfterEventCommitBeforeBodyDelete';
  readonly throwOnPostCommitEvolve?: boolean;
  readonly holdLockOnlyMs?: number;
  readonly skipCount?: number;
  readonly tickIntervalMs?: number;
  readonly queuePollIntervalMs?: number;
  readonly snapshotEveryEvents?: number;
  readonly bodyRetentionMs?: number;
  readonly bodyRetentionIntervalMs?: number;
  readonly clockSequence?: readonly number[];
  readonly maxConsecutiveStorageFailures?: number;
  readonly waitForListening?: boolean;
}): Promise<SpawnedDaemon> {
  const child = spawn(
    process.execPath,
    ['--experimental-strip-types', CRASH_CHILD_TS, JSON.stringify(config)],
    {
      cwd: DAEMON_PKG_ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  const readyEvent = config.holdLockOnlyMs !== undefined ? 'lock_held' : 'daemon_listening';
  return wrapChildProcess(child, config.dataDir, config.waitForListening ?? true, readyEvent);
}

/**
 * Spawns a child process holding an open read transaction (`BEGIN DEFERRED`) on `dbPath`
 * for `holdMs`, resolving once the read lock is active (`READER_LOCKED`).
 */
export function spawnBodiesReaderChild(dbPath: string, holdMs: number): Promise<SpawnedDaemon> {
  const script = `
    import { DatabaseSync } from 'node:sqlite';
    import { pathToFileURL } from 'node:url';
    const [dbPath, holdMsStr] = process.argv.slice(1);
    const db = new DatabaseSync(pathToFileURL(dbPath).href + '?mode=ro', { readOnly: true });
    db.exec('PRAGMA query_only = ON;');
    db.exec('BEGIN DEFERRED;');
    db.prepare('SELECT COUNT(*) AS c FROM bodies').get();
    process.stdout.write('READER_LOCKED\\n');
    await new Promise((r) => setTimeout(r, Number(holdMsStr)));
    db.exec('COMMIT;');
    db.close();
  `;
  const child = spawn(
    process.execPath,
    ['--input-type=module', '-e', script, dbPath, String(holdMs)],
    {
      cwd: DAEMON_PKG_ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  trackedChildren.add(child);
  const stdoutLines: string[] = [];
  const stderrLines: string[] = [];

  return new Promise((resolveReady, rejectReady) => {
    let settled = false;
    createLineCollector(child.stdout, stdoutLines, (line) => {
      if (!settled && line.trim() === 'READER_LOCKED') {
        settled = true;
        resolveReady(makeSpawnedDaemonHandle(child, dbPath, stdoutLines, stderrLines));
      }
    });
    createLineCollector(child.stderr, stderrLines, () => undefined);
    child.once('error', (err) => {
      if (!settled) {
        settled = true;
        rejectReady(err);
      }
    });
    child.once('exit', (code, signal) => {
      trackedChildren.delete(child);
      if (!settled) {
        settled = true;
        rejectReady(
          new Error(
            `Reader exited before READER_LOCKED (code=${String(code)}, signal=${String(signal)}): ${stderrLines.join('\n')}`,
          ),
        );
      }
    });
  });
}

export async function addTokenViaCli(dataDir: string, principal: string): Promise<string> {
  const res = await runSd2dCli(['token', 'add', '--data-dir', dataDir, '--principal', principal]);
  if (res.status !== 0) {
    throw new Error(`token add failed (${String(res.status)}): ${res.stderr}`);
  }
  return res.stdout.trim();
}

export async function bootstrapLedger(
  dataDir: string,
  systemToken: string,
  parties: ReadonlyArray<{ readonly partyId: string; readonly kind: 'seat' | 'ephemeral' | 'external'; readonly roles: readonly ('owner' | 'triage')[] }>,
  baseId = 'boot',
): Promise<void> {
  const { connection } = await connectDaemon({ dataDir, token: systemToken });
  try {
    const policyRes = await connection.submit({
      id: `${baseId}-policy`,
      type: 'policy.apply',
      actor: 'system',
      payload: {
        version: 'v1',
        params: {
          archiveAfterMs: 60_000,
          reopenWindowMs: 30_000,
          defaultClaimWindowMs: 10_000,
        },
      },
    });
    if (policyRes.outcome !== 'accepted') {
      throw new Error(`policy.apply rejected: ${JSON.stringify(policyRes.rejection)}`);
    }
    for (const p of parties) {
      const partyRes = await connection.submit({
        id: `${baseId}-party-${p.partyId}`,
        type: 'party.register',
        actor: 'system',
        payload: {
          partyId: p.partyId,
          kind: p.kind,
          roles: [...p.roles],
        },
      });
      if (partyRes.outcome !== 'accepted') {
        throw new Error(`party.register rejected: ${JSON.stringify(partyRes.rejection)}`);
      }
    }
  } finally {
    await connection.close();
  }
}

export async function verifyViaCli(dataDir: string): Promise<{
  readonly status: number | null;
  readonly report: {
    readonly ok: boolean;
    readonly seq: number;
    readonly commandCount: number;
    readonly snapshot: { readonly present: boolean; readonly seq?: number; readonly valid?: boolean };
    readonly state: unknown;
    readonly errors: readonly string[];
  };
}> {
  const res = await runSd2dCli(['verify', '--data-dir', dataDir]);
  const report = JSON.parse(res.stdout.trim()) as {
    ok: boolean;
    seq: number;
    commandCount: number;
    snapshot: { present: boolean; seq?: number; valid?: boolean };
    state: unknown;
    errors: string[];
  };
  return { status: res.status, report };
}

export function createClient(dataDir: string, token: string, clock?: () => number): SheepdogClient {
  return new SheepdogClient({
    dataDir,
    token,
    ...(clock !== undefined ? { clock } : {}),
  });
}
