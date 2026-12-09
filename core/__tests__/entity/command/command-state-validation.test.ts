import { describe, expect, test } from 'bun:test';

import { validateEntityCommandState } from '../../../entity/command/command-state-validation';
import { FinancialDataCorruptionError } from '../../../protocol/boundary/validation-primitives';
import type { ConsensusConfig } from '../../../entity/types';

const HASH = `0x${'a'.repeat(64)}`;
const MAX_UINT256 = (1n << 256n) - 1n;
const dummyConfig = {} as ConsensusConfig;

const validNonces = () => ({
  version: 1,
  boardHash: HASH,
  boardEpoch: 0,
  bySigner: new Map<unknown, unknown>([
    ['signer-1', { nonce: 1n, commandHash: HASH }],
  ]),
});

describe('validateEntityCommandState hardening', () => {
  test('accepts valid canonical entityCommandNonces', () => {
    expect(() =>
      validateEntityCommandState({ entityCommandNonces: validNonces() }, dummyConfig, 'ctx'),
    ).not.toThrow();
  });

  test('rejects non-string coerced boardHash and Symbol/null-proto without TypeError', () => {
    for (const bad of [
      { toString: () => HASH },
      Symbol('boardHash'),
      Object.create(null),
    ]) {
      const nonces = { ...validNonces(), boardHash: bad };
      expect(() =>
        validateEntityCommandState({ entityCommandNonces: nonces }, dummyConfig, 'ctx'),
      ).toThrow(FinancialDataCorruptionError);
    }
  });

  test('rejects non-string coerced commandHash and Symbol/null-proto', () => {
    for (const bad of [
      { toString: () => HASH },
      Symbol('cmdHash'),
      Object.create(null),
    ]) {
      const nonces = {
        ...validNonces(),
        bySigner: new Map([['signer-1', { nonce: 1n, commandHash: bad }]]),
      };
      expect(() =>
        validateEntityCommandState({ entityCommandNonces: nonces }, dummyConfig, 'ctx'),
      ).toThrow(FinancialDataCorruptionError);
    }
  });

  test('rejects non-canonical signer keys, Array records, and nonce > MAX_UINT256', () => {
    const nonCanonical = {
      ...validNonces(),
      bySigner: new Map([[' Signer-1 ', { nonce: 1n, commandHash: HASH }]]),
    };
    expect(() =>
      validateEntityCommandState({ entityCommandNonces: nonCanonical }, dummyConfig, 'ctx'),
    ).toThrow(FinancialDataCorruptionError);

    const arrRec = Object.assign([], { nonce: 1n, commandHash: HASH });
    const withArr = {
      ...validNonces(),
      bySigner: new Map([['signer-1', arrRec]]),
    };
    expect(() =>
      validateEntityCommandState({ entityCommandNonces: withArr }, dummyConfig, 'ctx'),
    ).toThrow(FinancialDataCorruptionError);

    const overflowNonce = {
      ...validNonces(),
      bySigner: new Map([['signer-1', { nonce: MAX_UINT256 + 1n, commandHash: HASH }]]),
    };
    expect(() =>
      validateEntityCommandState({ entityCommandNonces: overflowNonce }, dummyConfig, 'ctx'),
    ).toThrow(FinancialDataCorruptionError);
  });

  test('rejects pending.actionNonce overflowing MAX_UINT256', () => {
    const entity = {
      entityId: HASH,
      entityRegistryActionState: {
        version: 1,
        confirmedNonce: MAX_UINT256,
        generation: 0,
        pending: {
          actionNonce: MAX_UINT256 + 1n,
          generation: 0,
          payload: {},
        },
      },
    };
    expect(() =>
      validateEntityCommandState(entity, dummyConfig, 'ctx'),
    ).toThrow(FinancialDataCorruptionError);
  });
});
