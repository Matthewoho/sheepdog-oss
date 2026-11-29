#!/usr/bin/env node
// Recorded behavior fixture modeled on 2026-11-16 Antigravity Desktop `agentapi` live behavior.
// NEVER connects to any real host or touches real user directories.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const rawArgv = process.argv.slice(2);
// Real Antigravity `language_server` requires leading `agentapi` subcommand!
if (rawArgv[0] !== 'agentapi') {
  process.stderr.write(`error: expected leading 'agentapi' subcommand, got '${rawArgv[0] ?? ''}'\n`);
  process.exit(2);
}
const argv = rawArgv.slice(1);
const verb = argv[0] ?? '';

// Parse optional test flags (`--scenario`, `--count-file`, `--dump-env`) + real flags (`--model=`, `--title=`) + positionals
const flags = new Map();
const positionals = [];
let afterDoubleDash = false;
for (let i = 1; i < argv.length; i += 1) {
  const tok = argv[i] ?? '';
  if (!afterDoubleDash && tok === '--') {
    afterDoubleDash = true;
    continue;
  }
  if (!afterDoubleDash && (tok === '--scenario' || tok === '--count-file' || tok === '--dump-env')) {
    flags.set(tok, argv[i + 1]);
    i += 1;
    continue;
  }
  if (!afterDoubleDash && (tok.startsWith('--model=') || tok.startsWith('--title='))) {
    const eq = tok.indexOf('=');
    flags.set(tok.slice(0, eq), tok.slice(eq + 1));
    continue;
  }
  positionals.push(tok);
}

function getFlag(name) {
  return flags.get(name);
}

const countFile = getFlag('--count-file');
if (countFile) {
  mkdirSync(dirname(countFile), { recursive: true });
  const prev = existsSync(countFile) ? Number.parseInt(readFileSync(countFile, 'utf8').trim(), 10) || 0 : 0;
  writeFileSync(countFile, String(prev + 1), 'utf8');
}

const dumpEnvPath = getFlag('--dump-env');
if (dumpEnvPath) {
  mkdirSync(dirname(dumpEnvPath), { recursive: true });
  writeFileSync(dumpEnvPath, JSON.stringify({ verb, argv: rawArgv, env: process.env }, null, 2), 'utf8');
}

const scenario = getFlag('--scenario') ?? 'normal';
const convId = verb === 'send-message' ? (positionals[0] ?? `conv-${Date.now()}`) : `conv-${Date.now()}`;
const message = verb === 'send-message' ? (positionals[1] ?? '') : (positionals[0] ?? '');
const appDataDir = process.env.ANTIGRAVITY_APP_DATA_DIR ?? '';

function appendTranscript(entry) {
  if (!appDataDir) return;
  const logDir = join(appDataDir, 'brain', convId, '.system_generated', 'logs');
  mkdirSync(logDir, { recursive: true });
  appendFileSync(join(logDir, 'transcript_full.jsonl'), `${JSON.stringify(entry)}\n`, 'utf8');
}

if (scenario === 'csrf_once') {
  const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN ?? '';
  if (csrf.startsWith('stale-')) {
    process.stderr.write(`rpc error: code = PermissionDenied desc = invalid CSRF token (${csrf})\n`);
    process.exit(1);
  }
}

if (scenario === 'session_not_found') {
  process.stderr.write(`rpc error: code = NotFound desc = conversation not found: ${convId}\n`);
  process.exit(1);
}

if (scenario === 'assistant_only_marker') {
  appendTranscript({
    step_index: 0,
    source: 'USER_EXPLICIT',
    type: 'USER_INPUT',
    status: 'DONE',
    content: 'unrelated earlier prompt',
  });
  appendTranscript({
    step_index: 1,
    source: 'MODEL',
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    content: `Assistant quoting marker: ${message}`,
  });
  process.stdout.write(`${JSON.stringify({ conversation_id: convId, turn_completed: true })}\n`);
  process.exit(0);
}

if (scenario === 'plain_text_send') {
  appendTranscript({
    step_index: 0,
    source: 'USER_EXPLICIT',
    type: 'USER_INPUT',
    status: 'DONE',
    content: message,
  });
  appendTranscript({
    step_index: 1,
    source: 'MODEL',
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    content: 'done',
  });
  process.stdout.write('Message sent\n');
  process.exit(0);
}

if (scenario === 'json_msg_id_send') {
  appendTranscript({
    step_index: 0,
    source: 'USER_EXPLICIT',
    type: 'USER_INPUT',
    status: 'DONE',
    content: message,
  });
  appendTranscript({
    step_index: 1,
    source: 'MODEL',
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    content: 'done',
  });
  process.stdout.write(`${JSON.stringify({ id: 'msg-123', turn_completed: true })}\n`);
  process.exit(0);
}

if (scenario === 'timeout_after_write') {
  appendTranscript({
    step_index: 0,
    source: 'USER_EXPLICIT',
    type: 'USER_INPUT',
    status: 'DONE',
    content: message,
  });
  setTimeout(() => {
    process.stdout.write(`${JSON.stringify({ conversation_id: convId })}\n`);
    process.exit(0);
  }, 10_000);
} else {
  appendTranscript({
    step_index: 0,
    source: 'USER_EXPLICIT',
    type: 'USER_INPUT',
    status: 'DONE',
    content: message,
  });
  if (scenario !== 'async_wait_transcript') {
    appendTranscript({
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      content: 'acknowledged',
    });
  }
  const payload =
    scenario === 'async_wait_transcript'
      ? { response: { newConversation: { conversationId: convId } } }
      : verb === 'new-conversation'
        ? { response: { newConversation: { conversationId: convId } }, status: 'SUCCESS', turn_completed: true }
        : { response: { sendMessage: {} }, status: 'SUCCESS', turn_completed: true };
  // Emit pretty-printed multi-line JSON just like real `language_server agentapi`!
  process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  process.exit(0);
}
