import { isLeftEntity } from '../../protocol/identity/entity-id';
import { requireBoundaryInteger, requireExactBoundaryKeys } from '../../protocol/boundary-validation';
import { LIMITS } from '../../config/constants';
import { HASHABLE_SWAP_OFFER_FIELDS } from '../../types/hash-coverage/account-nested';
import {
  FinancialDataCorruptionError,
  validateObject,
  validateString,
} from '../../protocol/boundary/validation-primitives';
import type { AccountReplica } from '../../types/account';
import { assertAccountMempoolWithinLimit } from '../input/mempool';
import { validateDelta } from './delta-validation';
import { assertAccountDeltaCapacity } from '../state/delta';
import { decodeAccountFrame } from './frame-validation';
import { decodeAccountTxs } from '../tx-validation';
import { validatePendingAccountProposal } from './pending-proposal-validation';
import {
  validateRebalanceFeePolicies,
  validateRequestedRebalanceAmounts,
  validateRequestedRebalanceFeeState,
} from './rebalance-validation';
import { normalizeAccountStateDomain } from '../commitment/state-root';
import { assertSwapNetAuthorization } from '../swap/swap-net-authorization';
import { validateAccountFinancialMaps } from './financial-state-validation';
import { validateAccountStateCollection } from './collection-validation';
import { assertAccountLendingCovenants } from '../../protocol/dispute/lending-covenant';

const LENDING_INTENTS = new Set([
  'fund',
  'borrow',
  'repay',
  'disburse',
  'close-request',
  'close-early',
  'close-mature',
  'close-payout',
  'dispute-close',
  'credit-request',
]);

const validateSwapOffers = (value: unknown, context: string): void => {
  const offers = validateAccountStateCollection(value, context);
  if (offers.size > LIMITS.MAX_ACCOUNT_SAME_J_SWAP_OFFERS) {
    throw new FinancialDataCorruptionError(`${context} offer limit exceeded`);
  }
  for (const [offerId, value] of offers) {
    const offer = validateObject(value, `${context}.${String(offerId)}`);
    requireExactBoundaryKeys(
      offer,
      HASHABLE_SWAP_OFFER_FIELDS.filter(field => field !== 'timeInForce'),
      ['timeInForce'],
      `${context}.fields`,
    );
    if (validateString(offer['offerId'], `${context}.offerId`) !== offerId) {
      throw new FinancialDataCorruptionError(`${context} key must equal signed offerId`);
    }
    try {
      assertSwapNetAuthorization({
        giveAmount: offer['giveAmount'] as bigint,
        wantAmount: offer['wantAmount'] as bigint,
        maxFee: offer['maxFee'] as bigint,
        minNetReceive: offer['minNetReceive'] as bigint,
      }, 0n, 0n, 0n, false);
    } catch (error) {
      throw new FinancialDataCorruptionError(`${context}.${String(offerId)} authorization is invalid`, {
        cause: error instanceof Error ? error.message : String(error),
      });
    }
  }
};

const validateDisputeProofMetadata = (account: Record<string, unknown>, context: string): void => {
  for (const prefix of ['current', 'counterparty']) {
    const fields = ['DisputeHash', 'DisputeProofBodyHash', 'DisputeProofNonce', 'DisputeProofProposerIsLeft'];
    const present = fields.filter(field => account[`${prefix}${field}`] !== undefined).length;
    const label = prefix === 'current' ? 'LOCAL' : 'COUNTERPARTY';
    if (present !== 0 && present !== fields.length) {
      throw new FinancialDataCorruptionError(`${context}:${label}_DISPUTE_PROOF_PARTIAL`);
    }
    const hanko = account[`${prefix}DisputeProofHanko`];
    if (hanko !== undefined && present === 0) {
      throw new FinancialDataCorruptionError(`${context}:${label}_DISPUTE_HANKO_WITHOUT_PROOF`);
    }
    if (present === 0) continue;
    validateString(account[`${prefix}DisputeHash`], `${context}.${prefix}DisputeHash`);
    validateString(account[`${prefix}DisputeProofBodyHash`], `${context}.${prefix}DisputeProofBodyHash`);
    requireBoundaryInteger(account[`${prefix}DisputeProofNonce`], `${context}.${prefix}DisputeProofNonce`, 1);
    if (typeof account[`${prefix}DisputeProofProposerIsLeft`] !== 'boolean') {
      throw new FinancialDataCorruptionError(`${context}.${prefix}DisputeProofProposerIsLeft must be boolean`);
    }
    if (hanko !== undefined) validateString(hanko, `${context}.${prefix}DisputeProofHanko`);
  }
};

const validateLendingIntents = (value: unknown, context: string): void => {
  if (value === undefined) return;
  const intents = validateAccountStateCollection(value, context);
  for (const [intentId, kind] of intents) {
    if (
      typeof intentId !== 'string' ||
      typeof kind !== 'string' ||
      !LENDING_INTENTS.has(kind)
    ) {
      throw new FinancialDataCorruptionError(`${context} contains invalid receipt`, {
        intentId,
        kind,
      });
    }
  }
};

const validatePendingJClaims = (value: unknown, lastFinalizedJHeight: number, context: string): void => {
  for (const [jHeight, raw] of validateAccountStateCollection(value, context)) {
    const item = `${context}[${String(jHeight)}]`;
    if (requireBoundaryInteger(jHeight, item) <= lastFinalizedJHeight) {
      throw new FinancialDataCorruptionError(`${item} is not above the finalized height`);
    }
    const claim = validateObject(raw, item);
    requireExactBoundaryKeys(claim, ['claimedByLeft', 'jBlockHash', 'eventsHash'], [], item);
    if (typeof claim['claimedByLeft'] !== 'boolean') throw new FinancialDataCorruptionError(`${item}.claimedByLeft must be boolean`);
    for (const field of ['jBlockHash', 'eventsHash']) {
      if (!/^0x[0-9a-f]{64}$/.test(String(claim[field]))) throw new FinancialDataCorruptionError(`${item}.${field} is invalid`);
    }
  }
};

