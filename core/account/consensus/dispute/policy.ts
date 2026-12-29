import { haltRuntimeFailure } from "../../../protocol/errors/failure-taxonomy";

import type { AccountInput, AccountReplica, AccountTx } from '../../../types/account';
import {
  accountInputAck,
  accountInputBoardHankoRefresh,
  accountInputProposal,
} from '../flush';
import { prependUniqueMempoolTxs } from '../helpers';
import { isHeldTrustedForward } from '../held-forward';
import { createStructuredLogger } from '../../../support/logger';

const disputePolicyLog = createStructuredLogger('account.dispute-policy');

/**
 * Account dispute freeze policy.
 *
 * The prepare-dispute phase is a local-only quarantine before any on-chain
 * dispute hash is committed. Account consensus is already frozen: optional
 * evidence remains in the Account mempool and never creates another Account
 * frame on top of the last mutually signed ProofBody.
 *
 * Once disputeStart is queued or observed on-chain, calldata hashes are already
 * committed. From that point even evidence updates must stop changing account
 * state; only jurisdiction-event bookkeeping is allowed. Finalized disputed
 * Accounts remain permanently closed; recovery requires a future, separately
 * domain-separated bilateral protocol rather than ordinary Account traffic.
 */

const isAccountControlTx = (txType: string): boolean =>
  txType === 'j_event_claim';

export const isDisputeEvidenceAccountTx = (tx: AccountTx): boolean =>
  tx.type === 'swap_resolve' || tx.type === 'cross_pull_close';

/** What a frozen Account keeps in its queue. */
export const staysThroughFreeze = (tx: AccountTx): boolean =>
  isAccountControlTx(tx.type) || isDisputeEvidenceAccountTx(tx) || isHeldTrustedForward(tx);

/** Frozen Accounts accept only Entity-owned finality, never peer AccountInput. */
export const acceptsExternalAccountInput = (
  account: Pick<AccountReplica, 'status'>,
): boolean => (account.status ?? 'active') === 'active';

/**
 * Canonical inbound AccountInput gate shared by Entity frozen-input handling
 * and worker-cutover preparation. `board_hanko_refresh` mutates zero balances,
 * heights, or nonces, so it remains admissible during `dispute_preparing`
 * (before any on-chain dispute exists) while still blocked once `disputed`.
 */
export const acceptsInboundAccountInput = (
  account: Pick<AccountReplica, 'status' | 'activeDispute'>,
  input: AccountInput,
): boolean => {
  if (account.activeDispute !== undefined) return false;
  if (acceptsExternalAccountInput(account)) return true;
  return account.status === 'dispute_preparing'
    && accountInputBoardHankoRefresh(input) !== undefined
    && accountInputAck(input) === undefined
    && accountInputProposal(input) === undefined;
};

/**
 * Our proposal that the peer can still answer. A frozen Account keeps its last proposal only as
 * evidence: it is never sent again, and nobody waits for its ACK.
 */
export const openAccountProposal = (
  account: Pick<AccountReplica, 'status' | 'pendingAccountInput'>,
): AccountReplica['pendingAccountInput'] =>
  acceptsExternalAccountInput(account) ? account.pendingAccountInput : undefined;

/**
 * Our unanswered proposal stays through the preparation. The peer may hold our signature for it and
 * answer the start with it, so the start still has to bind our arguments to that exact proof.
 */
export const freezeAccountForDisputePreparation = (account: AccountReplica): void => {
  account.mempool = account.mempool.filter(staysThroughFreeze);
  disputePolicyLog.info('prepare', {
    leftEntity: account.state.leftEntity,
    rightEntity: account.state.rightEntity,
    pendingHeight: account.pendingFrame?.height ?? null,
    retainedMempool: account.mempool.map(tx => tx.type),
  });
};

/**
 * On-chain finality owns the economics from here, so the proposal and every J claim are gone.
 *
 * What the hub took for the payee without a lock stays queued as the record of what it owes. The closed Account never
 * sends it. A held payment inside the unanswered proposal is in doubt: the payee has our signature on it and may win
 * the dispute with it. It is not recorded as owed, because the state cannot prove that the winning proof lacks it;
 * the history of the hub names it (`paymentsInDoubt`).
 */
export const freezeDisputedAccount = (
  account: AccountReplica,
  retainOptionalEvidence: boolean,
): void => {
  const retained = (txs: readonly AccountTx[] | undefined): AccountTx[] =>
    retainOptionalEvidence ? (txs ?? []).filter(isDisputeEvidenceAccountTx) : [];
  const owed = account.mempool.filter(isHeldTrustedForward);
  account.mempool = [...retained(account.mempool), ...owed];
  // A locally proposed frame is not mutually signed state, but a unilateral
  // resolve inside it is still valid transformer evidence.
  prependUniqueMempoolTxs(account, retained(account.pendingFrame?.accountTxs));
  disputePolicyLog.info('freeze', {
    leftEntity: account.state.leftEntity,
    rightEntity: account.state.rightEntity,
    retainOptionalEvidence,
    retainedMempool: account.mempool.map(tx => tx.type),
  });
  delete account.pendingFrame;
  delete account.pendingAccountInput;
  account.rollbackCount = 0;
  delete account.lastRollbackFrameHash;
};

export const isDisputeStartedByLeft = (
  starterEntityId: string,
  leftEntityId: string,
  rightEntityId: string,
): boolean => {
  const starter = String(starterEntityId || '').toLowerCase();
  const left = String(leftEntityId || '').toLowerCase();
  const right = String(rightEntityId || '').toLowerCase();
  if (!starter || !left || !right) throw haltRuntimeFailure("DISPUTE_PARTY_ID_MISSING", 'DISPUTE_PARTY_ID_MISSING');
  if (starter === left) return true;
  if (starter === right) return false;
  // Depository disputes are bilateral. Inferring a side for a third-party id
  // creates a second ordering rule unrelated to the signed Account parties.
  throw haltRuntimeFailure("DISPUTE_STARTER_NOT_A_PARTY", `DISPUTE_STARTER_NOT_A_PARTY:${starter}`);
};

export const canProcessAccountTxForDisputeStatus = (
  status: string | undefined,
): boolean => {
  const normalized = status ?? 'active';
  if (normalized === 'active') return true;
  // Local preparation has no peer ACK path. J claims remain durable in the
  // Account mempool and become proposable only if preparation returns active.
  // Once DisputeStarted is final, no Account transaction has a consumer.
  return false;
};

/** From local preparation until finality: only the chain can still settle this Account. */
export const isFrozenForDispute = (account: Pick<AccountReplica, 'status' | 'activeDispute'>): boolean =>
  Boolean(account.activeDispute) || !canProcessAccountTxForDisputeStatus(account.status);
