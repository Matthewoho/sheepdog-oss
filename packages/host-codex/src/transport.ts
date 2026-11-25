import type { ChildProcess } from 'node:child_process';
import { resolve } from 'node:path';
import { HostPluginError } from '@sheepdog/delivery';
import WebSocket, { type RawData } from 'ws';

export interface CodexTransport {
  send(message: Record<string, unknown>): void;
  onMessage(listener: (message: Record<string, unknown>) => void): void;
  onClose(listener: (err?: Error) => void): void;
  close(): Promise<void>;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/**
 * Line-delimited JSON transport over `codex app-server` stdio.
 * Per 2026-11-16 Codex live test §A, Codex `app-server` expects raw JSON frames without `jsonrpc`.
 */
export class StdioNdjsonTransport implements CodexTransport {
  private readonly child: ChildProcess;
  private readonly msgListeners = new Set<(message: Record<string, unknown>) => void>();
  private readonly closeListeners = new Set<(err?: Error) => void>();
  private closed = false;
  private buf = '';

  constructor(child: ChildProcess) {
    this.child = child;

    this.child.stdout?.on('data', (chunk: Buffer) => {
      this.buf += chunk.toString('utf8');
      while (true) {
        const nl = this.buf.indexOf('\n');
        if (nl < 0) break;
        const line = this.buf.slice(0, nl).trim();
        this.buf = this.buf.slice(nl + 1);
        if (line.length === 0) continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch {
          continue;
        }
        if (isRecord(parsed)) {
          for (const listener of this.msgListeners) {
            listener(parsed);
          }
        }
      }
    });

    this.child.once('error', (err) => {
      this.emitClose(err);
    });

    this.child.once('close', (code) => {
      this.emitClose(
        code === 0 || code === null
          ? undefined
          : new Error(`codex app-server stdio closed with exit code ${String(code)}`),
      );
    });
  }

  private emitClose(err?: Error): void {
    if (this.closed) return;
    this.closed = true;
    for (const listener of this.closeListeners) {
      listener(err);
    }
    this.msgListeners.clear();
    this.closeListeners.clear();
  }

  send(message: Record<string, unknown>): void {
    if (this.closed || this.child.stdin === null || this.child.stdin.destroyed) {
      throw new HostPluginError('protocol_error', 'codex app-server stdin is closed');
    }
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  onMessage(listener: (message: Record<string, unknown>) => void): void {
    this.msgListeners.add(listener);
  }

  onClose(listener: (err?: Error) => void): void {
    this.closeListeners.add(listener);
  }

  close(): Promise<void> {
    if (!this.closed) {
      try {
        this.child.stdin?.end();
      } catch {
        // ignore close error
      }
      this.emitClose();
    }
    return Promise.resolve();
  }
}

function rawDataToUtf8(data: RawData): string {
  if (typeof data === 'string') return data;
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  return Buffer.from(data).toString('utf8');
}

/**
 * WebSocket-over-Unix-domain-socket transport (`ws+unix://<sockPath>:/`) for Codex Desktop
 * `codex app-server proxy` / managed daemon control socket (2026-11-16 live test §E).
 */
export class UnixWebSocketTransport implements CodexTransport {
  private readonly ws: WebSocket;
  private readonly msgListeners = new Set<(message: Record<string, unknown>) => void>();
  private readonly closeListeners = new Set<(err?: Error) => void>();
  private closed = false;

  private constructor(ws: WebSocket) {
    this.ws = ws;

    this.ws.on('message', (data: RawData) => {
      const text = rawDataToUtf8(data).trim();
      if (text.length === 0) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        return;
      }
      if (isRecord(parsed)) {
        for (const listener of this.msgListeners) {
          listener(parsed);
        }
      }
    });

    // P2-4: Use `.on('error')` (not `.once`) so a second WebSocket error can never throw uncaught!
    this.ws.on('error', (err) => {
      this.emitClose(err);
    });

    this.ws.once('close', () => {
      this.emitClose();
    });
  }

  static connect(sockPath: string, timeoutMs = 5000): Promise<UnixWebSocketTransport> {
    const absSock = resolve(sockPath);
    const url = `ws+unix://${absSock}:/`;
    return new Promise((resolveConn, rejectConn) => {
      let settled = false;
      const ws = new WebSocket(url, { handshakeTimeout: Math.max(100, timeoutMs) });

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        ws.removeAllListeners();
        ws.on('error', () => undefined);
        ws.terminate();
        rejectConn(
          new HostPluginError(
            'unavailable',
            `Timed out connecting to Codex Unix WebSocket '${absSock}' after ${String(timeoutMs)}ms`,
          ),
        );
      }, Math.max(100, timeoutMs));

      ws.once('open', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolveConn(new UnixWebSocketTransport(ws));
      });

      ws.once('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        ws.removeAllListeners();
        ws.on('error', () => undefined);
        ws.terminate();
        rejectConn(
          new HostPluginError(
            'unavailable',
            `Failed to connect to Codex Unix WebSocket '${absSock}': ${err.message}`,
          ),
        );
      });
    });
  }

  private emitClose(err?: Error): void {
    if (this.closed) return;
    this.closed = true;
    for (const listener of this.closeListeners) {
      listener(err);
    }
    this.msgListeners.clear();
    this.closeListeners.clear();
  }

  send(message: Record<string, unknown>): void {
    if (this.closed || this.ws.readyState !== WebSocket.OPEN) {
      throw new HostPluginError('unavailable', 'Codex Unix WebSocket transport is not open');
    }
    this.ws.send(JSON.stringify(message));
  }

  onMessage(listener: (message: Record<string, unknown>) => void): void {
    this.msgListeners.add(listener);
  }

  onClose(listener: (err?: Error) => void): void {
    this.closeListeners.add(listener);
  }

  close(): Promise<void> {
    if (this.closed) {
      return Promise.resolve();
    }
    return new Promise((resolveClose) => {
      const done = (): void => {
        this.emitClose();
        resolveClose();
      };
      if (this.ws.readyState === WebSocket.CLOSED) {
        done();
        return;
      }
      const forceTimer = setTimeout(() => {
        this.ws.terminate();
        done();
      }, 300);
      this.ws.once('close', () => {
        clearTimeout(forceTimer);
        done();
      });
      try {
        this.ws.close();
      } catch {
        clearTimeout(forceTimer);
        this.ws.terminate();
        done();
      }
    });
  }
}
