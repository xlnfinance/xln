import {
  assertOpaqueHtlcCiphertext,
  HTLC_OPAQUE_CIPHERTEXT_VERSION,
  type OpaqueHtlcCiphertext,
} from '../multi-recipient';
import {
  BinaryReader,
  BinaryWriter,
  MAX_HTLC_BINARY_LAYER_BYTES,
  base64ToRawBytes,
  hexToRawBytes,
  rawBytesToBase64,
  rawBytesToHex,
} from './binary';

const CIPHERTEXT_MAGIC = Uint8Array.of(0x58, 0x4c, 0x4d, 0x52); // XLMR
const ONION_MAGIC = Uint8Array.of(0x58, 0x4c, 0x4f, 0x4e); // XLON
const CIPHERTEXT_CODEC_VERSION = 1;
const ONION_CODEC_VERSION = 2;
const FINAL_LAYER = 1;
const FORWARD_LAYER = 2;
const MAX_UINT256 = (1n << 256n) - 1n;

export type DecodedOnionLayer = Readonly<{
  finalRecipient: true;
  secret: string;
  description?: string;
  startedAtMs?: number;
}> | Readonly<{
  nextHop: string;
  innerEnvelope: OpaqueHtlcCiphertext;
  forwardAmount: string;
}>;


const expectMagic = (reader: BinaryReader, expected: Uint8Array, code: string): void => {
  const actual = reader.raw(expected.length);
  if (actual.some((byte, index) => byte !== expected[index])) throw new Error(code);
};

const uint256Bytes = (value: bigint, code: string): Uint8Array => {
  if (value <= 0n || value > MAX_UINT256) throw new Error(code);
  return hexToRawBytes(`0x${value.toString(16).padStart(64, '0')}`, code, 32);
};

const bytesToUint256 = (bytes: Uint8Array): bigint => BigInt(rawBytesToHex(bytes));

/**
 * Encode the nested recipient envelope without recursively base64-encoding its
 * tail. Base64 remains the outer transport representation used by the existing
 * ciphertext object; every nested binary field is length-delimited exactly once.
 */
const encodeOpaqueCiphertext = (value: OpaqueHtlcCiphertext): Uint8Array => {
  const canonical = assertOpaqueHtlcCiphertext(value);
  const writer = new BinaryWriter(MAX_HTLC_BINARY_LAYER_BYTES, 'HTLC_CIPHERTEXT_BINARY_TOO_LARGE');
  writer.raw(CIPHERTEXT_MAGIC);
  writer.u8(CIPHERTEXT_CODEC_VERSION);
  writer.sized(base64ToRawBytes(canonical.ciphertext, 'HTLC_CIPHERTEXT_BODY_INVALID'));
  return writer.finish();
};

const decodeOpaqueCiphertext = (encoded: Uint8Array): OpaqueHtlcCiphertext => {
  const code = 'HTLC_CIPHERTEXT_BINARY_INVALID';
  const reader = new BinaryReader(encoded, MAX_HTLC_BINARY_LAYER_BYTES, code);
  expectMagic(reader, CIPHERTEXT_MAGIC, code);
  if (reader.u8() !== CIPHERTEXT_CODEC_VERSION) throw new Error('HTLC_CIPHERTEXT_BINARY_VERSION_INVALID');
  const ciphertext = rawBytesToBase64(reader.sized());
  reader.done();
  return assertOpaqueHtlcCiphertext({ version: HTLC_OPAQUE_CIPHERTEXT_VERSION, ciphertext });
};

