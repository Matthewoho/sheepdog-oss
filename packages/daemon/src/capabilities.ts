import { parsePrincipal } from '@sheepdog/client/protocol';
import { isReservedInternalPrincipal } from './tokens.js';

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
  'outbox.openEpoch',
  'outbox.claim',
  'outbox.ack',
  'outbox.fail',
  'outbox.markShadowSuppressed',
  'outbox.inspect',
  'outbox.resolveAmbiguous',
  'audience.upsert',
  'action.execute',
  'submit',
]);

const CHANNEL_ALLOWED_COMMANDS: ReadonlySet<string> = new Set([
  'signal.record',
  'signal.revise',
  'signal.redact',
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

const DELIVERY_ALLOWED_COMMAND_PREFIXES: readonly string[] = [
  'delivery.',
  'item.',
  'obligation.',
];

const DELIVERY_ALLOWED_EXACT_COMMANDS: ReadonlySet<string> = new Set([
  'signal.triage',
]);

const SPEC006_CHANNEL_CONTROL_METHODS: ReadonlySet<string> = new Set([
  'outbox.openEpoch',
  'outbox.claim',
  'outbox.ack',
  'outbox.fail',
  'outbox.markShadowSuppressed',
  'outbox.inspect',
  'outbox.resolveAmbiguous',
  'audience.upsert',
  'action.execute',
]);

const SPEC006_CONTROL_SYSTEM_NAMES: ReadonlySet<string> = new Set([
  'channel',
  'admin',
  'cli',
]);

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
 * Checks whether `principal` (with optional explicit token `capabilities`) may invoke RPC `method`.
 * Enforced at the IPC request router before dispatching built-in or extension methods.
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
    if (parsed.name === 'channel' && !CHANNEL_ALLOWED_METHODS.has(method)) {
      return false;
    }
    if (parsed.name === 'intake' && !INTAKE_ALLOWED_METHODS.has(method)) {
      return false;
    }
    if (
      SPEC006_CHANNEL_CONTROL_METHODS.has(method) &&
      !SPEC006_CONTROL_SYSTEM_NAMES.has(parsed.name)
    ) {
      return false;
    }
  }
  if (explicitCapabilities !== undefined) {
    return matchesExplicitCapability(explicitCapabilities, 'method', method);
  }
  return true;
}

/**
 * Single choke point enforced inside `executeAndPersistCommand` for ALL three command ingress paths:
 * IPC `submit` / `signal.ingest`, offline `<dataDir>/queue/` disk drain, and internal extension commits.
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
    if (parsed.name === 'channel') {
      if (!CHANNEL_ALLOWED_COMMANDS.has(commandType)) {
        return false;
      }
    } else if (parsed.name === 'intake') {
      if (!INTAKE_ALLOWED_COMMANDS.has(commandType)) {
        return false;
      }
    } else if (parsed.name === 'delivery') {
      const allowedByPrefix = DELIVERY_ALLOWED_COMMAND_PREFIXES.some((pfx) =>
        commandType.startsWith(pfx),
      );
      if (!allowedByPrefix && !DELIVERY_ALLOWED_EXACT_COMMANDS.has(commandType)) {
        return false;
      }
    }
  }
  if (explicitCapabilities !== undefined) {
    return matchesExplicitCapability(explicitCapabilities, 'cmd', commandType);
  }
  return true;
}
