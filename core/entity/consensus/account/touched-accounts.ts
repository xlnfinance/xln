import type { RuntimeOverlayRecord } from '../../../types/account';
import type { EntityState } from '../../types';
import { EntityAccountCandidateMap } from '../../state/persistent-account-map';

export const dirtyAccountIdsFromState = (state: EntityState): Iterable<string> =>
  state.accounts instanceof EntityAccountCandidateMap ? state.accounts.dirtyKeys() : [];

/** proposableAccounts ∪ account storageChanges ∪ candidate dirty keys. No all-account scan. */
export const collectTouchedAccountIds = (
  entityId: string,
  proposableAccounts: Iterable<string>,
  storageChanges: readonly RuntimeOverlayRecord[],
  dirtyAccountIds: Iterable<string> = [],
): string[] => {
  const owner = entityId.toLowerCase();
  const changed = storageChanges.flatMap(change =>
    change.family === 'account' && change.entityId.toLowerCase() === owner ? [change.counterpartyId] : []);
  return [...new Set([...proposableAccounts, ...dirtyAccountIds, ...changed].map(id => id.toLowerCase()))];
};

export const touchedAccountIdsForHankoAttachment = (
  state: EntityState,
  proposableAccounts: Iterable<string> | undefined,
  storageChanges: readonly RuntimeOverlayRecord[],
): string[] => collectTouchedAccountIds(
  state.entityId,
  proposableAccounts ?? [],
  storageChanges,
  dirtyAccountIdsFromState(state),
);
