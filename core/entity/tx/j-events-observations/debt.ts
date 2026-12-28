import type { DebtEntry, DebtEventType } from '../../../types/finance/debt';
import type { EntityState } from '../../types';
import type { JurisdictionEvent } from '../../../types/jurisdiction-events';
import { compareStableText } from '../../../protocol/serialization';
import { createStructuredLogger, shortId } from '../../../support/logger';

const debtLog = createStructuredLogger('entity.debt');

type DebtDirection = 'out' | 'in';
type DebtEvent<T extends DebtEventType> = Extract<JurisdictionEvent, { type: T }>;
type DebtParties = { debtor: string; creditor: string };

const LEDGERS = { out: 'outDebtsByToken', in: 'inDebtsByToken' } as const;

const isSameEntity = (left: string, right: string): boolean =>
  left.trim().toLowerCase() === right.trim().toLowerCase();

const debtDirection = (state: EntityState, { debtor, creditor }: DebtParties): DebtDirection | undefined =>
  isSameEntity(state.entityId, debtor) ? 'out' : isSameEntity(state.entityId, creditor) ? 'in' : undefined;

const retireDebtEntry = (state: EntityState, direction: DebtDirection, entry: DebtEntry): void => {
  const ledger = state[LEDGERS[direction]];
  const bucket = ledger?.get(entry.tokenId);
  if (!ledger || !bucket?.delete(entry.debtId)) {
    throw new Error(`DEBT_LEDGER_RETIRE_MISSING:${entry.debtId}`);
  }
  if (bucket.size === 0) ledger.delete(entry.tokenId);
  if (ledger.size === 0) delete state[LEDGERS[direction]];
};

/** The open debt with this chain index, else the earliest one: the contract pays debts in order. */
const requireOpenDebt = (
  state: EntityState,
  direction: DebtDirection,
  kind: DebtEventType,
  { debtor, creditor, tokenId, debtIndex }: DebtParties & { tokenId: number; debtIndex?: number },
): DebtEntry => {
  const [debt] = [...state[LEDGERS[direction]]?.get(tokenId)?.values() ?? []]
    .filter(entry => entry.status === 'open'
      && isSameEntity(entry.debtor, debtor)
      && isSameEntity(entry.creditor, creditor)
      && (debtIndex === undefined || entry.currentDebtIndex === debtIndex))
    .sort((left, right) =>
      left.createdDebtIndex - right.createdDebtIndex ||
      left.createdAtBlock - right.createdAtBlock ||
      compareStableText(left.debtId, right.debtId));
  if (debt) return debt;
  const detail = debtIndex === undefined ? 'missing-open-debt' : `missing-open-debt:index=${debtIndex}`;
  debtLog.error('ledger.divergence', {
    kind, tokenId, debtor: shortId(debtor, 8), creditor: shortId(creditor, 8), detail,
  });
  throw new Error(`DEBT_LEDGER_DIVERGENCE:${kind}:${detail}:${tokenId}:${debtor}:${creditor}`);
};

