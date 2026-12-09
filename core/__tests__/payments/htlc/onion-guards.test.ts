import { describe, expect, test } from 'bun:test';
import { decodeOnionLayer, encodeOnionLayer, type DecodedOnionLayer } from '../../../protocol/htlc/codec/onion';

const SECRET = '0x' + 'ab'.repeat(32);

describe('htlc onion codec runtime guards', () => {
  test('round-trips valid final layer', () => {
    const encoded = encodeOnionLayer({ finalRecipient: true, secret: SECRET, description: 'hi', startedAtMs: 1234 });
    expect(decodeOnionLayer(encoded)).toEqual({ finalRecipient: true, secret: SECRET, description: 'hi', startedAtMs: 1234 });
  });

  test('rejects null/non-object and finalRecipient=false in encodeOnionLayer', () => {
    expect(() => encodeOnionLayer(null as unknown as DecodedOnionLayer)).toThrow('HTLC_ONION_LAYER_INVALID');
    expect(() => encodeOnionLayer({ finalRecipient: false, secret: SECRET } as unknown as DecodedOnionLayer)).toThrow('HTLC_ONION_LAYER_INVALID');
  });

  test('rejects empty/whitespace nextHop and non-canonical forwardAmount in encodeOnionLayer', () => {
    const inner = { version: 3, ciphertext: 'AAAA' } as const;
    expect(() => encodeOnionLayer({ nextHop: '   ', innerEnvelope: inner, forwardAmount: '100' })).toThrow('HTLC_ONION_NEXT_HOP_INVALID');
    expect(() => encodeOnionLayer({ nextHop: 'hub1', innerEnvelope: inner, forwardAmount: '0x10' })).toThrow('HTLC_ONION_FORWARD_AMOUNT_INVALID');
    expect(() => encodeOnionLayer({ nextHop: 'hub1', innerEnvelope: inner, forwardAmount: '007' })).toThrow('HTLC_ONION_FORWARD_AMOUNT_INVALID');
    expect(() => encodeOnionLayer({ nextHop: 'hub1', innerEnvelope: inner, forwardAmount: ' 10 ' })).toThrow('HTLC_ONION_FORWARD_AMOUNT_INVALID');
    expect(() => encodeOnionLayer({ nextHop: 'hub1', innerEnvelope: inner, forwardAmount: 'abc' })).toThrow('HTLC_ONION_FORWARD_AMOUNT_INVALID');
  });

  test('decodeOnionLayer rejects startedAtMs=0n symmetrically with encoder', () => {
    const valid = encodeOnionLayer({ finalRecipient: true, secret: SECRET, startedAtMs: 1 });
    // Overwrite last 8 bytes (u64 startedAtMs) with 0
    const tampered = new Uint8Array(valid);
    tampered.fill(0, tampered.length - 8);
    expect(() => decodeOnionLayer(tampered)).toThrow('HTLC_ONION_LAYER_INVALID');
  });
});
