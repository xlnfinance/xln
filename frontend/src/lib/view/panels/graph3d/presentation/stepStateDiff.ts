/**
 * Canonical per-step R / E / A / J state-diff chips.
 *
 * Compares `frames` (current step) against `previousFrames` (one R-frame earlier) using
 * canonical `deriveDelta(delta, true)` and `depositoryLedger`, surfacing exact transitions across:
 * - J-Reserve, J-Collateral, J-Debt (Depository L1 state, including cleared debts/collateral)
 * - A-Delta, A-Hold, A-Limit, L1-Dispute (bilateral Account state)
 */

import type { Delta, RuntimeAdapterGraphFrame } from '@xln/core/node/api/public/runtime-module';
import {
  depositoryLedger,
  formatStageAmount,
  formatStageChange,
  type LedgerRow,
  type PresentationToken,
} from '#lib/network3d/timeline/presentationStage.ts';

export type StepDiffTone = 'collateral' | 'payment' | 'risk' | 'dispute' | 'debt' | 'policy';

export type StepStateDiffChip = Readonly<{
  key: string;
  layer: 'J-Reserve' | 'J-Collateral' | 'J-Debt' | 'A-Delta' | 'A-Hold' | 'A-Limit' | 'L1-Dispute';
  target: string;
  deltaText: string;
  tone: StepDiffTone;
}>;

export type DerivedStepView = Readonly<{
  delta: bigint;
  inOwnCredit: bigint;
  outPeerCredit: bigint;
  ownCreditLimit: bigint;
  peerCreditLimit: bigint;
  outTotalHold: bigint;
  inTotalHold: bigint;
}>;

export type DeriveStepDelta = (delta: Delta, isLeft: boolean) => DerivedStepView;

type GraphEntity = RuntimeAdapterGraphFrame['entities'][number];
type GraphAccount = GraphEntity['accounts']['items'][number];

const entitiesOf = (frames: ReadonlyMap<string, RuntimeAdapterGraphFrame>): GraphEntity[] =>
  Array.from(frames.values()).flatMap((frame) => frame.entities);

function labelsMap(
  curr: ReadonlyMap<string, RuntimeAdapterGraphFrame>,
  prev: ReadonlyMap<string, RuntimeAdapterGraphFrame>,
): Map<string, string> {
  const map = new Map<string, string>();
  for (const entity of [...entitiesOf(prev), ...entitiesOf(curr)]) {
    const id = String(entity.summary.entityId || '').toLowerCase();
    const label = String(entity.summary.label || entity.core?.profile?.name || '').trim();
    if (id && label) map.set(id, label);
  }
  return map;
}

function accountsByKey(frames: ReadonlyMap<string, RuntimeAdapterGraphFrame>): Map<string, GraphAccount> {
  const out = new Map<string, GraphAccount>();
  for (const entity of entitiesOf(frames)) {
    for (const acc of entity.accounts.items) {
      const key = `${acc.leftEntity.toLowerCase()}:${acc.rightEntity.toLowerCase()}`;
      const existing = out.get(key);
      if (!existing || Boolean(acc.activeDispute) || entity.summary.entityId.toLowerCase() === acc.leftEntity.toLowerCase()) {
        out.set(key, acc);
      }
    }
  }
  return out;
}

function ledgerGroupDiffs(
  currRows: readonly LedgerRow[],
  prevRows: readonly LedgerRow[],
  layer: 'J-Reserve' | 'J-Collateral' | 'J-Debt',
  posTone: StepDiffTone,
  negTone: StepDiffTone,
  tokenOf: (tokenId: number) => PresentationToken,
): StepStateDiffChip[] {
  const currKeys = new Set(currRows.map((row) => row.key));
  const cleared = prevRows
    .filter((row) => row.amount > 0n && !currKeys.has(row.key))
    .map((row): LedgerRow => ({ ...row, amount: 0n, change: -row.amount }));
  return [...currRows.filter((row) => row.change !== 0n), ...cleared].map((row) => {
    const tok = tokenOf(row.tokenId);
    return {
      key: row.key,
      layer,
      target: row.label,
      deltaText: `${formatStageChange(row.change, tok.decimals)} ${tok.symbol}`,
      tone: row.change > 0n ? posTone : negTone,
    };
  });
}

