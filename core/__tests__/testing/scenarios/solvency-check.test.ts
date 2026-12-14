import { describe, expect, test } from 'bun:test';

import { createDefaultDelta } from '../../../account/state/delta';
import type { AccountReplica } from '../../../entity/types';
import {
  assertOnchainDepositoryParity,
  checkAccountConservation,
  checkFullFinancialConservation,
  checkSolvency,
  checkTokenSolvency,
  computeTokenSupply,
} from '../../../scenarios/harness/solvency-check';
import type { RuntimeReplica } from '../../../runtime/types';

const LEFT_ID = `0x${'aa'.repeat(32)}`;
const RIGHT_ID = `0x${'bb'.repeat(32)}`;

type DeltaOverride = Partial<ReturnType<typeof createDefaultDelta>>;

function makeAccount(deltas: Array<[number, DeltaOverride]>): AccountReplica {
  return {
    state: {
      leftEntity: LEFT_ID,
      rightEntity: RIGHT_ID,
      deltas: new Map(deltas.map(([tokenId, patch]) => [tokenId, { ...createDefaultDelta(tokenId), ...patch }])),
      locks: new Map(),
    },
  } as AccountReplica;
}

function makeEnv(opts?: {
  leftReserves?: Array<[number, bigint]>;
  rightReserves?: Array<[number, bigint]>;
  leftDeltas?: Array<[number, DeltaOverride]>;
  rightDeltas?: Array<[number, DeltaOverride]>;
  includeSecondLeftSigner?: boolean;
  secondRightSignerPatch?: { reserves?: Array<[number, bigint]>; deltas?: Array<[number, DeltaOverride]>; omitAccount?: boolean };
}): RuntimeReplica {
  const eReplicas = new Map([
    [
      `${LEFT_ID}:signer1`,
      {
        state: {
          entityId: LEFT_ID,
          height: 1,
          reserves: new Map(opts?.leftReserves ?? [[1, 100n]]),
          accounts: new Map([[RIGHT_ID, makeAccount(opts?.leftDeltas ?? [[1, { collateral: 50n }]])]]),
        },
      },
    ],
    [
      `${RIGHT_ID}:signer1`,
      {
        state: {
          entityId: RIGHT_ID,
          height: 1,
          reserves: new Map(opts?.rightReserves ?? [[1, 25n]]),
          accounts: new Map([[LEFT_ID, makeAccount(opts?.rightDeltas ?? [[1, { collateral: 50n }]])]]),
        },
      },
    ],
  ]);
  if (opts?.includeSecondLeftSigner) {
    eReplicas.set(`${LEFT_ID}:signer2`, {
      state: {
        entityId: LEFT_ID,
        height: 1,
        reserves: new Map(opts?.leftReserves ?? [[1, 100n]]),
        accounts: new Map([[RIGHT_ID, makeAccount(opts?.leftDeltas ?? [[1, { collateral: 50n }]])]]),
      },
    });
  }
  if (opts?.secondRightSignerPatch) {
    eReplicas.set(`${RIGHT_ID}:signer2`, {
      state: {
        entityId: RIGHT_ID,
        height: 1,
        reserves: new Map(opts.secondRightSignerPatch.reserves ?? opts.rightReserves ?? [[1, 25n]]),
        accounts: opts.secondRightSignerPatch.omitAccount
          ? new Map()
          : new Map([[LEFT_ID, makeAccount(opts.secondRightSignerPatch.deltas ?? opts.rightDeltas ?? [[1, { collateral: 50n }]])]]),
      },
    });
  }
  return { state: { eReplicas } } as RuntimeReplica;
}

