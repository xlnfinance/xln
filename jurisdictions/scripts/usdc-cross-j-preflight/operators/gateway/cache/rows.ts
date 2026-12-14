import { createHash } from 'node:crypto';
import { constants, zstdCompressSync, zstdDecompressSync } from 'node:zlib';
import { normalizeReceiptHash, parseReceiptQuantity } from '../../../../../../core/jurisdiction/machine/receipt-codec';
import { requireBoundaryRecord } from '../../../../../../core/protocol/boundary-validation';
import { buffersEqual } from '../../../../../../core/protocol/serialization';
import { decodeBuffer, encodeBuffer } from '../../../../../../core/storage/codec/codec';

export type Network = 11155111 | 421614;
export type Block = Readonly<{ height: number; blockHash: string }>;
export class CacheIntegrityError extends Error {}

const KIND_RECEIPTS = 1;
const ROW_BYTES = 9_000;
const HEADER = 72; // block hash, compressed length, decoded length, SHA-256
const MAX_BYTES = 16 * 1024 * 1024;

export const rowKey = (network: Network, height: number, part: number): Buffer => {
  const key = Buffer.alloc(15);
  key.writeUInt32BE(network);
  key.writeUInt8(KIND_RECEIPTS, 4);
  key.writeBigUInt64BE(BigInt(height), 5);
  key.writeUInt16BE(part, 13);
  return key;
};

const parseKey = (key: Buffer) => {
  if (key.length !== 15 || key[4] !== KIND_RECEIPTS) throw new CacheIntegrityError('CACHE_KEY_INVALID');
  const network = key.readUInt32BE();
  const height = Number(key.readBigUInt64BE(5));
  if ((network !== 11155111 && network !== 421614) || !Number.isSafeInteger(height) || height < 1)
    throw new CacheIntegrityError('CACHE_HEIGHT_OR_NETWORK_INVALID');
  return { network, height, part: key.readUInt16BE(13) } as const;
};

const digest = (key: Buffer, header: Buffer, payload: Buffer) =>
  createHash('sha256').update(key).update(header.subarray(0, 40)).update(payload).digest();

export const encodeRows = (network: Network, block: Block, receipts: unknown[]) => {
  const raw = encodeBuffer(receipts);
  if (raw.length > MAX_BYTES) return null;
  const payload = zstdCompressSync(raw, { params: { [constants.ZSTD_c_compressionLevel]: 3 } });
  if (payload.length > MAX_BYTES) return null;
  const header = Buffer.alloc(HEADER);
  header.write(block.blockHash.slice(2), 'hex');
  header.writeUInt32BE(payload.length, 32);
  header.writeUInt32BE(raw.length, 36);
  digest(rowKey(network, block.height, 0), header, payload).copy(header, 40);
  const bytes = Buffer.concat([header, payload]);
  const rows = [];
  for (let offset = 0; offset < bytes.length; offset += ROW_BYTES) {
    const key = rowKey(network, block.height, rows.length);
    rows.push({ key, value: bytes.subarray(offset, offset + ROW_BYTES) });
  }
  return { rows, size: payload.length };
};

const startSet = (key: Buffer, row: Buffer) => {
  if (row.length <= HEADER) throw new CacheIntegrityError('CACHE_HEADER_TRUNCATED');
  const size = row.readUInt32BE(32);
  const rawSize = row.readUInt32BE(36);
  if (!size || size > MAX_BYTES || !rawSize || rawSize > MAX_BYTES)
    throw new CacheIntegrityError('CACHE_LENGTH_INVALID');
  const { network, height } = parseKey(key);
  return { network, height, key, size, rawSize, parts: Array<Buffer>(), header: row.subarray(0, HEADER) };
};

