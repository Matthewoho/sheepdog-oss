import { describe, expect, it } from 'vitest';
import {
  STARTER_PROFILE_DATA,
  compileProfile,
  mergeProfileLayers,
} from '../src/index.js';

describe('Spec 009 Track 1 — Per-party duty/authority/reminder & Persona playbooks', () => {
  it('validates party duty/authority/reminder and persona commonPlaybook/vipPlaybook with bounds enforcement', () => {
    const compiled = compileProfile({
      ...STARTER_PROFILE_DATA,
      persona: {
        ...STARTER_PROFILE_DATA.persona,
        commonPlaybook: 'Always verify readback before closing.',
        vipPlaybook: 'Prioritize VIP requests with clear risk boundaries.',
      },
      lexicon: {
        ...STARTER_PROFILE_DATA.lexicon,
        parties: [
          ...STARTER_PROFILE_DATA.lexicon.parties,
          {
            id: 'worker',
            kind: 'seat',
            roles: [],
            displayName: 'Worker Seat',
            duty: 'Handle staging deployments and read-only diagnostics.',
            authority: 'May mutate test environments freely; production requires approval.',
            reminder: 'Never leave staging degraded after a test run.',
          },
        ],
      },
    });

    expect(compiled.data.persona.commonPlaybook).toBe('Always verify readback before closing.');
    expect(compiled.data.persona.vipPlaybook).toBe(
      'Prioritize VIP requests with clear risk boundaries.',
    );
    expect(compiled.partyById.get('worker')?.duty).toContain('staging deployments');
    expect(compiled.partyById.get('worker')?.authority).toContain('production requires approval');
    expect(compiled.partyById.get('worker')?.reminder).toContain('Never leave staging degraded');

    // Digest MUST change deterministically when a party duty or playbook changes
    const baseCompiled = compileProfile(STARTER_PROFILE_DATA);
    expect(compiled.digest).not.toBe(baseCompiled.digest);

    // Bounds enforcement (duty > 4000, authority > 4000, reminder > 8000, commonPlaybook > 32000, vipPlaybook > 12000)
    expect(() =>
      compileProfile({
        ...STARTER_PROFILE_DATA,
        persona: { ...STARTER_PROFILE_DATA.persona, commonPlaybook: 'x'.repeat(32_001) },
      }),
    ).toThrow();
    expect(() =>
      compileProfile({
        ...STARTER_PROFILE_DATA,
        persona: { ...STARTER_PROFILE_DATA.persona, vipPlaybook: 'x'.repeat(12_001) },
      }),
    ).toThrow();
    expect(() =>
      compileProfile({
        ...STARTER_PROFILE_DATA,
        lexicon: {
          ...STARTER_PROFILE_DATA.lexicon,
          parties: [
            ...STARTER_PROFILE_DATA.lexicon.parties,
            { id: 'worker', kind: 'seat', roles: [], displayName: 'W', duty: 'x'.repeat(4001) },
          ],
        },
      }),
    ).toThrow();
    expect(() =>
      compileProfile({
        ...STARTER_PROFILE_DATA,
        lexicon: {
          ...STARTER_PROFILE_DATA.lexicon,
          parties: [
            ...STARTER_PROFILE_DATA.lexicon.parties,
            { id: 'worker', kind: 'seat', roles: [], displayName: 'W', authority: 'x'.repeat(4001) },
          ],
        },
      }),
    ).toThrow();
    expect(() =>
      compileProfile({
        ...STARTER_PROFILE_DATA,
        lexicon: {
          ...STARTER_PROFILE_DATA.lexicon,
          parties: [
            ...STARTER_PROFILE_DATA.lexicon.parties,
            { id: 'worker', kind: 'seat', roles: [], displayName: 'W', reminder: 'x'.repeat(8001) },
          ],
        },
      }),
    ).toThrow();
  });

  it('merges partial persona playbooks and per-party mandates cleanly across ProfilePackLayer overlays while rejecting unknown keys', () => {
    const merged = mergeProfileLayers(STARTER_PROFILE_DATA, [
      {
        schemaVersion: 1,
        persona: {
          commonPlaybook: 'Shared operational discipline v1',
          vipPlaybook: 'VIP escalation discipline v1',
        },
        lexicon: {
          parties: [
            {
              id: 'worker',
              kind: 'seat',
              roles: [],
              displayName: 'Worker Seat',
              duty: 'Own CI/CD triage.',
              authority: 'Read-only production inspection.',
              reminder: 'Confirm green checks before handoff.',
            },
          ],
        },
      },
    ]);

    expect(merged.persona.assistantName).toBe(STARTER_PROFILE_DATA.persona.assistantName);
    expect(merged.persona.ownerPartyId).toBe(STARTER_PROFILE_DATA.persona.ownerPartyId);
    expect(merged.persona.triagePartyId).toBe(STARTER_PROFILE_DATA.persona.triagePartyId);
    expect(merged.persona.commonPlaybook).toBe('Shared operational discipline v1');
    expect(merged.persona.vipPlaybook).toBe('VIP escalation discipline v1');
    expect(merged.lexicon.parties.find((p) => p.id === 'worker')?.duty).toBe('Own CI/CD triage.');

    // Strict schema still rejects unknown keys inside pack layer persona
    expect(() =>
      mergeProfileLayers(STARTER_PROFILE_DATA, [
        {
          schemaVersion: 1,
          persona: { commonPlaybook: 'ok', unknownPlaybookKey: 'nope' },
        },
      ]),
    ).toThrow();
  });
});