export const encodeOnionLayer = (layer: DecodedOnionLayer): Uint8Array => {
  if (typeof layer !== 'object' || layer === null || Array.isArray(layer)) {
    throw new Error('HTLC_ONION_LAYER_INVALID');
  }
  const writer = new BinaryWriter(MAX_HTLC_BINARY_LAYER_BYTES, 'HTLC_ONION_LAYER_TOO_LARGE');
  writer.raw(ONION_MAGIC);
  writer.u8(ONION_CODEC_VERSION);
  if (Object.prototype.hasOwnProperty.call(layer, 'finalRecipient')) {
    if ((layer as { finalRecipient: unknown }).finalRecipient !== true) {
      throw new Error('HTLC_ONION_LAYER_INVALID');
    }
    const finalLayer = layer as Extract<DecodedOnionLayer, { finalRecipient: true }>;
    writer.u8(FINAL_LAYER);
    writer.raw(hexToRawBytes(finalLayer.secret, 'HTLC_ONION_FINAL_SECRET_INVALID', 32));
    const flags = (finalLayer.description !== undefined ? 1 : 0) | (finalLayer.startedAtMs !== undefined ? 2 : 0);
    writer.u8(flags);
    if (finalLayer.description !== undefined) {
      if (typeof finalLayer.description !== 'string') throw new Error('HTLC_ONION_DESCRIPTION_INVALID');
      writer.text(finalLayer.description);
    }
    if (finalLayer.startedAtMs !== undefined) {
      if (typeof finalLayer.startedAtMs !== 'number' || !Number.isSafeInteger(finalLayer.startedAtMs) || finalLayer.startedAtMs <= 0) {
        throw new Error('HTLC_ONION_STARTED_AT_INVALID');
      }
      writer.u64(BigInt(finalLayer.startedAtMs));
    }
  } else {
    const forwardLayer = layer as Extract<DecodedOnionLayer, { nextHop: string }>;
    if (typeof forwardLayer.nextHop !== 'string' || forwardLayer.nextHop.trim().length === 0) {
      throw new Error('HTLC_ONION_NEXT_HOP_INVALID');
    }
    if (typeof forwardLayer.forwardAmount !== 'string' || !/^[1-9][0-9]{0,77}$/.test(forwardLayer.forwardAmount)) {
      throw new Error('HTLC_ONION_FORWARD_AMOUNT_INVALID');
    }
    writer.u8(FORWARD_LAYER);
    writer.text(forwardLayer.nextHop);
    writer.raw(uint256Bytes(BigInt(forwardLayer.forwardAmount), 'HTLC_ONION_FORWARD_AMOUNT_INVALID'));
    writer.sized(encodeOpaqueCiphertext(forwardLayer.innerEnvelope));
  }
  return writer.finish();
};

export const decodeOnionLayer = (encoded: Uint8Array): DecodedOnionLayer => {
  const code = 'HTLC_ONION_LAYER_INVALID';
  const reader = new BinaryReader(encoded, MAX_HTLC_BINARY_LAYER_BYTES, code);
  expectMagic(reader, ONION_MAGIC, code);
  if (reader.u8() !== ONION_CODEC_VERSION) throw new Error('HTLC_ONION_LAYER_VERSION_INVALID');
  const kind = reader.u8();
  if (kind === FINAL_LAYER) {
    const secret = rawBytesToHex(reader.raw(32));
    const flags = reader.u8();
    if ((flags & ~3) !== 0) throw new Error(code);
    const description = (flags & 1) !== 0 ? reader.text() : undefined;
    const rawStartedAt = (flags & 2) !== 0 ? reader.u64() : undefined;
    if (rawStartedAt !== undefined && (rawStartedAt <= 0n || rawStartedAt > BigInt(Number.MAX_SAFE_INTEGER))) throw new Error(code);
    reader.done();
    return {
      finalRecipient: true,
      secret,
      ...(description !== undefined ? { description } : {}),
      ...(rawStartedAt !== undefined ? { startedAtMs: Number(rawStartedAt) } : {}),
    };
  }
  if (kind !== FORWARD_LAYER) throw new Error(code);
  const nextHop = reader.text();
  if (nextHop.trim().length === 0) throw new Error(code);
  const amount = bytesToUint256(reader.raw(32));
  if (amount <= 0n) throw new Error(code);
  const innerEnvelope = decodeOpaqueCiphertext(reader.sized());
  reader.done();
  return { nextHop, innerEnvelope, forwardAmount: amount.toString() };
};
