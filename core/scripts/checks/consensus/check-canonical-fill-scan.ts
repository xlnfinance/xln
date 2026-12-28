#!/usr/bin/env bun

import { readFileSync } from 'node:fs';

import {
  CROSS_J_MAX_FILL_RATIO,
  applyCrossJurisdictionFillProgress,
  crossJurisdictionFillRatioAfter,
  getCrossJurisdictionCommittedFillAmounts,
  getCrossJurisdictionCommittedProofRatio,
} from '../../../extensions/cross-j';
import { HASHLADDER_MAX_FILL_RATIO } from '../../../protocol/htlc/hash-ladder';
import { MAX_SWAP_FILL_RATIO, exactFillRatioToUint16 } from '../../../books/swap/swap-execution';
import { UINT16_MAX } from '../../../config/constants';
import type { CrossJurisdictionSwapRoute } from '../../../types/cross-jurisdiction';

const readText = (path: string): string => {
  if (path !== 'core/__tests__/audit-failfast-regressions.test.ts') return readFileSync(path, 'utf8');
  return [
    'core/__tests__/testing/audit/audit-failfast-regressions-part-1.test.ts',
    'core/__tests__/testing/audit/audit-failfast-regressions-part-2.test.ts',
    'core/__tests__/testing/audit/audit-failfast-regressions-part-3.test.ts',
    'core/__tests__/testing/audit/audit-failfast-regressions-part-4.test.ts',
    'core/__tests__/testing/audit/audit-failfast-regressions-part-5.test.ts',
    'core/__tests__/testing/audit/audit-failfast-regressions-part-6.test.ts',
  ].map(file => readFileSync(file, 'utf8')).join('\n');
};

const requireCondition = (condition: unknown, message: string): void => {
  if (!condition) throw new Error(message);
};

const assertIncludes = (text: string, needle: string, path: string): void => {
  if (!text.includes(needle)) throw new Error(`${path} is missing required text: ${needle}`);
};

const assertNotMatches = (text: string, pattern: RegExp, path: string): void => {
  const match = text.match(pattern);
  if (match) throw new Error(`${path} contains forbidden raw ratio literal: ${match[0]}`);
};

const assertThrows = (fn: () => unknown, expected: string): void => {
  try {
    fn();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    requireCondition(message.includes(expected), `expected ${expected}, got ${message}`);
    return;
  }
  throw new Error(`expected throw containing ${expected}`);
};

const makeRoute = (overrides: Partial<CrossJurisdictionSwapRoute> = {}): CrossJurisdictionSwapRoute => ({
  orderId: 'canonical-fill-scan',
  source: {
    jurisdiction: 'stack:1:0x1111111111111111111111111111111111111111',
    entityId: 'source-user',
    counterpartyEntityId: 'source-hub',
    tokenId: 2,
    amount: 40_000_000_000_000_000n,
  },
  target: {
    jurisdiction: 'stack:2:0x2222222222222222222222222222222222222222',
    entityId: 'target-hub',
    counterpartyEntityId: 'target-user',
    tokenId: 1,
    amount: 100_000_000_000_000_000_000n,
  },
  status: 'resting',
  createdAt: 1_000,
  updatedAt: 1_000,
  expiresAt: 61_000,
  ...overrides,
} as CrossJurisdictionSwapRoute);

requireCondition(UINT16_MAX === 0xffff, 'UINT16_MAX must be uint16 max');
requireCondition(MAX_SWAP_FILL_RATIO === UINT16_MAX, 'swap fill ratio must be uint16 max');
requireCondition(HASHLADDER_MAX_FILL_RATIO === UINT16_MAX, 'hash-ladder fill ratio must be uint16 max');
requireCondition(CROSS_J_MAX_FILL_RATIO === UINT16_MAX, 'cross-j fill ratio must be uint16 max');

const quarter = exactFillRatioToUint16({ numerator: 1n, denominator: 4n });
requireCondition(quarter === 16_384, `unexpected quarter ratio ${quarter}`);

