import { decodeBinaryPayload } from '@xln/core/protocol/serialization/binary-codec';
import { safeStringify } from '@xln/core/protocol/serialization';
import { STORAGE_ACCOUNT_FIELD_BY_TAG } from '@xln/core/node/storage/schema/account-field-tags';

export type DecodedBlob = {
  label: string;
  preview: string;
  pretty: string | null;
  byteLength: number;
};

const decoder = new TextDecoder();

export const formatBytes = (byteLength: number): string => {
  if (!Number.isFinite(byteLength) || byteLength < 0) return '-';
  if (byteLength < 1024) return `${byteLength} B`;
  if (byteLength < 1024 * 1024) return `${(byteLength / 1024).toFixed(1)} KB`;
  return `${(byteLength / (1024 * 1024)).toFixed(2)} MB`;
};

const toBytes = (raw: unknown): Uint8Array | null => {
  if (raw instanceof Uint8Array) return raw;
  if (raw instanceof ArrayBuffer) return new Uint8Array(raw);
  if (ArrayBuffer.isView(raw)) return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  return null;
};

const hexOf = (bytes: Uint8Array, limit = bytes.byteLength): string => {
  const slice = bytes.subarray(0, limit);
  const body = Array.from(slice, byte => byte.toString(16).padStart(2, '0')).join('');
  return bytes.byteLength > limit ? `${body}…` : body;
};

const readU16 = (bytes: Uint8Array, offset: number): number | null =>
  bytes.byteLength < offset + 2 ? null : new DataView(bytes.buffer, bytes.byteOffset + offset, 2).getUint16(0, false);

const readU32 = (bytes: Uint8Array, offset: number): number | null =>
  bytes.byteLength < offset + 4 ? null : new DataView(bytes.buffer, bytes.byteOffset + offset, 4).getUint32(0, false);

const readU64 = (bytes: Uint8Array, offset = 1): number | null =>
  bytes.byteLength < offset + 8
    ? null
    : Number(new DataView(bytes.buffer, bytes.byteOffset + offset, 8).getBigUint64(0, false));

const readEntityId = (bytes: Uint8Array, offset: number): string | null =>
  bytes.byteLength < offset + 32 ? null : `0x${hexOf(bytes.subarray(offset, offset + 32))}`;

const readTextAt = (bytes: Uint8Array, offset: number): string | null => {
  const len = readU16(bytes, offset);
  if (len === null || bytes.byteLength < offset + 2 + len) return null;
  return decoder.decode(bytes.subarray(offset + 2, offset + 2 + len));
};

