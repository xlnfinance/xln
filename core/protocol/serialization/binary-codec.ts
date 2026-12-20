// Pure-JS entry: the bare Bun/Node entry loads msgpackr-extract, whose
// per-isolate NAPI init clears a process-global token table that a racing
// main-thread decode reads (binary-codec-native-extractor.test.ts).
import { Packr, addExtension } from 'msgpackr/pack';
import { countOp, OP_COUNTERS_ENABLED } from '../../support/performance/op-counters';
import { getPerfMs } from '../../support/time';
import { transportEncodedUnits } from './transport-units';

/** The only durable/wire payload format: canonical value-only MessagePack. */
export const XLN_BINARY_MSGPACK_MAGIC = 0x03;
const ALREADY_CANONICAL = Symbol.for('xln.binary-codec.canonical');

const isAlreadyCanonical = (value: object): boolean =>
  (value as Record<symbol, unknown>)[ALREADY_CANONICAL] === true;

// Only canonicalizeBinaryPayload returns a reusable tree. The hex-projected
// containers go straight to MessagePack and never need a preparation marker.
const finishCanonical = (value: object, projectHex: boolean): object => {
  if (projectHex) return value;
  Object.defineProperty(value, ALREADY_CANONICAL, {
    value: true,
    enumerable: false,
    configurable: true,
  });
  return value;
};
const SUPPORTED_TYPED_ARRAYS = new Set([
  'Uint8Array',
  'Int8Array',
  'Uint16Array',
  'Int16Array',
  'Uint32Array',
  'Int32Array',
  'Float32Array',
  'Float64Array',
  'BigInt64Array',
  'BigUint64Array',
]);
// moreTypes keeps Map/Set/typed arrays/undefined round-tripping exactly.
// structuredClone must be explicitly false, not merely absent: msgpackr still
// decodes its reference extensions (0x69/0x70) when the option is undefined.
// Peer bytes could then decode into a shared or cyclic graph whose re-encode
// (frame MAC preimage, canonical hash) grows 2^depth from a few hundred bytes.
const msgpackCodec = new Packr({
  mapsAsObjects: false,
  moreTypes: true,
  structuredClone: false,
});

/**
 * msgpackr encodes a plain Uint8Array as its typed-array extension under Node/Bun (where `Buffer` is
 * the native byte array) but as msgpack `bin` in browsers. Frame hashes and socket MACs are computed
 * over these bytes on both ends of a link, so the two encodings made every browser→hub direct session
 * fail its first MAC. Pin one form on every platform: the typed-array extension exactly as Node/Bun
 * already write it (`c7/c8/c9 len 0x74 0x01 bytes`), and `bin` for Buffer instances exactly as before,
 * so Bun output — and the Rust parity certified against it — is byte-identical.
 */
const TYPED_ARRAY_EXTENSION = 0x74;
const TYPED_ARRAY_CONSTRUCTORS = [Int8Array, Uint8Array, Uint8ClampedArray, Int16Array, Uint16Array, Int32Array, Uint32Array, Float32Array, Float64Array, BigInt64Array, BigUint64Array] as const;
type ExtensionWriter = (size: number) => { target: Uint8Array; targetView: DataView; position: number };
// msgpackr/pack.js supports direct writes through its allocation callback. Its
// published one-argument pack declaration omits that existing runtime overload.
declare module 'msgpackr' {
  function addExtension(extension: {
    Class: typeof Uint8Array;
    type: number;
    pack(value: Uint8Array, allocateForWrite: ExtensionWriter): void;
    unpack(data: Uint8Array): unknown;
  }): void;
}
const writeByteLengthPrefixed = (
  allocateForWrite: ExtensionWriter,
  bytes: Uint8Array,
  markers: readonly [number, number, number],
  extra: number,
  tail: readonly number[],
): void => {
  const length = bytes.byteLength + extra;
  const headerBytes = length < 0x100 ? 2 : length < 0x10000 ? 3 : 5;
  const { target, targetView, position: start } = allocateForWrite(headerBytes + tail.length + bytes.byteLength);
  let position = start;
  if (length < 0x100) {
    target[position++] = markers[0];
    target[position++] = length;
  } else if (length < 0x10000) {
    target[position++] = markers[1];
    target[position++] = length >> 8;
    target[position++] = length & 0xff;
  } else {
    target[position++] = markers[2];
    targetView.setUint32(position, length);
    position += 4;
  }
  for (const byte of tail) target[position++] = byte;
  target.set(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength), position);
};
addExtension({
  Class: Uint8Array,
  type: TYPED_ARRAY_EXTENSION,
  pack(value: Uint8Array, allocateForWrite: ExtensionWriter): void {
    if (typeof Buffer !== 'undefined' && Buffer.isBuffer(value)) {
      // msgpack bin, as msgpackr writes a Buffer.
      writeByteLengthPrefixed(allocateForWrite, value, [0xc4, 0xc5, 0xc6], 0, []);
      return;
    }
    // typed-array extension: length counts the type byte; 0x74 't', then the Uint8Array index.
    writeByteLengthPrefixed(allocateForWrite, value, [0xc7, 0xc8, 0xc9], 1, [TYPED_ARRAY_EXTENSION, 1]);
  },
  unpack(data: Uint8Array): unknown {
    // Same decoder msgpackr ships for 0x74: the first byte names the typed array (16 = ArrayBuffer, 17 = DataView).
    const typeCode = data[0];
    const buffer = new Uint8Array(data.subarray(1)).buffer;
    const TypedArray = TYPED_ARRAY_CONSTRUCTORS[typeCode ?? -1];
    if (!TypedArray) {
      if (typeCode === 16) return buffer;
      if (typeCode === 17) return new DataView(buffer);
      throw new Error(`XLN_BINARY_CODEC_TYPED_ARRAY_UNKNOWN:${String(typeCode)}`);
    }
    return new TypedArray(buffer);
  },
});

