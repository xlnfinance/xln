import { decodeSignedAmount } from '../protocol/crypto/abi-money';
import { haltRuntimeFailure } from '../protocol/errors/failure-taxonomy';

import { ethers } from 'ethers';

import type { AccountReplica } from '../types/account';
import type { CrossJurisdictionPullLeg, CrossJurisdictionSwapLeg } from '../types/cross-jurisdiction';
import { BATCH_ABI, type ProofBodyStruct } from '../protocol/dispute/proof-body';

const DELTA_BATCH_PARAM = ethers.ParamType.from(BATCH_ABI);
const MAX_FILL_RATIO = 0xffff;

type FinalizedRouteProjection = Readonly<{
  orderId: string;
  source: CrossJurisdictionSwapLeg;
  target: CrossJurisdictionSwapLeg;
}>;

type SignedProofBodyPull = Readonly<{
  amount: bigint;
  isSource: boolean;
  fullHash: string;
  partialRoot: string;
}>;

const safeUint = (value: unknown, max: number, code: string): number => {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 0 || number > max) {
    throw new Error(`${code}:${String(value)}`);
  }
  return number;
};

const decodeSignedProofBodyPulls = (
  proofbody: ProofBodyStruct,
  canonicalClauseEvaluatorAddress: string,
): SignedProofBodyPull[] => {
  if (!ethers.isAddress(canonicalClauseEvaluatorAddress)) {
    throw haltRuntimeFailure(
      'CROSS_J_FINAL_CLAUSE_EVALUATOR_ADDRESS_INVALID',
      `CROSS_J_FINAL_CLAUSE_EVALUATOR_ADDRESS_INVALID:${canonicalClauseEvaluatorAddress}`,
    );
  }
  if (proofbody.transformers.length === 0) return [];
  const canonical = canonicalClauseEvaluatorAddress.toLowerCase();
  const pulls: SignedProofBodyPull[] = [];
  let canonicalClauses = 0;
  for (const [transformerIndex, transformer] of proofbody.transformers.entries()) {
    if (String(transformer.transformerAddress).toLowerCase() !== canonical) continue;
    canonicalClauses += 1;
    let decoded: ethers.Result;
    try {
      decoded = ethers.AbiCoder.defaultAbiCoder().decode([DELTA_BATCH_PARAM], transformer.encodedBatch)[0];
    } catch (cause) {
      throw haltRuntimeFailure(
        'CROSS_J_FINAL_DELTA_BATCH_INVALID',
        `CROSS_J_FINAL_DELTA_BATCH_INVALID:${transformerIndex}`,
        cause,
      );
    }
    const decodedPulls = Array.from(decoded['pull'] ?? []) as ethers.Result[];
    for (const raw of decodedPulls) {
      pulls.push({
        amount: decodeSignedAmount(raw['amount']),
        isSource: Boolean(raw['isSource']),
        fullHash: String(raw['fullHash']).toLowerCase(),
        partialRoot: String(raw['partialRoot']).toLowerCase(),
      });
    }
  }
  if (canonicalClauses === 0)
    throw haltRuntimeFailure('CROSS_J_FINAL_CLAUSE_EVALUATOR_MISSING', 'CROSS_J_FINAL_CLAUSE_EVALUATOR_MISSING');
  return pulls;
};

export const findExactSignedProofBodyPull = (
  proofbody: ProofBodyStruct,
  expected: CrossJurisdictionPullLeg,
  leg: 'source' | 'target',
  canonicalClauseEvaluatorAddress: string,
): SignedProofBodyPull | undefined => {
  const matches = decodeSignedProofBodyPulls(proofbody, canonicalClauseEvaluatorAddress).filter(
    pull =>
      pull.isSource === (leg === 'source') &&
      pull.fullHash === expected.fullHash.toLowerCase() &&
      pull.partialRoot === expected.partialRoot.toLowerCase() &&
      pull.amount === expected.signedAmount,
  );
  if (matches.length > 1) {
    throw haltRuntimeFailure('CROSS_J_FINAL_PULL_AMBIGUOUS', `CROSS_J_FINAL_PULL_AMBIGUOUS:${expected.pullId}`);
  }
  return matches[0];
};

