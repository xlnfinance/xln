const HEX_NIBBLE = new Int8Array(128).fill(-1);
for (let value = 0; value < 16; value += 1) {
  HEX_NIBBLE['0123456789abcdef'.charCodeAt(value)] = value;
  HEX_NIBBLE['0123456789ABCDEF'.charCodeAt(value)] = value;
}

/** Writes the bytes of a `0x`-prefixed even-length hex string at `offset`; false on malformed input. */
export const writeHexBytes = (target: Uint8Array, offset: number, hex: string): boolean => {
  if (typeof hex !== 'string' || hex.length % 2 !== 0 || hex.charCodeAt(0) !== 0x30 || (hex.charCodeAt(1) | 0x20) !== 0x78) {
    return false;
  }
  let write = offset;
  for (let index = 2; index < hex.length; index += 2) {
    const high = HEX_NIBBLE[hex.charCodeAt(index)] ?? -1;
    const low = HEX_NIBBLE[hex.charCodeAt(index + 1)] ?? -1;
    if (high < 0 || low < 0) return false;
    target[write++] = (high << 4) | low;
  }
  return true;
};

/** Bytes of a `0x`-prefixed even-length hex string; throws on malformed input. */
export const hexToBytes = (hex: string): Uint8Array => {
  const bytes = new Uint8Array(typeof hex === 'string' && hex.length > 2 ? (hex.length - 2) >> 1 : 0);
  if (!writeHexBytes(bytes, 0, hex)) throw new Error(`HEX_BYTES_INVALID:${String(hex).slice(0, 16)}`);
  return bytes;
};

const HEX_BYTE_TEXT = Array.from({ length: 256 }, (_, value) => value.toString(16).padStart(2, '0'));

/** Lowercase `0x` hex. */
export const bytesToHex = (bytes: Uint8Array): string => {
  let output = '0x';
  for (const byte of bytes) output += HEX_BYTE_TEXT[byte];
  return output;
};

export const bytesEqual = (left: Uint8Array, right: Uint8Array): boolean => {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) if (left[index] !== right[index]) return false;
  return true;
};

/** Lexicographic byte order; a shorter prefix sorts first. */
export const compareBytes = (left: Uint8Array, right: Uint8Array): number => {
  const limit = Math.min(left.length, right.length);
  for (let index = 0; index < limit; index += 1) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return left.length - right.length;
};
