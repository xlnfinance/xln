import { describe, expect, test } from 'bun:test';
import type { EntityReplica, EntityState } from '../../../entity/types';
import { forkEntityReplicaForInput } from '../../../entity/replica/replica-clone';
import { canonicalJurisdictionEventsHash } from '../../../jurisdiction/machine/event-observation';
import { EMPTY_J_HISTORY_ROOT } from '../../../jurisdiction/machine/history-consensus';
import {
  assertValidatorJHistoryIntegrity,
  buildUnsignedJEventRangeAtHeight,
  hasEmptyRpcCoverage,
  pruneFinalizedValidatorJHistory,
  recordValidatorJHistory,
  rewindValidatorJHistory,
} from '../../../jurisdiction/machine/local-history';
import { markLocalJAuthorityRuntimeTx } from '../../../jurisdiction/machine/registration-evidence';
import { toRuntimeOutputsDigest } from '../../../protocol/hashes';
import { createEmptyEnv } from '../../../runtime';
import { validateRuntimeTx } from '../../../runtime/decode/runtime-tx';
import { applyRuntimeTx } from '../../../runtime/tx/tx-handlers';
import type { RuntimeTx } from '../../../runtime/types';
import { decodeBuffer, encodeBuffer } from '../../../storage/codec/codec';
import { computeStorageFrameHash } from '../../../storage/hashes';
import { encodeReplicaMeta } from '../../../storage/read/projections';
import { validateStorageReplicaMeta } from '../../../storage/replica/replica-meta-validation';
import type { RuntimeFrame } from '../../../storage/types';
import type { JurisdictionEvent, ValidatorJEventBlock } from '../../../types/jurisdiction-events';
import { emptyEntityAccountMap } from '../../helpers/entity-account-map';

const hash = (height: number): string => `0x${height.toString(16).padStart(64, '0')}`;
const entityId = hash(111);
const signerId = `0x${'ab'.repeat(20)}`;
const depositoryAddress = `0x${'dd'.repeat(20)}`;
const jurisdictionRef = `stack:31337:${depositoryAddress}`;
const scope = hash(123);
const otherScope = hash(456);
const range = (from: number, to: number, scopeHash = scope) => ({ from, to, scopeHash });

type Observation = Extract<RuntimeTx, { type: 'observeJRange' }>['data'];
const page = (from: number, to: number): Observation => ({
  entityId, signerId, jurisdictionRef,
  scannedThroughHeight: to, tipBlockHash: hash(to), blocks: [],
  headers: Array.from({ length: to - from + 1 }, (_, i) => ({
    jHeight: from + i, jBlockHash: hash(from + i),
  })),
});
const emptyPage = (from: number, to: number, scopeHash = scope): Observation => ({
  ...page(from, to), emptyRpcRanges: [range(from, to, scopeHash)],
});

const eventBlock = (jHeight: number): ValidatorJEventBlock => {
  const events: JurisdictionEvent[] = [{
    type: 'ReserveUpdated', blockNumber: jHeight, blockHash: hash(jHeight),
    transactionHash: hash(777), logIndex: 0, data: { entity: entityId, tokenId: 1, newBalance: '17' },
  }];
  return {
    jurisdictionRef, jHeight, jBlockHash: hash(jHeight), events,
    eventsHash: canonicalJurisdictionEventsHash(events),
  };
};

const state = (): EntityState => ({
  entityId, height: 4, prevFrameHash: hash(5), timestamp: 100, entityEncryptionPublicKey: hash(9),
  nonces: new Map(), proposals: new Map(),
  config: {
    mode: 'proposer-based', threshold: 1n, validators: [signerId], shares: { [signerId]: 1n },
    jurisdiction: {
      name: 'JHistoryTestnet', address: 'http://127.0.0.1:8545',
      chainId: 31337, depositoryAddress, entityProviderAddress: `0x${'aa'.repeat(20)}`,
    },
  },
  reserves: new Map(), accounts: emptyEntityAccountMap(entityId), lastFinalizedJHeight: 0,
  profile: { name: 'J history', isHub: false, avatar: '', bio: '', website: '' },
  paybook: { entries: new Map(), feesEarned: 0n },
});

const frame = (tx: RuntimeTx): RuntimeFrame => ({
  height: 1, timestamp: 1, replicaMetaDigest: hash(2), postStateHash: hash(3), materializedState: true,
  runtimeInput: { timestamp: 1, runtimeTxs: [tx], entityInputs: [] }, runtimeOutputCount: 0,
  runtimeOutputsDigest: toRuntimeOutputsDigest(hash(4)),
  touchedEntities: [entityId], touchedAccounts: [], touchedBookEntities: [],
});

