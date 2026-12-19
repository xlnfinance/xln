import type { AccountLendingCovenant } from '../../types/account';
import { requireBoundaryRecord, requireBoundaryInteger, requireExactBoundaryKeys } from '../boundary-validation';
import { UINT256_MAX } from '../boundary/integer-ranges';
import { keccakTextHash } from '../crypto/keccak-text';
import { safeStringify } from '../serialization';

export const LENDING_YEAR_MS = 365 * 24 * 60 * 60 * 1000;

export const LENDING_COVENANT_FIELDS = [
  'kind', 'tokenId', 'creditorIsLeft', 'principal', 'interestBps', 'openedAt',
  'accruedAt', 'accruedInterest', 'interestRemainder', 'termMs', 'lateMs',
] as const satisfies readonly (keyof AccountLendingCovenant)[];

export type LendingClock = Pick<AccountLendingCovenant,
  'principal' | 'interestBps' | 'openedAt' | 'accruedAt' | 'accruedInterest' | 'interestRemainder' | 'termMs' | 'lateMs'>;

export function assertLendingClock(row: { [K in keyof LendingClock]: unknown }): void {
  const openedAt = requireBoundaryInteger(row.openedAt, 'LENDING_COVENANT_OPENED_AT');
  const termMs = requireBoundaryInteger(row.termMs, 'LENDING_COVENANT_TERM', 1);
  const lateMs = requireBoundaryInteger(row.lateMs, 'LENDING_COVENANT_LATE');
  const end = requireBoundaryInteger(openedAt + termMs + lateMs, 'LENDING_COVENANT_MATURITY');
  const accruedAt = requireBoundaryInteger(row.accruedAt, 'LENDING_COVENANT_ACCRUED_AT', openedAt);
  const interestBps = requireBoundaryInteger(row.interestBps, 'LENDING_COVENANT_RATE');
  if (accruedAt > end || interestBps > 10_000) throw new Error('LENDING_COVENANT_CLOCK');
  const { principal, accruedInterest, interestRemainder } = row;
  const denominator = 10_000n * BigInt(termMs);
  if (typeof principal !== 'bigint' || principal < 0n || typeof accruedInterest !== 'bigint' || accruedInterest < 0n ||
    typeof interestRemainder !== 'bigint' || interestRemainder < 0n || interestRemainder >= denominator ||
    principal + accruedInterest + (principal * BigInt(interestBps) * BigInt(end - accruedAt) + interestRemainder) / denominator > UINT256_MAX) {
    throw new Error('LENDING_COVENANT_AMOUNT');
  }
}

export function assertLendingCovenant(value: unknown): asserts value is AccountLendingCovenant {
  const row = requireBoundaryRecord(value, 'LENDING_COVENANT');
  requireExactBoundaryKeys(row, LENDING_COVENANT_FIELDS, [], 'LENDING_COVENANT_FIELDS');
  if ((row['kind'] !== 'savings' && row['kind'] !== 'demand' && row['kind'] !== 'loan') || typeof row['creditorIsLeft'] !== 'boolean') throw new Error('LENDING_COVENANT_ROLE');
  requireBoundaryInteger(row['tokenId'], 'LENDING_COVENANT_TOKEN', 1);
  assertLendingClock({ principal: row['principal'], interestBps: row['interestBps'], openedAt: row['openedAt'],
    accruedAt: row['accruedAt'], accruedInterest: row['accruedInterest'], interestRemainder: row['interestRemainder'],
    termMs: row['termMs'], lateMs: row['lateMs'] });
  if (row['principal'] === 0n) throw new Error('LENDING_COVENANT_EMPTY');
  if (row['kind'] !== 'loan' && row['lateMs'] !== 0) throw new Error('LENDING_SAVINGS_LATE_INTEREST');
  if (row['kind'] === 'demand' && row['termMs'] !== LENDING_YEAR_MS) throw new Error('LENDING_DEMAND_RATE_PERIOD');
}

/** Exit accelerates principal and earned simple interest. Freeze the quote at
 * dispute start so delaying finalization cannot increase the claim. An early
 * cooperative cancellation may bilaterally waive earned interest. */
