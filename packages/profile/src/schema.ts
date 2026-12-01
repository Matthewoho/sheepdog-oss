import {
  BoundedStringSchema,
  DurationMsSchema,
  EffectSchema,
  GrantScopeSchema,
  LadderSchema,
  NonEmptyStringSchema,
  OwesSchema,
  PartyIdSchema,
  PartyKindSchema,
  PolicyParamsSchema,
  PosIntSchema,
  RiskTagSchema,
  RoleSchema,
  SignalChannelKindSchema,
  SignalSenderKindSchema,
  TimestampSchema,
} from '@sheepdog/kernel';
import { z } from 'zod';
import { canonicalStandingGrantKey } from './canonical.js';

export const RESERVED_ID_PREFIXES: readonly string[] = [
  'ext:',
  'pg:',
  'sig_item:',
  'sig_ob:',
  'triage:',
  'tri:',
  'prof:',
];

export const FORBIDDEN_KEY_NAMES = new Set(['__proto__', 'constructor', 'prototype']);

function hasReservedPrefix(id: string): boolean {
  return RESERVED_ID_PREFIXES.some((prefix) => id.startsWith(prefix));
}

export const UserPartyIdSchema = PartyIdSchema.refine(
  (s) => !hasReservedPrefix(s) && !FORBIDDEN_KEY_NAMES.has(s),
  'PartyId uses a reserved system prefix or forbidden key name',
);

export const RuleIdSchema = BoundedStringSchema.refine(
  (s) => !FORBIDDEN_KEY_NAMES.has(s),
  'Rule ID uses a forbidden key name',
);

function uniqueStringArray(itemSchema: z.ZodType<string>) {
  return z
    .array(itemSchema)
    .refine((arr) => new Set(arr).size === arr.length, 'Duplicate entries are not allowed');
}

export const SenderRefBindingSchema = z
  .object({
    source: BoundedStringSchema,
    ref: NonEmptyStringSchema,
  })
  .strict();

export const VipAuthorizationSchema = z
  .object({
    authorizedQuote: NonEmptyStringSchema,
    authorizedAt: BoundedStringSchema,
  })
  .strict();

export const PartyDefinitionSchema = z
  .object({
    id: UserPartyIdSchema,
    kind: PartyKindSchema,
    roles: z
      .array(RoleSchema)
      .refine((arr) => new Set(arr).size === arr.length, 'Duplicate roles are not allowed'),
    displayName: BoundedStringSchema,
    aliases: uniqueStringArray(BoundedStringSchema).optional(),
    senderRefs: z.array(SenderRefBindingSchema).optional(),
    org: BoundedStringSchema.optional(),
    vip: VipAuthorizationSchema.optional(),
    duty: z.string().max(4000).optional(),
    authority: z.string().max(4000).optional(),
    reminder: z.string().max(8000).optional(),
  })
  .strict()
  .superRefine((party, ctx) => {
    if (party.kind === 'external' && party.roles.length > 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'External parties cannot hold internal roles',
        path: ['roles'],
      });
    }
  });

export const ResourceEnvSchema = z.enum(['prod', 'stage', 'test', 'dev', 'local']);

export const ResourceDefinitionSchema = z
  .object({
    id: RuleIdSchema,
    aliases: uniqueStringArray(BoundedStringSchema).optional(),
    env: ResourceEnvSchema.optional(),
    pathPrefixes: uniqueStringArray(NonEmptyStringSchema).optional(),
    riskTags: z
      .array(RiskTagSchema)
      .refine((arr) => new Set(arr).size === arr.length, 'Duplicate riskTags')
      .optional(),
    description: z.string().max(512).optional(),
  })
  .strict();

export const ProtectedPathRuleSchema = z
  .object({
    id: RuleIdSchema,
    pathPatterns: uniqueStringArray(NonEmptyStringSchema).refine(
      (arr) => arr.length >= 1,
      'ProtectedPathRule requires at least one path pattern',
    ),
    tags: z
      .array(RiskTagSchema)
      .min(1, 'ProtectedPathRule requires at least one RiskTag')
      .refine((arr) => new Set(arr).size === arr.length, 'Duplicate riskTags'),
    appliesTo: z.enum(['read_and_write', 'write_only']),
  })
  .strict();