const committed = getCrossJurisdictionCommittedFillAmounts(makeRoute({ cumulativeFillRatio: quarter }));
for (const [filled, total] of [
  [committed.filledSourceAmount, committed.sourceTotal],
  [committed.filledTargetAmount, committed.targetTotal],
] as const) {
  requireCondition(filled === (total * 16_384n) / 65_535n, 'a fill must round down exactly as ClauseEvaluator does');
}
requireCondition(
  getCrossJurisdictionCommittedFillAmounts(makeRoute()).fillRatio === 0,
  'a route without a ratio must be unfilled',
);

const step = { fillSeq: 1, cumulativeExecutionSourceAmount: 1n, cumulativeExecutionTargetAmount: 1n };
requireCondition(applyCrossJurisdictionFillProgress(makeRoute(), step, 1) !== undefined, 'a first fill must be accepted');
const total = makeRoute().target.amount;
requireCondition(crossJurisdictionFillRatioAfter(makeRoute(), total / 4n) === quarter, 'the ratio must follow the traded target');
requireCondition(crossJurisdictionFillRatioAfter(makeRoute(), total) === UINT16_MAX, 'a full trade must reach the full ratio');
requireCondition(
  crossJurisdictionFillRatioAfter(makeRoute({ cumulativeFillRatio: quarter }), total / 4n + 1n) === quarter,
  'a trade below one ratio step must leave the ratio',
);
for (const bad of [
  { ...step, fillSeq: 0 },
  { ...step, cumulativeExecutionSourceAmount: 0n },
  { ...step, cumulativeExecutionTargetAmount: total + 1n },
]) {
  requireCondition(applyCrossJurisdictionFillProgress(makeRoute(), bad, 1) === undefined,
    `accepted a wrong step: ${bad.fillSeq}:${bad.cumulativeExecutionSourceAmount}/${bad.cumulativeExecutionTargetAmount}`);
}
assertThrows(
  () => getCrossJurisdictionCommittedProofRatio({ orderId: 'out-of-range', cumulativeFillRatio: UINT16_MAX + 1 }),
  'CROSS_J_FILL_RATIO_INVALID:out-of-range',
);

for (const [path, markers] of [
  ['core/extensions/cross-j/index.ts', [
    'getCrossJurisdictionCommittedProofRatio',
    'getCrossJurisdictionCommittedFillAmounts',
    'The one place where a fill ratio becomes money.',
    'cumulativeFillRatio >= CROSS_J_MAX_FILL_RATIO',
  ]],
  ['core/extensions/cross-j/orderbook.ts', [
    'getCrossJurisdictionCommittedFillAmounts',
    'crossJurisdictionFillRatioAfter',
  ]],
  ['core/entity/tx/handlers/account-cross-j-followups.ts', [
    'getCrossJurisdictionCommittedProofRatio',
  ]],
  ['core/entity/tx/handlers/cross-j/fill.ts', [
    'applyCrossJurisdictionFillProgress',
    'recordCrossJurisdictionProgress',
    'updateBookOrderRemovalsAndReductions',
    'materializePendingBookOrderRemainder',
  ]],
  ['core/entity/tx/handlers/cross-j/book-order.ts', [
    'updateBookOrderRemovalsAndReductions',
    'materializePendingBookOrderRemainder',
    'materializeCrossJurisdictionBookRemainder',
  ]],
] as const) {
  const text = readText(path);
  for (const marker of markers) assertIncludes(text, marker, path);
}

for (const path of [
  'core/qa/runtime-ascii.ts',
  'core/protocol/dispute/proof-builder.ts',
  'core/node/network/p2p/gossip/helper.ts',
  'core/entity/profile/index.ts',
] as const) {
  assertNotMatches(readText(path), /\b65_535\b|\b65535\b/, path);
}

const auditDocPath = 'docs/security/canonical-fill-scan.md';
const auditDoc = readText(auditDocPath);
for (const marker of [
  '# Canonical Fill Scan',
  'Last refreshed: 2026-12-22',
  'bun run security:canonical-fill',
  'The ratio is the only stored fill',
]) {
  assertIncludes(auditDoc, marker, auditDocPath);
}

console.log('canonical fill scan check passed');
