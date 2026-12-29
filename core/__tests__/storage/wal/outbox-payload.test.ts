import { describe, expect, test } from 'bun:test';
import { rmSync } from 'fs';
import { Level } from 'level';
import { hashHtlcSecret } from '../../../protocol/htlc/utils';
import { compareStableText } from '../../../protocol/serialization';
import type { PreparedHtlcEntry } from '../../../types/entity/htlc-infra-context';
import type { RoutedEntityInput } from '../../../runtime/types';
import {
  RUNTIME_OUTPUT_INDEX_FULL_PERIOD,
  anchorRuntimeOutputIndexes,
  prepareRuntimeOutputRows,
  readRuntimeOutputIndex,
  readRuntimeOutputRows,
  type RuntimeOutputIndex,
} from '../../../node/storage/wal/outbox-payload';
import type { RuntimeDbLike } from '../../../node/storage/types';
import { pruneWalBeforeHeight } from '../../../node/storage/database/lifecycle';
import { MAX_PHYSICAL_STORAGE_VALUE_BYTES } from '../../../node/storage/codec/bounded-value';
import {
  prepareEntityContextPayloadRows,
  readEntityContextPayloads,
} from '../../../node/storage/wal/entity-context-payload';
import {
  decodeRuntimeMachineGraphLeaves,
  prepareRuntimeMachineGraphRows,
  readRuntimeMachineGraph,
} from '../../../node/storage/wal/runtime-machine-graph';
import {
  buildCanonicalRuntimeStateSnapshot,
  buildDurableRuntimeMachineSnapshot,
  buildReplayVerifiableRuntimePostStateView,
  buildStorageRuntimeMachineSnapshot,
  restoreDurableRuntimeSnapshot,
} from '../../../node/storage/wal/snapshot';
import { validateDurableRuntimeMachineSnapshot } from '../../../node/storage/wal/runtime-machine-schema';
import { createEmptyEnv } from '../../../runtime';
import { encodeBuffer } from '../../../node/storage/codec/codec';
import {
  KEY_RUNTIME_MACHINE_LEAF,
  KEY_RUNTIME_OUTPUT_BODY,
  keyEntityContextPayload,
  keyRuntimeOutputIndex,
  parseRuntimeMachineLeafKey,
} from '../../../node/storage/keys';

const ENTITY_ID = `0x${'11'.repeat(32)}`;
const SIGNER_ID = `0x${'22'.repeat(20)}`;
const RUNTIME_HEIGHT = 17;

const output = (tag: string): RoutedEntityInput => ({
  entityId: ENTITY_ID,
  signerId: SIGNER_ID,
  entityTxs: [],
  debugTag: tag,
});

const memoryReader = (rows: ReadonlyArray<Readonly<{ key: Buffer; value: Buffer }>>) => {
  const values = new Map(rows.map(row => [row.key.toString('hex'), row.value]));
  return {
    get: async (key: Buffer): Promise<Buffer | undefined> => {
      const value = values.get(key.toString('hex'));
      return value;
    },
    keys: async function* (options?: { gte?: Buffer; lt?: Buffer; reverse?: boolean }) {
      const keys = [...values.keys()]
        .sort()
        .filter(key => !options?.gte || key >= options.gte.toString('hex'))
        .filter(key => !options?.lt || key < options.lt.toString('hex'));
      if (options?.reverse) keys.reverse();
      for (const key of keys) yield Buffer.from(key, 'hex');
    },
  };
};