const HEX_BYTES_EXTENSION = 0x48;
const HEX_BYTES_MIN_LENGTH = 16;
const CANONICAL_HEX_BYTES = /^0x[0-9a-f]+$/;

class CanonicalHexBytes {
  readonly bytes: Uint8Array;

  constructor(value: string) {
    // isCanonicalHexBytes has checked every digit and the even length.
    this.bytes = Buffer.from(value.slice(2), 'hex');
  }
}

const isCanonicalHexBytes = (value: string): boolean => {
  if (value.length < 2 + HEX_BYTES_MIN_LENGTH * 2 || !value.startsWith('0x') || value.length % 2 !== 0) {
    return false;
  }
  return CANONICAL_HEX_BYTES.test(value);
};

const hexText = (bytes: Uint8Array): string => {
  if (bytes.length < HEX_BYTES_MIN_LENGTH) throw new Error(`BINARY_CODEC_HEX_BYTES_TOO_SHORT:${bytes.length}`);
  return `0x${Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('hex')}`;
};

addExtension({
  Class: CanonicalHexBytes,
  type: HEX_BYTES_EXTENSION,
  pack: (value: CanonicalHexBytes): Uint8Array => value.bytes,
  unpack: (bytes: Uint8Array): string => hexText(bytes),
});

const projectBinaryScalar = (value: unknown): unknown =>
  typeof value === 'string' && isCanonicalHexBytes(value) ? new CanonicalHexBytes(value) : value;

// Set only inside withSharedBinaryProjection: a canonical subtree projected by
// one pack is reused by the next pack of the same synchronous block.
let sharedProjections: Map<object, unknown> | null = null;

const projectBinaryValue = (value: unknown): unknown => {
  const scalar = projectBinaryScalar(value);
  if (scalar !== value || value === null || typeof value !== 'object' || ArrayBuffer.isView(value)) return scalar;
  if (sharedProjections === null || !isAlreadyCanonical(value)) return projectBinaryObject(value);
  const cached = sharedProjections.get(value);
  if (cached !== undefined) return cached;
  const projected = projectBinaryObject(value);
  sharedProjections.set(value, projected);
  return projected;
};

const projectBinaryObject = (value: object): unknown => {
  if (Array.isArray(value)) return value.map(projectBinaryValue);
  if (value instanceof Map) {
    return new Map(Array.from(value, ([key, entry]) => [projectBinaryValue(key), projectBinaryValue(entry)]));
  }
  if (value instanceof Set) return new Set(Array.from(value, projectBinaryValue));
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return value;
  const projected = Object.create(prototype) as Record<string, unknown>;
  for (const key of Object.keys(value)) projected[key] = projectBinaryValue((value as Record<string, unknown>)[key]);
  return projected;
};

