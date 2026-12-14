import { expect, test } from 'bun:test';
import { safeStringify } from '../../../../protocol/serialization';
import { executeLendingEdges } from '../../../../../rscore/fixtures/account-semantics/lending-edges';
import {
  executeLendingBookVectors,
  executeLendingTokenVectors,
} from '../../../../../rscore/fixtures/entity-kernel/lending';
import { executeLendingServicingVectors } from '../../../../../rscore/fixtures/entity-kernel/lending-servicing';

// Pin the exact pre-existing oracle bytes while Rust generates its TS oracle at test time.
const oracleDigest = (value: unknown): string =>
  new Bun.CryptoHasher('sha256').update(`${safeStringify(value, 2)}\n`).digest('hex');

test('production TS lending edges reproduce the Rust differential oracle', async () => {
  const actual = await executeLendingEdges();
  expect(oracleDigest(actual)).toBe('c83f0891421f575c5998c0e2d5639bf3eee0e3a1f1f41f363af062f4a9d31779');
  expect(new Set(actual.cases.flatMap(row => row.steps.map(step => step.txType))).size).toBe(7);
});

test('production TS bank commands, lifecycle and snapshots reproduce the Rust oracle', async () => {
  // ABI 41 appends pendingSelfContinuations. All seven lending snapshots have none.
  const vectors = await executeLendingBookVectors();
  expect(vectors.snapshots).toHaveLength(7);
  expect(oracleDigest(vectors)).toBe(
    '9446bc238c542b23cc24dab7bd62e64d03ac41d784eff1004c34e8f3eb5405e4',
  );
});

test('production TS withdrawal, renewal, finality and API projections reproduce the Rust oracle', async () => {
  expect(oracleDigest(await executeLendingServicingVectors())).toBe(
    '46d4bd6f0872e0fde89197a0b127a073975e8f1db8e35a9d69296ababbf3ae65',
  );
});

test('lending token mismatches preserve the TS Entity/Account boundary', async () => {
  const rows = await executeLendingTokenVectors();
  expect(rows.map(row => row.tx.type)).toEqual(['lendingOffer', 'lendingApprove', 'lendingRepay', 'lendingRepay']);
  expect(rows.map(row => row.entityError)).toEqual([
    'LENDING_TOKEN_NOT_ENABLED:4294967297',
    'LENDING_FACILITY_ACCOUNT_UNAVAILABLE',
    '',
    '',
  ]);
  for (const row of rows) {
    expect(row.entity.stateUnchanged).toBe(true);
    if (row.entityError) {
      expect(row.entity.events).toEqual([]);
      expect(row.entity.outputs).toEqual([]);
      expect(row.entity.accountTxs).toEqual([]);
      expect(row.accountResult).toBeNull();
      continue;
    }
    expect(row.entity.events).toEqual([{ type: 'status', message: 'Loan repayment requested: loan-0327fd9035d42518' }]);
    const owner = `0x${'11'.repeat(32)}`;
    expect(row.entity.outputs).toEqual([{ entityId: owner, signerId: owner, entityTxs: [] }]);
    expect(row.entity.accountTxs).toHaveLength(1);
    expect(row.entity.accountTxs[0]!.tx.data).toMatchObject({ tokenId: row.tx.data.tokenId });
    expect(row.accountResult).toEqual({
      ok: false,
      rejection: { kind: 'validation', code: 'ACCOUNT_TX_VALIDATION', message: 'LENDING_REPAY_COVENANT_MISMATCH' },
      events: [],
      outputCount: 0,
      stateUnchanged: true,
    });
  }
});
