import { decodeBinaryPayload } from '@xln/core/protocol/serialization/binary-codec';
import { safeStringify } from '@xln/core/protocol/serialization';
import { STORAGE_ACCOUNT_FIELD_BY_TAG } from '@xln/core/node/storage/schema/account-field-tags';
import { ACCOUNT_TREE_NAMESPACE_TAG } from '@xln/core/node/storage/schema/account-graph-codec';
import { STORAGE_ENTITY_FIELD_BY_TAG } from '@xln/core/node/storage/schema/entity/field-tags';
import { ENTITY_COLLECTION_NAMESPACE_TAG } from '@xln/core/node/storage/schema/entity/graph-codec';

export type DecodedBlob = {
  label: string;
  preview: string;
  pretty: string | null;
  byteLength: number;
  valid?: boolean;
};

const decoder = new TextDecoder();

const ENTITY_CONTEXT_KIND_NAMES: ReadonlyMap<number, string> = new Map([
  [0, 'manifest'],
  [1, 'gossipProfile'],
  [2, 'htlcEntry'],
  [3, 'htlcOriginated'],
  [4, 'peerAssertions'],
  [5, 'gossipProfileDigests'],
  [6, 'htlcEntryDigests'],
  [7, 'htlcOriginatedDigests'],
  [8, 'peerAssertionDigests'],
]);

const ENTITY_TREE_NAMES: ReadonlyMap<number, string> = new Map(
  Object.entries(ENTITY_COLLECTION_NAMESPACE_TAG).map(([name, tag]) => [tag, name]),
);

const ACCOUNT_TREE_NAMES: ReadonlyMap<number, string> = new Map(
  Object.entries(ACCOUNT_TREE_NAMESPACE_TAG).map(([name, tag]) => [tag, name]),
);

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

const readTextAt = (bytes: Uint8Array, offset: number): { value: string; nextOffset: number } | null => {
  const len = readU16(bytes, offset);
  if (len === null || bytes.byteLength < offset + 2 + len) return null;
  return {
    value: decoder.decode(bytes.subarray(offset + 2, offset + 2 + len)),
    nextOffset: offset + 2 + len,
  };
};

const decodeTreeTagLabel = (bytes: Uint8Array, tag: number): string | null => {
  if (tag === 0x15) return `runtime-machine/branch/${hexOf(bytes.subarray(1), 16) || 'root'}`;
  if (tag === 0x16) return `runtime-machine/leaf/${hexOf(bytes.subarray(1), 16)}`;
  if (tag === 0x2d || tag === 0x2e) {
    const owner = readEntityId(bytes, 1);
    const pair = readTextAt(bytes, 33);
    const side = pair ? bytes[pair.nextOffset] : undefined;
    if (owner && pair && (side === 0 || side === 1)) {
      const kind = tag === 0x2d ? 'branch' : 'leaf';
      const sideName = side === 0 ? 'bid' : 'ask';
      return `live/book-${kind}/${owner}/${pair.value}/${sideName}/${hexOf(bytes.subarray(pair.nextOffset + 1), 16)}`;
    }
  }
  if ((tag === 0x2f || tag === 0x30) && bytes.byteLength >= 67) {
    const owner = readEntityId(bytes, 1);
    const peer = readEntityId(bytes, 33);
    const nsTag = bytes[65] ?? -1;
    const nsName = ACCOUNT_TREE_NAMES.get(nsTag) ?? `ns-${nsTag}`;
    const kind = tag === 0x2f ? 'branch' : 'leaf';
    if (owner && peer) return `live/account-${kind}/${owner}/${peer}/${nsName}/${hexOf(bytes.subarray(66), 16)}`;
  }
  if ((tag === 0x37 || tag === 0x38) && bytes.byteLength >= 35) {
    const owner = readEntityId(bytes, 1);
    const nsTag = bytes[33] ?? -1;
    const nsName = ENTITY_TREE_NAMES.get(nsTag) ?? `ns-${nsTag}`;
    const kind = tag === 0x37 ? 'branch' : 'leaf';
    if (owner) return `live/entity-${kind}/${owner}/${nsName}/${hexOf(bytes.subarray(34), 16)}`;
  }
  return null;
};

