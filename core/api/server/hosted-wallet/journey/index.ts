import { TypedDataEncoder, verifyTypedData, type Transaction } from 'ethers';
import { preparePayoutCommand } from '../payout/command';
import { buildPayoutTerms, payoutStage, requirePayoutScope, requireWithdrawalCall, requireWithdrawalWire } from '../payout/authority';
import { readPayoutProgress } from '../payout/status';
import { readHostedJourneyView, readTargetsView } from './view';
import { readPayoutContext, readPayoutRoute } from '../payout/context';
import { getP2P } from '../../../../runtime';
import { encodeCanonicalConsensusBytes } from '../../../../protocol/serialization/binary-codec';
import { keccakBytesHash } from '../../../../protocol/crypto/keccak-text';
import type { RuntimeReplica } from '../../../../runtime/types';
import { pocMinimumPayout } from '../../../../scenarios/usdc-poc/journey/payout-terms';
import { readHostedWalletSignature } from '../command';
import { HostedWalletRequestError, type Session } from '../session';
import {
  authorizedCalls,
  readJourneyGas,
  readJourneySource,
  readSourceGas,
  requireCall,
  requireJourneyWire,
  reserveTargetBacking,
  steps,
  type HostedJourneyStep,
  type HostedWalletSpend,
  type JourneyGas,
} from './chain';
import {
  holdJourney,
  journeyLegView,
  readJourneyMarket,
  sourceAmount,
  type HostedJourneyOperator,
} from './market';

import { authorizationView, typedAuthorization, type HostedJourneyTerms } from './authorization';
import { journeyFeeEstimate, withinJourneyFees, type JourneyFees } from './fees';

export type { HostedJourneyTerms } from './authorization';
export { readHostedJourneyOperator, type HostedJourneyOperator } from './market';
export type { HostedJourneyStep, HostedWalletSpend } from './chain';

const checkKeys = (body: Record<string, unknown>, keys: readonly string[]) => {
  if (Object.keys(body).length !== keys.length || keys.some(key => !Object.hasOwn(body, key)))
    throw new HostedWalletRequestError(400, 'HOSTED_JOURNEY_FIELDS_INVALID');
};

const stepGas = (terms: HostedJourneyTerms, step: HostedWalletSpend) => ({
  ...terms.sourceGas,
  nonce: terms.sourceGas.nonce + steps.indexOf(step),
  gasLimit: step === 'approval' ? terms.sourceGas.approvalGasLimit : terms.sourceGas.gasLimit,
});

const same = (left: unknown, right: unknown) =>
  keccakBytesHash(encodeCanonicalConsensusBytes(left)) === keccakBytesHash(encodeCanonicalConsensusBytes(right));

const gasWithinBound = (live: JourneyGas, bound: JourneyGas) =>
  live.nonce === bound.nonce && withinJourneyFees(live, bound);

const readEconomics = async (
  env: RuntimeReplica,
  wallet: string,
  runId: string,
  operator: HostedJourneyOperator,
  validThrough: number,
) => {
  if (getP2P(env)?.isConnected() !== true) throw new HostedWalletRequestError(503, 'HOSTED_JOURNEY_RELAY_NOT_READY');
  const market = await readJourneyMarket(env, wallet, operator, validThrough);
  const { source, target, payout } = market;
  const [sourceState, targetGas, coverGas, targetEntityNonce] = await Promise.all([
    readJourneySource(env, wallet, runId, source),
    readJourneyGas(target, wallet),
    readJourneyGas(target, target.hubSigner),
    target.adapter.getEntityNonce(target.entityId),
    reserveTargetBacking(target, payout.backingRequired),
  ]);
  const sourceGas = await readSourceGas(source, wallet, sourceState);
  return { market, payout, sourceState, sourceGas, targetGas, coverGas, targetEntityNonce };
};

type JourneyEconomics = Awaited<ReturnType<typeof readEconomics>>;
const feeEstimates = ({ sourceGas, targetGas, coverGas }: JourneyEconomics): JourneyFees => ({
  source: journeyFeeEstimate(sourceGas), target: journeyFeeEstimate(targetGas), cover: journeyFeeEstimate(coverGas),
});

