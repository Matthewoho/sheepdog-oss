import { checkActorExists, checkExpectedRev, ok, reject } from './helpers.js';
import { getById, hasId } from './records.js';
import type { Command, Decision, SignalId, SignalSkeleton, State } from './schemas.js';

function cloneSkeleton(s: SignalSkeleton): SignalSkeleton {
  return {
    signalId: s.signalId,
    source: s.source,
    sourceId: s.sourceId,
    channel: { id: s.channel.id, kind: s.channel.kind },
    sender: {
      ref: s.sender.ref,
      kind: s.sender.kind,
      ...(s.sender.org !== undefined ? { org: s.sender.org } : {}),
    },
    sentAt: s.sentAt,
    refs: {
      ...(s.refs.replyTo !== undefined ? { replyTo: s.refs.replyTo } : {}),
      ...(s.refs.thread !== undefined ? { thread: s.refs.thread } : {}),
      ...(s.refs.root !== undefined ? { root: s.refs.root } : {}),
      mentions: [...s.refs.mentions],
    },
    contentType: s.contentType,
    bodyHash: s.bodyHash,
    bodyBytes: s.bodyBytes,
  };
}

export function handleSignalRecord(
  state: State,
  cmd: Extract<Command, { type: 'signal.record' }>,
): Decision {
  const actorMissing = checkActorExists(state, cmd.actor);
  if (actorMissing !== null) {
    return { ok: false, rejection: actorMissing };
  }
  if (cmd.actor !== 'system') {
    return reject('forbidden', "Only 'system' may record signals");
  }
  const { skeleton } = cmd.payload;
  if (hasId(state.signals, skeleton.signalId)) {
    return reject('already_exists', `Signal '${skeleton.signalId}' already exists`, {
      signalId: skeleton.signalId,
    });
  }
  return ok([
    {
      type: 'signal.recorded',
      v: 1,
      at: cmd.at,
      causedBy: cmd.id,
      actor: cmd.actor,
      payload: {
        skeleton: cloneSkeleton(skeleton),
      },
    },
  ]);
}

export function handleSignalRevise(
  state: State,
  cmd: Extract<Command, { type: 'signal.revise' }>,
): Decision {
  const actorMissing = checkActorExists(state, cmd.actor);
  if (actorMissing !== null) {
    return { ok: false, rejection: actorMissing };
  }
  if (cmd.actor !== 'system') {
    return reject('forbidden', "Only 'system' may revise signals");
  }
  const sig = getById(state.signals, cmd.payload.signalId);
  if (sig === undefined) {
    return reject('not_found', `Signal '${cmd.payload.signalId}' does not exist`, {
      signalId: cmd.payload.signalId,
    });
  }
  if (cmd.expectedRev === undefined) {
    return reject('invalid_payload', 'signal.revise requires expectedRev', {
      signalId: cmd.payload.signalId,
    });
  }
  const stale = checkExpectedRev(cmd.expectedRev, sig.rev, `Signal '${cmd.payload.signalId}'`);
  if (stale !== null) {
    return { ok: false, rejection: stale };
  }
  if (sig.redacted) {
    return reject('invalid_state', `Signal '${cmd.payload.signalId}' is redacted`);
  }
  if (sig.bodyHash === cmd.payload.bodyHash) {
    return reject('invalid_state', `Signal '${cmd.payload.signalId}' bodyHash is unchanged`);
  }
  return ok([
    {
      type: 'signal.revised',
      v: 1,
      at: cmd.at,
      causedBy: cmd.id,
      actor: cmd.actor,
      payload: {
        signalId: cmd.payload.signalId,
        bodyHash: cmd.payload.bodyHash,
        bodyBytes: cmd.payload.bodyBytes,
      },
    },
  ]);
}

export function handleSignalRedact(
  state: State,
  cmd: Extract<Command, { type: 'signal.redact' }>,
): Decision {
  const actorMissing = checkActorExists(state, cmd.actor);
  if (actorMissing !== null) {
    return { ok: false, rejection: actorMissing };
  }
  if (cmd.actor !== 'system') {
    return reject('forbidden', "Only 'system' may redact signals");
  }
  const sig = getById(state.signals, cmd.payload.signalId);
  if (sig === undefined) {
    return reject('not_found', `Signal '${cmd.payload.signalId}' does not exist`, {
      signalId: cmd.payload.signalId,
    });
  }
  const stale = checkExpectedRev(cmd.expectedRev, sig.rev, `Signal '${cmd.payload.signalId}'`);
  if (stale !== null) {
    return { ok: false, rejection: stale };
  }
  if (sig.redacted) {
    return reject('invalid_state', `Signal '${cmd.payload.signalId}' is already redacted`);
  }
  return ok([
    {
      type: 'signal.redacted',
      v: 1,
      at: cmd.at,
      causedBy: cmd.id,
      actor: cmd.actor,
      payload: {
        signalId: cmd.payload.signalId,
        reason: cmd.payload.reason,
      },
    },
  ]);
}

export function handleSignalExpireBodies(
  state: State,
  cmd: Extract<Command, { type: 'signal.expireBodies' }>,
): Decision {
  const actorMissing = checkActorExists(state, cmd.actor);
  if (actorMissing !== null) {
    return { ok: false, rejection: actorMissing };
  }
  if (cmd.actor !== 'system') {
    return reject('forbidden', "Only 'system' may expire signal bodies");
  }
  const { before } = cmd.payload;
  if (state.bodiesExpiredBefore !== null && before < state.bodiesExpiredBefore) {
    return reject(
      'invalid_state',
      `signal.expireBodies before (${String(before)}) is earlier than current bodiesExpiredBefore (${String(state.bodiesExpiredBefore)})`,
      { before, bodiesExpiredBefore: state.bodiesExpiredBefore },
    );
  }
  if (state.bodiesExpiredBefore !== null && before === state.bodiesExpiredBefore) {
    return ok([]);
  }
  return ok([
    {
      type: 'signal.bodiesExpired',
      v: 1,
      at: cmd.at,
      causedBy: cmd.id,
      actor: cmd.actor,
      payload: { before },
    },
  ]);
}

export function isSignalBodyAvailable(state: State, signalId: SignalId): boolean {
  const sig = getById(state.signals, signalId);
  if (sig === undefined || sig.redacted) {
    return false;
  }
  if (state.bodiesExpiredBefore !== null && sig.sentAt < state.bodiesExpiredBefore) {
    return false;
  }
  return true;
}
