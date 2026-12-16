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
  expect(oracleDigest(actual)).toBe('d865166e05ef978650048910136a9f5e5e71b2c44acec2083e4185dea59ab30c');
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
    'd2eff8757d6a43bf6b17cdc801b28b4cf2e884acfa3dd6ced609cc54eb416b6f',
  );
});

test('lending token mismatches preserve the TS Entity/Account boundary', async () => {
  const rows = await executeLendingTokenVectors();
  expect(rows.map(row => [row.tx.type, row.entityError])).toEqual([
    ['lendingOffer', 'LENDING_TOKEN_NOT_ENABLED:65535'],
    ['lendingApprove', 'LENDING_FACILITY_ACCOUNT_UNAVAILABLE'],
    ['lendingRepay', ''],
    ['lendingRepay', ''],
    ['lendingOffer', 'ENTITY_TX_DATA_TOKENID_DOMAIN:65536'],
    ['lendingApprove', 'ENTITY_TX_DATA_TOKENID_DOMAIN:65536'],
    ['lendingRepay', 'ENTITY_TX_DATA_TOKENID_DOMAIN:65536'],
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
