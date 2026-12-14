import { describe, expect, test } from 'bun:test';

import {
  EntityCollectionCandidateMap,
  PersistentEntityCollectionMap,
  ensureEntityCollectionCandidate,
} from '../../../entity/state/persistent-collection-map';
import { hexToBytes } from '../../../support/bytes/hex-bytes';

describe('persistent Entity collection radix', () => {
  test('path-copies one dirty value and preserves the certified root', () => {
    const base = PersistentEntityCollectionMap.from(new Map([
      ['aa', { amount: 1n }],
      ['ab', { amount: 2n }],
      ['ff', { amount: 3n }],
    ]));
    const root = base.rootHash();
    const candidate = new EntityCollectionCandidateMap(base, value => ({ ...value }));
    candidate.getForWrite('ab')!.amount = 9n;
    const committed = candidate.sealCandidate();

    expect(base.rootHash()).toBe(root);
    expect(base.get('ab')?.amount).toBe(2n);
    expect(committed.get('ab')?.amount).toBe(9n);
    expect(committed.rootHash()).not.toBe(root);
  });

  test('rejection is allocation-only and never mutates the committed value', () => {
    const base = PersistentEntityCollectionMap.from(new Map([['lock', { done: false }]]));
    const candidate = new EntityCollectionCandidateMap(base, value => ({ ...value }));
    candidate.getForWrite('lock')!.done = true;
    expect(base.get('lock')?.done).toBeFalse();
  });

  test('rejects a leaf that cannot map to one bounded LevelDB record', () => {
    const candidate = new EntityCollectionCandidateMap(
      PersistentEntityCollectionMap.empty<{ payload: string }>(),
      value => ({ ...value }),
    );
    candidate.set('oversized', { payload: 'x'.repeat(10_000) });
    expect(() => candidate.rootHash()).toThrow('ENTITY_COLLECTION_LEAF_TOO_LARGE');
  });

  test('ensureEntityCollectionCandidate creates a writable overlay for a missing collection', () => {
    const candidate = ensureEntityCollectionCandidate<{ amount: bigint }>(
      undefined,
      value => ({ ...value }),
    );
    candidate.set('aa', { amount: 1n });
    expect(candidate.getForWrite('aa')?.amount).toBe(1n);
    expect(() => ensureEntityCollectionCandidate(
      PersistentEntityCollectionMap.empty<{ amount: bigint }>(),
      value => ({ ...value }),
    )).toThrow('ENTITY_COLLECTION_WRITE_OUTSIDE_CANDIDATE');
  });

  test('paybook key codec uses the raw 32-byte hashlock', () => {
    const hashlock = `0x${'ab'.repeat(32)}`;
    const paybook = PersistentEntityCollectionMap.from(
      new Map([[hashlock, { amount: 1n }]]),
      'paybookHashlock',
    );
    const leaf = [...paybook.nodeRecords()].find(record => record.kind === 'leaf');
    expect(leaf?.keyBytes).toEqual(hexToBytes(hashlock));
    expect(() => PersistentEntityCollectionMap.from(
      new Map([[hashlock.toUpperCase(), { amount: 1n }]]),
      'paybookHashlock',
    )).toThrow('PAYBOOK_HASHLOCK_KEY_INVALID');
  });

  test('diffing candidate seals reuses singleton options and invalidates #projection on in-place draft claims', () => {
    for (const codec of ['text', 'paybookHashlock'] as const) {
      const keyA = codec === 'paybookHashlock' ? `0x${'11'.repeat(32)}` : 'lock-a';
      const keyB = codec === 'paybookHashlock' ? `0x${'22'.repeat(32)}` : 'lock-b';
      const base = PersistentEntityCollectionMap.from(
        new Map([[keyA, { amount: 1n }], [keyB, { amount: 2n }]]),
        codec,
      );
      const candidate = new EntityCollectionCandidateMap(base, value => ({ ...value }));
      const draft = candidate.getForWrite(keyA);
      if (!draft) throw new Error('TEST_DRAFT_MISSING');
      draft.amount = 5n;
      // Inspect rootHash halfway through, then re-claim the same already-mutable draft and mutate in place.
      const midRoot = candidate.rootHash();
      const draftAgain = candidate.getForWrite(keyA);
      if (!draftAgain) throw new Error('TEST_DRAFT_MISSING_AGAIN');
      draftAgain.amount = 9n;
      const committed = candidate.sealCandidate();
      expect(committed.rootHash()).not.toBe(midRoot);
      expect(committed.get(keyA)?.amount).toBe(9n);
      const diff = committed.nodeChangesSince(base);
      expect(diff.puts.some(record => record.kind === 'leaf' && record.key === keyA)).toBe(true);
    }
  });

  test('entries() yields explicit null values rather than falling back to base', () => {
    const base = PersistentEntityCollectionMap.from<number | null>(new Map([['k', 1]]));
    const candidate = new EntityCollectionCandidateMap<number | null>(base, value => value);
    candidate.set('k', null);
    expect([...candidate.entries()]).toEqual([['k', null]]);
  });
});
