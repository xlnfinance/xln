import type { AccountTx, RuntimeOverlayRecord } from '../../types/account';
import type { EntityInput, EntityState, HashToSign } from '../types';

export type JEventAccountTx = {
  accountId: string;
  tx: AccountTx;
};

export type JEventApplyResult = {
  newState: EntityState;
  accountTxs: JEventAccountTx[];
  outputs: EntityInput[];
  dirtyAccounts: string[];
  hashesToSign?: HashToSign[];
  storageChanges?: RuntimeOverlayRecord[];
};

export type JEventClaimTx = Extract<AccountTx, { type: 'j_event_claim' }>;
