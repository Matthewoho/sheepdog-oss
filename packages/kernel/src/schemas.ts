import { z } from 'zod';
import { idMapSchema, plainDictSchema } from './records.js';

export const NonEmptyStringSchema = z
  .string()
  .min(1, 'Must be non-empty')
  .refine((s) => s.trim().length > 0, 'Must not be blank');

export const PartyIdSchema = NonEmptyStringSchema.refine(
  (s) => s !== 'system',
  "PartyId cannot be 'system'",
);

export const ActorSchema = z.union([PartyIdSchema, z.literal('system')]);
export const ItemIdSchema = NonEmptyStringSchema;
export const ObligationIdSchema = NonEmptyStringSchema;
export const GrantIdSchema = NonEmptyStringSchema;
export const IntentIdSchema = NonEmptyStringSchema;
export const SignalIdSchema = NonEmptyStringSchema;
export const DeliveryIdSchema = NonEmptyStringSchema;

export const MAX_DELIVERY_PAYLOAD_BYTES = 40_000;

export const StopReasonCodeSchema = z.enum([
  'owner_stop',
  'safety_halt',
  'superseded',
  'manual',
]);

export const DeliveryPrioritySchema = z.enum(['normal', 'owner_urgent']);
export const DeliveryStatusSchema = z.enum([
  'queued',
  'dispatched',
  'started',
  'finished',
  'failed',
  'cancelled',
]);
export const DeliveryModeSchema = z.enum(['turn', 'steer']);
export const DeliveryEvidenceKindSchema = z.enum(['host_ack', 'hook_contact', 'transcript']);
export const DeliveryReceiptOutcomeSchema = z.enum(['done', 'blocked', 'nothing_to_do']);
export const DeliveryFinishKindSchema = z.enum([
  'completed',
  'superseded',
  'no_receipt',
  'interrupted',
]);
export const DeliveryFailCodeSchema = z.enum([
  'host_refused',
  'unverifiable',
  'protocol_error',
  'hook_untrusted',
  'session_lost',
  'internal',
]);
export const DeliveryCancelReasonSchema = z.enum([
  'owner_cancel',
  'item_stopped',
  'superseded',
  'runner_abort',
]);
export const SessionRoleSchema = z.enum(['main', 'lamb']);
export const HostKindSchema = z.enum([
  'antigravity-desktop',
  'antigravity-cli',
  'codex-desktop',
  'codex-cli',
]);
export const SessionLifecycleSchema = z.enum(['standing', 'oneshot']);
export const SignalDmPeerSchema = z.enum(['self_bot', 'other']);
export const HardDenyReasonSchema = z.enum(['self_protection']);
export const IntentDenyReasonSchema = z.enum([
  'self_protection',
  'item_stopped',
  'delivery_cancelled',
  'rules_not_read',
  'lamb_forbidden',
]);
export const OfflineAttestReasonSchema = z.enum([
  'snapshot_valid',
  'snapshot_expired_untagged',
  'self_protection',
  'stopped',
  'one_off_blocked',
  'untrusted_snapshot',
]);

export const EMPTY_BODY_SHA256 =
  'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

export const Sha256HexSchema = z
  .string()
  .regex(/^[0-9a-f]{64}$/, 'Must be 64 lowercase hex characters');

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

export const TimestampSchema = NonNegIntSchema;
export const DurationMsSchema = NonNegIntSchema;

function uniqueArray<T extends z.ZodTypeAny>(itemSchema: T) {
  return z
    .array(itemSchema)
    .refine((arr) => new Set(arr).size === arr.length, 'Duplicate entries are not allowed');
}

export const RoleSchema = z.enum(['owner', 'triage']);
export const PartyKindSchema = z.enum(['seat', 'ephemeral', 'external']);
export const OwesSchema = z.enum([
  'response',
  'decision',
  'clarification',
  'result',
  'handover_ack',
]);

export const EvidenceSchema = z
  .object({
    kind: z.enum(['outbound_record', 'click', 'step_exit_zero']),
    ref: NonEmptyStringSchema,
  })
  .strict();

export const DunActionSchema = z.enum(['remind_debtor', 'notify_creditor', 'escalate']);

export const DunStepSchema = z
  .object({
    afterMs: DurationMsSchema,
    action: DunActionSchema,
    to: PartyIdSchema.optional(),
  })
  .strict()
  .superRefine((step, ctx) => {
    if (step.action === 'escalate' && step.to === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "DunStep with action 'escalate' requires 'to'",
        path: ['to'],
      });
    }
    if (step.action !== 'escalate' && step.to !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Only 'escalate' DunStep may specify 'to'",
        path: ['to'],
      });
    }
  });

export const LadderSchema = z.array(DunStepSchema).superRefine((steps, ctx) => {
  for (let i = 1; i < steps.length; i += 1) {
    const prev = steps[i - 1];
    const curr = steps[i];
    if (prev !== undefined && curr !== undefined && curr.afterMs < prev.afterMs) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'DunStep afterMs must be non-decreasing',
        path: [i, 'afterMs'],
      });
    }
  }
});

export const OutcomeSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('verified'), evidence: EvidenceSchema }).strict(),
  z.object({ kind: z.literal('confirmed'), by: PartyIdSchema }).strict(),
  z.object({ kind: z.literal('defaulted') }).strict(),
  z
    .object({
      kind: z.literal('withdrawn'),
      cause: z.enum(['creditor', 'parent_closed']),
    })
    .strict(),
  z.object({ kind: z.literal('dropped'), reason: NonEmptyStringSchema }).strict(),
  z.object({ kind: z.literal('expired') }).strict(),
  z.object({ kind: z.literal('terminated'), by: PartyIdSchema }).strict(),
]);

export const RiskTagSchema = z.enum([
  'destructive',
  'prod_write',
  'prod_sensitive_read',
  'spend',
  'owner_credential',
  'commit_for_owner',
  'info_leaves_org',
  'others_property',
  'mass_reach',
]);

export const EffectSchema = z.enum(['allow', 'allow_report', 'ask', 'deny']);
export const ProvenanceSchema = z.enum(['parsed', 'structural', 'claimed']);
export const GrantKindSchema = z.enum(['standing', 'one_off']);
export const GrantOriginSchema = z.enum(['profile', 'click']);

export const GrantScopeSchema = z
  .object({
    tags: uniqueArray(RiskTagSchema)
      .refine((arr) => arr.length >= 1, 'Grant scope must include at least one tag')
      .refine((arr) => arr.length <= 16, 'Grant scope.tags must have at most 16 entries'),
    resource: NonEmptyStringSchema.optional(),
    actor: uniqueArray(PartyIdSchema)
      .refine((arr) => arr.length >= 1, 'Actor filter must not be empty')
      .refine((arr) => arr.length <= 64, 'Grant scope.actor must have at most 64 entries')
      .optional(),
    requester: uniqueArray(PartyIdSchema)
      .refine((arr) => arr.length >= 1, 'Requester filter must not be empty')
      .refine((arr) => arr.length <= 64, 'Grant scope.requester must have at most 64 entries')
      .optional(),
    itemId: ItemIdSchema.optional(),
  })
  .strict();

