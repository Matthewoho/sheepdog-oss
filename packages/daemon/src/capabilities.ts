import { parsePrincipal } from '@sheepdog/client/protocol';
import { getSignal, type State } from '@sheepdog/kernel';
import { isReservedInternalPrincipal } from './tokens.js';

export const PLATFORM_SIGNAL_SOURCES: ReadonlySet<string> = new Set([
  'slack',
  'lark',
  'telegram',
  'web',
]);

/** Internal sources allowed for `system:orchestrator` (explicitly EXCLUDING `internal:control`!). */
export const ORCHESTRATOR_INTERNAL_SOURCES: ReadonlySet<string> = new Set([
  'internal:loop',
  'internal:tell',
  'internal:lamb',
  'internal:watch',
  'internal:audit',
]);

const CHANNEL_ALLOWED_METHODS: ReadonlySet<string> = new Set([
  'hello',
  'health',
  'command.result',
  'events.read',
  'signal.ingest',
  'signal.get',
  'query.state',
  'query.item',
  'query.obligation',
  'query.duty',
  'outbox.openEpoch',
  'outbox.claim',
  'outbox.ack',
  'outbox.fail',
  'outbox.markShadowSuppressed',
  'outbox.inspect',
  'outbox.resolveAmbiguous',
  'audience.upsert',
  'audience.invalidate',
  'action.execute',
  'web.registerEndpoint',
  'web.redeemBootstrapCode',
  'submit',
]);

const CHANNEL_ALLOWED_COMMANDS: ReadonlySet<string> = new Set([
  'signal.record',
  'signal.revise',
  'signal.redact',
]);

const ORCHESTRATOR_ALLOWED_METHODS: ReadonlySet<string> = new Set([
  'hello',
  'health',
  'command.result',
  'events.read',
  'query.state',
  'query.item',
  'query.obligation',
  'query.duty',
  'signal.ingest',
  'signal.get',
  'signal.body',
  'gate.toolCall',
  'notice.submit',
  'outbox.list',
  'outbox.inspect',
  'outbox.resolveAmbiguous',
  'token.mintEphemeralLamb',
  'submit',
]);

const ORCHESTRATOR_ALLOWED_COMMANDS: ReadonlySet<string> = new Set([
  'signal.record',
  'signal.triage',
  'party.register',
  'item.open',
  'item.attachSignal',
  'item.handOff',
  'item.pin',
  'item.unpin',
  'item.reopen',
  'item.stop',
  'item.resume',
  'item.close',
  'obligation.create',
  'obligation.acknowledge',
  'obligation.settle',
  'obligation.claim',
  'obligation.confirm',
  'obligation.dispute',
  'obligation.withdraw',
  'obligation.drop',
  'obligation.terminate',
  'obligation.delegate',
  'obligation.assign',
  'delivery.plan',
  'delivery.dispatch',
  'delivery.start',
  'delivery.verify',
  'delivery.finish',
  'delivery.fail',
  'delivery.cancel',
  'session.bind',
  'session.close',
]);

const CLI_ALLOWED_METHODS: ReadonlySet<string> = new Set([
  'hello',
  'health',
  'events.read',
  'query.state',
  'query.item',
  'query.obligation',
  'query.duty',
  'signal.get',
  'signal.body',
  'outbox.list',
  'outbox.inspect',
  'control.submit',
  'web.issueBootstrapLink',
]);

const HOST_ALLOWED_METHODS: ReadonlySet<string> = new Set([
  'hello',
  'health',
  'gate.toolCall',
  'gate.stop',
  'gate.receipt',
  'gate.ackRules',
  'gate.obligationUpdate',
  'say.submit',
  'query.context',
  'query.signalBody',
  'query.duty',
  'control.submit',
]);

const INTAKE_ALLOWED_METHODS: ReadonlySet<string> = new Set([
  'hello',
  'health',
  'command.result',
  'events.read',
  'signal.ingest',
  'signal.get',
  'signal.body',
  'query.state',
  'submit',
]);

const INTAKE_ALLOWED_COMMANDS: ReadonlySet<string> = new Set([
  'signal.record',
  'signal.revise',
  'signal.redact',
]);

const LAMB_ALLOWED_METHODS: ReadonlySet<string> = new Set([
  'hello',
  'health',
  'query.context',
  'query.signalBody',
  'gate.toolCall',
  'gate.stop',
  'gate.receipt',
  'control.submit',
]);

