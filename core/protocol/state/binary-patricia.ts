/** Bitwise 256-bit Patricia key traversal shared across Merkle registries. */

export const binaryPatriciaKeyBit = (key: string, bit: number): 0 | 1 => {
  const offset = 2 + Math.floor(bit / 8) * 2;
  const byte = Number.parseInt(key.slice(offset, offset + 2), 16);
  return ((byte >> (7 - (bit % 8))) & 1) as 0 | 1;
};

export const firstDifferentBinaryPatriciaBit = (left: string, right: string): number => {
  for (let bit = 0; bit < 256; bit += 1) {
    if (binaryPatriciaKeyBit(left, bit) !== binaryPatriciaKeyBit(right, bit)) return bit;
  }
  return -1;
};
