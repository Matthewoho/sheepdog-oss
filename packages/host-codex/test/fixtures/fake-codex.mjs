#!/usr/bin/env node
// Recorded behavior fixture modeled on 2026-11-16 Codex CLI (0.169.0) live test:
// - §A: `codex app-server` raw NDJSON (no `jsonrpc` field), `initialize`/`initialized`,
//   `hooks/list`, `thread/start`, `thread/resume`, `turn/start`, `turn/steer`, `turn/interrupt`,
//   `thread/items/list`, `item/commandExecution/requestApproval`, `item/fileChange/requestApproval`
// - §A4: `turn/interrupt` stops turn immediately WITHOUT killing running child commands (process group needed!)
// - §C: `codex exec --json` MUST have stdin closed (`</dev/null`), else prints "Reading additional input from stdin..." and hangs.
import { spawn } from 'node:child_process';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';

const argv = process.argv.slice(2);

function getFlag(name) {
  const idx = argv.indexOf(name);
  return idx >= 0 && idx + 1 < argv.length ? argv[idx + 1] : undefined;
}

function hasFlag(name) {
  return argv.includes(name);
}

const sessionsDir = getFlag('--sessions-dir') ?? join(process.env.HOME ?? '/tmp', '.codex', 'sessions');
const recordFile = getFlag('--record-file');
const spawnGrandchildPidFile = getFlag('--spawn-grandchild');
const hookKey = getFlag('--hook-key') ?? 'pre-tool-use-sd2';
const hookHash = getFlag('--hook-hash') ?? 'a'.repeat(64);
const hookStatus = getFlag('--hook-status') ?? 'trusted';
const holdMs = Number.parseInt(getFlag('--hold-ms') ?? '0', 10) || 0;
const preHookDelayMs = Number.parseInt(getFlag('--pre-hook-delay-ms') ?? '0', 10) || 0;
const triggerApprovals = hasFlag('--trigger-approvals');
const assistantOnlyMarker = getFlag('--assistant-only-marker');
const runRealHookBin = getFlag('--run-real-hook');
const approvalCommand = getFlag('--approval-command') ?? 'kubectl delete pod prod-api --namespace prod';
const approvalCallId = getFlag('--approval-call-id') ?? 'call-shared-1';
const busyThreadId = getFlag('--busy-thread-id');
const execExitEarly = hasFlag('--exec-exit-early');

function appendRollout(threadId, entries) {
  const dir = join(sessionsDir, '2026', '11', '26');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `rollout-2026-11-26T00-00-00-${threadId}.jsonl`);
  for (const entry of entries) {
    appendFileSync(file, `${JSON.stringify(entry)}\n`, 'utf8');
  }
  return file;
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

