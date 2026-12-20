import { requireBigInt } from '#lib/utils/boundary/index.ts';
import type { EntityReadView } from '#lib/components/Entity/core/entity-panel-types.ts';
import type { EntityTx, JBatch } from '@xln/core/node/api/public/runtime-module';
import type { DraftBatchReserveIssue } from '@xln/core/jurisdiction/machine/batch';
import type { FrontendXlnFunctions } from '#lib/stores/xlnStore.ts';

import { amountToUsd } from '#lib/utils/assetPricing.ts';
import { getEntityDisplayName } from '#lib/utils/identity/entityNaming.ts';
import { requireTokenDecimals } from './../token-metadata';

type GossipSource = Parameters<typeof getEntityDisplayName>[1]['source'];

export type PendingBatchPreviewItem = {
  key: string;
  title: string;
  subtitle: string;
};

export type PendingBatchAction = 'clear' | 'broadcast' | 'rebroadcast';

type PendingBatchLabelOptions = {
  activeEnv: GossipSource;
  selfEntityId: string;
  activeXlnFunctions: FrontendXlnFunctions | null;
};

type PendingBatchPreviewOptions = PendingBatchLabelOptions;

type PendingBatchSettlementLike = {
  leftEntity?: unknown;
  rightEntity?: unknown;
  diffs?: Array<{ leftDiff?: unknown; rightDiff?: unknown }>;
};

type OpenDebtTotalsOptions = {
  replica: { state: Pick<EntityReadView['state'], 'outDebtsByToken' | 'debtTotals'> } | null;
  activeXlnFunctions: { getTokenInfo(tokenId: number): { symbol: string; decimals: number } } | null;
};

export function buildPendingBatchActionTxs(action: PendingBatchAction): EntityTx[] {
  if (action === 'clear') {
    return [{
      type: 'j_clear_batch',
      data: { reason: 'global-batch-bar-clear' },
    }];
  }
  if (action === 'broadcast') {
    return [{
      type: 'j_broadcast',
      data: {},
    }];
  }
  return [{
    type: 'j_rebroadcast',
    data: { gasBumpBps: 1000 },
  }];
}

export function pendingBatchEntityLabel(entityId: string, options: PendingBatchLabelOptions): string {
  const raw = String(entityId || '').trim();
  return getEntityDisplayName(raw, {
    source: options.activeEnv,
    selfEntityId: options.selfEntityId,
    defaultLabel: 'Unknown',
  });
}

function pendingBatchTokenAmountLabel(
  tokenIdRaw: unknown,
  amountRaw: unknown,
  options: PendingBatchLabelOptions,
): string {
  const tokenId = Number(tokenIdRaw || 0);
  const amount = requireBigInt(amountRaw, 'BATCH_AMOUNT_INVALID');
  if (tokenId > 0 && options.activeXlnFunctions?.formatTokenAmount) {
    return options.activeXlnFunctions.formatTokenAmount(tokenId, amount);
  }
  return `${amount.toString()} ${tokenId > 0 ? `Token #${tokenId}` : 'token'}`;
}

function pendingBatchShortHex(value: unknown): string {
  const text = String(value || '');
  if (!text) return '—';
  if (text.length <= 18) return text;
  return `${text.slice(0, 10)}...${text.slice(-6)}`;
}

function pendingBatchToBigInt(value: unknown): bigint {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return BigInt(Math.trunc(value));
  if (typeof value === 'string' && value.trim()) {
    try {
      return BigInt(value);
    } catch {
      return 0n;
    }
  }
  return 0n;
}

function pendingBatchIsSelfEntity(value: unknown, selfEntityId: string): boolean {
  const self = String(selfEntityId || '').trim().toLowerCase();
  const candidate = String(value || '').trim().toLowerCase();
  return !!self && !!candidate && self === candidate;
}

function pendingBatchSettlementReserveDelta(
  settlement: PendingBatchSettlementLike | null | undefined,
  selfEntityId: string,
): bigint {
  const leftIsSelf = pendingBatchIsSelfEntity(settlement?.leftEntity, selfEntityId);
  const rightIsSelf = pendingBatchIsSelfEntity(settlement?.rightEntity, selfEntityId);
  if (!leftIsSelf && !rightIsSelf) return 0n;

  let delta = 0n;
  for (const diff of Array.isArray(settlement?.diffs) ? settlement.diffs : []) {
    if (leftIsSelf) {
      delta += pendingBatchToBigInt(diff?.leftDiff);
    } else if (rightIsSelf) {
      delta += pendingBatchToBigInt(diff?.rightDiff);
    }
  }
  return delta;
}

