import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';

export const NonEmptyStringSchema = z
  .string()
  .min(1, 'Must be non-empty')
  .refine((s) => s.trim().length > 0, 'Must not be blank');

export const NonNegIntSchema = z
  .number()
  .int()
  .min(0)
  .refine((n) => Number.isSafeInteger(n) && !Object.is(n, -0), 'Must be a non-negative safe integer');

export const PosIntSchema = z
  .number()
  .int()
  .min(1)
  .refine((n) => Number.isSafeInteger(n), 'Must be a positive safe integer');

export const PrincipalSchema = NonEmptyStringSchema.refine((value) => {
  if (value.startsWith('party:')) {
    const partyId = value.slice('party:'.length);
    return partyId.length > 0 && partyId.trim().length > 0 && partyId !== 'system';
  }
  if (value.startsWith('system:')) {
    const systemName = value.slice('system:'.length);
    return systemName.length > 0 && systemName.trim().length > 0;
  }
  return false;
}, "Principal must be 'party:<PartyId>' (not system) or 'system:<Name>'");

export type Principal = z.infer<typeof PrincipalSchema>;

export type ParsedPrincipal =
  | { readonly kind: 'party'; readonly partyId: string }
  | { readonly kind: 'system'; readonly name: string };

/** Splits a validated principal into `{ kind: 'party', partyId }` or `{ kind: 'system', name }`. */
export function parsePrincipal(principal: string): ParsedPrincipal {
  const checked = PrincipalSchema.parse(principal);
  if (checked.startsWith('party:')) {
    return { kind: 'party', partyId: checked.slice('party:'.length) };
  }
  return { kind: 'system', name: checked.slice('system:'.length) };
}

export const TokenEntrySchema = z
  .object({
    token: NonEmptyStringSchema,
    principal: PrincipalSchema,
    capabilities: z.array(NonEmptyStringSchema).optional(),
  })
  .strict();

export type TokenEntry = z.infer<typeof TokenEntrySchema>;

export const TokensFileSchema = z.array(TokenEntrySchema);

export type TokensFile = z.infer<typeof TokensFileSchema>;

/** Compares two credentials in constant time without leaking token length or prefix matches. */
export function constantTimeTokenEquals(candidate: string, expected: string): boolean {
  const candidateBuf = Buffer.from(candidate, 'utf8');
  const expectedBuf = Buffer.from(expected, 'utf8');
  const candidateDigest = createHash('sha256').update(candidateBuf).digest();
  const expectedDigest = createHash('sha256').update(expectedBuf).digest();
  const digestsEqual = timingSafeEqual(candidateDigest, expectedDigest);
  const lengthsEqual = candidateBuf.byteLength === expectedBuf.byteLength;
  return digestsEqual && lengthsEqual;
}

/** Looks up the full token entry for a bearer token across all entries without short-circuiting. */
export function findTokenEntryForToken(
  tokens: readonly TokenEntry[],
  candidateToken: string,
): TokenEntry | null {
  let matched: TokenEntry | null = null;
  for (const entry of tokens) {
    if (constantTimeTokenEquals(candidateToken, entry.token) && matched === null) {
      matched = entry;
    }
  }
  return matched;
}

/** Looks up the principal for a bearer token across all entries without short-circuiting. */
export function findPrincipalForToken(
  tokens: readonly TokenEntry[],
  candidateToken: string,
): string | null {
  return findTokenEntryForToken(tokens, candidateToken)?.principal ?? null;
}

export const IpcErrorCodeSchema = z.enum([
  'bad_request',
  'unauthenticated',
  'forbidden_actor',
  'forbidden_method',
  'duplicate_id_mismatch',
  'not_found',
  'internal',
  'shutting_down',
]);

export type IpcErrorCode = z.infer<typeof IpcErrorCodeSchema>;

export const IpcErrorSchema = z
  .object({
    code: IpcErrorCodeSchema,
    message: z.string(),
  })
  .strict();

export type IpcError = z.infer<typeof IpcErrorSchema>;

export const MAX_IPC_REQUEST_BYTES = 2 * 1024 * 1024;

export const IpcMethodSchema = z.enum([
  'hello',
  'health',
  'submit',
  'command.result',
  'events.read',
  'query.item',
  'query.obligation',
  'query.state',
  'signal.ingest',
  'signal.get',
  'signal.body',
]);

export type IpcMethod = z.infer<typeof IpcMethodSchema>;

/** Command shape accepted at IPC/queue boundary: kernel `Command` without `at`. */
export const SubmittedCommandEnvelopeSchema = z
  .object({
    id: NonEmptyStringSchema,
    type: NonEmptyStringSchema,
    actor: NonEmptyStringSchema,
    expectedRev: z.unknown().optional(),
    payload: z.unknown(),
  })
  .strict()
  .refine((val) => Object.hasOwn(val, 'payload'), 'Command payload is required');