describe('Runtime outbox rows', () => {
  test('stores each new body at its position and an ordered index per frame', async () => {
    const left = output('left');
    const right = output('right');
    const prepared = prepareRuntimeOutputRows(7, [left, right, left]);

    expect(prepared.commitment.count).toBe(3);
    expect(prepared.index.refs.map(ref => [ref.storedHeight, ref.position])).toEqual([[7, 0], [7, 1], [7, 2]]);
    expect(prepared.rows.map(row => row.key.toString('hex'))).toEqual([
      '130000000000000007',
      '1a000000000000000700000000',
      '1a000000000000000700000001',
      '1a000000000000000700000002',
    ]);
    const restored = await readRuntimeOutputRows(
      memoryReader(prepared.rows),
      7,
      prepared.commitment,
    );
    expect(restored.map(item => item.debugTag)).toEqual(['left', 'right', 'left']);
  });

  // The Rust engine pins the same bytes in storage/outbox_index.rs.
  test('index rows match the cross-engine vector', () => {
    const first = prepareRuntimeOutputRows(1, [output('a'), output('b')]);
    const second = prepareRuntimeOutputRows(2, [output('b'), output('c'), output('a')], first.index);
    const hashA = 'cfe8131b884c148cb08e73035d2094138b5f03e534c672c2fddbb887a9ed966d';
    const hashB = '9ce5f07ca4b6b7e8271687d149ff4b2c5541ba617b6b5da51b0f682fe3e3593e';
    const hashC = 'd2be98a8aa15a15ab032a92524a55452f9c64a1360e5fcc4ef2dfbb5478f5eac';
    expect([...first.rows, ...second.rows].map(row => [row.key.toString('hex'), row.value.toString('hex')])).toEqual([
      ['130000000000000001',
        `03d4724091a472656673c7597401000000000000000100000000${hashA}000000000000000100000001${hashB}`],
      ['1a000000000000000100000000', first.rows[1]?.value.toString('hex')],
      ['1a000000000000000100000001', first.rows[2]?.value.toString('hex')],
      // Copy b, store c at position 1, copy a.
      ['130000000000000002', `03d4724091a36f707393920101c7217401${hashC}920001`],
      ['1a000000000000000200000001', second.rows[1]?.value.toString('hex')],
    ]);
  });

  test('fails closed on a missing index, a missing body or corrupted bytes', async () => {
    const prepared = prepareRuntimeOutputRows(9, [output('safe')]);
    const [indexRow, bodyRow] = prepared.rows as [typeof prepared.rows[0], typeof prepared.rows[0]];
    await expect(readRuntimeOutputRows(memoryReader([]), 9, prepared.commitment))
      .rejects.toThrow('STORAGE_RUNTIME_OUTPUT_INDEX_MISSING:9');
    await expect(readRuntimeOutputRows(memoryReader([indexRow]), 9, prepared.commitment))
      .rejects.toThrow('STORAGE_RUNTIME_OUTPUT_ROW_MISSING:9:0');
    await expect(readRuntimeOutputRows(memoryReader(prepared.rows), 9, { ...prepared.commitment, count: 2 }))
      .rejects.toThrow('STORAGE_RUNTIME_OUTPUT_COUNT_MISMATCH');

    const corrupted = [indexRow, { ...bodyRow, value: Buffer.from(bodyRow.value.map((byte, index) =>
      index === bodyRow.value.length - 1 ? byte ^ 1 : byte)) }];
    await expect(readRuntimeOutputRows(memoryReader(corrupted), 9, prepared.commitment))
      .rejects.toThrow('STORAGE_RUNTIME_OUTPUT_DIGEST_MISMATCH');
  });

  test('every height reads as it stood while each body is written once', async () => {
    const outbox = (tags: readonly string[]) => tags.map(output);
    // Append, deliver from the middle, reorder, drain, and bring an output back.
    const history: string[][] = [['a'], ['a', 'b'], ['a', 'b', 'c'], ['a', 'c'], ['c', 'a', 'd'], [], ['a']];
    for (let height = history.length + 1; height <= RUNTIME_OUTPUT_INDEX_FULL_PERIOD * 2 + 3; height += 1) {
      history.push(height % 5 === 0 ? ['a', `n${height}`] : [...history.at(-1)!.slice(-3), `n${height}`]);
    }
    const stored: Array<Readonly<{ key: Buffer; value: Buffer }>> = [];
    const commitments = [];
    let parent: RuntimeOutputIndex | null = null;
    for (const [offset, tags] of history.entries()) {
      const prepared = prepareRuntimeOutputRows(offset + 1, outbox(tags), parent);
      const carried = new Set(history[offset - 1] ?? []);
      expect(prepared.rows.filter(row => row.key[0] === KEY_RUNTIME_OUTPUT_BODY))
        .toHaveLength(new Set(tags.filter(tag => !carried.has(tag))).size);
      stored.push(...prepared.rows);
      commitments.push(prepared.commitment);
      parent = prepared.index;
    }
    expect(new Set(stored.map(row => row.key.toString('hex'))).size).toBe(stored.length);

    const reader = memoryReader(stored);
    for (const [offset, tags] of history.entries()) {
      const restored = await readRuntimeOutputRows(reader, offset + 1, commitments[offset]!);
      expect(restored.map(item => item.debugTag)).toEqual(tags);
    }
    // 'a' left at height 6 and came back at 7: the later copy is its own body.
    expect((await readRuntimeOutputIndex(reader, 7))!.refs.map(ref => ref.storedHeight)).toEqual([7]);
    expect((await readRuntimeOutputIndex(reader, 5))!.refs.map(ref => ref.storedHeight)).toEqual([3, 1, 5]);
  });

  test('an outbox above 20,000 waiting peers commits, and the next frame writes only its change', async () => {
    const waiting = Array.from({ length: 20_001 }, (_, index) => output(`peer-${index}`));
    const first = prepareRuntimeOutputRows(1, waiting);
    expect(first.commitment.count).toBe(20_001);

    const next = prepareRuntimeOutputRows(2, [...waiting.slice(1), output('new-peer')], first.index);
    expect(next.commitment.count).toBe(20_001);
    expect(next.rows).toHaveLength(2);
    expect(next.rows.reduce((bytes, row) => bytes + row.value.byteLength, 0)).toBeLessThan(1_000);

    const restored = await readRuntimeOutputRows(memoryReader([...first.rows, ...next.rows]), 2, next.commitment);
    expect(restored.at(0)?.debugTag).toBe('peer-1');
    expect(restored.at(-1)?.debugTag).toBe('new-peer');
  });

  test('anchoring keeps a retained height readable after the frames below it are removed', async () => {
    const first = prepareRuntimeOutputRows(1, [output('kept'), output('delivered')]);
    const second = prepareRuntimeOutputRows(2, [output('kept'), output('late')], first.index);
    const values = new Map([...first.rows, ...second.rows].map(row => [row.key.toString('hex'), row.value]));
    const db = {
      get: async (key: Buffer) => values.get(key.toString('hex')),
      batch: () => {
        const writes: Array<() => void> = [];
        return {
          put: (key: Buffer, value: Buffer) => { writes.push(() => values.set(key.toString('hex'), value)); },
          del: (key: Buffer) => { writes.push(() => values.delete(key.toString('hex'))); },
          write: async () => { for (const write of writes) write(); },
        };
      },
    } as unknown as RuntimeDbLike;

    const { retainedBodyKeys: retained, addedBytes } = await anchorRuntimeOutputIndexes(db, [2, 3]);
    expect(addedBytes).toBeGreaterThan(0);
    for (const key of [...values.keys()]) {
      if (key.startsWith('13') && key !== keyRuntimeOutputIndex(2).toString('hex')) values.delete(key);
      if (key.startsWith('1a') && !retained.has(key)) values.delete(key);
    }
    expect([...values.keys()].filter(key => key.startsWith('1a'))).toHaveLength(2);
    const restored = await readRuntimeOutputRows(db, 2, second.commitment);
    expect(restored.map(item => item.debugTag)).toEqual(['kept', 'late']);
  });

  test('limited retention removes a body only after no retained frame references it', async () => {
    // Height: 1 [kept, early]  2 [kept]  3 [kept, mid]  4 [kept, late]  5 [late]
    const history = [['kept', 'early'], ['kept'], ['kept', 'mid'], ['kept', 'late'], ['late']];
    const path = `/tmp/xln-outbox-prune-${process.pid}-${Date.now()}`;
    const db = new Level<Buffer, Buffer>(path, { keyEncoding: 'buffer', valueEncoding: 'buffer' });
    await db.open();
    try {
      const commitments = [];
      let parent: RuntimeOutputIndex | null = null;
      for (const [offset, tags] of history.entries()) {
        const prepared = prepareRuntimeOutputRows(offset + 1, tags.map(output), parent);
        await db.batch(prepared.rows.map(row => ({ type: 'put' as const, ...row })));
        commitments.push(prepared.commitment);
        parent = prepared.index;
      }
      const bodies = async () => (await db.keys({
        gte: Buffer.from([KEY_RUNTIME_OUTPUT_BODY]),
        lt: Buffer.from([KEY_RUNTIME_OUTPUT_BODY + 1]),
      }).all()).length;
      expect(await bodies()).toBe(4);

      expect(await pruneWalBeforeHeight(db as unknown as RuntimeDbLike, 3)).toBeGreaterThan(0);

      // 'early' and 'mid' left before height 4. 'kept' was stored at height 1 and is still held.
      expect(await bodies()).toBe(2);
      for (const height of [4, 5]) {
        const restored = await readRuntimeOutputRows(db as unknown as RuntimeDbLike, height, commitments[height - 1]!);
        expect(restored.map(item => item.debugTag)).toEqual(history[height - 1]!);
      }
      await expect(readRuntimeOutputRows(db as unknown as RuntimeDbLike, 3, commitments[2]!))
        .rejects.toThrow('STORAGE_RUNTIME_OUTPUT_INDEX_MISSING:3');
    } finally {
      await db.close();
      rmSync(path, { recursive: true, force: true });
    }
  });

  test('chunks one large flat MessagePack row under static owner keys', async () => {
    const large: RoutedEntityInput = {
      ...output('large-batch'),
      entityTxs: [{
        type: 'runtimeOutput',
        data: {
          protocol: 'cross-j',
          sourceEntityId: ENTITY_ID,
          sourceSignerId: SIGNER_ID,
          targetEntityId: ENTITY_ID,
          entityTxs: Array.from({ length: 32 }, (_, index) => ({
            type: 'chat' as const,
            data: { from: ENTITY_ID, message: `${index}:${'x'.repeat(512)}` },
          })),
        },
      }],
    };
    const prepared = prepareRuntimeOutputRows(11, [large]);

    expect(prepared.commitment.count).toBe(1);
    expect(prepared.rows.length).toBeGreaterThan(1);
    expect(prepared.rows.every(row => row.value.byteLength < MAX_PHYSICAL_STORAGE_VALUE_BYTES)).toBe(true);
    const [restored] = await readRuntimeOutputRows(memoryReader(prepared.rows), 11, prepared.commitment);
    expect(restored).toEqual(large);
  });

  test('stores Account frame transactions as bounded typed records', async () => {
    const accountTxs = Array.from({ length: 200 }, (_, index) => ({
      type: 'direct_payment' as const,
      data: {
        tokenId: 1,
        amount: BigInt(index + 1),
        route: [ENTITY_ID, `0x${'44'.repeat(32)}`],
        deliveryMode: 'direct' as const,
        fromEntityId: ENTITY_ID,
        toEntityId: `0x${'44'.repeat(32)}`,
        description: `${index}:${'x'.repeat(512)}`,
      },
    }));
    const large: RoutedEntityInput = {
      ...output('large-account-frame'),
      entityTxs: [{
        type: 'accountInput',
        data: {
          kind: 'ack_frame',
          fromEntityId: ENTITY_ID,
          toEntityId: `0x${'44'.repeat(32)}`,
          domain: { chainId: 31337, depositoryAddress: `0x${'55'.repeat(20)}` },
          disputeConfig: { leftResponseSeconds: 86_400, rightResponseSeconds: 86_400 },
          proposal: {
            frame: {
              height: 1,
              timestamp: 1,
              jHeight: 0,
              accountTxs,
              prevFrameHash: 'genesis',
              accountStateRoot: `0x${'66'.repeat(32)}`,
              stateHash: `0x${'77'.repeat(32)}`,
              byLeft: true,
              deltas: [],
            },
          },
        },
      }],
    };
    const prepared = prepareRuntimeOutputRows(12, [large]);

    expect(prepared.rows.length).toBeGreaterThan(1);
    expect(prepared.rows.every(row => row.value.byteLength < MAX_PHYSICAL_STORAGE_VALUE_BYTES)).toBe(true);
    const [restored] = await readRuntimeOutputRows(memoryReader(prepared.rows), 12, prepared.commitment);
    expect(restored).toEqual(large);
  });

  test('empty outbox still has an explicit stable commitment', async () => {
    const prepared = prepareRuntimeOutputRows(13, []);
    expect(prepared.rows).toHaveLength(1);
    expect(prepared.commitment.count).toBe(0);
    expect(prepared.commitment.digest).toMatch(/^0x[0-9a-f]{64}$/);
    await expect(readRuntimeOutputRows(memoryReader(prepared.rows), 13, prepared.commitment))
      .resolves.toEqual([]);
  });
});