export const IntentTagSchema = z
  .object({
    tag: RiskTagSchema,
    provenance: ProvenanceSchema,
  })
  .strict();

export const IntentResourceSchema = z
  .object({
    ref: NonEmptyStringSchema,
    provenance: ProvenanceSchema,
  })
  .strict();

export const IntentRequesterSchema = z
  .object({
    party: PartyIdSchema,
    provenance: ProvenanceSchema,
  })
  .strict();

export const IntentSchema = z
  .object({
    intentId: IntentIdSchema,
    actor: PartyIdSchema,
    itemId: ItemIdSchema.optional(),
    itemIdProvenance: ProvenanceSchema.optional(),
    deliveryId: DeliveryIdSchema.optional(),
    sessionRole: SessionRoleSchema.optional(),
    hardDeny: HardDenyReasonSchema.optional(),
    kind: z.enum(['say', 'do']),
    resolution: z.enum(['parsed', 'unparsed']),
    tags: z.array(IntentTagSchema),
    resource: IntentResourceSchema.optional(),
    requester: IntentRequesterSchema.optional(),
    enforcement: z.enum(['pre_hook', 'none']),
  })
  .strict()
  .superRefine((intent, ctx) => {
    if (intent.itemId !== undefined && intent.itemIdProvenance === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'itemIdProvenance is required when itemId is provided',
        path: ['itemIdProvenance'],
      });
    }
    if (intent.itemId === undefined && intent.itemIdProvenance !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'itemIdProvenance must not be provided when itemId is omitted',
        path: ['itemIdProvenance'],
      });
    }
  });

export const PolicyParamsSchema = z
  .object({
    archiveAfterMs: DurationMsSchema,
    reopenWindowMs: DurationMsSchema,
    defaultClaimWindowMs: DurationMsSchema,
  })
  .strict();

export const PolicyStateSchema = z
  .object({
    version: NonEmptyStringSchema,
    params: PolicyParamsSchema,
  })
  .strict();

export const SignalChannelKindSchema = z.enum(['dm', 'group', 'topic_group', 'internal', 'other']);
export const SignalSenderKindSchema = z.enum(['human', 'app', 'system']);
export const SignalContentTypeSchema = z.enum([
  'text',
  'rich',
  'card',
  'media',
  'file',
  'click',
  'reaction',
  'other',
]);
export const SignalRedactReasonSchema = z.enum(['recalled_at_source', 'owner_request']);

export const BoundedStringSchema = z
  .string()
  .min(1, 'Must be non-empty')
  .max(128, 'Must be at most 128 characters')
  .refine((s) => s.trim().length > 0, 'Must not be blank');

function uniqueBoundedArray<T extends z.ZodTypeAny>(itemSchema: T, maxItems: number) {
  return z
    .array(itemSchema)
    .max(maxItems, `At most ${String(maxItems)} entries`)
    .refine((arr) => new Set(arr).size === arr.length, 'Duplicate entries are not allowed');
}

export const TriageDispositionSchema = z.enum(['ignored', 'inbox', 'attached', 'handled']);

export const TriageFactsSchema = z
  .object({
    tickets: uniqueBoundedArray(BoundedStringSchema, 64),
    guards: uniqueBoundedArray(BoundedStringSchema, 64),
    refCollision: z.boolean().optional(),
  })
  .strict();

export const SignalTriagePayloadSchema = z
  .object({
    signalId: SignalIdSchema,
    signalRev: PosIntSchema,
    profileVersion: BoundedStringSchema,
    disposition: TriageDispositionSchema,
    action: BoundedStringSchema,
    ruleId: BoundedStringSchema,
    items: uniqueBoundedArray(ItemIdSchema, 64),
    answersObligationIds: uniqueBoundedArray(ObligationIdSchema, 64).optional(),
    facts: TriageFactsSchema,
  })
  .strict()
  .superRefine((p, ctx) => {
    if (p.disposition === 'attached' && p.items.length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "disposition 'attached' requires at least one item",
        path: ['items'],
      });
    }
    if (p.disposition !== 'attached' && p.items.length > 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `disposition '${p.disposition}' must not attach items`,
        path: ['items'],
      });
    }
  });

export const IntentBatchMetaSchema = z
  .object({
    id: BoundedStringSchema,
    index: NonNegIntSchema,
    size: PosIntSchema.refine((n) => n <= 32, 'Batch size must be at most 32'),
    aggregate: EffectSchema,
  })
  .strict();

export const SignalChannelSchema = z
  .object({
    id: NonEmptyStringSchema,
    kind: SignalChannelKindSchema,
    dmPeer: SignalDmPeerSchema.optional(),
  })
  .strict();

export const SignalAttachmentSchema = z
  .object({
    id: BoundedStringSchema,
    mimeType: BoundedStringSchema,
    bytes: NonNegIntSchema,
    localPath: NonEmptyStringSchema.optional(),
    name: BoundedStringSchema.optional(),
  })
  .strict();

export const SignalSenderSchema = z
  .object({
    ref: z.string(),
    kind: SignalSenderKindSchema,
    org: NonEmptyStringSchema.optional(),
  })
  .strict();

export const SignalRefsSchema = z
  .object({
    replyTo: NonEmptyStringSchema.optional(),
    thread: NonEmptyStringSchema.optional(),
    root: NonEmptyStringSchema.optional(),
    mentions: z.array(NonEmptyStringSchema),
  })
  .strict();

function refineBodyHashBytes(
  bodyHash: string,
  bodyBytes: number,
  ctx: z.RefinementCtx,
  hashPath: (string | number)[],
): void {
  if (bodyBytes === 0 && bodyHash !== EMPTY_BODY_SHA256) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'bodyBytes === 0 requires SHA-256 of empty string',
      path: hashPath,
    });
  }
  if (bodyBytes > 0 && bodyHash === EMPTY_BODY_SHA256) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'bodyBytes > 0 cannot use SHA-256 of empty string',
      path: hashPath,
    });
  }
}

export const SignalSkeletonSchema = z
  .object({
    signalId: SignalIdSchema,
    source: NonEmptyStringSchema,
    sourceId: NonEmptyStringSchema,
    channel: SignalChannelSchema,
    sender: SignalSenderSchema,
    sentAt: TimestampSchema,
    refs: SignalRefsSchema,
    contentType: SignalContentTypeSchema,
    bodyHash: Sha256HexSchema,
    bodyBytes: NonNegIntSchema,
    attachments: z.array(SignalAttachmentSchema).max(16).optional(),
  })
  .strict()
  .superRefine((skeleton, ctx) => {
    refineBodyHashBytes(skeleton.bodyHash, skeleton.bodyBytes, ctx, ['bodyHash']);
  });

