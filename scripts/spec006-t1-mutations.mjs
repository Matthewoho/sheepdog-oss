#!/usr/bin/env node
/**
 * Spec 006 T1 Source Mutation Verification Harness (M1–M16).
 *
 * Exports a clean isolated copy of the repository (`git archive HEAD` by default when inside git,
 * or clean working-tree copy via `--working-tree` or in unpacked tarballs), installs & builds all
 * packages, verifies unmutated baseline suites pass GREEN first, then applies each of the 16
 * Spec 006 §5 source mutations one at a time, rebuilds ONLY the mutated package(s), runs the
 * guarding test suite WITHOUT altering any test, and verifies 16/16 mutations turn KILLED_RED.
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
const USE_WORKING_TREE = process.argv.includes('--working-tree');

const MUTATIONS = [
  {
    id: 'M1',
    desc: 'Remove owner role enforcement in action.execute',
    edits: [
      {
        relFile: 'packages/gate/src/gate-extension.ts',
        old: `          if (!ownerCheck.ok) {
            const resp: ActionExecuteResult = {
              ok: true,
              outcome: 'forbidden_actor',
              askRef: ask.askRef,
              summary: \`Only the owner can act on this approval (\${ownerCheck.reason})\`,
              seq: ctx.getSeq(),
            };
            return { ok: true, result: resp };
          }
          const ownerPartyId = ownerCheck.partyId;`,
        next: `          if (Number('0') === 1 && !ownerCheck.ok) {
            const resp: ActionExecuteResult = {
              ok: true,
              outcome: 'forbidden_actor',
              askRef: ask.askRef,
              summary: \`Only the owner can act on this approval (\${ownerCheck.reason})\`,
              seq: ctx.getSeq(),
            };
            return { ok: true, result: resp };
          }
          const ownerPartyId = ownerCheck.ok ? ownerCheck.partyId : 'owner';`,
      },
    ],
    buildPkgs: ['@sheepdog/gate'],
    testCmd: ['pnpm', '--filter', '@sheepdog/cli', 'exec', 'vitest', 'run', 'test/spec006-wave1-e2e.test.ts'],
  },
  {
    id: 'M2',
    desc: "Remove status = 'open' CAS guard in pending_asks claim SQL",
    edits: [
      {
        relFile: 'packages/gate/src/outbox-store.ts',
        old: 'WHERE ask_ref = ? AND status = ? AND expires_at > ?',
        next: 'WHERE ask_ref = ? AND (status = ? OR 1 = 1) AND expires_at > ?',
      },
      {
        relFile: 'packages/gate/src/outbox-store.ts',
        old: 'WHERE ask_ref = ? AND status = ?\n              `)',
        next: 'WHERE ask_ref = ? AND (status = ? OR 1 = 1)\n              `)',
      },
    ],
    buildPkgs: ['@sheepdog/gate'],
    testCmd: ['pnpm', '--filter', '@sheepdog/cli', 'exec', 'vitest', 'run', 'test/spec006-wave1-e2e.test.ts'],
  },
  {
    id: 'M3',
    desc: 'Remove pending_asks / action_tokens expiry enforcement',
    edits: [
      {
        relFile: 'packages/gate/src/gate-extension.ts',
        old: 'if (token.expiresAt <= now || ask.expiresAt <= now) {',
        next: "if (Number('0') === 1 && (token.expiresAt <= now || ask.expiresAt <= now)) {",
      },
      {
        relFile: 'packages/gate/src/outbox-store.ts',
        old: 'WHERE ask_ref = ? AND status = ? AND expires_at > ?',
        next: 'WHERE ask_ref = ? AND status = ? AND (expires_at > ? OR 1 = 1)',
      },
    ],
    buildPkgs: ['@sheepdog/gate'],
    testCmd: ['pnpm', '--filter', '@sheepdog/cli', 'exec', 'vitest', 'run', 'test/spec006-wave1-e2e.test.ts'],
  },
  {
    id: 'M4',
    desc: 'Break approve vs deny mutual exclusion on shared pending_asks row',
    edits: [
      {
        relFile: 'packages/gate/src/gate-extension.ts',
        old: `          if (token.actionKind === 'deny') {
            const won = outboxStore.casPendingAskStatus({
              askRef: ask.askRef,
              fromStatus: 'open',
              toStatus: 'denied',
              resolvedBy: ownerPartyId,
              resolutionSummary: \`Denied by \${ownerPartyId} via \${p.senderSource}\`,
              requireUnexpiredAt: now,
              now,
            });
            if (!won) {`,
        next: `          if (token.actionKind === 'deny') {
            const won = outboxStore.casPendingAskStatus({
              askRef: ask.askRef,
              fromStatus: 'open',
              toStatus: 'denied',
              resolvedBy: ownerPartyId,
              resolutionSummary: \`Denied by \${ownerPartyId} via \${p.senderSource}\`,
              requireUnexpiredAt: now,
              now,
            });
            if (Number('0') === 1 && !won) {`,
      },
    ],
    buildPkgs: ['@sheepdog/gate'],
    testCmd: ['pnpm', '--filter', '@sheepdog/cli', 'exec', 'vitest', 'run', 'test/spec006-wave1-e2e.test.ts'],
  },
  {
    id: 'M5',
    desc: 'Remove content_hash (toolCall + cwd + realPaths) binding check on approved ticket',
    edits: [
      {
        relFile: 'packages/gate/src/outbox-store.ts',
        old: 'AND content_hash = ?',
        next: 'AND (content_hash = ? OR 1 = 1)',
      },
      {
        relFile: 'packages/gate/src/gate-extension.ts',
        old: 'matchingTicket.contentHash === approvalContentHash &&',
        next: '(matchingTicket.contentHash === approvalContentHash || true) &&',
      },
    ],
    buildPkgs: ['@sheepdog/gate'],
    testCmd: ['pnpm', '--filter', '@sheepdog/cli', 'exec', 'vitest', 'run', 'test/spec006-wave1-e2e.test.ts'],
  },
  {
    id: 'M6',
    desc: 'Commit grant.issue even when verifyBatch rejects (orphan one_off grant bug)',
    edits: [
      {
        relFile: 'packages/daemon/src/daemon.ts',
        old: `          if (batchOptions?.verifyBatch !== undefined) {
            const check = batchOptions.verifyBatch(draftState, draftEventsPerCommand);
            if (!check.ok) {`,
        next: `          if (batchOptions?.verifyBatch !== undefined) {
            const check = batchOptions.verifyBatch(draftState, draftEventsPerCommand);
            if (Number('0') === 1 && !check.ok) {`,
      },
    ],
    buildPkgs: ['@sheepdog/daemon'],
    testCmd: ['pnpm', '--filter', '@sheepdog/cli', 'exec', 'vitest', 'run', 'test/spec006-wave1-e2e.test.ts'],
  },
  {
    id: 'M7',
    desc: 'Recover zero-idempotency (Slack/Telegram) old-epoch sending rows to pending instead of ambiguous',
    edits: [
      {
        relFile: 'packages/gate/src/outbox-store.ts',
        old: `          const withinIdemWindow =
            row.idempotencyWindowMs > 0 &&
            (row.idempotencyWindowMs >= Number.MAX_SAFE_INTEGER ||
              (row.firstAttemptAt !== null && now - row.firstAttemptAt < row.idempotencyWindowMs));`,
        next: `          const withinIdemWindow =
            row.idempotencyWindowMs === 0 ||
            (row.idempotencyWindowMs > 0 &&
              (row.idempotencyWindowMs >= Number.MAX_SAFE_INTEGER ||
                (row.firstAttemptAt !== null && now - row.firstAttemptAt < row.idempotencyWindowMs)));`,
      },
    ],
    buildPkgs: ['@sheepdog/gate'],
    testCmd: ['pnpm', '--filter', '@sheepdog/cli', 'exec', 'vitest', 'run', 'test/spec006-wave2-e2e.test.ts'],
  },
  {
    id: 'M8',
    desc: 'Remove Lark 50-minute uuid idempotency window upper bound',
    edits: [
      {
        relFile: 'packages/gate/src/outbox-store.ts',
        old: '(row.firstAttemptAt !== null && now - row.firstAttemptAt < row.idempotencyWindowMs));',
        next: '(row.firstAttemptAt !== null || now >= 0));',
      },
    ],
    buildPkgs: ['@sheepdog/gate'],
    testCmd: ['pnpm', '--filter', '@sheepdog/cli', 'exec', 'vitest', 'run', 'test/spec006-wave2-e2e.test.ts'],
  },
  {
    id: 'M9',
    desc: 'Misclassify unknown send errors as retryable_pre_send instead of ambiguous',
    edits: [
      {
        relFile: 'packages/channel/src/runtime/dispatcher.ts',
        old: `          errorKind: 'ambiguous',
          errorMessage: \`unknown_send_error: \${redactedMsg}\`,`,
        next: `          errorKind: 'retryable_pre_send',
          errorMessage: \`unknown_send_error: \${redactedMsg}\`,`,
      },
    ],
    buildPkgs: ['@sheepdog/channel'],
    testCmd: ['pnpm', '--filter', '@sheepdog/channel', 'exec', 'vitest', 'run', 'test/channel-runtime.test.ts'],
  },
  {
    id: 'M10',
    desc: 'Skip --shadow outbound suppression on external channels',
    edits: [
      {
        relFile: 'packages/channel/src/runtime/dispatcher.ts',
        old: "if (this.shadowMode && parsedCh.platform !== 'web') {",
        next: "if (Number('0') === 1 && this.shadowMode && parsedCh.platform !== 'web') {",
      },
    ],
    buildPkgs: ['@sheepdog/channel'],
    testCmd: ['pnpm', '--filter', '@sheepdog/cli', 'exec', 'vitest', 'run', 'test/spec006-wave2-e2e.test.ts'],
  },
  {
    id: 'M11',
    desc: 'Bypass principal capability check in executeAndPersistCommand (IPC + disk queue choke-point)',
    edits: [
      {
        relFile: 'packages/daemon/src/daemon.ts',
        old: `      if (
        !isCommandAuthorizedForPrincipal(
          input.principal,
          input.envelope.type,
          input.capabilities,
          input.isInternalCall === true,
        )
      ) {`,
        next: `      if (
        Number('0') === 1 &&
        !isCommandAuthorizedForPrincipal(
          input.principal,
          input.envelope.type,
          input.capabilities,
          input.isInternalCall === true,
        )
      ) {`,
      },
    ],
    buildPkgs: ['@sheepdog/daemon'],
    testCmd: ['pnpm', '--filter', '@sheepdog/cli', 'exec', 'vitest', 'run', 'test/spec006-wave1-e2e.test.ts'],
  },
  {
    id: 'M12',
    desc: 'Weaken authoritative audience merge (|| -> &&) and allow caller to raise massReachThreshold',
    edits: [
      {
        relFile: 'packages/gate/src/gate-extension.ts',
        old: 'authAudience.hasExternalOrg === true || p.audience.hasExternalOrg === true',
        next: 'authAudience.hasExternalOrg === true && p.audience.hasExternalOrg === true',
      },
      {
        relFile: 'packages/gate/src/gate-extension.ts',
        old: 'Math.min(profileMassReachThreshold, p.audience.massReachThreshold)',
        next: 'Math.max(profileMassReachThreshold, p.audience.massReachThreshold)',
      },
    ],
    buildPkgs: ['@sheepdog/gate'],
    testCmd: ['pnpm', '--filter', '@sheepdog/cli', 'exec', 'vitest', 'run', 'test/spec006-wave1-e2e.test.ts'],
  },
  {
    id: 'M13',
    desc: 'Treat expired audience_cache entries as still authoritative',
    edits: [
      {
        relFile: 'packages/gate/src/gate-extension.ts',
        old: `    if (now - cached.observedAt > cached.ttlMs) {
      return undefined;
    }`,
        next: `    if (Number('0') === 1 && now - cached.observedAt > cached.ttlMs) {
      return undefined;
    }`,
      },
    ],
    buildPkgs: ['@sheepdog/gate'],
    testCmd: ['pnpm', '--filter', '@sheepdog/cli', 'exec', 'vitest', 'run', 'test/spec006-wave2-e2e.test.ts'],
  },
  {
    id: 'M14',
    desc: 'Allow NaN timestamps to bypass Slack Events API signature window check',
    edits: [
      {
        relFile: 'packages/channel-slack/src/verify.ts',
        old: `  const tsHeader = input.timestampHeader;
  if (tsHeader === undefined || !/^\\d{1,16}$/.test(tsHeader)) {
    return { ok: false, reason: 'invalid_timestamp' };
  }
  const ts = Number(tsHeader);
  const nowSec = input.nowSec ?? Math.floor(Date.now() / 1000);
  const toleranceSec = input.toleranceSec ?? SLACK_SIGNATURE_TOLERANCE_SEC;
  if (!Number.isFinite(ts) || Math.abs(nowSec - ts) > toleranceSec) {
    return { ok: false, reason: 'timestamp_out_of_window' };
  }`,
        next: `  const tsHeader = input.timestampHeader;
  if (tsHeader === undefined) {
    return { ok: false, reason: 'invalid_timestamp' };
  }
  const ts = Number(tsHeader);
  const nowSec = input.nowSec ?? Math.floor(Date.now() / 1000);
  const toleranceSec = input.toleranceSec ?? SLACK_SIGNATURE_TOLERANCE_SEC;
  if (Math.abs(nowSec - ts) > toleranceSec) {
    return { ok: false, reason: 'timestamp_out_of_window' };
  }`,
      },
    ],
    buildPkgs: ['@sheepdog/channel-slack'],
    testCmd: ['pnpm', '--filter', '@sheepdog/channel-slack', 'exec', 'vitest', 'run', 'test/slack-e2e.test.ts'],
  },
  {
    id: 'M15a',
    desc: 'Send Slack Socket Mode ACK BEFORE committing event to channel-spool.db',
    edits: [
      {
        relFile: 'packages/channel-slack/src/plugin.ts',
        old: `    for (const ev of eventsToSpool) {
      await sink.onEvent(ev);
    }
    if (envelopeId !== undefined && ws.readyState === globalThis.WebSocket.OPEN) {
      ws.send(JSON.stringify({ envelope_id: envelopeId }));
    }`,
        next: `    if (envelopeId !== undefined && ws.readyState === globalThis.WebSocket.OPEN) {
      ws.send(JSON.stringify({ envelope_id: envelopeId }));
    }
    for (const ev of eventsToSpool) {
      await sink.onEvent(ev);
    }`,
      },
    ],
    buildPkgs: ['@sheepdog/channel-slack'],
    testCmd: ['pnpm', '--filter', '@sheepdog/channel-slack', 'exec', 'vitest', 'run', 'test/slack-e2e.test.ts'],
  },
  {
    id: 'M15b',
    desc: 'Advance and persist Telegram offset BEFORE committing event to channel-spool.db',
    edits: [
      {
        relFile: 'packages/channel-telegram/src/plugin.ts',
        old: `                if (normalized.event !== null) {
                  await sink.onEvent(normalized.event);
                }
                if (normalized.callbackQueryId !== undefined) {
                  await callTelegramApi(
                    'answerCallbackQuery',
                    { callback_query_id: normalized.callbackQueryId },
                    { signal: ac.signal },
                  ).catch(() => undefined);
                }
                currentOffset = Math.max(currentOffset, updateId + 1);
                writePersistedOffsetAtomic(options.offsetFilePath, currentOffset);`,
        next: `                currentOffset = Math.max(currentOffset, updateId + 1);
                writePersistedOffsetAtomic(options.offsetFilePath, currentOffset);
                if (normalized.event !== null) {
                  await sink.onEvent(normalized.event);
                }
                if (normalized.callbackQueryId !== undefined) {
                  await callTelegramApi(
                    'answerCallbackQuery',
                    { callback_query_id: normalized.callbackQueryId },
                    { signal: ac.signal },
                  ).catch(() => undefined);
                }`,
      },
    ],
    buildPkgs: ['@sheepdog/channel-telegram'],
    testCmd: ['pnpm', '--filter', '@sheepdog/channel-telegram', 'exec', 'vitest', 'run', 'test/telegram-e2e.test.ts'],
  },
  {
    id: 'M16',
    desc: 'Bypass Host header DNS-rebinding check in channel-web',
    edits: [
      {
        relFile: 'packages/channel-web/src/server.ts',
        old: 'if (!isAllowedHostHeader(req.headers.host, boundPort)) {',
        next: "if (Number('0') === 1 && !isAllowedHostHeader(req.headers.host, boundPort)) {",
      },
    ],
    buildPkgs: ['@sheepdog/channel-web'],
    testCmd: ['pnpm', '--filter', '@sheepdog/channel-web', 'exec', 'vitest', 'run'],
  },
];

function exportCleanCopy(destDir) {
  if (!USE_WORKING_TREE && existsSync(join(REPO_ROOT, '.git'))) {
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
    throw new Error(
      `${cmd} ${args.join(' ')} failed (${String(res.status)}):\n${res.stdout}\n${res.stderr}`,
    );
  }
}

function main() {
  const workDir = mkdtempSync(join(tmpdir(), 'sd2-spec006-t1-'));
  let killed = 0;

  try {
    exportCleanCopy(workDir);
    execFileSync('pnpm', ['install', '--frozen-lockfile', '--silent'], {
      cwd: workDir,
      stdio: 'inherit',
    });
    runChecked('pnpm', ['build'], workDir);

    // Run unmutated baseline on every unique guarding suite first so RED kills are 100% trustworthy!
    const seenBaseline = new Set();
    for (const m of MUTATIONS) {
      const key = m.testCmd.join(' ');
      if (seenBaseline.has(key)) continue;
      seenBaseline.add(key);
      runChecked(m.testCmd[0], m.testCmd.slice(1), workDir);
    }
    console.log(
      `[BASELINE] ${String(seenBaseline.size)}/${String(seenBaseline.size)} unmutated suites GREEN`,
    );

    for (const m of MUTATIONS) {
      const backups = new Map();
      let patternMissing = false;
      for (const ed of m.edits) {
        const target = join(workDir, ed.relFile);
        if (!backups.has(target)) {
          backups.set(target, readFileSync(target, 'utf8'));
        }
      }

      const t0 = Date.now();
      try {
        for (const ed of m.edits) {
          const target = join(workDir, ed.relFile);
          const cur = readFileSync(target, 'utf8');
          if (!cur.includes(ed.old)) {
            console.log(`[${m.id}] PATTERN_NOT_FOUND in ${ed.relFile}`);
            patternMissing = true;
            break;
          }
          writeFileSync(target, cur.replace(ed.old, ed.next), 'utf8');
        }
        if (patternMissing) continue;

        let buildOk = true;
        for (const pkg of m.buildPkgs) {
          const bRes = spawnSync('pnpm', ['--filter', pkg, 'build'], {
            cwd: workDir,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'pipe'],
          });
          if (bRes.status !== 0) {
            buildOk = false;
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
        console.log(`[${m.id}] ${status} (${dt}s) - ${m.desc}`);
      } finally {
        for (const [target, orig] of backups.entries()) {
          writeFileSync(target, orig, 'utf8');
        }
        for (const pkg of m.buildPkgs) {
          runChecked('pnpm', ['--filter', pkg, 'build'], workDir);
        }
      }
    }

    console.log(`\nSpec 006 T1 Summary: ${String(killed)}/${String(MUTATIONS.length)} KILLED (RED)`);
    process.exitCode = killed === MUTATIONS.length ? 0 : 1;
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

main();