const validateRebalanceState = (
  state: Record<string, unknown>,
  replica: Record<string, unknown>,
  context: string,
): void => {
  validateRequestedRebalanceAmounts(
    state['requestedRebalance'],
    `${context}.requestedRebalance`,
  );
  validateRequestedRebalanceFeeState(
    state['requestedRebalanceFeeState'],
    `${context}.requestedRebalanceFeeState`,
  );
  if (state['rebalanceFeePolicies'] !== undefined) {
    validateRebalanceFeePolicies(
      state['rebalanceFeePolicies'],
      `${context}.rebalanceFeePolicies`,
    );
  }
  const shadow = validateObject(replica['shadow'], `${context}.shadow`);
  const rebalance = validateObject(
    shadow['rebalance'],
    `${context}.shadow.rebalance`,
  );
  validateAccountStateCollection(rebalance['policy'], `${context}.shadow.rebalance.policy`);
  validateAccountStateCollection(
    rebalance['submittedAtByToken'],
    `${context}.shadow.rebalance.submittedAtByToken`,
  );
  if (shadow['observedSettledNonce'] !== undefined) {
    requireBoundaryInteger(shadow['observedSettledNonce'], `${context}.shadow.observedSettledNonce`, 1);
  }
};

/**
 * Decode one bilateral Account snapshot at a trust boundary.
 * Reducers may trust the returned shape; persistence and network callers may not.
 */
function assertAccountReplica(
  account: Record<string, unknown>,
  context: string,
): asserts account is Record<string, unknown> & AccountReplica {
  const state = validateObject(account['state'], `${context}.state`);
  const left = validateString(state['leftEntity'], `${context}.state.leftEntity`);
  const right = validateString(state['rightEntity'], `${context}.state.rightEntity`);
  if (
    left !== left.trim().toLowerCase() ||
    right !== right.trim().toLowerCase()
  ) {
    throw new FinancialDataCorruptionError(
      `${context} participants must use canonical lowercase entity IDs`,
    );
  }
  if (!left || !right || !isLeftEntity(left, right)) {
    throw new FinancialDataCorruptionError(
      `${context} canonical order violated: leftEntity must be < rightEntity`,
    );
  }
  try {
    normalizeAccountStateDomain(state['domain']);
  } catch (error) {
    throw new FinancialDataCorruptionError(`${context}.domain is invalid`, {
      cause: error instanceof Error ? error.message : String(error),
    });
  }

  const status = validateString(account['status'], `${context}.status`);
  if (
    status !== 'active'
    && status !== 'dispute_preparing'
    && status !== 'disputed'
  ) {
    throw new FinancialDataCorruptionError(`${context}.status is invalid`);
  }
  decodeAccountTxs(account['mempool'], `${context}.mempool`);
  assertAccountMempoolWithinLimit(
    account as Pick<AccountReplica, 'mempool'>,
    `${context}.mempool`,
  );
  const currentFrame = decodeAccountFrame(account['currentFrame'], `${context}.currentFrame`);
  const deltas = validateAccountStateCollection(state['deltas'], `${context}.state.deltas`);
  assertAccountDeltaCapacity(deltas.size, `${context}.deltas`);
  validateSwapOffers(state['swapOffers'], `${context}.state.swapOffers`);
  validateAccountFinancialMaps(state, account, context);
  validateLendingIntents(state['lendingIntents'], `${context}.state.lendingIntents`);
  assertAccountLendingCovenants({
    deltas,
    ...(state['subcontracts'] === undefined ? {} : { subcontracts: validateAccountStateCollection(state['subcontracts'], `${context}.state.subcontracts`) }),
    ...(state['lendingIntents'] === undefined ? {} : { lendingIntents: validateAccountStateCollection(state['lendingIntents'], `${context}.state.lendingIntents`) }),
  });
  const currentHeight = requireBoundaryInteger(account['currentHeight'], `${context}.currentHeight`);
  if (currentHeight !== currentFrame.height) {
    throw new FinancialDataCorruptionError(
      `${context}.currentHeight (${currentHeight}) must equal currentFrame.height (${currentFrame.height})`,
    );
  }
  validatePendingAccountProposal(account, context);
  requireBoundaryInteger(account['rollbackCount'], `${context}.rollbackCount`);
  validateDisputeProofMetadata(account, context);
  validatePendingJClaims(
    state['pendingJClaims'],
    requireBoundaryInteger(state['lastFinalizedJHeight'], `${context}.lastFinalizedJHeight`),
    `${context}.state.pendingJClaims`,
  );
  validateRebalanceState(state, account, context);
  for (const [tokenId, delta] of deltas) {
    const validated = validateDelta(delta, `${context}.deltas[${String(tokenId)}]`);
    if (validated.tokenId !== tokenId) {
      throw new FinancialDataCorruptionError(
        `${context}.deltas key (${String(tokenId)}) must equal delta.tokenId (${validated.tokenId})`,
      );
    }
  }
}

export const validateAccountReplica = (
  value: unknown,
  context = 'AccountReplica',
): AccountReplica => {
  const account = validateObject(value, context);
  assertAccountReplica(account, context);
  return account;
};