export const SignalRevisePayloadSchema = z
  .object({
    signalId: SignalIdSchema,
    bodyHash: Sha256HexSchema,
    bodyBytes: NonNegIntSchema,
  })
  .strict()
  .superRefine((payload, ctx) => {
    refineBodyHashBytes(payload.bodyHash, payload.bodyBytes, ctx, ['bodyHash']);
  });

export const RejectionCodeSchema = z.enum([
  'invalid_payload',
  'not_found',
  'already_exists',
  'stale',
  'forbidden',
  'invalid_state',
  'invariant',
]);

export const RejectionSchema = z
  .object({
    code: RejectionCodeSchema,
    message: z.string(),
    details: plainDictSchema(z.unknown()).optional(),
  })
  .strict();

function cmdEnvelope<TType extends string, TPayload extends z.ZodTypeAny>(
  typeLiteral: TType,
  payloadSchema: TPayload,
) {
  return z
    .object({
      id: NonEmptyStringSchema,
      type: z.literal(typeLiteral),
      actor: ActorSchema,
      at: TimestampSchema,
      expectedRev: NonNegIntSchema.optional(),
      payload: payloadSchema,
    })
    .strict();
}

const BaseCommandSchema = z.discriminatedUnion('type', [
  cmdEnvelope('clock.tick', z.object({}).strict()),
  cmdEnvelope(
    'policy.apply',
    z
      .object({
        version: NonEmptyStringSchema,
        params: PolicyParamsSchema,
      })
      .strict(),
  ),
  cmdEnvelope(
    'party.register',
    z
      .object({
        partyId: PartyIdSchema,
        kind: PartyKindSchema,
        roles: uniqueArray(RoleSchema),
      })
      .strict(),
  ),
  cmdEnvelope(
    'party.setRoles',
    z
      .object({
        partyId: PartyIdSchema,
        roles: uniqueArray(RoleSchema),
      })
      .strict(),
  ),
  cmdEnvelope(
    'item.open',
    z
      .object({
        itemId: ItemIdSchema,
        title: NonEmptyStringSchema,
        responsible: PartyIdSchema.optional(),
        signals: uniqueArray(NonEmptyStringSchema).optional(),
        continues: ItemIdSchema.optional(),
      })
      .strict(),
  ),
  cmdEnvelope(
    'item.attachSignal',
    z
      .object({
        itemId: ItemIdSchema,
        signal: NonEmptyStringSchema,
      })
      .strict(),
  ),
  cmdEnvelope(
    'item.handOff',
    z
      .object({
        itemId: ItemIdSchema,
        to: PartyIdSchema,
        ackObligationId: ObligationIdSchema,
      })
      .strict(),
  ),
  cmdEnvelope('item.pin', z.object({ itemId: ItemIdSchema }).strict()),
  cmdEnvelope('item.unpin', z.object({ itemId: ItemIdSchema }).strict()),
  cmdEnvelope(
    'item.close',
    z
      .object({
        itemId: ItemIdSchema,
        reason: z.string().optional(),
        terminateOpen: z.boolean().optional(),
      })
      .strict(),
  ),
  cmdEnvelope('item.reopen', z.object({ itemId: ItemIdSchema }).strict()),
  cmdEnvelope(
    'item.stop',
    z
      .object({
        itemId: ItemIdSchema,
        reasonCode: StopReasonCodeSchema,
        causeSignalId: SignalIdSchema.optional(),
      })
      .strict(),
  ),
  cmdEnvelope('item.resume', z.object({ itemId: ItemIdSchema }).strict()),
  cmdEnvelope(
    'obligation.create',
    z
      .object({
        obligationId: ObligationIdSchema,
        itemId: ItemIdSchema,
        debtor: PartyIdSchema,
        creditor: PartyIdSchema,
        onBehalfOf: PartyIdSchema.optional(),
        owes: OwesSchema,
        parent: ObligationIdSchema.optional(),
        responseBudgetMs: DurationMsSchema.optional(),
        outcomeBudgetMs: DurationMsSchema.optional(),
        claimWindowMs: DurationMsSchema.optional(),
        ladder: LadderSchema.optional(),
      })
      .strict(),
  ),
  cmdEnvelope('obligation.acknowledge', z.object({ obligationId: ObligationIdSchema }).strict()),
  cmdEnvelope(
    'obligation.settle',
    z
      .object({
        obligationId: ObligationIdSchema,
        evidence: EvidenceSchema,
      })
      .strict(),
  ),
  cmdEnvelope(
    'obligation.claim',
    z
      .object({
        obligationId: ObligationIdSchema,
        source: z.enum(['debtor', 'inferred']),
        note: z.string().optional(),
      })
      .strict(),
  ),
  cmdEnvelope('obligation.confirm', z.object({ obligationId: ObligationIdSchema }).strict()),
  cmdEnvelope(
    'obligation.dispute',
    z
      .object({
        obligationId: ObligationIdSchema,
        reason: NonEmptyStringSchema,
        evidenceSignalId: SignalIdSchema.optional(),
      })
      .strict(),
  ),
  cmdEnvelope('obligation.withdraw', z.object({ obligationId: ObligationIdSchema }).strict()),
  cmdEnvelope(
    'obligation.drop',
    z
      .object({
        obligationId: ObligationIdSchema,
        reason: NonEmptyStringSchema,
      })
      .strict(),
  ),
  cmdEnvelope('obligation.terminate', z.object({ obligationId: ObligationIdSchema }).strict()),
  cmdEnvelope(
    'obligation.delegate',
    z
      .object({
        obligationId: ObligationIdSchema,
        to: PartyIdSchema,
        ackObligationId: ObligationIdSchema,
      })
      .strict(),
  ),
  cmdEnvelope(
    'obligation.assign',
    z
      .object({
        obligationId: ObligationIdSchema,
        to: PartyIdSchema,
      })
      .strict(),
  ),
  cmdEnvelope(
    'grant.issue',
    z
      .object({
        grantId: GrantIdSchema,
        kind: GrantKindSchema,
        effect: EffectSchema,
        scope: GrantScopeSchema,
        validFrom: TimestampSchema.optional(),
        validUntil: TimestampSchema.optional(),
        usesLeft: PosIntSchema.optional(),
        grantedBy: PartyIdSchema,
        origin: GrantOriginSchema,
      })
      .strict(),
  ),
  cmdEnvelope('grant.revoke', z.object({ grantId: GrantIdSchema }).strict()),
  cmdEnvelope('intent.judge', z.object({ intent: IntentSchema }).strict()),
  cmdEnvelope(
    'intent.judgeBatch',
    z
      .object({
        batchId: BoundedStringSchema,
        intents: z
          .array(IntentSchema)
          .min(1, 'Batch must contain at least 1 intent')
          .max(32, 'Batch must contain at most 32 intents'),
      })
      .strict(),
  ),
  cmdEnvelope('signal.record', z.object({ skeleton: SignalSkeletonSchema }).strict()),
  cmdEnvelope('signal.revise', SignalRevisePayloadSchema),
  cmdEnvelope(
    'signal.redact',
    z
      .object({
        signalId: SignalIdSchema,
        reason: SignalRedactReasonSchema,
      })
      .strict(),
  ),
  cmdEnvelope('signal.expireBodies', z.object({ before: TimestampSchema }).strict()),
  cmdEnvelope('signal.triage', SignalTriagePayloadSchema),
  cmdEnvelope(
    'delivery.plan',
    z
      .object({
        deliveryId: DeliveryIdSchema,
        targetParty: PartyIdSchema,
        itemId: ItemIdSchema.optional(),
        obligationIds: uniqueArray(ObligationIdSchema).optional(),
        signalIds: uniqueArray(SignalIdSchema).optional(),
        priority: DeliveryPrioritySchema,
        receiptRequired: z.boolean(),
      })
      .strict(),
  ),
  cmdEnvelope(
    'delivery.dispatch',
    z
      .object({
        deliveryId: DeliveryIdSchema,
        attempt: PosIntSchema,
        payloadHash: Sha256HexSchema,
        payloadBytes: NonNegIntSchema,
        mode: DeliveryModeSchema,
        hostSessionRef: NonEmptyStringSchema.optional(),
      })
      .strict(),
  ),
  cmdEnvelope(
    'delivery.start',
    z
      .object({
        deliveryId: DeliveryIdSchema,
        hostSessionRef: NonEmptyStringSchema,
        hostTurnRef: NonEmptyStringSchema.optional(),
        evidenceKind: DeliveryEvidenceKindSchema,
        inheritRulesAckFrom: DeliveryIdSchema.optional(),
      })
      .strict(),
  ),
  cmdEnvelope(
    'delivery.verify',
    z
      .object({
        deliveryId: DeliveryIdSchema,
        result: z.enum(['present', 'absent']),
        hostSessionRef: NonEmptyStringSchema.optional(),
        hostTurnRef: NonEmptyStringSchema.optional(),
        revertAttempt: z.boolean().optional(),
      })
      .strict(),
  ),
  cmdEnvelope(
    'delivery.report',
    z
      .object({
        deliveryId: DeliveryIdSchema,
        outcome: DeliveryReceiptOutcomeSchema,
        obligationIds: uniqueArray(ObligationIdSchema).optional(),
        signalIds: uniqueArray(SignalIdSchema).optional(),
        noteHash: Sha256HexSchema,
      })
      .strict(),
  ),
  cmdEnvelope(
    'delivery.ackRules',
    z
      .object({
        deliveryId: DeliveryIdSchema,
        state: z.enum(['read', 'stale']),
      })
      .strict(),
  ),
  cmdEnvelope(
    'delivery.finish',
    z
      .object({
        deliveryId: DeliveryIdSchema,
        finishKind: DeliveryFinishKindSchema,
      })
      .strict(),
  ),
  cmdEnvelope(
    'delivery.fail',
    z
      .object({
        deliveryId: DeliveryIdSchema,
        failCode: DeliveryFailCodeSchema,
      })
      .strict(),
  ),
  cmdEnvelope(
    'delivery.cancel',
    z
      .object({
        deliveryId: DeliveryIdSchema,
        reasonCode: DeliveryCancelReasonSchema,
      })
      .strict(),
  ),
  cmdEnvelope(
    'intent.attest',
    z
      .object({
        intent: IntentSchema,
        snapshotSeq: NonNegIntSchema,
        decision: z.enum(['allow', 'allow_report', 'deny']),
        offlineReason: OfflineAttestReasonSchema,
      })
      .strict(),
  ),
  cmdEnvelope(
    'session.bind',
    z
      .object({
        partyId: PartyIdSchema,
        hostKind: HostKindSchema,
        hostSessionRef: NonEmptyStringSchema,
        lifecycle: SessionLifecycleSchema,
        model: BoundedStringSchema.optional(),
        reminder: z.string().max(4096).optional(),
      })
      .strict(),
  ),
  cmdEnvelope(
    'session.close',
    z
      .object({
        hostSessionRef: NonEmptyStringSchema,
        reason: z.string().max(512).optional(),
      })
      .strict(),
  ),
]);