const finishSet = (set: ReturnType<typeof startSet>) => {
  const { key, header, size, parts, network, height, rawSize } = set;
  const payload = Buffer.concat(parts, size);
  if (!buffersEqual(digest(key, header, payload), header.subarray(40)))
    throw new CacheIntegrityError(`CACHE_DIGEST_MISMATCH:${network}:${height}`);
  const blockHash = '0x' + header.subarray(0, 32).toString('hex');
  return { network, height, blockHash, size, rawSize, payload, rows: parts.length };
};

// Read a single contiguous group at a time. Neither a forged length nor a
// missing owner row may turn a partial set into a successful read or a miss.
export async function* readSets(rows: AsyncIterable<[Buffer, Buffer]>) {
  let set: ReturnType<typeof startSet> | undefined;
  for await (const [key, row] of rows) {
    const { network, height, part } = parseKey(key);
    if (!set) set = startSet(key, row);
    if (network !== set.network || height !== set.height || part !== set.parts.length)
      throw new CacheIntegrityError(`CACHE_PART_MISSING:${network}:${height}:${part}`);
    const remaining = HEADER + set.size - part * ROW_BYTES;
    if (row.length !== Math.min(remaining, ROW_BYTES)) throw new CacheIntegrityError('CACHE_PART_LENGTH_INVALID');
    set.parts.push(part ? row : row.subarray(HEADER));
    if (remaining <= ROW_BYTES) {
      yield finishSet(set);
      set = undefined;
    }
  }
  if (set) throw new CacheIntegrityError(`CACHE_PART_MISSING:${set.network}:${set.height}`);
}

// Accept only our dictionary-free, known-size Zstd profile. Check the
// frame's own length and window before initializing the decoder.
const checkFrame = (payload: Buffer, rawSize: number) => {
  if (payload.length < 6 || payload.readUInt32LE() !== 0xfd2fb528) throw new CacheIntegrityError('CACHE_ZSTD_MAGIC');
  const flags = payload[4]!;
  const singleSegment = (flags & 32) !== 0;
  const fieldSize = 1 << (flags >>> 6);
  const offset = singleSegment ? 5 : 6;
  if (flags & 31 || fieldSize === 8 || (!singleSegment && (fieldSize === 1 || payload[5]! > 112)))
    throw new CacheIntegrityError('CACHE_ZSTD_FRAME_INVALID');
  const size = payload.readUIntLE(offset, fieldSize) + (fieldSize === 2 ? 256 : 0);
  if (size !== rawSize) throw new CacheIntegrityError('CACHE_ZSTD_SIZE_INVALID');
};

export const decodeSet = (set: ReturnType<typeof finishSet>): unknown[] => {
  try {
    checkFrame(set.payload, set.rawSize);
    const raw = zstdDecompressSync(set.payload, {
      maxOutputLength: set.rawSize,
      params: { [constants.ZSTD_d_windowLogMax]: 24 },
    });
    if (raw.length !== set.rawSize) throw new CacheIntegrityError('CACHE_DECODED_LENGTH_INVALID');
    const data = decodeBuffer(raw);
    if (!Array.isArray(data)) throw new CacheIntegrityError('CACHE_RECEIPTS_INVALID');
    const indices = new Set<bigint>();
    for (const item of data) {
      const row = requireBoundaryRecord(item, 'CACHE_RECEIPT_INVALID');
      const index = parseReceiptQuantity(row['transactionIndex'], 'INDEX');
      if (
        indices.has(index) ||
        index >= BigInt(data.length) ||
        !Array.isArray(row['logs']) ||
        normalizeReceiptHash(row['blockHash'], 'BLOCK_HASH') !== set.blockHash ||
        parseReceiptQuantity(row['blockNumber'], 'HEIGHT') !== BigInt(set.height)
      )
        throw new CacheIntegrityError('CACHE_RECEIPT_BINDING_INVALID');
      indices.add(index);
    }
    return data;
  } catch (cause) {
    throw new CacheIntegrityError(`CACHE_DECODE_FAILED:${set.network}:${set.height}`, { cause });
  }
};
