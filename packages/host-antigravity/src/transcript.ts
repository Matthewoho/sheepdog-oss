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
 * Verifies whether `marker` was actually delivered as a USER_INPUT entry in an Antigravity
 * conversation transcript.
 *
 * CRITICAL (M8): Strictly scans ONLY `type === 'USER_INPUT'` entries (and rejects MODEL/SYSTEM
 * sources). Assistant replies (`PLANNER_RESPONSE`), tool outputs (`GENERIC`), and system messages
 * quoting a delivery marker are NEVER treated as proof of delivery.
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

      const entryType = readStrProp(parsed, 'type');
      const source = readStrProp(parsed, 'source');
      if (entryType !== 'USER_INPUT') {
        continue;
      }
      if (source === 'MODEL' || source === 'SYSTEM') {
        continue;
      }

      const text = extractUserText(parsed);
      if (text.includes(marker)) {
        return 'present';
      }
    }
    return 'absent';
  } catch {
    return 'unknowable';
  }
}
