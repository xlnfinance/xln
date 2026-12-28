import { addMessage } from '../../frame-events';
import {
  applySignerEntityExternalWalletDelta,
  applySignerEntityExternalWalletSnapshot,
} from '../../auth/signer-wallet';
import { applyDebtCreated, applyDebtEnforced, applyDebtForgiven } from './debt';
import type { FinalizedJEventContext } from '../j-events';
import type { JurisdictionEvent } from '../../../types/jurisdiction-events';
import type { EntityCandidateEffect, EntityState } from '../../types';

type JEventOf<T extends JurisdictionEvent['type']> = Extract<JurisdictionEvent, { type: T }>;

const displayTokenAmount = (tokenId: number, amount: string): string =>
  `${BigInt(amount)} raw units of token #${tokenId}`;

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

export const applyReserveUpdatedJEvent = (
  { newState, blockNumber, transactionHash }: FinalizedJEventContext,
  { data: { entity, tokenId, newBalance } }: JEventOf<'ReserveUpdated'>,
): void => {
  if (entity.toLowerCase() === newState.entityId.toLowerCase()) newState.reserves.set(tokenId, BigInt(newBalance));
  addMessage(
    newState,
    `📊 RESERVE: ${displayTokenAmount(tokenId, newBalance)} | ` +
    `Block ${blockNumber} | Tx ${transactionHash.slice(0, 10)}...`,
  );
};

export const applyExternalWalletJEvent = (
  { newState, blockNumber, transactionHash }: FinalizedJEventContext,
  event: JEventOf<'ExternalWalletSnapshot' | 'ExternalWalletDelta'>,
): void => {
  if (event.data.entityId.toLowerCase() !== newState.entityId.toLowerCase()) return;
  const [kind, owner] = event.type === 'ExternalWalletSnapshot'
    ? ['snapshot', applySignerEntityExternalWalletSnapshot(newState, event, blockNumber, transactionHash)]
    : ['delta', applySignerEntityExternalWalletDelta(newState, event, blockNumber, transactionHash)];
  addMessage(
    newState,
    `💼 EXTERNAL: ${owner.slice(0, 10)} ${kind} | Block ${blockNumber} | ` +
    `Tx ${transactionHash.slice(0, 10)}...`,
  );
};

export const applyDebtJEvent = (
  { newState, blockNumber }: FinalizedJEventContext,
  event: JEventOf<'DebtCreated' | 'DebtEnforced' | 'DebtForgiven'>,
): void => {
  const { debtor, creditor, tokenId } = event.data;
  const [from, to] = [debtor.slice(-8), creditor.slice(-8)];
  if (event.type === 'DebtCreated') {
    applyDebtCreated(newState, event);
    const owed = displayTokenAmount(tokenId, event.data.amount);
    addMessage(newState, `🔴 DEBT: ${from} owes ${owed} to ${to} | Block ${blockNumber}`);
  } else if (event.type === 'DebtEnforced') {
    applyDebtEnforced(newState, event);
    const paid = displayTokenAmount(tokenId, event.data.amountPaid);
    addMessage(newState, `✅ DEBT PAID: ${paid} to ${to} | Block ${blockNumber}`);
  } else {
    applyDebtForgiven(newState, event);
    const forgiven = displayTokenAmount(tokenId, event.data.amountForgiven);
    addMessage(
      newState,
      `🩶 DEBT FORGIVEN: ${forgiven} between ${from} and ${to} | Block ${blockNumber} · debt #${event.data.debtIndex}`,
    );
  }
};
