/**
 * Deterministic, BigInt-safe serialization utilities.
 * One canonical codec is used for logs, network payloads, and persisted snapshots.
 */

import { FailureDispositionError, haltRuntimeFailure, rejectFailure } from '../errors/failure-taxonomy';
import { isRecord } from '../../support/boundary-guards';
import { decodeBase64Bytes, encodeBase64Bytes } from './base64';

const ALWAYS_EXCLUDED_KEYS = new Set(['provider', 'ethersProvider']);

type JsonPrimitive = string | number | boolean | null;

type TaggedBigInt = { __xlnType: 'BigInt'; value: string };
type TaggedMap = { __xlnType: 'Map'; value: Array<[TaggedJsonValue, TaggedJsonValue]> };
type TaggedSet = { __xlnType: 'Set'; value: TaggedJsonValue[] };
type TaggedBuffer = { __xlnType: 'Buffer'; value: number[] };
type TaggedDate = { __xlnType: 'Date'; value: string };
type TaggedTypedArray = { __xlnType: 'TypedArray'; kind: TypedArrayKind; value: string };

type TaggedJsonRecord = { [key: string]: TaggedJsonValue };

type TaggedJsonValue =
  | JsonPrimitive
  | TaggedBigInt
  | TaggedMap
  | TaggedSet
  | TaggedTypedArray
  | TaggedBuffer
  | TaggedDate
  | TaggedJsonValue[]
  | TaggedJsonRecord;

type SerializeOptions = {
  excludeKeys?: ReadonlySet<string>;
  space?: number;
};

type TypedArrayCtor =
  | typeof Uint8Array
  | typeof Int8Array
  | typeof Uint16Array
  | typeof Int16Array
  | typeof Uint32Array
  | typeof Int32Array
  | typeof Float32Array
  | typeof Float64Array
  | typeof BigInt64Array
  | typeof BigUint64Array;

type TypedArrayKind =
  | 'Uint8Array'
  | 'Int8Array'
  | 'Uint16Array'
  | 'Int16Array'
  | 'Uint32Array'
  | 'Int32Array'
  | 'Float32Array'
  | 'Float64Array'
  | 'BigInt64Array'
  | 'BigUint64Array';

const TYPED_ARRAY_CTORS: Record<TypedArrayKind, TypedArrayCtor> = {
  Uint8Array,
  Int8Array,
  Uint16Array,
  Int16Array,
  Uint32Array,
  Int32Array,
  Float32Array,
  Float64Array,
  BigInt64Array,
  BigUint64Array,
};

const TAGGED_ENVELOPE_KEYS_DEFAULT = ['__xlnType', 'value'] as const;
const TAGGED_ENVELOPE_KEYS_TYPED_ARRAY = ['__xlnType', 'kind', 'value'] as const;
/** Two engines hash the same amount, so it has one text: no sign for zero, no leading zero, no hex. */
export const CANONICAL_DECIMAL = /^(?:0|-?[1-9][0-9]*)$/;
const CANONICAL_ISO_DATE = /^(?:\d{4}|[+-]\d{6})-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

const hasExactKeys = (record: Record<string, unknown>, allowed: readonly string[]): boolean => {
  const keys = Object.keys(record);
  return keys.length === allowed.length && allowed.every(key => Object.hasOwn(record, key));
};

const taggedJsonError = (detail: string): FailureDispositionError =>
  rejectFailure('SERIALIZATION_TAGGED_JSON_INVALID', `SERIALIZATION_TAGGED_JSON_INVALID:${detail}`);

const isBufferValue = (value: unknown): value is Buffer =>
  typeof Buffer !== 'undefined' && Buffer.isBuffer(value);

const isTypedArrayView = (value: unknown): value is Exclude<ArrayBufferView, DataView> =>
  ArrayBuffer.isView(value) && !(value instanceof DataView);

const toUint8Bytes = (view: ArrayBufferView): Uint8Array =>
  new Uint8Array(view.buffer, view.byteOffset, view.byteLength);

const cloneArrayBuffer = (bytes: Uint8Array): ArrayBuffer => {
  const copy = new Uint8Array(bytes.length);
  copy.set(bytes);
  return copy.buffer;
};

