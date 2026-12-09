import { describe, expect, test } from 'bun:test';

import { validateAccountTxDataFields } from '../../../account/tx-validation/fields';
import { ACCOUNT_TX_LENDING_SCHEMAS } from '../../../account/tx-validation/lending-schemas';

const ENTITY_A = '0x' + '11'.repeat(32);
const ENTITY_B = '0x' + '22'.repeat(32);

describe('ACCOUNT_TX_LENDING_SCHEMAS tokenId and entityId boundaries', () => {
  test('rejects tokenId above uint16 MAX_TOKEN_ID across all lending schemas', () => {
    const fixtures: Array<[keyof typeof ACCOUNT_TX_LENDING_SCHEMAS, Record<string, unknown>]> = [
      ['lending_fund', { positionId: 'p1', hubEntityId: ENTITY_A, lenderEntityId: ENTITY_B, tokenId: 65536, amount: 100n, termId: '1d', interestBps: 500 }],
      ['lending_rate', { positionId: 'p1', hubEntityId: ENTITY_A, lenderEntityId: ENTITY_B, tokenId: 65536, claimHash: '0x01', interestBps: 500 }],
      ['lending_borrow_request', { requestId: 'r1', hubEntityId: ENTITY_A, borrowerEntityId: ENTITY_B, tokenId: 65536, amount: 100n, termId: '1d', maxInterestBps: 500, maxLateMs: 1000, expiresAt: 1000 }],
      ['lending_repay', { loanId: 'l1', hubEntityId: ENTITY_A, borrowerEntityId: ENTITY_B, tokenId: 65536, amount: 100n, claimHash: '0x01' }],
      ['lending_disburse', { loanId: 'l1', hubEntityId: ENTITY_A, requestId: 'r1', maxInterestBps: 500, maxLateMs: 1000, lateMs: 0, expiresAt: 1000, borrowerEntityId: ENTITY_B, tokenId: 65536, amount: 100n, termId: '1d', interestBps: 500 }],
      ['credit_request', { requestId: 'credit-0000000000000001', requesterEntityId: ENTITY_B, tokenId: 65536, amount: 100n }],
      ['lending_close_payout', { positionId: 'p1', hubEntityId: ENTITY_A, lenderEntityId: ENTITY_B, tokenId: 65536, amount: 100n }],
    ];
    for (const [kind, payload] of fixtures) {
      expect(() =>
        validateAccountTxDataFields(payload, ACCOUNT_TX_LENDING_SCHEMAS[kind], 'LENDING_TX'),
      ).toThrow('LENDING_TX_TOKENID_DOMAIN');
    }
  });

  test('rejects non-canonical requesterEntityId in credit_request schema', () => {
    expect(() =>
      validateAccountTxDataFields(
        { requestId: 'credit-0000000000000001', requesterEntityId: '0x' + 'AA'.repeat(32), tokenId: 1, amount: 100n },
        ACCOUNT_TX_LENDING_SCHEMAS.credit_request,
        'CREDIT_TX',
      ),
    ).toThrow('CREDIT_TX_REQUESTERENTITYID');
  });

  test('accepts valid uint16 boundary tokenId=65535 and canonical entityId', () => {
    const valid = validateAccountTxDataFields(
      { requestId: 'credit-0000000000000001', requesterEntityId: ENTITY_B, tokenId: 65535, amount: 100n },
      ACCOUNT_TX_LENDING_SCHEMAS.credit_request,
      'CREDIT_TX',
    );
    expect(valid['tokenId']).toBe(65535);
  });
});