const accrueLendingInterest = (claim: LendingClock, timestampMs: number) => {
  const accruedAt = Math.max(claim.accruedAt, Math.min(timestampMs, claim.openedAt + claim.termMs + claim.lateMs));
  const denominator = 10_000n * BigInt(claim.termMs);
  const numerator = claim.principal * BigInt(claim.interestBps) * BigInt(accruedAt - claim.accruedAt) + claim.interestRemainder;
  return { accruedAt, accruedInterest: claim.accruedInterest + numerator / denominator, interestRemainder: numerator % denominator };
};

export const lendingExitAmount = (claim: LendingClock, timestampMs: number): bigint =>
  claim.principal + accrueLendingInterest(claim, timestampMs).accruedInterest;

export const lendingMaximumAmount = (claim: LendingClock): bigint =>
  lendingExitAmount(claim, claim.openedAt + claim.termMs + claim.lateMs);

/** One settlement rule: earned interest first, then principal. Preserve the
 * fractional numerator so repeated small payments cannot erase accrued debt.
 * The original maturity and rate never reset; unpaid interest never compounds. */
export const settleLendingPayment = (claim: LendingClock, maximum: bigint, timestampMs: number) => {
  if (maximum <= 0n) throw new Error('LENDING_PAYMENT_AMOUNT');
  const accrued = accrueLendingInterest(claim, timestampMs);
  const owed = claim.principal + accrued.accruedInterest;
  const amount = maximum < owed ? maximum : owed;
  const interestPaid = amount < accrued.accruedInterest ? amount : accrued.accruedInterest;
  const principal = claim.principal - (amount - interestPaid);
  return { amount, clock: { ...claim, ...accrued, principal,
    accruedInterest: accrued.accruedInterest - interestPaid,
    interestRemainder: principal === 0n ? 0n : accrued.interestRemainder } };
};

/** Bank-proposed, bilaterally signed prospective rate/coverage renewal. Preserve
 * earned whole interest and its fractional numerator; never capitalize either.
 * Offline expiry earns no invented interest before the next signed window. */
export const renewDemandSavings = (claim: AccountLendingCovenant, interestBps: number, timestamp: number):
  { ok: true; claim: AccountLendingCovenant } | { ok: false; reason: string } => {
  if (claim.kind !== 'demand' || !Number.isSafeInteger(timestamp + LENDING_YEAR_MS) || timestamp <= claim.accruedAt ||
    !Number.isSafeInteger(interestBps) || interestBps < 0 || interestBps > 10_000) {
    return { ok: false, reason: 'LENDING_RATE_CLOCK_OR_PRODUCT' };
  }
  const next = { ...claim, ...accrueLendingInterest(claim, timestamp),
    openedAt: timestamp, accruedAt: timestamp, interestBps };
  if (lendingMaximumAmount(next) > UINT256_MAX) return { ok: false, reason: 'LENDING_RATE_AMOUNT_OVERFLOW' };
  return { ok: true, claim: next };
};

export const lendingCovenantHash = (claim: AccountLendingCovenant): string =>
  keccakTextHash(safeStringify(LENDING_COVENANT_FIELDS.map(field => claim[field])));

type LendingStateView = {
  subcontracts?: ReadonlyMap<unknown, unknown>;
  lendingIntents?: ReadonlyMap<unknown, unknown>;
  deltas: ReadonlyMap<unknown, unknown>;
};

const receiptKeys = (id: string) => id.startsWith('lend-')
  ? { open: 'fund', close: 'payout', kind: 'savings' }
  : { open: 'disburse', close: 'repay', kind: 'loan' };