const stableString = (value: TaggedJsonValue): string => JSON.stringify(value);

export const compareStableText = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

// Reference identity is lost in JSON. Compare the exact normalized keys the
// reader sees, including any fields omitted by the snapshot's exclusion list.
const sortUniqueTagged = <T>(
  values: readonly T[],
  kind: 'Map' | 'Set',
  keyOf: (value: T) => TaggedJsonValue,
): T[] => {
  const ordered = values.map(value => ({ value, key: stableString(keyOf(value)) }));
  ordered.sort((left, right) => compareStableText(left.key, right.key));
  return ordered.map(({ value, key }, index) => {
    if (index > 0 && ordered[index - 1]?.key === key) throw taggedJsonError(`${kind}.duplicate`);
    return value;
  });
};

const normalizeSerializableValue = (
  input: unknown,
  options: SerializeOptions,
  stack: object[],
  path = '$',
): TaggedJsonValue | undefined => {
  if (input === undefined) return undefined;
  if (input === null) return null;

  if (typeof input === 'string' || typeof input === 'number' || typeof input === 'boolean') {
    return input;
  }
  if (typeof input === 'bigint') {
    return { __xlnType: 'BigInt', value: input.toString() };
  }
  if (typeof input === 'function' || typeof input === 'symbol') {
    return undefined;
  }

  if (input instanceof Date) {
    return { __xlnType: 'Date', value: input.toISOString() };
  }
  if (isBufferValue(input)) {
    return { __xlnType: 'Buffer', value: Array.from(input.values()) };
  }
  if (isTypedArrayView(input)) {
    const kind = input.constructor.name as TypedArrayKind;
    if (Object.hasOwn(TYPED_ARRAY_CTORS, kind)) {
      return {
        __xlnType: 'TypedArray',
        kind,
        value: encodeBase64Bytes(toUint8Bytes(input)),
      };
    }
  }

  const objectRef = input as object;
  if (stack.includes(objectRef)) throw haltRuntimeFailure('SERIALIZATION_CIRCULAR_REFERENCE', `SERIALIZATION_CIRCULAR_REFERENCE:${path}`);
  stack.push(objectRef);
  try {
    if (input instanceof Map) {
      const entries: Array<[TaggedJsonValue, TaggedJsonValue]> = [];
      for (const [rawKey, rawValue] of input.entries()) {
        const key = normalizeSerializableValue(rawKey, options, stack, `${path}.<map-key>`);
        const value = normalizeSerializableValue(rawValue, options, stack, `${path}.<map-value>`);
        if (key !== undefined && value !== undefined) {
          entries.push([key, value]);
        }
      }
      return { __xlnType: 'Map', value: sortUniqueTagged(entries, 'Map', ([key]) => key) };
    }

    if (input instanceof Set) {
      const values = Array.from(input.values())
        .map((value, index) => normalizeSerializableValue(value, options, stack, `${path}.<set:${index}>`))
        .filter((value): value is TaggedJsonValue => value !== undefined);
      return { __xlnType: 'Set', value: sortUniqueTagged(values, 'Set', item => item) };
    }

    if (Array.isArray(input)) {
      return input.map((item, index) => normalizeSerializableValue(item, options, stack, `${path}[${index}]`) ?? null);
    }

    const source = input as Record<string, unknown>;
    const result: TaggedJsonRecord = {};
    const keys = Object.keys(source)
      .filter((key) =>
        !ALWAYS_EXCLUDED_KEYS.has(key) &&
        !options.excludeKeys?.has(key))
      .sort(compareStableText);
    for (const key of keys) {
      const value = normalizeSerializableValue(source[key], options, stack, `${path}.${key}`);
      if (value !== undefined) result[key] = value;
    }
    return result;
  } finally {
    stack.pop();
  }
};

const stringifyCanonical = (input: unknown, options: SerializeOptions = {}): string => {
  const normalized = normalizeSerializableValue(input, options, []);
  return JSON.stringify(normalized ?? null, null, options.space);
};

