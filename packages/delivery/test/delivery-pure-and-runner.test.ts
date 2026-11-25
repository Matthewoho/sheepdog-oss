import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  EMPTY_BODY_SHA256,
  MAX_DELIVERY_PAYLOAD_BYTES,
  decide,
  evolve,
  initialState,
  type Command,
  type Event,
  type State,
} from '@sheepdog/kernel';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import {
  HOST_ERROR_RECOVERY,
  createEmptySessionIndex,
  evaluateStopGate,
  evolveSessionIndex,
  formatDeliveryMarker,
  rebuildSessionIndexFromEvents,
  rebuildSessionIndexFromState,
  renderDeliveryPrompt,
  resolveCallerSessionContext,
  truncateUtf8ToBytes,
  utf8ByteLength,
} from '../src/index.js';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const PURE_SRC_DIR = resolve(TEST_DIR, '../src');

function collectPureTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'runner') continue;
      out.push(...collectPureTsFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.ts')) {
      out.push(full);
    }
  }
  return out;
}

function findPurityViolations(src: string, fileName: string): string[] {
  const sf = ts.createSourceFile(fileName, src, ts.ScriptTarget.Latest, true);
  const issues: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      const mod = node.moduleSpecifier;
      if (
        mod !== undefined &&
        ts.isStringLiteral(mod) &&
        (mod.text.startsWith('node:') ||
          mod.text === 'zod' ||
          mod.text === 'yaml' ||
          mod.text.startsWith('@sheepdog/client'))
      ) {
        issues.push(`forbidden import '${mod.text}'`);
      }
    }
    if (
      ts.isPropertyAccessExpression(node) &&
      ts.isIdentifier(node.expression) &&
      ((node.expression.text === 'Date' && node.name.text === 'now') ||
        (node.expression.text === 'Math' && node.name.text === 'random') ||
        (node.expression.text === 'process' && node.name.text === 'env'))
    ) {
      issues.push(`forbidden ambient access ${node.getText(sf)}`);
    }
    if (ts.isAsExpression(node) && node.type.getText(sf).trim() !== 'const') {
      issues.push(`forbidden type assertion ${node.getText(sf)}`);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return issues;
}