const validateDisputeClock = (account: AccountReplica, proofbody: ProofBodyStruct): void => {
  const leftWindow = safeUint(proofbody.leftResponseSeconds, 0xffff_ffff, 'CROSS_J_FINAL_LEFT_WINDOW');
  const rightWindow = safeUint(proofbody.rightResponseSeconds, 0xffff_ffff, 'CROSS_J_FINAL_RIGHT_WINDOW');
  const active = account.activeDispute;
  const start = safeUint(active?.disputeStartTimestamp, Number.MAX_SAFE_INTEGER, 'CROSS_J_FINAL_START');
  const timeout = safeUint(active?.disputeTimeout, Number.MAX_SAFE_INTEGER, 'CROSS_J_FINAL_TIMEOUT');
  if (timeout !== start + leftWindow + rightWindow) {
    throw haltRuntimeFailure(
      'CROSS_J_FINAL_CLOCK_MISMATCH',
      `CROSS_J_FINAL_CLOCK_MISMATCH:${start}:${timeout}:${leftWindow}:${rightWindow}`,
    );
  }
};

const bilateralPairMatches = (self: string, counterparty: string, leg: CrossJurisdictionSwapLeg): boolean => {
  const entity = leg.entityId.toLowerCase();
  const peer = leg.counterpartyEntityId.toLowerCase();
  return (entity === self && peer === counterparty) || (entity === counterparty && peer === self);
};

/**
 * Select the finalized route leg by unordered bilateral Account pair and the
 * exact local contract stack. Every user and Hub stores the same route, so
 * direction alone is insufficient; the stack discriminator also prevents a
 * repeated entity pair on two chains from consuming the wrong finality event.
 */
export const resolveFinalizedCrossJurisdictionRouteLeg = (input: {
  route: FinalizedRouteProjection;
  self: string;
  counterparty: string;
  localStack?: string;
}): 'source' | 'target' | undefined => {
  const self = input.self.toLowerCase();
  const counterparty = input.counterparty.toLowerCase();
  const candidates = (['source', 'target'] as const).filter(role =>
    bilateralPairMatches(self, counterparty, input.route[role]),
  );
  if (candidates.length === 0) return undefined;
  if (!input.localStack) {
    throw haltRuntimeFailure(
      'CROSS_J_FINALITY_JURISDICTION_MISSING',
      `CROSS_J_FINALITY_JURISDICTION_MISSING:${input.route.orderId}`,
    );
  }
  const localStack = input.localStack.toLowerCase();
  const exact = candidates.filter(role => input.route[role].jurisdiction.toLowerCase() === localStack);
  const [matchedRole] = exact;
  if (!matchedRole || exact.length !== 1) {
    throw haltRuntimeFailure(
      'CROSS_J_FINALITY_LEG',
      `CROSS_J_FINALITY_LEG_${exact.length === 0 ? 'MISSING' : 'AMBIGUOUS'}:` + input.route.orderId,
    );
  }
  return matchedRole;
};

/**
 * Mirror ClauseEvaluator.applyPull for route terminal accounting: the Pull pays the ratio of its registry slot. A late
 * Source raise is already zero there (`isCrossJSourceRevealLate`). A proof without this Pull pays nothing.
 */
export const resolveFinalizedPullFillRatio = (input: {
  account: AccountReplica;
  proofbody: ProofBodyStruct;
  canonicalClauseEvaluatorAddress: string;
  expectedPull: CrossJurisdictionPullLeg;
  leg: 'source' | 'target';
  registryFillRatio: number;
}): number => {
  const { account, proofbody, expectedPull, leg, canonicalClauseEvaluatorAddress, registryFillRatio } = input;
  if (!findExactSignedProofBodyPull(proofbody, expectedPull, leg, canonicalClauseEvaluatorAddress)) return 0;
  validateDisputeClock(account, proofbody);
  return safeUint(registryFillRatio, MAX_FILL_RATIO, 'CROSS_J_REGISTRY_RATIO');
};
