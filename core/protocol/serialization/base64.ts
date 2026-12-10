/**
 * Browser-safe canonical Base64 codec for protocol bytes.
 *
 * Every producer emits padded RFC 4648 text. The decoder rejects malformed or
 * non-canonical spellings before they reach crypto code, so Bun and browsers
 * cannot disagree through their different Buffer/atob permissiveness.
 */

// RFC 4648 canonical padding: trailing unused bits before `==` (4 bits -> [AQgw])
// or `=` (2 bits -> [AEIMQUYcgkosw048]) must be zero.
const CANONICAL_BASE64 =
  /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/][AQgw]==|[A-Za-z0-9+/]{2}[AEIMQUYcgkosw048]=)?$/u;

export const encodeBase64Bytes = (bytes: Uint8Array): string => {
  if (!(bytes instanceof Uint8Array)) throw new Error('PROTOCOL_BASE64_BYTES_INVALID');
  if (typeof Buffer !== 'undefined') return Buffer.from(bytes).toString('base64');
  let binary = '';
  const chunkSize = 0x8000;
  for (let index = 0; index < bytes.length; index += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(index, Math.min(index + chunkSize, bytes.length)));
  }
  return btoa(binary);
};

export const decodeBase64Bytes = (
  value: string,
  errorCode = 'PROTOCOL_BASE64_INVALID',
): Uint8Array => {
  if (typeof value !== 'string' || value.length % 4 !== 0) throw new Error(errorCode);
  if (typeof Buffer !== 'undefined') {
    // The unicode regex over multi-megabyte envelopes was 6% of a Hub's CPU.
    // Two native passes (decode, re-encode) prove canonical padded RFC 4648
    // exactly as strictly: any stray or non-canonical character changes the
    // round trip.
    const decoded = Buffer.from(value, 'base64');
    if (decoded.toString('base64') !== value) throw new Error(errorCode);
    return new Uint8Array(decoded);
  }
  if (!CANONICAL_BASE64.test(value)) throw new Error(errorCode);
  const binary = atob(value);
  return Uint8Array.from(binary, character => character.charCodeAt(0));
};
