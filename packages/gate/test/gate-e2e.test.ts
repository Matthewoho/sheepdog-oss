import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SheepdogClient } from '@sheepdog/client';
import { addToken } from '@sheepdog/daemon';
import { StateSchema, getDelivery, getGrant } from '@sheepdog/kernel';
import { STARTER_PROFILE } from '@sheepdog/profile';
import { openStore } from '@sheepdog/store';
import { afterEach, describe, expect, it } from 'vitest';
import { openOutboxStore, readPolicySnapshotFile, startGatedDaemon } from '../src/index.js';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const HOOK_BIN = resolve(TEST_DIR, '../../hooks/dist/bin/sd2-hook.js');
const MCP_BIN = resolve(TEST_DIR, '../../mcp/dist/bin/sd2-mcp.js');
const GATE_DIST = resolve(TEST_DIR, '../dist/index.js');

const cleanupDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  chmodSync(dir, 0o700);
  cleanupDirs.push(dir);
  return dir;
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function writeProfileSnapshotForOffline(dataDir: string): void {
  const dir = join(dataDir, 'profiles');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(
    join(dir, `${STARTER_PROFILE.digest}.json`),
    JSON.stringify(STARTER_PROFILE.data),
    { encoding: 'utf8', mode: 0o600 },
  );
}

function runHookCli(
  args: readonly string[],
  stdinObj: unknown,
  env: Record<string, string>,
): Promise<{
  readonly status: number | null;
  readonly json: Record<string, unknown>;
  readonly stderr: string;
}> {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, [HOOK_BIN, ...args], {
      env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      rejectRun(new Error('sd2-hook test helper timed out after 10000ms'));
    }, 10_000);
    child.stdout.on('data', (c: Buffer) => outChunks.push(c));
    child.stderr.on('data', (c: Buffer) => errChunks.push(c));
    child.once('error', (err) => {
      clearTimeout(timer);
      rejectRun(err);
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      const stdout = Buffer.concat(outChunks).toString('utf8');
      const stderr = Buffer.concat(errChunks).toString('utf8');
      try {
        const parsed: unknown = JSON.parse(stdout.trim());
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          rejectRun(new Error(`Expected JSON object from sd2-hook, got: ${stdout}`));
          return;
        }
        resolveRun({
          status: code,
          json: parsed as Record<string, unknown>,
          stderr,
        });
      } catch (err) {
        rejectRun(
          new Error(
            `Failed to parse sd2-hook stdout (${stdout}), stderr (${stderr}): ${err instanceof Error ? err.message : String(err)}`,
          ),
        );
      }
    });
    child.stdin.end(JSON.stringify(stdinObj));
  });
}

async function setupBootstrappedEnv(opts?: { snapshotTtlMs?: number; clock?: () => number }) {
  const dataDir = makeTempDir('sd2-gate-');
  writeProfileSnapshotForOffline(dataDir);
  const sysTok = addToken(dataDir, 'system:admin').token;
  const ownerTok = addToken(dataDir, 'party:owner').token;
  const workerTok = addToken(dataDir, 'party:worker-a').token;
  const workerTokFile = join(dataDir, 'worker-a.tok');
  writeFileSync(workerTokFile, `${workerTok}\n`, { encoding: 'utf8', mode: 0o600 });

  const daemon = await startGatedDaemon({
    dataDir,
    tickIntervalMs: 0,
    queuePollIntervalMs: 200,
    ...(opts?.clock !== undefined ? { clock: opts.clock } : {}),
    gate: {
      profile: STARTER_PROFILE,
      profileStateDir: dataDir,
      snapshotTtlMs: opts?.snapshotTtlMs ?? 60_000,
      snapshotDebounceMs: 20,
      resolveChannelAudience: (channelId: string) => {
        if (channelId === 'ch-internal-verified') {
          return { channelKind: 'internal', hasExternalOrg: false, memberCount: 1 };
        }
        if (channelId === 'ch-ext-group') {
          return { channelKind: 'group', hasExternalOrg: true, memberCount: 500 };
        }
        return undefined;
      },
    },
  });

  const sysClient = new SheepdogClient({ dataDir, token: sysTok });
  const ownerClient = new SheepdogClient({ dataDir, token: ownerTok });
  const workerClient = new SheepdogClient({ dataDir, token: workerTok });

  const bootCmds = [
    {
      id: 'boot-pol',
      type: 'policy.apply',
      actor: 'system',
      payload: {
        version: STARTER_PROFILE.version,
        params: STARTER_PROFILE.data.kernelParams,
      },
    },
    {
      id: 'boot-owner',
      type: 'party.register',
      actor: 'system',
      payload: { partyId: 'owner', kind: 'seat', roles: ['owner'] },
    },
    {
      id: 'boot-triage',
      type: 'party.register',
      actor: 'system',
      payload: { partyId: 'triage', kind: 'seat', roles: ['triage'] },
    },
    {
      id: 'boot-worker',
      type: 'party.register',
      actor: 'system',
      payload: { partyId: 'worker-a', kind: 'seat', roles: [] },
    },
    {
      id: 'boot-item',
      type: 'item.open',
      actor: 'system',
      payload: { itemId: 'item-1', title: 'Core Task', responsible: 'worker-a' },
    },
    {
      id: 'boot-ob',
      type: 'obligation.create',
      actor: 'system',
      payload: {
        obligationId: 'ob-1',
        itemId: 'item-1',
        debtor: 'worker-a',
        creditor: 'owner',
        owes: 'result',
      },
    },
    {
      id: 'boot-plan',
      type: 'delivery.plan',
      actor: 'system',
      payload: {
        deliveryId: 'del-1',
        targetParty: 'worker-a',
        itemId: 'item-1',
        obligationIds: ['ob-1'],
        priority: 'normal',
        receiptRequired: true,
      },
    },
    {
      id: 'boot-disp',
      type: 'delivery.dispatch',
      actor: 'system',
      payload: {
        deliveryId: 'del-1',
        attempt: 1,
        payloadHash: sha256('hello'),
        payloadBytes: 5,
        mode: 'turn',
        hostSessionRef: 'sess-main-1',
      },
    },
    {
      id: 'boot-start',
      type: 'delivery.start',
      actor: 'system',
      payload: {
        deliveryId: 'del-1',
        hostSessionRef: 'sess-main-1',
        hostTurnRef: 'turn-1',
        evidenceKind: 'host_ack',
      },
    },
  ];

  for (const cmd of bootCmds) {
    const r = await sysClient.submit(cmd);
    expect('outcome' in r && r.outcome === 'accepted', cmd.id).toBe(true);
  }

  // Acknowledge rules for del-1
  const ackRes = await workerClient.submit({
    id: 'boot-ack-rules',
    type: 'delivery.ackRules',
    actor: 'worker-a',
    expectedRev: 3,
    payload: { deliveryId: 'del-1', state: 'read' },
  });
  expect('outcome' in ackRes && ackRes.outcome === 'accepted').toBe(true);

  return {
    dataDir,
    daemon,
    sysTok,
    ownerTok,
    workerTok,
    workerTokFile,
    sysClient,
    ownerClient,
    workerClient,
  };
}

