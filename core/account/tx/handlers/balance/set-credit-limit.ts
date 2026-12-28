/**
 * Set Credit Limit Handler
 * Channel.ts pattern: proposer sets the counterparty's credit grant.
 * A lower grant applies prospectively; deriveDelta preserves already-drawn
 * exposure so revocation cannot erase a receivable or block cure/netting.
 * Uses byLeft (frame property, same on both sides) — NOT perspective-dependent.
 */

import type { AccountTx } from '../../../../types/account';
import type { AccountDraftState } from '../../../state/account-state-draft';
import { UINT256_MAX } from '../../../../protocol/boundary/integer-ranges';
import { commitDeltaDraft, createDeltaDraft } from '../../delta-utils';
import type { ApplyAccountTxResult } from '../../apply-types';
import { accountTxApplied, accountTxValidationRejected } from '../../apply-result';

export function handleSetCreditLimit(
  account: AccountDraftState,
  accountTx: Extract<AccountTx, { type: 'set_credit_limit' }>,
  byLeft: boolean,
): ApplyAccountTxResult {
  const { tokenId, amount } = accountTx.data;
  if (amount < 0n) return accountTxValidationRejected(`Credit limit cannot be negative: ${amount}`);
  if (amount > UINT256_MAX) {
    return accountTxValidationRejected(`Credit limit exceeds maximum: ${amount} > ${UINT256_MAX}`);
  }
  const events = account.deltas.has(tokenId) ? [] : [`📊 Created delta for token ${tokenId}`];
  const delta = createDeltaDraft(account, tokenId);
  // The proposer extends credit, so it sets the limit of the other side.
  if (byLeft) delta.rightCreditLimit = amount;
  else delta.leftCreditLimit = amount;
  events.push(`💳 ${byLeft ? 'Right' : 'Left'} credit limit = ${amount} for token ${tokenId}`);
  commitDeltaDraft(account, delta);
  return accountTxApplied(events);
}
