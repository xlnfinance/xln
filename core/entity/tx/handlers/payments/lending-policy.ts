import type { EntityState } from '../../../types';
import type { EntityTxOf, EntityTxReducerResult } from '../../apply';
import { ensureLendingState } from '../../../../books/lend/state';
import { decodeLendingFacility, lendingFacilityKey, lendingTermsKey } from '../../../../books/lend/policy';
import { approveCoveredRequest, putLendingRequest } from '../../../../books/lend/requests';
import { MalformedEntityFrameInputError } from '../../processing/invariant-errors';
import { addMessage } from '../../../frame-events';
import { validateEntityTx } from '../../../tx-validation';

/** Only input decoding is a sender rejection. State preparation and commitment
 * stay outside this boundary so an invariant/storage failure remains fail-stop. */
const decodePolicyInput = <T>(txType: string, decode: () => T): T => {
  try {
    return decode();
  } catch (error) {
    throw new MalformedEntityFrameInputError(txType, error instanceof Error ? error.message : String(error));
  }
};

/** Only the bank's authenticated Entity governance can configure these terms.
 * A saver/borrower Account frame cannot grant itself this authority. */
export const handleLendingPolicy = (
  newState: EntityState,
  tx: EntityTxOf<'lendingSetTerms' | 'lendingApprove' | 'lendingRefuse'>,
): EntityTxReducerResult => {
  if (newState.profile?.isHub !== true) throw new MalformedEntityFrameInputError(tx.type, 'LENDING_POLICY_BANK_REQUIRED');
  // Validate the exact raw command before binding derived Account authority.
  // Otherwise injected domain/nonce fields can be silently overwritten here
  // while the signed command itself becomes unreplayable in the WAL decoder.
  decodePolicyInput(tx.type, () => validateEntityTx(tx, 'LENDING_POLICY_INPUT'));
  if (tx.type === 'lendingSetTerms') {
    const lending = ensureLendingState(newState);
    lending.terms ??= new Map();
    lending.terms.set(lendingTermsKey(tx.data), { ...tx.data });
    addMessage(newState, `Bank terms set: token=${tx.data.tokenId} term=${tx.data.termId}`);
    return { newState, outputs: [] };
  }
  if (tx.type === 'lendingRefuse') {
    const { borrowerEntityId, requestId, reason } = tx.data;
    const request = [...newState.lending?.requests?.values() ?? []].find(value =>
      value.requestId === requestId && value.borrowerEntityId === borrowerEntityId && value.status === 'open');
    if (!request) {
      throw new MalformedEntityFrameInputError(tx.type, `LENDING_REQUEST_NOT_OPEN:${requestId}`);
    }
    putLendingRequest(ensureLendingState(newState), { ...request, status: 'refused', reason });
    addMessage(newState, `Bank request refused: ${requestId}`);
    return { newState, outputs: [] };
  }
  const account = newState.accounts.get(tx.data.borrowerEntityId);
  if (!account || account.status !== 'active' || !account.state.deltas.has(tx.data.tokenId)) {
    throw new MalformedEntityFrameInputError(tx.type, 'LENDING_FACILITY_ACCOUNT_UNAVAILABLE');
  }
  if (tx.data.expectedJNonce !== undefined && tx.data.expectedJNonce !== account.state.jNonce) {
    throw new MalformedEntityFrameInputError(tx.type, 'LENDING_FACILITY_EPOCH_MISMATCH');
  }
  // Bank governance is the authority; the borrower cannot grant itself a
  // facility. Bind this approval to the existing Account domain and J epoch.
  // Accepting a demand-loan/negative facility here used to commit data that
  // the same canonical decoder rejected during WAL recovery.
  const { expectedJNonce: _expectedJNonce, ...facilityInput } = tx.data;
  const facility = decodePolicyInput(tx.type, () =>
    decodeLendingFacility({
      ...facilityInput,
      ...account.state.domain,
      jNonce: account.state.jNonce,
    }),
  );
  const lending = ensureLendingState(newState);
  lending.facilities ??= new Map();
  lending.facilities.set(lendingFacilityKey(facility.borrowerEntityId, facility.tokenId, facility.termId), facility);
  approveCoveredRequest(lending, facility.borrowerEntityId, facility.tokenId, facility.termId, facility.maxPrincipal);
  addMessage(
    newState,
    `Bank facility set: borrower=${tx.data.borrowerEntityId} token=${tx.data.tokenId} term=${tx.data.termId} principal=${tx.data.maxPrincipal}`,
  );
  return { newState, outputs: [] };
};
