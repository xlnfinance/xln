import { getP2P } from '../../../../runtime';
import { hostedAccountAckDisposition, readHostedAccountAck } from '../../../../runtime/mempool/hosted-account-ack';
import { getRuntimeCommandReadiness } from '../../../../runtime/replica/lifecycle';
import type { RuntimeReplica } from '../../../../runtime/types';
import { runOrderId } from '../../../../scenarios/usdc-poc/journey/context';
import { hostedSettlementAckPending } from '../ack';
import { crossJAccountReadiness } from '../cross-j/accounts';
import { readCrossJStatus } from '../cross-j/status';
import { prepareHostedJPrefix } from '../j-prefix/prepare';
import { payoutStage } from '../payout/authority';
import { readPayoutContext, readPayoutRoute } from '../payout/context';
import { readPayoutProgress } from '../payout/status';
import type { Session } from '../session';
import type { HostedJourneyTerms } from './authorization';
import {
  journeyLegView, readAuthorizedJourneyTargets, readHostedJourneyHubCommits, readJourneyTargets,
  type HostedJourneyOperator, type JourneyViewLeg,
} from './market';
import { readJourneySourceReceipts } from './source-receipts';

const accountProgress = async (env: RuntimeReplica, leg: JourneyViewLeg, requireTariff: boolean) => {
  const account = leg.replica.state.accounts.get(leg.hubEntityId);
  const ackPending = hostedSettlementAckPending(leg.replica, leg.hubEntityId) || env.runtimeMempool.entityInputs.some(
    input =>
      input.entityId === leg.entityId &&
      Boolean(input.from) &&
      readHostedAccountAck(env, input)?.input.fromEntityId === leg.hubEntityId &&
      hostedAccountAckDisposition(env, input) === 'pending',
  );
  const userIsLeft = leg.entityId < leg.hubEntityId;
  const tariff = account?.state.rebalanceFeePolicies?.get(leg.token.tokenId)?.[userIsLeft ? 'right' : 'left'];
  const outboundPending = env.pendingNetworkOutputs?.some(output => output.entityTxs?.some(tx =>
    tx.type === 'accountInput' && tx.data.fromEntityId === leg.entityId && tx.data.toEntityId === leg.hubEntityId)) ?? false;
  const routeReady = Boolean((await getP2P(env)?.getLocalProfilesForEntities([leg.entityId]))?.length);
  return {
    ackPending,
    outboundPending,
    routeReady,
    status: !account
      ? 'open'
      : account.currentHeight === 0 ||
          !account.counterpartyFrameHanko ||
          account.pendingFrame ||
          (requireTariff && !tariff) ||
          ackPending
        ? 'opening'
        : 'ready',
  };
};

const targetsView = async (env: RuntimeReplica, runId: string, source: JourneyViewLeg, target: JourneyViewLeg, targetCredit: bigint | null) => {
  const [sourceAccount, targetAccount] = await Promise.all([accountProgress(env, source, false), accountProgress(env, target, true)]);
  return {
    runId, source: journeyLegView(source), target: journeyLegView(target), targetCredit,
    accounts: { source: sourceAccount, target: targetAccount },
  };
};

export const readTargetsView = async (env: RuntimeReplica, wallet: string, runId: string, operator: HostedJourneyOperator) => {
  const { source, target, targetCredit } = await readJourneyTargets(env, wallet, operator);
  return targetsView(env, runId, source, target, targetCredit);
};

type Progress = NonNullable<Awaited<ReturnType<typeof readPayoutProgress>>>;

const savedPayoutStep = (progress: Progress) => {
  if (progress.withdrawal) return 'withdrawal-mined';
  if (progress.withdrawalHash) return 'withdrawal-committed';
  if (progress.settlementPending || progress.awaitingWire) return 'withdrawal-prepared';
  if (progress.cover?.certified) return 'cover-certified';
  if (progress.cover) return 'cover-mined';
  return progress.requested ? 'cover-requested' : 'cross-j-settled';
};

// An ACK signed against the old base would freeze the only validator's vote
// just as its own settlement event becomes due. Certify the incoming range
// before asking for an ordinary target frame. The Account ACK stays queued.
export const awaitingTargetObservation = (
  requested: boolean, coverBlock: number | undefined, withdrawalHash: string | undefined | null,
  withdrawalBlock: number | undefined, certifiedThrough: number,
): boolean => {
  if (withdrawalHash) return withdrawalBlock === undefined || certifiedThrough < withdrawalBlock;
  return requested && (coverBlock === undefined || certifiedThrough < coverBlock);
};