const CREATE_OR_NON_ENTITY_COMMANDS = new Set([
  'clock.tick',
  'policy.apply',
  'party.register',
  'item.open',
  'obligation.create',
  'grant.issue',
  'intent.judge',
  'intent.judgeBatch',
  'signal.record',
  'signal.expireBodies',
  'signal.triage',
  'delivery.plan',
  'intent.attest',
  'session.bind',
  'session.close',
]);

export const CommandSchema = BaseCommandSchema.superRefine((cmd, ctx) => {
  if (CREATE_OR_NON_ENTITY_COMMANDS.has(cmd.type)) {
    if (cmd.expectedRev !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `${cmd.type} must not specify expectedRev`,
        path: ['expectedRev'],
      });
    }
  } else if (
    (cmd.actor !== 'system' || cmd.type === 'signal.revise') &&
    cmd.expectedRev === undefined
  ) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message:
        cmd.type === 'signal.revise'
          ? 'signal.revise requires expectedRev'
          : `${cmd.type} by a party requires expectedRev`,
      path: ['expectedRev'],
    });
  }

  switch (cmd.type) {
    case 'party.register': {
      if (cmd.payload.kind === 'external' && cmd.payload.roles.length > 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'External parties cannot hold internal roles',
          path: ['payload', 'roles'],
        });
      }
      break;
    }
    case 'obligation.create': {
      if (cmd.payload.debtor === cmd.payload.creditor) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'debtor and creditor cannot be the same party',
          path: ['payload', 'creditor'],
        });
      }
      if (
        cmd.payload.onBehalfOf !== undefined &&
        (cmd.payload.onBehalfOf === cmd.payload.debtor ||
          cmd.payload.onBehalfOf === cmd.payload.creditor)
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'onBehalfOf must differ from debtor and creditor',
          path: ['payload', 'onBehalfOf'],
        });
      }
      break;
    }
    case 'grant.issue': {
      if (cmd.payload.kind === 'one_off') {
        if (cmd.payload.effect !== 'allow' && cmd.payload.effect !== 'allow_report') {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "One-off grant effect must be 'allow' or 'allow_report'",
            path: ['payload', 'effect'],
          });
        }
        if (cmd.payload.scope.itemId === undefined) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: 'One-off grant requires scope.itemId',
            path: ['payload', 'scope', 'itemId'],
          });
        }
        if (cmd.payload.usesLeft === undefined) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: 'One-off grant requires usesLeft >= 1',
            path: ['payload', 'usesLeft'],
          });
        }
      } else if (cmd.payload.usesLeft !== undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Standing grant must not specify usesLeft',
          path: ['payload', 'usesLeft'],
        });
      }
      if (
        cmd.payload.validFrom !== undefined &&
        cmd.payload.validUntil !== undefined &&
        cmd.payload.validFrom > cmd.payload.validUntil
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'validFrom must not exceed validUntil',
          path: ['payload', 'validUntil'],
        });
      }
      break;
    }
    case 'intent.judgeBatch': {
      const seenIds = new Set<string>();
      const first = cmd.payload.intents[0];
      for (let i = 0; i < cmd.payload.intents.length; i += 1) {
        const entry = cmd.payload.intents[i];
        if (entry === undefined) {
          continue;
        }
        if (seenIds.has(entry.intentId)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `Duplicate intentId '${entry.intentId}' in batch`,
            path: ['payload', 'intents', i, 'intentId'],
          });
        }
        seenIds.add(entry.intentId);
        if (first !== undefined && i > 0) {
          if (entry.actor !== first.actor) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message: 'All intents in a batch must share the same actor',
              path: ['payload', 'intents', i, 'actor'],
            });
          }
          if (entry.kind !== first.kind) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message: 'All intents in a batch must share the same kind',
              path: ['payload', 'intents', i, 'kind'],
            });
          }
          if (entry.enforcement !== first.enforcement) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message: 'All intents in a batch must share the same enforcement',
              path: ['payload', 'intents', i, 'enforcement'],
            });
          }
          if (
            entry.itemId !== first.itemId ||
            entry.itemIdProvenance !== first.itemIdProvenance
          ) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message: 'All intents in a batch must share the same itemId and itemIdProvenance',
              path: ['payload', 'intents', i, 'itemId'],
            });
          }
          if (
            entry.requester?.party !== first.requester?.party ||
            entry.requester?.provenance !== first.requester?.provenance
          ) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message: 'All intents in a batch must share the same requester',
              path: ['payload', 'intents', i, 'requester'],
            });
          }
          if (entry.deliveryId !== first.deliveryId) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message: 'All intents in a batch must share the same deliveryId',
              path: ['payload', 'intents', i, 'deliveryId'],
            });
          }
          if (entry.sessionRole !== first.sessionRole) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message: 'All intents in a batch must share the same sessionRole',
              path: ['payload', 'intents', i, 'sessionRole'],
            });
          }
        }
      }
      break;
    }
    default:
      break;
  }
});