const scopeTerms = (
  env: RuntimeReplica,
  wallet: string,
  runId: string,
  validThrough: number,
  live: JourneyEconomics,
  ceilings: JourneyFees,
): HostedJourneyTerms => {
  const {
    market: { source, target, maker, targetGross, priceTicks },
    payout,
    sourceState,
    sourceGas,
    targetGas,
    coverGas,
    targetEntityNonce,
  } = live;
  if (!env.runtimeId) throw new HostedWalletRequestError(503, 'HOSTED_WALLET_RUNTIME_NOT_READY');
  return {
    runId,
    runtimeId: env.runtimeId,
    recipient: wallet,
    source: journeyLegView(source),
    target: journeyLegView(target),
    amount: sourceAmount,
    targetGross,
    expectedPayout: payout.net,
    minimumPayout: pocMinimumPayout,
    hubFee: payout.fee,
    makerRouteHash: maker.hash,
    makerExpiresAt: maker.expiresAt,
    priceTicks,
    expiresAt: Math.min(validThrough, maker.expiresAt),
    policyVersion: payout.policy.policyVersion,
    hubTariffHash: keccakBytesHash(encodeCanonicalConsensusBytes(payout.snapshot)),
    sourceGas: { ...sourceGas, ...ceilings.source },
    targetGas: { nonce: targetGas.nonce, gasLimit: targetGas.gasLimit, ...ceilings.target },
    coverGas: { nonce: coverGas.nonce, gasLimit: coverGas.gasLimit, ...ceilings.cover },
    coverPayer: target.hubSigner,
    calls: { ...authorizedCalls(source, sourceState.firstEntityNonce),
      withdrawal: { to: target.depositoryAddress.toLowerCase(), entityNonce: targetEntityNonce + 1n } },
  };
};

const requireGasBacking = (terms: HostedJourneyTerms, { sourceState, targetGas, coverGas }: JourneyEconomics) => {
  const count = BigInt(Math.min(2, 3 - sourceState.spent));
  const sourceGas =
    count * terms.sourceGas.gasLimit + (sourceState.spent === 0 ? terms.sourceGas.approvalGasLimit : 0n);
  if (
    sourceState.native < sourceGas * terms.sourceGas.maxFeePerGas ||
    targetGas.native < terms.targetGas.gasLimit * terms.targetGas.maxFeePerGas ||
    coverGas.native < terms.coverGas.gasLimit * terms.coverGas.maxFeePerGas
  )
    holdJourney('HOSTED_JOURNEY_NATIVE_GAS_INSUFFICIENT');
};

const requireGasScope = (bound: HostedJourneyTerms, live: JourneyEconomics) => {
  const { sourceGas, targetGas, coverGas } = live;
  if (
    !gasWithinBound(sourceGas, bound.sourceGas) ||
    !gasWithinBound(targetGas, bound.targetGas) ||
    !gasWithinBound(coverGas, bound.coverGas) ||
    sourceGas.approvalGasLimit > bound.sourceGas.approvalGasLimit
  )
    holdJourney('HOSTED_JOURNEY_QUOTE_OR_TARIFF_CHANGED');
  requireGasBacking(bound, live);
  if (Date.now() >= bound.expiresAt) holdJourney('HOSTED_JOURNEY_AUTHORITY_EXPIRED');
};

