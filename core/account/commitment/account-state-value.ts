/**
 * Canonical RLP encoding of Account collection values.
 * Isolated from state-root so Patricia maps can hash leaves without an import cycle.
 */
import { utf8Bytes } from '../../protocol/crypto/keccak-text';
import { compareStableText } from '../../protocol/serialization';
import { countOp, OP_COUNTERS_ENABLED } from '../../support/performance/op-counters';
import { getPerfMs } from '../../support/time';
import { compareBytes, hexToBytes } from '../../support/bytes/hex-bytes';

const magnitudeBytes = (magnitude: bigint): Uint8Array => {
  const hex = magnitude.toString(16);
  return hexToBytes(`0x${hex.length % 2 === 0 ? '' : '0'}${hex}`);
};

/** Distinct entries of a Map or Set must stay distinct once encoded; `sorted` is in byte order. */
const assertDistinct = (sorted: readonly Uint8Array[], code: string): void => {
  sorted.forEach((current, index) => {
    const previous = sorted[index - 1];
    if (previous !== undefined && compareBytes(previous, current) === 0) throw new Error(code);
  });
};

const MAX_RLP_DEPTH = 128;

const assertPlainObject = (value: object): void => {
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    throw new Error(`ACCOUNT_STATE_RLP_UNSUPPORTED_OBJECT:${Object.prototype.toString.call(value)}`);
  }
};

/**
 * Single-pass writer: children are appended first, then the list header is
 * inserted with one copyWithin, without an allocation per scalar, per list and
 * per concatenation. The test oracle builds the same bytes as a node tree.
 */
class RlpWriter {
  buf = new Uint8Array(4_096);
  len = 0;

  ensure(extra: number): void {
    const needed = this.len + extra;
    if (needed <= this.buf.byteLength) return;
    let size = this.buf.byteLength * 2;
    while (size < needed) size *= 2;
    const next = new Uint8Array(size);
    next.set(this.buf.subarray(0, this.len));
    this.buf = next;
  }

  byte(value: number): void {
    this.ensure(1);
    this.buf[this.len] = value;
    this.len += 1;
  }

  bytes(value: Uint8Array): void {
    const length = value.byteLength;
    this.ensure(length);
    const buf = this.buf;
    let offset = this.len;
    // TypedArray.set has a fixed call cost that dominates for the short
    // tags, keys and scalars that make up almost every item.
    if (length <= 64) {
      for (let index = 0; index < length; index += 1) buf[offset++] = value[index] ?? 0;
    } else {
      buf.set(value, offset);
      offset += length;
    }
    this.len = offset;
  }

  /** RLP string item. */
  payload(value: Uint8Array): void {
    const single = value.byteLength === 1 ? value[0] : undefined;
    if (single !== undefined && single < 0x80) { this.byte(single); return; }
    const length = value.byteLength;
    if (length <= 55) {
      this.byte(0x80 + length);
    } else {
      const lengthBytes = magnitudeBytes(BigInt(length));
      this.byte(0xb7 + lengthBytes.byteLength);
      this.bytes(lengthBytes);
    }
    this.bytes(value);
  }

  /**
   * RLP list item: one header byte is reserved before the body; only a body
   * longer than 55 bytes (rare: whole maps) shifts to make room for a length.
   */
  list(body: () => void): void {
    this.ensure(1);
    const start = this.len;
    this.len += 1;
    body();
    const payloadLength = this.len - start - 1;
    if (payloadLength <= 55) {
      this.buf[start] = 0xc0 + payloadLength;
      return;
    }
    const lengthBytes = magnitudeBytes(BigInt(payloadLength));
    const extra = lengthBytes.byteLength;
    this.ensure(extra);
    this.buf.copyWithin(start + 1 + extra, start + 1, this.len);
    this.buf[start] = 0xf7 + extra;
    this.buf.set(lengthBytes, start + 1);
    this.len += extra;
  }

  take(): Uint8Array {
    return this.buf.slice(0, this.len);
  }
}

// Writers are reused: Map keys and Set members encode on a nested writer.
const writerPool: RlpWriter[] = [];
const encodeWith = (write: (writer: RlpWriter) => void): Uint8Array => {
  const writer = writerPool.pop() ?? new RlpWriter();
  writer.len = 0;
  try {
    write(writer);
    return writer.take();
  } finally {
    writerPool.push(writer);
  }
};

// Include 0x-prefixed 32-byte identifiers shared by many leaves.
const TEXT_MEMO_MAX_LENGTH = 66;
const TEXT_MEMO_MAX = 8192;
const textMemo = new Map<string, Uint8Array>();
const encodeText = (value: string): Uint8Array => {
  const cached = textMemo.get(value);
  if (cached) return cached;
  const encoded = encodeWith(w => w.payload(utf8Bytes(value)));
  if (value.length > TEXT_MEMO_MAX_LENGTH) return encoded;
  if (textMemo.size >= TEXT_MEMO_MAX) textMemo.clear();
  textMemo.set(value, encoded);
  return encoded;
};