export type SubmittedCommandEnvelope = z.infer<typeof SubmittedCommandEnvelopeSchema>;

export const ProtocolEventSchema = z
  .object({
    type: NonEmptyStringSchema,
    v: z.literal(1),
    at: NonNegIntSchema,
    causedBy: NonEmptyStringSchema,
    actor: NonEmptyStringSchema,
    payload: z.unknown(),
  })
  .strict()
  .refine((val) => Object.hasOwn(val, 'payload'), 'Event payload is required');

export type ProtocolEvent = z.infer<typeof ProtocolEventSchema>;

export const ProtocolRejectionSchema = z
  .object({
    code: NonEmptyStringSchema,
    message: z.string(),
    details: z.unknown().optional(),
  })
  .strict();

export type ProtocolRejection = z.infer<typeof ProtocolRejectionSchema>;

export const HelloParamsSchema = z.object({ token: NonEmptyStringSchema }).strict();
export const HealthParamsSchema = z.object({}).strict();
export const SubmitParamsSchema = z.object({ command: SubmittedCommandEnvelopeSchema }).strict();
export const CommandResultParamsSchema = z.object({ id: NonEmptyStringSchema }).strict();
export const EventsReadParamsSchema = z
  .object({
    afterSeq: NonNegIntSchema,
    limit: PosIntSchema,
    waitMs: NonNegIntSchema.optional(),
  })
  .strict();
export const QueryItemParamsSchema = z.object({ id: NonEmptyStringSchema }).strict();
export const QueryObligationParamsSchema = z.object({ id: NonEmptyStringSchema }).strict();
export const QueryStateParamsSchema = z.object({}).strict();
export const SignalIngestParamsSchema = z
  .object({
    command: SubmittedCommandEnvelopeSchema,
    body: z.string().optional(),
  })
  .strict();
export const SignalGetParamsSchema = z.object({ signalId: NonEmptyStringSchema }).strict();
export const SignalBodyParamsSchema = z
  .object({
    signalId: NonEmptyStringSchema,
    rev: PosIntSchema.optional(),
  })
  .strict();

export type SignalIngestParams = z.infer<typeof SignalIngestParamsSchema>;
export type SignalGetParams = z.infer<typeof SignalGetParamsSchema>;
export type SignalBodyParams = z.infer<typeof SignalBodyParamsSchema>;

export const IpcRequestSchema = z.discriminatedUnion('method', [
  z.object({ id: NonEmptyStringSchema, method: z.literal('hello'), params: HelloParamsSchema }).strict(),
  z.object({ id: NonEmptyStringSchema, method: z.literal('health'), params: HealthParamsSchema }).strict(),
  z.object({ id: NonEmptyStringSchema, method: z.literal('submit'), params: SubmitParamsSchema }).strict(),
  z
    .object({
      id: NonEmptyStringSchema,
      method: z.literal('command.result'),
      params: CommandResultParamsSchema,
    })
    .strict(),
  z
    .object({
      id: NonEmptyStringSchema,
      method: z.literal('events.read'),
      params: EventsReadParamsSchema,
    })
    .strict(),
  z
    .object({
      id: NonEmptyStringSchema,
      method: z.literal('query.item'),
      params: QueryItemParamsSchema,
    })
    .strict(),
  z
    .object({
      id: NonEmptyStringSchema,
      method: z.literal('query.obligation'),
      params: QueryObligationParamsSchema,
    })
    .strict(),
  z
    .object({
      id: NonEmptyStringSchema,
      method: z.literal('query.state'),
      params: QueryStateParamsSchema,
    })
    .strict(),
  z
    .object({
      id: NonEmptyStringSchema,
      method: z.literal('signal.ingest'),
      params: SignalIngestParamsSchema,
    })
    .strict(),
  z
    .object({
      id: NonEmptyStringSchema,
      method: z.literal('signal.get'),
      params: SignalGetParamsSchema,
    })
    .strict(),
  z
    .object({
      id: NonEmptyStringSchema,
      method: z.literal('signal.body'),
      params: SignalBodyParamsSchema,
    })
    .strict(),
]);

export type IpcRequest = z.infer<typeof IpcRequestSchema>;

export const HelloResultSchema = z.object({ principal: PrincipalSchema }).strict();
export type HelloResult = z.infer<typeof HelloResultSchema>;