describe('validator-local evidence for empty RPC ranges', () => {
  test('a contiguous history is unproven until an explicit read, even below an existing tip', () => {
    const ordinary = recordValidatorJHistory(undefined, page(1, 8));
    expect(ordinary.emptyRpcRanges).toBeUndefined();
    expect(hasEmptyRpcCoverage(ordinary, 1, 8, scope)).toBe(false);
    const middle = recordValidatorJHistory(ordinary, emptyPage(3, 5));
    const tail = recordValidatorJHistory(middle, emptyPage(7, 8));
    expect(hasEmptyRpcCoverage(tail, 3, 8, scope)).toBe(false);
    expect(hasEmptyRpcCoverage(tail, 3, 5, scope)).toBe(true);
    const bridged = recordValidatorJHistory(tail, emptyPage(5, 7));
    expect(bridged.emptyRpcRanges).toEqual([range(3, 8)]);
    expect(bridged.tipBlockHash).toBe(hash(8));
    expect(hasEmptyRpcCoverage(bridged, 3, 8, otherScope)).toBe(false);
    expect(buildUnsignedJEventRangeAtHeight(state(), bridged, 8))
      .toEqual(buildUnsignedJEventRangeAtHeight(state(), ordinary, 8));
  });

  test('new filter scope splits an old interval and rereading restores only the observed heights', () => {
    const original = recordValidatorJHistory(undefined, emptyPage(1, 8));
    const split = recordValidatorJHistory(original, emptyPage(4, 5, otherScope));
    expect(split.emptyRpcRanges).toEqual([range(1, 3), range(4, 5, otherScope), range(6, 8)]);
    expect(hasEmptyRpcCoverage(split, 1, 8, scope)).toBe(false);
    expect(hasEmptyRpcCoverage(split, 4, 5, otherScope)).toBe(true);
    const again = recordValidatorJHistory(split, {
      ...page(2, 6), emptyRpcRanges: [range(2, 4), range(5, 6)],
    });
    expect(again).toEqual(original);
    expect(original.emptyRpcRanges).toEqual([range(1, 8)]);
  });

  test('events invalidate the height even if a different filter later sees an empty page', () => {
    const original = recordValidatorJHistory(undefined, emptyPage(1, 8));
    const observed = recordValidatorJHistory(original, { ...page(4, 4), blocks: [eventBlock(4)] });
    expect(observed.emptyRpcRanges).toEqual([range(1, 3), range(5, 8)]);
    const reread = recordValidatorJHistory(observed, emptyPage(3, 6, otherScope));
    expect(reread.emptyRpcRanges).toEqual([
      range(1, 2), range(3, 3, otherScope), range(5, 6, otherScope), range(7, 8),
    ]);
    expect(hasEmptyRpcCoverage(reread, 4, 4, otherScope)).toBe(false);
  });

  test('neither a previous header, an implicit tip nor a gap creates coverage', () => {
    const partial = recordValidatorJHistory(undefined, emptyPage(3, 5));
    expect(hasEmptyRpcCoverage(partial, 3, 5, scope)).toBe(false);
    const missing = { ...emptyPage(3, 5), headers: page(3, 4).headers! };
    expect(() => recordValidatorJHistory(partial, missing)).toThrow('J_HISTORY_RPC_RANGE_HEADER:5');
    expect(() => recordValidatorJHistory(partial, {
      ...emptyPage(3, 5), blocks: [eventBlock(4)],
    })).toThrow('J_HISTORY_RPC_RANGE_EVENT:4');
  });

  test('WAL observation rejects malformed, ambiguous or impossible claims', () => {
    const data = emptyPage(1, 3);
    const malformed = [
      null, [], {}, [range(0, 3)], [range(2, 1)], [range(1, 4)], [range(1.5, 2)],
      [range(1, 1, '0xf')], [range(1, 1, hash(255).toUpperCase())],
      [{ ...range(1, 1), extra: true }], [range(1, 2), range(2, 3)], [range(2, 2), range(1, 1)],
    ];
    for (const emptyRpcRanges of malformed) {
      const tx = { type: 'observeJRange', data: { ...data, emptyRpcRanges } };
      expect(() => validateRuntimeTx(tx, 'observation')).toThrow('J_HISTORY_RPC_RANGE');
    }
    expect(recordValidatorJHistory(undefined, {
      ...data, headers: [...data.headers!, ...data.headers!],
    })).toEqual(recordValidatorJHistory(undefined, data));
    expect(() => recordValidatorJHistory(undefined, {
      ...data, headers: [...data.headers!, { jHeight: 2, jBlockHash: hash(100) }],
    })).toThrow('J_HISTORY_LOCAL_REORG_AT_BLOCK:2');
  });

  test('pruning clips the certified prefix and rewinding retains no unfinalized evidence', () => {
    const original = recordValidatorJHistory(undefined, emptyPage(1, 8));
    const certified = state();
    certified.lastFinalizedJHeight = 3;
    certified.jHistoryFinality = {
      jurisdictionRef, baseHeight: 0, finalizedThroughHeight: 3, tipBlockHash: hash(3),
      eventHistoryRoot: EMPTY_J_HISTORY_ROOT, proposerSignerId: signerId,
      proposerSignature: '0xcertified', entityHeight: certified.height,
    };
    const clipped = pruneFinalizedValidatorJHistory(original, 3)!;
    expect(clipped.emptyRpcRanges).toEqual([range(4, 8)]);
    expect(recordValidatorJHistory(original, emptyPage(1, 5), certified)).toEqual(clipped);
    expect(pruneFinalizedValidatorJHistory(clipped, 8)).not.toHaveProperty('emptyRpcRanges');
    expect(rewindValidatorJHistory(certified, clipped)).not.toHaveProperty('emptyRpcRanges');
    expect(() => assertValidatorJHistoryIntegrity(certified, original)).toThrow('J_HISTORY_RPC_RANGES_NOT_CANONICAL');
  });

  test('WAL commits the scope, but decoded evidence alone cannot authorize an observation', async () => {
    const tx: RuntimeTx = { type: 'observeJRange', data: emptyPage(1, 8) };
    const restoredTx = validateRuntimeTx(decodeBuffer(encodeBuffer(tx)), 'observation');
    if (restoredTx.type !== 'observeJRange') throw new Error('OBSERVATION_TYPE_CHANGED');
    expect(computeStorageFrameHash(frame(restoredTx))).toBe(computeStorageFrameHash(frame(tx)));
    expect(computeStorageFrameHash(frame({ ...tx, data: emptyPage(1, 8, otherScope) })))
      .not.toBe(computeStorageFrameHash(frame(tx)));
    const env = createEmptyEnv('j-history-empty-rpc-ranges');
    const replica: EntityReplica = { entityId, signerId, state: state(), mempool: [], isProposer: true };
    env.state.eReplicas.set(`${entityId}:${signerId}`, replica);
    await expect(applyRuntimeTx(env, restoredTx))
      .rejects.toThrow('J_AUTHORITY_RUNTIME_TX_EXTERNAL_INGRESS_REJECTED:observeJRange');
    expect(replica.jHistory).toBeUndefined();
    await applyRuntimeTx(env, markLocalJAuthorityRuntimeTx(restoredTx));
    expect(replica.jHistory).toEqual(recordValidatorJHistory(undefined, tx.data));
  });

  test('replica metadata and local forks preserve exact evidence and reject corrupted storage', () => {
    const replica: EntityReplica = {
      entityId, signerId, state: state(), mempool: [], isProposer: true,
      jHistory: recordValidatorJHistory(undefined, emptyPage(1, 8)),
    };
    const restored = validateStorageReplicaMeta(decodeBuffer(encodeReplicaMeta(replica)), 'checkpoint');
    expect(restored.jHistory).toEqual(replica.jHistory);
    const fork = forkEntityReplicaForInput(replica);
    expect(fork.jHistory).toEqual(restored.jHistory);
    expect(fork.jHistory?.emptyRpcRanges?.[0]).not.toBe(replica.jHistory?.emptyRpcRanges?.[0]);
    const history = restored.jHistory!;
    history.emptyRpcRanges = [range(1, 3), range(4, 8)];
    expect(() => validateStorageReplicaMeta(restored, 'checkpoint')).toThrow('J_HISTORY_RPC_RANGES_NOT_CANONICAL');
    history.emptyRpcRanges = [range(1, 8)];
    history.blockHashes.delete(8);
    expect(hasEmptyRpcCoverage(history, 1, 8, scope)).toBe(false);
    expect(() => validateStorageReplicaMeta(restored, 'checkpoint')).toThrow('J_HISTORY_RPC_RANGE_HEADER:8');
  });
});