export const PerTagDecisionEntrySchema = z
  .object({
    decision: EffectSchema,
    grants: z.array(GrantIdSchema),
  })
  .strict();

export const PerTagDecisionsSchema = z
  .object({
    destructive: PerTagDecisionEntrySchema.optional(),
    prod_write: PerTagDecisionEntrySchema.optional(),
    prod_sensitive_read: PerTagDecisionEntrySchema.optional(),
    spend: PerTagDecisionEntrySchema.optional(),
    owner_credential: PerTagDecisionEntrySchema.optional(),
    commit_for_owner: PerTagDecisionEntrySchema.optional(),
    info_leaves_org: PerTagDecisionEntrySchema.optional(),
    others_property: PerTagDecisionEntrySchema.optional(),
    mass_reach: PerTagDecisionEntrySchema.optional(),
  })
  .strict();

export const UncertainFieldSchema = z.enum(['resource', 'requester', 'itemId']);

export const AssumedValuesSchema = z
  .object({
    resource: NonEmptyStringSchema.nullable().optional(),
    requester: PartyIdSchema.nullable().optional(),
    itemId: ItemIdSchema.nullable().optional(),
  })
  .strict();

const ALL_UNCERTAIN_FIELDS: readonly ('resource' | 'requester' | 'itemId')[] = [
  'resource',
  'requester',
  'itemId',
];

function eventEnvelope<TType extends string, TPayload extends z.ZodTypeAny>(
  typeLiteral: TType,
  payloadSchema: TPayload,
) {
  return z
    .object({
      type: z.literal(typeLiteral),
      v: z.literal(1),
      at: TimestampSchema,
      causedBy: NonEmptyStringSchema,
      actor: ActorSchema,
      payload: payloadSchema,
    })
    .strict();
}