export const HealthResultSchema = z
  .object({
    seq: NonNegIntSchema,
    lastAt: NonNegIntSchema.nullable(),
    uptimeMs: NonNegIntSchema,
    queueDepth: NonNegIntSchema,
  })
  .strict();
export type HealthResult = z.infer<typeof HealthResultSchema>;

export const SubmitAcceptedResultSchema = z
  .object({
    outcome: z.literal('accepted'),
    events: z.array(ProtocolEventSchema),
    firstSeq: PosIntSchema.optional(),
    lastSeq: PosIntSchema.optional(),
    at: NonNegIntSchema,
  })
  .strict();

export const SubmitRejectedResultSchema = z
  .object({
    outcome: z.literal('rejected'),
    rejection: ProtocolRejectionSchema,
    at: NonNegIntSchema,
  })
  .strict();

export const SubmitResultSchema = z.discriminatedUnion('outcome', [
  SubmitAcceptedResultSchema,
  SubmitRejectedResultSchema,
]);
export type SubmitResult = z.infer<typeof SubmitResultSchema>;

export const SequencedEventSchema = z
  .object({
    seq: PosIntSchema,
    event: ProtocolEventSchema,
  })
  .strict();
export type SequencedEvent = z.infer<typeof SequencedEventSchema>;

export const EventsReadResultSchema = z
  .object({
    events: z.array(SequencedEventSchema),
    lastSeq: NonNegIntSchema,
  })
  .strict();
export type EventsReadResult = z.infer<typeof EventsReadResultSchema>;

export const ItemProgressSummarySchema = z
  .object({
    phase: z.enum(['active', 'quiescent', 'closed']),
    waitingOn: z.array(z.string()),
    openObligations: z.array(z.string()),
  })
  .strict();

export const QueryItemResultSchema = z
  .object({
    item: z.unknown(),
    progress: ItemProgressSummarySchema,
    seq: NonNegIntSchema,
  })
  .strict()
  .refine((val) => Object.hasOwn(val, 'item'), 'item is required');
export type QueryItemResult = z.infer<typeof QueryItemResultSchema>;

export const QueryObligationResultSchema = z
  .object({
    obligation: z.unknown(),
    holders: z.array(z.string()),
    seq: NonNegIntSchema,
  })
  .strict()
  .refine((val) => Object.hasOwn(val, 'obligation'), 'obligation is required');
export type QueryObligationResult = z.infer<typeof QueryObligationResultSchema>;

export const QueryStateResultSchema = z
  .object({
    state: z.unknown(),
    seq: NonNegIntSchema,
  })
  .strict()
  .refine((val) => Object.hasOwn(val, 'state'), 'state is required');
export type QueryStateResult = z.infer<typeof QueryStateResultSchema>;

export const SignalSummarySchema = z
  .object({
    rev: PosIntSchema,
    redacted: z.boolean(),
    sentAt: NonNegIntSchema,
    bodyHash: z.string().regex(/^[0-9a-f]{64}$/, 'bodyHash must be 64 lowercase hex characters'),
    bodyAvailable: z.boolean(),
  })
  .strict();
export type SignalSummary = z.infer<typeof SignalSummarySchema>;

export const SignalGetResultSchema = z
  .object({
    signal: SignalSummarySchema,
    seq: NonNegIntSchema,
  })
  .strict();
export type SignalGetResult = z.infer<typeof SignalGetResultSchema>;

export const SignalBodyResultSchema = z
  .object({
    body: z.string(),
    rev: PosIntSchema,
  })
  .strict();
export type SignalBodyResult = z.infer<typeof SignalBodyResultSchema>;

// --- Spec 005 Gate / MCP RPC schemas (incrementally additive) ---

export const GateToolCallShapeSchema = z.discriminatedUnion('tool', [
  z.object({ tool: z.literal('shell'), command: z.string() }).strict(),
  z.object({ tool: z.literal('file_write'), path: NonEmptyStringSchema }).strict(),
  z.object({ tool: z.literal('file_read'), path: NonEmptyStringSchema }).strict(),
  z
    .object({
      tool: z.literal('http'),
      method: NonEmptyStringSchema,
      url: NonEmptyStringSchema,
    })
    .strict(),
  z
    .object({
      tool: z.literal('custom'),
      name: NonEmptyStringSchema,
      server: NonEmptyStringSchema.optional(),
      args: z.unknown(),
    })
    .strict(),
]);
export type GateToolCallShape = z.infer<typeof GateToolCallShapeSchema>;

