/**
 * Solvency and Bilateral Account Conservation Checks
 */

import type { RuntimeReplica } from '../../runtime/types';
import { isLeftEntity } from '../../entity/id';

/** Verify non-negative balances/limits and paired bilateral delta equality across all local replicas. */
export function checkAccountConservation(env: RuntimeReplica, label: string): void {
  for (const [replicaKey, replica] of env.state.eReplicas) {
    for (const [tokenId, amount] of replica.state.reserves) {
      if (amount < 0n) throw new Error(`CONSERVATION_NEGATIVE_RESERVE:${label}:${replicaKey}:${tokenId}:${amount}`);
    }
    for (const [counterpartyId, account] of replica.state.accounts) {
      const peerKey = Array.from(env.state.eReplicas.keys()).find(
        key => env.state.eReplicas.get(key)?.state.entityId.toLowerCase() === counterpartyId.toLowerCase(),
      );
      const peerAccount = peerKey ? env.state.eReplicas.get(peerKey)?.state.accounts.get(replica.state.entityId) : undefined;
      const settledPair = Boolean(peerAccount) && !account.pendingFrame && !peerAccount?.pendingFrame;
      for (const [tokenId, delta] of account.state.deltas) {
        if (delta.collateral < 0n || delta.leftCreditLimit < 0n || delta.rightCreditLimit < 0n || delta.leftHold < 0n || delta.rightHold < 0n) {
          throw new Error(`CONSERVATION_NEGATIVE_ACCOUNT_FIELD:${label}:${replicaKey}:${counterpartyId}:${tokenId}`);
        }
      }
      if (settledPair && peerAccount && isLeftEntity(replica.state.entityId, counterpartyId)) {
        const allTokens = new Set<number>([...account.state.deltas.keys(), ...peerAccount.state.deltas.keys()]);
        for (const tokenId of allTokens) {
          const leftDelta = account.state.deltas.get(tokenId);
          const rightDelta = peerAccount.state.deltas.get(tokenId);
          const lCol = leftDelta?.collateral ?? 0n;
          const rCol = rightDelta?.collateral ?? 0n;
          const lOn = leftDelta?.ondelta ?? 0n;
          const rOn = rightDelta?.ondelta ?? 0n;
          const lOff = leftDelta?.offdelta ?? 0n;
          const rOff = rightDelta?.offdelta ?? 0n;
          if (lCol !== rCol || lOn !== rOn || lOff !== rOff) {
            throw new Error(
              `CONSERVATION_BILATERAL_MISMATCH:${label}:${replica.state.entityId.slice(0, 10)}:${counterpartyId.slice(0, 10)}:${tokenId}`,
            );
          }
        }
      }
    }
  }
}

export function checkSolvency(env: RuntimeReplica, expected: bigint, label: string): void {
  checkAccountConservation(env, label);
  let reserves = 0n;
  let collateral = 0n;

  for (const [, replica] of env.state.eReplicas) {
    for (const [, amount] of replica.state.reserves) reserves += amount;
    for (const [counterpartyId, account] of replica.state.accounts) {
      if (isLeftEntity(replica.state.entityId, counterpartyId)) {
        for (const [, delta] of account.state.deltas) collateral += delta.collateral;
      }
    }
  }

  const total = reserves + collateral;
  if (total !== expected) {
    throw new Error(`SOLVENCY VIOLATION at "${label}": got ${total}, expected ${expected}`);
  }
}
