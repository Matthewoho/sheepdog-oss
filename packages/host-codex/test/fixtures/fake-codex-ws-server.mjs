#!/usr/bin/env node
// Recorded behavior fixture modeled on 2026-11-16 Codex Desktop `codex app-server proxy` live test (§E):
// WebSocket server over Unix domain socket (`ws+unix://<sockPath>:/`) speaking Codex app-server protocol.
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { dirname } from 'node:path';
import { WebSocketServer } from 'ws';

const argv = process.argv.slice(2);
function getFlag(name) {
  const idx = argv.indexOf(name);
  return idx >= 0 && idx + 1 < argv.length ? argv[idx + 1] : undefined;
}

const sockPath = getFlag('--sock');
if (!sockPath) {
  process.stderr.write('Missing --sock\n');
  process.exit(2);
}
const hookHash = getFlag('--hook-hash') ?? 'a'.repeat(64);
const hookStatus = getFlag('--hook-status') ?? 'trusted';
const busyThreads = new Set((getFlag('--busy-threads') ?? '').split(',').filter(Boolean));
const busyOnTurnThreads = new Set((getFlag('--busy-on-turn-threads') ?? '').split(',').filter(Boolean));
const holdTurnMs = Number.parseInt(getFlag('--hold-turn-ms') ?? '40', 10) || 40;
const statsFile = getFlag('--stats-file');

const stats = { threadStarts: 0, turnStarts: 0, busyRejections: 0 };
const threadItems = new Map();
let threadSeq = 0;
let turnSeq = 0;

function flushStats() {
  if (!statsFile) return;
  mkdirSync(dirname(statsFile), { recursive: true });
  writeFileSync(statsFile, JSON.stringify(stats, null, 2), 'utf8');
}

const httpServer = createHttpServer();
const wss = new WebSocketServer({ server: httpServer });

wss.on('connection', (ws) => {
  const send = (obj) => {
    if (ws.readyState === ws.OPEN) {
      ws.send(JSON.stringify(obj));
    }
  };

  ws.on('message', (raw) => {
    const msg = JSON.parse(String(raw));
    const { id, method, params = {} } = msg;

    if (method === 'initialize') {
      send({ id, result: { userAgent: 'fake-codex-desktop/0.169.0' } });
    } else if (method === 'hooks/list') {
      send({
        id,
        result: {
          hooks: [
            {
              key: 'pre-tool-use-sd2',
              eventName: 'PreToolUse',
              trustStatus: hookStatus,
              currentHash: hookHash,
            },
          ],
        },
      });
    } else if (method === 'thread/start') {
      stats.threadStarts += 1;
      threadSeq += 1;
      const tid = `ws-thr-${threadSeq}`;
      threadItems.set(tid, []);
      flushStats();
      send({ id, result: { thread: { id: tid }, sessionId: tid } });
    } else if (method === 'thread/resume') {
      const tid = String(params.threadId ?? '');
      if (busyThreads.has(tid)) {
        stats.busyRejections += 1;
        flushStats();
        send({
          id,
          error: { code: -32600, message: `thread ${tid} already has an active writer` },
        });
        return;
      }
      if (!threadItems.has(tid)) threadItems.set(tid, []);
      send({ id, result: { thread: { id: tid } } });
    } else if (method === 'thread/items/list') {
      send({ id, result: { data: threadItems.get(String(params.threadId ?? '')) ?? [] } });
    } else if (method === 'turn/start') {
      const tid = String(params.threadId ?? '');
      if (busyOnTurnThreads.has(tid)) {
        stats.busyRejections += 1;
        flushStats();
        send({
          id,
          error: { code: -32600, message: `thread ${tid} already has an active writer` },
        });
        return;
      }
      stats.turnStarts += 1;
      turnSeq += 1;
      const turnId = `ws-turn-${turnSeq}`;
      const text = params.input?.[0]?.text ?? '';
      const list = threadItems.get(tid) ?? [];
      list.push({ turnId, item: { type: 'userMessage', text } });
      threadItems.set(tid, list);
      flushStats();
      send({ id, result: { turn: { id: turnId, status: 'inProgress', items: [] } } });
      setTimeout(() => {
        send({ method: 'turn/completed', params: { turn: { id: turnId, status: 'completed' } } });
      }, holdTurnMs);
    }
  });
});

httpServer.listen(sockPath, () => {
  flushStats();
  process.stdout.write(`${JSON.stringify({ ready: true, sockPath })}\n`);
});

const shutdown = () => {
  for (const c of wss.clients) c.terminate();
  wss.close(() => httpServer.close(() => process.exit(0)));
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