// Map and Set sort keys have already been projected during a direct encode.
const packBinaryValue = (value: unknown, projected = false): Uint8Array =>
  asBytes(msgpackCodec.pack(projected ? value : projectBinaryValue(value)));

type BinaryPayloadValidator<T> = (value: unknown) => T;

const asBytes = (value: Uint8Array | ArrayBuffer): Uint8Array =>
  value instanceof Uint8Array ? value : new Uint8Array(value);

const compareBytes = (left: Uint8Array, right: Uint8Array): number => {
  const limit = Math.min(left.byteLength, right.byteLength);
  for (let index = 0; index < limit; index += 1) {
    const difference = Number(left[index]) - Number(right[index]);
    if (difference !== 0) return difference;
  }
  return left.byteLength - right.byteLength;
};

const unsupported = (path: string, detail: string): never => {
  throw new Error(`XLN_BINARY_CODEC_UNSUPPORTED:path=${path}:detail=${detail}`);
};

const canonicalize = (
  value: unknown,
  path: string,
  stack: Set<object>,
  preserveUndefined: boolean,
  omitSymbolKeys: boolean,
  mode: 'pack' | 'prepare' | 'check',
): unknown => {
  const projectHex = mode === 'pack';
  if (value === null || typeof value === 'boolean' || typeof value === 'bigint') {
    return value;
  }
  if (typeof value === 'string') return projectHex ? projectBinaryScalar(value) : value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value))) {
      return unsupported(path, `number=${String(value)}`);
    }
    if (Object.is(value, -0)) return unsupported(path, 'negative-zero');
    return value;
  }
  if (value === undefined) {
    if (preserveUndefined) return undefined;
    return unsupported(path, 'type=undefined');
  }
  if (typeof value === 'function' || typeof value === 'symbol') {
    return unsupported(path, `type=${typeof value}`);
  }
  if (typeof value !== 'object') return unsupported(path, `type=${typeof value}`);
  const alreadyCanonical = isAlreadyCanonical(value);
  // Payload preparation preserves undefined and leaves hex as text. Its
  // marker certifies key order, not the stricter consensus representation:
  // skipping this walk changed hashes and admitted undefined after preparation.
  if (alreadyCanonical && preserveUndefined) {
    // Preparation marks key order only. Marked children still need hex projection.
    return projectHex ? projectBinaryValue(value) : value;
  }
  if (stack.has(value)) throw new Error(`XLN_BINARY_CODEC_CYCLE:path=${path}`);

  if (value instanceof Date) {
    if (!Number.isFinite(value.getTime())) return unsupported(path, 'invalid-date');
    return new Date(value.getTime());
  }
  // Buffer and Uint8Array are the same bytes; one msgpack form for both.
  if (typeof Buffer !== 'undefined' && Buffer.isBuffer(value)) return new Uint8Array(value);
  if (value instanceof ArrayBuffer) return unsupported(path, 'array-buffer-use-uint8array');
  if (ArrayBuffer.isView(value)) {
    if (value instanceof DataView) return unsupported(path, 'data-view');
    if (!SUPPORTED_TYPED_ARRAYS.has(value.constructor.name)) {
      return unsupported(path, `typed-array=${value.constructor.name}`);
    }
    const bytes = Uint8Array.from(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
    const TypedArray = value.constructor as new (buffer: ArrayBuffer) => ArrayBufferView;
    return new TypedArray(bytes.buffer as ArrayBuffer);
  }

  stack.add(value);
  try {
    if (Array.isArray(value)) {
      if (!omitSymbolKeys && Object.getOwnPropertySymbols(value)
        .some(symbol => !alreadyCanonical || symbol !== ALREADY_CANONICAL)) {
        return unsupported(path, 'symbol-key');
      }
      const output = mode === 'check' ? undefined : new Array<unknown>(value.length);
      for (let index = 0; index < value.length; index += 1) {
        const key = String(index);
        if (!Object.prototype.hasOwnProperty.call(value, key)) {
          return unsupported(`${path}[${index}]`, 'sparse-array');
        }
        const descriptor = Object.getOwnPropertyDescriptor(value, key);
        if (!descriptor?.enumerable || !('value' in descriptor)) {
          return unsupported(`${path}[${index}]`, 'non-data-property');
        }
        const item = canonicalize(descriptor.value, `${path}[${index}]`, stack, preserveUndefined, omitSymbolKeys, mode);
        if (output) output[index] = item;
      }
      const names = Object.getOwnPropertyNames(value);
      if (names.length !== value.length + 1) return unsupported(path, 'array-extra-property');
      return output && finishCanonical(output, projectHex);
    }
    // Even a check must encode Map and Set sort keys and report the same errors.
    const sortMode = projectHex ? 'pack' : 'prepare';
    if (value instanceof Map) {
      const entries = Array.from(value.entries()).map(([key, entryValue], index) => {
        const canonicalKey = canonicalize(key, `${path}.key[${index}]`, stack, preserveUndefined, omitSymbolKeys, sortMode);
        const canonicalValue = canonicalize(entryValue, `${path}.value[${index}]`, stack, preserveUndefined, omitSymbolKeys, sortMode);
        return {
          key: canonicalKey,
          value: canonicalValue,
          keyBytes: packBinaryValue(canonicalKey, projectHex),
          valueBytes: undefined as Uint8Array | undefined,
        };
      });
      entries.sort((left, right) => {
        const byKey = compareBytes(left.keyBytes, right.keyBytes);
        if (byKey !== 0) return byKey;
        // A Map normally has unique canonical scalar keys. Only pay to encode
        // entire values when two distinct host keys collapse to identical
        // canonical bytes and a deterministic tie-break is actually needed.
        left.valueBytes ??= packBinaryValue(left.value, projectHex);
        right.valueBytes ??= packBinaryValue(right.value, projectHex);
        return compareBytes(left.valueBytes, right.valueBytes);
      });
      return finishCanonical(new Map(entries.map(entry => [entry.key, entry.value])), projectHex);
    }
    if (value instanceof Set) {
      const entries = Array.from(value.values()).map((entry, index) => {
        const canonical = canonicalize(entry, `${path}[${index}]`, stack, preserveUndefined, omitSymbolKeys, sortMode);
        return { value: canonical, bytes: packBinaryValue(canonical, projectHex) };
      });
      entries.sort((left, right) => compareBytes(left.bytes, right.bytes));
      return finishCanonical(new Set(entries.map(entry => entry.value)), projectHex);
    }

    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      return unsupported(path, `prototype=${value.constructor?.name ?? 'unknown'}`);
    }
    if (!omitSymbolKeys && Object.getOwnPropertySymbols(value)
      .some(symbol => !alreadyCanonical || symbol !== ALREADY_CANONICAL)) {
      return unsupported(path, 'symbol-key');
    }
    // Null prototype prevents an own `__proto__` data key from invoking the
    // host setter and disappearing from the signed bytes.
    const output = mode === 'check' ? undefined : Object.create(null) as Record<string, unknown>;
    for (const key of Object.getOwnPropertyNames(value).sort()) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor?.enumerable || !('value' in descriptor)) {
        return unsupported(`${path}.${key}`, 'non-data-property');
      }
      const item = canonicalize(descriptor.value, `${path}.${key}`, stack, preserveUndefined, omitSymbolKeys, mode);
      if (output) output[key] = item;
    }
    return output && finishCanonical(output, projectHex);
  } finally {
    stack.delete(value);
  }
};