export const GateToolCallParamsSchema = z
  .object({
    partyId: NonEmptyStringSchema.optional(),
    sessionId: NonEmptyStringSchema.optional(),
    deliveryId: NonEmptyStringSchema.optional(),
    turnId: NonEmptyStringSchema.optional(),
    callId: NonEmptyStringSchema.optional(),
    channel: z.enum(['hook', 'approval']),
    hostDialect: z.enum(['antigravity', 'codex']),
    toolCall: GateToolCallShapeSchema,
    cwd: NonEmptyStringSchema.optional(),
    realPaths: z.array(NonEmptyStringSchema).optional(),
    mcpServerName: NonEmptyStringSchema.optional(),
  })
  .strict();
export type GateToolCallParams = z.infer<typeof GateToolCallParamsSchema>;

export const GateToolCallResultSchema = z
  .object({
    decision: z.enum(['allow', 'allow_report', 'ask', 'deny']),
    reason: z.string(),
    denyReason: NonEmptyStringSchema.optional(),
    askRef: NonEmptyStringSchema.optional(),
    commandId: NonEmptyStringSchema.optional(),
    cached: z.boolean(),
    seq: NonNegIntSchema,
  })
  .strict();
export type GateToolCallResult = z.infer<typeof GateToolCallResultSchema>;

export const GateStopParamsSchema = z
  .object({
    sessionId: NonEmptyStringSchema.optional(),
    deliveryId: NonEmptyStringSchema.optional(),
    turnId: NonEmptyStringSchema.optional(),
    hostDialect: z.enum(['antigravity', 'codex']),
    normalCompletion: z.boolean(),
    executionNum: NonNegIntSchema.optional(),
    stopHookActive: z.boolean().optional(),
    lastUserMessageContainsMarker: z.boolean().optional(),
  })
  .strict();
export type GateStopParams = z.infer<typeof GateStopParamsSchema>;

export const GateStopResultSchema = z
  .object({
    action: z.enum(['allow', 'block']),
    reason: z.string(),
    blockCount: NonNegIntSchema,
    deliveryId: NonEmptyStringSchema.optional(),
  })
  .strict();
export type GateStopResult = z.infer<typeof GateStopResultSchema>;

export const GateReceiptParamsSchema = z
  .object({
    deliveryId: NonEmptyStringSchema,
    outcome: z.enum(['done', 'blocked', 'nothing_to_do']),
    obligationIds: z.array(NonEmptyStringSchema).optional(),
    signalIds: z.array(NonEmptyStringSchema).optional(),
    note: z.string(),
  })
  .strict();
export type GateReceiptParams = z.infer<typeof GateReceiptParamsSchema>;

export const GateReceiptResultSchema = z
  .object({
    ok: z.literal(true),
    deliveryId: NonEmptyStringSchema,
    noteHash: z.string().regex(/^[0-9a-f]{64}$/),
    seq: NonNegIntSchema,
  })
  .strict();
export type GateReceiptResult = z.infer<typeof GateReceiptResultSchema>;

export const SaySubmitOptionSchema = z
  .object({
    id: NonEmptyStringSchema,
    label: NonEmptyStringSchema,
    isRejectOnly: z.boolean().optional(),
  })
  .strict();

export const SaySubmitAudienceSchema = z
  .object({
    channelKind: z.enum(['dm', 'group', 'topic_group', 'internal', 'other']),
    channelId: NonEmptyStringSchema.optional(),
    memberCount: NonNegIntSchema.optional(),
    hasExternalOrg: z.boolean().optional(),
    massReachThreshold: PosIntSchema.optional(),
  })
  .strict();

export const SaySubmitParamsSchema = z
  .object({
    requestId: NonEmptyStringSchema,
    sessionId: NonEmptyStringSchema.optional(),
    deliveryId: NonEmptyStringSchema.optional(),
    kind: z.enum(['ask', 'report', 'reply']),
    summary: z.string().optional(),
    body: NonEmptyStringSchema,
    audience: SaySubmitAudienceSchema,
    commitsForOwner: z.boolean().optional(),
    options: z.array(SaySubmitOptionSchema).optional(),
    risk: z.string().optional(),
    rollback: z.string().optional(),
    floor: z.string().optional(),
    evidenceIntentIds: z.array(NonEmptyStringSchema).optional(),
  })
  .strict();
export type SaySubmitParams = z.infer<typeof SaySubmitParamsSchema>;

export const OutboundFindingProtocolSchema = z
  .object({
    gateId: NonEmptyStringSchema,
    severity: z.enum(['reject', 'warn']),
    code: NonEmptyStringSchema,
    message: z.string(),
    fixHint: z.string(),
  })
  .strict();

export const SaySubmitResultSchema = z
  .object({
    status: z.enum(['queued', 'queued_and_reported', 'pending_approval', 'rejected', 'denied']),
    accepted: z.boolean(),
    outboxId: NonEmptyStringSchema.optional(),
    askRef: NonEmptyStringSchema.optional(),
    findings: z.array(OutboundFindingProtocolSchema).optional(),
    reason: z.string().optional(),
    guidance: z.string(),
  })
  .strict();
