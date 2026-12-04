import { isAddress } from 'ethers';
import { sha256 } from '@noble/hashes/sha2.js';

const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const BASE58_INDEX = new Map(Array.from(BASE58_ALPHABET, (ch, idx) => [ch, BigInt(idx)] as const));

function decodeTronBase58ToHex(address: string): string | null {
  if (/^41[0-9a-f]{40}$/i.test(address)) return address.toLowerCase();
  if (address.length < 26 || address.length > 35) return null;
  let acc = 0n;
  for (const ch of address) {
    const digit = BASE58_INDEX.get(ch);
    if (digit === undefined) return null;
    acc = acc * 58n + digit;
  }
  const bytes = new Uint8Array(25);
  for (let i = 24; i >= 0; i -= 1) {
    bytes[i] = Number(acc & 0xffn);
    acc >>= 8n;
  }
  if (acc !== 0n || bytes[0] !== 0x41) return null;
  const payload = bytes.subarray(0, 21);
  const checksum = sha256(sha256(payload));
  for (let i = 0; i < 4; i += 1) {
    if (bytes[21 + i] !== checksum[i]) return null;
  }
  return Array.from(payload, byte => byte.toString(16).padStart(2, '0')).join('');
}

/** Normalize only at the wallet boundary; Entity transactions keep their canonical 20-byte address. */
export function normalizeExternalRecipient(value: string, jurisdictionMode?: string): string {
  const address = value.trim();
  if (isAddress(address)) return address.toLowerCase();
  // Base58 is case-sensitive and checksum-bearing. Never lowercase it before validation,
  // and never interpret a Tron recipient on an EVM jurisdiction.
  if (jurisdictionMode === 'tron') {
    const hex = decodeTronBase58ToHex(address);
    if (hex && /^41[0-9a-f]{40}$/.test(hex)) return `0x${hex.slice(2)}`;
  }
  throw new Error('Recipient must be a valid EOA address');
}