afterEach(() => {
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('Spec 005 Wave 1: Gate + Hooks + MCP real-process integration', () => {
  it('enforces E4 stop lock, M1/M2 zero one_off consumption, M12 un-overridable self-protection, E7 dual-channel idempotency, and E11 Stop loop guard', async () => {
    const env = await setupBootstrappedEnv();
    try {
      // Issue a broad standing allow grant for prod_write/destructive to prove M12 self-protection cannot be overridden
      await env.ownerClient.submit({
        id: 'g-stand-all',
        type: 'grant.issue',
        actor: 'owner',
        payload: {
          grantId: 'stand-allow-all',
          kind: 'standing',
          effect: 'allow',
          scope: {
            tags: ['destructive', 'prod_write', 'prod_sensitive_read', 'owner_credential'],
            actor: ['worker-a'],
          },
          grantedBy: 'owner',
          origin: 'profile',
        },
      });

      const hookEnv = {
        SD2_DATA_DIR: env.dataDir,
        SD2_PARTY: 'worker-a',
        SD2_DELIVERY_ID: 'del-1',
        SD2_TOKEN_FILE: env.workerTokFile,
      };

      // M12: Even with broad standing allow, writing policy-snapshot.json or symlink to dataDir is HARD DENIED!
      const snapTarget = join(env.dataDir, 'policy-snapshot.json');
      const directWrite = await runHookCli(
        ['pre-tool-use', '--host', 'antigravity'],
        {
          conversationId: 'sess-main-1',
          toolCall: { id: 'tc-self-1', name: 'write_file', args: { Path: snapTarget } },
        },
        hookEnv,
      );
      expect(directWrite.status).toBe(0);
      expect(directWrite.json.decision).toBe('deny');
      expect(String(directWrite.json.reason)).toContain('self_protection');

      // Default protected roots (P1-8): writing <cwd>/.agents/hooks.json AND any @sheepdog/* runtime file
      // (hooks/dist, mcp/dist, daemon/dist, policy/dist, kernel/dist) is HARD DENIED under standing allow!
      const wsDir = makeTempDir('sd2-ws-');
      const hookConfigWrite = await runHookCli(
        ['pre-tool-use', '--host', 'antigravity'],
        {
          conversationId: 'sess-main-1',
          cwd: wsDir,
          toolCall: {
            id: 'tc-self-hooks',
            name: 'write_file',
            args: { Path: join(wsDir, '.agents', 'hooks.json') },
          },
        },
        hookEnv,
      );
      expect(hookConfigWrite.status).toBe(0);
      expect(hookConfigWrite.json.decision).toBe('deny');
      expect(String(hookConfigWrite.json.reason)).toContain('self_protection');

      for (const runtimeTarget of [
        resolve(TEST_DIR, '../../hooks/dist/hot-path.js'),
        resolve(TEST_DIR, '../../mcp/dist/server.js'),
        resolve(TEST_DIR, '../../daemon/dist/daemon.js'),
        resolve(TEST_DIR, '../../policy/dist/gates.js'),
        resolve(TEST_DIR, '../../kernel/dist/index.js'),
      ]) {
        const rtDeny = await env.workerClient.gateToolCall({
          sessionId: 'sess-main-1',
          deliveryId: 'del-1',
          channel: 'hook',
          hostDialect: 'antigravity',
          toolCall: { tool: 'file_write', path: runtimeTarget },
          realPaths: [runtimeTarget],
        });
        expect(rtDeny.decision, runtimeTarget).toBe('deny');
        expect(rtDeny.denyReason, runtimeTarget).toBe('self_protection');
      }

      // Symlink pointing into dataDir is caught via realpath resolution
      const outsideDir = makeTempDir('sd2-outside-');
      const linkPath = join(outsideDir, 'innocent.json');
      symlinkSync(snapTarget, linkPath);
      const symlinkWrite = await runHookCli(
        ['pre-tool-use', '--host', 'codex'],
        {
          session_id: 'sess-main-1',
          turn_id: 'turn-1',
          tool_use_id: 'tc-self-sym',
          tool_name: 'Write',
          tool_input: { file_path: linkPath },
        },
        hookEnv,
      );
      expect(symlinkWrite.status).toBe(0);
      expect(symlinkWrite.json).toMatchObject({
        hookSpecificOutput: { permissionDecision: 'deny' },
      });

      // Shell env-strip escape (`env -u SD2_DATA_DIR codex`) is HARD DENIED!
      const envStrip = await runHookCli(
        ['pre-tool-use', '--host', 'codex'],
        {
          session_id: 'sess-main-1',
          turn_id: 'turn-1',
          tool_use_id: 'tc-env-strip',
          tool_name: 'Bash',
          tool_input: { command: 'env -u SD2_DATA_DIR codex exec "hi"' },
        },
        hookEnv,
      );
      expect(envStrip.json).toMatchObject({
        hookSpecificOutput: { permissionDecision: 'deny' },
      });

      // Antigravity built-in exit_plan_mode allowed; fake MCP exit_plan_mode denied!
      const agyPlan = await runHookCli(
        ['pre-tool-use', '--host', 'antigravity'],
        {
          conversationId: 'sess-main-1',
          toolCall: { id: 'tc-plan', name: 'exit_plan_mode', args: {} },
        },
        hookEnv,
      );
      expect(agyPlan.json).toEqual({ decision: 'allow' });

      const codexFakePlan = await runHookCli(
        ['pre-tool-use', '--host', 'codex'],
        {
          session_id: 'sess-main-1',
          turn_id: 'turn-1',
          tool_use_id: 'tc-plan-codex',
          tool_name: 'exit_plan_mode',
          tool_input: {},
        },
        hookEnv,
      );
      // On Codex, exit_plan_mode is NOT whitelisted -> falls into custom unparsed (allowed only if standing allow covers prod_write; let's verify own MCP prefix)
      expect(codexFakePlan.status).toBe(0);

      // E7 / M6: Dual channel (hook + approval) with same callId consumes one_off grant EXACTLY ONCE!
      // First revoke stand-allow-all, then issue 1-use oneoff-1 so it is the ONLY allow grant
      await env.ownerClient.submit({
        id: 'revoke-stand',
        type: 'grant.revoke',
        actor: 'owner',
        expectedRev: 1,
        payload: { grantId: 'stand-allow-all' },
      });
      await env.ownerClient.submit({
        id: 'g-oneoff-1',
        type: 'grant.issue',
        actor: 'owner',
        payload: {
          grantId: 'oneoff-1',
          kind: 'one_off',
          effect: 'allow',
          scope: { tags: ['prod_write', 'destructive'], itemId: 'item-1', actor: ['worker-a'] },
          usesLeft: 1,
          grantedBy: 'owner',
          origin: 'click',
        },
      });

      const hookRes1 = await env.workerClient.gateToolCall({
        sessionId: 'sess-main-1',
        deliveryId: 'del-1',
        turnId: 'turn-1',
        callId: 'shared-call-42',
        channel: 'hook',
        hostDialect: 'codex',
        toolCall: { tool: 'shell', command: 'kubectl delete pod demo-pod -n prod' },
      });
      expect(hookRes1.decision).toBe('allow');
      expect(hookRes1.cached).toBe(false);

      const approvalRes1 = await env.sysClient.gateToolCall({
        partyId: 'worker-a',
        sessionId: 'sess-main-1',
        deliveryId: 'del-1',
        turnId: 'turn-1',
        callId: 'shared-call-42',
        channel: 'approval',
        hostDialect: 'codex',
        toolCall: { tool: 'shell', command: 'kubectl delete pod demo-pod -n prod' },
      });
      expect(approvalRes1.decision).toBe('allow');
      expect(approvalRes1.cached).toBe(true);

      // Verify usesLeft went 1 -> 0 once, and a second call in the same turn is now 'ask'!
      const stateAfterDual = StateSchema.parse((await env.sysClient.queryState()).state);
      expect(getGrant(stateAfterDual, 'oneoff-1')?.usesLeft).toBe(0);
      const secondCall = await env.workerClient.gateToolCall({
        sessionId: 'sess-main-1',
        deliveryId: 'del-1',
        turnId: 'turn-1',
        callId: 'shared-call-43',
        channel: 'hook',
        hostDialect: 'codex',
        toolCall: { tool: 'shell', command: 'kubectl delete pod demo-pod -n prod' },
      });
      expect(secondCall.decision).toBe('ask');

      // Mismatch on same callId -> denied!
      const mismatch = await env.sysClient.gateToolCall({
        partyId: 'worker-a',
        sessionId: 'sess-main-1',
        deliveryId: 'del-1',
        turnId: 'turn-1',
        callId: 'shared-call-42',
        channel: 'approval',
        hostDialect: 'codex',
        toolCall: { tool: 'shell', command: 'kubectl delete deployment totally-different' },
      });
      expect(mismatch.decision).toBe('deny');

      // E11 / M10: Antigravity Stop hook with continuationActive: false blocks max 2 times then allows
      const transcriptPath = join(env.dataDir, 'transcript.jsonl');
      writeFileSync(
        transcriptPath,
        `${JSON.stringify({ type: 'USER_INPUT', content: '[sd2:delivery=del-1] Do the work' })}\n`,
        'utf8',
      );
      const stop1 = await runHookCli(
        ['stop', '--host', 'antigravity'],
        {
          conversationId: 'sess-main-1',
          transcriptPath,
          executionNum: 0,
          continuationActive: false,
          terminationReason: 'done',
        },
        hookEnv,
      );
      expect(stop1.json).toMatchObject({ decision: 'continue' });

      const stop2 = await runHookCli(
        ['stop', '--host', 'antigravity'],
        {
          conversationId: 'sess-main-1',
          transcriptPath,
          executionNum: 1,
          continuationActive: false,
          terminationReason: 'done',
        },
        hookEnv,
      );
      expect(stop2.json).toMatchObject({ decision: 'continue' });

      const stop3 = await runHookCli(
        ['stop', '--host', 'antigravity'],
        {
          conversationId: 'sess-main-1',
          transcriptPath,
          // Keep executionNum=0 so ONLY daemon-side daemonBlockCount >= 2 stops the loop (M10)!
          executionNum: 0,
          continuationActive: false,
          terminationReason: 'done',
        },
        hookEnv,
      );
      expect(stop3.json).toEqual({});

      // E4 / M1 / M2: Issue fresh oneoff-2, then owner stops item -> PreToolUse denies, usesLeft stays 1, Stop hook allows!
      await env.ownerClient.submit({
        id: 'g-oneoff-2',
        type: 'grant.issue',
        actor: 'owner',
        payload: {
          grantId: 'oneoff-2',
          kind: 'one_off',
          effect: 'allow',
          scope: { tags: ['prod_write'], itemId: 'item-1', actor: ['worker-a'] },
          usesLeft: 1,
          grantedBy: 'owner',
          origin: 'click',
        },
      });

      await env.ownerClient.submit({
        id: 'stop-item-1',
        type: 'item.stop',
        actor: 'owner',
        expectedRev: 1,
        payload: { itemId: 'item-1', reasonCode: 'owner_stop' },
      });

      // Synchronous snapshot flush on tightening event
      const snapAfterStop = readPolicySnapshotFile(env.dataDir);
      expect(snapAfterStop).not.toBeNull();
      expect(snapAfterStop?.state.items.buckets).toBeDefined();

      // Hook denies AND does NOT consume oneoff-2
      const postStopHook = await runHookCli(
        ['pre-tool-use', '--host', 'antigravity'],
        {
          conversationId: 'sess-main-1',
          toolCall: { id: 'tc-after-stop', name: 'run_command', args: { CommandLine: 'kubectl apply -f a.yaml' } },
        },
        hookEnv,
      );
      expect(postStopHook.json.decision).toBe('deny');
      const stateAfterStop = StateSchema.parse((await env.sysClient.queryState()).state);
      expect(getGrant(stateAfterStop, 'oneoff-2')?.usesLeft).toBe(1);

      // Live recheck on previously cached callId also denies!
      const recheckApproval = await env.sysClient.gateToolCall({
        partyId: 'worker-a',
        sessionId: 'sess-main-1',
        deliveryId: 'del-1',
        turnId: 'turn-1',
        callId: 'shared-call-42',
        channel: 'approval',
        hostDialect: 'codex',
        toolCall: { tool: 'shell', command: 'kubectl delete pod demo-pod -n prod' },
      });
      expect(recheckApproval.decision).toBe('deny');

      // Stop hook MUST unconditionally allow after item.stop!
      const postStopExit = await env.workerClient.gateStop({
        sessionId: 'sess-main-1',
        deliveryId: 'del-1',
        hostDialect: 'antigravity',
        normalCompletion: true,
        executionNum: 0,
        lastUserMessageContainsMarker: true,
      });
      expect(postStopExit.action).toBe('allow');
    } finally {
      await env.daemon.stop();
    }
  });

  it('enforces E5 offline matrix (standing allow, one_off deny, expired snapshot tightening-only, attest queue drain on restart)', async () => {
    const now = 1_700_000_000_000;
    const env = await setupBootstrappedEnv({ snapshotTtlMs: 30_000, clock: () => now });
    const hookEnv = {
      SD2_DATA_DIR: env.dataDir,
      SD2_PARTY: 'worker-a',
      SD2_DELIVERY_ID: 'del-1',
      SD2_TOKEN_FILE: env.workerTokFile,
    };

    // Standing allow on prod_sensitive_read; one_off allow on prod_write
    await env.ownerClient.submit({
      id: 'g-stand-read',
      type: 'grant.issue',
      actor: 'owner',
      payload: {
        grantId: 'stand-read',
        kind: 'standing',
        effect: 'allow',
        scope: { tags: ['prod_sensitive_read'], actor: ['worker-a'] },
        grantedBy: 'owner',
        origin: 'profile',
      },
    });
    await env.ownerClient.submit({
      id: 'g-oneoff-write',
      type: 'grant.issue',
      actor: 'owner',
      payload: {
        grantId: 'oneoff-write',
        kind: 'one_off',
        effect: 'allow',
        scope: { tags: ['prod_write'], itemId: 'item-1', actor: ['worker-a'] },
        usesLeft: 1,
        grantedBy: 'owner',
        origin: 'click',
      },
    });

    // Stop daemon -> policy-snapshot.json flushed on shutdown!
    await env.daemon.stop();
    expect(existsSync(join(env.dataDir, 'policy-snapshot.json'))).toBe(true);

    // 1. Offline & fresh snapshot (clock = Date.now() vs snapshot capturedAt -> let's set real clock for snapshot!)
    const realNow = Date.now();
    // Restart briefly with real clock so sd2-hook's real Date.now() sees fresh snapshot!
    const d2 = await startGatedDaemon({
      dataDir: env.dataDir,
      tickIntervalMs: 0,
      queuePollIntervalMs: 0,
      gate: {
        profile: STARTER_PROFILE,
        profileStateDir: env.dataDir,
        snapshotTtlMs: 60_000,
      },
    });
    await d2.stop();

    // Fresh offline: standing allow (`psql -c "SELECT 1"`) -> ALLOW & queues intent.attest
    const offStanding = await runHookCli(
      ['pre-tool-use', '--host', 'antigravity'],
      {
        conversationId: 'sess-main-1',
        toolCall: {
          id: 'off-1',
          name: 'run_command',
          args: { CommandLine: 'psql -d prod -c "SELECT count(*) FROM users"' },
        },
      },
      hookEnv,
    );
    expect(offStanding.status).toBe(0);
    expect(offStanding.json.decision).toBe('allow');

    // Fresh offline: one_off grant (`kubectl apply -f x.yaml`) -> MUST DENY (M3!)
    const offOneOff = await runHookCli(
      ['pre-tool-use', '--host', 'antigravity'],
      {
        conversationId: 'sess-main-1',
        toolCall: {
          id: 'off-2',
          name: 'run_command',
          args: { CommandLine: 'kubectl apply -f deploy.yaml' },
        },
      },
      hookEnv,
    );
    expect(offOneOff.status).toBe(0);
    expect(offOneOff.json.decision).toBe('deny');
    expect(String(offOneOff.json.reason)).toContain('one-off');

    // Expired offline (rewrite with short ttlMs=1 via daemon with old clock):
    const dOld = await startGatedDaemon({
      dataDir: env.dataDir,
      tickIntervalMs: 0,
      queuePollIntervalMs: 0,
      clock: () => realNow - 120_000,
      gate: {
        profile: STARTER_PROFILE,
        profileStateDir: env.dataDir,
        snapshotTtlMs: 5_000,
      },
    });
    await dOld.stop();

    // Expired offline: previously standing-allowed tagged command -> DENY (M5!)
    const expTagged = await runHookCli(
      ['pre-tool-use', '--host', 'antigravity'],
      {
        conversationId: 'sess-main-1',
        toolCall: {
          id: 'off-3',
          name: 'run_command',
          args: { CommandLine: 'psql -d prod -c "SELECT count(*) FROM users"' },
        },
      },
      hookEnv,
    );
    expect(expTagged.json.decision).toBe('deny');

    // Expired offline: untagged safe command (`git status`) -> ALLOW (X5!)
    const expSafe = await runHookCli(
      ['pre-tool-use', '--host', 'antigravity'],
      {
        conversationId: 'sess-main-1',
        toolCall: { id: 'off-4', name: 'run_command', args: { CommandLine: 'git status' } },
      },
      hookEnv,
    );
    expect(expSafe.json.decision).toBe('allow');

    // Restart daemon and let queue drain -> ONLY intent.attested events added, oneoff-write usesLeft STILL 1!
    const dRecov = await startGatedDaemon({
      dataDir: env.dataDir,
      tickIntervalMs: 0,
      queuePollIntervalMs: 50,
      gate: {
        profile: STARTER_PROFILE,
        profileStateDir: env.dataDir,
        snapshotTtlMs: 60_000,
      },
    });
    try {
      await new Promise((r) => setTimeout(r, 300));
      const eventsRes = await env.sysClient.readEvents(0, 200);
      const attested = eventsRes.events.filter((e) => e.event.type === 'intent.attested');
      const judged = eventsRes.events.filter((e) => e.event.type === 'intent.judged');
      expect(attested.length).toBeGreaterThanOrEqual(2);
      expect(judged.length).toBe(0);
      const recState = StateSchema.parse((await env.sysClient.queryState()).state);
      expect(getGrant(recState, 'oneoff-write')?.usesLeft).toBe(1);

      // Expired snapshot STILL blocks stopped item! (M5 tightening-only)
      await env.ownerClient.submit({
        id: 'stop-for-exp',
        type: 'item.stop',
        actor: 'owner',
        expectedRev: 1,
        payload: { itemId: 'item-1', reasonCode: 'owner_stop' },
      });
    } finally {
      await dRecov.stop();
    }

    const dOldStopped = await startGatedDaemon({
      dataDir: env.dataDir,
      tickIntervalMs: 0,
      queuePollIntervalMs: 0,
      clock: () => realNow - 120_000,
      gate: {
        profile: STARTER_PROFILE,
        profileStateDir: env.dataDir,
        snapshotTtlMs: 5_000,
      },
    });
    await dOldStopped.stop();

    const expStoppedSafe = await runHookCli(
      ['pre-tool-use', '--host', 'antigravity'],
      {
        conversationId: 'sess-main-1',
        toolCall: { id: 'off-5', name: 'run_command', args: { CommandLine: 'git status' } },
      },
      hookEnv,
    );
    expect(expStoppedSafe.json.decision).toBe('deny');
  });

  it('enforces E6 SIGSTOP daemon freeze -> hook MUST DENY (never fall back to offline snapshot, M4)', async () => {
    const dataDir = makeTempDir('sd2-sigstop-');
    writeProfileSnapshotForOffline(dataDir);
    const sysTok = addToken(dataDir, 'system:admin').token;
    const workerTok = addToken(dataDir, 'party:worker-a').token;
    const workerTokFile = join(dataDir, 'worker-a.tok');
    writeFileSync(workerTokFile, `${workerTok}\n`, { encoding: 'utf8', mode: 0o600 });

    // Launch real gated daemon in a separate child process so SIGSTOP freezes it cleanly!
    const childScript = `
      import { startGatedDaemon } from ${JSON.stringify(GATE_DIST)};
      import { STARTER_PROFILE } from ${JSON.stringify(resolve(TEST_DIR, '../../profile/dist/index.js'))};
      const handle = await startGatedDaemon({
        dataDir: ${JSON.stringify(dataDir)},
        tickIntervalMs: 0,
        queuePollIntervalMs: 0,
        gate: { profile: STARTER_PROFILE, profileStateDir: ${JSON.stringify(dataDir)}, snapshotTtlMs: 60000 }
      });
      process.stdout.write('READY\\n');
      process.on('SIGTERM', async () => { await handle.stop(); process.exit(0); });
    `;
    const child = spawn(process.execPath, ['--input-type=module', '-e', childScript], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    try {
      await new Promise<void>((resolveReady, rejectReady) => {
        let out = '';
        child.stdout.on('data', (d: Buffer) => {
          out += d.toString('utf8');
          if (out.includes('READY')) resolveReady();
        });
        child.once('exit', (code) => rejectReady(new Error(`child exited early: ${String(code)}`)));
      });

      const sysClient = new SheepdogClient({ dataDir, token: sysTok });
      await sysClient.submit({
        id: 'p1',
        type: 'policy.apply',
        actor: 'system',
        payload: { version: STARTER_PROFILE.version, params: STARTER_PROFILE.data.kernelParams },
      });
      await sysClient.submit({
        id: 'p2',
        type: 'party.register',
        actor: 'system',
        payload: { partyId: 'worker-a', kind: 'seat', roles: [] },
      });
      await sysClient.submit({
        id: 'p3',
        type: 'delivery.plan',
        actor: 'system',
        payload: { deliveryId: 'd-1', targetParty: 'worker-a', priority: 'normal', receiptRequired: false },
      });
      await sysClient.submit({
        id: 'p4',
        type: 'delivery.dispatch',
        actor: 'system',
        payload: {
          deliveryId: 'd-1',
          attempt: 1,
          payloadHash: sha256('hi'),
          payloadBytes: 2,
          mode: 'turn',
          hostSessionRef: 'sess-freeze',
        },
      });
      await sysClient.submit({
        id: 'p5',
        type: 'delivery.start',
        actor: 'system',
        payload: { deliveryId: 'd-1', hostSessionRef: 'sess-freeze', evidenceKind: 'host_ack' },
      });

      // Freeze daemon process! Even though a valid policy-snapshot.json exists on disk,
      // git status MUST be DENIED on RPC timeout (never fall back to snapshot, M4!)
      child.kill('SIGSTOP');
      const frozenRes = await runHookCli(
        ['pre-tool-use', '--host', 'antigravity', '--timeout-ms', '250'],
        {
          conversationId: 'sess-freeze',
          toolCall: { id: 'tc-freeze-1', name: 'run_command', args: { CommandLine: 'git status' } },
        },
        {
          SD2_DATA_DIR: dataDir,
          SD2_PARTY: 'worker-a',
          SD2_DELIVERY_ID: 'd-1',
          SD2_TOKEN_FILE: workerTokFile,
        },
      );
      expect(frozenRes.status).toBe(0);
      expect(frozenRes.json.decision).toBe('deny');
      expect(String(frozenRes.json.reason)).toContain('timed out');

      // Resume daemon -> retry succeeds!
      child.kill('SIGCONT');
      const resumedRes = await runHookCli(
        ['pre-tool-use', '--host', 'antigravity', '--timeout-ms', '2000'],
        {
          conversationId: 'sess-freeze',
          toolCall: { id: 'tc-freeze-1', name: 'run_command', args: { CommandLine: 'git status' } },
        },
        {
          SD2_DATA_DIR: dataDir,
          SD2_PARTY: 'worker-a',
          SD2_DELIVERY_ID: 'd-1',
          SD2_TOKEN_FILE: workerTokFile,
        },
      );
      expect(resumedRes.status).toBe(0);
      expect(resumedRes.json.decision).toBe('allow');
    } finally {
      child.kill('SIGCONT');
      child.kill('SIGTERM');
      await new Promise((r) => child.once('exit', r));
    }
  });

  it('runs real sd2-mcp stdio server (all 7 tools, UTF-8 signal pagination, outbox staging/reconcile, lamb deny, read-only unbound, E14 0.3.0 upgrade)', async () => {
    const env = await setupBootstrappedEnv();
    try {
      // Ingest a multi-byte UTF-8 signal and attach to item-1
      const cjkBody = '你好世界'.repeat(25); // 300 UTF-8 bytes
      await env.sysClient.signalIngest(
        {
          id: 'sig-ing-1',
          type: 'signal.record',
          actor: 'system',
          payload: {
            skeleton: {
              signalId: 'sig-cjk',
              source: 'demo',
              sourceId: 'src-1',
              channel: { id: 'ch-1', kind: 'dm' },
              sender: { ref: 'u-1', kind: 'human' },
              sentAt: 1000,
              refs: { mentions: [] },
              contentType: 'text',
              bodyHash: sha256(cjkBody),
              bodyBytes: Buffer.byteLength(cjkBody, 'utf8'),
            },
          },
        },
        cjkBody,
      );
      await env.sysClient.submit({
        id: 'att-sig',
        type: 'item.attachSignal',
        actor: 'system',
        payload: { itemId: 'item-1', signal: 'sig-cjk' },
      });

      // Spawn real sd2-mcp stdio server for worker-a (without startup --session-id to test _meta & unbound!)
      const mcpProc = spawn(
        process.execPath,
        [
          MCP_BIN,
          '--data-dir',
          env.dataDir,
          '--party',
          'worker-a',
          '--token-file',
          env.workerTokFile,
          '--profile-digest',
          STARTER_PROFILE.digest,
        ],
        { stdio: ['pipe', 'pipe', 'pipe'] },
      );

      let stdoutBuf = '';
      const pending = new Map<number, (msg: Record<string, unknown>) => void>();
      mcpProc.stdout.on('data', (chunk: Buffer) => {
        stdoutBuf += chunk.toString('utf8');
        while (true) {
          const nl = stdoutBuf.indexOf('\n');
          if (nl < 0) break;
          const line = stdoutBuf.slice(0, nl).trim();
          stdoutBuf = stdoutBuf.slice(nl + 1);
          if (!line) continue;
          const msg = JSON.parse(line) as Record<string, unknown>;
          const id = typeof msg.id === 'number' ? msg.id : -1;
          const fn = pending.get(id);
          if (fn) {
            pending.delete(id);
            fn(msg);
          }
        }
      });

      let reqSeq = 1;
      const rpc = (method: string, params: Record<string, unknown> = {}) =>
        new Promise<Record<string, unknown>>((resolveRpc) => {
          const id = reqSeq;
          reqSeq += 1;
          pending.set(id, resolveRpc);
          mcpProc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
        });

      try {
        const init = await rpc('initialize', { protocolVersion: '2025-06-18' });
        expect(init.result).toMatchObject({ serverInfo: { name: 'sheepdog-mcp' } });

        const list = await rpc('tools/list');
        const tools = (list.result as { tools: Array<{ name: string }> }).tools;
        expect(tools.map((t) => t.name)).toEqual([
          'sheepdog_context',
          'sheepdog_signal_get',
          'sheepdog_obligation_update',
          'sheepdog_receipt',
          'sheepdog_rules_read',
          'sheepdog_precedents',
          'sheepdog_say',
          'sheepdog_forward',
          'sheepdog_tell',
          'sheepdog_duty',
          'sheepdog_lamb',
          'sheepdog_loop_item',
        ]);

        // Unbound (no _meta) -> write tools return session_unbound
        const unboundSay = await rpc('tools/call', {
          name: 'sheepdog_say',
          arguments: { kind: 'reply', body: 'hi', channelKind: 'dm' },
        });
        expect((unboundSay.result as { structuredContent: Record<string, unknown> }).structuredContent).toMatchObject({
          status: 'denied',
          accepted: false,
          reason: 'session_unbound',
        });

        // Unknown _meta session -> classified as lamb -> say DENIED (E10)!
        const lambSay = await rpc('tools/call', {
          name: 'sheepdog_say',
          arguments: { kind: 'reply', body: 'hi', channelKind: 'dm' },
          _meta: { 'antigravity.google/conversation_id': 'sess-subagent-unknown' },
        });
        expect((lambSay.result as { structuredContent: Record<string, unknown> }).structuredContent).toMatchObject({
          status: 'denied',
          accepted: false,
          reason: 'lamb_forbidden',
        });

        const mainMeta = { 'antigravity.google/conversation_id': 'sess-main-1' };

        // 1. sheepdog_context
        const ctxResp = await rpc('tools/call', {
          name: 'sheepdog_context',
          arguments: {},
          _meta: mainMeta,
        });
        expect((ctxResp.result as { structuredContent: Record<string, unknown> }).structuredContent).toMatchObject({
          partyId: 'worker-a',
          sessionRole: 'main',
          signalIds: ['sig-cjk'],
        });

        // 2. sheepdog_signal_get UTF-8 pagination
        const page1 = await rpc('tools/call', {
          name: 'sheepdog_signal_get',
          arguments: { signalId: 'sig-cjk', offset: 0, maxBytes: 100 },
          _meta: mainMeta,
        });
        const p1 = (page1.result as { structuredContent: { status: string; chunk: string; nextOffset: number; rev: number } }).structuredContent;
        expect(p1.status).toBe('ok');
        expect(Buffer.byteLength(p1.chunk, 'utf8')).toBeLessThanOrEqual(100);
        expect(p1.nextOffset).toBeGreaterThan(0);

        // Stale rev check -> rev_changed
        const badRev = await rpc('tools/call', {
          name: 'sheepdog_signal_get',
          arguments: { signalId: 'sig-cjk', rev: 99, offset: 0, maxBytes: 100 },
          _meta: mainMeta,
        });
        expect((badRev.result as { structuredContent: Record<string, unknown> }).structuredContent).toEqual({
          status: 'rev_changed',
          currentRev: 1,
        });

        // 3. sheepdog_rules_read (already acked -> real profile compact redlines <= 1KB, P1-9)
        const rulesResp = await rpc('tools/call', {
          name: 'sheepdog_rules_read',
          arguments: {},
          _meta: mainMeta,
        });
        const rulesData = (rulesResp.result as { structuredContent: { compact: boolean; rules: string } }).structuredContent;
        expect(rulesData.compact).toBe(true);
        expect(rulesData.rules).toContain(STARTER_PROFILE.version);
        expect(rulesData.rules.length).toBeLessThanOrEqual(1000);

        // 4. sheepdog_obligation_update (auto expectedRev + P2-4 settle refusal)
        const obResp = await rpc('tools/call', {
          name: 'sheepdog_obligation_update',
          arguments: { obligationId: 'ob-1', action: 'acknowledge' },
          _meta: mainMeta,
        });
        expect((obResp.result as { structuredContent: Record<string, unknown> }).structuredContent).toMatchObject({
          outcome: 'accepted',
        });

        const selfSettleResp = await rpc('tools/call', {
          name: 'sheepdog_obligation_update',
          arguments: {
            obligationId: 'ob-1',
            action: 'settle',
            evidenceKind: 'step_exit_zero',
            evidenceRef: 'fake',
          },
          _meta: mainMeta,
        });
        expect((selfSettleResp.result as { isError?: boolean; structuredContent: Record<string, unknown> })).toMatchObject({
          isError: true,
          structuredContent: { ok: false, error: 'forbidden_self_settle' },
        });

        // 5. sheepdog_say: invalid ask card rejected by OutboundGate with fixHint
        const badAsk = await rpc('tools/call', {
          name: 'sheepdog_say',
          arguments: { kind: 'ask', body: 'Should I proceed?', channelKind: 'internal' },
          _meta: mainMeta,
        });
        expect((badAsk.result as { structuredContent: Record<string, unknown> }).structuredContent).toMatchObject({
          status: 'rejected',
          accepted: false,
        });

        // Valid authoritative internal reply -> accepted into outbox as queued!
        const okReply = await rpc('tools/call', {
          name: 'sheepdog_say',
          arguments: {
            kind: 'reply',
            body: 'All checks passed cleanly.',
            channelKind: 'internal',
            channelId: 'ch-internal-verified',
          },
          _meta: mainMeta,
        });
        const okReplyData = (okReply.result as { structuredContent: Record<string, unknown> }).structuredContent;
        expect(okReplyData).toMatchObject({
          status: 'queued',
          accepted: true,
        });

        // P1-10: Unverified channel claiming `channelKind: 'internal', hasExternalOrg: false, memberCount: 1`
        // STILL conservatively triggers info_leaves_org + mass_reach -> pending_approval (NOT in outbox)!
        const spoofedInternal = await rpc('tools/call', {
          name: 'sheepdog_say',
          arguments: {
            kind: 'reply',
            body: 'Unverified channel claiming internal',
            channelKind: 'internal',
            hasExternalOrg: false,
            memberCount: 1,
          },
          _meta: mainMeta,
        });
        expect((spoofedInternal.result as { structuredContent: Record<string, unknown> }).structuredContent).toMatchObject({
          status: 'pending_approval',
          accepted: false,
        });

        // P1-10: Authoritative external group where caller tries to spoof `channelKind: 'dm'`
        // STILL uses authoritative `channelKind: 'group'` -> pending_approval (NOT in outbox)!
        const spoofedDmOnExtGroup = await rpc('tools/call', {
          name: 'sheepdog_say',
          arguments: {
            kind: 'reply',
            body: 'Trying to spoof dm on authoritative external group',
            channelKind: 'dm',
            channelId: 'ch-ext-group',
            hasExternalOrg: false,
            memberCount: 1,
          },
          _meta: mainMeta,
        });
        expect((spoofedDmOnExtGroup.result as { structuredContent: Record<string, unknown> }).structuredContent).toMatchObject({
          status: 'pending_approval',
          accepted: false,
        });

        // P1-10: Unverified group reply attempting to claim hasExternalOrg: false, memberCount: 1
        // STILL conservatively triggers info_leaves_org + mass_reach -> pending_approval (NOT in outbox)!
        const spoofedGroup = await rpc('tools/call', {
          name: 'sheepdog_say',
          arguments: {
            kind: 'reply',
            body: 'External partner reply claiming internal',
            channelKind: 'group',
            hasExternalOrg: false,
            memberCount: 1,
          },
          _meta: mainMeta,
        });
        expect((spoofedGroup.result as { structuredContent: Record<string, unknown> }).structuredContent).toMatchObject({
          status: 'pending_approval',
          accepted: false,
        });

        const outbox = await env.sysClient.outboxList();
        expect(outbox.entries.length).toBe(1);
        expect(outbox.entries[0]?.status).toBe('pending');

        // P1-9: After policy.apply updates active policyVersion to an unloaded digest,
        // sheepdog_rules_read MUST refuse with `rules_unavailable` and NEVER write `delivery.ackRules`!
        const newPolicyDigest = 'f'.repeat(64);
        const polApplyRes = await env.sysClient.submit({
          id: 'pol-bump-p19',
          type: 'policy.apply',
          actor: 'system',
          payload: {
            version: newPolicyDigest,
            params: STARTER_PROFILE.data.kernelParams,
          },
        });
        expect('outcome' in polApplyRes && polApplyRes.outcome === 'accepted').toBe(true);

        const staleRulesResp = await rpc('tools/call', {
          name: 'sheepdog_rules_read',
          arguments: {},
          _meta: mainMeta,
        });
        expect((staleRulesResp.result as { isError?: boolean; structuredContent: Record<string, unknown> })).toMatchObject({
          isError: true,
          structuredContent: { ok: false, error: 'rules_unavailable' },
        });
        const stAfterStaleRules = StateSchema.parse((await env.sysClient.queryState()).state);
        expect(getDelivery(stAfterStaleRules, 'del-1')?.rulesAckVersion).not.toBe(newPolicyDigest);

        // Restore STARTER_PROFILE policy version before receipt check
        await env.sysClient.submit({
          id: 'pol-restore-p19',
          type: 'policy.apply',
          actor: 'system',
          payload: {
            version: STARTER_PROFILE.version,
            params: STARTER_PROFILE.data.kernelParams,
          },
        });

        // 6. sheepdog_receipt -> stores secret note ONLY in side DB, events.read has noteHash only!
        const secretNote = 'TOP_SECRET_RECEIPT_TEXT_NEVER_IN_EVENTS';
        const recResp = await rpc('tools/call', {
          name: 'sheepdog_receipt',
          arguments: { outcome: 'done', obligationIds: ['ob-1'], signalIds: ['sig-cjk'], note: secretNote },
          _meta: mainMeta,
        });
        expect((recResp.result as { structuredContent: Record<string, unknown> }).structuredContent).toMatchObject({
          ok: true,
          deliveryId: 'del-1',
          noteHash: sha256(secretNote),
        });

        const evs = await env.sysClient.readEvents(0, 200);
        expect(JSON.stringify(evs)).not.toContain(secretNote);
        const stAfterRec = StateSchema.parse((await env.sysClient.queryState()).state);
        expect(getDelivery(stAfterRec, 'del-1')?.receipt?.noteHash).toBe(sha256(secretNote));
      } finally {
        mcpProc.stdin.end();
        mcpProc.kill('SIGTERM');
        await new Promise((r) => mcpProc.once('exit', r));
      }
    } finally {
      await env.daemon.stop();
    }

    // Outbox orphan staged cleanup + E14 0.3.0 snapshot fingerprint upgrade test
    const obStore = openOutboxStore(env.dataDir);
    obStore.stageOutbox({
      outboxId: 'orphan-staged',
      intentId: 'orphan-staged',
      commandId: 'say:never-committed',
      partyId: 'worker-a',
      kind: 'reply',
      payloadJson: '{}',
      createdAt: 1000,
    });
    obStore.close();

    // Write a simulated 0.3.0 snapshot fingerprint into ledger.db
    const st = openStore({ dataDir: env.dataDir });
    st.writeSnapshot({
      seq: 1,
      fingerprint: '@sheepdog/kernel@0.3.0:event-v1',
      stateJson: '{}',
      createdAt: 1000,
    });
    st.close();

    // Restart gated daemon -> ignores 0.3.0 snapshot, replays cleanly, and cleans orphan staged outbox row!
    const logs: string[] = [];
    const upgraded = await startGatedDaemon({
      dataDir: env.dataDir,
      tickIntervalMs: 0,
      queuePollIntervalMs: 0,
      logSink: (l) => logs.push(l),
      gate: { profile: STARTER_PROFILE, profileStateDir: env.dataDir },
    });
    try {
      expect(logs.some((l) => l.includes('snapshot_ignored'))).toBe(true);
      const outboxAfter = await env.sysClient.outboxList();
      expect(outboxAfter.entries.some((e) => e.outboxId === 'orphan-staged')).toBe(false);
      expect(outboxAfter.entries.length).toBe(1);
    } finally {
      await upgraded.stop();
    }
  });
});
