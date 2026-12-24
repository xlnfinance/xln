/**
 * What one step changed, in exact figures: reserves, collateral and debts in the Depository, then
 * Δ, holds, credit limits and disputes in the accounts. Read from the two committed frames that
 * the model moves between.
 */

import type { Delta, RuntimeAdapterGraphFrame } from '@xln/core/node/api/public/runtime-module';
import {
  accountsOf, depositoryLedger, entitiesOf, formatLedgerAmount, type GraphAccount, type LedgerRow, type TokenLookup,
} from '#lib/network3d/timeline/presentationStage.ts';

export type StepStateDiffChip = Readonly<{
  key: string;
  kind: 'reserve' | 'collateral' | 'debt' | 'account' | 'on hold' | 'credit limit' | 'dispute';
  target: string;
  text: string;
  /** Green is secured money and red is a dispute or a debt; every other change is plain. */
  tone: 'secured' | 'debt' | 'plain';
}>;

type DerivedStepView = Readonly<{
  delta: bigint;
  ownCreditLimit: bigint;
  peerCreditLimit: bigint;
  outTotalHold: bigint;
  inTotalHold: bigint;
}>;

type Frames = ReadonlyMap<string, RuntimeAdapterGraphFrame>;

export function deriveStepStateDiffs(
  frames: Frames,
  previousFrames: Frames,
  tokenOf: TokenLookup,
  derive: (delta: Delta, isLeft: boolean) => DerivedStepView,
): StepStateDiffChip[] {
  if (frames.size === 0 || previousFrames.size === 0) return [];
  const exact = (amount: bigint, tokenId: number): string => `${formatLedgerAmount(amount, tokenOf(tokenId))} ${tokenOf(tokenId).symbol}`;
  const signed = (amount: bigint, tokenId: number): string => `${amount > 0n ? '+' : ''}${exact(amount, tokenId)}`;

  const now = depositoryLedger(frames, previousFrames);
  const before = depositoryLedger(previousFrames, new Map());
  const ledgerChanges = (kind: 'reserve' | 'collateral' | 'debt', rows: readonly LedgerRow[], rowsBefore: readonly LedgerRow[]): StepStateDiffChip[] => {
    const listed = new Set(rows.map((row) => row.key));
    const cleared = rowsBefore.filter((row) => row.amount > 0n && !listed.has(row.key)).map((row): LedgerRow => ({ ...row, amount: 0n, change: -row.amount }));
    return [...rows.filter((row) => row.change !== 0n), ...cleared].map((row) => ({
      key: row.key, kind, target: row.label, text: signed(row.change, row.tokenId),
      tone: row.change < 0n ? 'plain' : kind === 'debt' ? 'debt' : 'secured',
    }));
  };

  const names = new Map([...entitiesOf(previousFrames), ...entitiesOf(frames)].map(({ summary }) => [summary.entityId.toLowerCase(), summary.label]));
  const nameOf = (entityId: string): string => names.get(entityId.toLowerCase()) || entityId.slice(0, 6);
  const accountChanges = (pair: string, old: GraphAccount | undefined, current: GraphAccount | undefined): StepStateDiffChip[] => {
    const { leftEntity, rightEntity } = (current ?? old)!;
    const [left, right] = [nameOf(leftEntity), nameOf(rightEntity)];
    const both = `${left}–${right}`;
    const [wasDisputed, disputed] = [Boolean(old?.activeDispute), Boolean(current?.activeDispute)];
    const changes: StepStateDiffChip[] = [];
    if (wasDisputed !== disputed) {
      changes.push({ key: `dispute:${pair}`, kind: 'dispute', target: both, text: disputed ? 'challenge window open' : 'settled', tone: disputed ? 'debt' : 'plain' });
    }
    const [oldDeltas, deltas] = [old, current].map((account) => (account?.deltas ?? new Map()) as ReadonlyMap<number, Delta>) as [ReadonlyMap<number, Delta>, ReadonlyMap<number, Delta>];
    for (const tokenId of [...new Set([...oldDeltas.keys(), ...deltas.keys()])].sort((a, b) => a - b)) {
      const nothing: Delta = { tokenId, collateral: 0n, ondelta: 0n, offdelta: 0n, leftCreditLimit: 0n, rightCreditLimit: 0n, leftAllowance: 0n, rightAllowance: 0n, leftHold: 0n, rightHold: 0n };
      const [from, to] = [oldDeltas.get(tokenId) ?? nothing, deltas.get(tokenId) ?? nothing];
      const [was, is] = [derive(from, true), derive(to, true)];
      const add = (kind: StepStateDiffChip['kind'], target: string, text: string): void => {
        changes.push({ key: `${kind}:${pair}:${tokenId}:${target}`, kind, target, text, tone: 'plain' });
      };
      const [moved, signedPart] = [is.delta - was.delta, to.offdelta - from.offdelta];
      const onChain = from.ondelta !== to.ondelta || from.collateral !== to.collateral || (wasDisputed && !disputed);
      if (!onChain && moved !== 0n) add('account', moved < 0n ? `${left} → ${right}` : `${right} → ${left}`, exact(moved < 0n ? -moved : moved, tokenId));
      if (onChain && moved === 0n && signedPart !== 0n) add('account', both, `${exact(signedPart < 0n ? -signedPart : signedPart, tokenId)} settled on-chain`);
      const held = is.outTotalHold + is.inTotalHold - was.outTotalHold - was.inTotalHold;
      if (held !== 0n) add('on hold', both, signed(held, tokenId));
      const [byLeft, byRight] = [is.ownCreditLimit - was.ownCreditLimit, is.peerCreditLimit - was.peerCreditLimit];
      if (byRight !== 0n) add('credit limit', `${left} → ${right}`, signed(byRight, tokenId));
      if (byLeft !== 0n) add('credit limit', `${right} → ${left}`, signed(byLeft, tokenId));
    }
    return changes;
  };

  const [oldAccounts, accounts] = [accountsOf(previousFrames), accountsOf(frames)];
  return [
    ...ledgerChanges('reserve', now.reserves, before.reserves),
    ...ledgerChanges('collateral', now.collateral, before.collateral),
    ...ledgerChanges('debt', now.debts, before.debts),
    ...[...new Set([...oldAccounts.keys(), ...accounts.keys()])].sort().flatMap((pair) => accountChanges(pair, oldAccounts.get(pair), accounts.get(pair))),
  ];
}