export const InertProgramRuleSchema = z
  .object({
    id: RuleIdSchema,
    program: BoundedStringSchema,
    subcommands: uniqueStringArray(BoundedStringSchema).optional(),
    disqualifyingFlags: uniqueStringArray(BoundedStringSchema).optional(),
    valueTakingShortFlags: uniqueStringArray(BoundedStringSchema).optional(),
    maxPositionals: z.number().int().min(0).optional(),
  })
  .strict();

export const ResourceExtractSpecSchema = z
  .object({
    flags: uniqueStringArray(BoundedStringSchema).optional(),
    envVars: uniqueStringArray(BoundedStringSchema).optional(),
    positionalIndex: z.number().int().min(0).optional(),
    requireExplicit: z.boolean().optional(),
  })
  .strict();

export const CommandRuleSchema = z
  .object({
    id: RuleIdSchema,
    program: BoundedStringSchema,
    subcommands: z.array(BoundedStringSchema).optional(),
    anySubcommand: uniqueStringArray(BoundedStringSchema).optional(),
    requiredFlags: uniqueStringArray(BoundedStringSchema).optional(),
    anyFlags: uniqueStringArray(BoundedStringSchema).optional(),
    argPrefixMatches: uniqueStringArray(BoundedStringSchema).optional(),
    valueTakingShortFlags: uniqueStringArray(BoundedStringSchema).optional(),
    valueTakingLongFlags: uniqueStringArray(BoundedStringSchema).optional(),
    sqlOptionFlags: uniqueStringArray(BoundedStringSchema).optional(),
    sqlFileFlags: uniqueStringArray(BoundedStringSchema).optional(),
    sqlKeywords: uniqueStringArray(BoundedStringSchema).optional(),
    tags: z
      .array(RiskTagSchema)
      .refine((arr) => new Set(arr).size === arr.length, 'Duplicate riskTags'),
    resourceExtract: ResourceExtractSpecSchema.optional(),
    note: z.string().max(512).optional(),
  })
  .strict();

export const TicketTemplateSchema = z
  .object({
    id: RuleIdSchema,
    prefix: BoundedStringSchema,
    separator: z.string().max(4).optional(),
    charset: z.enum(['digits', 'hex', 'alnum']),
    minLength: PosIntSchema.refine((n) => n <= 64, 'minLength must be <= 64'),
    maxLength: PosIntSchema.refine((n) => n <= 64, 'maxLength must be <= 64'),
    suffix: z.string().max(16).optional(),
    caseInsensitive: z.boolean().optional(),
  })
  .strict()
  .superRefine((tpl, ctx) => {
    if (tpl.minLength > tpl.maxLength) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'TicketTemplate minLength cannot exceed maxLength',
        path: ['maxLength'],
      });
    }
  });

export const InboundGuardRuleSchema = z
  .object({
    id: RuleIdSchema,
    literals: uniqueStringArray(NonEmptyStringSchema).refine(
      (arr) => arr.length >= 1,
      'InboundGuardRule requires at least one literal',
    ),
    action: z.enum(['tag', 'hold']),
    tag: BoundedStringSchema,
    reason: z.string().min(1).max(256),
  })
  .strict();

export const OwnerCommandRuleSchema = z
  .object({
    id: RuleIdSchema,
    triggers: uniqueStringArray(NonEmptyStringSchema).refine(
      (arr) => arr.length >= 1,
      'OwnerCommandRule requires at least one trigger',
    ),
    channelKinds: z
      .array(SignalChannelKindSchema)
      .refine((arr) => new Set(arr).size === arr.length, 'Duplicate channelKinds')
      .optional(),
    exactMatch: z.boolean(),
    commandName: BoundedStringSchema,
  })
  .strict();

export const TriageActionSchema = z.enum([
  'ignore',
  'inbox',
  'open_item',
  'deliver',
  'auto_reply',
  'hold',
]);