type Prefix = ReturnType<typeof prepareHostedJPrefix>;
type Targets = Awaited<ReturnType<typeof targetsView>>;
const nextPayoutAction = (progress: Progress, targets: Targets, prefixes: readonly [Prefix, Prefix], authorized: boolean, ready: boolean) => {
  const [source, target] = prefixes;
  const { source: sourceAccount, target: targetAccount } = targets.accounts;
  if (sourceAccount.outboundPending && !sourceAccount.routeReady) return 'publish-source-route';
  if (targetAccount.outboundPending && !targetAccount.routeReady) return 'publish-target-route';
  if (progress.complete && !sourceAccount.ackPending && !targetAccount.ackPending &&
      !sourceAccount.outboundPending && !targetAccount.outboundPending) return 'complete';
  if (source.pending || source.pendingJEvent || targets.accounts.source.ackPending) return 'certify-source';
  if (target.pending || target.pendingJEvent) return 'certify-target';
  if (awaitingTargetObservation(progress.requested, progress.cover?.blockNumber, progress.withdrawalHash,
    progress.withdrawal?.blockNumber, target.certifiedThroughHeight)) return 'wait';
  if (targetAccount.ackPending) return 'certify-target';
  const stage = payoutStage(progress);
  if (!ready || !stage || (stage === 'withdrawal' && progress.settlementPending && !progress.awaitingWire)) return 'wait';
  return authorized ? stage : 'authorize-payout';
};

export const readHostedJourneyView = async (
  env: RuntimeReplica, wallet: string, runId: string, operator: HostedJourneyOperator, session: Session,
  bound: HostedJourneyTerms | undefined,
) => {
  const settled = readPayoutRoute(env, wallet, runId);
  const context = settled && await readPayoutContext(settled);
  const signedTargets = !context && bound && bound.expiresAt > Date.now()
    ? readAuthorizedJourneyTargets(env, wallet, bound) : undefined;
  const { source, target, targetCredit } = context
    ? { ...context, targetCredit: context.route.target.amount }
    : signedTargets ?? await readJourneyTargets(env, wallet, operator);
  const orderId = runOrderId(source.entityId, runId);
  const [progress, targets, { r2c, approval }] = await Promise.all([
    context ? readPayoutProgress(env, wallet, context) : null, targetsView(env, runId, source, target, targetCredit),
    readJourneySourceReceipts(env, wallet, runId, source),
  ]);
  const cross = settled && progress && progress.requested
    ? { runId, status: 'settled', route: settled.route, remaining: settled.remaining }
    : await readCrossJStatus(env, runId, orderId, source.replica, target.replica, (_env, legs) => readHostedJourneyHubCommits(operator, legs));
  const prefixes = [
    prepareHostedJPrefix(env, wallet, runId, session, { entityId: source.entityId }),
    prepareHostedJPrefix(env, wallet, runId, session, { entityId: target.entityId }),
  ] as const;
  const authStatus = bound ? (Date.now() < bound.expiresAt ? 'authorized' : 'expired') : 'required';
  const withdrawal = progress?.withdrawal ?? null;
  const cover = progress?.cover ?? null;
  const nextAction = cross.status === 'settled' && progress ? nextPayoutAction(progress, targets, prefixes, authStatus === 'authorized', getRuntimeCommandReadiness(env).ready) : 'wait';
  return {
    runId, runtimeId: env.runtimeId, runtimeHeight: env.state.height, targets,
    cross: { ...cross, ...crossJAccountReadiness(env, cross.route) },
    r2c, prefixes, savedStep: nextAction === 'complete' ? 'complete' : cross.status === 'settled' && progress ? savedPayoutStep(progress) : r2c.receipt ? 'r2c' : r2c.deposit ? 'deposit' : approval ? 'approval' : 'accounts',
    nextAction, authorization: { status: authStatus, expiresAt: bound?.expiresAt ?? null },
    withdrawalAction: !progress || withdrawal || progress.withdrawalHash ? null :
      progress.awaitingWire ? 'transaction' : !progress.settlementPending && cover?.certified ? 'prepare' : null,
    withdrawalHash: progress?.withdrawalHash ?? null,
    receipts: { approval, deposit: r2c.deposit, r2c: r2c.receipt, cover, withdrawal },
    payoutPlan: cover?.certified ? { recipient: wallet, amount: cover.amount,
      entityNonce: (await target.adapter.getEntityNonce(target.entityId)) + (withdrawal ? 0n : 1n) } : null,
    payout: nextAction === 'complete' && withdrawal ? { recipient: wallet, amount: withdrawal.amount, balanceIncrease: withdrawal.balanceIncrease } : null,
  };
};
