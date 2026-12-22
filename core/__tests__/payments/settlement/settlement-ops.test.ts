import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { compileOps, userAutoApprove } from '../../../protocol/settlement/operations';
import type { SettlementOp } from '../../../types/account';

test('compileOps rejects unknown settlement operation types without console substitution', () => {
  const originalWarn = console.warn;
  let warned = false;
  console.warn = () => {
    warned = true;
  };

  try {
    expect(() =>
      compileOps([
        { type: 'teleport', tokenId: 7, amount: 1n } as unknown as SettlementOp,
      ], true),
    ).toThrow('SETTLEMENT_UNKNOWN_OP_TYPE: type=teleport tokenId=7');
    expect(warned).toBe(false);
  } finally {
    console.warn = originalWarn;
  }
});

test('compileOps preserves valid proposer-left r2c settlement diff semantics', () => {
  const result = compileOps([{ type: 'r2c', tokenId: 1, amount: 10n }], true);

  expect(result.forgiveDebts).toEqual([]);
  expect(result.diffs).toEqual([{
    tokenId: 1,
    leftDiff: -10n,
    rightDiff: 0n,
    collateralDiff: 10n,
    ondeltaDiff: 10n,
  }]);
});

test('auto-approval rejects ondelta-only theft of either side collateral share', () => {
  const stealFromRight = {
    tokenId: 1,
    leftDiff: 0n,
    rightDiff: 0n,
    collateralDiff: 0n,
    ondeltaDiff: 100n,
  };
  const stealFromLeft = {
    ...stealFromRight,
    ondeltaDiff: -100n,
  };

  // Total collateral and both reserves stay unchanged. Only ownership moves:
  // left owns `ondelta`, while right owns `collateral - ondelta`.
  expect(userAutoApprove(stealFromRight, false)).toBe(false);
  expect(userAutoApprove(stealFromLeft, true)).toBe(false);
});

test('compileOps rejects settlements the Solidity ABI or Account contract cannot execute', () => {
  const int256Max = (1n << 255n) - 1n;
  const int256Min = -(1n << 255n);
  const uint256Max = (1n << 256n) - 1n;

  expect(() => compileOps([
    {
      type: 'rawDiff',
      tokenId: 1,
      leftDiff: uint256Max + 1n,
      rightDiff: -(uint256Max + 1n),
      collateralDiff: 0n,
      ondeltaDiff: 0n,
    },
  ], true)).toThrow('SETTLEMENT_SIGNED_AMOUNT_RANGE:leftDiff:token=1');

  expect(compileOps([
    {
      type: 'rawDiff',
      tokenId: 2,
      leftDiff: int256Min,
      rightDiff: int256Max,
      collateralDiff: 1n,
      ondeltaDiff: 0n,
    },
  ], true).diffs[0]?.leftDiff).toBe(int256Min);

  expect(compileOps([
    {
      type: 'rawDiff',
      tokenId: 3,
      leftDiff: int256Max,
      rightDiff: 1n,
      collateralDiff: int256Min,
      ondeltaDiff: 0n,
    },
  ], true).diffs[0]?.collateralDiff).toBe(int256Min);

  expect(() => compileOps(
    Array.from({ length: 33 }, (_, tokenId) => ({
      type: 'rawDiff' as const,
      tokenId,
      leftDiff: 0n,
      rightDiff: 0n,
      collateralDiff: 0n,
      ondeltaDiff: 0n,
    })),
    true,
  )).toThrow('SETTLEMENT_DIFF_LIMIT_EXCEEDED:33:32');

  expect(() => compileOps(
    Array.from({ length: 33 }, (_, tokenId) => ({
      type: 'forgive' as const,
      leftIsDebtor: true,
      tokenId: tokenId + 1,
      debtIndex: 0,
      createdSeq: 1n,
    })),
    true,
  )).toThrow('SETTLEMENT_FORGIVENESS_LIMIT_EXCEEDED:33:32');

  expect(() => compileOps([
    { type: 'forgive', leftIsDebtor: true, tokenId: 7, debtIndex: 0, createdSeq: 1n },
    { type: 'forgive', leftIsDebtor: true, tokenId: 7, debtIndex: 0, createdSeq: 1n },
  ], true)).toThrow('SETTLEMENT_DUPLICATE_FORGIVENESS_SLOT:true:7:0');

  // Debt sequences start at 1, as the stored-workspace check requires.
  expect(() => compileOps([
    { type: 'forgive', leftIsDebtor: true, tokenId: 7, debtIndex: 0, createdSeq: 0n },
  ], true)).toThrow('SETTLEMENT_FORGIVENESS_CREATED_SEQ_INVALID:op=0');
});

test('getNextSettlementNonce reserves MAX_SAFE_INTEGER - 1 for dispute finality', async () => {
  const { getNextSettlementNonce, AccountNonceExhaustedError } = await import('../../../protocol/settlement/operations');
  const { entity, makeAccount } = await import('../../helpers/cross-j');
  const makeAccountWithNonce = (nextProofNonce: number) => {
    const account = makeAccount(entity('11'), entity('22'));
    account.state.jNonce = 0n;
    account.proofHeader.nextProofNonce = nextProofNonce;
    return account;
  };
  expect(getNextSettlementNonce(makeAccountWithNonce(Number.MAX_SAFE_INTEGER - 2))).toBe(Number.MAX_SAFE_INTEGER - 2);
  expect(() => getNextSettlementNonce(makeAccountWithNonce(Number.MAX_SAFE_INTEGER - 1))).toThrow(AccountNonceExhaustedError);
});

test('settlement entity handler keeps progress and warning logs behind structured logging', () => {
  const source = readFileSync(join(process.cwd(), 'core/entity/tx/handlers/payments/settle.ts'), 'utf8');

  expect(source).toContain("const settleLog = createStructuredLogger('entity.settle');");
  expect(source).not.toContain('console.');
  expect(source).toContain('settleLog.debug');
  expect(source).toContain('settleLog.warn');
});