export function applyDebtCreated(state: EntityState, event: DebtEvent<'DebtCreated'>): void {
  const { debtor, creditor, tokenId, amount, debtIndex, debtSeq } = event.data;
  const debtAmount = BigInt(amount);
  const createdSeq = BigInt(debtSeq);
  if (createdSeq <= 0n) throw new Error(`DEBT_CREATED_SEQ_INVALID:${debtSeq}`);
  if (debtAmount <= 0n) throw new Error(`DEBT_CREATED_AMOUNT_INVALID:${amount}`);
  if (!Number.isSafeInteger(tokenId) || tokenId < 0) throw new Error(`DEBT_CREATED_TOKEN_INVALID:${tokenId}`);
  if (!Number.isSafeInteger(debtIndex) || debtIndex < 0) throw new Error(`DEBT_CREATED_INDEX_INVALID:${debtIndex}`);
  const direction = debtDirection(state, event.data);
  if (!direction) return;
  const block = event.blockNumber ?? 0;
  const txHash = event.transactionHash ?? '';
  const debtId = `${debtor.trim().toLowerCase()}:${tokenId}:${debtIndex}:${block}:${txHash.toLowerCase()}`;
  const ledger = (state[LEDGERS[direction]] ??= new Map());
  const existing = ledger.get(tokenId)?.get(debtId);
  if (existing) {
    const exactDuplicate =
      existing.lastEventType === 'DebtCreated' &&
      existing.createdSeq === createdSeq &&
      existing.createdAmount === debtAmount &&
      existing.remainingAmount === debtAmount &&
      existing.paidAmount === 0n;
    if (!exactDuplicate) throw new Error(`DEBT_CREATED_ID_CONFLICT:${debtId}`);
    return;
  }
  const bucket = ledger.get(tokenId) ?? new Map<string, DebtEntry>();
  ledger.set(tokenId, bucket);
  bucket.set(debtId, {
    debtId,
    tokenId,
    debtor,
    creditor,
    counterparty: direction === 'out' ? creditor : debtor,
    direction,
    createdAmount: debtAmount,
    paidAmount: 0n,
    remainingAmount: debtAmount,
    createdDebtIndex: debtIndex,
    currentDebtIndex: debtIndex,
    status: 'open',
    createdAtBlock: block,
    createdSeq,
    createdTxHash: txHash,
    lastUpdatedBlock: block,
    lastUpdatedTxHash: txHash,
    lastEventType: 'DebtCreated',
  });
}

export function applyDebtEnforced(state: EntityState, event: DebtEvent<'DebtEnforced'>): void {
  const { debtor, creditor, tokenId, amountPaid, remainingAmount, newDebtIndex } = event.data;
  const direction = debtDirection(state, event.data);
  if (!direction) return;
  const debt = requireOpenDebt(state, direction, 'DebtEnforced', { debtor, creditor, tokenId });
  const paidDelta = BigInt(amountPaid);
  const nextRemaining = BigInt(remainingAmount);
  if (paidDelta <= 0n || nextRemaining < 0n || paidDelta + nextRemaining !== debt.remainingAmount) {
    throw new Error(
      `DEBT_ENFORCED_AMOUNT_MISMATCH:${debt.debtId}:before=${debt.remainingAmount}:paid=${paidDelta}:after=${nextRemaining}`,
    );
  }
  const expectedDebtIndex = nextRemaining === 0n ? debt.currentDebtIndex + 1 : debt.currentDebtIndex;
  if (newDebtIndex !== expectedDebtIndex) {
    throw new Error(
      `DEBT_ENFORCED_INDEX_MISMATCH:${debt.debtId}:expected=${expectedDebtIndex}:actual=${newDebtIndex}`,
    );
  }
  if (nextRemaining === 0n) return retireDebtEntry(state, direction, debt);
  debt.paidAmount += paidDelta;
  debt.remainingAmount = nextRemaining;
  debt.lastUpdatedBlock = event.blockNumber ?? 0;
  debt.lastUpdatedTxHash = event.transactionHash ?? '';
  debt.lastEventType = 'DebtEnforced';
}

export function applyDebtForgiven(state: EntityState, event: DebtEvent<'DebtForgiven'>): void {
  const direction = debtDirection(state, event.data);
  if (!direction) return;
  const debt = requireOpenDebt(state, direction, 'DebtForgiven', event.data);
  const requestedForgiven = BigInt(event.data.amountForgiven);
  if (requestedForgiven !== debt.remainingAmount) {
    throw new Error(
      `DEBT_FORGIVEN_AMOUNT_MISMATCH:${debt.debtId}:expected=${debt.remainingAmount}:actual=${requestedForgiven}`,
    );
  }
  retireDebtEntry(state, direction, debt);
}
