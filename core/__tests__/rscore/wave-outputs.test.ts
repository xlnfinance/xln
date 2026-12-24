import { describe, expect, test } from 'bun:test';

import { packWireValue, unpackWireValue, type RscoreWireValue } from '../../rscore/client';
import { decodeEntityOutputForTests } from '../../rscore/entity/round-wire';
import { deserializeTaggedJson, safeStringify } from '../../protocol/serialization';
import { decodeWaveOutputForTests, waveOutputRow, waveOutputWireForTests } from '../../rscore/wave-decode';
import vectors from './admission-domain-vectors.json';

/**
 * Outputs are the part of a wave the runtime acts on outside the account: a
 * forward becomes the next hop's payment, a revealed secret settles an
 * upstream lock. Decoding them positionally would let a shifted field travel
 * as a route or an amount, so every variant is read by name — and every
 * variant must re-encode to the bytes it came from, because the wave's parity
 * digest is computed over exactly those bytes.
 *
 * Parity target: `account_output` in crates/process/src/wire_encode.rs.
 */

const OFFER: RscoreWireValue[] = [
  3, 'offer-1', `0x${'11'.repeat(32)}`, `0x${'22'.repeat(32)}`,
  1, 6, '1000000', 2, 6, '2000000', '0', '1900000', '20000', 1, 0, 7,
];

const CASES: { name: string; wire: RscoreWireValue[]; row: unknown[] }[] = [
  {
    name: 'directPaymentForward',
    wire: [0, 1, '25', [`0x${'aa'.repeat(32)}`, `0x${'bb'.repeat(32)}`], 'memo', 1, `0x${'aa'.repeat(32)}`],
    row: ['forward', 1, '25', [`0x${'aa'.repeat(32)}`, `0x${'bb'.repeat(32)}`], 'memo', 'trusted', `0x${'aa'.repeat(32)}`],
  },
  {
    name: 'directPaymentForward/no description',
    wire: [0, 1, '25', [`0x${'aa'.repeat(32)}`], null, 1, `0x${'aa'.repeat(32)}`],
    row: ['forward', 1, '25', [`0x${'aa'.repeat(32)}`], null, 'trusted', `0x${'aa'.repeat(32)}`],
  },
  {
    name: 'htlcSecret',
    wire: [1, 'lock-1', `0x${'ab'.repeat(32)}`, `0x${'cd'.repeat(32)}`, 1, '500'],
    row: ['secret', 'lock-1', `0x${'ab'.repeat(32)}`, `0x${'cd'.repeat(32)}`, 1, '500'],
  },
  {
    name: 'htlcError',
    wire: [2, 'lock-1', `0x${'ab'.repeat(32)}`, 1, '500', 'expired'],
    row: ['error', 'lock-1', `0x${'ab'.repeat(32)}`, 1, '500', 'expired'],
  },
  {
    name: 'htlcError/no reason',
    wire: [2, 'lock-1', `0x${'ab'.repeat(32)}`, 1, '500', null],
    row: ['error', 'lock-1', `0x${'ab'.repeat(32)}`, 1, '500', null],
  },
  {
    name: 'swapOfferUpsert',
    wire: OFFER,
    row: [
      'offerUpsert', 'offer-1', `0x${'11'.repeat(32)}`, `0x${'22'.repeat(32)}`,
      1, 6, '1000000', 2, 6, '2000000', '0', '1900000', '20000', 1, 0, 7,
    ],
  },
  {
    name: 'swapOfferUpsert/no time in force',
    wire: [...OFFER.slice(0, 13), null, ...OFFER.slice(14)],
    row: [
      'offerUpsert', 'offer-1', `0x${'11'.repeat(32)}`, `0x${'22'.repeat(32)}`,
      1, 6, '1000000', 2, 6, '2000000', '0', '1900000', '20000', null, 0, 7,
    ],
  },
  { name: 'swapOfferRemove/left maker', wire: [4, 'offer-1', 0], row: ['offerRemove', 'offer-1'] },
  { name: 'swapOfferRemove/right maker', wire: [4, 'offer-2', 1], row: ['offerRemove', 'offer-2'] },
  { name: 'swapCancelRequest', wire: [5, 'offer-1'], row: ['cancelRequest', 'offer-1'] },
  {
    name: 'accountSettledFinalized',
    wire: [6, 1, 43, '-12', '34'],
    row: ['accountSettledFinalized', 1, 43, '-12', '34'],
  },
  {
    name: 'requestCollateralCommitted',
    wire: [7, `0x${'11'.repeat(32)}`, `0x${'22'.repeat(32)}`, 1, '499', '1', 1_000],
    row: [
      'requestCollateralCommitted',
      `0x${'11'.repeat(32)}`,
      `0x${'22'.repeat(32)}`,
      1,
      '499',
      '1',
      1_000,
    ],
  },
];