describe('@sheepdog/delivery pure core (UTF-8 byte gate, SessionIndex, Stop matrix, purity)', () => {
  it('passes strict AST purity guards across delivery pure root', () => {
    const files = collectPureTsFiles(PURE_SRC_DIR);
    expect(files.length).toBeGreaterThanOrEqual(4);
    for (const f of files) {
      expect(findPurityViolations(readFileSync(f, 'utf8'), f), f).toEqual([]);
    }
  });

  it('enforces 40,000 UTF-8 byte gate on 20,000 CJK characters without corrupting header marker (E13 / M9)', () => {
    const cjk20k = '测'.repeat(20_000); // 20,000 UTF-16 code units, 60,000 UTF-8 bytes!
    expect(cjk20k.length).toBe(20_000);
    expect(utf8ByteLength(cjk20k)).toBe(60_000);

    const rendered = renderDeliveryPrompt({
      deliveryId: 'del-cjk-1',
      targetParty: 'worker-a',
      itemId: 'item-cjk',
      itemTitle: 'Large CJK Payload',
      priority: 'normal',
      receiptRequired: true,
      signals: [
        {
          signalId: 'sig-cjk-1',
          rev: 1,
          sender: 'alice',
          channelId: 'ch-1',
          excerpt: cjk20k,
          totalBytes: 60_000,
        },
        {
          signalId: 'sig-cjk-2',
          rev: 1,
          sender: 'bob',
          channelId: 'ch-1',
          excerpt: '补'.repeat(15_000),
          totalBytes: 45_000,
        },
      ],
    });

    expect(rendered.bytes).toBeLessThanOrEqual(MAX_DELIVERY_PAYLOAD_BYTES);
    expect(Buffer.byteLength(rendered.text, 'utf8')).toBe(rendered.bytes);
    expect(rendered.text.startsWith(formatDeliveryMarker('del-cjk-1'))).toBe(true);
    expect(rendered.stage).not.toBe('full_excerpts');

    // Stage 4 stress test: 1600 signals overflows Stage 3 AND Stage 4 so paging omits excess signals within 40KB
    const manySignals = Array.from({ length: 1600 }, (_, i) => ({
      signalId: `sig-many-${String(i).padStart(4, '0')}-extra-long-identifier-token`,
      rev: 1,
      sender: 'sender-user',
      channelId: 'channel-demo',
      excerpt: '详'.repeat(100),
      totalBytes: 300,
    }));
    const paged = renderDeliveryPrompt({
      deliveryId: 'del-many',
      targetParty: 'worker-a',
      priority: 'normal',
      receiptRequired: false,
      signals: manySignals,
    });
    expect(paged.bytes).toBeLessThanOrEqual(MAX_DELIVERY_PAYLOAD_BYTES);
    expect(paged.text.startsWith(formatDeliveryMarker('del-many'))).toBe(true);
    expect(paged.stage).toBe('count_and_paging');
    expect(paged.omittedSignalCount).toBeGreaterThan(0);

    // UTF-8 boundary safe truncation preserves surrogate pairs
    const emojiStr = '🚀🔥✅'.repeat(10);
    const trunc = truncateUtf8ToBytes(emojiStr, 10);
    expect(utf8ByteLength(trunc)).toBeLessThanOrEqual(10);
    expect(trunc).toBe('🚀🔥');
  });

  it('maintains SessionIndex fold parity with rebuildSessionIndexFromState and classifies unknown managed session as lamb (M14)', () => {
    const cmds: Command[] = [
      {
        id: 'c1',
        type: 'policy.apply',
        actor: 'system',
        at: 100,
        payload: {
          version: 'v1',
          params: { archiveAfterMs: 10_000, reopenWindowMs: 10_000, defaultClaimWindowMs: 1000 },
        },
      },
      {
        id: 'c2',
        type: 'party.register',
        actor: 'system',
        at: 101,
        payload: { partyId: 'owner', kind: 'seat', roles: ['owner'] },
      },
      {
        id: 'c3',
        type: 'party.register',
        actor: 'system',
        at: 102,
        payload: { partyId: 'worker-a', kind: 'seat', roles: [] },
      },
      {
        id: 'c4',
        type: 'item.open',
        actor: 'system',
        at: 103,
        payload: { itemId: 'it-1', title: 'T1', responsible: 'worker-a' },
      },
      {
        id: 'c5',
        type: 'delivery.plan',
        actor: 'system',
        at: 104,
        payload: {
          deliveryId: 'd-1',
          targetParty: 'worker-a',
          itemId: 'it-1',
          priority: 'normal',
          receiptRequired: true,
        },
      },
      {
        id: 'c6',
        type: 'delivery.dispatch',
        actor: 'system',
        at: 105,
        payload: {
          deliveryId: 'd-1',
          attempt: 1,
          payloadHash: EMPTY_BODY_SHA256,
          payloadBytes: 64,
          mode: 'turn',
          hostSessionRef: 'sess-main',
        },
      },
      {
        id: 'c7',
        type: 'delivery.start',
        actor: 'system',
        at: 106,
        payload: {
          deliveryId: 'd-1',
          hostSessionRef: 'sess-main',
          hostTurnRef: 'turn-1',
          evidenceKind: 'host_ack',
        },
      },
      {
        id: 'c8',
        type: 'delivery.ackRules',
        actor: 'worker-a',
        at: 107,
        expectedRev: 3,
        payload: { deliveryId: 'd-1', state: 'read' },
      },
    ];

    let state: State = initialState();
    let incIndex = createEmptySessionIndex();
    const allEvents: Event[] = [];
    for (const cmd of cmds) {
      const dec = decide(state, cmd);
      expect(dec.ok).toBe(true);
      if (!dec.ok) throw new Error('unreachable');
      for (const ev of dec.events) {
        state = evolve(state, ev);
        incIndex = evolveSessionIndex(incIndex, ev);
        allEvents.push(ev);
      }
    }

    const fromEvents = rebuildSessionIndexFromEvents(allEvents);
    const fromState = rebuildSessionIndexFromState(state);
    expect(incIndex).toEqual(fromEvents);
    expect(fromState.bySession.get('sess-main')).toEqual(incIndex.bySession.get('sess-main'));

    // Known session -> main
    const mainCtx = resolveCallerSessionContext(incIndex, 'worker-a', 'sess-main', 'd-1');
    expect(mainCtx.sessionRole).toBe('main');
    expect(mainCtx.delivery?.deliveryId).toBe('d-1');

    // Unknown session with managed deliveryId -> lamb! (M14)
    const lambCtx = resolveCallerSessionContext(incIndex, 'worker-a', 'sess-subagent-99', 'd-1');
    expect(lambCtx.sessionRole).toBe('lamb');
  });

  it('enforces Stop Gate 6-condition matrix and recovery table invariants (M10 / M13)', () => {
    expect(HOST_ERROR_RECOVERY.writer_busy).toBe('keep_queued_wait_idle');
    expect(HOST_ERROR_RECOVERY.hook_untrusted).toBe('quarantine_host_alert_owner');
    expect(HOST_ERROR_RECOVERY.timeout_ambiguous).toBe('verify_transcript_first');

    // Blocks on missing receipt when turn matches and count < 2
    const blocked = evaluateStopGate({
      isManagedMainSession: true,
      stopped: false,
      normalCompletion: true,
      hostDialect: 'antigravity',
      activeDeliveryId: 'd-1',
      activeDeliveryStarted: true,
      receiptRequired: true,
      hasReceipt: false,
      lastUserMessageContainsMarker: true,
      daemonBlockCount: 0,
      executionNum: 0,
    });
    expect(blocked.action).toBe('block');
    expect(blocked.incrementBlockCount).toBe(true);

    // Allows once daemonBlockCount reaches 2 (or executionNum reaches 2)
    const capped = evaluateStopGate({
      isManagedMainSession: true,
      stopped: false,
      normalCompletion: true,
      hostDialect: 'antigravity',
      activeDeliveryId: 'd-1',
      activeDeliveryStarted: true,
      receiptRequired: true,
      hasReceipt: false,
      lastUserMessageContainsMarker: true,
      daemonBlockCount: 2,
      executionNum: 1,
    });
    expect(capped.action).toBe('allow');

    // Allows immediately when stopped (even without receipt!)
    const stoppedAllow = evaluateStopGate({
      isManagedMainSession: true,
      stopped: true,
      normalCompletion: true,
      hostDialect: 'codex',
      activeDeliveryId: 'd-1',
      activeDeliveryStarted: true,
      receiptRequired: true,
      hasReceipt: false,
      deliveryTurnRef: 't-1',
      currentTurnId: 't-1',
      daemonBlockCount: 0,
    });
    expect(stoppedAllow.action).toBe('allow');

    // Allows when user manually opened a new turn (marker absent)
    const manualTurn = evaluateStopGate({
      isManagedMainSession: true,
      stopped: false,
      normalCompletion: true,
      hostDialect: 'antigravity',
      activeDeliveryId: 'd-1',
      activeDeliveryStarted: true,
      receiptRequired: true,
      hasReceipt: false,
      lastUserMessageContainsMarker: false,
      daemonBlockCount: 0,
    });
    expect(manualTurn.action).toBe('allow');
  });
});
