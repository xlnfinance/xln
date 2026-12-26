import { decodeBinaryPayload } from '@xln/core/protocol/serialization/binary-codec';
import { safeStringify } from '@xln/core/protocol/serialization';
import { STORAGE_ACCOUNT_FIELD_BY_TAG } from '@xln/core/node/storage/schema/account-field-tags';

export type DecodedBlob = {
  label: string;
  preview: string;
  pretty: string | null;
  byteLength: number;
  valid?: boolean;
};

const decoder = new TextDecoder();

export const formatBytes = (byteLength: number): string => {
  if (!Number.isFinite(byteLength) || byteLength < 0) return '-';
  if (byteLength >= 1e15) return 'Unlimited';
  if (byteLength < 1024) return `${byteLength} B`;
  if (byteLength < 1024 ** 2) return `${(byteLength / 1024).toFixed(1)} KB`;
  if (byteLength < 1024 ** 3) return `${(byteLength / 1024 ** 2).toFixed(2)} MB`;
  if (byteLength < 1024 ** 4) return `${(byteLength / 1024 ** 3).toFixed(2)} GB`;
  return `${(byteLength / 1024 ** 4).toFixed(2)} TB`;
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

const startsWith = (bytes: Uint8Array, prefix: readonly number[]): boolean =>
  bytes.byteLength >= prefix.length && prefix.every((byte, index) => bytes[index] === byte);

const ACCOUNT_FIELDS_MAGIC = [0x58, 0x4c, 0x4e, 0x41, 0x46, 0x01] as const; // "XLNAF\x01"
const REBRANCH_MANIFEST_MAGIC = [0x58, 0x4c, 0x4e, 0x52, 0x42, 0x01] as const; // "XLNRB\x01"

const decodeStorageEnvelope = (bytes: Uint8Array, keyLabel?: string): DecodedBlob | null => {
  if (startsWith(bytes, ACCOUNT_FIELDS_MAGIC)) {
    const logicalBytes = readU32(bytes, 6);
    const fieldCount = readU16(bytes, 42);
    const valid = logicalBytes !== null && fieldCount !== null && bytes.byteLength === 44 + fieldCount * 33;
    const fields = valid
      ? Array.from({ length: fieldCount }, (_, index) => {
          const offset = 44 + index * 33;
          const tag = bytes[offset] ?? -1;
          return {
            tag,
            field: STORAGE_ACCOUNT_FIELD_BY_TAG.get(tag) ?? `unknown-${tag}`,
            hash: `0x${hexOf(bytes.subarray(offset + 1, offset + 33))}`,
          };
        })
      : [];
    const value = {
      format: 'typed Account fields',
      valid,
      logicalBytes,
      logicalHash: `0x${hexOf(bytes.subarray(10, 42))}`,
      fieldCount,
      fields,
    };
    return {
      label: valid ? 'xln/account-fields' : 'CORRUPT account-fields',
      preview: `logical=${formatBytes(logicalBytes ?? 0)} fields=${fieldCount ?? '?'} valid=${valid}`,
      pretty: safeStringify(value, 2),
      byteLength: bytes.byteLength,
      valid,
    };
  }

  if (startsWith(bytes, REBRANCH_MANIFEST_MAGIC)) {
    const totalBytes = readU32(bytes, 6);
    const leafCount = readU32(bytes, 10);
    const rootKind = bytes[14] === 1 ? 'leaf' : bytes[14] === 2 ? 'branch' : 'invalid';
    const pathBytes = bytes[15] ?? 0xff;
    const hashOffset = 16 + pathBytes;
    const valid = pathBytes <= 4 && rootKind !== 'invalid' && bytes.byteLength === hashOffset + 48;
    const value = {
      format: 'mutable rebranch manifest',
      valid,
      totalBytes,
      leafCount,
      rootKind,
      rootPath: hexOf(bytes.subarray(16, hashOffset)),
      rootHash: `0x${hexOf(bytes.subarray(hashOffset, hashOffset + 32))}`,
      checksum: `0x${hexOf(bytes.subarray(hashOffset + 32, hashOffset + 48))}`,
    };
    return {
      label: valid ? 'xln/rebranch-manifest' : 'CORRUPT rebranch-manifest',
      preview: `${formatBytes(totalBytes ?? 0)} leaves=${leafCount ?? '?'} root=${rootKind} valid=${valid}`,
      pretty: safeStringify(value, 2),
      byteLength: bytes.byteLength,
      valid,
    };
  }

  if (keyLabel?.startsWith('rebranch/') && keyLabel.includes('/branch/')) {
    const pathBytes = bytes[1] ?? 0xff;
    const childCount = readU16(bytes, 2 + pathBytes);
    const valid = bytes[0] === 1 && pathBytes <= 4 && childCount !== null;
    const value = {
      format: 'mutable rebranch branch',
      valid,
      path: hexOf(bytes.subarray(2, 2 + pathBytes)),
      childCount,
      physicalBytes: bytes.byteLength,
    };
    return {
      label: valid ? 'xln/rebranch-branch' : 'CORRUPT rebranch-branch',
      preview: `path=${value.path || 'root'} children=${childCount ?? '?'} valid=${valid}`,
      pretty: safeStringify(value, 2),
      byteLength: bytes.byteLength,
      valid,
    };
  }

  return null;
};

const withoutKeyDerivedFields = (value: unknown, keyLabel?: string): unknown => {
  if (!keyLabel || !value || typeof value !== 'object' || Array.isArray(value)) return value;
  const redundant = keyLabel.startsWith('frame-db/account-by-core/')
    ? ['coreHeight', 'entityId', 'counterpartyId', 'accountHeight']
    : keyLabel.startsWith('frame-db/account/')
      ? ['entityId', 'counterpartyId', 'accountHeight']
      : [];
  if (redundant.length === 0) return value;
  const record = value as Record<string, unknown>;
  const filtered: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(record)) {
    if (!redundant.includes(k)) filtered[k] = v;
  }
  return filtered;
};

export const decodeBlob = (raw: unknown, isKey: boolean, keyLabel?: string): DecodedBlob => {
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
  const envelope = decodeStorageEnvelope(bytes, keyLabel);
  if (envelope) return envelope;
  try {
    const decoded = withoutKeyDerivedFields(decodeBinaryPayload(bytes), keyLabel);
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