const PARTY_ALLOWED_METHODS: ReadonlySet<string> = new Set([
  'hello',
  'health',
  'command.result',
  'events.read',
  'query.item',
  'query.obligation',
  'query.context',
  'query.signalBody',
  'query.duty',
  'gate.toolCall',
  'gate.stop',
  'gate.receipt',
  'gate.ackRules',
  'gate.obligationUpdate',
  'say.submit',
  'control.submit',
  'outbox.resolveAmbiguous',
  'action.execute',
  'submit',
]);

export function isLambPartyId(partyId: string): boolean {
  return partyId.startsWith('lamb_');
}

export function isHostSystemPrincipal(principal: string): boolean {
  return principal === 'system:host-antigravity' || principal === 'system:host-codex';
}

function matchesExplicitCapability(
  capabilities: readonly string[],
  kind: 'method' | 'cmd',
  name: string,
): boolean {
  const exact = `${kind}:${name}`;
  const wildcardAll = `${kind}:*`;
  const dotIdx = name.indexOf('.');
  const prefixWildcard = dotIdx > 0 ? `${kind}:${name.slice(0, dotIdx)}.*` : null;
  for (const cap of capabilities) {
    if (cap === exact || cap === wildcardAll || (prefixWildcard !== null && cap === prefixWildcard)) {
      return true;
    }
  }
  return false;
}

/**
 * Default-deny whitelist check for RPC methods (Spec 007 I-007-1 / P0-A).
 * ANY unlisted `system:*` principal is unconditionally denied (`false`).
 */
export function isMethodAuthorizedForPrincipal(
  principal: string,
  method: string,
  explicitCapabilities?: readonly string[],
): boolean {
  if (isReservedInternalPrincipal(principal)) {
    return false;
  }
  const parsed = parsePrincipal(principal);

  if (parsed.kind === 'system') {
    let allowed = false;
    switch (parsed.name) {
      case 'admin':
        allowed = true;
        break;
      case 'orchestrator':
        allowed = ORCHESTRATOR_ALLOWED_METHODS.has(method);
        break;
      case 'channel':
        allowed = CHANNEL_ALLOWED_METHODS.has(method);
        break;
      case 'cli':
        allowed = CLI_ALLOWED_METHODS.has(method);
        break;
      case 'host-antigravity':
      case 'host-codex':
        allowed = HOST_ALLOWED_METHODS.has(method);
        break;
      case 'intake':
        allowed = INTAKE_ALLOWED_METHODS.has(method);
        break;
      default:
        // Default-deny ALL unknown system:* principals!
        return false;
    }
    if (!allowed) {
      return false;
    }
    if (explicitCapabilities !== undefined) {
      return matchesExplicitCapability(explicitCapabilities, 'method', method);
    }
    return true;
  }

  // party:* principals
  if (isLambPartyId(parsed.partyId)) {
    if (!LAMB_ALLOWED_METHODS.has(method)) {
      return false;
    }
    if (explicitCapabilities !== undefined) {
      return matchesExplicitCapability(explicitCapabilities, 'method', method);
    }
    return true;
  }

  if (!PARTY_ALLOWED_METHODS.has(method)) {
    return false;
  }
  if (explicitCapabilities !== undefined) {
    return matchesExplicitCapability(explicitCapabilities, 'method', method);
  }
  return true;
}

/**
 * Default-deny single choke point enforced inside `executeAndPersistCommand` and `submitBatchInternal`
 * for ALL three command ingress paths: IPC `submit`/`signal.ingest`, offline `<dataDir>/queue/`, and internal calls.
 */
export function isCommandAuthorizedForPrincipal(
  principal: string,
  commandType: string,
  explicitCapabilities?: readonly string[],
  isInternalCall = false,
): boolean {
  if (isReservedInternalPrincipal(principal)) {
    return isInternalCall;
  }
  const parsed = parsePrincipal(principal);

  if (parsed.kind === 'system') {
    let allowed = false;
    switch (parsed.name) {
      case 'admin':
        allowed = true;
        break;
      case 'orchestrator':
        allowed = ORCHESTRATOR_ALLOWED_COMMANDS.has(commandType);
        break;
      case 'channel':
        allowed = CHANNEL_ALLOWED_COMMANDS.has(commandType);
        break;
      case 'intake':
        allowed = INTAKE_ALLOWED_COMMANDS.has(commandType);
        break;
      case 'cli':
      case 'host-antigravity':
      case 'host-codex':
        // CLI and host adapters NEVER call direct kernel `submit`; all writes go through `control.submit` / `gate.*`!
        return false;
      default:
        // Default-deny ALL unknown system:* principals!
        return false;
    }
    if (!allowed) {
      return false;
    }
    if (explicitCapabilities !== undefined) {
      return matchesExplicitCapability(explicitCapabilities, 'cmd', commandType);
    }
    return true;
  }

  // party:lamb_* NEVER submits direct kernel commands!
  if (isLambPartyId(parsed.partyId)) {
    return false;
  }

  if (explicitCapabilities !== undefined) {
    return matchesExplicitCapability(explicitCapabilities, 'cmd', commandType);
  }
  return true;
}

