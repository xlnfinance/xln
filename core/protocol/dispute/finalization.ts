/**
 * Pure mirror of Depository._applyAccountDelta for deterministic previews.
 *
 * `existingDebtOutstanding` is the remaining aggregate lock at the supplied
 * reserve snapshot. Routing older FIFO debt requires the debt queue and belongs
 * to the caller; this helper mirrors the subsequent spendable-reserve check,
 * collateral allocation, reserve payment, and new-debt creation exactly.
 */

import { INT512_MAX, INT512_MIN, UINT256_MAX, UINT512_MAX, UINT768_MAX } from '../boundary/integer-ranges';

type DisputeDirectionAmounts = Readonly<{
  leftToRight: bigint;
  rightToLeft: bigint;
}>;

type DisputeSideAmounts = Readonly<{
  left: bigint;
  right: bigint;
}>;

export type DisputeTokenFinalizationInput = Readonly<{
  tokenId: number;
  leftReserve: bigint;
  rightReserve: bigint;
  collateral: bigint;
  ondelta: bigint;
  offdelta: bigint;
  existingDebtOutstanding?: DisputeSideAmounts;
}>;

export type DisputeTokenFinalization = Readonly<{
  tokenId: number;
  finalDelta: bigint;
  before: Readonly<{
    reserves: DisputeSideAmounts;
    collateral: bigint;
    debtOutstanding: DisputeSideAmounts;
    custodyTotal: bigint;
  }>;
  collateralAllocation: DisputeSideAmounts;
  shortfall: DisputeDirectionAmounts;
  reservePaid: DisputeDirectionAmounts;
  newDebt: DisputeDirectionAmounts;
  after: Readonly<{
    reserves: DisputeSideAmounts;
    collateral: 0n;
    ondelta: 0n;
    debtOutstanding: DisputeSideAmounts;
    custodyTotal: bigint;
  }>;
  conservation: Readonly<{
    beforeTotal: bigint;
    afterTotal: bigint;
    reserveIncrease: bigint;
    collateralDecrease: bigint;
    conserved: boolean;
  }>;
}>;

function fail(path: string, detail: string): never {
  throw new Error(`DISPUTE_FINALIZATION_INVALID: ${path} ${detail}`);
}

function requireRange(value: unknown, minimum: bigint, maximum: bigint, type: string, path: string): asserts value is bigint {
  if (typeof value !== 'bigint') fail(path, 'must be a bigint');
  if (value < minimum || value > maximum) fail(path, `must fit ${type}`);
}

const requireDebtAggregate = (value: bigint, path: string): bigint => {
  requireRange(value, 0n, UINT768_MAX, 'uint768', path);
  return value;
};

const requireReserve = (value: bigint, path: string): bigint => {
  if (value > UINT256_MAX) fail(path, 'overflows uint256');
  return value;
};

/** What a side pays from its reserve: older debt keeps its claim on the reserve first. */
const reservePayment = (shortfall: bigint, reserve: bigint, debt: bigint): bigint => {
  const available = reserve > debt ? reserve - debt : 0n;
  return available < shortfall ? available : shortfall;
};

export function deriveDisputeTokenFinalization(
  input: DisputeTokenFinalizationInput,
): DisputeTokenFinalization {
  const { tokenId, leftReserve, rightReserve, collateral, ondelta, offdelta } = input;
  if (!Number.isSafeInteger(tokenId) || tokenId < 0) fail('tokenId', 'must be a non-negative safe integer');
  requireRange(leftReserve, 0n, UINT256_MAX, 'uint256', 'leftReserve');
  requireRange(rightReserve, 0n, UINT256_MAX, 'uint256', 'rightReserve');
  requireRange(collateral, 0n, UINT256_MAX, 'uint256', 'collateral');
  requireRange(ondelta, INT512_MIN, INT512_MAX, 'int512', 'ondelta');
  requireRange(offdelta, INT512_MIN, INT512_MAX, 'int512', 'offdelta');
  // Allocation arithmetic is wider than either proof operand. Only the final
  // magnitude enters the two-word debt representation; custody stays uint256.
  const finalDelta = ondelta + offdelta;
  if (finalDelta < -UINT512_MAX || finalDelta > UINT512_MAX) fail('finalDelta', 'magnitude exceeds uint512');
  const existing = input.existingDebtOutstanding;
  const debt = {
    left: requireDebtAggregate(existing?.left ?? 0n, 'existingDebtOutstanding.left'),
    right: requireDebtAggregate(existing?.right ?? 0n, 'existingDebtOutstanding.right'),
  };

  const leftCollateral = finalDelta <= 0n ? 0n : finalDelta >= collateral ? collateral : finalDelta;
  const collateralAllocation = { left: leftCollateral, right: collateral - leftCollateral };
  const shortfall = {
    leftToRight: finalDelta < 0n ? -finalDelta : 0n,
    rightToLeft: finalDelta > collateral ? finalDelta - collateral : 0n,
  };
  const reservePaid = {
    leftToRight: reservePayment(shortfall.leftToRight, leftReserve, debt.left),
    rightToLeft: reservePayment(shortfall.rightToLeft, rightReserve, debt.right),
  };
  const newDebt = {
    leftToRight: shortfall.leftToRight - reservePaid.leftToRight,
    rightToLeft: shortfall.rightToLeft - reservePaid.rightToLeft,
  };
  const reserves = {
    left: requireReserve(
      leftReserve - reservePaid.leftToRight + collateralAllocation.left + reservePaid.rightToLeft, 'after.reserves.left',
    ),
    right: requireReserve(
      rightReserve - reservePaid.rightToLeft + collateralAllocation.right + reservePaid.leftToRight, 'after.reserves.right',
    ),
  };
  const beforeTotal = leftReserve + rightReserve + collateral;
  const afterTotal = reserves.left + reserves.right;
  return {
    tokenId,
    finalDelta,
    before: { reserves: { left: leftReserve, right: rightReserve }, collateral, debtOutstanding: debt, custodyTotal: beforeTotal },
    collateralAllocation,
    shortfall,
    reservePaid,
    newDebt,
    after: {
      reserves,
      collateral: 0n,
      ondelta: 0n,
      debtOutstanding: {
        left: requireDebtAggregate(debt.left + newDebt.leftToRight, 'after.debtOutstanding.left'),
        right: requireDebtAggregate(debt.right + newDebt.rightToLeft, 'after.debtOutstanding.right'),
      },
      custodyTotal: afterTotal,
    },
    conservation: {
      beforeTotal,
      afterTotal,
      reserveIncrease: afterTotal - leftReserve - rightReserve,
      collateralDecrease: collateral,
      conserved: beforeTotal === afterTotal,
    },
  };
}
