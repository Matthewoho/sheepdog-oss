import { createHash } from 'node:crypto';
import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SheepdogClient } from '@sheepdog/client';
import { addToken } from '@sheepdog/daemon';
import { startGatedDaemon } from '@sheepdog/gate';
import {
  EMPTY_BODY_SHA256,
  SignalSkeletonSchema,
  StateSchema,
  getSignal,
  initialState,
} from '@sheepdog/kernel';
import { STARTER_PROFILE_DATA, compileProfile, compileProfileSyncCommands } from '@sheepdog/profile';
import { afterEach, describe, expect, it } from 'vitest';
import { SheepdogOrchestrator } from '../src/index.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  chmodSync(d, 0o700);
  tempDirs.push(d);
  return d;
}

function sha256(s: string): string {
  return createHash('sha256').update(Buffer.from(s, 'utf8')).digest('hex');
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d !== undefined) rmSync(d, { recursive: true, force: true });
  }
});

describe('Spec 009 Track 1 Bug A — Orchestrator signal.revised/redacted bodyBytes invariant', () => {
  it('handles signal.revised (non-empty and empty) and signal.redacted without violating SignalSkeletonSchema bodyBytes invariant', async () => {
    const dataDir = makeTempDir('sd2-orch-spec009-');
    const profile = compileProfile(STARTER_PROFILE_DATA);
    const daemon = await startGatedDaemon({ dataDir, gate: { profile } });

    const adminToken = addToken(dataDir, 'system:admin').token;
    const orchToken = addToken(dataDir, 'system:orchestrator').token;
    const chToken = addToken(dataDir, 'system:channel').token;
    const adminClient = new SheepdogClient({ dataDir, token: adminToken });
    const orchClient = new SheepdogClient({ dataDir, token: orchToken });
    const chClient = new SheepdogClient({ dataDir, token: chToken });

    try {
      const syncPlan = compileProfileSyncCommands(initialState(), profile, 0);
      if (!syncPlan.ok) throw new Error(syncPlan.errors.map((e) => e.message).join('; '));
      for (const cmd of syncPlan.commands) {
        await adminClient.submit({ id: cmd.id, type: cmd.type, actor: 'system', payload: cmd.payload });
      }

      const orch = new SheepdogOrchestrator({
        dataDir,
        client: orchClient,
        profile,
        hosts: new Map(),
      });

      const body1 = 'Initial threaded message';
      const body2 = 'Edited threaded message with more details';
      const sigId = 'slack:slack:C01234ABCD:1700000101.000100';

      await chClient.signalIngest(
        {
          id: 'cmd-rec-1',
          type: 'signal.record',
          actor: 'system',
          payload: {
            skeleton: {
              signalId: sigId,
              source: 'slack',
              sourceId: 'slack:C01234ABCD:1700000101.000100',
              channel: { id: 'slack:C01234ABCD', kind: 'group' },
              sender: { ref: 'U_COL_1', kind: 'human' },
              sentAt: 1_700_000_101_000,
              refs: { mentions: [], thread: '1700000100.000100' },
              contentType: 'text',
              bodyHash: sha256(body1),
              bodyBytes: Buffer.byteLength(body1, 'utf8'),
            },
          },
        },
        body1,
      );

      await orch.stepOnce();

      // Revise to non-empty body
      const rev1Res = await chClient.signalIngest(
        {
          id: 'cmd-rev-1',
          type: 'signal.revise',
          actor: 'system',
          expectedRev: 1,
          payload: {
            signalId: sigId,
            bodyHash: sha256(body2),
            bodyBytes: Buffer.byteLength(body2, 'utf8'),
          },
        },
        body2,
      );
      expect('outcome' in rev1Res && rev1Res.outcome).toBe('accepted');

      await orch.stepOnce();

      // Verify kernel SignalState stays snapshot-compatible (no extra evolved keys) while bodyHash/rev advance cleanly
      const stAfterRev1 = StateSchema.parse((await orchClient.queryState()).state);
      const sigAfterRev1 = getSignal(stAfterRev1, sigId);
      expect(sigAfterRev1?.rev).toBe(2);
      expect(sigAfterRev1?.bodyHash).toBe(sha256(body2));

      // Validate reconstructed skeleton against strict SignalSkeletonSchema
      expect(() =>
        SignalSkeletonSchema.parse({
          signalId: sigId,
          source: 'slack',
          sourceId: 'slack:C01234ABCD:1700000101.000100',
          channel: { id: 'slack:C01234ABCD', kind: 'group' },
          sender: { ref: 'U_COL_1', kind: 'human' },
          sentAt: 1_700_000_101_000,
          refs: { mentions: [], thread: '1700000100.000100' },
          contentType: 'text',
          bodyHash: sigAfterRev1?.bodyHash ?? '',
          bodyBytes: Buffer.byteLength(body2, 'utf8'),
        }),
      ).not.toThrow();

      // Revise to empty body (EMPTY_BODY_SHA256 + bodyBytes=0)
      const rev2Res = await chClient.signalIngest(
        {
          id: 'cmd-rev-2',
          type: 'signal.revise',
          actor: 'system',
          expectedRev: sigAfterRev1?.rev ?? 2,
          payload: {
            signalId: sigId,
            bodyHash: EMPTY_BODY_SHA256,
            bodyBytes: 0,
          },
        },
        '',
      );
      expect('outcome' in rev2Res && rev2Res.outcome).toBe('accepted');
      await orch.stepOnce();

      const stAfterEmpty = StateSchema.parse((await orchClient.queryState()).state);
      const sigAfterEmpty = getSignal(stAfterEmpty, sigId);
      expect(sigAfterEmpty?.rev).toBe(3);
      expect(sigAfterEmpty?.bodyHash).toBe(EMPTY_BODY_SHA256);

      // Redact signal — must process cleanly without error
      const redactRes = await chClient.submit({
        id: 'cmd-redact-1',
        type: 'signal.redact',
        actor: 'system',
        expectedRev: sigAfterEmpty?.rev ?? 3,
        payload: {
          signalId: sigId,
          reason: 'recalled_at_source',
        },
      });
      expect('outcome' in redactRes && redactRes.outcome).toBe('accepted');
      await orch.stepOnce();

      const stAfterRedact = StateSchema.parse((await orchClient.queryState()).state);
      expect(getSignal(stAfterRedact, sigId)?.redacted).toBe(true);
    } finally {
      await daemon.stop();
    }
  });
});
