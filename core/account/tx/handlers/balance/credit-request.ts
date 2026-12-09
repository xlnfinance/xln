import type { AccountTx } from '../../../../types/account';
import type { AccountDraftReplica } from '../../../state/account-state-draft';
import { TOKENS } from '../../../../config/constants';
import { UINT256_MAX } from '../../../../protocol/boundary/integer-ranges';
import type { ApplyAccountTxResult } from '../../apply-types';
import { accountTxApplied, accountTxValidationRejected } from '../../apply-result';

const CREDIT_REQUEST_ID_RE = /^credit-[0-9a-f]{16}$/;

const formatSafe = (value: unknown): string => {
  if (typeof value === 'symbol') return value.toString();
  if (
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'bigint' ||
    typeof value === 'boolean' ||
    value === null ||
    value === undefined
  ) {
    return String(value);
  }
  return Object.prototype.toString.call(value);
};

/**
 * `credit_request`: the proposer asks its counterparty to extend credit to it.
 *
 * - Signer/authority: the frame proposer (`byLeft`, bound by the frame Hanko)
 *   is the only party that may name itself as requester. A forged requester
 *   (the counterparty or any third entity) rejects before any state write.
 * - Nonce: `credit:<requestId>` in the shared Account intent ledger. A replay
 *   of the same id — even with a different amount — rejects, so one signed
 *   request can trigger at most one counterparty answer.
 * - Old/new state: only that intent entry is added; deltas are untouched. The
 *   credit line moves only when the counterparty later proposes its own
 *   `set_credit_limit` (see the committed hub follow-up).
 * - Counterexample: a wallet re-submitting `credit-0000000000000001` after the
 *   hub answered would otherwise re-raise a line the hub has since lowered.
 */
export const handleCreditRequest = (
  account: AccountDraftReplica,
  tx: Extract<AccountTx, { type: 'credit_request' }>,
  byLeft: boolean,
): ApplyAccountTxResult => {
  if (typeof byLeft !== 'boolean') {
    return accountTxValidationRejected(`CREDIT_REQUEST_BY_LEFT_INVALID:${formatSafe(byLeft)}`, []);
  }
  const data = tx && typeof tx === 'object' ? (tx as { data?: unknown }).data : undefined;
  if (typeof data !== 'object' || data === null || Array.isArray(data)) {
    return accountTxValidationRejected('CREDIT_REQUEST_DATA_INVALID', []);
  }
  const { requestId, requesterEntityId, tokenId, amount } = data as Extract<
    AccountTx,
    { type: 'credit_request' }
  >['data'];

  if (typeof requestId !== 'string' || !CREDIT_REQUEST_ID_RE.test(requestId)) {
    return accountTxValidationRejected(`CREDIT_REQUEST_ID_INVALID:${formatSafe(requestId)}`, []);
  }
  const proposer = (byLeft ? account.state.leftEntity : account.state.rightEntity).toLowerCase();
  if (typeof requesterEntityId !== 'string' || requesterEntityId !== proposer) {
    return accountTxValidationRejected(
      `CREDIT_REQUEST_REQUESTER_NOT_PROPOSER: claimed=${formatSafe(requesterEntityId)} proposer=${proposer}`,
      [],
    );
  }
  if (typeof amount !== 'bigint' || amount <= 0n || amount > UINT256_MAX) {
    return accountTxValidationRejected('CREDIT_REQUEST_AMOUNT_MUST_BE_POSITIVE', []);
  }
  if (!Number.isSafeInteger(tokenId) || tokenId < 0 || tokenId > TOKENS.MAX_TOKEN_ID) {
    return accountTxValidationRejected(`CREDIT_REQUEST_TOKEN_INVALID:${formatSafe(tokenId)}`, []);
  }
  if (!account.state.deltas.has(tokenId)) {
    return accountTxValidationRejected(`CREDIT_REQUEST_TOKEN_NOT_ENABLED:${tokenId}`, []);
  }
  const intentKey = `credit:${requestId}`;
  if (account.state.lendingIntents.has(intentKey)) {
    return accountTxValidationRejected(`LENDING_INTENT_REPLAY:${intentKey}`, []);
  }
  account.state.lendingIntents.put(intentKey, 'credit-request');
  return accountTxApplied([`Credit request ${requestId} committed`]);
};
