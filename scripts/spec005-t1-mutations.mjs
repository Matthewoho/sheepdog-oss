#!/usr/bin/env node
/**
 * Spec 005 T1 Source Mutation Verification Harness (M1–M16).
 *
 * Exports a clean isolated copy of the repository (`git archive HEAD` when inside git,
 * or clean directory copy excluding node_modules/.turbo in unpacked tarballs), builds
 * all 15 packages, applies each of the 16 Spec 005 §6.3 source mutations one at a time,
 * rebuilds the mutated package, runs the guarding test suite WITHOUT altering any test,
 * and verifies 16/16 mutations turn RED (non-zero exit).
 */
import { execFileSync, spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SCRIPT_DIR, '..');

const MUTATIONS = [
  {
    id: 'M1',
    desc: 'Delete item_stopped/delivery_cancelled check inside kernel intent.judge',
    relFile: 'packages/kernel/src/grant-intent.ts',
    old: `  const effectiveItemId = intent.itemId ?? delivery?.itemId;
  if (effectiveItemId !== undefined) {
    const item = getById(state.items, effectiveItemId);
    if (item !== undefined && item.stop !== undefined) {
      return 'item_stopped';
    }
  }

  if (delivery !== undefined && delivery.status === 'cancelled') {
    return 'delivery_cancelled';
  }`,
    next: `  const effectiveItemId = intent.itemId ?? delivery?.itemId;
  if (Number('0') === 1 && effectiveItemId !== undefined) {
    const item = getById(state.items, effectiveItemId);
    if (item !== undefined && item.stop !== undefined) {
      return 'item_stopped';
    }
  }

  if (Number('0') === 1 && delivery !== undefined && delivery.status === 'cancelled') {
    return 'delivery_cancelled';
  }`,
    buildPkgs: ['@sheepdog/kernel'],
    testCmd: ['pnpm', '--filter', '@sheepdog/gate', 'exec', 'vitest', 'run', 'test/gate-e2e.test.ts'],
  },
  {
    id: 'M2',
    desc: 'Move stop hard-gate after one_off grant consumption in kernel intent.judgeBatch',
    relFile: 'packages/kernel/src/grant-intent.ts',
    old: `  const allGrantValues = valuesOf(state.grants);
  const evaluations: SingleIntentEvaluation[] = [];
  let aggregateDecision: Effect = 'allow';
  for (const intent of intents) {
    const evalResult = evaluateIntentWithHardGates(state, policy, allGrantValues, cmd.at, intent);
    evaluations.push(evalResult);
    aggregateDecision = strictestEffect(aggregateDecision, evalResult.decision);
  }

  const shouldConsume = aggregateDecision === 'allow' || aggregateDecision === 'allow_report';`,
    next: `  const allGrantValues = valuesOf(state.grants);
  const evaluations: SingleIntentEvaluation[] = [];
  let aggregateDecision: Effect = 'allow';
  let preHardAggregate: Effect = 'allow';
  for (const intent of intents) {
    const rawEval = evaluateSingleIntent(allGrantValues, cmd.at, intent);
    preHardAggregate = strictestEffect(preHardAggregate, rawEval.decision);
    const hardDenyReason = checkIntentHardDeny(state, policy, intent);
    const evalResult: SingleIntentEvaluation =
      hardDenyReason !== undefined
        ? { ...rawEval, decision: 'deny', denyReason: hardDenyReason }
        : rawEval;
    evaluations.push(evalResult);
    aggregateDecision = strictestEffect(aggregateDecision, evalResult.decision);
  }

  const shouldConsume = preHardAggregate === 'allow' || preHardAggregate === 'allow_report';`,
    buildPkgs: ['@sheepdog/kernel'],
    testCmd: ['pnpm', '--filter', '@sheepdog/gate', 'exec', 'vitest', 'run', 'test/gate-e2e.test.ts'],
  },
  {
    id: 'M3',
    desc: 'Allow one_off grant to succeed in offline snapshot evaluation',
    relFile: 'packages/policy/src/gates.ts',
    old: "      if (g !== undefined && g.kind === 'one_off') {\n        reliedOnOneOff = true;\n      }",
    next: "      if (Number('0') === 1 && g !== undefined && g.kind === 'one_off') {\n        reliedOnOneOff = true;\n      }",
    buildPkgs: ['@sheepdog/policy'],
    testCmd: ['pnpm', '--filter', '@sheepdog/gate', 'exec', 'vitest', 'run', 'test/gate-e2e.test.ts'],
  },
  {
    id: 'M4',
    desc: 'Fall back to offline snapshot on sd2-hook RPC timeout (SIGSTOP daemon freeze)',
    relFile: 'packages/hooks/src/hot-path.ts',
    old: "  if (rpcOutcome.kind === 'timeout_or_error') {",
    next: "  if (Number('0') === 1 && rpcOutcome.kind === 'timeout_or_error') {",
    buildPkgs: ['@sheepdog/hooks'],
    testCmd: ['pnpm', '--filter', '@sheepdog/gate', 'exec', 'vitest', 'run', 'test/gate-e2e.test.ts'],
  },
  {
    id: 'M5',
    desc: 'Allow expired offline snapshot to keep trusting relaxing standing grants',
    relFile: 'packages/policy/src/gates.ts',
    old: '    now - snapshot.capturedAt > snapshot.ttlMs;',
    next: "    Number('0') === 1 && now - snapshot.capturedAt > snapshot.ttlMs;",
    buildPkgs: ['@sheepdog/policy'],
    testCmd: ['pnpm', '--filter', '@sheepdog/gate', 'exec', 'vitest', 'run', 'test/gate-e2e.test.ts'],
  },
  {
    id: 'M6',
    desc: 'Generate fresh non-idempotent commandId and bypass pairing cache on every gate.toolCall',
    relFile: 'packages/gate/src/gate-extension.ts',
    old: '          const commandId = `gate:${pairKey.slice(0, 40)}`;\n\n          // Check pairing cache / replay idempotency\n          const cached = callCache.get(pairKey);',
    next: "          const commandId = `gate:${pairKey.slice(0, 32)}:${String(Math.random()).slice(2, 10)}`;\n\n          // Check pairing cache / replay idempotency\n          const cached = Number('0') === 1 ? callCache.get(pairKey) : undefined;",
    buildPkgs: ['@sheepdog/gate'],
    testCmd: ['pnpm', '--filter', '@sheepdog/gate', 'exec', 'vitest', 'run', 'test/gate-e2e.test.ts'],
  },
  {
    id: 'M7',
    desc: 'Allow duplicate delivery.dispatch when delivery is already dispatched',
    relFile: 'packages/kernel/src/delivery.ts',
    old: "  if (delivery.status !== 'queued') {",
    next: "  if (delivery.status !== 'queued' && delivery.status !== 'dispatched') {",
    buildPkgs: ['@sheepdog/kernel'],
    testCmd: ['pnpm', '--filter', '@sheepdog/kernel', 'exec', 'vitest', 'run', 'test/kernel-v040.test.ts'],
  },
  {
    id: 'M8',
    desc: 'Verify transcript by raw full-file scan ignoring user-role boundary',
    relFile: 'packages/host-antigravity/src/transcript.ts',
    old: `      if (entryType !== 'USER_INPUT') {
        continue;
      }
      if (source === 'MODEL' || source === 'SYSTEM') {
        continue;
      }`,
    next: `      if (Number('0') === 1 && entryType !== 'USER_INPUT') {
        continue;
      }
      if (Number('0') === 1 && (source === 'MODEL' || source === 'SYSTEM')) {
        continue;
      }`,
    buildPkgs: ['@sheepdog/host-antigravity'],
    testCmd: ['pnpm', '--filter', '@sheepdog/host-antigravity', 'exec', 'vitest', 'run'],
  },
  {
    id: 'M9',
    desc: 'Compute 40KB delivery byte gate using UTF-16 .length instead of UTF-8 byte length',
    relFile: 'packages/delivery/src/bytes.ts',
    old: 'export function utf8ByteLength(text: string): number {\n  return utf8Encoder.encode(text).byteLength;\n}',
    next: 'export function utf8ByteLength(text: string): number {\n  return text.length;\n}',
    buildPkgs: ['@sheepdog/delivery'],
    testCmd: ['pnpm', '--filter', '@sheepdog/gate', 'exec', 'vitest', 'run', 'test/spec005-hosts-e2e.test.ts'],
  },
  {
    id: 'M10',
    desc: 'Remove Stop gate daemonBlockCount loop cap',
    relFile: 'packages/delivery/src/stop-matrix.ts',
    old: '  if (input.daemonBlockCount >= maxBlocks) {',
    next: "  if (Number('0') === 1 && input.daemonBlockCount >= maxBlocks) {",
    buildPkgs: ['@sheepdog/delivery'],
    testCmd: ['pnpm', '--filter', '@sheepdog/gate', 'exec', 'vitest', 'run', 'test/gate-e2e.test.ts'],
  },
  {
    id: 'M11',
    desc: 'Kill only leader pid instead of entire -pgid process group',
    relFile: 'packages/delivery/src/runner/process-group.ts',
    old: "    process.kill(-pgid, 'SIGTERM');",
    next: "    process.kill(pgid, 'SIGTERM');",
    extraReplace: ["process.kill(-pgid, 'SIGKILL');", "process.kill(pgid, 'SIGKILL');"],
    buildPkgs: ['@sheepdog/delivery'],
    testCmd: [
      'pnpm',
      '--filter',
      '@sheepdog/delivery',
      'exec',
      'vitest',
      'run',
      'test/runner-and-process-group.test.ts',
    ],
  },
  {
    id: 'M12',
    desc: 'Delete un-overridable self_protection hard gate in kernel',
    relFile: 'packages/kernel/src/grant-intent.ts',
    old: "  if (intent.hardDeny === 'self_protection') {\n    return 'self_protection';\n  }",
    next: "  if (Number('0') === 1 && intent.hardDeny === 'self_protection') {\n    return 'self_protection';\n  }",
    buildPkgs: ['@sheepdog/kernel'],
    testCmd: ['pnpm', '--filter', '@sheepdog/gate', 'exec', 'vitest', 'run', 'test/gate-e2e.test.ts'],
  },
  {
    id: 'M13',
    desc: 'Treat writer_busy as ordinary protocol error instead of keep_queued_wait_idle',
    relFile: 'packages/delivery/src/host-contract.ts',
    old: "  writer_busy: 'keep_queued_wait_idle',",
    next: "  writer_busy: 'fail_attempt_backoff_then_quarantine',",
    buildPkgs: ['@sheepdog/delivery'],
    testCmd: ['pnpm', '--filter', '@sheepdog/gate', 'exec', 'vitest', 'run', 'test/spec005-hosts-e2e.test.ts'],
  },
  {
    id: 'M14',
    desc: 'Treat unknown managed sessionId as main instead of lamb',
    relFile: 'packages/delivery/src/session-index.ts',
    old: `    // Case 2: Managed caller with unknown/foreign sessionId -> treat strictly as subagent ('lamb')!
    const itemId = validDeliveryById?.itemId;
    const stopped =
      (itemId !== undefined && index.stoppedItems.has(itemId)) ||
      validDeliveryById?.status === 'cancelled';
    return {
      sessionRole: 'lamb',`,
    next: `    // Case 2: MUTATED
    const itemId = validDeliveryById?.itemId;
    const stopped =
      (itemId !== undefined && index.stoppedItems.has(itemId)) ||
      validDeliveryById?.status === 'cancelled';
    return {
      sessionRole: 'main',`,
    buildPkgs: ['@sheepdog/delivery'],
    testCmd: ['pnpm', '--filter', '@sheepdog/gate', 'exec', 'vitest', 'run', 'test/gate-e2e.test.ts'],
  },
  {
    id: 'M15',
    desc: 'Spread ambient process.env into buildAgentApiEnv (cross-project env pollution)',
    relFile: 'packages/host-antigravity/src/agentapi.ts',
    old: '  const out: Record<string, string> = {\n    PATH: basePath,',
    next: '  const inherited: Record<string, string> = {};\n  for (const [k, v] of Object.entries(process.env)) {\n    if (v !== undefined) inherited[k] = v;\n  }\n  const out: Record<string, string> = {\n    ...inherited,\n    PATH: basePath,',
    buildPkgs: ['@sheepdog/host-antigravity'],
    testCmd: ['pnpm', '--filter', '@sheepdog/host-antigravity', 'exec', 'vitest', 'run'],
  },
  {
    id: 'M16',
    desc: 'Skip hook_untrusted hash check in CodexAppServerClient.verifyHookTrust()',
    relFile: 'packages/host-codex/src/app-server-client.ts',
    old: '    const liveHooks = await this.listHooks();',
    next: "    if (Number('0') === 0) return;\n    const liveHooks = await this.listHooks();",
    buildPkgs: ['@sheepdog/host-codex'],
    testCmd: ['pnpm', '--filter', '@sheepdog/host-codex', 'exec', 'vitest', 'run'],
  },
];

