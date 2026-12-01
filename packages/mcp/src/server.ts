import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { PlainObjectPayloadSchema, SheepdogClient, SheepdogRpcError } from '@sheepdog/client';
import {
  DeliverySchema,
  RiskTagSchema,
  type RiskTag,
} from '@sheepdog/kernel';
import { matchPrecedents, renderProfileRules } from '@sheepdog/policy';
import type { CompiledProfile } from '@sheepdog/profile';
import { loadProfileSnapshotByDigest } from '@sheepdog/profile/loader';
import { z } from 'zod';

export const MCP_PROTOCOL_VERSION = '2025-06-18';

export interface McpServerOptions {
  readonly dataDir: string;
  /** Optional in shared desktop host-adapter mode (e.g. Antigravity Desktop global mcp_config.json), where sd2d derives partyId from bound sessionId. */
  readonly partyId?: string;
  readonly token: string;
  readonly boundSessionId?: string;
  readonly boundDeliveryId?: string;
  readonly profile?: CompiledProfile;
  readonly rulesText?: string;
  readonly rulesPolicyVersion?: string;
  readonly compactRedlinesText?: string;
  readonly rpcTimeoutMs?: number;
  readonly sayRetryAttempts?: number;
  readonly clock?: () => number;
}

export interface McpToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
}

export const MCP_TOOLS: readonly McpToolDefinition[] = [
  {
    name: 'sheepdog_context',
    description: 'Read current Delivery, Item, open obligations, signal pointers, and rules ack status.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'sheepdog_signal_get',
    description: 'Read a signal body chunk scoped to the current Delivery/Item with UTF-8 pagination.',
    inputSchema: {
      type: 'object',
      properties: {
        signalId: { type: 'string' },
        deliveryId: { type: 'string' },
        rev: { type: 'integer', minimum: 1 },
        offset: { type: 'integer', minimum: 0 },
        maxBytes: { type: 'integer', minimum: 1, maximum: 32768 },
      },
      required: ['signalId'],
      additionalProperties: false,
    },
  },
  {
    name: 'sheepdog_obligation_update',
    description:
      'Update an obligation (acknowledge, claim, confirm, dispute, drop, delegate). Server manages expectedRev.',
    inputSchema: {
      type: 'object',
      properties: {
        obligationId: { type: 'string' },
        action: {
          type: 'string',
          enum: ['acknowledge', 'claim', 'confirm', 'dispute', 'settle', 'drop', 'delegate'],
        },
        note: { type: 'string' },
        reason: { type: 'string' },
        to: { type: 'string' },
        ackObligationId: { type: 'string' },
        evidenceKind: { type: 'string', enum: ['outbound_record', 'click', 'step_exit_zero'] },
        evidenceRef: { type: 'string' },
      },
      required: ['obligationId', 'action'],
      additionalProperties: false,
    },
  },
  {
    name: 'sheepdog_receipt',
    description: 'Submit the structured end-of-turn receipt for the current Delivery.',
    inputSchema: {
      type: 'object',
      properties: {
        outcome: { type: 'string', enum: ['done', 'blocked', 'nothing_to_do'] },
        obligationIds: { type: 'array', items: { type: 'string' } },
        signalIds: { type: 'array', items: { type: 'string' } },
        note: { type: 'string' },
        deliveryId: { type: 'string' },
      },
      required: ['outcome', 'note'],
      additionalProperties: false,
    },
  },
  {
    name: 'sheepdog_rules_read',
    description: 'Read current policy rules and record rules_read acknowledgement for this session.',
    inputSchema: {
      type: 'object',
      properties: {
        deliveryId: { type: 'string' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'sheepdog_precedents',
    description: 'Query profile precedents by risk tags, resources, or parties.',
    inputSchema: {
      type: 'object',
      properties: {
        tags: { type: 'array', items: { type: 'string' } },
        resources: { type: 'array', items: { type: 'string' } },
        parties: { type: 'array', items: { type: 'string' } },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'sheepdog_say',
    description: 'Submit an outbound reply, report, or ask card via daemon gates and outbox (never sends directly).',
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['ask', 'report', 'reply'] },
        summary: { type: 'string' },
        body: { type: 'string' },
        cardSpec: {
          type: 'object',
          description:
            'Optional json-render Chat SDK card specification (root + elements, max 1 Table and 2 Charts/Images, no interactive Buttons). Rendered natively via @json-render/chat toCard + @chat-adapter/slack cardToSlackBlocks.',
        },
        channelKind: { type: 'string', enum: ['dm', 'group', 'topic_group', 'internal', 'other'] },
        channelId: { type: 'string' },
        memberCount: { type: 'integer', minimum: 0 },
        hasExternalOrg: { type: 'boolean' },
        commitsForOwner: { type: 'boolean' },
        options: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              label: { type: 'string' },
              isRejectOnly: { type: 'boolean' },
            },
            required: ['id', 'label'],
          },
        },
        risk: { type: 'string' },
        rollback: { type: 'string' },
        floor: { type: 'string' },
        identity: { type: 'string', enum: ['auto', 'bot', 'user'] },
        startCard: { type: 'boolean' },
        threadKey: { type: 'string' },
        lastSeenSignalSeq: { type: 'integer', minimum: 0 },
        acknowledgeLatestSeq: { type: 'boolean' },
      },
      required: ['kind', 'body', 'channelKind'],
      additionalProperties: false,
    },
  },
  {
    name: 'sheepdog_forward',
    description:
      'Forward a signal from the triage bus to a specialist party. Daemon verifies ownerVerified authoritatively from ledger.',
    inputSchema: {
      type: 'object',
      properties: {
        signalId: { type: 'string' },
        targetParty: { type: 'string' },
        note: { type: 'string' },
      },
      required: ['signalId', 'targetParty'],
      additionalProperties: false,
    },
  },
  {
    name: 'sheepdog_tell',
    description: 'Send a rate-limited internal peer message to another registered party.',
    inputSchema: {
      type: 'object',
      properties: {
        targetParty: { type: 'string' },
        message: { type: 'string' },
      },
      required: ['targetParty', 'message'],
      additionalProperties: false,
    },
  },
  {
    name: 'sheepdog_duty',
    description: 'Read live flock duty summary (open sessions, active items, queued deliveries).',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'sheepdog_lamb',
    description:
      'Prepare, spawn, cancel, or report on a read-only lamb subagent. Lamb tokens are isolated and cannot call sheepdog_say.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['prepare', 'spawn', 'cancel', 'report'] },
        lambId: { type: 'string' },
        itemId: { type: 'string' },
        taskMarkdown: { type: 'string' },
        summary: { type: 'string' },
      },
      required: ['action'],
      additionalProperties: false,
    },
  },
  {
    name: 'sheepdog_loop_item',
    description: 'Update a declarative loop item lifecycle state (active, closed, exempted).',
    inputSchema: {
      type: 'object',
      properties: {
        loopId: { type: 'string' },
        itemKey: { type: 'string' },
        status: { type: 'string', enum: ['active', 'closed', 'exempted'] },
        stage: { type: 'string' },
        summary: { type: 'string' },
        nextCheckAt: { type: 'integer', minimum: 0 },
      },
      required: ['loopId', 'itemKey', 'status'],
      additionalProperties: false,
    },
  },
];

