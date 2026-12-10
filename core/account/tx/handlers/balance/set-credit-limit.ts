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
import { TOKENS } from '../../../../config/constants';
import { commitDeltaDraft, createDeltaDraft } from '../../delta-utils';
import type { ApplyAccountTxResult } from '../../apply-types';
import { accountTxApplied, accountTxValidationRejected } from '../../apply-result';

const hasOwn = Object.prototype.hasOwnProperty;

const formatInvalidValue = (value: unknown): string => {
  if (typeof value === 'symbol') return value.toString();
  if (typeof value === 'bigint') return `${value.toString()}n`;
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  if (typeof value === 'object') return '[object]';
  return String(value);
};

export function handleSetCreditLimit(
  account: AccountDraftState,
  accountTx: Extract<AccountTx, { type: 'set_credit_limit' }>,
  byLeft: boolean,
): ApplyAccountTxResult {
  const events: string[] = [];

  if (
    !account ||
    typeof account !== 'object' ||
    !account.deltas ||
    typeof account.deltas.has !== 'function' ||
    typeof account.deltas.get !== 'function' ||
    typeof account.deltas.put !== 'function'
  ) {
    return accountTxValidationRejected('Invalid account draft state', events);
  }
  if (typeof byLeft !== 'boolean') {
    return accountTxValidationRejected(`Invalid byLeft flag: ${formatInvalidValue(byLeft)}`, events);
  }
  if (!accountTx || typeof accountTx !== 'object' || !hasOwn.call(accountTx, 'data')) {
    return accountTxValidationRejected('Invalid set_credit_limit transaction payload', events);
  }
  const data = accountTx.data as unknown;
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return accountTxValidationRejected('Invalid set_credit_limit transaction data', events);
  }
  if (!hasOwn.call(data, 'tokenId') || !hasOwn.call(data, 'amount')) {
    return accountTxValidationRejected('Missing required tokenId or amount', events);
  }

  const tokenId = (data as Record<string, unknown>)['tokenId'];
  const amount = (data as Record<string, unknown>)['amount'];

  if (typeof tokenId !== 'number' || !Number.isSafeInteger(tokenId) || tokenId < 0 || tokenId > TOKENS.MAX_TOKEN_ID) {
    return accountTxValidationRejected(`Invalid tokenId: ${formatInvalidValue(tokenId)}`, events);
  }
  if (typeof amount !== 'bigint') {
    return accountTxValidationRejected(`Credit limit must be a bigint: ${formatInvalidValue(amount)}`, events);
  }
  if (amount < 0n) {
    return accountTxValidationRejected(`Credit limit cannot be negative: ${amount}`, events);
  }
  if (amount > UINT256_MAX) {
    return accountTxValidationRejected(`Credit limit exceeds maximum: ${amount} > ${UINT256_MAX}`, events);
  }

  // Channel.ts pattern (Transition.ts:358-362):
  //   if (!block.isLeft) { delta.leftCreditLimit = amount; }  // RIGHT proposer → sets LEFT limit
  //   else { delta.rightCreditLimit = amount; }                // LEFT proposer → sets RIGHT limit
  // Proposer extends credit → set counterparty's credit limit field
  const side = byLeft ? 'right' : 'left';

  const deltaExisted = account.deltas.has(tokenId);
  const delta = createDeltaDraft(account, tokenId);
  if (!deltaExisted) {
    events.push(`📊 Created delta for token ${tokenId}`);
  }

  if (side === 'left') {
    delta.leftCreditLimit = amount;
    events.push(`💳 Left credit limit = ${amount.toString()} for token ${tokenId}`);
  } else {
    delta.rightCreditLimit = amount;
    events.push(`💳 Right credit limit = ${amount.toString()} for token ${tokenId}`);
  }
  commitDeltaDraft(account, delta);

  return accountTxApplied(events);
}
