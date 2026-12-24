import { haltRuntimeFailure } from "../../../protocol/errors/failure-taxonomy";

import { addMessage } from '../../frame-events';
import {
  applySignerEntityExternalWalletDelta,
  applySignerEntityExternalWalletSnapshot,
} from '../../auth/signer-wallet';
import { applyKnownHtlcSecret } from '../j-events-htlc';
import { applyDebtCreated, applyDebtEnforced, applyDebtForgiven } from './debt';
import type { FinalizedJEventContext } from '../j-events';
import type { JurisdictionEvent } from '../../../types/jurisdiction-events';
import type { EntityCandidateEffect, EntityState } from '../../types';

const displayTokenAmount = (tokenId: number, amount: unknown): string => {
  return `${BigInt(amount as string | number | bigint).toString()} raw units of token #${tokenId}`;
};

/**
 * Whether another record of this transaction already names this growth of the reserve. The watcher delivers only events
 * that name this Entity, so a batch here is its own. One batch of a peer can also pay a debt or fund the common Account
 * and send a gift: only a settlement signed here moves Account money into the reserve. A debt is not judged here.
 */
const namesReserveGrowth = (state: EntityState, tokenId: number, other: JurisdictionEvent): boolean => {
  switch (other.type) {
    case 'HankoBatchProcessed':
    case 'DisputeFinalized':
      return true;
    case 'AccountSettled': {
      const { leftEntity, rightEntity, nonce } = other.data;
      const peer = leftEntity.toLowerCase() === state.entityId.toLowerCase() ? rightEntity : leftEntity;
      return other.data.tokenId === tokenId
        && state.accounts.get(peer.toLowerCase())?.state.settlementWorkspace?.nonceAtSign === nonce;
    }
    default:
      return false;
  }
};

/** The contract reports every payment by its own balance, and a debt payment right after its balance (Court.enforceDebts).
 * So a gift of the same size in the same transaction is still told apart by its place. */
export const isDebtPayment = (tokenId: number, amount: bigint, txHash: string | undefined, next: JurisdictionEvent | undefined): boolean =>
  next?.type === 'DebtEnforced' && next.transactionHash === txHash
  && next.data.tokenId === tokenId && BigInt(next.data.amountPaid) === amount;

/** What somebody else put into this reserve. The chain names only the new balance, so the amount is its growth. */
export const reserveReceivedEvents = (
  state: EntityState,
  event: JurisdictionEvent,
  block: readonly JurisdictionEvent[],
): EntityCandidateEffect[] => {
  if (event.type !== 'ReserveUpdated' || event.data.entity.toLowerCase() !== state.entityId.toLowerCase()) return [];
  const { tokenId, newBalance } = event.data;
  const txHash = event.transactionHash;
  const amount = BigInt(newBalance) - (state.reserves.get(tokenId) ?? 0n);
  if (amount <= 0n || isDebtPayment(tokenId, amount, txHash, block[block.indexOf(event) + 1])) return [];
  if (block.some(other => other.transactionHash === txHash && namesReserveGrowth(state, tokenId, other))) return [];
  return [{ kind: 'runtimeEvent', eventName: 'ReserveReceived', data: { entityId: state.entityId, tokenId, amount, txHash } }];
};

export const applyReserveUpdatedJEvent = (context: FinalizedJEventContext): void => {
  const { entityState, newState, event, blockNumber, transactionHash } = context;
  if (event.type !== 'ReserveUpdated') {
    throw haltRuntimeFailure("J_EVENT_RESERVE_ROUTE_MISMATCH", `J_EVENT_RESERVE_ROUTE_MISMATCH:${event.type}`);
  }
  const tokenId = Number(event.data.tokenId);
  if (String(event.data.entity).toLowerCase() === entityState.entityId.toLowerCase()) {
    newState.reserves.set(
      tokenId,
      BigInt(event.data.newBalance as string | number | bigint),
    );
  }
  addMessage(
    newState,
    `📊 RESERVE: ${displayTokenAmount(tokenId, event.data.newBalance)} | ` +
    `Block ${blockNumber} | Tx ${transactionHash.slice(0, 10)}...`,
  );
};

export const applyExternalWalletJEvent = (context: FinalizedJEventContext): void => {
  const { entityState, newState, event, blockNumber, transactionHash } = context;
  if (event.type !== 'ExternalWalletSnapshot' && event.type !== 'ExternalWalletDelta') {
    throw haltRuntimeFailure("J_EVENT_EXTERNAL_WALLET_ROUTE_MISMATCH", `J_EVENT_EXTERNAL_WALLET_ROUTE_MISMATCH:${event.type}`);
  }
  if (String(event.data.entityId).toLowerCase() !== entityState.entityId.toLowerCase()) {
    return;
  }
  const owner = event.type === 'ExternalWalletSnapshot'
    ? applySignerEntityExternalWalletSnapshot(newState, event, blockNumber, transactionHash)
    : applySignerEntityExternalWalletDelta(newState, event, blockNumber, transactionHash);
  const kind = event.type === 'ExternalWalletSnapshot' ? 'snapshot' : 'delta';
  addMessage(
    newState,
    `💼 EXTERNAL: ${owner.slice(0, 10)} ${kind} | Block ${blockNumber} | ` +
    `Tx ${transactionHash.slice(0, 10)}...`,
  );
};

export const applySecretRevealedJEvent = (context: FinalizedJEventContext): void => {
  const { newState, event, blockNumber, accountTxs, bookIntentSlot } = context;
  if (event.type !== 'SecretRevealed') {
    throw haltRuntimeFailure("J_EVENT_SECRET_ROUTE_MISMATCH", `J_EVENT_SECRET_ROUTE_MISMATCH:${event.type}`);
  }
  applyKnownHtlcSecret(
    newState,
    accountTxs,
    String(event.data.hashlock),
    String(event.data.secret),
    blockNumber,
    bookIntentSlot,
  );
};

export const applyDebtJEvent = (context: FinalizedJEventContext): void => {
  const { newState, event, blockNumber } = context;
  if (event.type === 'DebtCreated') {
    const { debtor, creditor, tokenId, amount } = event.data;
    applyDebtCreated(newState, event);
    addMessage(
      newState,
      `🔴 DEBT: ${String(debtor).slice(-8)} owes ` +
      `${displayTokenAmount(Number(tokenId), amount)} ` +
      `to ${String(creditor).slice(-8)} | Block ${blockNumber}`,
    );
    return;
  }
  if (event.type === 'DebtEnforced') {
    const { creditor, tokenId, amountPaid } = event.data;
    applyDebtEnforced(newState, event);
    addMessage(
      newState,
      `✅ DEBT PAID: ${displayTokenAmount(Number(tokenId), amountPaid)} to ` +
      `${String(creditor).slice(-8)} | ` +
      `Block ${blockNumber}`,
    );
    return;
  }
  if (event.type === 'DebtForgiven') {
    const { debtor, creditor, tokenId, amountForgiven, debtIndex } = event.data;
    applyDebtForgiven(newState, event);
    addMessage(
      newState,
      `🩶 DEBT FORGIVEN: ${displayTokenAmount(Number(tokenId), amountForgiven)} between ` +
      `${String(debtor).slice(-8)} ` +
      `and ${String(creditor).slice(-8)} | Block ${blockNumber} · debt #${debtIndex}`,
    );
    return;
  }
  throw haltRuntimeFailure("J_EVENT_DEBT_ROUTE_MISMATCH", `J_EVENT_DEBT_ROUTE_MISMATCH:${event.type}`);
};
