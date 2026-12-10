import { describe, expect, test } from 'bun:test';
import {
  validateEntityAccountMetadata,
  validateSettlementContinuationValue,
} from '../../../entity/account/account-metadata-validation';
import { FinancialDataCorruptionError } from '../../../protocol/boundary/validation-primitives';

const ID_A = '0x' + 'a'.repeat(64);
const ID_B = '0x' + 'b'.repeat(64);
const HASH_1 = '0x' + '1'.repeat(64);

describe('account-metadata-validation', () => {
  test('accepts valid r2r, r2e, and r2c settlement continuations', () => {
    expect(() => validateSettlementContinuationValue({
      workspaceHash: HASH_1,
      broadcast: true,
      actions: [{ type: 'r2r', tokenId: 0, amount: 10n, toEntityId: ID_A }],
    }, 'ctx')).not.toThrow();

    expect(() => validateSettlementContinuationValue({
      workspaceHash: HASH_1,
      broadcast: false,
      actions: [{ type: 'r2e', tokenId: 65535, amount: 1n, receivingEntity: ID_A }],
    }, 'ctx')).not.toThrow();

    expect(() => validateSettlementContinuationValue({
      workspaceHash: HASH_1,
      broadcast: true,
      actions: [{ type: 'r2c', tokenId: 1, amount: 5n, counterpartyId: ID_A, receivingEntityId: ID_B }],
    }, 'ctx')).not.toThrow();
  });

  test('rejects falsy non-undefined receivingEntityId in r2c action', () => {
    for (const badId of ['', null, false, 0]) {
      expect(() => validateSettlementContinuationValue({
        workspaceHash: HASH_1,
        broadcast: true,
        actions: [{ type: 'r2c', tokenId: 1, amount: 5n, counterpartyId: ID_A, receivingEntityId: badId }],
      }, 'ctx')).toThrow(FinancialDataCorruptionError);
    }
  });

  test('rejects tokenId exceeding uint16 MAX_TOKEN_ID', () => {
    expect(() => validateSettlementContinuationValue({
      workspaceHash: HASH_1,
      broadcast: true,
      actions: [{ type: 'r2r', tokenId: 65536, amount: 10n, toEntityId: ID_A }],
    }, 'ctx')).toThrow(FinancialDataCorruptionError);
  });

  test('rejects coerced object, Symbol, and null-prototype workspaceHash with FinancialDataCorruptionError', () => {
    const coerced = { toString: () => HASH_1 };
    const nullProto = Object.create(null);
    for (const badHash of [coerced, Symbol('h'), nullProto]) {
      expect(() => validateSettlementContinuationValue({
        workspaceHash: badHash,
        broadcast: true,
        actions: [],
      }, 'ctx')).toThrow(FinancialDataCorruptionError);
    }
  });

  test('rejects Symbol and null-prototype keys/hashes in validateEntityAccountMetadata without TypeError', () => {
    const accounts = new Map<unknown, unknown>([[ID_A, {}]]);
    expect(() => validateEntityAccountMetadata({
      accounts,
      deferredAccountProposals: new Map<unknown, unknown>([[Symbol('k'), HASH_1]]),
    }, 'entity')).toThrow(FinancialDataCorruptionError);

    expect(() => validateEntityAccountMetadata({
      accounts,
      deferredAccountProposals: new Map<unknown, unknown>([[ID_A, Object.create(null)]]),
    }, 'entity')).toThrow(FinancialDataCorruptionError);
  });
});
