import { existsSync, readFileSync, readdirSync } from 'node:fs';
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

function extractTextContent(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    const parts: string[] = [];
    for (const part of value) {
      if (typeof part === 'string') {
        parts.push(part);
      } else if (isRecord(part)) {
        const t = readStrProp(part, 'text') ?? readStrProp(part, 'content');
        if (t !== undefined) parts.push(t);
      }
    }
    return parts.join('\n');
  }
  if (isRecord(value)) {
    return readStrProp(value, 'text') ?? readStrProp(value, 'content') ?? '';
  }
  return '';
}

/**
 * Checks `thread/items/list` items for `marker`.
 * CRITICAL (M8): Strictly inspects ONLY `item.type === 'userMessage'` entries.
 * Assistant `agentMessage`, `reasoning`, `commandExecution`, and `mcpToolCall` items are ignored.
 */
export function verifyCodexItemsList(items: readonly unknown[], marker: string): VerifyResult {
  if (marker.trim().length === 0) return 'unknowable';
  for (const rawEntry of items) {
    if (!isRecord(rawEntry)) continue;
    const item = isRecord(rawEntry.item) ? rawEntry.item : rawEntry;
    const itemType = readStrProp(item, 'type');
    if (itemType !== 'userMessage') {
      continue;
    }
    const text =
      extractTextContent(item.text) ||
      extractTextContent(item.content) ||
      extractTextContent(item.input);
    if (text.includes(marker)) {
      return 'present';
    }
  }
  return 'absent';
}

function findRolloutFileInTree(rootDir: string, threadId: string, maxDepth = 5): string | null {
  if (!existsSync(rootDir) || maxDepth < 0) return null;
  const entries = readdirSync(rootDir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = join(rootDir, entry.name);
    if (entry.isFile() && entry.name.endsWith('.jsonl') && entry.name.includes(threadId)) {
      return fullPath;
    }
    if (entry.isDirectory() && maxDepth > 0) {
      const nested = findRolloutFileInTree(fullPath, threadId, maxDepth - 1);
      if (nested !== null) return nested;
    }
  }
  return null;
}

/**
 * Verifies whether `marker` was delivered as a user-role entry in a Codex rollout JSONL file.
 *
 * CRITICAL (M8): Inspects ONLY:
 * - `type === 'response_item'` with `payload.type === 'message'` and `payload.role === 'user'`
 * - `type === 'item.completed'` / `type === 'userMessage'` where `item.type === 'userMessage'`
 * NEVER scans `role === 'assistant'`, `agentMessage`, `function_call_output`, or `reasoning`.
 */
export function verifyCodexRolloutFile(rolloutPath: string, marker: string): VerifyResult {
  if (marker.trim().length === 0) return 'unknowable';
  if (!existsSync(rolloutPath)) return 'absent';
  try {
    const lines = readFileSync(rolloutPath, 'utf8').split('\n');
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

      const topType = readStrProp(parsed, 'type');

      // Standard Codex rollout format (2026-11-16 live test §A5):
      // { timestamp, ordinal, type: "response_item", payload: { type: "message", role: "user", content: [...] } }
      if (topType === 'response_item' && isRecord(parsed.payload)) {
        const pType = readStrProp(parsed.payload, 'type');
        const role = readStrProp(parsed.payload, 'role');
        if (pType === 'message' && role === 'user') {
          const text = extractTextContent(parsed.payload.content) || extractTextContent(parsed.payload.text);
          if (text.includes(marker)) {
            return 'present';
          }
        }
        continue;
      }

      // Direct userMessage item record
      if (topType === 'userMessage') {
        const text =
          extractTextContent(parsed.text) ||
          extractTextContent(parsed.content) ||
          extractTextContent(parsed.input);
        if (text.includes(marker)) {
          return 'present';
        }
        continue;
      }

      if (isRecord(parsed.item) && readStrProp(parsed.item, 'type') === 'userMessage') {
        const text =
          extractTextContent(parsed.item.text) ||
          extractTextContent(parsed.item.content) ||
          extractTextContent(parsed.item.input);
        if (text.includes(marker)) {
          return 'present';
        }
      }
    }
    return 'absent';
  } catch {
    return 'unknowable';
  }
}

export function verifyCodexRolloutInDirs(
  dirs: readonly string[],
  threadId: string,
  marker: string,
): VerifyResult {
  if (threadId.trim().length === 0 || marker.trim().length === 0) {
    return 'unknowable';
  }
  const existingDirs = dirs.map((d) => resolve(d)).filter((d) => existsSync(d));
  if (existingDirs.length === 0) {
    return 'unknowable';
  }
  for (const dir of existingDirs) {
    const file = findRolloutFileInTree(dir, threadId);
    if (file !== null) {
      return verifyCodexRolloutFile(file, marker);
    }
  }
  return 'absent';
}
