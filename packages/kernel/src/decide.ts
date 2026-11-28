import { handleClockTick } from './clock.js';
import {
  handleDeliveryAckRules,
  handleDeliveryCancel,
  handleDeliveryDispatch,
  handleDeliveryFail,
  handleDeliveryFinish,
  handleDeliveryPlan,
  handleDeliveryReport,
  handleDeliveryStart,
  handleDeliveryVerify,
} from './delivery.js';
import {
  handleGrantIssue,
  handleGrantRevoke,
  handleIntentAttest,
  handleIntentJudge,
  handleIntentJudgeBatch,
} from './grant-intent.js';
import { assertNever, reject } from './helpers.js';
import {
  handleItemAttachSignal,
  handleItemClose,
  handleItemHandOff,
  handleItemOpen,
  handleItemPin,
  handleItemReopen,
  handleItemResume,
  handleItemStop,
  handleItemUnpin,
} from './item.js';
import {
  handleObligationAcknowledge,
  handleObligationAssign,
  handleObligationClaim,
  handleObligationConfirm,
  handleObligationCreate,
  handleObligationDelegate,
  handleObligationDispute,
  handleObligationDrop,
  handleObligationSettle,
  handleObligationTerminate,
  handleObligationWithdraw,
} from './obligation.js';
import {
  handlePartyRegister,
  handlePartySetRoles,
  handlePolicyApply,
} from './party-policy.js';
import { handleSessionBind, handleSessionClose } from './session.js';
import {
  handleSignalExpireBodies,
  handleSignalRecord,
  handleSignalRedact,
  handleSignalRevise,
  handleSignalTriage,
} from './signal.js';
import { CommandSchema, type Command, type Decision, type State } from './schemas.js';

export function decide(state: State, command: Command): Decision {
  const parsed = CommandSchema.safeParse(command);
  if (!parsed.success) {
    return reject('invalid_payload', 'Command failed schema validation', {
      issues: parsed.error.issues,
    });
  }

  const cmd = parsed.data;

  if (cmd.type === 'policy.apply') {
    return handlePolicyApply(state, cmd);
  }
  if (cmd.type === 'party.register') {
    return handlePartyRegister(state, cmd);
  }
  if (cmd.type === 'party.setRoles') {
    return handlePartySetRoles(state, cmd);
  }
  if (cmd.type === 'signal.record') {
    return handleSignalRecord(state, cmd);
  }
  if (cmd.type === 'signal.revise') {
    return handleSignalRevise(state, cmd);
  }
  if (cmd.type === 'signal.redact') {
    return handleSignalRedact(state, cmd);
  }
  if (cmd.type === 'signal.expireBodies') {
    return handleSignalExpireBodies(state, cmd);
  }

  const policy = state.policy;
  if (policy === null) {
    return reject(
      'invalid_state',
      `Cannot execute '${cmd.type}' before a policy has been applied`,
    );
  }

  switch (cmd.type) {
    case 'clock.tick':
      return handleClockTick(state, policy, cmd);

    case 'item.open':
      return handleItemOpen(state, cmd);

    case 'item.attachSignal':
      return handleItemAttachSignal(state, cmd);

    case 'item.handOff':
      return handleItemHandOff(state, policy, cmd);

    case 'item.pin':
      return handleItemPin(state, cmd);

    case 'item.unpin':
      return handleItemUnpin(state, cmd);

    case 'item.close':
      return handleItemClose(state, cmd);

    case 'item.reopen':
      return handleItemReopen(state, policy, cmd);

    case 'item.stop':
      return handleItemStop(state, cmd);

    case 'item.resume':
      return handleItemResume(state, cmd);

    case 'obligation.create':
      return handleObligationCreate(state, policy, cmd);

    case 'obligation.acknowledge':
      return handleObligationAcknowledge(state, cmd);

    case 'obligation.settle':
      return handleObligationSettle(state, cmd);

    case 'obligation.claim':
      return handleObligationClaim(state, cmd);

    case 'obligation.confirm':
      return handleObligationConfirm(state, cmd);

    case 'obligation.dispute':
      return handleObligationDispute(state, cmd);

    case 'obligation.withdraw':
      return handleObligationWithdraw(state, cmd);

    case 'obligation.drop':
      return handleObligationDrop(state, cmd);

    case 'obligation.terminate':
      return handleObligationTerminate(state, cmd);

    case 'obligation.delegate':
      return handleObligationDelegate(state, policy, cmd);

    case 'obligation.assign':
      return handleObligationAssign(state, cmd);

    case 'grant.issue':
      return handleGrantIssue(state, cmd);

    case 'grant.revoke':
      return handleGrantRevoke(state, cmd);

    case 'intent.judge':
      return handleIntentJudge(state, policy, cmd);

    case 'intent.judgeBatch':
      return handleIntentJudgeBatch(state, policy, cmd);

    case 'signal.triage':
      return handleSignalTriage(state, policy, cmd);

    case 'delivery.plan':
      return handleDeliveryPlan(state, cmd);

    case 'delivery.dispatch':
      return handleDeliveryDispatch(state, cmd);

    case 'delivery.start':
      return handleDeliveryStart(state, policy, cmd);

    case 'delivery.verify':
      return handleDeliveryVerify(state, cmd);

    case 'delivery.report':
      return handleDeliveryReport(state, cmd);

    case 'delivery.ackRules':
      return handleDeliveryAckRules(state, policy, cmd);

    case 'delivery.finish':
      return handleDeliveryFinish(state, cmd);

    case 'delivery.fail':
      return handleDeliveryFail(state, cmd);

    case 'delivery.cancel':
      return handleDeliveryCancel(state, cmd);

    case 'intent.attest':
      return handleIntentAttest(state, policy, cmd);

    case 'session.bind':
      return handleSessionBind(state, cmd);

    case 'session.close':
      return handleSessionClose(state, cmd);

    default:
      return assertNever(cmd);
  }
}