export type PayloadAuthCheckResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string };

function isPlainObj(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/**
 * Payload-level authorization invariants enforced at the command ingress choke point (Spec 007 I-007-1 & I-007-2):
 * - `system:orchestrator`:
 *   - `party.register` MUST have `roles: []` (cannot mint owner/triage roles!).
 *   - `signal.record` MUST use `source ∈ ORCHESTRATOR_INTERNAL_SOURCES` (NEVER platform sources or `internal:control`).
 * - `system:channel`:
 *   - `signal.record` MUST use `source ∈ PLATFORM_SIGNAL_SOURCES` (`slack|lark|telegram|web`).
 *   - `signal.revise` / `signal.redact` MUST target a signal whose source ∈ PLATFORM_SIGNAL_SOURCES.
 * - `system:intake`:
 *   - `signal.record` MUST NOT use `internal:*` sources.
 */
export function validateCommandPayloadForPrincipal(
  principal: string,
  commandType: string,
  payload: unknown,
  state: State,
  isInternalCall = false,
): PayloadAuthCheckResult {
  if (isReservedInternalPrincipal(principal) && isInternalCall) {
    return { ok: true };
  }
  const parsed = parsePrincipal(principal);
  if (parsed.kind !== 'system') {
    return { ok: true };
  }

  if (parsed.name === 'orchestrator') {
    if (commandType === 'party.register') {
      if (!isPlainObj(payload)) {
        return { ok: false, reason: 'party.register payload must be an object' };
      }
      const roles = Object.hasOwn(payload, 'roles') ? payload.roles : undefined;
      if (roles !== undefined && (!Array.isArray(roles) || roles.length > 0)) {
        return {
          ok: false,
          reason: "Principal 'system:orchestrator' may only register parties with empty roles []",
        };
      }
    } else if (commandType === 'signal.record') {
      if (!isPlainObj(payload) || !isPlainObj(payload.skeleton)) {
        return { ok: false, reason: 'signal.record payload.skeleton must be an object' };
      }
      const source = Object.hasOwn(payload.skeleton, 'source')
        ? payload.skeleton.source
        : undefined;
      if (typeof source !== 'string' || !ORCHESTRATOR_INTERNAL_SOURCES.has(source)) {
        return {
          ok: false,
          reason: `Principal 'system:orchestrator' may only ingest internal signal sources (${Array.from(ORCHESTRATOR_INTERNAL_SOURCES).join(', ')}), got '${String(source)}'`,
        };
      }
    }
    return { ok: true };
  }

  if (parsed.name === 'channel') {
    if (commandType === 'signal.record') {
      if (!isPlainObj(payload) || !isPlainObj(payload.skeleton)) {
        return { ok: false, reason: 'signal.record payload.skeleton must be an object' };
      }
      const source = Object.hasOwn(payload.skeleton, 'source')
        ? payload.skeleton.source
        : undefined;
      if (typeof source !== 'string' || !PLATFORM_SIGNAL_SOURCES.has(source)) {
        return {
          ok: false,
          reason: `Principal 'system:channel' may only ingest platform sources (${Array.from(PLATFORM_SIGNAL_SOURCES).join(', ')}), got '${String(source)}'`,
        };
      }
    } else if (commandType === 'signal.revise' || commandType === 'signal.redact') {
      if (!isPlainObj(payload) || typeof payload.signalId !== 'string') {
        return { ok: false, reason: `${commandType} payload.signalId must be a string` };
      }
      const existing = getSignal(state, payload.signalId);
      if (
        existing !== undefined &&
        existing.source !== undefined &&
        !PLATFORM_SIGNAL_SOURCES.has(existing.source)
      ) {
        return {
          ok: false,
          reason: `Principal 'system:channel' cannot modify non-platform signal '${payload.signalId}' (source='${existing.source}')`,
        };
      }
    }
    return { ok: true };
  }

  if (parsed.name === 'intake' && commandType === 'signal.record') {
    if (isPlainObj(payload) && isPlainObj(payload.skeleton)) {
      const source = Object.hasOwn(payload.skeleton, 'source')
        ? payload.skeleton.source
        : undefined;
      if (typeof source === 'string' && source.startsWith('internal:')) {
        return {
          ok: false,
          reason: `Principal 'system:intake' cannot ingest internal signal source '${source}'`,
        };
      }
    }
  }

  return { ok: true };
}