export type SaySubmitResult = z.infer<typeof SaySubmitResultSchema>;

export const QueryContextParamsSchema = z
  .object({
    sessionId: NonEmptyStringSchema.optional(),
    deliveryId: NonEmptyStringSchema.optional(),
  })
  .strict();
export type QueryContextParams = z.infer<typeof QueryContextParamsSchema>;

export const QueryContextResultSchema = z
  .object({
    partyId: NonEmptyStringSchema,
    sessionRole: z.enum(['main', 'lamb', 'unbound']),
    policyVersion: NonEmptyStringSchema.nullable(),
    delivery: z.unknown().nullable(),
    item: z.unknown().nullable(),
    obligations: z.array(z.unknown()),
    signalIds: z.array(NonEmptyStringSchema),
    rulesAcked: z.boolean(),
    stopped: z.boolean(),
    seq: NonNegIntSchema,
  })
  .strict();
export type QueryContextResult = z.infer<typeof QueryContextResultSchema>;

export const QuerySignalBodyParamsSchema = z
  .object({
    deliveryId: NonEmptyStringSchema,
    signalId: NonEmptyStringSchema,
    rev: PosIntSchema.optional(),
    offset: NonNegIntSchema.optional(),
    maxBytes: PosIntSchema.optional(),
  })
  .strict();
export type QuerySignalBodyParams = z.infer<typeof QuerySignalBodyParamsSchema>;

export const QuerySignalBodyResultSchema = z.discriminatedUnion('status', [
  z
    .object({
      status: z.literal('ok'),
      chunk: z.string(),
      nextOffset: NonNegIntSchema.nullable(),
      totalBytes: NonNegIntSchema,
      rev: PosIntSchema,
    })
    .strict(),
  z
    .object({
      status: z.literal('rev_changed'),
      currentRev: PosIntSchema,
    })
    .strict(),
  z
    .object({
      status: z.literal('gone'),
      reason: z.enum(['redacted', 'expired', 'missing']),
    })
    .strict(),
]);
export type QuerySignalBodyResult = z.infer<typeof QuerySignalBodyResultSchema>;

export const OutboxListParamsSchema = z
  .object({
    limit: PosIntSchema.optional(),
  })
  .strict();
export type OutboxListParams = z.infer<typeof OutboxListParamsSchema>;

export const OutboxEntryProtocolSchema = z
  .object({
    outboxId: NonEmptyStringSchema,
    intentId: NonEmptyStringSchema,
    commandId: NonEmptyStringSchema,
    partyId: NonEmptyStringSchema,
    deliveryId: NonEmptyStringSchema.nullable(),
    itemId: NonEmptyStringSchema.nullable(),
    kind: z.enum(['ask', 'report', 'reply']),
    payloadJson: z.string(),
    status: z.literal('pending'),
    createdAt: NonNegIntSchema,
  })
  .strict();
export type OutboxEntryProtocol = z.infer<typeof OutboxEntryProtocolSchema>;

export const OutboxListResultSchema = z
  .object({
    entries: z.array(OutboxEntryProtocolSchema),
    seq: NonNegIntSchema,
  })
  .strict();
export type OutboxListResult = z.infer<typeof OutboxListResultSchema>;

// --- Spec 006 Channel / Outbox / Audience / Action RPC schemas ---

export const OutboxOriginSchema = z.enum(['judged', 'system_notice']);
export type OutboxOrigin = z.infer<typeof OutboxOriginSchema>;

export const OutboxKindSchema = z.enum(['ask', 'report', 'reply', 'approval_card', 'notice']);
export type OutboxKind = z.infer<typeof OutboxKindSchema>;

export const OutboxStatusSchema = z.enum([
  'staged',
  'pending',
  'sending',
  'sent',
  'shadow_suppressed',
  'ambiguous',
  'failed_permanent',
  'quarantined_legacy',
  'audience_drifted',
]);
export type OutboxStatus = z.infer<typeof OutboxStatusSchema>;

export const OutboxActionButtonSchema = z
  .object({
    tokenId: NonEmptyStringSchema,
    actionKind: z.enum(['approve', 'deny', 'stop']),
    label: NonEmptyStringSchema,
  })
  .strict();
export type OutboxActionButton = z.infer<typeof OutboxActionButtonSchema>;

