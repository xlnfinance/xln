import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { RESPONSE_SECONDS } from '../../core/account/config/dispute-config';
import { crossJCarryAfter, crossJPullWindowEnd } from '../../core/extensions/cross-j/deadlines';
import { HASHLADDER_MAX_FILL_RATIO } from '../../core/protocol/htlc/hash-ladder';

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

test('the proof is about the windows and the ratio that the engine and the contract use', () => {
  const targetEnd = crossJPullWindowEnd(false, 0);
  const windows = [crossJPullWindowEnd(true, 0), targetEnd, targetEnd - crossJCarryAfter(0)];
  const [ws, days, day, M] = proof.match(/ws := (\d+), wt := (\d+) \* (\d+), M := (\d+) }/)!.slice(1).map(Number);
  expect([ws, days! * day!, M]).toEqual(windows);
  expect(windows).toEqual([RESPONSE_SECONDS, 3 * RESPONSE_SECONDS, RESPONSE_SECONDS]);
  const contract = read('jurisdictions/solidity/ClauseEvaluator.sol');
  expect(contract).toContain('SOURCE_REVEAL_SECONDS = 1 days;');
  expect(contract).toContain('TARGET_OPEN_SECONDS = 3 days;');
  expect(proof).toContain(`def R : Nat := ${HASHLADDER_MAX_FILL_RATIO}\n`);
});

test('every theorem that the code and the docs cite is in the proof', () => {
  const theorems = new Set([...proof.matchAll(/^theorem ([\w.]+)/gm)].map(match => match[1]));
  for (const path of CITING_FILES) {
    const text = read(path);
    expect(text).toContain('CrossJ.lean');
    const cited = [...text.matchAll(/`(\w+_(?:safe|loses|harmless|never_rises|never_expires|can_leave|sound))`/g)].map(match => match[1]);
    expect(cited.length).toBeGreaterThan(0);
    expect(cited.filter(name => !theorems.has(name))).toEqual([]);
  }
});

test('nothing in the proof is taken on trust', () => {
  expect(proof).not.toMatch(/\bsorry\b|^\s*(?:axiom|opaque|unsafe|import)\b|native_decide|implemented_by/m);
});