export const TriageRuleSchema = z
  .object({
    id: RuleIdSchema,
    channelKinds: z
      .array(SignalChannelKindSchema)
      .refine((arr) => new Set(arr).size === arr.length, 'Duplicate channelKinds')
      .optional(),
    channelIds: uniqueStringArray(NonEmptyStringSchema).optional(),
    senderKinds: z
      .array(SignalSenderKindSchema)
      .refine((arr) => new Set(arr).size === arr.length, 'Duplicate senderKinds')
      .optional(),
    senderPartyIds: uniqueStringArray(PartyIdSchema).optional(),
    vipOnly: z.boolean().optional(),
    requiresMention: z.boolean().optional(),
    mentionRefs: uniqueStringArray(NonEmptyStringSchema).optional(),
    keywords: uniqueStringArray(NonEmptyStringSchema).optional(),
    action: TriageActionSchema,
    targetPartyId: UserPartyIdSchema.optional(),
    owes: OwesSchema.optional(),
    responseBudgetMs: DurationMsSchema.optional(),
    outcomeBudgetMs: DurationMsSchema.optional(),
    claimWindowMs: DurationMsSchema.optional(),
    ladder: LadderSchema.optional(),
    autoReplyTemplate: z.string().min(1).max(1024).optional(),
  })
  .strict();

export const StandingGrantRuleSchema = z
  .object({
    id: RuleIdSchema,
    effect: EffectSchema,
    scope: GrantScopeSchema,
    validFrom: TimestampSchema.optional(),
    validUntil: TimestampSchema.optional(),
    grantedBy: UserPartyIdSchema.optional(),
    reason: z.string().max(512).optional(),
  })
  .strict()
  .superRefine((grant, ctx) => {
    if (
      grant.validFrom !== undefined &&
      grant.validUntil !== undefined &&
      grant.validFrom > grant.validUntil
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'validFrom must not exceed validUntil',
        path: ['validUntil'],
      });
    }
  });

export const PrecedentEntrySchema = z
  .object({
    id: RuleIdSchema,
    tags: z
      .array(RiskTagSchema)
      .refine((arr) => new Set(arr).size === arr.length, 'Duplicate tags')
      .optional(),
    resources: uniqueStringArray(BoundedStringSchema).optional(),
    parties: uniqueStringArray(PartyIdSchema).optional(),
    title: BoundedStringSchema,
    guidance: NonEmptyStringSchema,
    sourceRef: z.string().max(256).optional(),
  })
  .strict();

export const PhraseLintRuleSchema = z
  .object({
    id: RuleIdSchema,
    literals: uniqueStringArray(NonEmptyStringSchema).refine(
      (arr) => arr.length >= 1,
      'PhraseLintRule requires at least one literal',
    ),
    appliesTo: z
      .array(z.enum(['ask', 'report', 'reply']))
      .min(1)
      .refine((arr) => new Set(arr).size === arr.length, 'Duplicate appliesTo'),
    severity: z.enum(['reject', 'warn']),
    message: NonEmptyStringSchema,
    fixHint: NonEmptyStringSchema,
  })
  .strict();

export const CardContractsConfigSchema = z
  .object({
    requireActionableOptions: z.boolean(),
    minOptions: PosIntSchema.refine((n) => n >= 2 && n <= 10, 'minOptions must be between 2 and 10'),
    forbidAllRejectOptions: z.boolean(),
    requireRiskAndRollbackOnProdWrite: z.boolean(),
    requireFloorOnVip: z.boolean(),
    requireSummaryOverChars: PosIntSchema,
    maxFirstScreenChars: PosIntSchema,
  })
  .strict();

export const BotLoopGuardSchema = z
  .object({
    botSenderRefs: uniqueStringArray(NonEmptyStringSchema),
    maxConsecutiveReplies: PosIntSchema,
    windowMs: DurationMsSchema,
    cooldownMs: DurationMsSchema,
  })
  .strict();

export const CoalesceConfigSchema = z
  .object({
    postClickFollowupWindowMs: DurationMsSchema,
    enableSingleOpenObligationDm: z.boolean(),
  })
  .strict();