describe('path-addressed Entity replay contexts', () => {
  const preparedHtlcEntries = (length: number): PreparedHtlcEntry[] => {
    const entries = Array.from({ length }, (_, index): PreparedHtlcEntry => {
      const secret = `0x${(index + 1).toString(16).padStart(64, '0')}`;
      return {
        binding: {
          fromEntityId: ENTITY_ID,
          toEntityId: `0x${index.toString(16).padStart(64, '0')}`,
          domain: { chainId: 31337, depositoryAddress: `0x${'aa'.repeat(20)}` },
          accountFrameHash: `0x${'44'.repeat(32)}`,
          accountHeight: index + 1,
          envelopeHash: `0x${'55'.repeat(32)}`,
          hashlock: hashHtlcSecret(secret),
          tokenId: 1,
          amount: 1_000n,
          timelock: 10n,
          revealBeforeHeight: 100,
        },
        outcome: { kind: 'final', secret },
      };
    });
    // All bindings share a frame hash, so their canonical order is the hashlock order.
    return entries.sort((a, b) => compareStableText(a.binding.hashlock, b.binding.hashlock));
  };

  test('round-trips exact replica-bound context without a frame blob', async () => {
    const replicaId = `${ENTITY_ID}:${SIGNER_ID}:2`;
    const context = {
      version: 1 as const,
      proposerReplicaId: `${ENTITY_ID}:${SIGNER_ID}`,
      entityId: ENTITY_ID,
      proposerSignerId: SIGNER_ID,
      parentFrameHash: `0x${'33'.repeat(32)}`,
      height: 2,
      gossipProfiles: [],
      peerAssertions: [],
      htlc: { version: 1 as const, entries: [], originated: [] },
    };
    const prepared = prepareEntityContextPayloadRows(
      RUNTIME_HEIGHT,
      new Map([[replicaId, context]]),
    );
    expect(prepared.refs.size).toBe(1);
    // An empty context is the manifest alone: prepared HTLCs are stored one
    // leaf each, so a frame that prepared none writes no HTLC rows.
    expect(prepared.rows).toHaveLength(1);
    expect(prepared.rows.every(row => row.value.byteLength < MAX_PHYSICAL_STORAGE_VALUE_BYTES)).toBe(true);
    const restored = await readEntityContextPayloads(
      memoryReader(prepared.rows),
      RUNTIME_HEIGHT,
      prepared.refs,
    );
    expect(restored.get(replicaId)).toEqual(context);
  });

  test('a wide batch of prepared HTLCs stays inside the record cap', async () => {
    const replicaId = `${ENTITY_ID}:${SIGNER_ID}:2`;
    const entries = preparedHtlcEntries(120);
    const context = {
      version: 1 as const,
      proposerReplicaId: `${ENTITY_ID}:${SIGNER_ID}`,
      entityId: ENTITY_ID,
      proposerSignerId: SIGNER_ID,
      parentFrameHash: `0x${'33'.repeat(32)}`,
      height: 2,
      gossipProfiles: [],
      peerAssertions: [],
      htlc: { version: 1 as const, entries, originated: [] },
    };
    const prepared = prepareEntityContextPayloadRows(RUNTIME_HEIGHT, new Map([[replicaId, context]]));
    // One leaf per entry, two digest pages, one manifest.
    expect(prepared.rows).toHaveLength(entries.length + 3);
    expect(prepared.rows.every(row => row.value.byteLength < MAX_PHYSICAL_STORAGE_VALUE_BYTES)).toBe(true);
    const restored = await readEntityContextPayloads(
      memoryReader(prepared.rows), RUNTIME_HEIGHT, prepared.refs,
    );
    expect(restored.get(replicaId)).toEqual(context);
  });

  test('a manifest wider than one physical row is bounded on disk and reads back whole', async () => {
    const replicaId = `${ENTITY_ID}:${SIGNER_ID}:2`;
    // 25,000 prepared HTLCs → 391 digest pages → a manifest past the 10 KB row cap
    // (a 2,000-tx Hub frame listed ~370 pages and halted the Runtime).
    const entries = preparedHtlcEntries(25_000);
    const context = {
      version: 1 as const,
      proposerReplicaId: `${ENTITY_ID}:${SIGNER_ID}`,
      entityId: ENTITY_ID,
      proposerSignerId: SIGNER_ID,
      parentFrameHash: `0x${'33'.repeat(32)}`,
      height: 2,
      gossipProfiles: [],
      peerAssertions: [],
      htlc: { version: 1 as const, entries, originated: [] },
    };
    const prepared = prepareEntityContextPayloadRows(RUNTIME_HEIGHT, new Map([[replicaId, context]]));
    const manifestKey = keyEntityContextPayload(RUNTIME_HEIGHT, replicaId, 'manifest', 0);
    const manifestRow = prepared.rows.find(row => row.key.equals(manifestKey));
    expect(manifestRow).toBeDefined();
    // Every physical row, the manifest included, stays under the record cap; the
    // manifest's chunk rows carry the rest of it.
    expect(prepared.rows.every(row => row.value.byteLength < MAX_PHYSICAL_STORAGE_VALUE_BYTES)).toBe(true);
    expect(prepared.rows.length).toBeGreaterThan(entries.length + Math.ceil(entries.length / 64) + 1);
    const restored = await readEntityContextPayloads(
      memoryReader(prepared.rows), RUNTIME_HEIGHT, prepared.refs,
    );
    expect(restored.get(replicaId)).toEqual(context);
  });

  test('binds catch-up context to the recipient Entity without rewriting its proposer', async () => {
    const proposerReplicaId = `${ENTITY_ID}:${SIGNER_ID}`;
    const recipientReplicaId = `${ENTITY_ID}:0x${'55'.repeat(20)}:2`;
    const context = {
      version: 1 as const,
      proposerReplicaId,
      entityId: ENTITY_ID,
      proposerSignerId: SIGNER_ID,
      parentFrameHash: `0x${'33'.repeat(32)}`,
      height: 2,
      gossipProfiles: [],
      peerAssertions: [],
      htlc: { version: 1 as const, entries: [], originated: [] },
    };
    const prepared = prepareEntityContextPayloadRows(
      RUNTIME_HEIGHT,
      new Map([[recipientReplicaId, context]]),
    );
    const restored = await readEntityContextPayloads(
      memoryReader(prepared.rows),
      RUNTIME_HEIGHT,
      prepared.refs,
    );
    expect(restored.get(recipientReplicaId)?.proposerReplicaId)
      .toBe(proposerReplicaId);
  });

  test('in-process skip encodes the same rows as a second parse', () => {
    const replicaId = `${ENTITY_ID}:${SIGNER_ID}:2`;
    const context = {
      version: 1 as const,
      proposerReplicaId: `${ENTITY_ID}:${SIGNER_ID}`,
      entityId: ENTITY_ID,
      proposerSignerId: SIGNER_ID,
      parentFrameHash: `0x${'33'.repeat(32)}`,
      height: 2,
      gossipProfiles: [],
      peerAssertions: [],
      htlc: { version: 1 as const, entries: [], originated: [] },
    };
    const parsed = prepareEntityContextPayloadRows(RUNTIME_HEIGHT, new Map([[replicaId, context]]));
    const skipped = prepareEntityContextPayloadRows(RUNTIME_HEIGHT, new Map([[replicaId, context]]), true);
    expect([...skipped.refs.entries()]).toEqual([...parsed.refs.entries()]);
    expect(skipped.rows.map(row => row.value.toString('hex')))
      .toEqual(parsed.rows.map(row => row.value.toString('hex')));
  });

  test('in-process skip still binds the replica identity', () => {
    const wrongReplicaId = `${`0x${'44'.repeat(32)}`}:${SIGNER_ID}:2`;
    expect(() => prepareEntityContextPayloadRows(RUNTIME_HEIGHT, new Map([[wrongReplicaId, {
      version: 1,
      proposerReplicaId: `${ENTITY_ID}:${SIGNER_ID}`,
      entityId: ENTITY_ID,
      proposerSignerId: SIGNER_ID,
      parentFrameHash: `0x${'33'.repeat(32)}`,
      height: 2,
      gossipProfiles: [],
      peerAssertions: [],
      htlc: { version: 1, entries: [], originated: [] },
    }]]), true)).toThrow('STORAGE_ENTITY_CONTEXT_REPLICA_BINDING');
  });

  test('rejects a context stored under another replica identity', () => {
    const wrongReplicaId = `${`0x${'44'.repeat(32)}`}:${SIGNER_ID}:2`;
    expect(() => prepareEntityContextPayloadRows(RUNTIME_HEIGHT, new Map([[wrongReplicaId, {
      version: 1,
      proposerReplicaId: `${ENTITY_ID}:${SIGNER_ID}`,
      entityId: ENTITY_ID,
      proposerSignerId: SIGNER_ID,
      parentFrameHash: `0x${'33'.repeat(32)}`,
      height: 2,
      gossipProfiles: [],
      peerAssertions: [],
      htlc: { version: 1, entries: [], originated: [] },
    }]]))).toThrow('STORAGE_ENTITY_CONTEXT_REPLICA_BINDING');
  });

  test('a stored context names the exact Entity height of its frame', () => {
    const context = {
      version: 1 as const,
      proposerReplicaId: `${ENTITY_ID}:${SIGNER_ID}`,
      entityId: ENTITY_ID,
      proposerSignerId: SIGNER_ID,
      parentFrameHash: `0x${'33'.repeat(32)}`,
      height: 2,
      gossipProfiles: [],
      peerAssertions: [],
      htlc: { version: 1 as const, entries: [], originated: [] },
    };
    const prepare = (suffix: string) => () => prepareEntityContextPayloadRows(
      RUNTIME_HEIGHT, new Map([[`${ENTITY_ID}:${SIGNER_ID}${suffix}`, context]]),
    );
    expect(prepare(':2')).not.toThrow();
    expect(prepare(':3')).toThrow('STORAGE_ENTITY_CONTEXT_REPLICA_BINDING');
    for (const suffix of ['', ':0', ':02', ':+2', ':9007199254740992', ':2:1']) {
      expect(prepare(suffix)).toThrow('STORAGE_ENTITY_CONTEXT_REPLICA_ID_INVALID');
    }
  });

  test('uses a permanent logical key while the committed digest verifies changing bytes', async () => {
    const replicaId = `${ENTITY_ID}:${SIGNER_ID}:2`;
    const base = {
      version: 1 as const,
      proposerReplicaId: `${ENTITY_ID}:${SIGNER_ID}`,
      entityId: ENTITY_ID,
      proposerSignerId: SIGNER_ID,
      parentFrameHash: `0x${'33'.repeat(32)}`,
      height: 2,
      gossipProfiles: [],
      peerAssertions: [],
      htlc: { version: 1 as const, entries: [], originated: [] },
    };
    const first = prepareEntityContextPayloadRows(RUNTIME_HEIGHT, new Map([[replicaId, base]]));
    const second = prepareEntityContextPayloadRows(
      RUNTIME_HEIGHT,
      new Map([[replicaId, { ...base, parentFrameHash: `0x${'34'.repeat(32)}` }]]),
    );
    const expectedKey = keyEntityContextPayload(RUNTIME_HEIGHT, replicaId, 'manifest', 0);
    expect(first.rows[0]?.key).toEqual(expectedKey);
    expect(second.rows[0]?.key).toEqual(expectedKey);
    expect(first.refs.get(replicaId)).not.toBe(second.refs.get(replicaId));
    const manifest = first.rows[0]!;
    const corrupted = [{
      ...manifest,
      value: Buffer.from(manifest.value.map((byte, index) =>
        index === manifest.value.length - 1 ? byte ^ 1 : byte)),
    }];
    await expect(readEntityContextPayloads(
      memoryReader(corrupted), RUNTIME_HEIGHT, first.refs,
    )).rejects.toThrow('STORAGE_ENTITY_CONTEXT_PAYLOAD_HASH_MISMATCH');
  });
});

