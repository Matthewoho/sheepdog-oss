#!/usr/bin/env node
// Recorded behavior fixture modeled on 2026-11-16 Antigravity CLI (`agy` 1.5.9) live test:
// - §1/§2/§3: `agy -p --output-format stream-json [--conversation <id>]` + `transcript_full.jsonl`
// - §5.1: SIGINT stops `agy -p` while child commands stay in the process group unless `-pgid` is killed
// - §5.3: `agy acp` JSON-RPC 2.0 `initialize`/`session/new`/`session/prompt`/`session/cancel`,
//   including the real steer quirk where prompt #2 causes prompt #1 to immediately resolve with
//   `stopReason: "end_turn"` while prompt #2 completes the combined turn.
import { spawn } from 'node:child_process';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';

const argv = process.argv.slice(2);

function getFlag(name) {
  const idx = argv.indexOf(name);
  return idx >= 0 && idx + 1 < argv.length ? argv[idx + 1] : undefined;
}

const appDataDir = getFlag('--app-data-dir') ?? join(process.env.HOME ?? '/tmp', '.gemini', 'antigravity-cli');
const recordFile = getFlag('--record-file');
const spawnGrandchildPidFile = getFlag('--spawn-grandchild');
const steerDelayMs = Number.parseInt(getFlag('--steer-delay-ms') ?? '0', 10) || 0;
const holdMs = Number.parseInt(getFlag('--hold-ms') ?? '0', 10) || 0;
const sendInboundRequest = argv.includes('--send-inbound-request');

function writeTranscriptUser(convId, text) {
  const logDir = join(appDataDir, 'brain', convId, '.system_generated', 'logs');
  mkdirSync(logDir, { recursive: true });
  appendFileSync(
    join(logDir, 'transcript_full.jsonl'),
    `${JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: text })}\n`,
    'utf8',
  );
}

function maybeSpawnGrandchild() {
  if (!spawnGrandchildPidFile) return null;
  const gc = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    stdio: 'ignore',
  });
  mkdirSync(dirname(spawnGrandchildPidFile), { recursive: true });
  writeFileSync(spawnGrandchildPidFile, String(gc.pid), 'utf8');
  return gc;
}

if (argv[0] === 'acp') {
  const rl = createInterface({ input: process.stdin });
  let currentSessionId = 'acp-sess-1';
  let activePrompt = null; // { id, timer }
  const recorded = { mcpServers: null, prompts: [], inboundReplies: [], cancelled: false };

  const send = (obj) => {
    process.stdout.write(`${JSON.stringify(obj)}\n`);
  };

  const flushRecord = () => {
    if (!recordFile) return;
    mkdirSync(dirname(recordFile), { recursive: true });
    writeFileSync(recordFile, JSON.stringify(recorded, null, 2), 'utf8');
  };

  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const msg = JSON.parse(trimmed);
    const { id, method, params } = msg;

    // Record client's JSON-RPC reply to our agent-initiated inbound request (P1-4 test)
    if (method === undefined && id !== undefined) {
      recorded.inboundReplies.push(msg);
      flushRecord();
      return;
    }

    if (method === 'initialize') {
      send({
        jsonrpc: '2.0',
        id,
        result: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
      });
      return;
    }

    if (method === 'session/new') {
      recorded.mcpServers = params?.mcpServers ?? [];
      flushRecord();
      send({ jsonrpc: '2.0', id, result: { sessionId: currentSessionId } });
      return;
    }

    if (method === 'session/load') {
      currentSessionId = params?.sessionId ?? currentSessionId;
      recorded.mcpServers = params?.mcpServers ?? [];
      flushRecord();
      send({ jsonrpc: '2.0', id, result: { sessionId: currentSessionId } });
      return;
    }

    if (method === 'session/cancel') {
      recorded.cancelled = true;
      flushRecord();
      if (activePrompt) {
        clearTimeout(activePrompt.timer);
        send({ jsonrpc: '2.0', id: activePrompt.id, result: { stopReason: 'cancelled' } });
        activePrompt = null;
      }
      return;
    }

    if (method === 'session/prompt') {
      const text = params?.prompt?.[0]?.text ?? '';
      recorded.prompts.push({ id, text });
      flushRecord();
      writeTranscriptUser(currentSessionId, text);
      maybeSpawnGrandchild();

      // Recorded 2026-11-16 live test §5.3 quirk:
      // If a second prompt arrives while the first is still running, immediately end prompt #1
      // with `stopReason: "end_turn"` and complete the combined response on prompt #2!
      if (activePrompt) {
        clearTimeout(activePrompt.timer);
        const prev = activePrompt;
        activePrompt = null;
        send({ jsonrpc: '2.0', id: prev.id, result: { stopReason: 'end_turn' } });
      }

      if (sendInboundRequest) {
        // Deliberately reuse the SAME numeric `id` as the in-flight prompt to test P1-4!
        send({
          jsonrpc: '2.0',
          id,
          method: 'session/request_permission',
          params: { sessionId: currentSessionId, tool: 'shell' },
        });
      }

      const delay = steerDelayMs > 0 ? steerDelayMs : holdMs > 0 ? holdMs : 20;
      const timer = setTimeout(() => {
        if (activePrompt && activePrompt.id === id) {
          activePrompt = null;
        }
        send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
      }, delay);
      activePrompt = { id, timer };
    }
  });

  rl.on('close', () => {
    process.exit(0);
  });
} else if (argv[0] === '-p') {
  const prompt = argv[1] ?? '';
  const convId = getFlag('--conversation') ?? `agy-p-${Date.now()}`;
  const model = getFlag('--model') ?? 'test-model';
  if (recordFile) {
    mkdirSync(dirname(recordFile), { recursive: true });
    writeFileSync(
      recordFile,
      JSON.stringify({ prompt, convId, model, managedEnv: { SD2_PARTY: process.env.SD2_PARTY, SD2_DELIVERY_ID: process.env.SD2_DELIVERY_ID } }, null, 2),
      'utf8',
    );
  }
  writeTranscriptUser(convId, prompt);
  process.stdout.write(`${JSON.stringify({ event: 'init', conversation_id: convId, init: { model } })}\n`);
  maybeSpawnGrandchild();

  // Mimic real `agy -p` SIGINT quirk (2026-11-16 §5.1): leader exits on SIGINT WITHOUT killing its child!
  process.on('SIGINT', () => {
    process.stdout.write(
      `${JSON.stringify({ event: 'result', result: { conversation_id: convId, status: 'ERROR', error: 'interrupted', finished_reason: 'interrupted' } })}\n`,
    );
    process.exit(1);
  });

  const delay = holdMs > 0 ? holdMs : 30;
  setTimeout(() => {
    process.stdout.write(
      `${JSON.stringify({ event: 'result', result: { conversation_id: convId, status: 'SUCCESS', response: 'ok', num_turns: 1 } })}\n`,
    );
    process.exit(0);
  }, delay);
} else {
  process.stderr.write(`Unknown fake-agy mode: ${argv[0] ?? ''}\n`);
  process.exit(2);
}
