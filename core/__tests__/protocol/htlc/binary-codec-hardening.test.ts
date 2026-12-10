import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  BinaryReader,
  BinaryWriter,
  base64ToRawBytes,
  hexToRawBytes,
  rawBytesToBase64,
  rawBytesToHex,
} from '../../../protocol/htlc/codec/binary';

describe('htlc binary codec security hardening', () => {
  it('round-trips valid hex, base64, and BinaryWriter/BinaryReader values', () => {
    const raw = hexToRawBytes('0xdeadbeef', 'HEX_ERR', 4);
    assert.equal(rawBytesToHex(raw), '0xdeadbeef');
    const b64 = rawBytesToBase64(raw);
    assert.deepEqual(base64ToRawBytes(b64, 'B64_ERR'), raw);

    const writer = new BinaryWriter(64, 'WRITE_ERR');
    writer.u8(7);
    writer.u16(0x1234);
    writer.u32(0x89abcdef);
    writer.u64(0x0102030405060708n);
    writer.sized(raw);
    writer.text('hello');
    const encoded = writer.finish();

    const reader = new BinaryReader(encoded, 64, 'READ_ERR');
    assert.equal(reader.u8(), 7);
    assert.equal(reader.u16(), 0x1234);
    assert.equal(reader.u32(), 0x89abcdef);
    assert.equal(reader.u64(), 0x0102030405060708n);
    assert.deepEqual(reader.sized(), raw);
    assert.equal(reader.text(), 'hello');
    reader.done();
  });

  it('rejects non-string, Symbol, null-proto, and invalid exactBytes in hexToRawBytes', () => {
    for (const bad of [null, undefined, 123, ['0xaa'], { toString: () => '0xaa' }, Symbol('h'), Object.create(null)]) {
      assert.throws(() => hexToRawBytes(bad as unknown as string, 'HEX_ERR'), /HEX_ERR/);
    }
    for (const badExact of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.throws(() => hexToRawBytes('0xaa', 'HEX_ERR', badExact), /HEX_ERR/);
    }
  });

  it('rejects non-string and non-canonical padding bits in base64ToRawBytes', () => {
    for (const bad of [null, undefined, 1234, ['AAAA'], Symbol('b'), Object.create(null)]) {
      assert.throws(() => base64ToRawBytes(bad as unknown as string, 'B64_ERR'), /B64_ERR/);
    }
    // Non-zero unused trailing bits: 'AB==' decodes to [0x00] but canonical encoding is 'AA=='
    assert.throws(() => base64ToRawBytes('AB==', 'B64_ERR'), /B64_ERR/);
    assert.throws(() => base64ToRawBytes('AAB=', 'B64_ERR'), /B64_ERR/);
    assert.deepEqual(base64ToRawBytes('AA==', 'B64_ERR'), new Uint8Array([0]));
  });

  it('enforces Uint8Array inputs in rawBytesToHex and rawBytesToBase64', () => {
    for (const bad of [null, 'abc', [1, 2], { length: 2 }]) {
      assert.throws(() => rawBytesToHex(bad as unknown as Uint8Array), /HTLC_BINARY_BYTES_INVALID/);
      assert.throws(() => rawBytesToBase64(bad as unknown as Uint8Array), /HTLC_BINARY_BYTES_INVALID/);
    }
  });

  it('guards BinaryWriter maxBytes cap, Uint8Array, bigint u64, and string text', () => {
    for (const badMax of [Number.NaN, -1, 1.5, Number.POSITIVE_INFINITY, '10' as unknown as number]) {
      assert.throws(() => new BinaryWriter(badMax, 'CAP_ERR'), /CAP_ERR/);
    }
    const writer = new BinaryWriter(16, 'WRITE_ERR');
    assert.throws(() => writer.raw({ length: Number.NaN } as unknown as Uint8Array), /WRITE_ERR/);
    assert.throws(() => writer.sized('abc' as unknown as Uint8Array), /WRITE_ERR/);
    assert.throws(() => writer.u64(42 as unknown as bigint), /WRITE_ERR/);
    assert.throws(() => writer.u64(-1n), /WRITE_ERR/);
    assert.throws(() => writer.text(123 as unknown as string), /WRITE_ERR/);
    assert.throws(() => writer.text(Symbol('t') as unknown as string), /WRITE_ERR/);
  });

  it('guards BinaryReader maxBytes cap and Uint8Array input', () => {
    for (const badMax of [Number.NaN, -1, 1.5, Number.POSITIVE_INFINITY]) {
      assert.throws(() => new BinaryReader(new Uint8Array([1]), badMax, 'READ_CAP_ERR'), /READ_CAP_ERR/);
    }
    for (const badInput of [null, 'abc', [1, 2], { length: 0 }]) {
      assert.throws(() => new BinaryReader(badInput as unknown as Uint8Array, 16, 'READ_INPUT_ERR'), /READ_INPUT_ERR/);
    }
  });
});
