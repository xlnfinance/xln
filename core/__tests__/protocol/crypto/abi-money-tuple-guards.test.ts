import { describe, expect, test } from 'bun:test';
import {
  decodeInt512,
  decodeInt768,
  decodeSignedAmount,
  decodeUint512,
  decodeUint768,
} from '../../../protocol/crypto/abi-money';

describe('abi-money tuple guards', () => {
  test('decodes valid dense positional arrays and plain objects', () => {
    expect(decodeSignedAmount([false, 42n])).toBe(42n);
    expect(decodeSignedAmount({ negative: true, magnitude: 42n })).toBe(-42n);
    expect(decodeInt512([0n, 7n])).toBe(7n);
    expect(decodeUint512([0n, 9n])).toBe(9n);
    expect(decodeInt768([0n, 0n, 11n])).toBe(11n);
    expect(decodeUint768([0n, 0n, 13n])).toBe(13n);
  });

  test('rejects sparse arrays with trailing or all holes as ABI_MONEY_TUPLE_FIELDS', () => {
    const trailingHole = [false];
    trailingHole.length = 2;
    expect(() => decodeSignedAmount(trailingHole)).toThrow('ABI_MONEY_TUPLE_FIELDS:SignedAmount');

    const emptySparse2 = new Array(2);
    expect(() => decodeInt512(emptySparse2)).toThrow('ABI_MONEY_TUPLE_FIELDS:Int512');
    expect(() => decodeUint512(emptySparse2)).toThrow('ABI_MONEY_TUPLE_FIELDS:Uint512');

    const trailingHole3 = [0n, 0n];
    trailingHole3.length = 3;
    expect(() => decodeInt768(trailingHole3)).toThrow('ABI_MONEY_TUPLE_FIELDS:Int768');
    expect(() => decodeUint768(trailingHole3)).toThrow('ABI_MONEY_TUPLE_FIELDS:Uint768');
  });

  test('rejects positional arrays and named tuples carrying Symbol expando properties', () => {
    const sym = Symbol('extra');
    const arrWithSym = Object.assign([false, 1n], { [sym]: 'x' });
    expect(() => decodeSignedAmount(arrWithSym)).toThrow('ABI_MONEY_TUPLE_FIELDS:SignedAmount');

    const objWithSym = { negative: false, magnitude: 1n, [sym]: 'x' };
    expect(() => decodeSignedAmount(objWithSym)).toThrow('ABI_MONEY_TUPLE_FIELDS:SignedAmount');

    const int512ObjWithSym = { high: 0n, low: 1n, [sym]: 'x' };
    expect(() => decodeInt512(int512ObjWithSym)).toThrow('ABI_MONEY_TUPLE_FIELDS:Int512');
  });
});