export function buildPendingBatchPreview(
  batch: JBatch | null | undefined,
  options: PendingBatchPreviewOptions,
): PendingBatchPreviewItem[] {
  if (!batch) return [];
  const reserveIncreaseItems: PendingBatchPreviewItem[] = [];
  const reserveDecreaseItems: PendingBatchPreviewItem[] = [];
  const neutralItems: PendingBatchPreviewItem[] = [];
  const pushItem = (phase: 'increase' | 'decrease' | 'neutral', item: PendingBatchPreviewItem): void => {
    if (phase === 'increase') reserveIncreaseItems.push(item);
    else if (phase === 'decrease') reserveDecreaseItems.push(item);
    else neutralItems.push(item);
  };

  for (const [index, op] of (batch.externalTokenToReserve || []).entries()) {
    pushItem('increase', {
      key: `e2r-${index}`,
      title: 'External → Reserve',
      subtitle: `${pendingBatchTokenAmountLabel(op.internalTokenId, op.amount, options)} to ${pendingBatchEntityLabel(String(op.entity || options.selfEntityId), options)}`,
    });
  }

  for (const [index, op] of (batch.reserveToReserve || []).entries()) {
    const isIncrease = pendingBatchIsSelfEntity(op.receivingEntity, options.selfEntityId);
    pushItem(isIncrease ? 'increase' : 'decrease', {
      key: `r2r-${index}`,
      title: isIncrease ? 'Reserve ← Reserve' : 'Reserve → Reserve',
      subtitle: `${pendingBatchTokenAmountLabel(op.tokenId, op.amount, options)} to ${pendingBatchEntityLabel(String(op.receivingEntity || ''), options)}`,
    });
  }

  for (const [index, op] of (batch.collateralToReserve || []).entries()) {
    pushItem('increase', {
      key: `c2r-${index}`,
      title: 'Account → Reserve',
      subtitle: `${pendingBatchTokenAmountLabel(op.tokenId, op.amount, options)} from ${pendingBatchEntityLabel(String(op.counterparty || ''), options)}`,
    });
  }

  for (const [index, op] of (batch.settlements || []).entries()) {
    const reserveDelta = pendingBatchSettlementReserveDelta(op, options.selfEntityId);
    const phase = reserveDelta > 0n ? 'increase' : reserveDelta < 0n ? 'decrease' : 'neutral';
    const reserveLabel = reserveDelta > 0n ? 'Settlement (+Reserve)' : reserveDelta < 0n ? 'Settlement (-Reserve)' : 'Settlement';
    pushItem(phase, {
      key: `settle-${index}`,
      title: reserveLabel,
      subtitle: `${pendingBatchEntityLabel(String(op.leftEntity || ''), options)} ↔ ${pendingBatchEntityLabel(String(op.rightEntity || ''), options)}`,
    });
  }

  for (const [index, op] of (batch.reserveToCollateral || []).entries()) {
    for (const [pairIndex, pair] of (op.pairs || []).entries()) {
      pushItem('decrease', {
        key: `r2c-${index}-${pairIndex}`,
        title: 'Reserve → Account',
        subtitle: `${pendingBatchTokenAmountLabel(op.tokenId, pair.amount, options)} to ${pendingBatchEntityLabel(String(op.receivingEntity || ''), options)} via ${pendingBatchEntityLabel(String(pair.entity || ''), options)}`,
      });
    }
  }

  for (const [index, op] of (batch.reserveToExternalToken || []).entries()) {
    pushItem('decrease', {
      key: `r2e-${index}`,
      title: 'Reserve → External',
      subtitle: `${pendingBatchTokenAmountLabel(op.tokenId, op.amount, options)} to ${pendingBatchEntityLabel(String(op.receivingEntity || options.selfEntityId), options)}`,
    });
  }

  for (const [index, op] of (batch.disputeStarts || []).entries()) {
    pushItem('neutral', {
      key: `dstart-${index}`,
      title: 'Dispute Start',
      subtitle: `Lock account with ${pendingBatchEntityLabel(String(op.counterentity || ''), options)}`,
    });
  }

  for (const [index, op] of (batch.counterDisputes || []).entries()) {
    pushItem('neutral', {
      key: `dcounter-${index}`,
      title: 'Counter-proof lock',
      subtitle: `Select N${op.counterNonce} against ${pendingBatchEntityLabel(String(op.counterentity || ''), options)}`,
    });
  }

  for (const [index, op] of (batch.disputeFinalizations || []).entries()) {
    pushItem('neutral', {
      key: `dfinal-${index}`,
      title: 'Dispute Finalize',
      subtitle: `Finalize against ${pendingBatchEntityLabel(String(op.counterentity || ''), options)}`,
    });
  }

  for (const [index, op] of (batch.revealSecrets || []).entries()) {
    pushItem('neutral', {
      key: `secret-${index}`,
      title: 'Reveal Secret',
      subtitle: pendingBatchShortHex(op.secret),
    });
  }

  for (const [index, registration] of (batch.hashLadderRegistrations || []).entries()) {
    pushItem('neutral', {
      key: `hash-ladder-${index}`,
      title: 'Hash-ladder reveal',
      subtitle: `${registration.targetRole ? 'Target' : 'Source'} ${registration.witness.fillRatio}/65535 · Account peer ${pendingBatchShortHex(registration.counterpartyEntity)}`,
    });
  }

  return [...reserveIncreaseItems, ...reserveDecreaseItems, ...neutralItems];
}

