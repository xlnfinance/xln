import { decodeInt512 } from '../../../protocol/crypto/abi-money';
import type { ProofBodyStruct } from '../../../protocol/dispute/proof-body';
import { isLeftEntity } from '../../../protocol/identity/entity-id';
import type { JurisdictionEvent } from '../../../types/jurisdiction-events';
import type { EntityCandidateEffect, EntityState } from '../../types';
import { isDebtPayment } from './index';

type DisputeEvent = Extract<JurisdictionEvent, { type: 'DisputeStarted' | 'CounterDisputeRegistered' | 'DisputeFinalized' }>;
type Sums = ReadonlyMap<number, bigint>;

/** What the signed balance of this proof gives to this side; below zero this side owes it. Open payments and orders are not in it. */
const claimed = (state: EntityState, peer: string, proof: ProofBodyStruct): Sums => {
  const deltas = state.accounts.get(peer)?.state.deltas;
  const isLeft = isLeftEntity(state.entityId, peer);
  return new Map(proof.tokenIds.map((id, index) => {
    const tokenId = Number(id);
    const { collateral = 0n, ondelta = 0n } = deltas?.get(tokenId) ?? {};
    const leftShare = ondelta + decodeInt512(proof.offdeltas[index]);
    return [tokenId, isLeft ? leftShare : collateral - leftShare];
  }));
};

/**
 * Whether the own batch of this transaction raised or spent the reserve before it ended the dispute. The chain names
 * only new balances, so the payout cannot be told apart then, and the record leaves it out.
 */
const mixedWithOwnMoves = (state: EntityState, { transactionHash }: DisputeEvent, block: readonly JurisdictionEvent[]): boolean => {
  if (!block.some(other => other.type === 'HankoBatchProcessed' && other.transactionHash === transactionHash)) return false;
  const batch = state.jBatchState?.sentBatch?.batch;
  return !batch || batch.externalTokenToReserve.length + batch.reserveToReserve.length > 0;
};

/**
 * What a dispute did to the money of this Entity, one record for each token: the sum claimed at its start and by a newer
 * proof, and what it moved in the reserve at its end. The contract pays a dispute out right before it reports the end,
 * so the payout is the change of the balance since the last other cause in the same transaction.
 * Read it for every event before the event is applied.
 */
export const createDisputeRecorder = () => {
  let moved = new Map<number, bigint>();
  let transaction: string | undefined;
  return (state: EntityState, event: JurisdictionEvent, block: readonly JurisdictionEvent[]): EntityCandidateEffect[] => {
    const txHash = event.transactionHash;
    if (txHash !== transaction) moved = new Map();
    transaction = txHash;
    const self = state.entityId.toLowerCase();
    if (event.type === 'ReserveUpdated' && event.data.entity.toLowerCase() === self) {
      const { tokenId, newBalance } = event.data;
      const change = BigInt(newBalance) - (state.reserves.get(tokenId) ?? 0n);
      if (!isDebtPayment(tokenId, change, txHash, block[block.indexOf(event) + 1])) moved.set(tokenId, (moved.get(tokenId) ?? 0n) + change);
      return [];
    }
    if (event.type === 'AccountSettled') moved = new Map();
    if (event.type !== 'DisputeStarted' && event.type !== 'CounterDisputeRegistered' && event.type !== 'DisputeFinalized') return [];
    const sender = event.data.sender.toLowerCase();
    const counterpartyId = sender === self ? event.data.counterentity.toLowerCase() : sender;
    const paid = moved;
    if (event.type === 'DisputeFinalized') moved = new Map();
    if (!state.accounts.has(counterpartyId)) return [];
    const [stage, sums]: [string, Sums] = event.type === 'DisputeStarted' ? ['started', claimed(state, counterpartyId, event.data.initialProofbody)]
      : event.type === 'CounterDisputeRegistered' ? ['answered', claimed(state, counterpartyId, event.data.counterProofbody)]
        : ['finished', mixedWithOwnMoves(state, event, block) ? new Map() : paid];
    const record = { entityId: state.entityId, counterpartyId, stage, byUs: sender === self, txHash };
    const amounts = [...sums].filter(([, amount]) => amount !== 0n);
    return (amounts.length > 0 ? amounts.map(([tokenId, amount]) => ({ ...record, tokenId, amount })) : [record])
      .map(data => ({ kind: 'runtimeEvent', eventName: 'DisputeRecord', data }));
  };
};
