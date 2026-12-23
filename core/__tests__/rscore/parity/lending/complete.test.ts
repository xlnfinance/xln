import { expect, test } from 'bun:test';
import { safeStringify } from '../../../../protocol/serialization';
import { executeLendingEdges } from '../../../../../rscore/fixtures/account-semantics/lending-edges';
import {
  executeLendingBookVectors,
  executeLendingTokenVectors,
} from '../../../../../rscore/fixtures/entity-kernel/lending';
import { executeLendingServicingVectors } from '../../../../../rscore/fixtures/entity-kernel/lending-servicing';

// Pin the exact oracle bytes while Rust generates its TS oracle at test time.
const oracleDigest = (value: unknown): string =>
  new Bun.CryptoHasher('sha256').update(`${safeStringify(value, 2)}\n`).digest('hex');

test('production TS lending edges reproduce the Rust differential oracle', async () => {
  const actual = await executeLendingEdges();
  expect(oracleDigest(actual)).toBe('ca14013b5bba0cd87779898966474456e5338b3b8704f2a836ddf680d427931e');
  expect(new Set(actual.cases.flatMap(row => row.steps.map(step => step.txType))).size).toBe(7);
});

test('production TS bank commands, lifecycle and snapshots reproduce the Rust oracle', async () => {
  const vectors = await executeLendingBookVectors();
  expect(vectors.snapshots).toHaveLength(7);
  // Rust decodes credit policies, quote timestamps and observed books at slots 29–31.
  for (const snapshot of vectors.snapshots) {
    if (!snapshot || typeof snapshot !== 'object' || !('wire' in snapshot) || !Array.isArray(snapshot.wire)) {
      throw new Error('Missing lending snapshot wire');
    }
    expect(snapshot.wire).toHaveLength(32);
    expect(snapshot.wire.slice(29)).toEqual([null, null, null]);
  }
  expect(oracleDigest(vectors)).toBe(
    'd2c90be205a451008fa39b2b23c362b85e1d4fc35c7c77a2d69864c21eaf5464',
  );
});

test('production TS withdrawal, renewal, finality and API projections reproduce the Rust oracle', async () => {
  const vectors = await executeLendingServicingVectors();
  expect(vectors.cases).toHaveLength(20);
  // Both terms pay the queued position. Only the open demand sibling can renew.
  const payout = [{ tx: { type: 'lending_close_payout', data: { positionId: 'lend-1111111111111111' } } }];
  expect(vectors.cases.find(row => row.name === '1d-queued-sibling')).toMatchObject({
    withdrawals: payout,
    renewals: [],
  });
  expect(vectors.cases.find(row => row.name === 'demand-queued-sibling')).toMatchObject({
    withdrawals: payout,
    renewals: [{
      triggerAt: 500 + 31_536_000_000 - 86_400_000,
      tx: { type: 'lending_rate', data: { positionId: 'lend-2222222222222222', interestBps: 100 } },
    }],
  });
  expect(oracleDigest(vectors)).toBe(
    '4f6189d53d9cc0b5afc11afb89f84bf2ba5d616cc6f06c2f2af4ed8891efa0c5',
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