const frameBinaryBody = (body: Uint8Array): Uint8Array => {
  const encoded = new Uint8Array(1 + body.byteLength);
  encoded[0] = XLN_BINARY_MSGPACK_MAGIC;
  encoded.set(body, 1);
  return encoded;
};

/**
 * Transport values are never hashed, so they skip the canonical key-order
 * walk and go straight through the structured-clone MessagePack codec
 * (exact bigint / Uint8Array / undefined round trip). Decoders still run the
 * boundary validators on the unpacked value.
 */
export const packTransportValue = (value: unknown): Uint8Array => packBinaryValue(value);

/**
 * Payload-framed (magic-prefixed) pack WITHOUT the canonical walk. Only for
 * values the caller has already put in canonical shape (sorted plain keys,
 * scalars and bytes): the bytes then equal encodeBinaryPayload's.
 */
export const packPreorderedBinaryPayload = (value: unknown): Uint8Array => frameBinaryBody(packBinaryValue(value));
/** A value that a peer or client sent. */
export const unpackTransportValue = (bytes: Uint8Array): unknown => {
  transportEncodedUnits(bytes);
  return msgpackCodec.unpack(bytes);
};

/**
 * One ordered, process-local transport stream. Record structures are learned
 * once per long-lived sender/receiver pair; these bytes are never durable,
 * hashed, replayed, or accepted by a different protocol boundary.
 */