describe('Patricia-addressed Runtime checkpoints', () => {
  test('keeps transport bodies and route keys out of the bounded WAL graph', () => {
    const largeOutput = {
      ...output('large-transport'),
      debugTag: 'x'.repeat(12_000),
    };
    const env = createEmptyEnv('runtime-machine-bounded-outbox');
    env.pendingNetworkOutputs = [largeOutput];

    const machine = buildDurableRuntimeMachineSnapshot(env);
    expect(machine['pendingNetworkOutputs']).toBeUndefined();
    expect(prepareRuntimeMachineGraphRows(machine).rows.every(
      row => row.value.byteLength < 10_000,
    )).toBe(true);
    expect(buildStorageRuntimeMachineSnapshot(env)).toEqual(machine);
  });

  test('RAM transport queues cannot change durable machine/root while runtimeOutputs payload stays separate', () => {
    const env = createEmptyEnv('runtime-machine-queue-isolation');
    const queued = output('ram-queue-body');
    const emptyMachine = buildDurableRuntimeMachineSnapshot(env);
    const emptyCheckpoint = buildCanonicalRuntimeStateSnapshot(env);
    const emptyView = buildReplayVerifiableRuntimePostStateView(env);
    const emptyRoot = prepareRuntimeMachineGraphRows(emptyMachine).root;
    const emptyOutbox = prepareRuntimeOutputRows(3, []);

    env.pendingNetworkOutputs = [queued];

    const queuedMachine = buildDurableRuntimeMachineSnapshot(env);
    const queuedCheckpoint = buildCanonicalRuntimeStateSnapshot(env);
    const queuedView = buildReplayVerifiableRuntimePostStateView(env);
    const queuedRoot = prepareRuntimeMachineGraphRows(queuedMachine).root;
    const queuedOutbox = prepareRuntimeOutputRows(3, [queued]);

    expect(queuedMachine).toEqual(emptyMachine);
    expect(queuedCheckpoint).toEqual(emptyCheckpoint);
    expect(queuedView).toEqual(emptyView);
    expect(queuedRoot).toEqual(emptyRoot);
    expect(queuedMachine['pendingNetworkOutputs']).toBeUndefined();
    expect(queuedOutbox.commitment.digest).not.toBe(emptyOutbox.commitment.digest);
    expect(queuedOutbox.commitment.count).toBe(1);
    expect(emptyOutbox.commitment.count).toBe(0);

    const restored = createEmptyEnv('runtime-machine-queue-isolation-restored');
    restoreDurableRuntimeSnapshot(restored, queuedMachine);
    expect(restored.pendingNetworkOutputs).toEqual([]);
    expect(() => validateDurableRuntimeMachineSnapshot({
      ...queuedMachine,
      pendingNetworkOutputs: [queued],
    }, 'RUNTIME_MACHINE')).toThrow('RUNTIME_MACHINE_FIELDS');
  });

  test('restores an exact validated machine without a frame blob', async () => {
    const machine = buildDurableRuntimeMachineSnapshot(
      createEmptyEnv('runtime-machine-fields'),
    );
    const prepared = prepareRuntimeMachineGraphRows(machine);
    if (!prepared.root) throw new Error('TEST_RUNTIME_MACHINE_ROOT_MISSING');
    expect(prepared.root.leafCount).toBeGreaterThan(0);
    expect(prepared.rows.every(row => row.value.byteLength < 10_000)).toBe(true);
    const restored = await readRuntimeMachineGraph(
      memoryReader(prepared.rows),
      prepared.root,
    );
    expect(restored).toEqual(machine);
  });

  test('exported Runtime leaves preserve the authenticated machine and reject altered ownership evidence', () => {
    const env = createEmptyEnv('runtime-machine-exported-leaves');
    env.infrastructure = { entityEncryptionSeeds: new Map([['0x' + '12'.repeat(32), '0x' + '34'.repeat(64)]]) };
    const machine = buildDurableRuntimeMachineSnapshot(env);
    const prepared = prepareRuntimeMachineGraphRows(machine);
    if (!prepared.root) throw new Error('TEST_RUNTIME_MACHINE_ROOT_MISSING');
    const root = prepared.root;
    const leaves = prepared.rows
      .filter(row => row.key[0] === KEY_RUNTIME_MACHINE_LEAF)
      .map(row => ({ pathBytes: parseRuntimeMachineLeafKey(row.key).payload, valueBytes: row.value }));
    const first = leaves[0];
    if (!first) throw new Error('TEST_RUNTIME_MACHINE_LEAF_MISSING');

    expect(decodeRuntimeMachineGraphLeaves(leaves, root)).toEqual(machine);
    expect(() => decodeRuntimeMachineGraphLeaves([...leaves, first], root))
      .toThrow('PERSISTENT_RADIX_DUPLICATE_KEY');
    expect(() => decodeRuntimeMachineGraphLeaves(leaves.slice(1), root))
      .toThrow('STORAGE_RUNTIME_MACHINE_GRAPH_ROOT_MISMATCH');
    expect(() => decodeRuntimeMachineGraphLeaves(leaves, { ...root, leafCount: root.leafCount + 1 }))
      .toThrow('STORAGE_RUNTIME_MACHINE_GRAPH_ROOT_MISMATCH');
    const changed = leaves.map((row, index) => index === 0
      ? { ...row, valueBytes: encodeBuffer({ kind: 'atom', value: 'changed' }) }
      : row);
    expect(() => decodeRuntimeMachineGraphLeaves(changed, root))
      .toThrow('STORAGE_RUNTIME_MACHINE_GRAPH_ROOT_MISMATCH');
    expect(() => decodeRuntimeMachineGraphLeaves([
      { ...first, pathBytes: Buffer.from([0x03, 0xdc, 0x00, 0x00]) },
    ], root)).toThrow('STORAGE_RUNTIME_MACHINE_LEAF_PATH_NON_CANONICAL');
  });

  test('restores own properties named like Object.prototype members', async () => {
    const names = JSON.parse('{"__proto__":{"own":1},"constructor":2,"toString":3}') as Record<string, unknown>;
    const machine = {
      ...buildDurableRuntimeMachineSnapshot(createEmptyEnv('runtime-machine-names')),
      infrastructure: { pendingAuditEvents: new Map([['names', names]]) },
    };
    const prepared = prepareRuntimeMachineGraphRows(machine);
    if (!prepared.root) throw new Error('TEST_RUNTIME_MACHINE_ROOT_MISSING');
    const restored = await readRuntimeMachineGraph(memoryReader(prepared.rows), prepared.root);
    const { pendingAuditEvents } = restored['infrastructure'] as typeof machine.infrastructure;
    expect(Object.entries(pendingAuditEvents.get('names')!).sort()).toEqual(Object.entries(names).sort());
  });

  test('stores a previously oversized infrastructure map as bounded graph rows', async () => {
    const env = createEmptyEnv('runtime-machine-large-infrastructure');
    env.infrastructure = {
      entityEncryptionSeeds: new Map(Array.from({ length: 1024 }, (_, index) => [
        `0x${index.toString(16).padStart(64, '0')}`,
        `0x${index.toString(16).padStart(128, '0')}`,
      ])),
    };
    const machine = buildDurableRuntimeMachineSnapshot(env);
    expect(encodeBuffer(machine['infrastructure']).byteLength).toBeGreaterThan(100_000);

    const prepared = prepareRuntimeMachineGraphRows(machine);
    if (!prepared.root) throw new Error('TEST_RUNTIME_MACHINE_ROOT_MISSING');
    expect(prepared.rows.every(row => row.value.byteLength < 10_000)).toBe(true);
    expect(await readRuntimeMachineGraph(memoryReader(prepared.rows), prepared.root))
      .toEqual(machine);
  });
});
