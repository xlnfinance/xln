import { expect, test } from 'bun:test';
import { hexlify, randomBytes } from 'ethers';
import { assertPayment, participants } from './reserve-payments';

test('XLNC reserve payments use independent lazy entities and an exclusive allocation of the posted USDC', () => {
  const seed = hexlify(randomBytes(32));
  const parties = participants(seed);
  expect(participants(seed)).toEqual(parties);
  expect(parties.custody).not.toEqual(parties.hub);
  const start = { backing: 1_000_000n, foundation: 1_000_000n, reserve: 0n, hub: 0n, collateral: 0n, ondelta: 0n };
  const r2r = { ...start, foundation: 900_000n, reserve: 100_000n };
  assertPayment('start', parties, start);
  assertPayment('r2r', parties, r2r);
  expect(() => assertPayment('r2r', parties, start)).toThrow('XLNC_PAYMENT_BALANCES');
  for (const side of [parties, { custody: parties.hub, hub: parties.custody }]) {
    const ondelta = BigInt(side.custody) < BigInt(side.hub) ? 200_000n : 0n;
    const r2c = { ...r2r, foundation: 700_000n, collateral: 200_000n, ondelta };
    assertPayment('r2c', side, r2c);
    for (const [key, value] of Object.entries(r2c)) {
      expect(() => assertPayment('r2c', side, { ...r2c, [key]: value + 1n })).toThrow('XLNC_PAYMENT_BALANCES');
    }
  }
});
