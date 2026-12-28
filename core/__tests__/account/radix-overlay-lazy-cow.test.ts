import { expect, test } from 'bun:test';
import {
  beginAccountCollectionOverlay,
  discardAccountCollectionOverlay,
  isAccountCollectionDraft,
  prepareAccountCollectionOverlay,
} from '../../account/state/account-overlay-map';
import { PersistentAccountStateMap } from '../../account/state/persistent-state-map';
import { publishAccountOverlay } from '../../account/state/candidate-overlay';
import { beginRadixOverlay, discardRadixOverlay } from '../../protocol/state/radix-overlay';
import type { AccountReplica } from '../../types/account';

const makeStringMap = () => PersistentAccountStateMap.empty<string, string>('locks');

test('untouched overlay preserves base identity, reads without folding, and enforces lifecycle', () => {
  const base = makeStringMap().updated('a', '1').updated('b', '2');
  const owner = beginAccountCollectionOverlay(base);
  expect(isAccountCollectionDraft(owner)).toBe(true);
  expect(owner.size).toBe(2);
  expect(owner.get('a')).toBe('1');
  expect(owner.has('b')).toBe(true);
  expect(owner.has('missing')).toBe(false);
  expect([...owner.entries()]).toEqual([['a', '1'], ['b', '2']]);

  const radixOwner = beginRadixOverlay(base.radixValuesForOverlay());
  expect([
    ...radixOwner.view.entriesWithPrefix(base.radixValuesForOverlay().prepareKey('a').keyBytes),
  ]).toEqual([['a', '1']]);
  discardRadixOverlay(radixOwner);

  const prepared = prepareAccountCollectionOverlay(owner);
  expect(prepared).toBe(base);
  expect(() => owner.get('a')).toThrow('RADIX_OVERLAY_NOT_ACTIVE:prepared');
  expect(() => owner.put('c', '3')).toThrow('RADIX_OVERLAY_NOT_ACTIVE:prepared');

  const discarded = beginAccountCollectionOverlay(base);
  discardAccountCollectionOverlay(discarded);
  expect(() => discarded.size).toThrow('RADIX_OVERLAY_NOT_ACTIVE:discarded');
  expect(() => discarded.del('a')).toThrow('RADIX_OVERLAY_NOT_ACTIVE:discarded');
});

test('put -> del -> put and put -> reset -> put isolate base and match exact values', () => {
  const base = makeStringMap().updated('a', '1').updated('b', '2');
  const owner = beginAccountCollectionOverlay(base);
  owner.put('c', '3');
  expect(owner.del('a')).toBe(true);
  owner.put('a', '10');
  expect(owner.size).toBe(3);
  expect(base.get('a')).toBe('1');
  expect(base.has('c')).toBe(false);

  owner.reset();
  expect(owner.size).toBe(0);
  expect([...owner.entries()]).toEqual([]);
  owner.put('z', '99');
  const prepared = prepareAccountCollectionOverlay(owner);
  expect([...prepared.entries()]).toEqual([['z', '99']]);
  expect([...base.entries()]).toEqual([['a', '1'], ['b', '2']]);
});

test('publishAccountOverlay preserves exact own-key absence when value is undefined', () => {
  const live = { proofHeader: { fromEntity: '0x01', toEntity: '0x02', nextProofNonce: 1 } } as unknown as AccountReplica;
  const prepared = {
    proofHeader: { fromEntity: '0x01', toEntity: '0x02', nextProofNonce: 2 },
    settlementWorkspace: undefined,
  } as unknown as AccountReplica;
  publishAccountOverlay(live, prepared);
  expect(Object.hasOwn(live, 'settlementWorkspace')).toBe(false);
  expect(live.proofHeader.nextProofNonce).toBe(2);
});