export const PersonaConfigSchema = z
  .object({
    assistantName: BoundedStringSchema,
    ownerPartyId: UserPartyIdSchema,
    triagePartyId: UserPartyIdSchema,
    commonPlaybook: z.string().max(32_000).optional(),
    vipPlaybook: z.string().max(12_000).optional(),
  })
  .strict();

export const LexiconConfigSchema = z
  .object({
    parties: z.array(PartyDefinitionSchema).min(1),
    resources: z.array(ResourceDefinitionSchema),
    protectedPaths: z.array(ProtectedPathRuleSchema),
    inertPrograms: z.array(InertProgramRuleSchema),
    commandRules: z.array(CommandRuleSchema),
    ticketTemplates: z.array(TicketTemplateSchema),
  })
  .strict();

export const RoutingConfigSchema = z
  .object({
    ignoredChannels: uniqueStringArray(NonEmptyStringSchema),
    selfBotSenderRefs: uniqueStringArray(NonEmptyStringSchema),
    selfBotSenders: z.array(SenderRefBindingSchema).optional(),
    botLoopGuard: BotLoopGuardSchema,
    coalesce: CoalesceConfigSchema,
    inboundGuards: z.array(InboundGuardRuleSchema),
    ownerCommands: z.array(OwnerCommandRuleSchema),
    triageRules: z.array(TriageRuleSchema),
  })
  .strict();

