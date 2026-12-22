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
  claimedRatio: number;
  deadline: number;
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
    for (const [pullIndex, raw] of decodedPulls.entries()) {
      const deadline = safeUint(raw['deadline'], Number.MAX_SAFE_INTEGER, 'CROSS_J_FINAL_DEADLINE');
      if (deadline === 0) throw new Error('CROSS_J_FINAL_DEADLINE_ZERO');
      pulls.push({
        amount: decodeSignedAmount(raw['amount']),
        claimedRatio: safeUint(
          raw['claimedRatio'],
          MAX_FILL_RATIO,
          `CROSS_J_FINAL_PULL_RATIO_${transformerIndex}_${pullIndex}`,
        ),
        deadline,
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
  canonicalClauseEvaluatorAddress: string,
): SignedProofBodyPull | undefined => {
  const matches = decodeSignedProofBodyPulls(proofbody, canonicalClauseEvaluatorAddress).filter(
    pull =>
      pull.deadline === expected.deadline &&
      pull.fullHash === expected.fullHash.toLowerCase() &&
      pull.partialRoot === expected.partialRoot.toLowerCase() &&
      pull.amount === expected.signedAmount,
  );
  if (matches.length > 1) {
    throw haltRuntimeFailure('CROSS_J_FINAL_PULL_AMBIGUOUS', `CROSS_J_FINAL_PULL_AMBIGUOUS:${expected.pullId}`);
  }
  return matches[0];
};

const requireExactSignedPull = (
  proofbody: ProofBodyStruct,
  expected: CrossJurisdictionPullLeg,
  canonicalClauseEvaluatorAddress: string,
): SignedProofBodyPull => {
  const pull = findExactSignedProofBodyPull(proofbody, expected, canonicalClauseEvaluatorAddress);
  if (!pull) {
    throw haltRuntimeFailure('CROSS_J_FINAL_PULL_MISSING', `CROSS_J_FINAL_PULL_MISSING:${expected.pullId}`);
  }
  return pull;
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
 * Mirror ClauseEvaluator.applyPull exactly for route terminal accounting: the
 * signed claimedRatio or the ratio in the Pull's registry slot, whichever is
 * higher. The registry takes nothing after the deadline, so there is no late
 * record to exclude here.
 */
export const resolveFinalizedPullFillRatio = (input: {
  account: AccountReplica;
  proofbody: ProofBodyStruct;
  canonicalClauseEvaluatorAddress: string;
  expectedPull: CrossJurisdictionPullLeg;
  registryFillRatio: number;
}): number => {
  const pull = requireExactSignedPull(input.proofbody, input.expectedPull, input.canonicalClauseEvaluatorAddress);
  validateDisputeClock(input.account, input.proofbody);
  return Math.max(pull.claimedRatio, safeUint(input.registryFillRatio, MAX_FILL_RATIO, 'CROSS_J_REGISTRY_RATIO'));
};
