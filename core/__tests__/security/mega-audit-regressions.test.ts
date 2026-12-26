import { describe, expect, test } from 'bun:test';
import { RecencyMemo } from '../../support/collections/recency-memo';
import {
  buildHashLadderProof,
  encodeHashLadderPartialBinary,
  revealHashLadder,
} from '../../protocol/htlc/hash-ladder';
import { PersistentRadixValueMap } from '../../protocol/state/persistent-radix-value-map';
import { computeIntegrityDigest } from '../../support/bytes/integrity-checksum';

describe('mega-audit deterministic regressions', () => {
  test('RecencyMemo accounts overwrite and delete byte deltas without premature rotation', () => {
    // Each 50-char string is ~132 bytes (32 + 50*2). Budget 400 bytes fits 2 entries comfortably.
    const memo = new RecencyMemo<string, string>(16, 400);
    const val = 'a'.repeat(50);
    memo.set('k1', val);
    for (let i = 0; i < 10; i += 1) {
      memo.set('k1', val);
    }
    expect(memo.size).toBe(1);
    memo.set('k2', val);
    expect(memo.size).toBe(2);
    memo.delete('k1');
    expect(memo.has('k1')).toBe(false);
    expect(memo.size).toBe(1);
    memo.set('k3', val);
    expect(memo.has('k2')).toBe(true);
    expect(memo.has('k3')).toBe(true);
  });

  test('hash-ladder rejects non-integer and out-of-range fill ratios loudly', () => {
    const proof = buildHashLadderProof('mega-audit-seed');
    for (const bad of [Number.NaN, -1, 65_536, 1.5, Number.POSITIVE_INFINITY]) {
      expect(() => revealHashLadder(proof, bad)).toThrow('HASHLADDER_RATIO_INVALID');
      expect(() => encodeHashLadderPartialBinary(bad, proof.nibbleBases)).toThrow('HASHLADDER_RATIO_INVALID');
    }
    expect(revealHashLadder(proof, 0).fillRatio).toBe(0);
    expect(revealHashLadder(proof, 65_535).fillRatio).toBe(65_535);
  });

  test('PersistentRadixValueMap node diff ordering is locale-independent ASCII', () => {
    const encoder = new TextEncoder();
    const options = {
      radix: 16,
      ownKey: (key: string): string => key,
      keyBytes: (key: string): Uint8Array => encoder.encode(key),
      valueHash: (value: string): string => value,
      ownValue: (value: string): string => value,
    };
    const empty = PersistentRadixValueMap.empty<string, string>(options);
    const map = empty
      .updated('alpha', computeIntegrityDigest(encoder.encode('1')))
      .updated('beta', computeIntegrityDigest(encoder.encode('2')))
      .updated('gamma', computeIntegrityDigest(encoder.encode('3')));
    const diff = map.nodeChangesSince(empty);
    expect(diff.puts.length).toBeGreaterThan(0);
    expect(diff.dels).toEqual([]);
    const compareExpected = (
      left: { path: readonly number[]; kind: string },
      right: { path: readonly number[]; kind: string },
    ): number => {
      const limit = Math.min(left.path.length, right.path.length);
      for (let i = 0; i < limit; i += 1) {
        const delta = left.path[i]! - right.path[i]!;
        if (delta !== 0) return delta;
      }
      if (left.path.length !== right.path.length) return left.path.length - right.path.length;
      return left.kind < right.kind ? -1 : left.kind > right.kind ? 1 : 0;
    };
    expect(diff.puts).toEqual([...diff.puts].sort(compareExpected));
  });
});
