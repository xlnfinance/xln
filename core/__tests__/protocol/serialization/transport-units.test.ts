import { describe, expect, test } from 'bun:test';
import { decodeRuntimeAdapterMessage } from '../../../node/api/runtime-adapter/codec';
import { deserializeWsMessage } from '../../../node/network/p2p/ws-protocol';
import { XLN_BINARY_MSGPACK_MAGIC, packTransportValue, unpackTransportValue } from '../../../protocol/serialization/binary-codec';
import { MAX_TRANSPORT_DECODED_UNITS, transportEncodedUnits } from '../../../protocol/serialization/transport-units';

const hex = (text: string): Uint8Array => Uint8Array.from(Buffer.from(text, 'hex'));

const emptyMaps = (count: number): Uint8Array => {
  const body = new Uint8Array(5 + count).fill(0x80);
  body[0] = 0xdd;
  new DataView(body.buffer).setUint32(1, count);
  return body;
};

/** A 1024-byte key defined once, then two more instances of its record. */
const longKeyRecords = (): Uint8Array => {
  const key = new Uint8Array(1024).fill(0x6b);
  return Uint8Array.from([0x93, 0xd4, 0x72, 0x40, 0x91, 0xda, 0x04, 0x00, ...key, 0x00, 0x40, 0x00, 0x40, 0x00]);
};

describe('peer messages are counted on their bytes before they are decoded', () => {
  // The Rust decoder pays the same units for the same bytes (`counts_the_units_typescript_counts`).
  test('counts the units the Rust decoder pays', () => {
    const golden = hex(
      'd4724095a6626967696e74a36d6170a66f626a656374a3736574a776657273696f6ecfab54a98ceb1f0ad282a161d30000000000000001a17ad30000000000000002d4724192a161a17aa17802d4730092a161a17a01',
    );
    expect(transportEncodedUnits(golden)).toBe(2_230);
    expect(transportEncodedUnits(longKeyRecords())).toBe(1_451);
    expect(transportEncodedUnits(hex(`d4724091d848${'ab'.repeat(16)}01`))).toBe(1_059);
    expect(transportEncodedUnits(emptyMaps(1_000))).toBe(21_001);
    expect(transportEncodedUnits(emptyMaps(1_000), 21_001)).toBe(21_001);
    expect(() => transportEncodedUnits(emptyMaps(1_000), 21_000)).toThrow('TRANSPORT_DECODED_UNITS_EXCEEDED:21001');
    expect(() => transportEncodedUnits(emptyMaps(60_000), 1_000)).toThrow('TRANSPORT_DECODED_UNITS_EXCEEDED:60001');
  });

  test('a message of one-byte empty Maps is refused on every peer path before msgpackr builds it', () => {
    const body = emptyMaps(Math.floor(MAX_TRANSPORT_DECODED_UNITS / 21) + 1);
    const framed = new Uint8Array(body.length + 1);
    framed[0] = XLN_BINARY_MSGPACK_MAGIC;
    framed.set(body, 1);
    for (const decode of [
      () => unpackTransportValue(body),
      () => deserializeWsMessage(framed),
      () => decodeRuntimeAdapterMessage(framed),
    ]) {
      expect(decode).toThrow('TRANSPORT_DECODED_UNITS_EXCEEDED');
    }
  });

  test('refuses what it cannot count: trailing bytes, a Set over a string, a record definition in ext8 form', () => {
    // msgpackr would serialise the whole decoded bin into its trailing-bytes error.
    expect(() => unpackTransportValue(hex('c403000000c0'))).toThrow('TRANSPORT_UNITS_TRAILING');
    // new Set over a string makes one entry per character.
    expect(() => unpackTransportValue(hex('d47300a3616263'))).toThrow('TRANSPORT_UNITS_SET');
    expect(() => unpackTransportValue(hex('c701724091a16101'))).toThrow('TRANSPORT_UNITS_EXTENSION');
  });

  test('an honest value passes and decodes unchanged', () => {
    const value = {
      amounts: [1n, 2n ** 200n, -7n],
      book: new Map([['bid', { price: 100n, size: 3 }]]),
      peers: new Set(['a', 'b']),
      proof: new Uint8Array([1, 2, 3]),
    };
    const bytes = packTransportValue(value);
    expect(transportEncodedUnits(bytes)).toBeGreaterThan(0);
    expect(unpackTransportValue(bytes)).toEqual(value);
  });
});
