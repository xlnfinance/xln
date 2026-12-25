import { expect, test } from 'bun:test';

import { computeEntityAccountValueHash } from '../../../entity/consensus/state-root';
import { initCrontab } from '../../../entity/scheduler';
import { PersistentEntityAccountMap } from '../../../entity/state/persistent-account-map';
import { PersistentEntityCollectionMap } from '../../../entity/state/persistent-collection-map';
import type { EntityState, PaybookEntry } from '../../../entity/types';
import { keyLiveAccount, keyLiveEntity } from '../../../node/storage/keys';
import {
  prepareAccountStorageLayout,
  snapshotAccountStorageManifest,
} from '../../../node/storage/schema/account-layout';
import {
  prepareEntityStorageLayout,
  snapshotEntityStorageManifest,
} from '../../../node/storage/schema/entity/layout';
import type { AccountTx } from '../../../types/account';
import { makeAccount } from '../../helpers/cross-j';

const entityId = `0x${'41'.repeat(32)}`;
const counterpartyId = `0x${'42'.repeat(32)}`;
const validatorId = `0x${'52'.repeat(20)}`;

const makeEntityState = (bioBytes: number, height: number, amount: bigint): EntityState => {
  const entry: PaybookEntry = {
    hashlock: `0x${'aa'.repeat(32)}`,
    amount,
    createdTimestamp: height,
  };
  return {
    entityId,
    height,
    timestamp: 1_000 + height,
    nonces: new Map(),
    proposals: new Map(),
    config: {
      mode: 'proposer-based',
      threshold: 1n,
      validators: [validatorId],
      shares: { [validatorId]: 1n },
    },
    reserves: new Map(),
    accounts: PersistentEntityAccountMap.empty(entityId, computeEntityAccountValueHash),
    deferredAccountProposals: PersistentEntityCollectionMap.empty(),
    settlementContinuations: PersistentEntityCollectionMap.empty(),
    crossJurisdictionSwaps: PersistentEntityCollectionMap.empty(),
    crossJurisdictionAuthorizations: PersistentEntityCollectionMap.empty(),
    messages: [],
    paybook: {
      entries: PersistentEntityCollectionMap.from(new Map([[entry.hashlock, entry]]), 'paybookHashlock'),
      feesEarned: 0n,
    },
    crontabState: initCrontab(),
    profile: { name: 'compact', bio: 'b'.repeat(bioBytes) },
    processedTransactions: new Map(),
    lastFinalizedJHeight: 0,
  };
};

const serializeRows = (rows: readonly Readonly<{ key: Buffer; value: Buffer }>[]) =>
  rows.map(({ key, value }) => [key.toString('hex'), value.toString('hex')] as const);

const serializeKeys = (keys: readonly Buffer[]) =>
  keys.map(key => key.toString('hex'));

test('PersistedAccountSnapshot diffs identically to full AccountReplica including chunked shrink and removal', () => {
  const rootKey = keyLiveAccount(entityId, counterpartyId);
  const large = makeAccount(entityId, counterpartyId);
  const chunkedTxs: AccountTx[] = Array.from({ length: 400 }, (_, i) => ({
    type: 'direct_payment',
    data: {
      tokenId: 1,
      amount: BigInt(i + 1),
      route: [entityId, counterpartyId],
      deliveryMode: 'direct',
      fromEntityId: entityId,
      toEntityId: counterpartyId,
      description: `chunked-${i}`,
    },
  }));
  large.mempool = chunkedTxs;
  const initial = prepareAccountStorageLayout(entityId, counterpartyId, rootKey, large);
  expect(initial.snapshot).toEqual(snapshotAccountStorageManifest(entityId, counterpartyId, large));
  expect('state' in initial.snapshot).toBe(false);
  expect(initial.dels).toHaveLength(0);

  // Shrink a chunked field back to a single unchunked row and verify identical puts/dels.
  const shrunk = makeAccount(entityId, counterpartyId);
  shrunk.mempool = chunkedTxs.slice(0, 1);
  const fromDoc = prepareAccountStorageLayout(entityId, counterpartyId, rootKey, shrunk, large);
  const fromSnapshot = prepareAccountStorageLayout(entityId, counterpartyId, rootKey, shrunk, initial.snapshot);
  expect(serializeRows(fromSnapshot.puts)).toEqual(serializeRows(fromDoc.puts));
  expect(serializeKeys(fromSnapshot.dels)).toEqual(serializeKeys(fromDoc.dels));
  expect(fromSnapshot.dels.length).toBeGreaterThan(0);

  // Drop the field entirely and verify all prior rows are scheduled for deletion.
  const emptied = makeAccount(entityId, counterpartyId);
  emptied.mempool = [];
  const dropFromDoc = prepareAccountStorageLayout(entityId, counterpartyId, rootKey, emptied, large);
  const dropFromSnapshot = prepareAccountStorageLayout(entityId, counterpartyId, rootKey, emptied, initial.snapshot);
  expect(serializeRows(dropFromSnapshot.puts)).toEqual(serializeRows(dropFromDoc.puts));
  expect(serializeKeys(dropFromSnapshot.dels)).toEqual(serializeKeys(dropFromDoc.dels));
});

test('PersistedEntitySnapshot diffs identically to full EntityState and drops accounts/orderbookExt references', () => {
  const rootKey = keyLiveEntity(entityId);
  const previous = makeEntityState(30_000, 1, 10n);
  const initial = prepareEntityStorageLayout(entityId, rootKey, previous);
  expect(initial.snapshot).toEqual(snapshotEntityStorageManifest(entityId, previous));
  expect(Object.keys(initial.snapshot).sort()).toEqual(['fields', 'trees']);
  expect('accounts' in initial.snapshot.trees).toBe(false);
  expect('orderbookExt' in initial.snapshot.trees).toBe(false);

  const next = makeEntityState(100, 2, 25n);
  const fromDoc = prepareEntityStorageLayout(entityId, rootKey, next, previous);
  const fromSnapshot = prepareEntityStorageLayout(entityId, rootKey, next, initial.snapshot);
  expect(serializeRows(fromSnapshot.puts)).toEqual(serializeRows(fromDoc.puts));
  expect(serializeKeys(fromSnapshot.dels)).toEqual(serializeKeys(fromDoc.dels));
  expect(fromSnapshot.dels.length).toBeGreaterThan(0);
});
