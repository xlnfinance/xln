import { describe, expect, test } from 'bun:test';

import { deriveTransferOffdeltaChange } from '../../../protocol/transform/delta-movement';

describe('deriveTransferOffdeltaChange', () => {
  test('returns negative delta for left sender and positive delta for right sender', () => {
    expect(deriveTransferOffdeltaChange(true, 7n)).toBe(-7n);
    expect(deriveTransferOffdeltaChange(false, 7n)).toBe(7n);
    expect(deriveTransferOffdeltaChange(true, 0n)).toBe(0n);
    expect(deriveTransferOffdeltaChange(false, 0n)).toBe(0n);
    expect(() => deriveTransferOffdeltaChange(true, -1n)).toThrow('TRANSFER_AMOUNT_NEGATIVE');
  });

  test('rejects non-boolean senderIsLeft to prevent direction flips via truthy coercion', () => {
    expect(() => deriveTransferOffdeltaChange('false' as unknown as boolean, 10n)).toThrow('TRANSFER_SENDER_SIDE_INVALID');
    expect(() => deriveTransferOffdeltaChange(1 as unknown as boolean, 10n)).toThrow('TRANSFER_SENDER_SIDE_INVALID');
    expect(() => deriveTransferOffdeltaChange(null as unknown as boolean, 10n)).toThrow('TRANSFER_SENDER_SIDE_INVALID');
    expect(() => deriveTransferOffdeltaChange(undefined as unknown as boolean, 10n)).toThrow('TRANSFER_SENDER_SIDE_INVALID');
  });

  test('rejects non-bigint amounts that would otherwise bypass amount < 0n and corrupt accounting', () => {
    expect(() => deriveTransferOffdeltaChange(false, undefined as unknown as bigint)).toThrow('TRANSFER_AMOUNT_INVALID');
    expect(() => deriveTransferOffdeltaChange(false, NaN as unknown as bigint)).toThrow('TRANSFER_AMOUNT_INVALID');
    expect(() => deriveTransferOffdeltaChange(false, '100' as unknown as bigint)).toThrow('TRANSFER_AMOUNT_INVALID');
    expect(() => deriveTransferOffdeltaChange(true, 100 as unknown as bigint)).toThrow('TRANSFER_AMOUNT_INVALID');
    expect(() => deriveTransferOffdeltaChange(true, Symbol('x') as unknown as bigint)).toThrow('TRANSFER_AMOUNT_INVALID');
  });
});