export const EventSchema = z.discriminatedUnion('type', [
  eventEnvelope('clock.ticked', z.object({}).strict()),
  eventEnvelope(
    'policy.applied',
    z
      .object({
        version: NonEmptyStringSchema,
        params: PolicyParamsSchema,
      })
      .strict(),
  ),
  eventEnvelope(
    'party.registered',
    z
      .object({
        partyId: PartyIdSchema,
        kind: PartyKindSchema,
        roles: z.array(RoleSchema),
      })
      .strict(),
  ),
  eventEnvelope(
    'party.rolesUpdated',
    z
      .object({
        partyId: PartyIdSchema,
        roles: z.array(RoleSchema),
      })
      .strict(),
  ),
  eventEnvelope(
    'item.opened',
    z
      .object({
        itemId: ItemIdSchema,
        title: NonEmptyStringSchema,
        responsible: PartyIdSchema,
        signals: z.array(NonEmptyStringSchema),
        continues: ItemIdSchema.optional(),
      })
      .strict(),
  ),
  eventEnvelope(
    'item.signalAttached',
    z
      .object({
        itemId: ItemIdSchema,
        signal: NonEmptyStringSchema,
      })
      .strict(),
  ),
  eventEnvelope(
    'item.handedOff',
    z
      .object({
        itemId: ItemIdSchema,
        from: PartyIdSchema,
        to: PartyIdSchema,
        ackObligationId: ObligationIdSchema,
      })
      .strict(),
  ),
  eventEnvelope('item.pinned', z.object({ itemId: ItemIdSchema }).strict()),
  eventEnvelope('item.unpinned', z.object({ itemId: ItemIdSchema }).strict()),
  eventEnvelope(
    'item.closed',
    z
      .object({
        itemId: ItemIdSchema,
        kind: z.enum(['explicit', 'auto']),
        reason: z.string().optional(),
      })
      .strict(),
  ),
  eventEnvelope('item.reopened', z.object({ itemId: ItemIdSchema }).strict()),
  eventEnvelope(
    'item.stopped',
    z
      .object({
        itemId: ItemIdSchema,
        reasonCode: StopReasonCodeSchema,
        causeSignalId: SignalIdSchema.optional(),
      })
      .strict(),
  ),
  eventEnvelope('item.resumed', z.object({ itemId: ItemIdSchema }).strict()),
  eventEnvelope(
    'obligation.created',
    z
      .object({
        obligationId: ObligationIdSchema,
        itemId: ItemIdSchema,
        debtor: PartyIdSchema,
        creditor: PartyIdSchema,
        onBehalfOf: PartyIdSchema.optional(),
        owes: OwesSchema,
        parent: ObligationIdSchema.optional(),
        responseBudgetMs: DurationMsSchema.optional(),
        outcomeBudgetMs: DurationMsSchema.optional(),
        claimWindowMs: DurationMsSchema,
        ladder: z.array(DunStepSchema),
      })
      .strict(),
  ),
  eventEnvelope('obligation.responded', z.object({ obligationId: ObligationIdSchema }).strict()),
  eventEnvelope(
    'obligation.claimed',
    z
      .object({
        obligationId: ObligationIdSchema,
        source: z.enum(['debtor', 'inferred']),
        note: z.string().optional(),
      })
      .strict(),
  ),
  eventEnvelope(
    'obligation.disputed',
    z
      .object({
        obligationId: ObligationIdSchema,
        reason: NonEmptyStringSchema,
        evidenceSignalId: SignalIdSchema.optional(),
      })
      .strict(),
  ),
  eventEnvelope(
    'obligation.delegated',
    z
      .object({
        obligationId: ObligationIdSchema,
        from: PartyIdSchema,
        to: PartyIdSchema,
        ackObligationId: ObligationIdSchema,
      })
      .strict(),
  ),
  eventEnvelope(
    'obligation.assigned',
    z
      .object({
        obligationId: ObligationIdSchema,
        from: PartyIdSchema,
        to: PartyIdSchema,
      })
      .strict(),
  ),
  eventEnvelope(
    'obligation.responseOverdue',
    z.object({ obligationId: ObligationIdSchema }).strict(),
  ),
  eventEnvelope(
    'obligation.dunned',
    z
      .object({
        obligationId: ObligationIdSchema,
        step: NonNegIntSchema,
        action: DunActionSchema,
        target: PartyIdSchema,
      })
      .strict(),
  ),
  eventEnvelope(
    'obligation.closed',
    z
      .object({
        obligationId: ObligationIdSchema,
        outcome: OutcomeSchema,
      })
      .strict(),
  ),
  eventEnvelope(
    'grant.issued',
    z
      .object({
        grantId: GrantIdSchema,
        kind: GrantKindSchema,
        effect: EffectSchema,
        scope: GrantScopeSchema,
        validFrom: TimestampSchema.optional(),
        validUntil: TimestampSchema.optional(),
        usesLeft: PosIntSchema.optional(),
        grantedBy: PartyIdSchema,
        origin: GrantOriginSchema,
      })
      .strict(),
  ),
  eventEnvelope('grant.revoked', z.object({ grantId: GrantIdSchema }).strict()),
  eventEnvelope(
    'grant.used',
    z
      .object({
        grantId: GrantIdSchema,
        intentId: IntentIdSchema,
        usesLeft: NonNegIntSchema,
      })
      .strict(),
  ),
  eventEnvelope(
    'intent.judged',
    z
      .object({
        intentId: IntentIdSchema,
        intent: IntentSchema.optional(),
        batch: IntentBatchMetaSchema.optional(),
        decision: EffectSchema,
        perTag: PerTagDecisionsSchema,
        appliedGrants: z.array(GrantIdSchema),
        uncertain: uniqueArray(UncertainFieldSchema),
        assumed: AssumedValuesSchema,
        consumedGrants: z.array(GrantIdSchema),
        policyVersion: NonEmptyStringSchema,
        denyReason: IntentDenyReasonSchema.optional(),
      })
      .strict()
      .superRefine((p, ctx) => {
        const uncertainSet = new Set<'resource' | 'requester' | 'itemId'>(p.uncertain);
        for (const field of ALL_UNCERTAIN_FIELDS) {
          const hasAssumed =
            field === 'resource'
              ? p.assumed.resource !== undefined
              : field === 'requester'
                ? p.assumed.requester !== undefined
                : p.assumed.itemId !== undefined;
          if (uncertainSet.has(field) && !hasAssumed) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message: `Uncertain field '${field}' must appear in assumed`,
              path: ['assumed', field],
            });
          }
          if (!uncertainSet.has(field) && hasAssumed) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message: `Certain field '${field}' must not appear in assumed`,
              path: ['assumed', field],
            });
          }
        }
      }),
  ),
  eventEnvelope('signal.recorded', z.object({ skeleton: SignalSkeletonSchema }).strict()),
  eventEnvelope('signal.revised', SignalRevisePayloadSchema),
  eventEnvelope(
    'signal.redacted',
    z
      .object({
        signalId: SignalIdSchema,
        reason: SignalRedactReasonSchema,
      })
      .strict(),
  ),
  eventEnvelope('signal.bodiesExpired', z.object({ before: TimestampSchema }).strict()),
  eventEnvelope('signal.triaged', SignalTriagePayloadSchema),
  eventEnvelope(
    'delivery.planned',
    z
      .object({
        deliveryId: DeliveryIdSchema,
        targetParty: PartyIdSchema,
        itemId: ItemIdSchema.optional(),
        obligationIds: z.array(ObligationIdSchema),
        signalIds: z.array(SignalIdSchema),
        priority: DeliveryPrioritySchema,
        receiptRequired: z.boolean(),
      })
      .strict(),
  ),
  eventEnvelope(
    'delivery.dispatched',
    z
      .object({
        deliveryId: DeliveryIdSchema,
        attempt: PosIntSchema,
        payloadHash: Sha256HexSchema,
        payloadBytes: NonNegIntSchema,
        mode: DeliveryModeSchema,
        hostSessionRef: NonEmptyStringSchema.optional(),
      })
      .strict(),
  ),
  eventEnvelope(
    'delivery.started',
    z
      .object({
        deliveryId: DeliveryIdSchema,
        hostSessionRef: NonEmptyStringSchema,
        hostTurnRef: NonEmptyStringSchema.optional(),
        evidenceKind: DeliveryEvidenceKindSchema,
        rulesAckVersion: NonEmptyStringSchema.optional(),
      })
      .strict(),
  ),
  eventEnvelope(
    'delivery.verified',
    z
      .object({
        deliveryId: DeliveryIdSchema,
        result: z.enum(['present', 'absent']),
        hostSessionRef: NonEmptyStringSchema.optional(),
        revertAttempt: z.boolean().optional(),
      })
      .strict(),
  ),
  eventEnvelope(
    'delivery.reported',
    z
      .object({
        deliveryId: DeliveryIdSchema,
        outcome: DeliveryReceiptOutcomeSchema,
        obligationIds: z.array(ObligationIdSchema),
        signalIds: z.array(SignalIdSchema),
        noteHash: Sha256HexSchema,
      })
      .strict(),
  ),
  eventEnvelope(
    'delivery.rulesAckUpdated',
    z
      .object({
        deliveryId: DeliveryIdSchema,
        state: z.enum(['read', 'stale']),
        rulesAckVersion: NonEmptyStringSchema.optional(),
        hostSessionRef: NonEmptyStringSchema.optional(),
      })
      .strict(),
  ),
  eventEnvelope(
    'delivery.finished',
    z
      .object({
        deliveryId: DeliveryIdSchema,
        finishKind: DeliveryFinishKindSchema,
      })
      .strict(),
  ),
  eventEnvelope(
    'delivery.failed',
    z
      .object({
        deliveryId: DeliveryIdSchema,
        failCode: DeliveryFailCodeSchema,
      })
      .strict(),
  ),
  eventEnvelope(
    'delivery.cancelled',
    z
      .object({
        deliveryId: DeliveryIdSchema,
        reasonCode: DeliveryCancelReasonSchema,
      })
      .strict(),
  ),
  eventEnvelope(
    'intent.attested',
    z
      .object({
        intentId: IntentIdSchema,
        intent: IntentSchema,
        snapshotSeq: NonNegIntSchema,
        decision: z.enum(['allow', 'allow_report', 'deny']),
        offlineReason: OfflineAttestReasonSchema,
        policyVersion: NonEmptyStringSchema,
      })
      .strict(),
  ),
  eventEnvelope(
    'session.bound',
    z
      .object({
        partyId: PartyIdSchema,
        hostKind: HostKindSchema,
        hostSessionRef: NonEmptyStringSchema,
        lifecycle: SessionLifecycleSchema,
        model: BoundedStringSchema.optional(),
        reminder: z.string().max(4096).optional(),
      })
      .strict(),
  ),
  eventEnvelope(
    'session.closed',
    z
      .object({
        hostSessionRef: NonEmptyStringSchema,
        reason: z.string().max(512).optional(),
      })
      .strict(),
  ),
]);

