import type { Transaction } from 'ethers';
import { Depository__factory } from '../../../../../jurisdictions/typechain-types';
import { decodeJBatch } from '../../../../jurisdiction/machine/batch';
import { encodeCanonicalConsensusBytes } from '../../../../protocol/serialization/binary-codec';
import { keccakBytesHash } from '../../../../protocol/crypto/keccak-text';
import { isHostedWithdrawalBatch } from '../../../../runtime/j-submit/evm/hosted-wallet-batch';
import { readEvmWalletApproval } from '../../../../runtime/j-submit/evm/wallet-approval';
import type { RuntimeReplica } from '../../../../runtime/types';
import { pocMinimumPayout } from '../../../../scenarios/usdc-poc/journey/payout-terms';
import { requireHostedCommandReady } from '../command';
import type { HostedJourneyTerms } from '../journey/authorization';
import { authorizedCalls, readJourneyGas, requireJourneyWire, reserveTargetBacking, type JourneyGas } from '../journey/chain';
import { journeyFeeEstimate, withinJourneyFees, type JourneyFees } from '../journey/fees';
import { holdJourney, journeyLegView, sourceAmount } from '../journey/market';
import { liveCoverTerms, type PayoutCommand } from './command';
import { payoutPosition, readPayoutContext, readPayoutRoute, type PayoutContext } from './context';
import { readPayoutProgress } from './status';

const depository = Depository__factory.createInterface();
const tariffHash = (value: unknown) => keccakBytesHash(encodeCanonicalConsensusBytes(value));
type Progress = Awaited<ReturnType<typeof readPayoutProgress>>;

const requireGasScope = (live: JourneyGas & { native: bigint }, bound: JourneyGas) => {
  if (live.nonce !== bound.nonce || !withinJourneyFees(live, bound) || live.native < bound.gasLimit * bound.maxFeePerGas)
    return holdJourney('HOSTED_PAYOUT_GAS_AUTHORITY_CHANGED');
  return journeyFeeEstimate(live);
};

const requireCoverScope = async (env: RuntimeReplica, context: PayoutContext, bound: HostedJourneyTerms, progress: Progress) => {
  if (progress.requested || payoutPosition(context.target).view.outPeerCredit !== bound.targetGross)
    return holdJourney('HOSTED_PAYOUT_COVER_ALREADY_REQUESTED');
  const cover = liveCoverTerms(env, context, bound.expiresAt);
  if (cover.policy.policyVersion !== bound.policyVersion || cover.fee !== bound.hubFee ||
      cover.net !== bound.expectedPayout || tariffHash(cover.snapshot) !== bound.hubTariffHash)
    return holdJourney('HOSTED_PAYOUT_TARIFF_CHANGED');
  const { target } = context;
  await reserveTargetBacking(target, cover.backingRequired);
  return requireGasScope(await readJourneyGas(target, target.hubSigner), bound.coverGas);
};

export const payoutStage = (progress: Progress): PayoutCommand | null => {
  if (!progress.requested) return 'cover';
  if (!progress.withdrawal && !progress.withdrawalHash && progress.cover?.certified) return 'withdrawal';
  return null;
};

const requirePayoutBindings = (context: PayoutContext, bound: HostedJourneyTerms) => {
  if (tariffHash(bound.source) !== tariffHash(journeyLegView(context.source)) ||
      tariffHash(bound.target) !== tariffHash(journeyLegView(context.target)) ||
      context.route.target.amount !== bound.targetGross || context.target.hubSigner !== bound.coverPayer)
    return holdJourney('HOSTED_PAYOUT_BINDINGS_CHANGED');
};

export const requirePayoutScope = async (
  env: RuntimeReplica, wallet: string, runId: string, bound: HostedJourneyTerms | undefined, step: PayoutCommand,
) => {
  requireHostedCommandReady(env);
  if (!bound) return holdJourney('HOSTED_JOURNEY_AUTHORIZATION_REQUIRED');
  if (Date.now() >= bound.expiresAt) return holdJourney('HOSTED_JOURNEY_AUTHORITY_EXPIRED');
  const route = readPayoutRoute(env, wallet, runId);
  if (!route) return holdJourney('HOSTED_PAYOUT_CROSS_J_NOT_SETTLED');
  const context = await readPayoutContext(route);
  requirePayoutBindings(context, bound);
  const progress = await readPayoutProgress(env, wallet, context);
  if (payoutStage(progress) !== step) return holdJourney('HOSTED_PAYOUT_STEP_CHANGED');
  const feeEstimate = step === 'cover'
    ? await requireCoverScope(env, context, bound, progress)
    : await requireWithdrawalScope(context, wallet, bound, progress);
  if (Date.now() >= bound.expiresAt) return holdJourney('HOSTED_JOURNEY_AUTHORITY_EXPIRED');
  return { context, progress, bound, feeEstimate };
};

