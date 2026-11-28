import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runInit, runSd2Cli, startSupervisedRuntime, type SupervisedRuntimeHandle } from '../src/index.js';

const tempDirs: string[] = [];
const runtimes: SupervisedRuntimeHandle[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (runtimes.length > 0) {
    const r = runtimes.pop();
    if (r !== undefined) await r.stop().catch(() => undefined);
  }
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d !== undefined) rmSync(d, { recursive: true, force: true });
  }
});

describe('Spec 007 Wave 1c CLI: sd2 web-link, sd2 observe fallback, sd2 approve hard refusal', () => {
  it('refuses sd2 approve, issues single-use cross-process sd2 web-link, and falls back to stderr when sd2d is down in sd2 observe', async () => {
    const cfgDir = makeTempDir('sd2-cli007-cfg-');
    const dataDir = makeTempDir('sd2-cli007-data-');
    await runInit({ configDir: cfgDir, dataDir });

    // 1. Hard refusal of `sd2 approve`
    const approveCode = await runSd2Cli(['approve', '--data-dir', dataDir, '--config-dir', cfgDir]);
    expect(approveCode).toBe(1);

    // 2. All-down fallback on `sd2 observe` writes structured JSON alert to stderr and exits non-zero (never silent!)
    const stderrChunks: string[] = [];
    const origErr = process.stderr.write.bind(process.stderr);
    process.stderr.write = (chunk: string | Uint8Array): boolean => {
      stderrChunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
      return true;
    };
    let downCode: number;
    try {
      downCode = await runSd2Cli(['observe', '--send-alert', '--data-dir', dataDir, '--config-dir', cfgDir]);
    } finally {
      process.stderr.write = origErr;
    }
    expect(downCode).toBe(2);
    expect(stderrChunks.join('')).toContain('daemonReachable":false');
    expect(stderrChunks.join('')).toContain('daemon unreachable');

    // 3. Running 3-process runtime + `sd2 web-link` cross-process single-use code redemption
    const runtime = await startSupervisedRuntime({
      dataDir,
      ownerPartyId: 'owner',
      shadowMode: true,
      webEnabled: true,
      webPort: 0,
      approvalChannelIds: ['web:control'],
      enableExternalInbound: false,
    });
    runtimes.push(runtime);
    expect(runtime.orchestratorPid).toBeGreaterThan(0);

    const outChunks: string[] = [];
    const origOut = process.stdout.write.bind(process.stdout);
    process.stdout.write = (chunk: string | Uint8Array): boolean => {
      outChunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
      return true;
    };
    let linkCode: number;
    try {
      linkCode = await runSd2Cli(['web-link', '--data-dir', dataDir, '--config-dir', cfgDir]);
    } finally {
      process.stdout.write = origOut;
    }
    expect(linkCode).toBe(0);
    const issuedUrl = outChunks.join('').trim();
    expect(issuedUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/#code=[a-f0-9]+$/);
    const code = issuedUrl.split('#code=')[1] ?? '';

    // Cross-process redeem works ONCE against live channel-web server, then fails on replay!
    const redeem1 = await fetch(`${runtime.webUrl ?? ''}/api/auth/redeem`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code }),
    });
    expect(redeem1.status).toBe(200);
    const redeemed = (await redeem1.json()) as { token: string };

    // Verify 4-view state payload includes sessions, deliveries, loops, ops
    const stRes = await fetch(`${runtime.webUrl ?? ''}/api/state`, {
      headers: { Authorization: `Bearer ${redeemed.token}` },
    });
    expect(stRes.status).toBe(200);
    const st = (await stRes.json()) as Record<string, unknown>;
    expect(Array.isArray(st.sessions)).toBe(true);
    expect(Array.isArray(st.deliveries)).toBe(true);
    expect(Array.isArray(st.loops)).toBe(true);
    expect(st.ops).toBeDefined();

    // Replay of the same one-time code fails with 401!
    const redeem2 = await fetch(`${runtime.webUrl ?? ''}/api/auth/redeem`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code }),
    });
    expect(redeem2.status).toBe(401);
  });
});