const SignalGetArgsSchema = z
  .object({
    signalId: z.string().min(1),
    deliveryId: z.string().min(1).optional(),
    rev: z.number().int().min(1).optional(),
    offset: z.number().int().min(0).optional(),
    maxBytes: z.number().int().min(1).max(32_768).optional(),
  })
  .strict();

const ObligationUpdateArgsSchema = z
  .object({
    obligationId: z.string().min(1),
    action: z.enum(['acknowledge', 'claim', 'confirm', 'dispute', 'settle', 'drop', 'delegate']),
    note: z.string().optional(),
    reason: z.string().min(1).optional(),
    to: z.string().min(1).optional(),
    ackObligationId: z.string().min(1).optional(),
    evidenceKind: z.enum(['outbound_record', 'click', 'step_exit_zero']).optional(),
    evidenceRef: z.string().min(1).optional(),
  })
  .strict();

const ReceiptArgsSchema = z
  .object({
    outcome: z.enum(['done', 'blocked', 'nothing_to_do']),
    obligationIds: z.array(z.string().min(1)).optional(),
    signalIds: z.array(z.string().min(1)).optional(),
    note: z.string(),
    deliveryId: z.string().min(1).optional(),
  })
  .strict();

const RulesReadArgsSchema = z
  .object({
    deliveryId: z.string().min(1).optional(),
  })
  .strict();

const PrecedentsArgsSchema = z
  .object({
    tags: z.array(RiskTagSchema).optional(),
    resources: z.array(z.string().min(1)).optional(),
    parties: z.array(z.string().min(1)).optional(),
  })
  .strict();

const SayArgsSchema = z
  .object({
    kind: z.enum(['ask', 'report', 'reply']),
    summary: z.string().optional(),
    body: z.string().min(1),
    cardSpec: PlainObjectPayloadSchema.optional(),
    channelKind: z.enum(['dm', 'group', 'topic_group', 'internal', 'other']),
    channelId: z.string().min(1).optional(),
    memberCount: z.number().int().min(0).optional(),
    hasExternalOrg: z.boolean().optional(),
    commitsForOwner: z.boolean().optional(),
    options: z
      .array(
        z
          .object({
            id: z.string().min(1),
            label: z.string().min(1),
            isRejectOnly: z.boolean().optional(),
          })
          .strict(),
      )
      .optional(),
    risk: z.string().optional(),
    rollback: z.string().optional(),
    floor: z.string().optional(),
    identity: z.enum(['auto', 'bot', 'user']).optional(),
    startCard: z.boolean().optional(),
    threadKey: z.string().min(1).optional(),
    lastSeenSignalSeq: z.number().int().min(0).optional(),
    acknowledgeLatestSeq: z.boolean().optional(),
  })
  .strict();

const ForwardArgsSchema = z
  .object({
    signalId: z.string().min(1),
    targetParty: z.string().min(1),
    note: z.string().max(2000).optional(),
  })
  .strict();