export function buildOpenOutgoingDebtTotals(options: OpenDebtTotalsOptions): {
  count: number;
  usdTotal: number;
  byToken: Map<number, bigint>;
} {
  // A projected page samples the individual debt rows but preserves the full totals.
  const state = options.replica?.state;
  const totals = state?.debtTotals?.outgoing;
  const byToken = new Map(totals);
  let count = 0;
  let usdTotal = 0;
  for (const [tokenId, bucket] of state?.outDebtsByToken ?? []) {
    let tokenTotal = 0n;
    for (const debt of bucket.values()) {
      if (debt.status !== 'open') continue;
      count += 1;
      tokenTotal += BigInt(debt.remainingAmount || 0);
    }
    if (!totals && tokenTotal > 0n) byToken.set(tokenId, tokenTotal);
  }
  for (const [tokenId, amount] of byToken) {
    const tokenInfo = options.activeXlnFunctions?.getTokenInfo?.(tokenId);
    if (!tokenInfo) throw new Error(`TOKEN_METADATA_READER_UNAVAILABLE:token:${tokenId}`);
    usdTotal += amountToUsd(amount, requireTokenDecimals(tokenInfo.decimals, `token:${tokenId}`), String(tokenInfo.symbol));
  }
  return { count, usdTotal, byToken };
}

function pendingBatchOpLabel(opType: DraftBatchReserveIssue['opType']): string {
  if (opType === 'settlement') return 'Settlement';
  if (opType === 'reserveToExternalToken') return 'Reserve withdrawal';
  if (opType === 'reserveToCollateral') return 'Reserve → Account';
  return 'Reserve → Reserve';
}

export function formatBatchReserveIssue(
  issue: DraftBatchReserveIssue | null,
  options: PendingBatchLabelOptions,
): string | null {
  if (!issue) return null;
  if (issue.unresolvedDebtIndex !== undefined) {
    return `Cannot verify forgiveness of debt #${issue.unresolvedDebtIndex} for token ${issue.tokenId}. Refresh the debt list and review earlier reserve transfers before signing.`;
  }
  const tokenLabel = pendingBatchTokenAmountLabel(issue.tokenId, issue.requiredAmount, options).replace(/^[\d.,\s]+/, '').trim();
  const spendable = pendingBatchTokenAmountLabel(issue.tokenId, issue.availableAfterDebt, options);
  const debtClaim = pendingBatchTokenAmountLabel(issue.tokenId, issue.debtClaimPaid, options);
  if (issue.unrepaidDeficit > 0n) {
    const unrepaid = pendingBatchTokenAmountLabel(issue.tokenId, issue.unrepaidDeficit, options);
    return `Batch will revert: ${pendingBatchOpLabel(issue.opType)} spends ${pendingBatchTokenAmountLabel(issue.tokenId, issue.requiredAmount, options)} ahead of holding it and the batch ends ${unrepaid} short (implicit flash credit must be repaid before the batch ends).`;
  }
  if (issue.opType === 'settlement') {
    return `Settlement will be skipped: debt sweep consumes ${debtClaim} first, leaving only ${spendable} spendable.`;
  }
  if (issue.opType === 'reserveToExternalToken') {
    return `Reserve withdrawal will be skipped: debt sweep consumes ${debtClaim} first, leaving only ${spendable} spendable.`;
  }
  if (issue.opType === 'reserveToCollateral') {
    return `Reserve → Account will be skipped for ${tokenLabel}: debt sweep consumes ${debtClaim} first, leaving only ${spendable}.`;
  }
  return `Reserve → Reserve will be skipped for ${tokenLabel}: debt sweep consumes ${debtClaim} first, leaving only ${spendable}.`;
}