export const createHostedJourney = (operator: HostedJourneyOperator, wallet: string, runId: string) => {
  const { feeCeilings } = operator;
  let prepared: HostedJourneyTerms | undefined;
  let preparedPayout: 'cover' | 'withdrawal' | undefined;
  let authorized: HostedJourneyTerms | undefined;
  const requireAuthorization = () => authorized ?? holdJourney('HOSTED_JOURNEY_AUTHORIZATION_REQUIRED');

  const readBound = async (env: RuntimeReplica, bound: HostedJourneyTerms) => {
    if (Date.now() >= bound.expiresAt) holdJourney('HOSTED_JOURNEY_AUTHORITY_EXPIRED');
    const live = await readEconomics(env, wallet, runId, operator, bound.expiresAt);
    const current = scopeTerms(env, wallet, runId, bound.expiresAt, live, feeCeilings);
    if (!same(bound, { ...current, sourceGas: bound.sourceGas, targetGas: bound.targetGas, coverGas: bound.coverGas }))
      holdJourney('HOSTED_JOURNEY_QUOTE_OR_TARIFF_CHANGED');
    requireGasScope(bound, live);
    return live;
  };

  const readStep = async (
    env: RuntimeReplica,
    step: HostedJourneyStep,
    wire?: Transaction,
  ) => {
    const bound = requireAuthorization();
    if (step === 'cover' || step === 'withdrawal') {
      const { feeEstimate } = await requirePayoutScope(env, wallet, runId, bound, step);
      if (wire && step === 'withdrawal') requireWithdrawalWire(bound, wire);
      return { bound, feeEstimate };
    }
    const live = await readBound(env, bound);
    if (authorized !== bound || steps[live.sourceState.spent] !== step) holdJourney('HOSTED_JOURNEY_STEP_CHANGED');
    if (wire && step !== 'cross-j' && wire.to) {
      requireCall(bound.calls, step, { to: wire.to, data: wire.data });
      requireJourneyWire(wire, wallet, bound.source.chainId, stepGas(bound, step));
    } else if (wire) holdJourney('HOSTED_JOURNEY_WIRE_CALL_CHANGED');
    return { bound, feeEstimate: journeyFeeEstimate(live.sourceGas) };
  };

  const refreshTerms = async (env: RuntimeReplica, session: Session, requestedExpiry: unknown) => {
    const maxExpiry = Math.min(session.expiresAt, Date.now() + 300_000);
    const route = readPayoutRoute(env, wallet, runId);
    if (route) {
      const context = await readPayoutContext(route);
      if (requestedExpiry !== undefined && (typeof requestedExpiry !== 'number' || !Number.isSafeInteger(requestedExpiry) ||
          requestedExpiry <= Date.now() || requestedExpiry > maxExpiry)) return holdJourney('HOSTED_PAYOUT_EXPIRY_INVALID');
      const progress = await readPayoutProgress(env, wallet, context);
      const stage = payoutStage(progress);
      if (requestedExpiry === undefined && authorized && authorized.expiresAt > Date.now() && stage) {
        const { bound, feeEstimate } = await requirePayoutScope(env, wallet, runId, authorized, stage);
        return authorizationView(bound, stage, true, { [stage === 'cover' ? 'cover' : 'target']: feeEstimate });
      }
      const result = await buildPayoutTerms(env, wallet, runId, context,
        typeof requestedExpiry === 'number' ? requestedExpiry : maxExpiry, feeCeilings);
      prepared = result.terms;
      preparedPayout = result.stage;
      return authorizationView(prepared, result.stage, false, result.feeEstimates);
    }
    if (requestedExpiry !== undefined) return holdJourney('HOSTED_PAYOUT_TERMS_NOT_AVAILABLE');
    const validThrough = maxExpiry;
    const previous = authorized ?? prepared;
    if (previous && previous.expiresAt > Date.now()) {
      try {
        const live = await readBound(env, previous);
        const stage = steps[live.sourceState.spent];
        if (stage && previous === (authorized ?? prepared))
          return authorizationView(previous, stage, previous === authorized, feeEstimates(live));
      } catch (error) {
        if (!(error instanceof HostedWalletRequestError) || error.message !== 'HOSTED_JOURNEY_QUOTE_OR_TARIFF_CHANGED')
          throw error;
        if (authorized === previous) authorized = undefined;
      }
    }
    const live = await readEconomics(env, wallet, runId, operator, validThrough);
    const stage = steps[live.sourceState.spent];
    if (!stage) return holdJourney('HOSTED_JOURNEY_STEP_CHANGED');
    const terms = scopeTerms(env, wallet, runId, validThrough, live, feeCeilings);
    requireGasScope(terms, live);
    prepared = terms;
    return authorizationView(terms, stage, false, feeEstimates(live));
  };

  return {
    status: (env: RuntimeReplica, session: Session, body: Record<string, unknown>) => {
      checkKeys(body, []);
      return readHostedJourneyView(env, wallet, runId, operator, session, authorized);
    },
    targets: async (env: RuntimeReplica, body: Record<string, unknown> = {}) => {
      checkKeys(body, []);
      return readTargetsView(env, wallet, runId, operator);
    },
    terms: async (env: RuntimeReplica, session: Session, body: Record<string, unknown>) => {
      checkKeys(body, Object.hasOwn(body, 'expiresAt') ? ['expiresAt'] : []);
      return refreshTerms(env, session, body['expiresAt']);
    },
    authorize: async (env: RuntimeReplica, session: Session, body: Record<string, unknown>) => {
      checkKeys(body, ['digest', 'signature']);
      const bound = prepared;
      if (!bound || (!preparedPayout && session.chainId !== bound.source.chainId))
        throw new HostedWalletRequestError(409, 'HOSTED_JOURNEY_TERMS_NOT_PREPARED');
      const { domain, types, message } = typedAuthorization(bound);
      if (TypedDataEncoder.hash(domain, types, message) !== body['digest']) holdJourney('HOSTED_JOURNEY_TERMS_CHANGED');
      const signature = readHostedWalletSignature(body['signature'], 'HOSTED_JOURNEY_SIGNATURE_INVALID');
      let recovered: string;
      try {
        recovered = verifyTypedData(domain, types, message, signature);
      } catch {
        throw new HostedWalletRequestError(403, 'HOSTED_JOURNEY_SIGNATURE_REJECTED');
      }
      if (recovered.toLowerCase() !== wallet)
        throw new HostedWalletRequestError(403, 'HOSTED_JOURNEY_SIGNATURE_REJECTED');
      if (preparedPayout) {
        const step = preparedPayout;
        const { feeEstimate } = await requirePayoutScope(env, wallet, runId, bound, step);
        if (prepared !== bound) return holdJourney('HOSTED_JOURNEY_TERMS_CHANGED');
        authorized = bound;
        return authorizationView(bound, step, true, { [step === 'cover' ? 'cover' : 'target']: feeEstimate });
      }
      const live = await readBound(env, bound);
      const stage = steps[live.sourceState.spent];
      if (prepared !== bound || !stage) return holdJourney('HOSTED_JOURNEY_TERMS_CHANGED');
      authorized = bound;
      return authorizationView(bound, stage, true, feeEstimates(live));
    },
    requireStep: async (env: RuntimeReplica, step: HostedJourneyStep, wire?: Transaction) =>
      (await readStep(env, step, wire)).bound,
    r2cPreview: () => {
      const bound = requireAuthorization();
      if (Date.now() >= bound.expiresAt) holdJourney('HOSTED_JOURNEY_AUTHORITY_EXPIRED');
      return authorizationView(bound, 'r2c', true, {});
    },
    payoutCommand: async (env: RuntimeReplica, session: Session, body: Record<string, unknown>, step: 'cover' | 'withdrawal', signed: boolean) => {
      const { context, progress, bound } = await requirePayoutScope(env, wallet, runId, authorized, step);
      if (step === 'withdrawal' && (progress.awaitingWire || progress.settlementPending))
        return holdJourney('HOSTED_PAYOUT_WITHDRAWAL_ALREADY_PREPARED');
      return preparePayoutCommand(env, session, body, context, bound, step, signed, operator);
    },
    prepareWire: async (env: RuntimeReplica, step: HostedWalletSpend | 'withdrawal', call: { to: string; data: string }) => {
      const { bound, feeEstimate: { maxPriorityFeePerGas } } = await readStep(env, step);
      if (step === 'withdrawal') {
        requireWithdrawalCall(bound, call);
        return { ...bound.targetGas, maxPriorityFeePerGas, expiresAt: bound.expiresAt };
      }
      requireCall(bound.calls, step, call);
      return { ...stepGas(bound, step), maxPriorityFeePerGas, expiresAt: bound.expiresAt };
    },
  };
};