export const OutboxClaimedEntrySchema = z
  .object({
    outboxId: NonEmptyStringSchema,
    origin: OutboxOriginSchema,
    intentId: NonEmptyStringSchema,
    commandId: NonEmptyStringSchema,
    partyId: NonEmptyStringSchema,
    deliveryId: NonEmptyStringSchema.nullable(),
    itemId: NonEmptyStringSchema.nullable(),
    kind: OutboxKindSchema,
    channelId: NonEmptyStringSchema.nullable(),
    payloadJson: z.string(),
    idempotencyKey: NonEmptyStringSchema,
    idempotencyWindowMs: NonNegIntSchema,
    status: OutboxStatusSchema,
    attempt: NonNegIntSchema,
    fencingEpoch: NonNegIntSchema.nullable(),
    externalChannelId: NonEmptyStringSchema.nullable(),
    externalMessageId: NonEmptyStringSchema.nullable(),
    externalThreadId: NonEmptyStringSchema.nullable(),
    lastError: z.string().nullable(),
    actionButtons: z.array(OutboxActionButtonSchema).optional(),
    createdAt: NonNegIntSchema,
    updatedAt: NonNegIntSchema,
    sentAt: NonNegIntSchema.nullable(),
  })
  .strict();
export type OutboxClaimedEntry = z.infer<typeof OutboxClaimedEntrySchema>;

export const PendingAskSummarySchema = z
  .object({
    askRef: NonEmptyStringSchema,
    askKind: z.enum(['tool_call', 'say_submit']),
    partyId: NonEmptyStringSchema,
    itemId: NonEmptyStringSchema.nullable(),
    status: z.enum([
      'open',
      'approved_ticket',
      'executing',
      'approved_completed',
      'approved_but_blocked',
      'denied',
      'expired',
    ]),
    truncatedForExternal: z.boolean(),
    previewText: z.string(),
    fullText: z.string(),
    allowedTags: z.array(NonEmptyStringSchema),
    targetChannelId: NonEmptyStringSchema.nullable(),
    resolutionSummary: z.string().nullable(),
    resolvedBy: NonEmptyStringSchema.nullable(),
    expiresAt: NonNegIntSchema,
    createdAt: NonNegIntSchema,
    actionButtons: z.array(OutboxActionButtonSchema),
  })
  .strict();
export type PendingAskSummary = z.infer<typeof PendingAskSummarySchema>;

export const OutboxOpenEpochParamsSchema = z
  .object({
    workerId: NonEmptyStringSchema,
  })
  .strict();
export type OutboxOpenEpochParams = z.infer<typeof OutboxOpenEpochParamsSchema>;

export const OutboxOpenEpochResultSchema = z
  .object({
    epoch: PosIntSchema,
    recoveredPending: NonNegIntSchema,
    transitionedAmbiguous: NonNegIntSchema,
    seq: NonNegIntSchema,
  })
  .strict();
export type OutboxOpenEpochResult = z.infer<typeof OutboxOpenEpochResultSchema>;

export const OutboxClaimParamsSchema = z
  .object({
    epoch: PosIntSchema,
    channelPrefixes: z.array(NonEmptyStringSchema).optional(),
    limit: PosIntSchema.optional(),
  })
  .strict();
export type OutboxClaimParams = z.infer<typeof OutboxClaimParamsSchema>;

export const OutboxClaimResultSchema = z
  .object({
    entries: z.array(OutboxClaimedEntrySchema),
    needsAudienceRefresh: z.array(NonEmptyStringSchema),
    seq: NonNegIntSchema,
  })
  .strict();
export type OutboxClaimResult = z.infer<typeof OutboxClaimResultSchema>;

export const OutboxAckParamsSchema = z
  .object({
    outboxId: NonEmptyStringSchema,
    epoch: PosIntSchema,
    externalChannelId: NonEmptyStringSchema,
    externalMessageId: NonEmptyStringSchema,
    externalThreadId: NonEmptyStringSchema.optional(),
  })
  .strict();
export type OutboxAckParams = z.infer<typeof OutboxAckParamsSchema>;

export const OutboxAckResultSchema = z
  .object({
    ok: z.literal(true),
    status: z.literal('sent'),
    staleEpochAccepted: z.boolean(),
    seq: NonNegIntSchema,
  })
  .strict();
export type OutboxAckResult = z.infer<typeof OutboxAckResultSchema>;

export const OutboxFailErrorKindSchema = z.enum([
  'retryable_pre_send',
  'rate_limited',
  'auth_paused',
  'permanent',
  'ambiguous',
]);
export type OutboxFailErrorKind = z.infer<typeof OutboxFailErrorKindSchema>;