export const createSequentialTransportValueCodec = (): Readonly<{
  pack(value: unknown): Uint8Array;
  unpack(bytes: Uint8Array): unknown;
}> => {
  const codec = new Packr({
    mapsAsObjects: false,
    moreTypes: true,
    sequential: true,
    structuredClone: false,
  });
  return {
    // Private IPC transfers the buffer by ownership. Keep hex strings in place
    // instead of cloning the entire graph for the wire/storage compression pass.
    pack: value => asBytes(codec.pack(value)),
    unpack: bytes => codec.unpack(bytes),
  };
};

/**
 * Runs synchronous encodes that share canonical subtrees (a frame hash and its
 * stored row) so each shared subtree is hex-projected and cloned once. Every
 * byte equals a separate encode; a canonical subtree must not change in `run`.
 */
export const withSharedBinaryProjection = <T>(run: () => T): T => {
  const previous = sharedProjections;
  sharedProjections = previous ?? new Map();
  try {
    return run();
  } finally {
    sharedProjections = previous;
  }
};

/** Canonical (sorted, marked) copy of a value; later encodes of it skip the walk. */
export const canonicalizeBinaryPayload = <T>(value: T, options: { omitSymbolKeys?: boolean } = {}): T =>
  canonicalize(value, '$', new Set(), true, options.omitSymbolKeys === true, 'prepare') as T;

/** Check the same descriptors and values without retaining an unused canonical record tree. */
export const assertBinaryPayload = (value: unknown, options: { omitSymbolKeys?: boolean } = {}): void => {
  canonicalize(value, '$', new Set(), true, options.omitSymbolKeys === true, 'check');
};

/**
 * Strict canonical msgpack bytes for consensus hashing: `undefined` is
 * rejected rather than preserved, so a hash never silently covers a missing
 * field. No framing magic: the bytes are an input to keccak, not a payload.
 */
export const encodeCanonicalConsensusBytes = (value: unknown): Uint8Array => {
  // Canonicalization already walks every node. Project hex scalars during
  // that same walk, then pack directly; the old path walked and cloned the
  // complete canonical tree a second time in `projectBinaryValue`.
  const startedAt = OP_COUNTERS_ENABLED ? getPerfMs() : 0;
  const bytes = asBytes(msgpackCodec.pack(canonicalize(value, '$', new Set(), false, false, 'pack')));
  countOp(
    'canonical.encode',
    bytes.byteLength,
    OP_COUNTERS_ENABLED ? Math.round((getPerfMs() - startedAt) * 1_000) : 0,
  );
  return bytes;
};

export const compareCanonicalConsensusValues = (left: unknown, right: unknown): number =>
  compareBytes(encodeCanonicalConsensusBytes(left), encodeCanonicalConsensusBytes(right));

export const canonicalConsensusValuesEqual = (left: unknown, right: unknown): boolean =>
  compareCanonicalConsensusValues(left, right) === 0;

export const encodeBinaryPayload = (
  value: unknown,
  options: { omitSymbolKeys?: boolean } = {},
): Uint8Array => {
  // Project new values during validation, preserving the framed payload's
  // undefined policy. Avoid a second full-tree clone before packing.
  const prepared = canonicalize(value, '$', new Set(), true, options.omitSymbolKeys === true, 'pack');
  return frameBinaryBody(asBytes(msgpackCodec.pack(prepared)));
};

export const decodeBinaryPayload = (
  bytes: Uint8Array,
): unknown => {
  const magic = bytes[0];
  if (magic !== XLN_BINARY_MSGPACK_MAGIC) {
    throw new Error(`XLN_BINARY_CODEC_MAGIC_MISSING: firstByte=${magic ?? 'none'}`);
  }
  const body = bytes.subarray(1);
  return msgpackCodec.unpack(body) as unknown;
};

export const decodeValidatedBinaryPayload = <T>(
  bytes: Uint8Array,
  validator: BinaryPayloadValidator<T>,
): T => validator(decodeBinaryPayload(bytes));

/** A magic-framed value that a peer or client sent. */
export const decodeValidatedTransportPayload = <T>(
  bytes: Uint8Array,
  validator: BinaryPayloadValidator<T>,
): T => {
  transportEncodedUnits(bytes.subarray(1));
  return validator(decodeBinaryPayload(bytes));
};
import { Buffer } from '../../support/platform-crypto';