function collectLedgerDiffs(
  curr: ReadonlyMap<string, RuntimeAdapterGraphFrame>,
  prev: ReadonlyMap<string, RuntimeAdapterGraphFrame>,
  tokenOf: (tokenId: number) => PresentationToken,
): StepStateDiffChip[] {
  const ledger = depositoryLedger(curr, prev);
  const prevLedger = depositoryLedger(prev, new Map());
  return [
    ...ledgerGroupDiffs(ledger.reserves, prevLedger.reserves, 'J-Reserve', 'collateral', 'policy', tokenOf),
    ...ledgerGroupDiffs(ledger.collateral, prevLedger.collateral, 'J-Collateral', 'collateral', 'policy', tokenOf),
    ...ledgerGroupDiffs(ledger.debts, prevLedger.debts, 'J-Debt', 'debt', 'collateral', tokenOf),
  ];
}

const zeroDelta = (tokenId: number): Delta => ({
  tokenId,
  collateral: 0n,
  ondelta: 0n,
  offdelta: 0n,
  leftCreditLimit: 0n,
  rightCreditLimit: 0n,
  leftAllowance: 0n,
  rightAllowance: 0n,
  leftHold: 0n,
  rightHold: 0n,
});

function diffNetShift(
  pairKey: string,
  leftName: string,
  rightName: string,
  tokenId: number,
  before: Delta,
  after: Delta,
  beforeView: DerivedStepView,
  afterView: DerivedStepView,
  disputeJustClosed: boolean,
  tok: PresentationToken,
): StepStateDiffChip[] {
  const offShift = BigInt(after.offdelta) - BigInt(before.offdelta);
  if (offShift === 0n) return [];
  const l1Touched = disputeJustClosed || BigInt(after.ondelta) !== BigInt(before.ondelta) || BigInt(after.collateral) !== BigInt(before.collateral);
  const netShift = afterView.delta - beforeView.delta;
  if (!l1Touched && netShift !== 0n) {
    const absAmt = netShift < 0n ? -netShift : netShift;
    const unbacked = afterView.inOwnCredit > 0n || afterView.outPeerCredit > 0n;
    return [{
      key: `adelta:${pairKey}:${tokenId}`,
      layer: 'A-Delta',
      target: `${netShift < 0n ? leftName : rightName} → ${netShift < 0n ? rightName : leftName}`,
      deltaText: `Δ ${formatStageAmount(absAmt, tok.decimals)} ${tok.symbol}`,
      tone: unbacked ? 'risk' : 'payment',
    }];
  }
  if (l1Touched && netShift === 0n) {
    const absOff = offShift < 0n ? -offShift : offShift;
    return [{ key: `asettle:${pairKey}:${tokenId}`, layer: 'A-Delta', target: `${leftName}↔${rightName}`, deltaText: `Settled ${formatStageAmount(absOff, tok.decimals)} ${tok.symbol}`, tone: 'collateral' }];
  }
  return [];
}

