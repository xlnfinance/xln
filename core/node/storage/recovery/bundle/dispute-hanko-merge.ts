import type { AccountReplica } from '../../../../types/account';
import { compareStableText } from '../../../../protocol/serialization';
import { hasNonEmptyString } from '../../../../support/boundary-guards';
import type { EntityReplica } from '../../../../entity/types';

export type DisputeProofSnapshot = Pick<
  AccountReplica,
  | 'counterpartyDisputeProofHanko'
  | 'counterpartyDisputeProofNonce'
  | 'counterpartyDisputeProofBodyHash'
  | 'counterpartyDisputeProofProposerIsLeft'
  | 'counterpartyDisputeHash'
>;

type ProtectedAccountHankoEntry = Readonly<{
  counterpartyId: string;
  disputeProofNonce: number;
  disputeHash: string;
  hasCounterpartyHanko: boolean;
  hasFrameHanko: boolean;
  hasSettlementHanko: boolean;
}>;

export type CounterpartyHankoBackupManifest = Readonly<{
  entityId: string;
  signerId: string;
  height: number;
  finalizedJHeight: number;
  accountCount: number;
  protectedCount: number;
  protectedAccounts: ProtectedAccountHankoEntry[];
}>;

/**
 * Merge counterparty dispute proofs monotonically: never overwrite a valid stored
 * Hanko with an empty field or a lower proof nonce, and only replace the same
 * nonce when the incoming proof carries explicit valid bytes for the same body.
 */
export const selectStrongerCounterpartyDisputeProof = (
  existing: DisputeProofSnapshot,
  incoming: DisputeProofSnapshot,
): DisputeProofSnapshot => {
  const existingHasHanko = hasNonEmptyString(existing.counterpartyDisputeProofHanko);
  const incomingHasHanko = hasNonEmptyString(incoming.counterpartyDisputeProofHanko);
  if (!incomingHasHanko) {
    return { ...existing };
  }
  if (!existingHasHanko) {
    return { ...incoming };
  }
  const existingNonce = existing.counterpartyDisputeProofNonce ?? 0;
  const incomingNonce = incoming.counterpartyDisputeProofNonce ?? 0;
  if (incomingNonce > existingNonce) {
    return { ...incoming };
  }
  if (incomingNonce < existingNonce) {
    return { ...existing };
  }
  // Same nonce: preserve existing if incoming diverges without a higher nonce.
  if (
    existing.counterpartyDisputeHash &&
    incoming.counterpartyDisputeHash &&
    existing.counterpartyDisputeHash.toLowerCase() !== incoming.counterpartyDisputeHash.toLowerCase()
  ) {
    return { ...existing };
  }
  return { ...incoming };
};

/** Summarize every bilateral account's durable counterparty Hanko coverage for backup diagnostics. */
export const extractCounterpartyHankoManifest = (
  replicas: Iterable<EntityReplica>,
): CounterpartyHankoBackupManifest[] => {
  const manifests: CounterpartyHankoBackupManifest[] = [];
  for (const replica of replicas) {
    const accounts = Array.from(replica.state.accounts.entries());
    const protectedAccounts: ProtectedAccountHankoEntry[] = [];
    for (const [counterpartyId, account] of accounts) {
      const hasDisputeHanko = hasNonEmptyString(account.counterpartyDisputeProofHanko);
      const hasFrameHanko = hasNonEmptyString(account.counterpartyFrameHanko);
      const hasSettlementHanko = hasNonEmptyString(account.counterpartySettlementHanko);
      if (!hasDisputeHanko && !hasFrameHanko && !hasSettlementHanko) continue;
      protectedAccounts.push({
        counterpartyId,
        disputeProofNonce: account.counterpartyDisputeProofNonce ?? 0,
        disputeHash: account.counterpartyDisputeHash ?? '',
        hasCounterpartyHanko: hasDisputeHanko,
        hasFrameHanko,
        hasSettlementHanko,
      });
    }
    protectedAccounts.sort((left, right) => compareStableText(left.counterpartyId, right.counterpartyId));
    manifests.push({
      entityId: replica.state.entityId,
      signerId: replica.signerId,
      height: replica.state.height,
      finalizedJHeight: replica.state.certifiedBoardState?.finalizedJHeight ?? replica.state.lastFinalizedJHeight,
      accountCount: accounts.length,
      protectedCount: protectedAccounts.length,
      protectedAccounts,
    });
  }
  return manifests.sort((left, right) =>
    compareStableText(`${left.entityId}:${left.signerId}`, `${right.entityId}:${right.signerId}`),
  );
};