const TellArgsSchema = z
  .object({
    targetParty: z.string().min(1),
    message: z.string().min(1).max(4000),
  })
  .strict();

const LambArgsSchema = z
  .object({
    action: z.enum(['prepare', 'spawn', 'cancel', 'report']),
    lambId: z.string().min(1).optional(),
    itemId: z.string().min(1).optional(),
    taskMarkdown: z.string().max(32_000).optional(),
    summary: z.string().max(4000).optional(),
  })
  .strict();

const LoopItemArgsSchema = z
  .object({
    loopId: z.string().min(1),
    itemKey: z.string().min(1),
    status: z.enum(['active', 'closed', 'exempted']),
    stage: z.string().min(1).optional(),
    summary: z.string().max(4000).optional(),
    nextCheckAt: z.number().int().min(0).optional(),
  })
  .strict();

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function extractMetaSessionId(meta: unknown): string | undefined {
  if (!isRecord(meta)) return undefined;
  const agy = meta['antigravity.google/conversation_id'];
  if (typeof agy === 'string' && agy.trim().length > 0) {
    return agy.trim();
  }
  const generic = meta.sessionId;
  if (typeof generic === 'string' && generic.trim().length > 0) {
    return generic.trim();
  }
  return undefined;
}

function isVipContextFromQuery(
  profile: CompiledProfile,
  ctxRes: {
    readonly hasVipSignal?: boolean | undefined;
    readonly item?: unknown;
    readonly obligations: readonly unknown[];
  },
): boolean {
  if (ctxRes.hasVipSignal === true) {
    return true;
  }
  if (isRecord(ctxRes.item)) {
    const openedBy = ctxRes.item.openedBy;
    if (typeof openedBy === 'string' && profile.partyById.get(openedBy)?.vip !== undefined) {
      return true;
    }
  }
  for (const ob of ctxRes.obligations) {
    if (!isRecord(ob)) continue;
    const creditor = ob.creditor;
    if (typeof creditor === 'string' && profile.partyById.get(creditor)?.vip !== undefined) {
      return true;
    }
    const onBehalfOf = ob.onBehalfOf;
    if (typeof onBehalfOf === 'string' && profile.partyById.get(onBehalfOf)?.vip !== undefined) {
      return true;
    }
  }
  return false;
}

function makeToolResult(payload: unknown, isError = false): Record<string, unknown> {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload) }],
    structuredContent: payload,
    ...(isError ? { isError: true } : {}),
  };
}

export class SheepdogMcpServer {
  private readonly options: McpServerOptions;
  private readonly client: SheepdogClient;
  private readonly rpcTimeoutMs: number;
  private readonly sayRetryAttempts: number;
  private readonly ackedVersionsByDelivery = new Map<string, string>();
  private activeProfile: CompiledProfile | undefined;

  constructor(options: McpServerOptions) {
    this.options = options;
    this.activeProfile = options.profile;
    this.client = new SheepdogClient({
      dataDir: options.dataDir,
      token: options.token,
      ...(options.clock !== undefined ? { clock: options.clock } : {}),
    });
    this.rpcTimeoutMs = options.rpcTimeoutMs ?? 3000;
    this.sayRetryAttempts = options.sayRetryAttempts ?? 2;
  }

  private resolveSessionBinding(
    meta: unknown,
    explicitDeliveryId?: string,
  ): { readonly sessionId?: string; readonly deliveryId?: string; readonly isBound: boolean } {
    const sessionId = this.options.boundSessionId ?? extractMetaSessionId(meta);
    const deliveryId = this.options.boundDeliveryId ?? explicitDeliveryId;
    return {
      ...(sessionId !== undefined ? { sessionId } : {}),
      ...(deliveryId !== undefined ? { deliveryId } : {}),
      isBound: sessionId !== undefined || deliveryId !== undefined,
    };
  }

