import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  decide,
  evolve,
  getParty,
  initialState,
  type Intent,
  type State,
} from '@sheepdog/kernel';
import {
  STARTER_PROFILE_DATA,
  compileProfile,
  compileProfileSyncCommands,
  compileStarterProfile,
  dryRunProfileSync,
  isCompiledProfile,
  mergeProfileLayers,
  sha256Hex,
  type ProfileInput,
} from '../src/index.js';

function cloneStarter(): ProfileInput {
  return JSON.parse(JSON.stringify(STARTER_PROFILE_DATA)) as ProfileInput;
}

function judgeDecision(state: State, intent: Intent, at: number): string {
  const res = decide(state, {
    id: `probe-${intent.intentId}-${String(at)}`,
    type: 'intent.judge',
    actor: 'system',
    at,
    payload: { intent },
  });
  if (!res.ok) {
    throw new Error(`Probe failed: ${res.rejection.code}: ${res.rejection.message}`);
  }
  const ev = res.events[0];
  if (ev?.type !== 'intent.judged') {
    throw new Error('Expected intent.judged');
  }
  return ev.payload.decision;
}

const EFFECT_RANK: Readonly<Record<string, number>> = {
  allow: 0,
  allow_report: 1,
  ask: 2,
  deny: 3,
};

describe('@sheepdog/profile core, SHA-256, sync A->B->A->B, prefix crashes, and starter profile', () => {
  it('matches Node node:crypto SHA-256 across empty, ASCII, CJK, emoji, lone surrogates, and large inputs', () => {
    const samples = ['', 'hello', 'sheepdog 2.0 牧羊犬 🐕', '\ud800', '\udfff', 'a\ud800b\udfffc', 'x'.repeat(100_000)];
    for (const s of samples) {
      const expected = createHash('sha256').update(s, 'utf8').digest('hex');
      expect(sha256Hex(s)).toBe(expected);
    }
  });

  it('compiles STARTER_PROFILE cleanly with zero private leakage and passes real kernel dryRunProfileSync', () => {
    const rawJson = JSON.stringify(STARTER_PROFILE_DATA);
    expect(rawJson).not.toMatch(/@[a-z0-9.-]+\.[a-z]{2,}/i);
    expect(rawJson).not.toMatch(/\b(?:ou|oc|om)_[0-9a-f]{12,}\b/);
    expect(STARTER_PROFILE_DATA.persona.assistantName).toBe('Sheepdog');
    expect(STARTER_PROFILE_DATA.lexicon.parties.map((p) => p.id)).toEqual(['owner', 'triage']);
    expect(STARTER_PROFILE_DATA.grants).toEqual([]);

    const compiled = compileStarterProfile();
    expect(isCompiledProfile(compiled)).toBe(true);
    expect(compiled.version).toMatch(/^prof_[0-9a-f]{16}$/);

    const dry = dryRunProfileSync(initialState(), compiled, 0, 10_000);
    expect(dry.ok).toBe(true);
    if (dry.ok) {
      expect(dry.nextState.policy?.version).toBe(compiled.version);
      expect(getParty(dry.nextState, 'owner')?.roles).toEqual(['owner']);
      expect(getParty(dry.nextState, 'triage')?.roles).toEqual(['triage']);

      // Re-syncing identical profile produces ZERO commands (P1 idempotency)
      const secondPlan = compileProfileSyncCommands(dry.nextState, compiled, 10);
      expect(secondPlan.ok).toBe(true);
      if (secondPlan.ok) {
        expect(secondPlan.commands).toEqual([]);
      }
    }
  });

  it('Scenario 1: converges across Profile A -> B -> A -> B with a deny rule in A (no grant/policy collision)', () => {
    const profAData = cloneStarter();
    profAData.lexicon.parties.push({
      id: 'worker',
      kind: 'seat',
      roles: [],
      displayName: 'Worker',
    });
    profAData.grants = [
      {
        id: 'g-deny-prod',
        effect: 'deny',
        scope: { tags: ['prod_write'], resource: 'prod-db' },
      },
      {
        id: 'g-allow-dev',
        effect: 'allow',
        scope: { tags: ['prod_write'], resource: 'dev-db' },
      },
    ];

    const profBData = cloneStarter();
    profBData.lexicon.parties.push({
      id: 'worker',
      kind: 'seat',
      roles: [],
      displayName: 'Worker',
    });
    profBData.grants = [
      {
        id: 'g-allow-all',
        effect: 'allow_report',
        scope: { tags: ['prod_write'], resource: 'prod-db' },
      },
    ];

    const profA = compileProfile(profAData);
    const profB = compileProfile(profBData);

    const freshA = dryRunProfileSync(initialState(), profA, 0, 1000);
    const freshB = dryRunProfileSync(initialState(), profB, 0, 1000);
    expect(freshA.ok && freshB.ok).toBe(true);
    if (!freshA.ok || !freshB.ok) return;

    const probes: Intent[] = [
      {
        intentId: 'p-prod',
        actor: 'worker',
        kind: 'do',
        resolution: 'parsed',
        tags: [{ tag: 'prod_write', provenance: 'parsed' }],
        resource: { ref: 'prod-db', provenance: 'parsed' },
        enforcement: 'pre_hook',
      },
      {
        intentId: 'p-dev',
        actor: 'worker',
        kind: 'do',
        resolution: 'parsed',
        tags: [{ tag: 'prod_write', provenance: 'parsed' }],
        resource: { ref: 'dev-db', provenance: 'parsed' },
        enforcement: 'pre_hook',
      },
    ];

    let curState = initialState();
    let seq = 0;
    const seenCmdIds = new Set<string>();

    for (const [step, target] of [
      ['A1', profA],
      ['B1', profB],
      ['A2', profA],
      ['B2', profB],
    ] as const) {
      const dry = dryRunProfileSync(curState, target, seq, 5000 + seq * 10);
      expect(dry.ok, `step ${step}`).toBe(true);
      if (!dry.ok) return;
      for (const cmd of dry.commands) {
        expect(seenCmdIds.has(cmd.id), `cmd id reuse at ${step}: ${cmd.id}`).toBe(false);
        seenCmdIds.add(cmd.id);
      }
      curState = dry.nextState;
      seq += dry.events.length;
      expect(curState.policy?.version, `version at ${step}`).toBe(target.version);

      const refState = target === profA ? freshA.nextState : freshB.nextState;
      for (const probe of probes) {
        expect(judgeDecision(curState, probe, 9000), `${step} ${probe.intentId}`).toBe(
          judgeDecision(refState, probe, 9000),
        );
      }
    }
  });

  it('Scenario 2: killing sync at every intermediate prefix is never looser than strictest(A, B) and converges on re-sync', () => {
    const profAData = cloneStarter();
    profAData.lexicon.parties.push({ id: 'worker', kind: 'seat', roles: [], displayName: 'Worker' });
    profAData.grants = [
      { id: 'allow-wide', effect: 'allow', scope: { tags: ['prod_write'] } },
      { id: 'deny-old', effect: 'deny', scope: { tags: ['destructive'], resource: 'db-a' } },
      { id: 'deny-crit-v1', effect: 'deny', scope: { tags: ['prod_write'], resource: 'db-critical' } },
    ];

    const profBData = cloneStarter();
    profBData.lexicon.parties.push({ id: 'worker', kind: 'seat', roles: [], displayName: 'Worker' });
    profBData.grants = [
      { id: 'allow-wide', effect: 'allow', scope: { tags: ['prod_write'] } },
      { id: 'deny-new', effect: 'deny', scope: { tags: ['prod_write'], resource: 'db-prod' } },
      { id: 'deny-crit-v2', effect: 'deny', scope: { tags: ['prod_write'], resource: 'db-critical', actor: ['worker'] } },
      { id: 'allow-safe', effect: 'allow_report', scope: { tags: ['prod_write'], resource: 'db-stage' } },
    ];

    const profA = compileProfile(profAData);
    const profB = compileProfile(profBData);

    const startSync = dryRunProfileSync(initialState(), profA, 0, 1000);
    expect(startSync.ok).toBe(true);
    if (!startSync.ok) return;

    const targetFresh = dryRunProfileSync(initialState(), profB, 0, 1000);
    expect(targetFresh.ok).toBe(true);
    if (!targetFresh.ok) return;

    const transitionPlan = compileProfileSyncCommands(
      startSync.nextState,
      profB,
      startSync.events.length,
    );
    expect(transitionPlan.ok).toBe(true);
    if (!transitionPlan.ok) return;

    const probes: Intent[] = [
      {
        intentId: 'pr-prod',
        actor: 'worker',
        kind: 'do',
        resolution: 'parsed',
        tags: [{ tag: 'prod_write', provenance: 'parsed' }],
        resource: { ref: 'db-prod', provenance: 'parsed' },
        enforcement: 'pre_hook',
      },
      {
        intentId: 'pr-stage',
        actor: 'worker',
        kind: 'do',
        resolution: 'parsed',
        tags: [{ tag: 'prod_write', provenance: 'parsed' }],
        resource: { ref: 'db-stage', provenance: 'parsed' },
        enforcement: 'pre_hook',
      },
      {
        intentId: 'pr-destr',
        actor: 'worker',
        kind: 'do',
        resolution: 'parsed',
        tags: [{ tag: 'destructive', provenance: 'parsed' }],
        resource: { ref: 'db-a', provenance: 'parsed' },
        enforcement: 'pre_hook',
      },
      {
        intentId: 'pr-critical',
        actor: 'worker',
        kind: 'do',
        resolution: 'parsed',
        tags: [{ tag: 'prod_write', provenance: 'parsed' }],
        resource: { ref: 'db-critical', provenance: 'parsed' },
        enforcement: 'pre_hook',
      },
    ];

    // Check EVERY intermediate prefix 0..N
    for (let prefixLen = 0; prefixLen <= transitionPlan.commands.length; prefixLen += 1) {
      let midState = startSync.nextState;
      let midSeq = startSync.events.length;
      for (let i = 0; i < prefixLen; i += 1) {
        const unsent = transitionPlan.commands[i]!;
        const dec = decide(midState, { ...unsent, at: 2000 + i });
        expect(dec.ok).toBe(true);
        if (dec.ok) {
          for (const ev of dec.events) {
            midState = evolve(midState, ev);
            midSeq += 1;
          }
        }
      }

      // Intermediate state must never be looser than the looser of A and B (specifically:
      // when B introduces a deny on db-prod while A had allow, deny MUST be active before A's allow is touched!)
      for (const probe of probes) {
        const dA = judgeDecision(startSync.nextState, probe, 5000);
        const dB = judgeDecision(targetFresh.nextState, probe, 5000);
        const dMid = judgeDecision(midState, probe, 5000);
        const minExpectedRank = Math.min(EFFECT_RANK[dA]!, EFFECT_RANK[dB]!);
        expect(EFFECT_RANK[dMid]!, `prefix=${String(prefixLen)} ${probe.intentId}`).toBeGreaterThanOrEqual(
          minExpectedRank,
        );
      }

      // Re-compiling from any crashed prefix MUST converge cleanly to B
      const recover = dryRunProfileSync(midState, profB, midSeq, 6000);
      expect(recover.ok, `recover from prefix ${String(prefixLen)}`).toBe(true);
      if (recover.ok) {
        expect(recover.nextState.policy?.version).toBe(profB.version);
        for (const probe of probes) {
          expect(judgeDecision(recover.nextState, probe, 7000)).toBe(
            judgeDecision(targetFresh.nextState, probe, 7000),
          );
        }
      }
    }
  });

  it('Scenario 3: rejects party kind mismatch with zero commands, and safely rotates owner/triage roles via party.setRoles', () => {
    const base = compileStarterProfile();
    const s0 = dryRunProfileSync(initialState(), base, 0, 1000);
    expect(s0.ok).toBe(true);
    if (!s0.ok) return;

    // 3a: Party kind mismatch (owner changed from seat -> ephemeral) -> ok: false, zero commands
    const badKind = cloneStarter();
    badKind.lexicon.parties[0]!.kind = 'ephemeral';
    const compiledBad = compileProfile(badKind);
    const planBad = compileProfileSyncCommands(s0.nextState, compiledBad, s0.events.length);
    expect(planBad.ok).toBe(false);
    if (!planBad.ok) {
      expect(planBad.errors[0]?.code).toBe('party_kind_mismatch');
    }

    // 3b: Owner rotation (new owner 'owner2' takes over from 'owner', issuing a grant as 'owner2')
    const rotated = cloneStarter();
    rotated.persona.ownerPartyId = 'owner2';
    rotated.lexicon.parties = [
      { id: 'owner', kind: 'seat', roles: [], displayName: 'Former Owner' },
      { id: 'owner2', kind: 'seat', roles: ['owner'], displayName: 'New Owner' },
      { id: 'triage', kind: 'seat', roles: ['triage'], displayName: 'Triage Desk' },
    ];
    rotated.grants = [
      {
        id: 'g-by-owner2',
        effect: 'allow_report',
        scope: { tags: ['prod_write'], resource: 'staging' },
        grantedBy: 'owner2',
      },
    ];
    const compiledRot = compileProfile(rotated);
    const rotDry = dryRunProfileSync(s0.nextState, compiledRot, s0.events.length, 2000);
    expect(rotDry.ok).toBe(true);
    if (rotDry.ok) {
      expect(getParty(rotDry.nextState, 'owner2')?.roles).toEqual(['owner']);
      expect(getParty(rotDry.nextState, 'owner')?.roles).toEqual([]);
    }
  });

  it('merges profile pack layers purely by id and enforces monotonic security floors (cannot disable protectedPaths/commandRules or strip tags)', () => {
    const merged = mergeProfileLayers(STARTER_PROFILE_DATA, [
      {
        schemaVersion: 1,
        disabledIds: {
          triageRules: ['rule-group-inbox'],
        },
        lexicon: {
          parties: [
            { id: 'ops', kind: 'seat', roles: [], displayName: 'Ops Seat' },
          ],
          commandRules: [
            {
              id: 'cmd-rm-any',
              program: 'rmx', // tries to retarget rm to a fake program; base matcher must stay immutable!
              requiredFlags: ['--never-matches'],
              tags: ['prod_write'], // must UNION with base 'destructive', never strip!
            },
            {
              id: 'cmd-gcloud-run-write',
              program: 'gcloud',
              tags: ['prod_write'],
              resourceExtract: { flags: ['--fake'], requireExplicit: false }, // must NOT replace base requireExplicit: true!
            },
          ],
          inertPrograms: [
            {
              id: 'inert-git-ro',
              program: 'git',
              disqualifyingFlags: [], // tries to strip base disqualifyingFlags; must keep all base flags!
            },
          ],
        },
        grants: [
          {
            id: 'g-ops-stage',
            effect: 'allow_report',
            scope: { tags: ['prod_write'], actor: ['ops'] },
          },
        ],
      },
    ]);
    expect(merged.lexicon.parties.some((p) => p.id === 'ops')).toBe(true);
    expect(merged.routing.triageRules.some((r) => r.id === 'rule-group-inbox')).toBe(false);
    expect(merged.grants.some((g) => g.id === 'g-ops-stage')).toBe(true);
    const rmRule = merged.lexicon.commandRules.find((r) => r.id === 'cmd-rm-any');
    expect(rmRule?.program).toBe('rm');
    expect(rmRule?.requiredFlags).toBeUndefined();
    expect(rmRule?.tags).toContain('destructive');
    expect(rmRule?.tags).toContain('prod_write');
    const gcloudRule = merged.lexicon.commandRules.find((r) => r.id === 'cmd-gcloud-run-write');
    expect(gcloudRule?.resourceExtract?.requireExplicit).toBe(true);
    expect(gcloudRule?.resourceExtract?.flags).toContain('--project');
    const gitInert = merged.lexicon.inertPrograms.find((r) => r.id === 'inert-git-ro');
    expect(gitInert?.disqualifyingFlags).toContain('--output');
    expect(gitInert?.disqualifyingFlags).toContain('-c');

    // Pack attempting to disable protectedPaths or commandRules is rejected by strict schema
    expect(() =>
      mergeProfileLayers(STARTER_PROFILE_DATA, [
        { schemaVersion: 1, disabledIds: { protectedPaths: ['prot-ssh'] } },
      ]),
    ).toThrow();
    expect(() =>
      mergeProfileLayers(STARTER_PROFILE_DATA, [
        { schemaVersion: 1, disabledIds: { commandRules: ['cmd-rm-any'] } },
      ]),
    ).toThrow();
  });

  it('preserves origin:click grants across A->B sync (M25) and attaches expectedRev to party.setRoles', () => {
    const baseData = cloneStarter();
    baseData.lexicon.parties.push({ id: 'worker', kind: 'seat', roles: [], displayName: 'Worker' });
    const profA = compileProfile(baseData);
    const s0 = dryRunProfileSync(initialState(), profA, 0, 1000);
    expect(s0.ok).toBe(true);
    if (!s0.ok) return;

    // Issue a click-origin standing grant directly in kernel (NOT managed by profile!)
    const decClick = decide(s0.nextState, {
      id: 'click-grant-1',
      type: 'grant.issue',
      actor: 'owner',
      at: 1100,
      payload: {
        grantId: 'click:allow-worker-stage',
        kind: 'standing',
        effect: 'allow',
        scope: { tags: ['prod_write'], resource: 'stage-app' },
        grantedBy: 'owner',
        origin: 'click',
      },
    });
    expect(decClick.ok).toBe(true);
    if (!decClick.ok) return;
    let stateWithClick = s0.nextState;
    for (const ev of decClick.events) {
      stateWithClick = evolve(stateWithClick, ev);
    }

    // Sync to a new profile B with different roles & grants -> click grant MUST stay intact!
    const profBData = cloneStarter();
    profBData.lexicon.parties.push({ id: 'worker', kind: 'seat', roles: ['triage'], displayName: 'Worker' });
    profBData.grants = [
      { id: 'g-b', effect: 'allow_report', scope: { tags: ['prod_write'], resource: 'dev-app' } },
    ];
    const profB = compileProfile(profBData);

    const plan = compileProfileSyncCommands(stateWithClick, profB, s0.events.length + 1);
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    const setRolesCmd = plan.commands.find((c) => c.type === 'party.setRoles');
    expect(setRolesCmd?.expectedRev).toBe(1);
    expect(
      plan.commands.some(
        (c) => c.type === 'grant.revoke' && c.payload.grantId === 'click:allow-worker-stage',
      ),
    ).toBe(false);

    const afterB = dryRunProfileSync(stateWithClick, profB, s0.events.length + 1, 2000);
    expect(afterB.ok).toBe(true);
    if (!afterB.ok) return;
    expect(
      judgeDecision(
        afterB.nextState,
        {
          intentId: 'p-click',
          actor: 'worker',
          kind: 'do',
          resolution: 'parsed',
          tags: [{ tag: 'prod_write', provenance: 'parsed' }],
          resource: { ref: 'stage-app', provenance: 'parsed' },
          enforcement: 'pre_hook',
        },
        3000,
      ),
    ).toBe('allow');

    // Two-step role swap (triage -> owner: addsAny && removesAny) exercises expectedRev = rev (step 1) and rev + 1 (step 2) (kills N8)
    const profCData = cloneStarter();
    profCData.lexicon.parties.push({ id: 'worker', kind: 'seat', roles: ['owner'], displayName: 'Worker' });
    const profC = compileProfile(profCData);
    const planSwap = compileProfileSyncCommands(afterB.nextState, profC, s0.events.length + afterB.events.length + 1);
    expect(planSwap.ok).toBe(true);
    if (!planSwap.ok) return;
    const workerRoleCmds = planSwap.commands.filter(
      (c) => c.type === 'party.setRoles' && c.payload.partyId === 'worker',
    );
    expect(workerRoleCmds).toHaveLength(2);
    expect(workerRoleCmds[0]?.expectedRev).toBe(2);
    expect(workerRoleCmds[1]?.expectedRev).toBe(3);
    const afterC = dryRunProfileSync(afterB.nextState, profC, s0.events.length + afterB.events.length + 1, 4000);
    expect(afterC.ok).toBe(true);
    if (afterC.ok) {
      expect(getParty(afterC.nextState, 'worker')?.roles).toEqual(['owner']);
    }
  });
});