const TYPE_TAGS = {
  null: encodeText('null'), bool: encodeText('bool'), number: encodeText('number'),
  bigint: encodeText('bigint'), string: encodeText('string'), array: encodeText('array'),
  map: encodeText('map'), set: encodeText('set'), object: encodeText('object'),
} as const;
const RLP_BYTE_0 = Uint8Array.of(0);
const RLP_BYTE_1 = Uint8Array.of(1);

const writeAccountStateValue = (w: RlpWriter, value: unknown, seen: Set<object>, depth: number): void => {
  if (depth > MAX_RLP_DEPTH) throw new Error(`ACCOUNT_STATE_RLP_DEPTH_EXCEEDED:${depth}`);
  if (value === null) { w.list(() => w.bytes(TYPE_TAGS.null)); return; }
  switch (typeof value) {
    case 'boolean':
      w.list(() => { w.bytes(TYPE_TAGS.bool); w.payload(value ? RLP_BYTE_1 : RLP_BYTE_0); });
      return;
    case 'number': {
      if (!Number.isSafeInteger(value)) {
        throw new Error(`ACCOUNT_STATE_RLP_NON_SAFE_INTEGER:${String(value)}`);
      }
      w.list(() => { w.bytes(TYPE_TAGS.number); w.bytes(encodeText(String(value))); });
      return;
    }
    case 'bigint':
      w.list(() => {
        w.bytes(TYPE_TAGS.bigint);
        w.payload(value < 0n ? RLP_BYTE_1 : RLP_BYTE_0);
        w.payload(magnitudeBytes(value < 0n ? -value : value));
      });
      return;
    case 'string':
      w.list(() => {
        w.bytes(TYPE_TAGS.string);
        if (value.length > TEXT_MEMO_MAX_LENGTH) w.payload(utf8Bytes(value));
        else w.bytes(encodeText(value));
      });
      return;
    case 'object':
      break;
    default:
      throw new Error(`ACCOUNT_STATE_RLP_UNSUPPORTED:${typeof value}`);
  }
  if (seen.has(value)) throw new Error('ACCOUNT_STATE_RLP_CYCLE');
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      w.list(() => {
        w.bytes(TYPE_TAGS.array);
        for (const entry of value) writeAccountStateValue(w, entry, seen, depth + 1);
      });
      return;
    }
    if (value instanceof Map) {
      const entries = Array.from(value.entries(), ([key, entry]) => ({
        encodedKey: encodeWith(keyWriter => writeAccountStateValue(keyWriter, key, seen, depth + 1)),
        entry,
      }))
        .sort((left, right) => compareBytes(left.encodedKey, right.encodedKey));
      assertDistinct(entries.map(entry => entry.encodedKey), 'ACCOUNT_STATE_RLP_DUPLICATE_MAP_KEY');
      w.list(() => {
        w.bytes(TYPE_TAGS.map);
        for (const { encodedKey, entry } of entries) {
          w.list(() => { w.bytes(encodedKey); writeAccountStateValue(w, entry, seen, depth + 1); });
        }
      });
      return;
    }
    if (value instanceof Set) {
      const entries = Array.from(value.values(), entry =>
        encodeWith(entryWriter => writeAccountStateValue(entryWriter, entry, seen, depth + 1))).sort(compareBytes);
      assertDistinct(entries, 'ACCOUNT_STATE_RLP_DUPLICATE_SET_ENTRY');
      w.list(() => {
        w.bytes(TYPE_TAGS.set);
        for (const entry of entries) w.bytes(entry);
      });
      return;
    }
    assertPlainObject(value);
    const keys = Object.keys(value as Record<string, unknown>).sort(compareStableText);
    w.list(() => {
      w.bytes(TYPE_TAGS.object);
      for (const key of keys) {
        const entry = (value as Record<string, unknown>)[key];
        if (entry === undefined) continue;
        w.list(() => { w.bytes(encodeText(key)); writeAccountStateValue(w, entry, seen, depth + 1); });
      }
    });
  } finally {
    seen.delete(value);
  }
};

export const encodeAccountStateValue = (value: unknown): Uint8Array => {
  const startedAt = OP_COUNTERS_ENABLED ? getPerfMs() : 0;
  const bytes = encodeWith(w => writeAccountStateValue(w, value, new Set(), 0));
  countOp(
    'account.canonical.encode',
    bytes.byteLength,
    OP_COUNTERS_ENABLED ? Math.round((getPerfMs() - startedAt) * 1_000) : 0,
  );
  return bytes;
};