const decodeTaggedJson = (value: unknown): unknown => {
  if (!isRecord(value) || !Object.hasOwn(value, '__xlnType')) {
    return value;
  }

  const tag = value['__xlnType'];
  if (typeof tag !== 'string') throw taggedJsonError('tag');

  switch (tag) {
    case 'BigInt': {
      const raw = value['value'];
      if (!hasExactKeys(value, TAGGED_ENVELOPE_KEYS_DEFAULT) || typeof raw !== 'string' || !CANONICAL_DECIMAL.test(raw)) {
        throw taggedJsonError('BigInt');
      }
      return BigInt(raw);
    }
    case 'Map': {
      const raw = value['value'];
      if (!hasExactKeys(value, TAGGED_ENVELOPE_KEYS_DEFAULT) || !Array.isArray(raw)) {
        throw taggedJsonError('Map');
      }
      const map = new Map<unknown, unknown>();
      const seenObjectKeys = new Set<string>();
      for (const entry of raw) {
        if (!Array.isArray(entry) || entry.length !== 2) throw taggedJsonError('Map.entry');
        const [entryKey, entryValue] = entry as [unknown, unknown];
        if (map.has(entryKey)) throw taggedJsonError('Map.duplicate');
        if (typeof entryKey === 'object' && entryKey !== null) {
          const encodedKey = stringifyCanonical(entryKey);
          if (seenObjectKeys.has(encodedKey)) throw taggedJsonError('Map.duplicate');
          seenObjectKeys.add(encodedKey);
        }
        map.set(entryKey, entryValue);
      }
      return map;
    }
    case 'Set': {
      const raw = value['value'];
      if (!hasExactKeys(value, TAGGED_ENVELOPE_KEYS_DEFAULT) || !Array.isArray(raw)) {
        throw taggedJsonError('Set');
      }
      const set = new Set<unknown>();
      const seenObjectItems = new Set<string>();
      for (const item of raw) {
        if (set.has(item)) throw taggedJsonError('Set.duplicate');
        if (typeof item === 'object' && item !== null) {
          const encodedItem = stringifyCanonical(item);
          if (seenObjectItems.has(encodedItem)) throw taggedJsonError('Set.duplicate');
          seenObjectItems.add(encodedItem);
        }
        set.add(item);
      }
      return set;
    }
    case 'TypedArray': {
      if (
        !hasExactKeys(value, TAGGED_ENVELOPE_KEYS_TYPED_ARRAY) ||
        typeof value['kind'] !== 'string' ||
        typeof value['value'] !== 'string'
      ) {
        throw taggedJsonError('TypedArray');
      }
      const kind = value['kind'];
      const encoded = value['value'];
      if (!Object.hasOwn(TYPED_ARRAY_CTORS, kind)) {
        throw rejectFailure('SERIALIZATION_TYPED_ARRAY_KIND_INVALID', `SERIALIZATION_TYPED_ARRAY_KIND_INVALID:${kind}`);
      }
      const ctor = TYPED_ARRAY_CTORS[kind as TypedArrayKind];
      const bytes = decodeBase64Bytes(encoded, 'SERIALIZATION_TAGGED_JSON_INVALID');
      if (bytes.byteLength % ctor.BYTES_PER_ELEMENT !== 0) {
        throw taggedJsonError('TypedArray.alignment');
      }
      return new ctor(cloneArrayBuffer(bytes));
    }
    case 'Buffer': {
      const raw = value['value'];
      if (!hasExactKeys(value, TAGGED_ENVELOPE_KEYS_DEFAULT) || !Array.isArray(raw)) {
        throw taggedJsonError('Buffer');
      }
      for (const byte of raw) {
        if (typeof byte !== 'number' || !Number.isSafeInteger(byte) || byte < 0 || byte > 255) {
          throw taggedJsonError('Buffer.byte');
        }
      }
      return typeof Buffer !== 'undefined'
        ? Buffer.from(raw as number[])
        : Uint8Array.from(raw as number[]);
    }
    case 'Date': {
      const raw = value['value'];
      if (!hasExactKeys(value, TAGGED_ENVELOPE_KEYS_DEFAULT) || typeof raw !== 'string') {
        throw taggedJsonError('Date');
      }
      if (!CANONICAL_ISO_DATE.test(raw)) throw taggedJsonError('Date.value');
      const parsed = new Date(raw);
      if (!Number.isFinite(parsed.getTime()) || parsed.toISOString() !== raw) {
        throw taggedJsonError('Date.value');
      }
      return parsed;
    }
    default:
      throw taggedJsonError(`unknown:${tag}`);
  }
};

