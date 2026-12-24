import type { AccountReplica, AccountTx, AccountOutput } from '../../../../types/account';
import type { JurisdictionEvent } from '../../../../types/jurisdiction-events';
import { getAccountPerspective } from '../../../state/perspective';
import {
  decideAccountJClaim,
  isCanonicalAccountJClaimTx,
  pruneAccountJClaimsThrough,
} from '../../../j-claims/pending';
import { applyFinalizedAccountJEventsOnView, findSkippedSettlementToken } from './finality';
import {
  requireAccountClauseEvaluatorAddress,
  type AccountJurisdictionView,
} from '../../../consensus/helpers';
import { createStructuredLogger, shortHash } from '../../../../support/logger';
import type { ApplyAccountTxResult } from '../../apply-types';
import {
  accountTxApplied,
  accountTxRejected,
  accountTxValidationRejected,
  settlementFrozenRejection,
} from '../../apply-result';
import type { AccountDraftReplica } from '../../../state/account-state-draft';

const jEventClaimLog = createStructuredLogger('account.j_event');

/**
 * What each settlement of this block adds to the own share, and what the other side locked for an own request.
 * The chain names only the new balances of both sides together.
 */
const receivedOnChain = (
  { state }: AccountReplica,
  entityId: string,
  counterpartyId: string,
  events: readonly JurisdictionEvent[],
): AccountOutput[] => {
  const isLeft = entityId.toLowerCase() === state.leftEntity.toLowerCase();
  const settled = new Map<number, { collateral: bigint; ondelta: bigint }>();
  const open = new Map<number, bigint>();
  return events.flatMap(event => {
    if (event.type !== 'AccountSettled') return [];
    const { tokenId } = event.data;
    const before = settled.get(tokenId) ?? state.deltas.get(tokenId);
    if (!before) return [];
    const after = { collateral: BigInt(event.data.collateral), ondelta: BigInt(event.data.ondelta) };
    settled.set(tokenId, after);
    const left = after.ondelta - before.ondelta;
    const grown = after.collateral - before.collateral;
    const own = isLeft ? left : grown - left;
    const theirs = grown - own;
    const base = { entityId, counterpartyId, tokenId, txHash: event.transactionHash };
    const effects: AccountOutput[] = own > 0n
      ? [{ kind: 'runtimeEvent', eventName: 'AccountReceived', data: { ...base, amount: own } }]
      : [];
    const request = state.requestedRebalanceFeeState.get(tokenId);
    const missing = open.get(tokenId) ?? state.requestedRebalance.get(tokenId) ?? 0n;
    if (request?.requestedByLeft !== isLeft || missing <= 0n || theirs <= 0n) return effects;
    const stillMissing = missing > theirs ? missing - theirs : 0n;
    open.set(tokenId, stillMissing);
    // The hub may lock the sum in parts, so every record names all that is locked for this request by now.
    const amount = request.requestedAmount - stillMissing;
    return [...effects, { kind: 'runtimeEvent', eventName: 'CollateralLocked', data: { ...base, requestId: request.requestId, amount } }];
  });
};

export function handleJEventClaim(
  account: AccountDraftReplica,
  accountTx: Extract<AccountTx, { type: 'j_event_claim' }>,
  byLeft: boolean,
  myEntityId: string,
  candidateEffects: AccountOutput[],
  jurisdictions: AccountJurisdictionView,
): ApplyAccountTxResult {
  const { jHeight, jBlockHash, events } = accountTx.data;
  jEventClaimLog.debug('claim.received', { jHeight, hash: shortHash(jBlockHash), byLeft });
  const { counterparty } = getAccountPerspective(account.state, myEntityId);
  if (!isCanonicalAccountJClaimTx(accountTx)) {
    return accountTxValidationRejected(`ACCOUNT_J_CLAIM_NOT_CANONICAL:${jHeight}`, []);
  }
  const decision = decideAccountJClaim(account.state, accountTx, byLeft);
  if (decision.kind === 'conflict') return accountTxValidationRejected(decision.message, []);
  if (decision.kind === 'stale' || decision.kind === 'idempotent') {
    return accountTxApplied([`ℹ️ j_event_claim ${decision.kind}`]);
  }
  if (decision.kind === 'pending') {
    account.state.pendingJClaims.put(jHeight, decision.claim);
    return accountTxApplied(['📥 J-event claim retained until the other side agrees']);
  }
  const skippedToken = findSkippedSettlementToken(account, events);
  if (skippedToken !== undefined) {
    const message = `J_CLAIM_SKIPS_SETTLEMENT:jHeight=${jHeight}:token=${skippedToken}`;
    return accountTxRejected(settlementFrozenRejection('j_event_claim', message), []);
  }

  candidateEffects.push(...receivedOnChain(account, myEntityId, counterparty, events));
  // `applyAccountTx` already owns the Account transition. Opening another
  // transition here would make draft Patricia collections appear committed and
  // break exact rollback. Finality mutates the existing owned view; rejection
  // discards that one owner at the Account-machine boundary.
  const unadmitted = applyFinalizedAccountJEventsOnView(
    account,
    counterparty,
    events,
    requireAccountClauseEvaluatorAddress(jurisdictions, account.state),
  );
  account.state.lastFinalizedJHeight = jHeight;
  pruneAccountJClaimsThrough(account.state.pendingJClaims, jHeight);
  jEventClaimLog.debug('claim.applied_to_draft', { jHeight });

  const settled = events.filter(event => event.type === 'AccountSettled');
  const first = settled[0];
  if (!first) throw new Error('ACCOUNT_J_CLAIM_ACCOUNT_SETTLED_REQUIRED');
  const last = settled.findLast(event => event.data.tokenId === first.data.tokenId);
  if (!last) throw new Error('ACCOUNT_J_CLAIM_ACCOUNT_SETTLED_REQUIRED');
  // This function only describes candidate effects; Runtime dispatch happens
  // after Entity commit. Retaining the effect during validation lets the
  // receiver install one verified Account transition instead of replaying it
  // merely to rediscover the same output. Rejected validation drops it.
  const data = {
    entityId: myEntityId,
    accountId: counterparty,
    tokenId: first.data.tokenId,
    jHeight,
    collateral: String(last.data.collateral),
    ondelta: String(last.data.ondelta),
  };
  candidateEffects.push({
    kind: 'runtimeEvent',
    eventName: 'account_settled_finalized_bilateral',
    data,
  });
  candidateEffects.push({
    kind: 'debug',
    payload: {
      level: 'info',
      code: 'REB_STEP',
      step: 5,
      status: 'ok',
      event: 'account_settled_finalized_bilateral',
      ...data,
    },
  });
  return accountTxApplied([unadmitted === 0
    ? '✅ J-event claim finalized bilaterally'
    : `✅ J-event claim finalized bilaterally; unadmitted asset rows excluded: ${unadmitted}`]);
}
