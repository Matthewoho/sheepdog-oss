import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  NdjsonLineReader,
  SheepdogClient,
  SheepdogRpcError,
  QueueFileSchema,
} from '../src/index.js';

const createdDirs: string[] = [];
const openServers: Server[] = [];

function makeShortTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'sd2-cs-'));
  createdDirs.push(dir);
  return dir;
}

function listenMockUnixServer(
  sockPath: string,
  onLine: (line: string, socket: Socket) => void,
): Promise<Server> {
  return new Promise((resolve, reject) => {
    const server = createServer((socket) => {
      const reader = new NdjsonLineReader();
      socket.on('data', (chunk) => {
        for (const line of reader.push(chunk)) {
          if (line.trim().length > 0) {
            onLine(line, socket);
          }
        }
      });
    });
    server.once('error', reject);
    server.listen(sockPath, () => {
      openServers.push(server);
      resolve(server);
    });
  });
}

afterEach(async () => {
  while (openServers.length > 0) {
    const srv = openServers.pop();
    if (srv !== undefined) {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  }
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('@sheepdog/client Unix socket submission and fallback branches (Section 5)', () => {
  it('queues locally when socket does not exist or nobody is listening (ECONNREFUSED)', async () => {
    const dataDir = makeShortTempDir();
    let clockValue = 5000;
    const client = new SheepdogClient({
      dataDir,
      token: 'tok-alice',
      clock: () => {
        const val = clockValue;
        clockValue += 1;
        return val;
      },
    });

    // Case 2a: no socket file (ENOENT)
    const r1 = await client.submit({
      id: 'c-missing-sock',
      type: 'item.open',
      actor: 'alice',
      payload: { itemId: 'i1', title: 'first' },
    });
    expect(r1).toEqual({ queued: true, id: 'c-missing-sock' });

    // Case 2b: stale socket path where nobody is listening
    const staleServer = await listenMockUnixServer(join(dataDir, 'sock'), () => undefined);
    await new Promise<void>((resolve) => staleServer.close(() => resolve()));
    writeFileSync(join(dataDir, 'sock'), '', 'utf8');

    const r2 = await client.submit({
      id: 'c-stale-sock',
      type: 'item.open',
      actor: 'alice',
      payload: { itemId: 'i2', title: 'second' },
    });
    expect(r2).toEqual({ queued: true, id: 'c-stale-sock' });

    const files = readdirSync(join(dataDir, 'queue')).sort();
    expect(files.length).toBe(2);
    const parsed0 = QueueFileSchema.parse(
      JSON.parse(readFileSync(join(dataDir, 'queue', files[0] ?? ''), 'utf8')),
    );
    const parsed1 = QueueFileSchema.parse(
      JSON.parse(readFileSync(join(dataDir, 'queue', files[1] ?? ''), 'utf8')),
    );
    expect(parsed0.queuedAt).toBe(5000);
    expect(parsed1.queuedAt).toBe(5001);
    expect(JSON.parse(parsed0.command)).toMatchObject({ id: 'c-missing-sock' });
    expect(JSON.parse(parsed1.command)).toMatchObject({ id: 'c-stale-sock' });
  });

  it('queues locally when connection drops before hello completes', async () => {
    const dataDir = makeShortTempDir();
    await listenMockUnixServer(join(dataDir, 'sock'), (_line, socket) => {
      socket.destroy();
    });

    const client = new SheepdogClient({
      dataDir,
      token: 'tok-alice',
      clock: () => 7777,
    });

    const res = await client.submit({
      id: 'c-drop-hello',
      type: 'item.open',
      actor: 'alice',
      payload: { itemId: 'i1', title: 'drop before hello' },
    });

    expect(res).toEqual({ queued: true, id: 'c-drop-hello' });
    expect(readdirSync(join(dataDir, 'queue')).length).toBe(1);
  });

  it('returns { unknown: true, id } without queueing when connection drops after hello while waiting for submit reply', async () => {
    const dataDir = makeShortTempDir();
    await listenMockUnixServer(join(dataDir, 'sock'), (line, socket) => {
      const req = JSON.parse(line) as { id: string; method: string };
      if (req.method === 'hello') {
        socket.write(`${JSON.stringify({ id: req.id, ok: true, result: { principal: 'party:alice' } })}\n`);
      } else if (req.method === 'submit') {
        socket.destroy();
      }
    });

    const client = new SheepdogClient({
      dataDir,
      token: 'tok-alice',
      clock: () => 8888,
    });

    const res = await client.submit({
      id: 'c-drop-submit',
      type: 'item.open',
      actor: 'alice',
      payload: { itemId: 'i1', title: 'drop after submit' },
    });

    expect(res).toEqual({ unknown: true, id: 'c-drop-submit' });
    expect(() => readdirSync(join(dataDir, 'queue'))).toThrow();
  });

  it('returns live result on success and throws SheepdogRpcError without queueing on hello rejection', async () => {
    const dataDir = makeShortTempDir();
    await listenMockUnixServer(join(dataDir, 'sock'), (line, socket) => {
      const req = JSON.parse(line) as {
        id: string;
        method: string;
        params?: { token?: string };
      };
      if (req.method === 'hello') {
        if (req.params?.token === 'tok-alice') {
          socket.write(`${JSON.stringify({ id: req.id, ok: true, result: { principal: 'party:alice' } })}\n`);
        } else {
          socket.write(
            `${JSON.stringify({ id: req.id, ok: false, error: { code: 'unauthenticated', message: 'bad token' } })}\n`,
          );
        }
      } else if (req.method === 'submit') {
        socket.write(
          `${JSON.stringify({
            id: req.id,
            ok: true,
            result: {
              outcome: 'accepted',
              events: [
                {
                  type: 'item.opened',
                  v: 1,
                  at: 9000,
                  causedBy: 'c-ok',
                  actor: 'alice',
                  payload: { itemId: 'i1' },
                },
              ],
              firstSeq: 1,
              lastSeq: 1,
              at: 9000,
            },
          })}\n`,
        );
      }
    });

    const okClient = new SheepdogClient({ dataDir, token: 'tok-alice' });
    const okRes = await okClient.submit({
      id: 'c-ok',
      type: 'item.open',
      actor: 'alice',
      payload: { itemId: 'i1', title: 'ok' },
    });
    expect(okRes).toMatchObject({ outcome: 'accepted', firstSeq: 1, lastSeq: 1, at: 9000 });

    const badClient = new SheepdogClient({ dataDir, token: 'tok-invalid' });
    await expect(
      badClient.submit({
        id: 'c-bad-auth',
        type: 'item.open',
        actor: 'alice',
        payload: { itemId: 'i2', title: 'bad' },
      }),
    ).rejects.toBeInstanceOf(SheepdogRpcError);
  });

  it('queues locally when daemon replies shutting_down on hello or submit (§5.2)', async () => {
    const dataDir = makeShortTempDir();
    let mode: 'shutting_on_hello' | 'shutting_on_submit' = 'shutting_on_hello';
    await listenMockUnixServer(join(dataDir, 'sock'), (line, socket) => {
      const req = JSON.parse(line) as { id: string; method: string };
      if (req.method === 'hello') {
        if (mode === 'shutting_on_hello') {
          socket.write(
            `${JSON.stringify({ id: req.id, ok: false, error: { code: 'shutting_down', message: 'shutting down' } })}\n`,
          );
        } else {
          socket.write(
            `${JSON.stringify({ id: req.id, ok: true, result: { principal: 'party:alice' } })}\n`,
          );
        }
      } else if (req.method === 'submit') {
        socket.write(
          `${JSON.stringify({ id: req.id, ok: false, error: { code: 'shutting_down', message: 'shutting down' } })}\n`,
        );
      }
    });

    let ts = 6000;
    const client = new SheepdogClient({
      dataDir,
      token: 'tok-alice',
      clock: () => {
        ts += 1;
        return ts;
      },
    });

    const r1 = await client.submit({
      id: 'c-shut-hello',
      type: 'item.open',
      actor: 'alice',
      payload: { itemId: 'i-sh-1', title: 'Shutting during hello' },
    });
    expect(r1).toEqual({ queued: true, id: 'c-shut-hello' });

    mode = 'shutting_on_submit';
    const r2 = await client.submit({
      id: 'c-shut-submit',
      type: 'item.open',
      actor: 'alice',
      payload: { itemId: 'i-sh-2', title: 'Shutting during submit' },
    });
    expect(r2).toEqual({ queued: true, id: 'c-shut-submit' });

    const queueFiles = readdirSync(join(dataDir, 'queue')).sort();
    expect(queueFiles.length).toBe(2);
    const q0 = QueueFileSchema.parse(
      JSON.parse(readFileSync(join(dataDir, 'queue', queueFiles[0] ?? ''), 'utf8')),
    );
    const q1 = QueueFileSchema.parse(
      JSON.parse(readFileSync(join(dataDir, 'queue', queueFiles[1] ?? ''), 'utf8')),
    );
    expect(JSON.parse(q0.command)).toMatchObject({ id: 'c-shut-hello' });
    expect(JSON.parse(q1.command)).toMatchObject({ id: 'c-shut-submit' });
  });

  it('never enqueues signal.ingest to disk when daemon is unavailable or shutting_down, and blocks signal.record/revise on submit', async () => {
    const dataDir = makeShortTempDir();
    const client = new SheepdogClient({ dataDir, token: 'tok-sys' });

    await expect(
      client.submit({
        id: 'sig:s1:rec',
        type: 'signal.record',
        actor: 'system',
        payload: {},
      }),
    ).rejects.toThrow(/signalIngest/);

    await expect(
      client.submit({
        id: 'sig:s1:rev:abc',
        type: 'signal.revise',
        actor: 'system',
        payload: {},
      }),
    ).rejects.toThrow(/signalIngest/);

    // 1. Daemon missing (ENOENT) -> throws, ZERO queue files written
    await expect(
      client.signalIngest(
        {
          id: 'sig:s1:rec',
          type: 'signal.record',
          actor: 'system',
          payload: {},
        },
        'secret-body-must-not-queue',
      ),
    ).rejects.toThrow();
    expect(() => readdirSync(join(dataDir, 'queue'))).toThrow();

    // 2. Daemon replies shutting_down -> throws SheepdogRpcError, ZERO queue files written
    await listenMockUnixServer(join(dataDir, 'sock'), (line, socket) => {
      const req = JSON.parse(line) as { id: string; method: string };
      if (req.method === 'hello') {
        socket.write(`${JSON.stringify({ id: req.id, ok: true, result: { principal: 'system:intake' } })}\n`);
      } else if (req.method === 'signal.ingest') {
        socket.write(
          `${JSON.stringify({ id: req.id, ok: false, error: { code: 'shutting_down', message: 'shutting down' } })}\n`,
        );
      }
    });

    await expect(
      client.signalIngest(
        {
          id: 'sig:s2:rec',
          type: 'signal.record',
          actor: 'system',
          payload: {},
        },
        'secret-body-shutting-down',
      ),
    ).rejects.toMatchObject({ code: 'shutting_down' });
    expect(() => readdirSync(join(dataDir, 'queue'))).toThrow();
  });
});