describe('wave outputs', () => {
  test('the wire refuses integers MessagePack cannot represent exactly', () => {
    expect(unpackWireValue(packWireValue(0xffff_ffff_ffff_ffffn)))
      .toBe(0xffff_ffff_ffff_ffffn);
    expect(unpackWireValue(packWireValue(-0x8000_0000_0000_0000n)))
      .toBe(-0x8000_0000_0000_0000n);
    expect(() => packWireValue(0x1_0000_0000_0000_0000n))
      .toThrow('RSCORE_CLIENT_INTEGER_RANGE');
    expect(() => packWireValue(-0x8000_0000_0000_0001n))
      .toThrow('RSCORE_CLIENT_INTEGER_RANGE');
    expect(() => packWireValue(Number.MAX_SAFE_INTEGER + 1))
      .toThrow('RSCORE_CLIENT_INTEGER_UNSAFE');
  });

  test('every variant decodes into the row TypeScript compares against', () => {
    for (const { name, wire, row } of CASES) {
      const decoded = decodeWaveOutputForTests(unpackWireValue(packWireValue(wire)));
      expect({ name, row: waveOutputRow(decoded) }).toEqual({ name, row: row as never });
    }
  });

  test('every variant re-encodes to the bytes it arrived as', () => {
    for (const { name, wire } of CASES) {
      const bytes = packWireValue(wire);
      const decoded = decodeWaveOutputForTests(unpackWireValue(bytes));
      expect(`${name}:${packWireValue(waveOutputWireForTests(decoded)).toString('hex')}`)
        .toBe(`${name}:${bytes.toString('hex')}`);
    }
  });

  test('a field of the wrong arity or kind is refused, never read past', () => {
    // One field short: the old positional reader would have taken the next
    // variant's field as this one's.
    expect(() => decodeWaveOutputForTests([1, 'lock-1', `0x${'ab'.repeat(32)}`, `0x${'cd'.repeat(32)}`, 1]))
      .toThrow('output.htlcSecret:arity:5:6');
    // A forward can only be trusted: that is what the transition emits it for.
    expect(() => decodeWaveOutputForTests([0, 1, '25', [], null, 0, `0x${'aa'.repeat(32)}`]))
      .toThrow('output.deliveryMode:0');
    expect(() => decodeWaveOutputForTests([9, 'offer-1'])).toThrow('output.tag:9');
  });

  test('the committed Entity receipt preserves the typed Account fields', () => {
    expect(decodeEntityOutputForTests([
      8, Buffer.alloc(32, 0x11), Buffer.alloc(32, 0x22), 1, '499', '1', 1_000,
    ])).toEqual({
      kind: 'requestCollateralCommitted',
      entityId: `0x${'11'.repeat(32)}`,
      accountId: `0x${'22'.repeat(32)}`,
      tokenId: 1,
      requestedAmount: 499n,
      prepaidFee: 1n,
      requestedAt: 1_000,
    });
  });
});

test('the amount of a received payment is one canonical decimal text, as in tagged JSON', () => {
  const digest = (byte: number) => new Uint8Array(32).fill(byte);
  const received = (amount: string) => decodeEntityOutputForTests(
    [2, digest(1), digest(2), digest(1), digest(3), digest(4), 1, amount, null, null, null, 9],
  );
  const tagged = (value: string) => deserializeTaggedJson(safeStringify({ __xlnType: 'BigInt', value }));
  for (const text of vectors.decimal.canonical) {
    expect(received(text)).toMatchObject({ kind: 'htlcReceived', amount: BigInt(text) });
    expect(tagged(text)).toBe(BigInt(text));
  }
  for (const text of vectors.decimal.refused) {
    expect(() => received(text), text).toThrow('RSCORE_ENTITY_OUTPUT_AMOUNT');
    expect(() => tagged(text), text).toThrow();
  }
});
