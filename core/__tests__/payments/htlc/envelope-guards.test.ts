import { describe, expect, test } from 'bun:test';
import {
  computeHtlcEnvelopeContextHash,
  validateEnvelope,
  type HtlcEnvelopeContext,
} from '../../../protocol/htlc/codec/envelope';
import type { DecodedOnionLayer } from '../../../protocol/htlc/codec/onion';

const SECRET = '0x' + 'cd'.repeat(32);

describe('htlc envelope runtime guards', () => {
  test('validateEnvelope rejects null, finalRecipient=false, coerced secret, and fractional startedAtMs', () => {
    expect(validateEnvelope({ finalRecipient: true, secret: SECRET, startedAtMs: 1000 })).toBe(true);
    expect(() => validateEnvelope(null as unknown as DecodedOnionLayer)).toThrow('Envelope must be an object');
    expect(() => validateEnvelope({ finalRecipient: false, secret: SECRET } as unknown as DecodedOnionLayer)).toThrow('finalRecipient=true');
    expect(() => validateEnvelope({ finalRecipient: true, secret: { toString: () => SECRET } } as unknown as DecodedOnionLayer)).toThrow('must have secret');
    expect(() => validateEnvelope({ finalRecipient: true, secret: SECRET, startedAtMs: 1.5 })).toThrow('positive safe integer');
  });

  test('validateEnvelope rejects blank/non-string nextHop, non-object innerEnvelope, and hex/overflow forwardAmount', () => {
    const inner = { version: 3, ciphertext: 'AAAA' } as const;
    expect(validateEnvelope({ nextHop: 'hub1', innerEnvelope: inner, forwardAmount: '100' })).toBe(true);
    expect(() => validateEnvelope({ nextHop: '   ', innerEnvelope: inner, forwardAmount: '100' })).toThrow('must have nextHop');
    expect(() => validateEnvelope({ nextHop: 123 as unknown as string, innerEnvelope: inner, forwardAmount: '100' })).toThrow('must have nextHop');
    expect(() => validateEnvelope({ nextHop: 'hub1', innerEnvelope: 'raw' as unknown as typeof inner, forwardAmount: '100' })).toThrow('must have innerEnvelope');
    expect(() => validateEnvelope({ nextHop: 'hub1', innerEnvelope: inner, forwardAmount: '0x10' })).toThrow('canonical positive decimal uint256');
    expect(() => validateEnvelope({ nextHop: 'hub1', innerEnvelope: inner, forwardAmount: String(1n << 256n) })).toThrow('canonical positive decimal uint256');
  });

  test('computeHtlcEnvelopeContextHash rejects non-bigint amount and null context', () => {
    const base: HtlcEnvelopeContext = {
      fromEntityId: '0x' + '11'.repeat(32),
      toEntityId: '0x' + '22'.repeat(32),
      domain: { chainId: 1, depositoryAddress: '0x' + '33'.repeat(20) },
      hashlock: '0x' + '44'.repeat(32),
      tokenId: 1,
      amount: 100n,
      timelock: 1000n,
      revealBeforeHeight: 10,
    };
    expect(computeHtlcEnvelopeContextHash(base)).toMatch(/^0x[0-9a-f]{64}$/);
    expect(() => computeHtlcEnvelopeContextHash(null as unknown as HtlcEnvelopeContext)).toThrow('HTLC_CONTEXT_INVALID');
    expect(() => computeHtlcEnvelopeContextHash({ ...base, amount: null as unknown as bigint })).toThrow('HTLC_CONTEXT_AMOUNT_INVALID');
  });
});
