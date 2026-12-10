import { describe, expect, test } from 'bun:test';
import { abiSchemaFromFragment, abiSchemaFromType, encodeAbi } from '../../protocol/crypto/abi-encode';

describe('abi-encode runtime guards', () => {
  test('rejects invalid uint, int, and bytesN widths', () => {
    for (const bad of ['uint0', 'uint7', 'uint264', 'int0', 'int9', 'int512', 'bytes0', 'bytes33']) {
      expect(() => abiSchemaFromType(bad)).toThrow('ABI_ENCODE_UNSUPPORTED_TYPE');
    }
    expect(abiSchemaFromType('uint8')).toEqual({ kind: 'uint', bits: 8 });
    expect(abiSchemaFromType('bytes32')).toEqual({ kind: 'bytesN', bytes: 32 });
  });

  test('encodes negative hex int256 string without SyntaxError', () => {
    const schema = abiSchemaFromType('int256');
    expect(encodeAbi(schema, '-0x10')).toBe(encodeAbi(schema, -16n));
  });

  test('rejects sparse arrays and sparse tuples', () => {
    const arrSchema = abiSchemaFromType('uint256[]');
    const sparseArr = new Array<bigint>(2);
    sparseArr[0] = 1n;
    expect(() => encodeAbi(arrSchema, sparseArr)).toThrow('ABI_ENCODE_INVALID_VALUE:sparse-array');

    const tupSchema = abiSchemaFromFragment({
      type: 'tuple',
      components: [{ name: 'a', type: 'uint256' }, { name: 'b', type: 'uint256' }],
    });
    const sparseTup = new Array<bigint>(2);
    sparseTup[0] = 1n;
    expect(() => encodeAbi(tupSchema, sparseTup)).toThrow('ABI_ENCODE_INVALID_VALUE:sparse-tuple');
  });

  test('rejects prototype-inherited tuple fields', () => {
    const tupSchema = abiSchemaFromFragment({
      type: 'tuple',
      components: [{ name: 'toString', type: 'string' }],
    });
    expect(() => encodeAbi(tupSchema, {})).toThrow('ABI_ENCODE_INVALID_VALUE:tuple-field-missing');
  });
});