type JsonKeyFrame =
  | { kind: 'object'; keys: Set<string>; expectKey: boolean }
  | { kind: 'array' };

const scanJsonStringEnd = (input: string, start: number): { end: number; hasEscape: boolean } => {
  let hasEscape = false;
  for (let i = start + 1; i < input.length; i += 1) {
    const ch = input.charCodeAt(i);
    if (ch === 92) {
      hasEscape = true;
      i += 1;
    } else if (ch === 34) {
      return { end: i, hasEscape };
    }
  }
  return { end: input.length, hasEscape };
};

const assertNoDuplicateJsonObjectKeys = (input: string): void => {
  const stack: JsonKeyFrame[] = [];
  for (let i = 0; i < input.length; i += 1) {
    const ch = input.charCodeAt(i);
    if (ch === 34) {
      const { end, hasEscape } = scanJsonStringEnd(input, i);
      const top = stack[stack.length - 1];
      if (top?.kind === 'object' && top.expectKey) {
        const rawSlice = input.slice(i, end + 1);
        let key = input.slice(i + 1, end);
        if (hasEscape) {
          const decoded: unknown = JSON.parse(rawSlice);
          if (typeof decoded !== 'string') throw taggedJsonError('key');
          key = decoded;
        }
        if (top.keys.has(key)) throw taggedJsonError('duplicate_key');
        top.keys.add(key);
        top.expectKey = false;
      }
      i = end;
    } else if (ch === 123) {
      stack.push({ kind: 'object', keys: new Set(), expectKey: true });
    } else if (ch === 91) {
      stack.push({ kind: 'array' });
    } else if (ch === 125 || ch === 93) {
      stack.pop();
    } else if (ch === 58) {
      const top = stack[stack.length - 1];
      if (top?.kind === 'object') top.expectKey = false;
    } else if (ch === 44) {
      const top = stack[stack.length - 1];
      if (top?.kind === 'object') top.expectKey = true;
    }
  }
};

/**
 * Deterministic JSON.stringify replacement with BigInt/Map/Set/Uint8Array support.
 */
export function safeStringify(obj: unknown, space?: number): string {
  try {
    return stringifyCanonical(obj, space === undefined ? {} : { space });
  } catch (err) {
    if (err instanceof FailureDispositionError) throw err;
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`SAFE_STRINGIFY_FAILED: ${message}`, err instanceof Error ? { cause: err } : undefined);
  }
}

/**
 * BigInt-safe JSON.parse replacement.
 */
export function safeParse(jsonString: string): unknown {
  try {
    assertNoDuplicateJsonObjectKeys(jsonString);
    return JSON.parse(jsonString, (_key, value) => decodeTaggedJson(value)) as unknown;
  } catch (err) {
    if (err instanceof FailureDispositionError) throw err;
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`Failed to parse JSON: ${message}`, err instanceof Error ? { cause: err } : undefined);
  }
}

/**
 * Universal Buffer comparison (works in both Node.js and browser).
 */
function bufferCompare(buf1: Buffer, buf2: Buffer): number {
  if (typeof Buffer !== 'undefined' && Buffer.compare) {
    return Buffer.compare(buf1, buf2);
  }
  const hex1 = buf1.toString('hex');
  const hex2 = buf2.toString('hex');
  if (hex1 === hex2) return 0;
  return hex1 < hex2 ? -1 : 1;
}

/**
 * Universal Buffer equality check.
 */
export function buffersEqual(buf1: Buffer, buf2: Buffer): boolean {
  return bufferCompare(buf1, buf2) === 0;
}

/**
 * Deterministic JSON snapshot codec for runtime persistence.
 * Preserves BigInt/Map/Set/Uint8Array/Buffer across save/load.
 */
export function serializeTaggedJson(input: unknown, excludeKeys?: ReadonlySet<string>): string {
  return stringifyCanonical(input, excludeKeys === undefined ? {} : { excludeKeys });
}

export const deserializeTaggedJson = safeParse;
