import { accountInputOpeningRefusal, accountInputProposal } from '../../account/consensus/flush';
import { isCrossJOpeningAccountTx } from '../../account/consensus/dispute/deadline-policy';
import { acceptsExternalAccountInput } from '../../account/consensus/dispute/policy';
import { heldForwardRoomReader, isTrustedPayerLeg } from '../../account/consensus/held-forward';
import { deriveDelta } from '../../account/utils';
import { requiredHubFee } from '../../pathfinding/fees';
import { isLeftEntity } from '../../protocol/identity/entity-id';
import { bankSavingsAdmissionError } from '../../books/lend/policy';
import { inboundPaymentTimeoutError } from '../../books/pay/lifecycle';
import { normalizeEntityRef } from '../tx/account-key';
import type { EntityState } from '../types';
import type { AccountInput, AccountTx, AccountReplica, HtlcLock } from '../../types/account';

type Permissions = Pick<EntityState, 'crossJurisdictionAuthorizations'>;

/**
 * The peer may lock an order across two networks only when this Entity permitted that exact order: then it is the user
 * and the peer is the Hub that made the ladder. Nobody permits an order for a Hub, so a Hub never signs a lock of a peer.
 * Counterexample: a user answers an honest opening and adds two locks with a ladder of its own, one small for the Hub
 * and one large against it. With the Hub's signature it takes the large one in a dispute. When the user names itself
 * the Hub of that order, the missing permission is found after the commit and stops the Runtime.
 * A half that the wallet has already refused carries its reason and gets a signed refusal instead.
 *
 * The Account workers judge a frame before its first transaction runs, so a permission of the same frame does not count
 * yet. Otherwise a Runtime without workers would commit a frame that one with workers refuses.
 */
const unpermittedOpeningError = (
  state: Permissions,
  input: AccountInput,
  frameStart: Permissions,
): string | undefined => {
  if (accountInputOpeningRefusal(input)) return undefined;
  const lock = accountInputProposal(input)?.frame.accountTxs.filter(isCrossJOpeningAccountTx).find(({ data: { route } }) =>
    [frameStart, state].some(({ crossJurisdictionAuthorizations }) => {
      const permitted = crossJurisdictionAuthorizations?.get(route.orderId)?.routeHash;
      return !permitted || normalizeEntityRef(permitted) !== normalizeEntityRef(route.routeHash || '');
    }));
  return lock && `CROSS_J_OPENING_NOT_PERMITTED:${lock.data.route.orderId}`;
};

/**
 * Single pure pre-rejection gate for inbound Account proposals.
 *
 * Shared between inline Account consensus (`input-phases.ts`) and worker-stage
 * execution (`execution-stage.ts`) so both execution paths reject the exact same
 * HTLC timeout and cross-network opening inputs before entering `applyAccountInput`.
 */
export const getInboundAccountProposalPreRejectError = (
  entityState: EntityState,
  account: AccountReplica,
  input: AccountInput,
  locks: ReadonlyMap<string, HtlcLock> = account.state.locks,
  currentHeight: number = account.currentHeight,
  bookIntentSlot?: Parameters<typeof inboundPaymentTimeoutError>[3],
  frameStart: Permissions = entityState,
): string | undefined => {
  const incomingProposal = accountInputProposal(input);
  if (!incomingProposal || incomingProposal.frame.height <= currentHeight) return undefined;
  const proposerIsLeft = input.fromEntityId.toLowerCase() === account.state.leftEntity.toLowerCase();
  for (const tx of incomingProposal.frame.accountTxs) {
    if (tx.type === 'htlc_resolve' && tx.data.outcome === 'error') {
      const lock = locks.get(tx.data.lockId);
      if (lock && lock.senderIsLeft === proposerIsLeft) {
        const timeoutError = inboundPaymentTimeoutError(
          entityState,
          input.fromEntityId,
          lock.hashlock,
          bookIntentSlot,
        );
        if (timeoutError) return timeoutError;
      }
    }
  }
  return unpermittedOpeningError(entityState, input, frameStart);
};