function assertUniqueRuleIds(
  items: readonly { readonly id: string }[],
  path: (string | number)[],
  ctx: z.RefinementCtx,
): void {
  const seen = new Set<string>();
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    if (item === undefined) continue;
    if (seen.has(item.id)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Duplicate rule id '${item.id}'`,
        path: [...path, i, 'id'],
      });
    }
    seen.add(item.id);
  }
}

export const ProfileInputSchema = z
  .object({
    schemaVersion: z.literal(1),
    extends: uniqueStringArray(NonEmptyStringSchema).optional(),
    persona: PersonaConfigSchema,
    kernelParams: PolicyParamsSchema,
    lexicon: LexiconConfigSchema,
    routing: RoutingConfigSchema,
    grants: z.array(StandingGrantRuleSchema),
    precedents: z.array(PrecedentEntrySchema),
    phraseLint: z.array(PhraseLintRuleSchema).optional(),
    cardContracts: CardContractsConfigSchema,
  })
  .strict()
  .superRefine((prof, ctx) => {
    assertUniqueRuleIds(prof.lexicon.parties, ['lexicon', 'parties'], ctx);
    assertUniqueRuleIds(prof.lexicon.resources, ['lexicon', 'resources'], ctx);
    assertUniqueRuleIds(prof.lexicon.protectedPaths, ['lexicon', 'protectedPaths'], ctx);
    assertUniqueRuleIds(prof.lexicon.inertPrograms, ['lexicon', 'inertPrograms'], ctx);
    assertUniqueRuleIds(prof.lexicon.commandRules, ['lexicon', 'commandRules'], ctx);
    assertUniqueRuleIds(prof.lexicon.ticketTemplates, ['lexicon', 'ticketTemplates'], ctx);
    assertUniqueRuleIds(prof.routing.inboundGuards, ['routing', 'inboundGuards'], ctx);
    assertUniqueRuleIds(prof.routing.ownerCommands, ['routing', 'ownerCommands'], ctx);
    assertUniqueRuleIds(prof.routing.triageRules, ['routing', 'triageRules'], ctx);
    assertUniqueRuleIds(prof.grants, ['grants'], ctx);
    assertUniqueRuleIds(prof.precedents, ['precedents'], ctx);
    if (prof.phraseLint !== undefined) {
      assertUniqueRuleIds(prof.phraseLint, ['phraseLint'], ctx);
    }

    const partyById = new Map<string, (typeof prof.lexicon.parties)[number]>();
    const senderRefOwners = new Map<string, string>();
    for (let i = 0; i < prof.lexicon.parties.length; i += 1) {
      const p = prof.lexicon.parties[i];
      if (p === undefined) continue;
      partyById.set(p.id, p);
      for (let j = 0; j < (p.senderRefs ?? []).length; j += 1) {
        const sr = p.senderRefs?.[j];
        if (sr === undefined) continue;
        const key = `${sr.source}\0${sr.ref}`;
        const prev = senderRefOwners.get(key);
        if (prev !== undefined) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `Sender ref (${sr.source}, ${sr.ref}) is already bound to party '${prev}'`,
            path: ['lexicon', 'parties', i, 'senderRefs', j],
          });
        } else {
          senderRefOwners.set(key, p.id);
        }
      }
    }

    const ownerParty = partyById.get(prof.persona.ownerPartyId);
    if (ownerParty === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `ownerPartyId '${prof.persona.ownerPartyId}' is not declared in lexicon.parties`,
        path: ['persona', 'ownerPartyId'],
      });
    } else if (ownerParty.kind === 'external' || !ownerParty.roles.includes('owner')) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `ownerPartyId '${prof.persona.ownerPartyId}' must be non-external and hold the 'owner' role`,
        path: ['persona', 'ownerPartyId'],
      });
    }

    const triageParty = partyById.get(prof.persona.triagePartyId);
    if (triageParty === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `triagePartyId '${prof.persona.triagePartyId}' is not declared in lexicon.parties`,
        path: ['persona', 'triagePartyId'],
      });
    } else if (triageParty.kind === 'external' || !triageParty.roles.includes('triage')) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `triagePartyId '${prof.persona.triagePartyId}' must be non-external and hold the 'triage' role`,
        path: ['persona', 'triagePartyId'],
      });
    }

    // Validate StandingGrantRule references & duplicate canonical content
    const seenGrantKeys = new Map<string, string>();
    for (let i = 0; i < prof.grants.length; i += 1) {
      const g = prof.grants[i];
      if (g === undefined) continue;
      const grantorId = g.grantedBy ?? prof.persona.ownerPartyId;
      const grantor = partyById.get(grantorId);
      if (grantor === undefined || !grantor.roles.includes('owner')) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Grant '${g.id}' grantedBy '${grantorId}' must be a declared party with role 'owner'`,
          path: ['grants', i, 'grantedBy'],
        });
      }
      for (const actorId of g.scope.actor ?? []) {
        if (!partyById.has(actorId)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `Grant '${g.id}' scope.actor '${actorId}' is not declared in lexicon.parties`,
            path: ['grants', i, 'scope', 'actor'],
          });
        }
      }
      for (const reqId of g.scope.requester ?? []) {
        if (!partyById.has(reqId)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `Grant '${g.id}' scope.requester '${reqId}' is not declared in lexicon.parties`,
            path: ['grants', i, 'scope', 'requester'],
          });
        }
      }
      const canonKey = canonicalStandingGrantKey({
        effect: g.effect,
        scope: g.scope,
        ...(g.validFrom !== undefined ? { validFrom: g.validFrom } : {}),
        ...(g.validUntil !== undefined ? { validUntil: g.validUntil } : {}),
        grantedBy: grantorId,
      });
      const existingRuleId = seenGrantKeys.get(canonKey);
      if (existingRuleId !== undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Grant '${g.id}' has identical canonical content to grant '${existingRuleId}'`,
          path: ['grants', i],
        });
      } else {
        seenGrantKeys.set(canonKey, g.id);
      }
    }

    // Validate TriageRule party references
    for (let i = 0; i < prof.routing.triageRules.length; i += 1) {
      const rule = prof.routing.triageRules[i];
      if (rule === undefined) continue;
      if (rule.targetPartyId !== undefined) {
        const tp = partyById.get(rule.targetPartyId);
        if (tp === undefined || tp.kind === 'external') {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `TriageRule '${rule.id}' targetPartyId '${rule.targetPartyId}' must be a declared non-external party`,
            path: ['routing', 'triageRules', i, 'targetPartyId'],
          });
        }
      }
      for (const step of rule.ladder ?? []) {
        if (step.to !== undefined && !partyById.has(step.to)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `TriageRule '${rule.id}' ladder.to '${step.to}' is not declared in lexicon.parties`,
            path: ['routing', 'triageRules', i, 'ladder'],
          });
        }
      }
    }

    // Validate PrecedentEntry party references
    for (let i = 0; i < prof.precedents.length; i += 1) {
      const entry = prof.precedents[i];
      if (entry === undefined) continue;
      for (const pid of entry.parties ?? []) {
        if (!partyById.has(pid)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `Precedent '${entry.id}' references undeclared party '${pid}'`,
            path: ['precedents', i, 'parties'],
          });
        }
      }
    }
  });

export const ProfilePackLayerSchema = z
  .object({
    schemaVersion: z.literal(1),
    disabledIds: z
      .object({
        parties: uniqueStringArray(RuleIdSchema).optional(),
        resources: uniqueStringArray(RuleIdSchema).optional(),
        inertPrograms: uniqueStringArray(RuleIdSchema).optional(),
        ticketTemplates: uniqueStringArray(RuleIdSchema).optional(),
        inboundGuards: uniqueStringArray(RuleIdSchema).optional(),
        ownerCommands: uniqueStringArray(RuleIdSchema).optional(),
        triageRules: uniqueStringArray(RuleIdSchema).optional(),
        grants: uniqueStringArray(RuleIdSchema).optional(),
        precedents: uniqueStringArray(RuleIdSchema).optional(),
        phraseLint: uniqueStringArray(RuleIdSchema).optional(),
      })
      .strict()
      .optional(),
    persona: PersonaConfigSchema.partial().strict().optional(),
    kernelParams: PolicyParamsSchema.optional(),
    lexicon: z
      .object({
        parties: z.array(PartyDefinitionSchema).optional(),
        resources: z.array(ResourceDefinitionSchema).optional(),
        protectedPaths: z.array(ProtectedPathRuleSchema).optional(),
        inertPrograms: z.array(InertProgramRuleSchema).optional(),
        commandRules: z.array(CommandRuleSchema).optional(),
        ticketTemplates: z.array(TicketTemplateSchema).optional(),
      })
      .strict()
      .optional(),
    routing: z
      .object({
        ignoredChannels: uniqueStringArray(NonEmptyStringSchema).optional(),
        selfBotSenderRefs: uniqueStringArray(NonEmptyStringSchema).optional(),
        selfBotSenders: z.array(SenderRefBindingSchema).optional(),
        botLoopGuard: BotLoopGuardSchema.optional(),
        coalesce: CoalesceConfigSchema.optional(),
        inboundGuards: z.array(InboundGuardRuleSchema).optional(),
        ownerCommands: z.array(OwnerCommandRuleSchema).optional(),
        triageRules: z.array(TriageRuleSchema).optional(),
      })
      .strict()
      .optional(),
    grants: z.array(StandingGrantRuleSchema).optional(),
    precedents: z.array(PrecedentEntrySchema).optional(),
    phraseLint: z.array(PhraseLintRuleSchema).optional(),
    cardContracts: CardContractsConfigSchema.optional(),
  })
  .strict();

export type PartyDefinition = z.infer<typeof PartyDefinitionSchema>;
export type ResourceDefinition = z.infer<typeof ResourceDefinitionSchema>;
export type ProtectedPathRule = z.infer<typeof ProtectedPathRuleSchema>;
export type InertProgramRule = z.infer<typeof InertProgramRuleSchema>;
export type ResourceExtractSpec = z.infer<typeof ResourceExtractSpecSchema>;
export type CommandRule = z.infer<typeof CommandRuleSchema>;
export type TicketTemplate = z.infer<typeof TicketTemplateSchema>;
export type InboundGuardRule = z.infer<typeof InboundGuardRuleSchema>;
export type OwnerCommandRule = z.infer<typeof OwnerCommandRuleSchema>;
export type TriageAction = z.infer<typeof TriageActionSchema>;
export type TriageRule = z.infer<typeof TriageRuleSchema>;
export type StandingGrantRule = z.infer<typeof StandingGrantRuleSchema>;
export type PrecedentEntry = z.infer<typeof PrecedentEntrySchema>;
export type PhraseLintRule = z.infer<typeof PhraseLintRuleSchema>;
export type CardContractsConfig = z.infer<typeof CardContractsConfigSchema>;
export type ProfileInput = z.infer<typeof ProfileInputSchema>;
export type ProfilePackLayer = z.infer<typeof ProfilePackLayerSchema>;