export const decodeStorageKeyLabel = (bytes: Uint8Array): string | null => {
  const tag = bytes[0];
  const height = readU64(bytes, 1);
  if (tag === 0x20 && bytes.byteLength === 1) return 'head';
  if (tag === 0x10 && height !== null) return `frame/${height}`;
  if (tag === 0x11 && height !== null) return `diff/${height}`;
  if (tag === 0x12 && height !== null && bytes.byteLength === 9) return `snapshot/manifest/${height}`;
  if (tag === 0x21) return `live/entity/${readEntityId(bytes, 1) ?? hexOf(bytes)}`;
  if (tag === 0x22) {
    const owner = readEntityId(bytes, 1);
    const peer = readEntityId(bytes, 33);
    if (owner && peer) return `live/account/${owner}/${peer}`;
  }
  if (tag === 0x24 && bytes.byteLength === 66) {
    const owner = readEntityId(bytes, 1);
    const peer = readEntityId(bytes, 33);
    const field = STORAGE_ACCOUNT_FIELD_BY_TAG.get(bytes[65] ?? -1);
    if (owner && peer && field) return `live/account-field/${owner}/${peer}/${field}`;
  }
  if (tag === 0x23) {
    const owner = readEntityId(bytes, 1);
    const pair = readTextAt(bytes, 33);
    if (owner && pair) return `live/book/${owner}/${pair}`;
  }
  if (tag === 0x26 && bytes.byteLength === 65) {
    return `live/replica-meta/${readEntityId(bytes, 1) ?? '?'}/${readEntityId(bytes, 33) ?? '?'}`;
  }
  if ((tag === 0x2a || tag === 0x2b || tag === 0x2c) && bytes.byteLength === 33) {
    const family = tag === 0x2a ? 'certified-board' : tag === 0x2b ? 'consumption' : 'account-j-claim';
    return `${family}/${readEntityId(bytes, 1) ?? '?'}`;
  }
  if (tag === 0x31 || tag === 0x32 || tag === 0x33 || tag === 0x34) {
    const family = tag === 0x31 ? 'snapshot/entity' : tag === 0x32 ? 'snapshot/account' : tag === 0x33 ? 'snapshot/book' : 'snapshot/replica-meta';
    const owner = readEntityId(bytes, 9);
    if (height !== null && owner) return `${family}/${height}/${owner}`;
  }
  if (tag === 0x7e) {
    const logicalLen = readU16(bytes, 1);
    if (logicalLen !== null && bytes.byteLength >= 3 + logicalLen + 1) {
      const logical = decodeStorageKeyLabel(bytes.subarray(3, 3 + logicalLen)) ?? hexOf(bytes.subarray(3, 3 + logicalLen), 24);
      const kind = bytes[3 + logicalLen];
      if (kind === 0) return `rebranch/${logical}/leaf/${readU32(bytes, 4 + logicalLen) ?? '?'}`;
      if (kind === 1) return `rebranch/${logical}/branch/${hexOf(bytes.subarray(5 + logicalLen)) || 'root'}`;
    }
  }
  if (tag === 0x00 && bytes.byteLength === 1) return 'frame-db/head';
  if (tag === 0x01 && bytes.byteLength >= 73) {
    const owner = readEntityId(bytes, 1);
    const peer = readEntityId(bytes, 33);
    const accountHeight = readU64(bytes, 65);
    if (owner && peer && accountHeight !== null) return `frame-db/account/${owner}/${peer}/${accountHeight}`;
  }
  if (tag === 0x02 && height !== null) return `frame-db/runtime-activity/${height}`;
  if (tag === 0x04 && bytes.byteLength >= 81) {
    const owner = readEntityId(bytes, 9);
    const peer = readEntityId(bytes, 41);
    const accountHeight = readU64(bytes, 73);
    if (height !== null && owner && peer && accountHeight !== null) {
      return `frame-db/account-by-core/${height}/${owner}/${peer}/${accountHeight}`;
    }
  }
  return null;
};

export const decodeBlob = (raw: unknown, isKey: boolean): DecodedBlob => {
  const bytes = toBytes(raw);
  if (!bytes) {
    const text = typeof raw === 'string' ? raw : safeStringify(raw, 2);
    return {
      label: typeof raw === 'string' ? 'text' : typeof raw,
      preview: text.length > 240 ? `${text.slice(0, 240)}…` : text,
      pretty: text.length > 240 ? text : null,
      byteLength: new TextEncoder().encode(text).byteLength,
    };
  }
  if (isKey) {
    const label = decodeStorageKeyLabel(bytes);
    if (label) return { label, preview: label, pretty: `0x${hexOf(bytes)}`, byteLength: bytes.byteLength };
    const text = decoder.decode(bytes);
    const printable = /^[\x20-\x7e]+$/.test(text);
    return {
      label: printable ? 'ascii' : 'bytes',
      preview: printable ? text : `0x${hexOf(bytes, 48)}`,
      pretty: `0x${hexOf(bytes)}`,
      byteLength: bytes.byteLength,
    };
  }
  try {
    const decoded = decodeBinaryPayload(bytes);
    const pretty = safeStringify(decoded, 2);
    return {
      label: 'xln/codec',
      preview: pretty.length > 320 ? `${pretty.slice(0, 320)}…` : pretty,
      pretty,
      byteLength: bytes.byteLength,
    };
  } catch {
    const text = decoder.decode(bytes);
    const printable = text.length > 0 && /^[\s\x20-\x7e]+$/.test(text);
    if (printable) {
      return { label: 'text', preview: text.length > 320 ? `${text.slice(0, 320)}…` : text, pretty: text, byteLength: bytes.byteLength };
    }
    return { label: 'bytes', preview: `0x${hexOf(bytes, 64)}`, pretty: `0x${hexOf(bytes)}`, byteLength: bytes.byteLength };
  }
};