function runRealHook(binPath, payload) {
  return new Promise((resolveHook, rejectHook) => {
    const child = spawn(process.execPath, [binPath, 'pre-tool-use', '--host', 'codex'], {
      env: process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const out = [];
    const err = [];
    child.stdout.on('data', (c) => out.push(c));
    child.stderr.on('data', (c) => err.push(c));
    child.once('error', rejectHook);
    child.once('close', (code) => {
      try {
        resolveHook({ code, json: JSON.parse(Buffer.concat(out).toString('utf8').trim() || '{}'), stderr: Buffer.concat(err).toString('utf8') });
      } catch (e) {
        rejectHook(e);
      }
    });
    child.stdin.end(JSON.stringify(payload));
  });
}

if (argv[0] === 'app-server') {
  const rl = createInterface({ input: process.stdin });
  const recorded = {
    initialized: false,
    hooksListCalls: 0,
    threadStarts: [],
    threadResumes: [],
    turnStarts: [],
    turnSteers: [],
    turnInterrupts: [],
    hookResults: [],
    approvalResponses: [],
  };
  const threadItems = new Map();
  let nextServerReqId = 9000;
  const pendingServerReqs = new Map();
  let activeTurnTimer = null;
  let threadSeq = 0;
  let turnSeq = 0;

  const send = (obj) => {
    process.stdout.write(`${JSON.stringify(obj)}\n`);
  };

  const flushRecord = () => {
    if (!recordFile) return;
    mkdirSync(dirname(recordFile), { recursive: true });
    writeFileSync(recordFile, JSON.stringify(recorded, null, 2), 'utf8');
  };

  const requestClient = (method, params) => {
    const id = `srv-${nextServerReqId}`;
    nextServerReqId += 1;
    return new Promise((res) => {
      pendingServerReqs.set(id, res);
      send({ id, method, params });
    });
  };

  rl.on('line', async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const msg = JSON.parse(trimmed);

    // Response to server-initiated requestApproval
    if (msg.id !== undefined && msg.method === undefined) {
      const waiter = pendingServerReqs.get(msg.id);
      if (waiter) {
        pendingServerReqs.delete(msg.id);
        waiter(msg.result ?? {});
      }
      return;
    }

    const { id, method, params } = msg;

    if (method === 'initialize') {
      send({ id, result: { userAgent: 'fake-codex/0.169.0', codexHome: sessionsDir } });
      return;
    }
    if (method === 'initialized') {
      recorded.initialized = true;
      flushRecord();
      return;
    }
    if (method === 'hooks/list') {
      recorded.hooksListCalls += 1;
      flushRecord();
      send({
        id,
        result: {
          hooks: [
            {
              key: hookKey,
              eventName: 'PreToolUse',
              trustStatus: hookStatus,
              currentHash: hookHash,
              sourcePath: '/<session-flags>/config.toml',
            },
          ],
        },
      });
      return;
    }
    if (method === 'thread/start') {
      threadSeq += 1;
      const threadId = `codex-thr-${threadSeq}`;
      recorded.threadStarts.push({ threadId, params });
      threadItems.set(threadId, []);
      flushRecord();
      send({
        id,
        result: {
          thread: {
            id: threadId,
            path: join(sessionsDir, '2026', '11', '26', `rollout-2026-11-26T00-00-00-${threadId}.jsonl`),
            cwd: params?.cwd ?? process.cwd(),
          },
          sessionId: threadId,
        },
      });
      return;
    }
    if (method === 'thread/resume') {
      const threadId = params?.threadId ?? '';
      recorded.threadResumes.push({ threadId, params });
      flushRecord();
      if (busyThreadId && threadId === busyThreadId) {
        send({
          id,
          error: { code: -32600, message: `thread ${threadId} already has an active writer` },
        });
        return;
      }
      if (!threadItems.has(threadId)) {
        threadItems.set(threadId, []);
      }
      send({
        id,
        result: {
          thread: {
            id: threadId,
            path: join(sessionsDir, '2026', '11', '26', `rollout-2026-11-26T00-00-00-${threadId}.jsonl`),
          },
        },
      });
      return;
    }
    if (method === 'thread/items/list') {
      const threadId = params?.threadId ?? '';
      send({ id, result: { data: threadItems.get(threadId) ?? [] } });
      return;
    }
    if (method === 'turn/steer') {
      const threadId = params?.threadId ?? '';
      const turnId = params?.expectedTurnId ?? '';
      const text = params?.input?.[0]?.text ?? '';
      recorded.turnSteers.push({ threadId, turnId, text });
      flushRecord();
      send({ id, result: { turnId } });
      return;
    }
    if (method === 'turn/interrupt') {
      const threadId = params?.threadId ?? '';
      const turnId = params?.turnId ?? '';
      recorded.turnInterrupts.push({ threadId, turnId });
      flushRecord();
      if (activeTurnTimer) {
        clearTimeout(activeTurnTimer);
        activeTurnTimer = null;
      }
      send({ id, result: {} });
      // Recorded 2026-11-16 §A4 quirk: `turn/interrupt` finishes turn WITHOUT killing child processes!
      send({ method: 'turn/completed', params: { turn: { id: turnId, status: 'interrupted' } } });
      return;
    }
    if (method === 'turn/start') {
      turnSeq += 1;
      const threadId = params?.threadId ?? '';
      const turnId = `codex-turn-${process.pid}-${turnSeq}`;
      const text = params?.input?.[0]?.text ?? '';
      recorded.turnStarts.push({ threadId, turnId, text });
      flushRecord();

      if (assistantOnlyMarker) {
        appendRollout(threadId, [
          {
            timestamp: new Date().toISOString(),
            ordinal: 1,
            type: 'response_item',
            payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'plain prompt' }] },
          },
          {
            timestamp: new Date().toISOString(),
            ordinal: 2,
            type: 'response_item',
            payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: `quoting ${assistantOnlyMarker}` }] },
          },
        ]);
      } else {
        appendRollout(threadId, [
          {
            timestamp: new Date().toISOString(),
            ordinal: 1,
            type: 'response_item',
            payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] },
          },
        ]);
        const list = threadItems.get(threadId) ?? [];
        list.push({ turnId, item: { type: 'userMessage', text } });
        threadItems.set(threadId, list);
      }

      send({ id, result: { turn: { id: turnId, status: 'inProgress', items: [] } } });
      maybeSpawnGrandchild();

      if (preHookDelayMs > 0) {
        await new Promise((r) => setTimeout(r, preHookDelayMs));
      }

      if (runRealHookBin) {
        const hookRes = await runRealHook(runRealHookBin, {
          session_id: threadId,
          turn_id: turnId,
          tool_use_id: approvalCallId,
          tool_name: 'Bash',
          tool_input: { command: approvalCommand },
          cwd: process.cwd(),
        });
        recorded.hookResults.push(hookRes);
        flushRecord();
      }

      if (triggerApprovals) {
        const cmdResp = await requestClient('item/commandExecution/requestApproval', {
          kind: 'command',
          threadId,
          turnId,
          itemId: approvalCallId,
          callId: approvalCallId,
          command: approvalCommand,
          cwd: process.cwd(),
        });
        recorded.approvalResponses.push({ kind: 'command', response: cmdResp });

        const fileResp = await requestClient('item/fileChange/requestApproval', {
          threadId,
          turnId,
          itemId: 'call-file-1',
          callId: 'call-file-1',
          path: '/tmp/workspace-file.txt',
          cwd: process.cwd(),
        });
        recorded.approvalResponses.push({ kind: 'fileChange', response: fileResp });
        flushRecord();
      }

      const delay = holdMs > 0 ? holdMs : 25;
      activeTurnTimer = setTimeout(() => {
        activeTurnTimer = null;
        send({ method: 'turn/completed', params: { turn: { id: turnId, status: 'completed' } } });
      }, delay);
    }
  });

  rl.on('close', () => {
    process.exit(0);
  });
} else if (argv[0] === 'exec') {
  if (recordFile) {
    mkdirSync(dirname(recordFile), { recursive: true });
    writeFileSync(recordFile, JSON.stringify({ mode: 'exec', argv }, null, 2), 'utf8');
  }
  if (execExitEarly) {
    process.stderr.write('simulated early exec exit before thread.started\n');
    process.exit(1);
  }
  // Recorded 2026-11-16 §C behavior: if stdin is NOT closed (`</dev/null`), hang reading stdin!
  let stdinClosed = false;
  process.stdin.resume();
  process.stdin.once('end', () => {
    stdinClosed = true;
  });
  setTimeout(() => {
    if (!stdinClosed) {
      process.stderr.write('Reading additional input from stdin...\n');
      // Deliberately hang until killed to catch missing `stdio: ["ignore", ...]`!
      setInterval(() => {}, 1000);
      return;
    }
    const isResume = argv[1] === 'resume';
    const threadId = isResume ? argv[argv.length - 2] : `codex-exec-${Date.now()}`;
    const prompt = argv[argv.length - 1] ?? '';
    appendRollout(threadId, [
      {
        timestamp: new Date().toISOString(),
        ordinal: 1,
        type: 'response_item',
        payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: prompt }] },
      },
    ]);
    process.stdout.write(`${JSON.stringify({ type: 'thread.started', thread_id: threadId })}\n`);
    process.stdout.write(`${JSON.stringify({ type: 'turn.started' })}\n`);
    // Noisy non-fatal config warning item (2026-11-16 live test §C)
    process.stdout.write(
      `${JSON.stringify({ type: 'item.completed', item: { id: 'item_0', type: 'error', message: 'disable_response_storage is ignored' } })}\n`,
    );
    process.stdout.write(`${JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 12, output_tokens: 6 } })}\n`);
    process.exit(0);
  }, 40);
} else {
  process.stderr.write(`Unknown fake-codex mode: ${argv[0] ?? ''}\n`);
  process.exit(2);
}
