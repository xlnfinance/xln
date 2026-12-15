import { expect, test } from 'bun:test';
import { decodeAccountTx } from '../../../account/tx-validation';
import { validateEntityTx } from '../../../entity/tx-validation';
import { ACCOUNT_TX_LENDING_SCHEMAS } from '../../../account/tx-validation/lending-schemas';
import { UINT256_MAX } from '../../../protocol/boundary/integer-ranges';

const hub = `0x${'ab'.repeat(32)}`;
const lender = `0x${'cd'.repeat(32)}`;
const fund = { type: 'lending_fund', data: { positionId: 'lend-1111111111111111', hubEntityId: hub,
  lenderEntityId: lender, tokenId: 1, amount: 10_000n, termId: '1d', interestBps: 10_000 } };

test('uppercase hub cannot pass the savings schema and bypass bank acceptance policy', () => {
  expect(decodeAccountTx(fund, 'TEST')).toEqual(fund);
  expect(() => decodeAccountTx({ ...fund, data: { ...fund.data, hubEntityId: `0x${'AB'.repeat(32)}` } }, 'TEST')).toThrow();
});

for (const [type, schema] of Object.entries(ACCOUNT_TX_LENDING_SCHEMAS)) {
  if (type === 'credit_request') continue;
  for (const field of Object.keys(schema.required).filter(key => key.endsWith('EntityId'))) {
    test(`${type} rejects noncanonical ${field} at the schema boundary`, () => {
      const data = Object.fromEntries(Object.entries(schema.required).map(([key, kind]) => [key,
        key.endsWith('EntityId') ? hub : key === 'termId' ? '1d' : kind === 'bigint' ? 1n : kind === 'integer' || kind === 'tokenId' ? 1 : 'id']));
      for (const invalid of [`0x${'AB'.repeat(32)}`, ` ${hub}`, `${hub} `, '0x12']) {
        expect(() => decodeAccountTx({ type, data: { ...data, [field]: invalid } }, 'TEST')).toThrow();
      }
    });
  }
}

// Attacker: a counterparty signing its own frame. A number wider than the chain
// word, or a token id Rust cannot hold, must die at decode, before any state.
test('a peer cannot commit an amount above uint256 or a token id above uint16', () => {
  const collateral = { type: 'request_collateral', data: { tokenId: 1, amount: UINT256_MAX, feeAmount: 0n, policyVersion: 1 } };
  expect(decodeAccountTx(collateral, 'TEST')).toEqual(collateral);
  for (const amount of [UINT256_MAX + 1n, 2n ** 80_000n, -(2n ** 80_000n)]) {
    expect(() => decodeAccountTx({ ...collateral, data: { ...collateral.data, amount } }, 'TEST')).toThrow();
  }
  expect(() => decodeAccountTx({ ...fund, data: { ...fund.data, tokenId: 65_536 } }, 'TEST')).toThrow();
});

// The wallet must refuse its own bad command: once signed, the Hub refuses the
// frame at decode, never acknowledges it, and the Account stays blocked.
test('an Entity cannot sign a command its counterparty must refuse to decode', () => {
  const repay = { type: 'lendingRepay', data: { hubEntityId: hub, loanId: 'loan-1', tokenId: 1, amount: UINT256_MAX } };
  expect(validateEntityTx(repay, 'TEST')).toEqual(repay as never);
  expect(() => validateEntityTx({ ...repay, data: { ...repay.data, tokenId: 65_536 } }, 'TEST')).toThrow();
  expect(() => validateEntityTx({ ...repay, data: { ...repay.data, amount: UINT256_MAX + 1n } }, 'TEST')).toThrow();
});

test('noncanonical lending identity has a typed sender-reject disposition', () => {
  let failure: unknown;
  try {
    decodeAccountTx({ ...fund, data: { ...fund.data, hubEntityId: `0x${'AB'.repeat(32)}` } }, 'PEER');
  } catch (error) {
    failure = error;
  }
  expect(failure).toHaveProperty('disposition', 'reject');
  expect(failure).toHaveProperty('code', 'ACCOUNT_TX_ENTITY_ID_NON_CANONICAL');
});
