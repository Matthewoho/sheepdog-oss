import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { VerifyResult } from '@sheepdog/delivery';

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function readStrProp(obj: Record<string, unknown>, key: string): string | undefined {
  if (!Object.hasOwn(obj, key)) return undefined;
  const val = obj[key];
  return typeof val === 'string' ? val : undefined;
}

function extractUserText(obj: Record<string, unknown>): string {
  const candidates = [obj.content, obj.text, obj.message];
  for (const val of candidates) {
    if (typeof val === 'string') {
      return val;
    }
    if (Array.isArray(val)) {
      const parts: string[] = [];
      for (const item of val) {
        if (typeof item === 'string') {
          parts.push(item);
        } else if (isRecord(item)) {
          const t = readStrProp(item, 'text') ?? readStrProp(item, 'content');
          if (t !== undefined) {
            parts.push(t);
          }
        }
      }
      if (parts.length > 0) {
        return parts.join('\n');
      }
    }
    if (isRecord(val)) {
      const t = readStrProp(val, 'text') ?? readStrProp(val, 'content');
      if (t !== undefined) {
        return t;
      }
    }
  }
  return '';
}

export function getAntigravityTranscriptCandidates(
  appDataDir: string,
  conversationId: string,
): readonly string[] {
  const logsDir = join(resolve(appDataDir), 'brain', conversationId, '.system_generated', 'logs');
  return [join(logsDir, 'transcript_full.jsonl'), join(logsDir, 'transcript.jsonl')];
}

/**
 * Returns true if a transcript JSONL line is an authoritative Antigravity delivery input containing `marker`:
 * - `agentapi new-conversation` writes `type === 'USER_INPUT'` (`source !== 'MODEL' && source !== 'SYSTEM'`).
 * - `agentapi send-message` writes `type === 'SYSTEM_MESSAGE'` (`source === 'SYSTEM'`) wrapped in
 *   Antigravity's `<SYSTEM_MESSAGE>` / `[Message] ... sender=system ... content=...` envelope.
 *
 * CRITICAL (M8): Assistant replies (`PLANNER_RESPONSE`), tool outputs (`GENERIC`), and `source === 'MODEL'`
 * entries are ALWAYS rejected so a model quoting a delivery marker can NEVER spoof delivery proof.
 */
export function isAntigravityDeliveryEnvelope(
  parsed: Record<string, unknown>,
  marker: string,
): boolean {
  const entryType = readStrProp(parsed, 'type');
  const source = readStrProp(parsed, 'source');
  if (source === 'MODEL') {
    return false;
  }
  if (entryType === 'USER_INPUT' && source !== 'SYSTEM') {
    return extractUserText(parsed).includes(marker);
  }
  if (entryType === 'SYSTEM_MESSAGE' && source === 'SYSTEM') {
    const text = extractUserText(parsed);
    return (
      text.includes(marker) &&
      (text.includes('<SYSTEM_MESSAGE>') || text.includes('[Message]'))
    );
  }
  return false;
}

/**
 * Verifies whether `marker` was actually delivered as an authoritative input entry in an Antigravity
 * conversation transcript.
 */
export function verifyAntigravityTranscript(
  appDataDir: string,
  conversationId: string,
  marker: string,
): VerifyResult {
  if (conversationId.trim().length === 0 || marker.trim().length === 0) {
    return 'unknowable';
  }
  const resolvedAppDir = resolve(appDataDir);
  if (!existsSync(resolvedAppDir)) {
    return 'unknowable';
  }

  const candidates = getAntigravityTranscriptCandidates(resolvedAppDir, conversationId);
  const targetPath = candidates.find((p) => existsSync(p));
  if (targetPath === undefined) {
    return 'absent';
  }

  try {
    const raw = readFileSync(targetPath, 'utf8');
    const lines = raw.split('\n');
    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed.length === 0) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        continue;
      }
      if (!isRecord(parsed)) continue;

      if (isAntigravityDeliveryEnvelope(parsed, marker)) {
        return 'present';
      }
    }
    return 'absent';
  } catch {
    return 'unknowable';
  }
}