function diffHoldAndLimits(
  pairKey: string,
  leftName: string,
  rightName: string,
  tokenId: number,
  beforeView: DerivedStepView,
  afterView: DerivedStepView,
  tok: PresentationToken,
): StepStateDiffChip[] {
  const chips: StepStateDiffChip[] = [];
  const holdDiff = afterView.outTotalHold + afterView.inTotalHold - (beforeView.outTotalHold + beforeView.inTotalHold);
  if (holdDiff !== 0n) {
    const absHold = holdDiff < 0n ? -holdDiff : holdDiff;
    chips.push({
      key: `ahold:${pairKey}:${tokenId}`,
      layer: 'A-Hold',
      target: `${leftName}↔${rightName}`,
      deltaText: `${holdDiff > 0n ? 'Lock ' : 'Unlock '}${formatStageAmount(absHold, tok.decimals)} ${tok.symbol}`,
      tone: holdDiff > 0n ? 'dispute' : 'payment',
    });
  }
  const leftLim = afterView.ownCreditLimit - beforeView.ownCreditLimit;
  const rightLim = afterView.peerCreditLimit - beforeView.peerCreditLimit;
  if (leftLim !== 0n || rightLim !== 0n) {
    const limDiff = rightLim !== 0n ? rightLim : leftLim;
    const target = leftLim !== 0n && rightLim !== 0n ? `${leftName}↔${rightName}` : rightLim !== 0n ? `${leftName} → ${rightName}` : `${rightName} → ${leftName}`;
    chips.push({ key: `alim:${pairKey}:${tokenId}`, layer: 'A-Limit', target, deltaText: `${formatStageChange(limDiff, tok.decimals)} ${tok.symbol}`, tone: 'policy' });
  }
  return chips;
}

function diffAccountPair(
  key: string,
  beforeAcc: GraphAccount | undefined,
  afterAcc: GraphAccount | undefined,
  names: ReadonlyMap<string, string>,
  tokenOf: (tokenId: number) => PresentationToken,
  derive: DeriveStepDelta,
): StepStateDiffChip[] {
  const sample = afterAcc ?? beforeAcc;
  if (!sample) return [];
  const leftName = names.get(sample.leftEntity.toLowerCase()) ?? sample.leftEntity.slice(0, 6);
  const rightName = names.get(sample.rightEntity.toLowerCase()) ?? sample.rightEntity.slice(0, 6);
  const disputeClosed = Boolean(beforeAcc?.activeDispute && !afterAcc?.activeDispute);
  const chips: StepStateDiffChip[] = [];
  if (!beforeAcc?.activeDispute && afterAcc?.activeDispute) {
    chips.push({ key: `disp:${key}:open`, layer: 'L1-Dispute', target: `${leftName}↔${rightName}`, deltaText: 'Challenge Opened', tone: 'dispute' });
  } else if (disputeClosed) {
    chips.push({ key: `disp:${key}:closed`, layer: 'L1-Dispute', target: `${leftName}↔${rightName}`, deltaText: 'Dispute Settled', tone: 'collateral' });
  }
  const beforeMap = (beforeAcc?.deltas ?? new Map()) as ReadonlyMap<number, Delta>;
  const afterMap = (afterAcc?.deltas ?? new Map()) as ReadonlyMap<number, Delta>;
  for (const tokenId of [...new Set<number>([...beforeMap.keys(), ...afterMap.keys()])].sort((a, b) => a - b)) {
    const bDelta = beforeMap.get(tokenId) ?? zeroDelta(tokenId);
    const aDelta = afterMap.get(tokenId) ?? zeroDelta(tokenId);
    const bView = derive(bDelta, true);
    const aView = derive(aDelta, true);
    const tok = tokenOf(tokenId);
    chips.push(...diffNetShift(key, leftName, rightName, tokenId, bDelta, aDelta, bView, aView, disputeClosed, tok));
    chips.push(...diffHoldAndLimits(key, leftName, rightName, tokenId, bView, aView, tok));
  }
  return chips;
}

export function deriveStepStateDiffs(
  curr: ReadonlyMap<string, RuntimeAdapterGraphFrame>,
  prev: ReadonlyMap<string, RuntimeAdapterGraphFrame>,
  tokenOf: (tokenId: number) => PresentationToken,
  derive: DeriveStepDelta,
): StepStateDiffChip[] {
  if (curr.size === 0 || prev.size === 0) return [];
  const chips = collectLedgerDiffs(curr, prev, tokenOf);
  const names = labelsMap(curr, prev);
  const prevAccs = accountsByKey(prev);
  const currAccs = accountsByKey(curr);
  for (const key of [...new Set<string>([...prevAccs.keys(), ...currAccs.keys()])].sort()) {
    chips.push(...diffAccountPair(key, prevAccs.get(key), currAccs.get(key), names, tokenOf, derive));
  }
  return chips.slice(0, 6);
}