export const OutboxFailParamsSchema = z
  .object({
    outboxId: NonEmptyStringSchema,
    epoch: PosIntSchema,
    errorKind: OutboxFailErrorKindSchema,
    errorMessage: z.string(),
    retryAfterMs: NonNegIntSchema.optional(),
  })
  .strict();
export type OutboxFailParams = z.infer<typeof OutboxFailParamsSchema>;

export const OutboxFailResultSchema = z
  .object({
    ok: z.literal(true),
    status: OutboxStatusSchema,
    nextRetryAt: NonNegIntSchema.nullable(),
    seq: NonNegIntSchema,
  })
  .strict();
export type OutboxFailResult = z.infer<typeof OutboxFailResultSchema>;

export const OutboxMarkShadowSuppressedParamsSchema = z
  .object({
    outboxId: NonEmptyStringSchema,
    epoch: PosIntSchema,
    renderedPreview: z.string(),
  })
  .strict();
export type OutboxMarkShadowSuppressedParams = z.infer<
  typeof OutboxMarkShadowSuppressedParamsSchema
>;

export const OutboxMarkShadowSuppressedResultSchema = z
  .object({
    ok: z.literal(true),
    status: z.literal('shadow_suppressed'),
    seq: NonNegIntSchema,
  })
  .strict();
export type OutboxMarkShadowSuppressedResult = z.infer<
  typeof OutboxMarkShadowSuppressedResultSchema
>;

export const OutboxResolveAmbiguousParamsSchema = z
  .object({
    outboxId: NonEmptyStringSchema,
    resolution: z.enum(['confirm_sent', 'abandon', 'force_resend', 'release_quarantine']),
    externalChannelId: NonEmptyStringSchema.optional(),
    externalMessageId: NonEmptyStringSchema.optional(),
    note: z.string().optional(),
  })
  .strict();
export type OutboxResolveAmbiguousParams = z.infer<typeof OutboxResolveAmbiguousParamsSchema>;

export const OutboxResolveAmbiguousResultSchema = z
  .object({
    ok: z.literal(true),
    status: OutboxStatusSchema,
    seq: NonNegIntSchema,
  })
  .strict();
export type OutboxResolveAmbiguousResult = z.infer<typeof OutboxResolveAmbiguousResultSchema>;

export const OutboxInspectParamsSchema = z
  .object({
    statuses: z.array(OutboxStatusSchema).optional(),
    limit: PosIntSchema.optional(),
  })
  .strict();
export type OutboxInspectParams = z.infer<typeof OutboxInspectParamsSchema>;

export const OutboxCountsSchema = z
  .object({
    staged: NonNegIntSchema,
    pending: NonNegIntSchema,
    sending: NonNegIntSchema,
    sent: NonNegIntSchema,
    shadow_suppressed: NonNegIntSchema,
    ambiguous: NonNegIntSchema,
    failed_permanent: NonNegIntSchema,
    quarantined_legacy: NonNegIntSchema,
    audience_drifted: NonNegIntSchema,
  })
  .strict();
export type OutboxCounts = z.infer<typeof OutboxCountsSchema>;

export const OutboxInspectResultSchema = z
  .object({
    entries: z.array(OutboxClaimedEntrySchema),
    pendingAsks: z.array(PendingAskSummarySchema),
    counts: OutboxCountsSchema,
    seq: NonNegIntSchema,
  })
  .strict();
export type OutboxInspectResult = z.infer<typeof OutboxInspectResultSchema>;

export const AudienceUpsertParamsSchema = z
  .object({
    channelId: NonEmptyStringSchema,
    channelKind: z.enum(['dm', 'group', 'topic_group', 'internal', 'other']),
    hasExternalOrg: z.boolean(),
    memberCount: NonNegIntSchema,
    observedAt: NonNegIntSchema,
    ttlMs: PosIntSchema,
  })
  .strict();
export type AudienceUpsertParams = z.infer<typeof AudienceUpsertParamsSchema>;

export const AudienceUpsertResultSchema = z
  .object({
    ok: z.literal(true),
    channelId: NonEmptyStringSchema,
    seq: NonNegIntSchema,
  })
  .strict();
export type AudienceUpsertResult = z.infer<typeof AudienceUpsertResultSchema>;

export const ActionExecuteParamsSchema = z
  .object({
    tokenId: NonEmptyStringSchema,
    senderSource: NonEmptyStringSchema,
    senderRef: NonEmptyStringSchema,
    externalChannelId: NonEmptyStringSchema.optional(),
    externalMessageId: NonEmptyStringSchema.optional(),
  })
  .strict();
export type ActionExecuteParams = z.infer<typeof ActionExecuteParamsSchema>;