describe('solvency-check invariants', () => {
  test('accepts conserved bilateral replicas and deduplicates multi-signer supply', () => {
    const env = makeEnv({
      includeSecondLeftSigner: true,
    });

    checkAccountConservation(env, 'multi-signer');
    expect(computeTokenSupply(env)).toEqual(new Map([[1, 175n]]));
    checkSolvency(env, 175n, 'multi-signer-total');
    checkTokenSolvency(env, new Map([[1, 175n]]), 'multi-signer-token');
  });

  test('rejects negative reserves and negative account limits/holds', () => {
    expect(() => checkAccountConservation(makeEnv({ leftReserves: [[1, -1n]] }), 'neg-res')).toThrow(
      'CONSERVATION_NEGATIVE_RESERVE:neg-res',
    );
    expect(() =>
      checkAccountConservation(makeEnv({ leftDeltas: [[1, { leftCreditLimit: -5n }]], rightDeltas: [[1, { leftCreditLimit: -5n }]] }), 'neg-limit'),
    ).toThrow('CONSERVATION_NEGATIVE_ACCOUNT_FIELD:neg-limit');
  });

  test('rejects one-sided non-zero token entries and bilateral mismatches in offdelta, limits, or holds', () => {
    expect(() =>
      checkAccountConservation(makeEnv({ leftDeltas: [[1, { collateral: 50n }], [2, { collateral: 10n }]] }), 'one-sided-left'),
    ).toThrow('CONSERVATION_BILATERAL_MISMATCH:one-sided-left');

    expect(() =>
      checkAccountConservation(makeEnv({ rightDeltas: [[1, { collateral: 50n }], [2, { offdelta: 7n }]] }), 'one-sided-right'),
    ).toThrow('CONSERVATION_BILATERAL_MISMATCH:one-sided-right');

    expect(() =>
      checkAccountConservation(
        makeEnv({ leftDeltas: [[1, { leftCreditLimit: 100n }]], rightDeltas: [[1, { leftCreditLimit: 90n }]] }),
        'credit-mismatch',
      ),
    ).toThrow('CONSERVATION_BILATERAL_MISMATCH:credit-mismatch');

    expect(() =>
      checkAccountConservation(
        makeEnv({ leftDeltas: [[1, { leftHold: 10n }]], rightDeltas: [[1, { leftHold: 0n }]] }),
        'hold-mismatch',
      ),
    ).toThrow('CONSERVATION_BILATERAL_MISMATCH:hold-mismatch');
  });

  test('checkTokenSolvency catches cross-token +100/-100 supply swap that leaves aggregate bigint unchanged', () => {
    const env = makeEnv({
      leftReserves: [
        [1, 0n],
        [2, 100n],
      ],
      rightReserves: [[1, 25n]],
    });
    const expected = new Map([
      [1, 175n],
      [2, 0n],
    ]);

    checkSolvency(env, 175n, 'aggregate-blind-spot');
    expect(() => checkTokenSolvency(env, expected, 'per-token')).toThrow('TOKEN_SOLVENCY_VIOLATION at "per-token" token=1');
  });

  test('catches divergence on a second right-side signer replica (hold and reserves)', () => {
    expect(() =>
      checkAccountConservation(
        makeEnv({ secondRightSignerPatch: { deltas: [[1, { collateral: 50n, rightHold: 9n }]] } }),
        'right-signer2-hold',
      ),
    ).toThrow('CONSERVATION_BILATERAL_MISMATCH:right-signer2-hold');

    expect(() =>
      checkAccountConservation(
        makeEnv({ secondRightSignerPatch: { reserves: [[1, 26n]] } }),
        'right-signer2-reserve',
      ),
    ).toThrow('CONSERVATION_RESERVE_REPLICA_MISMATCH:right-signer2-reserve');

    expect(() =>
      checkAccountConservation(
        makeEnv({ secondRightSignerPatch: { omitAccount: true } }),
        'right-signer2-missing-account',
      ),
    ).toThrow('CONSERVATION_REPLICA_ACCOUNT_MISSING:right-signer2-missing-account');

    const threeSignerEnv = makeEnv();
    threeSignerEnv.state.eReplicas.set(`${RIGHT_ID}:signer2`, {
      state: { entityId: RIGHT_ID, height: 2, reserves: new Map([[1, 25n]]), accounts: new Map([[LEFT_ID, makeAccount([[1, { collateral: 50n }]])]]) },
    } as never);
    threeSignerEnv.state.eReplicas.set(`${RIGHT_ID}:signer3`, {
      state: { entityId: RIGHT_ID, height: 2, reserves: new Map([[1, 25n]]), accounts: new Map() },
    } as never);
    expect(() => checkAccountConservation(threeSignerEnv, 'three-signer-height-1-2-2')).toThrow(
      'CONSERVATION_REPLICA_ACCOUNT_MISSING:three-signer-height-1-2-2',
    );
  });

  test('checkFullFinancialConservation tracks bilateral credit equity and detects stranded holds/locks', async () => {
    const creditEnv = makeEnv({
      leftReserves: [[1, 100n]],
      rightReserves: [[1, 25n]],
      leftDeltas: [[1, { collateral: 50n, offdelta: 75n, rightCreditLimit: 50n }]],
      rightDeltas: [[1, { collateral: 50n, offdelta: 75n, rightCreditLimit: 50n }]],
    });
    const equity = checkFullFinancialConservation(creditEnv, new Map([[1, 175n]]), 'credit-equity', {
      requireZeroStrandedHolds: true,
    });
    expect(equity.get(LEFT_ID)?.get(1)).toBe(175n);
    expect(equity.get(RIGHT_ID)?.get(1)).toBe(0n);

    const strandedHold = makeEnv({
      leftDeltas: [[1, { collateral: 50n, leftHold: 10n }]],
      rightDeltas: [[1, { collateral: 50n, leftHold: 10n }]],
    });
    expect(() =>
      checkFullFinancialConservation(strandedHold, new Map([[1, 175n]]), 'stranded-hold', {
        requireZeroStrandedHolds: true,
      }),
    ).toThrow('CONSERVATION_STRANDED_HOLD:stranded-hold');

    await assertOnchainDepositoryParity(
      creditEnv,
      { getReserves: async (entityId) => (entityId.toLowerCase() === LEFT_ID ? 100n : 25n) },
      [1],
      'parity-ok',
    );
    await expect(
      assertOnchainDepositoryParity(
        creditEnv,
        { getReserves: async (entityId) => (entityId.toLowerCase() === LEFT_ID ? 99n : 25n) },
        [1],
        'parity-drift',
      ),
    ).rejects.toThrow('CONSERVATION_ONCHAIN_RESERVE_MISMATCH:parity-drift');
  });
});