/** Decode Schema v12 physical LevelDB/IndexedDB key prefixes into readable JEA labels. */
export const decodeStorageKeyLabel = (bytes: Uint8Array): string | null => {
  const tag = bytes[0];
  if (tag === undefined) return null;
  const height = readU64(bytes, 1);
  if (tag === 0x00 && bytes.byteLength === 1) return 'activity-view/head';
  if (tag === 0x01 && height !== null && bytes.byteLength === 9) return `activity-view/frame-marker/${height}`;
  if (tag === 0x02 && height !== null && bytes.byteLength === 13) {
    return `activity-view/frame-event/${height}#${readU32(bytes, 9) ?? '?'}`;
  }
  if (tag === 0x20 && bytes.byteLength === 1) return 'head';
  if (tag === 0x10 && height !== null && bytes.byteLength === 9) return `frame/${height}`;
  if (tag === 0x11 && bytes.byteLength > 7) {
    const ownerLen = readU16(bytes, 1);
    if (ownerLen !== null && ownerLen >= 1 && bytes.byteLength === 3 + ownerLen + 4) {
      const ownerBytes = bytes.subarray(3, 3 + ownerLen);
      const owner = decodeStorageKeyLabel(ownerBytes);
      const chunkIndex = readU32(bytes, 3 + ownerLen);
      return `bounded-chunk/${owner ?? hexOf(ownerBytes, 16)}#${chunkIndex ?? '?'}`;
    }
  }
  if (tag === 0x12 && height !== null && bytes.byteLength === 9) return `snapshot/manifest/${height}`;
  if (tag === 0x13 && height !== null && bytes.byteLength === 9) return `runtime-output-index/${height}`;
  if (tag === 0x14 && height !== null) {
    const replica = readTextAt(bytes, 9);
    if (!replica) return `entity-context/${height}`;
    if (bytes.byteLength === replica.nextOffset + 5) {
      const kindTag = bytes[replica.nextOffset] ?? -1;
      const kindName = ENTITY_CONTEXT_KIND_NAMES.get(kindTag) ?? `kind-${kindTag}`;
      const index = readU32(bytes, replica.nextOffset + 1) ?? '?';
      return `entity-context/${height}/${replica.value}/${kindName}#${index}`;
    }
    return `entity-context/${height}/${replica.value}`;
  }
  if (tag === 0x1a && height !== null && bytes.byteLength === 13) {
    return `runtime-output-body/${height}#${readU32(bytes, 9) ?? '?'}`;
  }
  const treeLabel = decodeTreeTagLabel(bytes, tag);
  if (treeLabel) return treeLabel;
  if (tag === 0x21 && bytes.byteLength === 33) return `live/entity/${readEntityId(bytes, 1) ?? '?'}`;
  if (tag === 0x22 && bytes.byteLength === 65) {
    return `live/account/${readEntityId(bytes, 1) ?? '?'}/${readEntityId(bytes, 33) ?? '?'}`;
  }
  if (tag === 0x23) {
    const owner = readEntityId(bytes, 1);
    const pair = readTextAt(bytes, 33);
    if (owner && pair) return `live/book/${owner}/${pair.value}`;
  }
  if (tag === 0x24 && (bytes.byteLength === 66 || bytes.byteLength === 70)) {
    const owner = readEntityId(bytes, 1);
    const peer = readEntityId(bytes, 33);
    const field = STORAGE_ACCOUNT_FIELD_BY_TAG.get(bytes[65] ?? -1) ?? `tag-${bytes[65] ?? '?'}`;
    const chunk = bytes.byteLength === 70 ? `#${readU32(bytes, 66) ?? '?'}` : '';
    if (owner && peer) return `live/account-field/${owner}/${peer}/${field}${chunk}`;
  }
  if (tag === 0x26 && bytes.byteLength === 65) {
    return `live/replica-meta/${readEntityId(bytes, 1) ?? '?'}/0x${hexOf(bytes.subarray(45, 65))}`;
  }
  if (tag === 0x2a && (bytes.byteLength === 66 || bytes.byteLength === 68)) {
    const owner = readEntityId(bytes, 1) ?? '?';
    const nodeKind = bytes[33] === 0 ? 'branch' : bytes[33] === 1 ? 'leaf' : 'unknown';
    return `certified-board/${owner}/${nodeKind}/${hexOf(bytes.subarray(34), 16)}`;
  }
  if (tag === 0x31 && height !== null && bytes.byteLength === 41) {
    return `snapshot/entity/${height}/${readEntityId(bytes, 9) ?? '?'}`;
  }
  if (tag === 0x32 && height !== null && bytes.byteLength === 73) {
    return `snapshot/account/${height}/${readEntityId(bytes, 9) ?? '?'}/${readEntityId(bytes, 41) ?? '?'}`;
  }
  if (tag === 0x33 && height !== null) {
    const owner = readEntityId(bytes, 9);
    const pair = readTextAt(bytes, 41);
    if (owner && pair) return `snapshot/book/${height}/${owner}/${pair.value}`;
  }
  if (tag === 0x34 && height !== null && bytes.byteLength === 73) {
    return `snapshot/replica-meta/${height}/${readEntityId(bytes, 9) ?? '?'}/0x${hexOf(bytes.subarray(53, 73))}`;
  }
  if (tag === 0x35 && height !== null && bytes.byteLength > 10) {
    const inner = decodeStorageKeyLabel(bytes.subarray(9));
    return `snapshot/graph/${height}/${inner ?? hexOf(bytes.subarray(9), 16)}`;
  }
  if (tag === 0x36 && (bytes.byteLength === 34 || bytes.byteLength === 38)) {
    const owner = readEntityId(bytes, 1);
    const field = STORAGE_ENTITY_FIELD_BY_TAG.get(bytes[33] ?? -1) ?? `tag-${bytes[33] ?? '?'}`;
    const chunk = bytes.byteLength === 38 ? `#${readU32(bytes, 34) ?? '?'}` : '';
    if (owner) return `live/entity-field/${owner}/${field}${chunk}`;
  }
  return null;
};

export const decodeBlob = (raw: unknown, isKey: boolean, _keyLabel?: string): DecodedBlob => {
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
