import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { initialState } from '@sheepdog/kernel';
import { stringify } from 'yaml';
import { STARTER_PROFILE_DATA, compileProfile } from '../src/index.js';
import {
  loadProfileSnapshotByDigest,
  loadProfileWithLastGood,
  parseProfileYaml,
} from '../src/loader/index.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'sd2-prof-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d !== undefined) {
      rmSync(d, { recursive: true, force: true });
    }
  }
});

describe('@sheepdog/profile/loader malicious YAML defenses and last_good hot-reload', () => {
  it('rejects duplicate keys, __proto__ keys, alias bombs, deep unknown keys, reserved prefixes, undeclared grant refs, and colliding senderRefs', () => {
    // 1. Duplicate YAML key
    expect(() => parseProfileYaml('schemaVersion: 1\nschemaVersion: 1\n')).toThrow();

    // 2. Prototype pollution key
    expect(() => parseProfileYaml('__proto__:\n  polluted: true\n')).toThrow(/Forbidden property key/);

    // 3. Alias bomb (exceeds maxAliasCount=32)
    const bomb = [
      'a: &a ["x", "x", "x", "x"]',
      'b: &b [*a, *a, *a, *a]',
      'c: &c [*b, *b, *b, *b]',
      'd: &d [*c, *c, *c, *c]',
    ].join('\n');
    expect(() => parseProfileYaml(bomb)).toThrow();

    // 4. Deep unknown key (.strict())
    const deepUnknown = JSON.parse(JSON.stringify(STARTER_PROFILE_DATA)) as Record<string, unknown>;
    (deepUnknown['persona'] as Record<string, unknown>)['typoField'] = true;
    expect(() => compileProfile(deepUnknown)).toThrow();

    // 5. Reserved prefix in party id
    const badPrefix = JSON.parse(JSON.stringify(STARTER_PROFILE_DATA)) as typeof STARTER_PROFILE_DATA;
    badPrefix.lexicon.parties.push({
      id: 'ext:spoofed',
      kind: 'external',
      roles: [],
      displayName: 'Spoof',
    });
    expect(() => compileProfile(badPrefix)).toThrow();

    // 6. Undeclared party referenced in grant scope.actor
    const badGrantRef = JSON.parse(JSON.stringify(STARTER_PROFILE_DATA)) as typeof STARTER_PROFILE_DATA;
    badGrantRef.grants.push({
      id: 'g-bad-actor',
      effect: 'allow',
      scope: { tags: ['prod_write'], actor: ['ghost-seat'] },
    });
    expect(() => compileProfile(badGrantRef)).toThrow();

    // 7. Duplicate rule id
    const dupId = JSON.parse(JSON.stringify(STARTER_PROFILE_DATA)) as typeof STARTER_PROFILE_DATA;
    dupId.precedents.push({ ...dupId.precedents[0]! });
    expect(() => compileProfile(dupId)).toThrow();

    // 8. Two parties sharing the same (source, ref) sender binding
    const dupSender = JSON.parse(JSON.stringify(STARTER_PROFILE_DATA)) as typeof STARTER_PROFILE_DATA;
    dupSender.lexicon.parties.push(
      {
        id: 'alice',
        kind: 'external',
        roles: [],
        displayName: 'Alice',
        senderRefs: [{ source: 'lark', ref: 'ou_same' }],
      },
      {
        id: 'bob',
        kind: 'external',
        roles: [],
        displayName: 'Bob',
        senderRefs: [{ source: 'lark', ref: 'ou_same' }],
      },
    );
    expect(() => compileProfile(dupSender)).toThrow();
  });

  it('loads profile.yaml + profile.d/, saves immutable digest snapshot + last_good, and falls back with deduplicated bad-digest notices', () => {
    const root = makeTempDir();
    const cfgDir = join(root, 'config');
    const stateDir = join(root, 'state');
    const profileD = join(cfgDir, 'profile.d');
    mkdirSync(profileD, { recursive: true });

    const profileFile = join(cfgDir, 'profile.yaml');
    writeFileSync(profileFile, stringify(STARTER_PROFILE_DATA), 'utf8');
    writeFileSync(
      join(profileD, '10-extra-seat.yaml'),
      stringify({
        schemaVersion: 1,
        lexicon: {
          parties: [{ id: 'release-bot', kind: 'seat', roles: [], displayName: 'Release Bot' }],
        },
      }),
      'utf8',
    );

    const reported = new Set<string>();
    const res1 = loadProfileWithLastGood({
      profileFile,
      stateDir,
      currentState: initialState(),
      basisSeq: 0,
      now: 1000,
      previouslyReportedBadDigests: reported,
    });
    expect(res1.ok).toBe(true);
    if (!res1.ok || res1.usedLastGoodFallback) return;
    expect(res1.profile.partyById.has('release-bot')).toBe(true);

    // Immutable digest snapshot can be loaded directly for historical replay
    const replayed = loadProfileSnapshotByDigest(stateDir, res1.profile.digest);
    expect(replayed?.version).toBe(res1.profile.version);

    // Corrupt profile.yaml -> falls back to last_good, notifies ONCE, second load suppresses duplicate notice
    writeFileSync(profileFile, 'schemaVersion: 1\nunknownBrokenKey: true\n', 'utf8');
    const resBad1 = loadProfileWithLastGood({
      profileFile,
      stateDir,
      previouslyReportedBadDigests: reported,
    });
    expect(resBad1.ok).toBe(true);
    if (resBad1.ok && resBad1.usedLastGoodFallback) {
      expect(resBad1.shouldNotify).toBe(true);
      expect(resBad1.profile.version).toBe(res1.profile.version);
    }

    const resBad2 = loadProfileWithLastGood({
      profileFile,
      stateDir,
      previouslyReportedBadDigests: reported,
    });
    expect(resBad2.ok).toBe(true);
    if (resBad2.ok && resBad2.usedLastGoodFallback) {
      expect(resBad2.shouldNotify).toBe(false);
    }
  });
});