const assertExternalSubcontract = (
  claim: Record<string, unknown>,
  id: unknown,
  deltaCount: number,
): void => {
  if (typeof id !== 'string' || id.length === 0) throw new Error('ACCOUNT_SUBCONTRACT_ID_INVALID');
  const address = claim['transformerAddress'];
  if (typeof address !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(address)) {
    throw new Error(`ACCOUNT_SUBCONTRACT_ADDRESS_INVALID:${id}`);
  }
  const encodedBatch = claim['encodedBatch'];
  if (typeof encodedBatch !== 'string' || !/^0x([0-9a-fA-F]{2})*$/.test(encodedBatch)) {
    throw new Error(`ACCOUNT_SUBCONTRACT_BATCH_INVALID:${id}`);
  }
  const allowances = claim['allowances'];
  if (!Array.isArray(allowances)) {
    throw new Error(`ACCOUNT_SUBCONTRACT_ALLOWANCES_INVALID:${id}`);
  }
  const seen = new Set<number>();
  for (const entry of allowances) {
    const record = requireBoundaryRecord(entry, 'ACCOUNT_SUBCONTRACT_ALLOWANCE');
    const deltaIndex = record['deltaIndex'];
    const leftAllowance = record['leftAllowance'];
    const rightAllowance = record['rightAllowance'];
    if (
      typeof deltaIndex !== 'number'
      || !Number.isInteger(deltaIndex)
      || deltaIndex < 0
      || deltaIndex >= deltaCount
      || seen.has(deltaIndex)
    ) {
      throw new Error(`ACCOUNT_SUBCONTRACT_ALLOWANCE_INDEX_INVALID:${id}:${String(deltaIndex)}`);
    }
    seen.add(deltaIndex);
    if (typeof leftAllowance !== 'bigint' || leftAllowance < 0n || leftAllowance > UINT256_MAX) {
      throw new Error(`ACCOUNT_SUBCONTRACT_LEFT_ALLOWANCE_INVALID:${id}`);
    }
    if (typeof rightAllowance !== 'bigint' || rightAllowance < 0n || rightAllowance > UINT256_MAX) {
      throw new Error(`ACCOUNT_SUBCONTRACT_RIGHT_ALLOWANCE_INVALID:${id}`);
    }
  }
};

/** Cold restore validation only; the hot proof path visits active claims. */
export const assertAccountLendingCovenants = (state: LendingStateView): void => {
  const intents = state.lendingIntents;
  for (const [id, value] of state.subcontracts ?? []) {
    const claim = requireBoundaryRecord(value, 'ACCOUNT_SUBCONTRACT');
    if (!('kind' in claim)) {
      assertExternalSubcontract(claim, id, state.deltas.size);
      continue;
    }
    assertLendingCovenant(claim);
    if (typeof id !== 'string' || !/^(lend|loan)-[0-9a-f]{16}$/.test(id)) throw new Error('LENDING_COVENANT_ID');
    const closeIntent = intents?.get('close:' + id);
    if (
      (claim.kind === 'savings' &&
        closeIntent !== undefined &&
        closeIntent !== 'close-early' &&
        closeIntent !== 'close-mature') ||
      (claim.kind === 'demand' && closeIntent !== undefined && closeIntent !== 'close-request')
    ) {
      throw new Error('LENDING_CLOSE_AUTHORIZATION_FORMAT_UNSUPPORTED:' + id);
    }
    const keys = receiptKeys(id);
    if ((keys.kind === 'loan' ? claim.kind !== 'loan' : claim.kind === 'loan') || !state.deltas.has(claim.tokenId) || intents?.get(keys.open + ':' + id) !== keys.open || intents.has(keys.close + ':' + id) || intents.has('dispute:' + id)) {
      throw new Error('LENDING_COVENANT_BINDING:' + id);
    }
  }
  for (const [id, kind] of intents ?? []) {
    if (kind === 'dispute-close') {
      if (typeof id !== 'string' || !/^dispute:(lend|loan)-[0-9a-f]{16}$/.test(id)) throw new Error('LENDING_DISPUTE_RECEIPT_ID:' + id);
      const claimId = id.slice('dispute:'.length);
      const keys = receiptKeys(claimId);
      if (intents?.get(keys.open + ':' + claimId) !== keys.open || intents.has(keys.close + ':' + claimId) || state.subcontracts?.has(claimId)) {
        throw new Error('LENDING_DISPUTE_RECEIPT_BINDING:' + claimId);
      }
    }
    if ((kind !== 'fund' && kind !== 'disburse') || typeof id !== 'string') continue;
    const claimId = id.slice(kind.length + 1);
    const keys = receiptKeys(claimId);
    const claim = state.subcontracts?.get(claimId);
    if (!intents?.has(keys.close + ':' + claimId) && intents?.get('dispute:' + claimId) !== 'dispute-close' && (!claim || typeof claim !== 'object' || !('kind' in claim) || (keys.kind === 'loan' ? claim.kind !== 'loan' : claim.kind !== 'savings' && claim.kind !== 'demand'))) {
      throw new Error('LENDING_UNSIGNED_' + keys.kind.toUpperCase() + '_MIGRATION_REQUIRED:' + claimId);
    }
  }
};