export const PartySchema = z
  .object({
    id: PartyIdSchema,
    rev: PosIntSchema,
    kind: PartyKindSchema,
    roles: z.array(RoleSchema),
    registeredAt: TimestampSchema,
  })
  .strict();

export const ItemClosureSchema = z
  .object({
    kind: z.enum(['explicit', 'auto']),
    at: TimestampSchema,
    by: ActorSchema,
  })
  .strict();

export const ItemStopSchema = z
  .object({
    at: TimestampSchema,
    by: ActorSchema,
    reasonCode: StopReasonCodeSchema,
    causeSignalId: SignalIdSchema.optional(),
  })
  .strict();

export const ItemSchema = z
  .object({
    id: ItemIdSchema,
    title: NonEmptyStringSchema,
    rev: PosIntSchema,
    status: z.enum(['open', 'closed']),
    closure: ItemClosureSchema.optional(),
    stop: ItemStopSchema.optional(),
    pinned: z.boolean(),
    responsible: PartyIdSchema,
    openedBy: ActorSchema,
    openedAt: TimestampSchema,
    lastActivityAt: TimestampSchema,
    signals: z.array(NonEmptyStringSchema),
    continues: ItemIdSchema.optional(),
  })
  .strict();

export const ObligationSchema = z
  .object({
    id: ObligationIdSchema,
    itemId: ItemIdSchema,
    rev: PosIntSchema,
    debtor: PartyIdSchema,
    creditor: PartyIdSchema,
    onBehalfOf: PartyIdSchema.optional(),
    owes: OwesSchema,
    parent: ObligationIdSchema.optional(),
    status: z.enum(['open', 'claimed', 'closed']),
    outcome: OutcomeSchema.optional(),
    responseBudgetMs: DurationMsSchema.optional(),
    outcomeBudgetMs: DurationMsSchema.optional(),
    claimWindowMs: DurationMsSchema,
    ladder: z.array(DunStepSchema),
    createdAt: TimestampSchema,
    respondedAt: TimestampSchema.optional(),
    claimedAt: TimestampSchema.optional(),
    claimSource: z.enum(['debtor', 'inferred']).optional(),
    elapsedActiveMs: DurationMsSchema,
    stopwatchRunningSince: TimestampSchema.nullable(),
    responseOverdue: z.boolean(),
    dunnedSteps: NonNegIntSchema,
    lastDunnedAt: TimestampSchema.optional(),
  })
  .strict();

export const GrantSchema = z
  .object({
    id: GrantIdSchema,
    rev: PosIntSchema,
    kind: GrantKindSchema,
    effect: EffectSchema,
    scope: GrantScopeSchema,
    validFrom: TimestampSchema.optional(),
    validUntil: TimestampSchema.optional(),
    usesLeft: NonNegIntSchema.optional(),
    grantedBy: PartyIdSchema,
    origin: GrantOriginSchema,
    revoked: z.boolean(),
  })
  .strict();

export const SignalStateSchema = z
  .object({
    rev: PosIntSchema,
    redacted: z.boolean(),
    sentAt: TimestampSchema,
    bodyHash: Sha256HexSchema,
    triagedAtRev: PosIntSchema.optional(),
    source: NonEmptyStringSchema.optional(),
    sourceId: NonEmptyStringSchema.optional(),
    channel: SignalChannelSchema.optional(),
    sender: SignalSenderSchema.optional(),
    contentType: SignalContentTypeSchema.optional(),
    attachments: z.array(SignalAttachmentSchema).max(16).optional(),
  })
  .strict();

export const DeliveryReceiptSchema = z
  .object({
    outcome: DeliveryReceiptOutcomeSchema,
    obligationIds: uniqueArray(ObligationIdSchema),
    signalIds: uniqueArray(SignalIdSchema),
    noteHash: Sha256HexSchema,
    reportedAt: TimestampSchema,
  })
  .strict();

export const DeliverySchema = z
  .object({
    id: DeliveryIdSchema,
    rev: PosIntSchema,
    targetParty: PartyIdSchema,
    itemId: ItemIdSchema.optional(),
    obligationIds: uniqueArray(ObligationIdSchema),
    signalIds: uniqueArray(SignalIdSchema),
    priority: DeliveryPrioritySchema,
    receiptRequired: z.boolean(),
    status: DeliveryStatusSchema,
    attempt: NonNegIntSchema,
    mode: DeliveryModeSchema.optional(),
    payloadHash: Sha256HexSchema.optional(),
    payloadBytes: NonNegIntSchema.optional(),
    hostSessionRef: NonEmptyStringSchema.optional(),
    hostTurnRef: NonEmptyStringSchema.optional(),
    rulesAckVersion: NonEmptyStringSchema.optional(),
    receipt: DeliveryReceiptSchema.optional(),
    finishKind: DeliveryFinishKindSchema.optional(),
    failCode: DeliveryFailCodeSchema.optional(),
    cancelReason: DeliveryCancelReasonSchema.optional(),
    createdAt: TimestampSchema,
    updatedAt: TimestampSchema,
  })
  .strict();

export const SessionBindingSchema = z
  .object({
    hostSessionRef: NonEmptyStringSchema,
    partyId: PartyIdSchema,
    hostKind: HostKindSchema,
    lifecycle: SessionLifecycleSchema,
    status: z.enum(['open', 'closed']),
    model: BoundedStringSchema.optional(),
    reminder: z.string().max(4096).optional(),
    boundAt: TimestampSchema,
    closedAt: TimestampSchema.optional(),
    closeReason: z.string().max(512).optional(),
    rev: PosIntSchema,
  })
  .strict();