  async handleJsonRpcMessage(raw: unknown): Promise<Record<string, unknown> | null> {
    if (!isRecord(raw)) {
      return {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Invalid Request' },
      };
    }
    const id = Object.hasOwn(raw, 'id') ? raw.id : undefined;
    const method = typeof raw.method === 'string' ? raw.method : undefined;
    const params = isRecord(raw.params) ? raw.params : {};

    // Notifications (no id) require no response
    if (id === undefined) {
      return null;
    }

    if (method === undefined) {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32600, message: 'Missing method' },
      };
    }

    try {
      switch (method) {
        case 'initialize':
          return {
            jsonrpc: '2.0',
            id,
            result: {
              protocolVersion: MCP_PROTOCOL_VERSION,
              capabilities: { tools: {} },
              serverInfo: { name: 'sheepdog-mcp', version: '0.1.0' },
            },
          };

        case 'ping':
          return { jsonrpc: '2.0', id, result: {} };

        case 'tools/list':
          return {
            jsonrpc: '2.0',
            id,
            result: { tools: MCP_TOOLS },
          };

        case 'tools/call': {
          const toolName = typeof params.name === 'string' ? params.name : '';
          const args = isRecord(params.arguments) ? params.arguments : {};
          const meta = params._meta;
          const result = await this.dispatchToolCall(toolName, args, meta);
          return { jsonrpc: '2.0', id, result };
        }

        default:
          return {
            jsonrpc: '2.0',
            id,
            error: { code: -32601, message: `Method not found: ${method}` },
          };
      }
    } catch (err: unknown) {
      return {
        jsonrpc: '2.0',
        id,
        error: {
          code: -32603,
          message: err instanceof Error ? err.message : String(err),
        },
      };
    }
  }

  private async dispatchToolCall(
    toolName: string,
    rawArgs: Record<string, unknown>,
    meta: unknown,
  ): Promise<Record<string, unknown>> {
    switch (toolName) {
      case 'sheepdog_context': {
        const binding = this.resolveSessionBinding(meta);
        const res = await this.client.queryContext(
          {
            ...(binding.sessionId !== undefined ? { sessionId: binding.sessionId } : {}),
            ...(binding.deliveryId !== undefined ? { deliveryId: binding.deliveryId } : {}),
          },
          this.rpcTimeoutMs,
        );
        return makeToolResult(res);
      }

      case 'sheepdog_signal_get': {
        const parsed = SignalGetArgsSchema.safeParse(rawArgs);
        if (!parsed.success) {
          return makeToolResult(
            { ok: false, error: 'invalid_arguments', message: parsed.error.issues[0]?.message },
            true,
          );
        }
        // R3-P0-1: Never treat caller-supplied `arguments.deliveryId` as an authoritative session binding!
        const binding = this.resolveSessionBinding(meta);
        if (!binding.isBound) {
          return makeToolResult(
            {
              ok: false,
              error: 'session_unbound',
              message: 'No bound session or delivery available to scope signal access',
            },
            true,
          );
        }
        let deliveryId = binding.deliveryId ?? parsed.data.deliveryId;
        if (deliveryId === undefined && binding.sessionId !== undefined) {
          const ctxRes = await this.client.queryContext(
            { sessionId: binding.sessionId },
            this.rpcTimeoutMs,
          );
          const delParsed = DeliverySchema.safeParse(ctxRes.delivery);
          if (delParsed.success) {
            deliveryId = delParsed.data.id;
          }
        }
        if (deliveryId === undefined) {
          return makeToolResult(
            {
              ok: false,
              error: 'session_unbound',
              message: 'No bound delivery available to scope signal access',
            },
            true,
          );
        }
        const res = await this.client.querySignalBody(
          {
            deliveryId,
            ...(binding.sessionId !== undefined ? { sessionId: binding.sessionId } : {}),
            signalId: parsed.data.signalId,
            ...(parsed.data.rev !== undefined ? { rev: parsed.data.rev } : {}),
            ...(parsed.data.offset !== undefined ? { offset: parsed.data.offset } : {}),
            ...(parsed.data.maxBytes !== undefined ? { maxBytes: parsed.data.maxBytes } : {}),
          },
          this.rpcTimeoutMs,
        );
        return makeToolResult(res);
      }

      case 'sheepdog_obligation_update': {
        const binding = this.resolveSessionBinding(meta);
        if (!binding.isBound) {
          return makeToolResult(
            {
              ok: false,
              error: 'session_unbound',
              message: 'Session is unbound; write tools are disabled in read-only mode',
            },
            true,
          );
        }
        const parsed = ObligationUpdateArgsSchema.safeParse(rawArgs);
        if (!parsed.success) {
          return makeToolResult(
            { ok: false, error: 'invalid_arguments', message: parsed.error.issues[0]?.message },
            true,
          );
        }
        const ctxRes = await this.client.queryContext(
          {
            ...(binding.sessionId !== undefined ? { sessionId: binding.sessionId } : {}),
            ...(binding.deliveryId !== undefined ? { deliveryId: binding.deliveryId } : {}),
          },
          this.rpcTimeoutMs,
        );
        if (ctxRes.stopped) {
          return makeToolResult(
            {
              ok: false,
              error: 'item_stopped',
              message: 'Item is stopped or delivery is cancelled; obligation update denied',
            },
            true,
          );
        }
        if (ctxRes.sessionRole !== 'main') {
          return makeToolResult(
            {
              ok: false,
              error: ctxRes.sessionRole === 'lamb' ? 'lamb_forbidden' : 'session_unbound',
              message: 'Only bound primary sessions may update obligations',
            },
            true,
          );
        }
        const p = parsed.data;
        if (p.action === 'settle') {
          return makeToolResult(
            {
              ok: false,
              error: 'forbidden_self_settle',
              message:
                "Only 'system' may settle obligations with verified evidence; use action='claim' (debtor) or action='confirm' (creditor).",
            },
            true,
          );
        }
        if (p.action === 'dispute' && p.reason === undefined) {
          return makeToolResult(
            { ok: false, error: 'invalid_arguments', message: 'dispute requires reason' },
            true,
          );
        }
        if (p.action === 'drop' && p.reason === undefined) {
          return makeToolResult(
            { ok: false, error: 'invalid_arguments', message: 'drop requires reason' },
            true,
          );
        }
        if (p.action === 'delegate' && (p.to === undefined || p.ackObligationId === undefined)) {
          return makeToolResult(
            { ok: false, error: 'invalid_arguments', message: 'delegate requires to and ackObligationId' },
            true,
          );
        }
        // Route through session-verified `gate.obligationUpdate` so both party:* AND shared desktop host
        // adapters (which are forbidden from direct kernel `submit`) work securely with zero privilege escalation!
        const gateObRes = await this.client.gateObligationUpdate(
          {
            obligationId: p.obligationId,
            ...(binding.sessionId !== undefined ? { sessionId: binding.sessionId } : {}),
            action: p.action,
            ...(p.note !== undefined ? { note: p.note } : {}),
            ...(p.reason !== undefined ? { reason: p.reason } : {}),
            ...(p.to !== undefined ? { to: p.to } : {}),
            ...(p.ackObligationId !== undefined ? { ackObligationId: p.ackObligationId } : {}),
          },
          this.rpcTimeoutMs,
        );
        return makeToolResult(gateObRes, !gateObRes.ok);
      }

      case 'sheepdog_receipt': {
        const binding = this.resolveSessionBinding(meta);
        if (!binding.isBound) {
          return makeToolResult(
            {
              ok: false,
              error: 'session_unbound',
              message: 'Session is unbound; receipt submission disabled in read-only mode',
            },
            true,
          );
        }
        const parsed = ReceiptArgsSchema.safeParse(rawArgs);
        if (!parsed.success) {
          return makeToolResult(
            { ok: false, error: 'invalid_arguments', message: parsed.error.issues[0]?.message },
            true,
          );
        }
        const receiptDeliveryId = binding.deliveryId ?? parsed.data.deliveryId;
        const ctxRes = await this.client.queryContext(
          {
            ...(binding.sessionId !== undefined ? { sessionId: binding.sessionId } : {}),
            ...(receiptDeliveryId !== undefined ? { deliveryId: receiptDeliveryId } : {}),
          },
          this.rpcTimeoutMs,
        );
        if (ctxRes.stopped) {
          return makeToolResult(
            { ok: false, error: 'item_stopped', message: 'Item is stopped; receipt denied' },
            true,
          );
        }
        if (ctxRes.sessionRole !== 'main') {
          return makeToolResult(
            {
              ok: false,
              error: ctxRes.sessionRole === 'lamb' ? 'lamb_forbidden' : 'session_unbound',
              message: 'Only bound primary sessions may submit receipts',
            },
            true,
          );
        }
        const delParsed = DeliverySchema.safeParse(ctxRes.delivery);
        const deliveryId = delParsed.success ? delParsed.data.id : binding.deliveryId;
        if (deliveryId === undefined) {
          return makeToolResult({ ok: false, error: 'session_unbound' }, true);
        }
        const res = await this.client.gateReceipt(
          {
            deliveryId,
            ...(binding.sessionId !== undefined ? { sessionId: binding.sessionId } : {}),
            outcome: parsed.data.outcome,
            ...(parsed.data.obligationIds !== undefined
              ? { obligationIds: parsed.data.obligationIds }
              : {}),
            ...(parsed.data.signalIds !== undefined ? { signalIds: parsed.data.signalIds } : {}),
            note: parsed.data.note,
          },
          this.rpcTimeoutMs,
        );
        return makeToolResult(res);
      }

      case 'sheepdog_rules_read': {
        const binding = this.resolveSessionBinding(meta);
        if (!binding.isBound) {
          return makeToolResult(
            {
              ok: false,
              error: 'session_unbound',
              message: 'Session is unbound; rules acknowledgement requires a bound session',
            },
            true,
          );
        }
        const parsed = RulesReadArgsSchema.safeParse(rawArgs);
        if (!parsed.success) {
          return makeToolResult(
            { ok: false, error: 'invalid_arguments', message: parsed.error.issues[0]?.message },
            true,
          );
        }
        const receiptDeliveryId = binding.deliveryId ?? parsed.data.deliveryId;
        const ctxRes = await this.client.queryContext(
          {
            ...(binding.sessionId !== undefined ? { sessionId: binding.sessionId } : {}),
            ...(receiptDeliveryId !== undefined ? { deliveryId: receiptDeliveryId } : {}),
          },
          this.rpcTimeoutMs,
        );
        if (ctxRes.stopped) {
          return makeToolResult(
            { ok: false, error: 'item_stopped', message: 'Item is stopped; rules_read denied' },
            true,
          );
        }
        if (ctxRes.sessionRole !== 'main') {
          return makeToolResult(
            {
              ok: false,
              error: ctxRes.sessionRole === 'lamb' ? 'lamb_forbidden' : 'session_unbound',
              message: 'Only bound primary sessions may acknowledge rules',
            },
            true,
          );
        }
        const delParsed = DeliverySchema.safeParse(ctxRes.delivery);
        if (!delParsed.success) {
          return makeToolResult(
            { ok: false, error: 'session_unbound', message: 'No active delivery to acknowledge rules' },
            true,
          );
        }
        const del = delParsed.data;
        const policyVersion = ctxRes.policyVersion;
        if (
          policyVersion === undefined ||
          policyVersion === null ||
          policyVersion.trim().length === 0
        ) {
          return makeToolResult(
            {
              ok: false,
              error: 'rules_unavailable',
              message: 'Cannot acknowledge rules: active policy version is not set in kernel',
            },
            true,
          );
        }

        // P1-9: Verify rendered rules match the CURRENT kernel `policyVersion`!
        // If our cached profile is stale after `policy.applied`, reload from `<dataDir>/profiles/<digest>.json`;
        // if still missing or mismatched, refuse with `rules_unavailable` and NEVER write `delivery.ackRules`!
        const matchesPolicyVersion = (prof: CompiledProfile, targetVer: string): boolean => {
          if (/^[0-9a-f]{64}$/i.test(targetVer)) {
            return prof.digest.toLowerCase() === targetVer.toLowerCase();
          }
          return prof.version === targetVer || prof.digest === targetVer;
        };

        let fullRules: string | undefined;
        let compactRules: string | undefined;

        if (this.options.rulesText !== undefined) {
          if (
            this.options.rulesPolicyVersion !== undefined &&
            this.options.rulesPolicyVersion !== policyVersion
          ) {
            return makeToolResult(
              {
                ok: false,
                error: 'rules_unavailable',
                message: `Configured rulesText version '${this.options.rulesPolicyVersion}' does not match active policy version '${policyVersion}'`,
              },
              true,
            );
          }
          fullRules = this.options.rulesText;
          compactRules = (
            this.options.compactRedlinesText ?? this.options.rulesText.slice(0, 1000)
          ).slice(0, 1000);
        } else {
          let matchedProfile: CompiledProfile | null =
            this.activeProfile !== undefined && matchesPolicyVersion(this.activeProfile, policyVersion)
              ? this.activeProfile
              : null;

          if (matchedProfile === null) {
            if (/^[0-9a-f]{64}$/i.test(policyVersion)) {
              const reloaded = loadProfileSnapshotByDigest(this.options.dataDir, policyVersion);
              if (reloaded !== null && matchesPolicyVersion(reloaded, policyVersion)) {
                this.activeProfile = reloaded;
                matchedProfile = reloaded;
              }
            } else {
              // Check latest policy-snapshot.json to discover updated profileDigest matching `policyVersion`
              const snapPath = join(resolve(this.options.dataDir), 'policy-snapshot.json');
              if (existsSync(snapPath)) {
                try {
                  const snapRaw: unknown = JSON.parse(readFileSync(snapPath, 'utf8'));
                  if (snapRaw !== null && typeof snapRaw === 'object') {
                    const snapDigest: unknown = Reflect.get(snapRaw, 'profileDigest');
                    if (typeof snapDigest === 'string' && /^[0-9a-f]{64}$/i.test(snapDigest)) {
                      const reloaded = loadProfileSnapshotByDigest(this.options.dataDir, snapDigest);
                      if (reloaded !== null && matchesPolicyVersion(reloaded, policyVersion)) {
                        this.activeProfile = reloaded;
                        matchedProfile = reloaded;
                      }
                    }
                  }
                } catch {
                  // ignore snapshot read error
                }
              }
            }
          }

          if (matchedProfile === null) {
            return makeToolResult(
              {
                ok: false,
                error: 'rules_unavailable',
                message: `Cannot acknowledge rules: profile for active policy version '${policyVersion}' is unavailable`,
              },
              true,
            );
          }

          const effectivePartyId =
            ctxRes.partyId !== 'unbound'
              ? ctxRes.partyId
              : del.targetParty || this.options.partyId;
          const includeVip = isVipContextFromQuery(matchedProfile, ctxRes);
          const renderedProfile = renderProfileRules(matchedProfile, {
            ...(effectivePartyId !== undefined ? { partyId: effectivePartyId } : {}),
            includeVip,
          });
          fullRules = renderedProfile.fullRules;
          compactRules = (
            this.options.compactRedlinesText ?? renderedProfile.compactRedlines
          ).slice(0, 1000);
        }

        if (fullRules.trim().length === 0) {
          return makeToolResult(
            {
              ok: false,
              error: 'rules_unavailable',
              message: 'Cannot acknowledge rules: compiled profile rendered empty rules',
            },
            true,
          );
        }

        const alreadyAckedSameVersion =
          ctxRes.rulesAcked || this.ackedVersionsByDelivery.get(del.id) === policyVersion;

        if (!ctxRes.rulesAcked) {
          await this.client.gateAckRules(
            {
              deliveryId: del.id,
              ...(binding.sessionId !== undefined ? { sessionId: binding.sessionId } : {}),
              policyVersion,
            },
            this.rpcTimeoutMs,
          );
        }
        this.ackedVersionsByDelivery.set(del.id, policyVersion);
        const rules = alreadyAckedSameVersion ? (compactRules ?? fullRules.slice(0, 1000)) : fullRules;

        return makeToolResult({
          ok: true,
          deliveryId: del.id,
          policyVersion,
          compact: alreadyAckedSameVersion,
          rules,
        });
      }

      case 'sheepdog_precedents': {
        const parsed = PrecedentsArgsSchema.safeParse(rawArgs);
        if (!parsed.success) {
          return makeToolResult(
            { ok: false, error: 'invalid_arguments', message: parsed.error.issues[0]?.message },
            true,
          );
        }
        if (this.activeProfile === undefined) {
          return makeToolResult({ precedents: [] });
        }
        const tags: readonly RiskTag[] | undefined = parsed.data.tags;
        const hits = matchPrecedents(
          {
            ...(tags !== undefined ? { tags } : {}),
            ...(parsed.data.resources !== undefined ? { resources: parsed.data.resources } : {}),
            ...(parsed.data.parties !== undefined ? { parties: parsed.data.parties } : {}),
          },
          this.activeProfile,
        );
        return makeToolResult({ precedents: hits });
      }

      case 'sheepdog_say': {
        const binding = this.resolveSessionBinding(meta);
        if (!binding.isBound) {
          return makeToolResult(
            {
              status: 'denied',
              accepted: false,
              reason: 'session_unbound',
              guidance: 'Session is unbound; outbound messages are disabled in read-only mode.',
            },
            true,
          );
        }
        const parsed = SayArgsSchema.safeParse(rawArgs);
        if (!parsed.success) {
          return makeToolResult(
            {
              status: 'rejected',
              accepted: false,
              reason: parsed.error.issues[0]?.message ?? 'Invalid arguments',
              guidance: 'Fix arguments and retry.',
            },
            true,
          );
        }
        const p = parsed.data;
        // Stable requestId reused across internal retries so daemon idempotency prevents duplicate sends (Fable R2 §3)
        const requestId = randomUUID();
        let lastErr: unknown;
        const sayRpcTimeoutMs = this.options.rpcTimeoutMs ?? 6_000;
        for (let attempt = 0; attempt <= this.sayRetryAttempts; attempt += 1) {
          try {
            const res = await this.client.saySubmit(
              {
                requestId,
                ...(binding.sessionId !== undefined ? { sessionId: binding.sessionId } : {}),
                ...(binding.deliveryId !== undefined ? { deliveryId: binding.deliveryId } : {}),
                kind: p.kind,
                ...(p.summary !== undefined ? { summary: p.summary } : {}),
                body: p.body,
                ...(p.cardSpec !== undefined ? { cardSpec: p.cardSpec } : {}),
                audience: {
                  channelKind: p.channelKind,
                  ...(p.channelId !== undefined ? { channelId: p.channelId } : {}),
                  ...(p.memberCount !== undefined ? { memberCount: p.memberCount } : {}),
                  ...(p.hasExternalOrg !== undefined ? { hasExternalOrg: p.hasExternalOrg } : {}),
                },
                ...(p.commitsForOwner !== undefined ? { commitsForOwner: p.commitsForOwner } : {}),
                ...(p.options !== undefined ? { options: p.options } : {}),
                ...(p.risk !== undefined ? { risk: p.risk } : {}),
                ...(p.rollback !== undefined ? { rollback: p.rollback } : {}),
                ...(p.floor !== undefined ? { floor: p.floor } : {}),
                ...(p.identity !== undefined ? { identity: p.identity } : {}),
                ...(p.startCard !== undefined ? { startCard: p.startCard } : {}),
                ...(p.threadKey !== undefined ? { threadKey: p.threadKey } : {}),
                ...(p.lastSeenSignalSeq !== undefined
                  ? { lastSeenSignalSeq: p.lastSeenSignalSeq }
                  : {}),
                ...(p.acknowledgeLatestSeq !== undefined
                  ? { acknowledgeLatestSeq: p.acknowledgeLatestSeq }
                  : {}),
              },
              sayRpcTimeoutMs,
            );
            return makeToolResult(res, !res.accepted);
          } catch (err: unknown) {
            if (err instanceof SheepdogRpcError) {
              throw err;
            }
            lastErr = err;
          }
        }
        return makeToolResult(
          {
            status: 'denied',
            accepted: false,
            reason: `Daemon unavailable after retries: ${lastErr instanceof Error ? lastErr.message : String(lastErr)}`,
            guidance: 'Daemon was unreachable; verify status before retrying.',
          },
          true,
        );
      }

      case 'sheepdog_duty': {
        const res = await this.client.queryDuty(this.rpcTimeoutMs);
        return makeToolResult(res);
      }

      case 'sheepdog_forward': {
        const binding = this.resolveSessionBinding(meta);
        if (!binding.isBound) {
          return makeToolResult(
            { ok: false, error: 'session_unbound', message: 'Forward requires a bound session' },
            true,
          );
        }
        const parsed = ForwardArgsSchema.safeParse(rawArgs);
        if (!parsed.success) {
          return makeToolResult(
            { ok: false, error: 'invalid_arguments', message: parsed.error.issues[0]?.message },
            true,
          );
        }
        const res = await this.client.controlSubmit(
          {
            requestId: `mcp-fwd:${randomUUID()}`,
            kind: 'forward',
            ...(binding.sessionId !== undefined ? { sessionId: binding.sessionId } : {}),
            payload: {
              signalId: parsed.data.signalId,
              targetParty: parsed.data.targetParty,
              ...(parsed.data.note !== undefined ? { note: parsed.data.note } : {}),
            },
          },
          this.rpcTimeoutMs,
        );
        return makeToolResult(res);
      }

      case 'sheepdog_tell': {
        const binding = this.resolveSessionBinding(meta);
        if (!binding.isBound) {
          return makeToolResult(
            { ok: false, error: 'session_unbound', message: 'Tell requires a bound session' },
            true,
          );
        }
        const parsed = TellArgsSchema.safeParse(rawArgs);
        if (!parsed.success) {
          return makeToolResult(
            { ok: false, error: 'invalid_arguments', message: parsed.error.issues[0]?.message },
            true,
          );
        }
        const res = await this.client.controlSubmit(
          {
            requestId: `mcp-tell:${randomUUID()}`,
            kind: 'tell',
            ...(binding.sessionId !== undefined ? { sessionId: binding.sessionId } : {}),
            payload: {
              targetParty: parsed.data.targetParty,
              message: parsed.data.message,
            },
          },
          this.rpcTimeoutMs,
        );
        return makeToolResult(res);
      }

      case 'sheepdog_lamb': {
        const binding = this.resolveSessionBinding(meta);
        const parsed = LambArgsSchema.safeParse(rawArgs);
        if (!parsed.success) {
          return makeToolResult(
            { ok: false, error: 'invalid_arguments', message: parsed.error.issues[0]?.message },
            true,
          );
        }
        if (parsed.data.action !== 'report' && !binding.isBound) {
          return makeToolResult(
            { ok: false, error: 'session_unbound', message: 'Lamb management requires a bound session' },
            true,
          );
        }
        const kindMap = {
          prepare: 'lamb_prepare',
          spawn: 'lamb_spawn',
          cancel: 'lamb_cancel',
          report: 'lamb_report',
        } as const;
        const res = await this.client.controlSubmit(
          {
            requestId: `mcp-lamb:${randomUUID()}`,
            kind: kindMap[parsed.data.action],
            ...(binding.sessionId !== undefined ? { sessionId: binding.sessionId } : {}),
            payload: {
              ...(parsed.data.lambId !== undefined ? { lambId: parsed.data.lambId } : {}),
              ...(parsed.data.itemId !== undefined ? { itemId: parsed.data.itemId } : {}),
              ...(parsed.data.taskMarkdown !== undefined
                ? { taskMarkdown: parsed.data.taskMarkdown }
                : {}),
              ...(parsed.data.summary !== undefined ? { summary: parsed.data.summary } : {}),
            },
          },
          this.rpcTimeoutMs,
        );
        return makeToolResult(res);
      }

      case 'sheepdog_loop_item': {
        const binding = this.resolveSessionBinding(meta);
        if (!binding.isBound) {
          return makeToolResult(
            { ok: false, error: 'session_unbound', message: 'Loop item update requires a bound session' },
            true,
          );
        }
        const parsed = LoopItemArgsSchema.safeParse(rawArgs);
        if (!parsed.success) {
          return makeToolResult(
            { ok: false, error: 'invalid_arguments', message: parsed.error.issues[0]?.message },
            true,
          );
        }
        const res = await this.client.controlSubmit(
          {
            requestId: `mcp-loop-item:${randomUUID()}`,
            kind: 'loop_item',
            ...(binding.sessionId !== undefined ? { sessionId: binding.sessionId } : {}),
            payload: {
              loopId: parsed.data.loopId,
              itemKey: parsed.data.itemKey,
              status: parsed.data.status,
              ...(parsed.data.stage !== undefined ? { stage: parsed.data.stage } : {}),
              ...(parsed.data.summary !== undefined ? { summary: parsed.data.summary } : {}),
              ...(parsed.data.nextCheckAt !== undefined
                ? { nextCheckAt: parsed.data.nextCheckAt }
                : {}),
            },
          },
          this.rpcTimeoutMs,
        );
        return makeToolResult(res);
      }

      default:
        return makeToolResult({ ok: false, error: `Unknown tool '${toolName}'` }, true);
    }
  }

  /**
   * Attaches newline-delimited JSON-RPC 2.0 stdio transport (MCP 2025-06-18).
   */
  attachStdio(input: Readable, output: Writable): { readonly done: Promise<void> } {
    let buffer = '';
    let chain: Promise<void> = Promise.resolve();

    const done = new Promise<void>((resolveDone) => {
      input.on('data', (chunk: Buffer | string) => {
        buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
        while (true) {
          const nl = buffer.indexOf('\n');
          if (nl < 0) break;
          const line = buffer.slice(0, nl).trim();
          buffer = buffer.slice(nl + 1);
          if (line.length === 0) continue;
          chain = chain.then(async () => {
            let parsed: unknown;
            try {
              parsed = JSON.parse(line);
            } catch {
              output.write(
                `${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })}\n`,
              );
              return;
            }
            const resp = await this.handleJsonRpcMessage(parsed);
            if (resp !== null) {
              output.write(`${JSON.stringify(resp)}\n`);
            }
          });
        }
      });

      input.once('end', () => {
        void chain.finally(() => resolveDone());
      });
      input.once('error', () => {
        void chain.finally(() => resolveDone());
      });
    });

    return { done };
  }
}