/** Why this hub does not take a Trusted payment: its fee is higher now, or it would owe the payee money that it cannot pass on. */
const trustedPaymentAdmissionError = (
  entityState: EntityState,
  payee: string,
  { amount, forwardAmount = 0n, tokenId }: Extract<AccountTx, { type: 'direct_payment' }>['data'],
  taken: Map<string, number>,
  roomOf: ReturnType<typeof heldForwardRoomReader>,
): string | undefined => {
  const account = entityState.accounts.get(payee);
  if (!account || !acceptsExternalAccountInput(account)) return 'TRUSTED_PAYEE_ACCOUNT_UNAVAILABLE';
  const delta = account.state.deltas.get(tokenId);
  const room = delta
    ? deriveDelta(delta, isLeftEntity(entityState.entityId, payee))
    : { outCapacity: 0n, inCapacity: 0n };
  if (amount - forwardAmount < requiredHubFee(entityState.hubRebalanceConfig, amount, room)) return 'TRUSTED_FEE_BELOW_POLICY';
  const count = taken.get(payee) ?? 0;
  if (count >= roomOf(payee, account)) return 'TRUSTED_PAYEE_QUEUE_FULL';
  taken.set(payee, count + 1);
  return undefined;
};

/**
 * The savings deposits and Trusted payments of one Entity frame that this bank never countersigns, with the reason.
 *
 * The payer signed the frame and cannot take it back alone. Thrown away, it would stay pending and block every other
 * payment of that Account, so Account consensus answers it like a late frame: the bank signs the unchanged state above it.
 *
 * All are judged in order on the state from before the frame, because Account workers and Rust run every input before
 * the other work of the frame. Terms that change in this frame count from the next one.
 */
export const refusedAccountFrames = (
  entityState: EntityState,
  inputs: readonly AccountInput[],
): ReadonlyMap<AccountInput, string> => {
  const refused = new Map<AccountInput, string>();
  const opened = new Set<string>();
  let taken = new Map<string, number>();
  const roomOf = heldForwardRoomReader();
  for (const input of inputs) {
    const frame = accountInputProposal(input)?.frame;
    if (!frame?.accountTxs.some(tx => tx.type === 'lending_fund' || isTrustedPayerLeg(tx))) continue;
    // An Account that opens in this frame holds no money yet, so its own rules already reject a deposit.
    const account = entityState.accounts.get(input.fromEntityId.toLowerCase());
    if (!account || frame.height <= account.currentHeight) continue;
    const effectiveTime = Math.max(entityState.timestamp, frame.timestamp);
    // The places of this frame count only if the bank countersigns it.
    const asked = new Map(taken);
    const positions: string[] = [];
    let reason: string | undefined;
    for (const tx of frame.accountTxs) {
      const next = tx.type === 'direct_payment' ? tx.data.route[1] : undefined;
      if (tx.type === 'direct_payment' && next !== undefined && tx.data.route.length === 2 && isTrustedPayerLeg(tx)) {
        reason = trustedPaymentAdmissionError(entityState, next.toLowerCase(), tx.data, asked, roomOf);
        if (reason) break;
      }
      if (tx.type !== 'lending_fund' || tx.data.hubEntityId !== entityState.entityId) continue;
      reason = opened.has(tx.data.positionId)
        ? 'LENDING_POSITION_ALREADY_EXISTS'
        : bankSavingsAdmissionError(entityState, account, tx, effectiveTime);
      if (reason) break;
      opened.add(tx.data.positionId);
      positions.push(tx.data.positionId);
    }
    if (!reason) {
      taken = asked;
      continue;
    }
    refused.set(input, reason);
    // Nothing of a refused frame commits, so the next payer or saver finds the places that it asked for free.
    for (const position of positions) opened.delete(position);
  }
  return refused;
};
