import type { TowerAppointmentV1 } from '../../storage/recovery/bundle/types';
import { closeWatchtowerStore, createWatchtowerStoreContext } from './db';
import { getLatest, getLatestReceipt, listLatestLastResortAppointments, upsertAppointment, upsertRecoveryArchive } from './appointments';
import {
  appendActionReceipt,
  appendComplaint,
  getStats,
  listActionReceipts,
  listBoardExpiryStarts,
  pruneExpired,
  upsertBoardExpiryStart,
} from './actions';
import { listDueRevealPorts, putRevealPort, recordRevealPortTx } from './reveal-ports';
import type { StoredBoardExpiryStartRecord, StoredTowerActionReceipt, WatchtowerStoreOptions } from './types';
import type { RevealPortOrder } from '../../../extensions/cross-j/reveal-port';
import { revealWalletOf } from '../reveal-wallet';

export type {
  LastResortTowerAppointment,
  StoredBoardExpiryStartRecord,
  StoredRevealPort,
  StoredTowerActionReceipt,
  WatchtowerStoreOptions,
} from './types';

export const createWatchtowerStore = (options: WatchtowerStoreOptions = {}) => {
  const context = createWatchtowerStoreContext(options);
  return {
    towerId: context.towerId,
    dbPath: context.dbPath,
    maxBundlesPerLookupKey: context.maxBundlesPerLookupKey,
    maxStoredBytesPerLookupKey: context.maxStoredBytesPerLookupKey,
    maxLookupKeys: context.maxLookupKeys,
    maxTotalStoredBytes: context.maxTotalStoredBytes,
    signerAddress: context.signer.address.toLowerCase(),
    revealWalletAddress: revealWalletOf(context.signer).address.toLowerCase(),
    upsertAppointment: (appointment: TowerAppointmentV1) => upsertAppointment(context, appointment),
    upsertRecoveryArchive: (appointments: readonly [TowerAppointmentV1, TowerAppointmentV1]) => upsertRecoveryArchive(context, appointments),
    getLatest: (lookupKey: string) => getLatest(context, lookupKey),
    getLatestReceipt: (lookupKey: string) => getLatestReceipt(context, lookupKey),
    listLatestLastResortAppointments: () => listLatestLastResortAppointments(context),
    appendActionReceipt: (receipt: StoredTowerActionReceipt) => appendActionReceipt(context, receipt),
    listActionReceipts: (lookupKey: string) => listActionReceipts(context, lookupKey),
    upsertBoardExpiryStart: (record: StoredBoardExpiryStartRecord) => upsertBoardExpiryStart(context, record),
    listBoardExpiryStarts: (lookupKey?: string) => listBoardExpiryStarts(context, lookupKey),
    putRevealPort: (order: RevealPortOrder, payable: number) => putRevealPort(context, order, payable),
    listDueRevealPorts: (now: number) => listDueRevealPorts(context, now),
    recordRevealPortTx: (order: RevealPortOrder, txHash: string) => recordRevealPortTx(context, order, txHash),
    appendComplaint: (payload: Record<string, unknown>) => appendComplaint(context, payload),
    getStats: () => getStats(context),
    pruneExpired: () => pruneExpired(context),
    close: () => closeWatchtowerStore(context),
  };
};

export type WatchtowerStore = ReturnType<typeof createWatchtowerStore>;
