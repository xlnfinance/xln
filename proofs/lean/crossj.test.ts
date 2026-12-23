import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { CROSS_J_LEG_MARGIN, crossJDeadlines, crossJSourceClaimAt } from '../../core/extensions/cross-j/deadlines';
import { HASHLADDER_MAX_FILL_RATIO } from '../../core/protocol/htlc/hash-ladder';
import { toUnixMs } from '../../core/protocol/units';

// Lean itself runs in check.sh. These tests keep the proof and the code about the same protocol.
const read = (path: string): string => readFileSync(resolve(import.meta.dir, '../..', path), 'utf8');
const proof = read('proofs/lean/CrossJ.lean');

const CITING_FILES = [
  'core/runtime/admit/entity-input-atomic.ts',
  'core/extensions/cross-j/deadlines.ts',
  'core/entity/tx/handlers/account-cross-j-followups.ts',
  'rscore/crates/engine/src/cross_j_route.rs',
  'rscore/crates/runtime/src/machine/apply/cross_j_pairs.rs',
  'docs/consensus-invariants.md',
  'docs/rejected-ideas.md',
];

test('the proof is about the deadlines and the ratio the engine uses', () => {
  const terms = proof.match(/sourceDeadline := expiry \+ 2 \* (\d+), gap := (\d+), lead := (\d+), M := (\d+) }/);
  expect(terms?.slice(1).map(Number)).toEqual(Array(4).fill(CROSS_J_LEG_MARGIN));
  const { source, target } = crossJDeadlines(toUnixMs(1_000_000));
  expect([source, target - source, source - crossJSourceClaimAt(source) / 1_000])
    .toEqual([1_000 + 2 * CROSS_J_LEG_MARGIN, CROSS_J_LEG_MARGIN, CROSS_J_LEG_MARGIN]);
  expect(proof).toContain(`def R : Nat := ${HASHLADDER_MAX_FILL_RATIO}\n`);
});

test('every theorem that the code and the docs cite is in the proof', () => {
  const theorems = new Set([...proof.matchAll(/^theorem ([\w.]+)/gm)].map(match => match[1]));
  for (const path of CITING_FILES) {
    const text = read(path);
    expect(text).toContain('CrossJ.lean');
    const cited = [...text.matchAll(/`(\w+_(?:safe|loses|harmless|never_rises))`/g)].map(match => match[1]);
    expect(cited.length).toBeGreaterThan(0);
    expect(cited.filter(name => !theorems.has(name))).toEqual([]);
  }
});

test('nothing in the proof is taken on trust', () => {
  expect(proof).not.toMatch(/\bsorry\b|^\s*(?:axiom|opaque|unsafe|import)\b|native_decide|implemented_by/m);
});