function exportCleanCopy(destDir) {
  if (existsSync(join(REPO_ROOT, '.git'))) {
    const archive = spawnSync('git', ['-C', REPO_ROOT, 'archive', 'HEAD'], {
      maxBuffer: 256 * 1024 * 1024,
    });
    if (archive.status !== 0) {
      throw new Error(`git archive HEAD failed: ${String(archive.stderr)}`);
    }
    const extract = spawnSync('tar', ['-x', '-C', destDir], { input: archive.stdout });
    if (extract.status !== 0) {
      throw new Error(`tar extract failed: ${String(extract.stderr)}`);
    }
    return;
  }
  cpSync(REPO_ROOT, destDir, {
    recursive: true,
    filter: (src) => {
      const rel = src.slice(REPO_ROOT.length);
      if (
        rel.includes('/node_modules') ||
        rel.includes('/.turbo') ||
        rel.includes('/dist') ||
        rel.includes('/.git')
      ) {
        return false;
      }
      return true;
    },
  });
}

function runChecked(cmd, args, cwd) {
  const res = spawnSync(cmd, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  if (res.status !== 0) {
    throw new Error(`${cmd} ${args.join(' ')} failed (${String(res.status)}):\n${res.stdout}\n${res.stderr}`);
  }
}

function main() {
  const workDir = mkdtempSync(join(tmpdir(), 'sd2-spec005-t1-'));
  let killed = 0;
  const results = [];

  try {
    exportCleanCopy(workDir);
    execFileSync('pnpm', ['install', '--frozen-lockfile', '--silent'], { cwd: workDir, stdio: 'inherit' });
    runChecked('pnpm', ['build'], workDir);

    // P2-4: Run unmutated baseline on every unique guarding test suite first so RED kills are trustworthy!
    const seenBaseline = new Set();
    for (const m of MUTATIONS) {
      const key = m.testCmd.join(' ');
      if (seenBaseline.has(key)) continue;
      seenBaseline.add(key);
      runChecked(m.testCmd[0], m.testCmd.slice(1), workDir);
    }
    console.log(`[BASELINE] ${String(seenBaseline.size)}/${String(seenBaseline.size)} unmutated suites GREEN`);

    for (const m of MUTATIONS) {
      const target = join(workDir, m.relFile);
      const orig = readFileSync(target, 'utf8');
      if (!orig.includes(m.old)) {
        results.push({ id: m.id, desc: m.desc, status: 'PATTERN_NOT_FOUND' });
        console.log(`[${m.id}] PATTERN_NOT_FOUND in ${m.relFile}`);
        continue;
      }
      let mutated = orig.replace(m.old, m.next);
      if (m.extraReplace) {
        mutated = mutated.replace(m.extraReplace[0], m.extraReplace[1]);
      }

      const t0 = Date.now();
      try {
        writeFileSync(target, mutated, 'utf8');
        let buildOk = true;
        for (const pkg of m.buildPkgs) {
          const bRes = spawnSync('pnpm', ['--filter', pkg, 'build'], {
            cwd: workDir,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'pipe'],
          });
          if (bRes.status !== 0) {
            buildOk = false;
            results.push({ id: m.id, desc: m.desc, status: 'BUILD_FAILED' });
            console.log(`[${m.id}] BUILD_FAILED (${pkg}) - ${m.desc}\n${bRes.stderr}`);
            break;
          }
        }
        if (!buildOk) continue;

        const testRes = spawnSync(m.testCmd[0], m.testCmd.slice(1), {
          cwd: workDir,
          encoding: 'utf8',
          timeout: 60_000,
        });
        const dt = ((Date.now() - t0) / 1000).toFixed(2);
        const timedOut = testRes.error && testRes.error.code === 'ETIMEDOUT';
        const status = timedOut
          ? 'TIMED_OUT'
          : testRes.status !== 0
            ? 'KILLED_RED'
            : 'SURVIVED_GREEN';
        if (status === 'KILLED_RED') killed += 1;
        results.push({ id: m.id, desc: m.desc, status, exitCode: testRes.status, seconds: Number(dt) });
        console.log(`[${m.id}] ${status} (${dt}s) - ${m.desc}`);
      } finally {
        writeFileSync(target, orig, 'utf8');
        for (const pkg of m.buildPkgs) {
          runChecked('pnpm', ['--filter', pkg, 'build'], workDir);
        }
      }
    }

    console.log(`\nSpec 005 T1 Summary: ${String(killed)}/${String(MUTATIONS.length)} KILLED (RED)`);
    process.exitCode = killed === MUTATIONS.length ? 0 : 1;
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

main();