const requireWithdrawalScope = async (
  context: PayoutContext, wallet: string, bound: HostedJourneyTerms, progress: Progress,
) => {
  if (progress.cover?.amount !== bound.expectedPayout ||
      await context.target.adapter.getEntityNonce(context.target.entityId) + 1n !== bound.calls.withdrawal.entityNonce)
    return holdJourney('HOSTED_PAYOUT_WITHDRAWAL_AUTHORITY_CHANGED');
  return requireGasScope(await readJourneyGas(context.target, wallet), bound.targetGas);
};

export const requireWithdrawalCall = (terms: HostedJourneyTerms, call: { to: string; data: string }) => {
  const { target, recipient, expectedPayout } = terms;
  const parsed = depository.parseTransaction({ data: call.data, value: 0n });
  if (call.to.toLowerCase() !== terms.calls.withdrawal.to || parsed?.name !== 'processBatch' ||
      parsed.args[2] !== terms.calls.withdrawal.entityNonce)
    return holdJourney('HOSTED_PAYOUT_WIRE_CALL_CHANGED');
  const { entityId, batch } = decodeJBatch(parsed.args[0]);
  if (entityId !== target.entityId || !isHostedWithdrawalBatch(batch, entityId, target.hubEntityId, recipient, expectedPayout))
    return holdJourney('HOSTED_PAYOUT_WIRE_CALL_CHANGED');
};

export const requireWithdrawalWire = (terms: HostedJourneyTerms, wire: Transaction) => {
  if (!wire.to) return holdJourney('HOSTED_PAYOUT_WIRE_CALL_CHANGED');
  requireWithdrawalCall(terms, { to: wire.to, data: wire.data });
  requireJourneyWire(wire, terms.recipient, terms.target.chainId, terms.targetGas);
};

const readPayoutGas = async (context: PayoutContext, wallet: string, step: PayoutCommand, ceilings: JourneyFees) => {
  const [target, cover, source, sourceNonce, targetNonce] = await Promise.all([
    readJourneyGas(context.target, wallet),
    readJourneyGas(context.target, context.target.hubSigner),
    readJourneyGas(context.source, wallet),
    context.source.adapter.getEntityNonce(context.source.entityId),
    context.target.adapter.getEntityNonce(context.target.entityId),
  ]);
  if (target.native < target.gasLimit * ceilings.target.maxFeePerGas ||
      (step === 'cover' && cover.native < cover.gasLimit * ceilings.cover.maxFeePerGas))
    return holdJourney('HOSTED_JOURNEY_NATIVE_GAS_INSUFFICIENT');
  if (!withinJourneyFees(target, ceilings.target) || (step === 'cover' && !withinJourneyFees(cover, ceilings.cover)))
    return holdJourney('HOSTED_PAYOUT_GAS_AUTHORITY_CHANGED');
  return {
    targetGas: { nonce: target.nonce, gasLimit: target.gasLimit, ...ceilings.target },
    coverGas: { nonce: cover.nonce, gasLimit: cover.gasLimit, ...ceilings.cover },
    sourceGas: { nonce: source.nonce, gasLimit: source.gasLimit, ...ceilings.source },
    feeEstimates: { target: journeyFeeEstimate(target), cover: journeyFeeEstimate(cover), source: journeyFeeEstimate(source) },
    sourceNonce,
    targetNonce,
  };
};

export const buildPayoutTerms = async (
  env: RuntimeReplica, wallet: string, runId: string, context: PayoutContext, expiresAt: number, ceilings: JourneyFees,
) => {
  requireHostedCommandReady(env);
  const { source, target, route } = context;
  const progress = await readPayoutProgress(env, wallet, context);
  const stage = payoutStage(progress);
  const approval = readEvmWalletApproval(env, source.chainId);
  if (!stage || !env.runtimeId || !approval || approval.hosted?.runId !== runId || !route.routeHash || !route.priceTicks)
    return holdJourney('HOSTED_PAYOUT_TERMS_NOT_AVAILABLE');
  const cover = liveCoverTerms(env, context, expiresAt);
  const expectedPayout = progress.cover?.amount ?? cover.net;
  if (stage === 'cover') await reserveTargetBacking(target, cover.backingRequired);
  const { sourceGas, targetGas, coverGas, sourceNonce, targetNonce, feeEstimates } =
    await readPayoutGas(context, wallet, stage, ceilings);
  const terms: HostedJourneyTerms = {
    runId, runtimeId: env.runtimeId, recipient: wallet, expiresAt, source: journeyLegView(source), target: journeyLegView(target),
    amount: sourceAmount, targetGross: route.target.amount, expectedPayout, minimumPayout: pocMinimumPayout,
    hubFee: route.target.amount - expectedPayout, makerRouteHash: route.routeHash,
    makerExpiresAt: route.expiresAt ?? expiresAt, priceTicks: route.priceTicks,
    policyVersion: cover.policy.policyVersion, hubTariffHash: tariffHash(cover.snapshot),
    sourceGas: { ...sourceGas, nonce: approval.nonce, approvalGasLimit: 0n }, targetGas, coverGas, coverPayer: target.hubSigner,
    calls: { ...authorizedCalls(source, sourceNonce - 1n),
      withdrawal: { to: target.depositoryAddress.toLowerCase(), entityNonce: targetNonce + 1n } },
  };
  return { terms, stage, feeEstimates };
};
