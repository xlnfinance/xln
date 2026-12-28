import type { AccountOutput, AccountTx } from '../../types/account';
import type { AccountDraftReplica } from '../state/account-state-draft';

type SameJurisdictionSwapOutput = Extract<
  AccountOutput,
  { kind: 'swapOfferUpsert' | 'swapOfferRemove' | 'swapCancelRequest' }
>;

const upsertOutput = (
  { state }: AccountDraftReplica,
  offerId: string,
): SameJurisdictionSwapOutput => {
  const offer = state.swapOffers.get(offerId);
  if (!offer) throw new Error(`SAME_J_SWAP_OUTPUT_OFFER_MISSING:${offerId}`);
  const { leftEntity, rightEntity } = state;
  // This marker is created only at the Account-machine output boundary. It
  // lets Entity consume the exact post-transition snapshot before the worker
  // materializes that Account shell, matching the Rust authority path.
  return { kind: 'swapOfferUpsert', offer: { ...offer, leftEntity, rightEntity, accountOutputVerified: true } };
};

/** Emits only same-j effects, in signed AccountTx order, from post-transition state. */
export const collectSameJurisdictionSwapOutputs = (
  account: AccountDraftReplica,
  tx: AccountTx,
): readonly SameJurisdictionSwapOutput[] => {
  if (tx.type === 'swap_offer') {
    return [upsertOutput(account, tx.data.offerId)];
  }
  if (tx.type === 'swap_resolve') {
    return account.state.swapOffers.has(tx.data.offerId)
      ? [upsertOutput(account, tx.data.offerId)]
      : [{ kind: 'swapOfferRemove', offerId: tx.data.offerId }];
  }
  if (tx.type === 'swap_cancel_request') {
    // The id names a same-chain offer or a live source Pull. Only the first is this output's.
    return account.state.swapOffers.has(tx.data.offerId)
      ? [{ kind: 'swapCancelRequest', offerId: tx.data.offerId }]
      : [];
  }
  return [];
};
