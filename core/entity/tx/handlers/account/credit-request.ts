import { asTokenId } from '../../../../protocol/units';
import type { AccountTx } from '../../../../types/account';
import type { EntityInput, EntityState } from '../../../types';
import type { EntityTx } from '../../../../types/entity-tx';
import { prepareEntityTxState } from '../../../state-clone';
import { addMessage } from '../../../frame-events';
import { getCreditRequestCap } from '../../../../account/config/defaults';
import { readAccountCreditorPolicy } from '../../../../account/credit-policy';
import { entityTokenUsdAnchors } from '../../../../jurisdiction/machine/jurisdiction-runtime';
import { deriveDelta } from '../../../../account/utils';
import { normalizeEntityRef } from '../../../../support/boundary-guards';
import { ensureLendingState } from '../../../../books/lend/state';
import { putLendingRequest } from '../../../../books/lend/requests';
import type { AccountTxTarget } from './orderbook/queue';

const CREDIT_REQUEST_ID_RE = /^credit-[0-9a-f]{16}$/;

type CreditRequestResult = {
  newState: EntityState;
  outputs: EntityInput[];
  accountTxs: AccountTxTarget[];
};

const processingTrigger = (state: EntityState): EntityInput[] => {
  const firstValidator = state.config.validators[0];
  return firstValidator
    ? [{ entityId: state.entityId, signerId: firstValidator, entityTxs: [] }]
    : [];
};

/**
 * Local admission of the requester's `credit_request`. The Account handler
 * owns the binding checks (requester = frame proposer, token lane, replay);
 * this only refuses work that can never commit.
 */
export const handleRequestCreditEntityTx = (
  entityState: EntityState,
  entityTx: Extract<EntityTx, { type: 'requestCredit' }>,
  mutableFrameState = false,
): CreditRequestResult => {
  const counterpartyId = normalizeEntityRef(entityTx.data.counterpartyEntityId);
  if (!counterpartyId || !entityState.accounts.has(counterpartyId)) {
    throw new Error(`CREDIT_REQUEST_ACCOUNT_MISSING:${counterpartyId || 'missing'}`);
  }
  const { requestId, tokenId, amount } = entityTx.data;
  if (!CREDIT_REQUEST_ID_RE.test(requestId)) throw new Error(`CREDIT_REQUEST_ID_INVALID:${requestId}`);
  if (amount <= 0n) throw new Error('CREDIT_REQUEST_AMOUNT_MUST_BE_POSITIVE');
  const tx: AccountTx = {
    type: 'credit_request',
    data: { requestId, requesterEntityId: normalizeEntityRef(entityState.entityId), tokenId, amount },
  };
  const newState = prepareEntityTxState(entityState, mutableFrameState);
  addMessage(newState, `Credit requested: ${amount} token=${tokenId}`);
  return {
    newState,
    outputs: processingTrigger(entityState),
    accountTxs: [{ accountId: counterpartyId, tx }],
  };
};

/**
 * Hub answer to a committed counterparty `credit_request`.
 *
 * Fail-closed when canonical `CREDIT_REQUEST_CAP_USD` is `0`: a hub never grants
 * automatic unsecured credit inside RJEA consensus. The request waits in the
 * bank's state for a person, who answers with `extendCredit` or `lendingRefuse`.
 * If a positive cap were ever enabled, it emits `set_credit_limit` up to
 * `min(requested, cap)`.
 */
export function applyCommittedCreditRequestFollowup(
  state: EntityState,
  counterpartyIdRaw: string,
  tx: AccountTx,
  proposerIsLeft: boolean,
  accountTxs: AccountTxTarget[],
): void {
  if (tx.type !== 'credit_request' || state.profile?.isHub !== true) return;
  const counterpartyId = normalizeEntityRef(counterpartyIdRaw);
  const account = state.accounts.get(counterpartyId);
  if (!account) throw new Error(`CREDIT_REQUEST_ACCOUNT_MISSING:${counterpartyIdRaw}`);
  const proposer = normalizeEntityRef(proposerIsLeft ? account.state.leftEntity : account.state.rightEntity);
  if (proposer !== counterpartyId) return;
  // INVARIANT: the cap is a USD amount; an unanchored token has none, so the hub grants nothing.
  const anchorOf = entityTokenUsdAnchors(state.config.jurisdiction);
  const cap = getCreditRequestCap(anchorOf(asTokenId(tx.data.tokenId)));
  if (cap === undefined || cap <= 0n) {
    putLendingRequest(ensureLendingState(state), {
      requestId: tx.data.requestId, borrowerEntityId: counterpartyId, tokenId: tx.data.tokenId,
      termId: 'credit', amount: tx.data.amount, createdAt: state.timestamp, status: 'open', reason: '',
    });
    return;
  }
  const target = tx.data.amount < cap ? tx.data.amount : cap;
  const delta = account.state.deltas.get(tx.data.tokenId);
  if (!delta) throw new Error('CREDIT_REQUEST_TOKEN_NOT_ENABLED:' + tx.data.tokenId);
  let current = deriveDelta(delta, account.state.leftEntity === state.entityId).peerCreditLimit;
  const include = (tx: AccountTx): void => {
    if (tx.type === 'set_credit_limit' && tx.data.tokenId === delta.tokenId) current = tx.data.amount;
  };
  const ownerIsLeft = account.state.leftEntity === state.entityId;
  if (account.pendingFrame && (account.proofHeader.fromEntity === account.state.leftEntity) === ownerIsLeft) {
    account.pendingFrame.accountTxs.forEach(include);
  }
  account.mempool.forEach(include);
  for (const queued of accountTxs) {
    if (queued.accountId === counterpartyId && queued.tx.type === 'set_credit_limit' && queued.tx.data.tokenId === tx.data.tokenId) {
      current = queued.tx.data.amount;
    }
  }
  if (current >= target) return;
  const hardCap = readAccountCreditorPolicy(state, counterpartyId)?.tokenHardLimits?.[tx.data.tokenId];
  if (hardCap !== undefined && target > hardCap && target > current) return;
  accountTxs.push({
    accountId: counterpartyId,
    tx: { type: 'set_credit_limit', data: { tokenId: tx.data.tokenId, amount: target } },
  });
}