export const StateSchema = z
  .object({
    policy: PolicyStateSchema.nullable(),
    lastTickAt: TimestampSchema.nullable(),
    parties: idMapSchema(PartySchema),
    items: idMapSchema(ItemSchema),
    obligations: idMapSchema(ObligationSchema),
    grants: idMapSchema(GrantSchema),
    signals: idMapSchema(SignalStateSchema),
    deliveries: idMapSchema(DeliverySchema),
    sessions: idMapSchema(SessionBindingSchema),
    bodiesExpiredBefore: TimestampSchema.nullable(),
  })
  .strict();

export const DecisionSchema = z.discriminatedUnion('ok', [
  z
    .object({
      ok: z.literal(true),
      events: z.array(EventSchema),
    })
    .strict(),
  z
    .object({
      ok: z.literal(false),
      rejection: RejectionSchema,
    })
    .strict(),
]);

export const ItemProgressSchema = z
  .object({
    phase: z.enum(['active', 'quiescent', 'closed']),
    waitingOn: z.array(PartyIdSchema),
    openObligations: z.array(ObligationIdSchema),
  })
  .strict();

export const CompletionBasisSchema = z
  .enum(['verified', 'confirmed', 'defaulted'])
  .nullable();

export type PartyId = z.infer<typeof PartyIdSchema>;
export type Actor = z.infer<typeof ActorSchema>;
export type ItemId = z.infer<typeof ItemIdSchema>;
export type ObligationId = z.infer<typeof ObligationIdSchema>;
export type GrantId = z.infer<typeof GrantIdSchema>;
export type IntentId = z.infer<typeof IntentIdSchema>;
export type SignalId = z.infer<typeof SignalIdSchema>;
export type SignalChannelKind = z.infer<typeof SignalChannelKindSchema>;
export type SignalSenderKind = z.infer<typeof SignalSenderKindSchema>;
export type SignalContentType = z.infer<typeof SignalContentTypeSchema>;
export type SignalRedactReason = z.infer<typeof SignalRedactReasonSchema>;
export type SignalChannel = z.infer<typeof SignalChannelSchema>;
export type SignalSender = z.infer<typeof SignalSenderSchema>;
export type SignalRefs = z.infer<typeof SignalRefsSchema>;
export type SignalSkeleton = z.infer<typeof SignalSkeletonSchema>;
export type SignalState = z.infer<typeof SignalStateSchema>;
export type TriageDisposition = z.infer<typeof TriageDispositionSchema>;
export type TriageFacts = z.infer<typeof TriageFactsSchema>;
export type SignalTriagePayload = z.infer<typeof SignalTriagePayloadSchema>;
export type IntentBatchMeta = z.infer<typeof IntentBatchMetaSchema>;
export type Role = z.infer<typeof RoleSchema>;
export type PartyKind = z.infer<typeof PartyKindSchema>;
export type Owes = z.infer<typeof OwesSchema>;
export type Evidence = z.infer<typeof EvidenceSchema>;
export type DunAction = z.infer<typeof DunActionSchema>;
export type DunStep = z.infer<typeof DunStepSchema>;
export type Outcome = z.infer<typeof OutcomeSchema>;
export type RiskTag = z.infer<typeof RiskTagSchema>;
export type Effect = z.infer<typeof EffectSchema>;
export type Provenance = z.infer<typeof ProvenanceSchema>;
export type GrantScope = z.infer<typeof GrantScopeSchema>;
export type IntentTag = z.infer<typeof IntentTagSchema>;
export type IntentResource = z.infer<typeof IntentResourceSchema>;
export type IntentRequester = z.infer<typeof IntentRequesterSchema>;
export type Intent = z.infer<typeof IntentSchema>;
export type PolicyParams = z.infer<typeof PolicyParamsSchema>;
export type PolicyState = z.infer<typeof PolicyStateSchema>;
export type RejectionCode = z.infer<typeof RejectionCodeSchema>;
export type Rejection = z.infer<typeof RejectionSchema>;
export type Command = z.infer<typeof CommandSchema>;
export type Event = z.infer<typeof EventSchema>;
export type PerTagDecisionEntry = z.infer<typeof PerTagDecisionEntrySchema>;
export type PerTagDecisions = z.infer<typeof PerTagDecisionsSchema>;
export type UncertainField = z.infer<typeof UncertainFieldSchema>;
export type AssumedValues = z.infer<typeof AssumedValuesSchema>;
export type Party = z.infer<typeof PartySchema>;
export type Item = z.infer<typeof ItemSchema>;
export type Obligation = z.infer<typeof ObligationSchema>;
export type Grant = z.infer<typeof GrantSchema>;
export type State = z.infer<typeof StateSchema>;
export type Decision = z.infer<typeof DecisionSchema>;
export type ItemProgress = z.infer<typeof ItemProgressSchema>;
export type CompletionBasis = z.infer<typeof CompletionBasisSchema>;
export type DeliveryId = z.infer<typeof DeliveryIdSchema>;
export type StopReasonCode = z.infer<typeof StopReasonCodeSchema>;
export type ItemStop = z.infer<typeof ItemStopSchema>;
export type DeliveryPriority = z.infer<typeof DeliveryPrioritySchema>;
export type DeliveryStatus = z.infer<typeof DeliveryStatusSchema>;
export type DeliveryMode = z.infer<typeof DeliveryModeSchema>;
export type DeliveryEvidenceKind = z.infer<typeof DeliveryEvidenceKindSchema>;
export type DeliveryReceiptOutcome = z.infer<typeof DeliveryReceiptOutcomeSchema>;
export type DeliveryReceipt = z.infer<typeof DeliveryReceiptSchema>;
export type DeliveryFinishKind = z.infer<typeof DeliveryFinishKindSchema>;
export type DeliveryFailCode = z.infer<typeof DeliveryFailCodeSchema>;
export type DeliveryCancelReason = z.infer<typeof DeliveryCancelReasonSchema>;
export type Delivery = z.infer<typeof DeliverySchema>;
export type SessionRole = z.infer<typeof SessionRoleSchema>;
export type HostKind = z.infer<typeof HostKindSchema>;
export type SessionLifecycle = z.infer<typeof SessionLifecycleSchema>;
export type SignalDmPeer = z.infer<typeof SignalDmPeerSchema>;
export type SignalAttachment = z.infer<typeof SignalAttachmentSchema>;
export type SessionBinding = z.infer<typeof SessionBindingSchema>;
export type HardDenyReason = z.infer<typeof HardDenyReasonSchema>;
export type IntentDenyReason = z.infer<typeof IntentDenyReasonSchema>;
export type OfflineAttestReason = z.infer<typeof OfflineAttestReasonSchema>;