export const ActionExecuteOutcomeSchema = z.enum([
  'approved',
  'approved_ticket',
  'approved_but_blocked',
  'denied',
  'stopped',
  'forbidden_actor',
  'already_resolved',
  'expired',
  'not_found',
  'retry_later',
  'truncated_web_only',
  'channel_mismatch',
]);
export type ActionExecuteOutcome = z.infer<typeof ActionExecuteOutcomeSchema>;

export const ActionExecuteResultSchema = z
  .object({
    ok: z.literal(true),
    outcome: ActionExecuteOutcomeSchema,
    askRef: NonEmptyStringSchema.optional(),
    outboxId: NonEmptyStringSchema.optional(),
    newOutboxId: NonEmptyStringSchema.optional(),
    summary: z.string(),
    cardStatusLabel: z.string().optional(),
    seq: NonNegIntSchema,
  })
  .strict();
export type ActionExecuteResult = z.infer<typeof ActionExecuteResultSchema>;

export const IpcResponseSchema = z.discriminatedUnion('ok', [
  z.object({ id: NonEmptyStringSchema, ok: z.literal(true), result: z.unknown() }).strict(),
  z.object({ id: NonEmptyStringSchema, ok: z.literal(false), error: IpcErrorSchema }).strict(),
]);

export type IpcResponse = z.infer<typeof IpcResponseSchema>;

export const QUEUE_FILE_VERSION = 1;

export const QueueFileSchema = z
  .object({
    v: z.literal(QUEUE_FILE_VERSION),
    command: NonEmptyStringSchema,
    queuedAt: NonNegIntSchema,
    hmac: z.string().regex(/^[0-9a-f]{64}$/, 'HMAC must be 64 lowercase hex characters'),
  })
  .strict();

export type QueueFile = z.infer<typeof QueueFileSchema>;

/** Computes HMAC-SHA256(token, uint64BE(queuedAt) || rawCommandBytes) as lowercase hex. */
export function computeQueueHmac(
  token: string,
  rawCommandBytes: Uint8Array,
  queuedAt: number,
): string {
  const tsBuf = Buffer.alloc(8);
  tsBuf.writeBigUInt64BE(BigInt(queuedAt), 0);
  return createHmac('sha256', Buffer.from(token, 'utf8'))
    .update(tsBuf)
    .update(rawCommandBytes)
    .digest('hex');
}

/** Verifies a queue file's HMAC against all known tokens without short-circuiting and returns the full TokenEntry. */
export function verifyQueueHmacEntryWithTokens(
  queueFile: QueueFile,
  tokens: readonly TokenEntry[],
): TokenEntry | null {
  const rawBytes = Buffer.from(queueFile.command, 'utf8');
  const expectedBuf = Buffer.from(queueFile.hmac, 'utf8');
  let matchedEntry: TokenEntry | null = null;
  for (const entry of tokens) {
    const computedHex = computeQueueHmac(entry.token, rawBytes, queueFile.queuedAt);
    const computedBuf = Buffer.from(computedHex, 'utf8');
    if (
      computedBuf.byteLength === expectedBuf.byteLength &&
      timingSafeEqual(computedBuf, expectedBuf) &&
      matchedEntry === null
    ) {
      matchedEntry = entry;
    }
  }
  return matchedEntry;
}

/** Verifies a queue file's HMAC against all known tokens without short-circuiting. */
export function verifyQueueHmacWithTokens(
  queueFile: QueueFile,
  tokens: readonly TokenEntry[],
): string | null {
  return verifyQueueHmacEntryWithTokens(queueFile, tokens)?.principal ?? null;
}

/**
 * Returns the maximum Unix socket path length in UTF-8 bytes so `sun_path` fits with NUL.
 * macOS `sun_path` is 104 bytes (103 usable + NUL); Linux `sun_path` is 108 bytes (107 usable + NUL).
 */
export function getMaxSocketPathBytes(platform: string = process.platform): number {
  return platform === 'darwin' ? 103 : 107;
}

/** Throws if `sockPath` exceeds the OS Unix domain socket path limit. */
export function validateSocketPath(
  sockPath: string,
  platform: string = process.platform,
): void {
  const maxBytes = getMaxSocketPathBytes(platform);
  const actualBytes = Buffer.byteLength(sockPath, 'utf8');
  if (actualBytes > maxBytes) {
    throw new Error(
      `Unix socket path exceeds platform limit (${String(actualBytes)} bytes > ${String(maxBytes)} bytes on ${platform}): length ${String(actualBytes)}`,
    );
  }
}

export { extractRawCommandSlice, hasDuplicateJsonKeys, type SliceResult } from './json-slice.js';
export { NdjsonLineReader, extractRequestIdFromHead, type NdjsonFrame } from './ndjson.js';
