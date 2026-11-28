import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { compileStarterProfile } from '@sheepdog/profile';
import { MCP_PROTOCOL_VERSION, MCP_TOOLS, SheepdogMcpServer } from '../src/index.js';

describe('@sheepdog/mcp unit tests (protocol, tools, read-only unbound guard, precedents)', () => {
  it('handles MCP 2025-06-18 initialize, ping, tools/list, notifications, and unknown methods', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sd2-mcp-unit-'));
    try {
      const server = new SheepdogMcpServer({
        dataDir: dir,
        partyId: 'worker',
        token: 'party:worker:dummy',
        profile: compileStarterProfile(),
      });

      const init = await server.handleJsonRpcMessage({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: MCP_PROTOCOL_VERSION },
      });
      expect(init).toMatchObject({
        jsonrpc: '2.0',
        id: 1,
        result: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: 'sheepdog-mcp' },
        },
      });

      const ping = await server.handleJsonRpcMessage({
        jsonrpc: '2.0',
        id: 2,
        method: 'ping',
      });
      expect(ping).toEqual({ jsonrpc: '2.0', id: 2, result: {} });

      // Notification without id yields null (no response)
      const notif = await server.handleJsonRpcMessage({
        jsonrpc: '2.0',
        method: 'notifications/initialized',
      });
      expect(notif).toBeNull();

      const listed = await server.handleJsonRpcMessage({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/list',
      });
      const tools = (listed?.result as { tools?: readonly { name: string }[] } | undefined)?.tools;
      expect(tools?.map((t) => t.name)).toEqual([
        'sheepdog_context',
        'sheepdog_signal_get',
        'sheepdog_obligation_update',
        'sheepdog_receipt',
        'sheepdog_rules_read',
        'sheepdog_precedents',
        'sheepdog_say',
        'sheepdog_forward',
        'sheepdog_tell',
        'sheepdog_duty',
        'sheepdog_lamb',
        'sheepdog_loop_item',
      ]);
      expect(MCP_TOOLS).toHaveLength(12);

      const unknownMethod = await server.handleJsonRpcMessage({
        jsonrpc: '2.0',
        id: 4,
        method: 'resources/list',
      });
      expect(unknownMethod).toMatchObject({
        jsonrpc: '2.0',
        id: 4,
        error: { code: -32601 },
      });

      const unknownTool = await server.handleJsonRpcMessage({
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: 'nonexistent_tool', arguments: {} },
      });
      expect(unknownTool?.result).toMatchObject({ isError: true });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('enforces read-only mode when neither startup binding nor _meta is present (session_unbound)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sd2-mcp-unbound-'));
    try {
      const server = new SheepdogMcpServer({
        dataDir: dir,
        partyId: 'worker',
        token: 'party:worker:dummy',
        profile: compileStarterProfile(),
      });

      // Read-only sheepdog_precedents works without session binding
      const precRes = await server.handleJsonRpcMessage({
        jsonrpc: '2.0',
        id: 10,
        method: 'tools/call',
        params: {
          name: 'sheepdog_precedents',
          arguments: { tags: ['prod_write'] },
        },
      });
      const precStructured = (
        precRes?.result as { structuredContent?: { precedents: { id: string }[] } } | undefined
      )?.structuredContent;
      expect(precStructured?.precedents.map((p) => p.id)).toEqual(['prec-prod-verify']);

      // Every write tool MUST reject with session_unbound without touching the daemon
      for (const [id, name, args] of [
        [11, 'sheepdog_obligation_update', { obligationId: 'ob-1', action: 'acknowledge' }],
        [12, 'sheepdog_receipt', { outcome: 'done', note: 'finished' }],
        [13, 'sheepdog_rules_read', {}],
        [
          14,
          'sheepdog_say',
          { kind: 'reply', body: 'hi', channelKind: 'dm' },
        ],
        [
          15,
          'sheepdog_forward',
          { signalId: 'sig-1', targetPartyId: 'worker-b' },
        ],
        [
          16,
          'sheepdog_tell',
          { targetPartyId: 'worker-b', body: 'handoff note' },
        ],
        [
          17,
          'sheepdog_lamb',
          { action: 'prepare', lambId: 'lamb-1', taskMarkdown: '# Do work' },
        ],
        [
          18,
          'sheepdog_loop_item',
          { loopId: 'cost-loop', itemKey: 'k1', status: 'closed' },
        ],
      ] as const) {
        const res = await server.handleJsonRpcMessage({
          jsonrpc: '2.0',
          id,
          method: 'tools/call',
          params: { name, arguments: args },
        });
        const resultObj = res?.result as
          | { isError?: boolean; structuredContent?: Record<string, unknown> }
          | undefined;
        expect(resultObj?.isError, name).toBe(true);
        const sc = resultObj?.structuredContent ?? {};
        expect(sc.error ?? sc.reason, name).toBe('session_unbound');
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('handles NDJSON stdio framing and JSON parse errors cleanly', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sd2-mcp-stdio-'));
    try {
      const server = new SheepdogMcpServer({
        dataDir: dir,
        partyId: 'worker',
        token: 'party:worker:dummy',
      });
      const input = new PassThrough();
      const output = new PassThrough();
      const chunks: string[] = [];
      output.on('data', (c: Buffer) => chunks.push(c.toString('utf8')));

      const { done } = server.attachStdio(input, output);
      input.write('not-valid-json\n');
      input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'ping' })}\n`);
      input.end();
      await done;

      const lines = chunks
        .join('')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l) as Record<string, unknown>);
      expect(lines).toHaveLength(2);
      expect(lines[0]).toMatchObject({ jsonrpc: '2.0', id: null, error: { code: -32700 } });
      expect(lines[1]).toEqual({ jsonrpc: '2.0', id: 7, result: {} });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
