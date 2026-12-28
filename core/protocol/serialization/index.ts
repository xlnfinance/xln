/**
 * Deterministic, BigInt-safe serialization utilities.
 * One canonical codec is used for logs, network payloads, and persisted snapshots.
 */

import { FailureDispositionError, haltRuntimeFailure, rejectFailure } from '../errors/failure-taxonomy';
import { isRecord } from '../../support/boundary-guards';
import { bytesEqual } from '../../support/bytes/hex-bytes';
import { decodeBase64Bytes, encodeBase64Bytes } from './base64';

const ALWAYS_EXCLUDED_KEYS = new Set(['provider', 'ethersProvider']);

/** Plain JSON; a value that JSON lacks is a `{ __xlnType, value }` record. */
type TaggedJsonValue = string | number | boolean | null | TaggedJsonValue[] | { [key: string]: TaggedJsonValue };

type SerializeOptions = {
  excludeKeys?: ReadonlySet<string>;
  space?: number;
};

const TYPED_ARRAY_CTORS = {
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
const isTypedArrayKind = (kind: string): kind is keyof typeof TYPED_ARRAY_CTORS => Object.hasOwn(TYPED_ARRAY_CTORS, kind);

/** Two engines hash the same amount, so it has one text: no sign for zero, no leading zero, no hex. */
export const CANONICAL_DECIMAL = /^(?:0|-?[1-9][0-9]*)$/;
const CANONICAL_ISO_DATE = /^(?:\d{4}|[+-]\d{6})-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

const taggedJsonError = (detail: string): FailureDispositionError =>
  rejectFailure('SERIALIZATION_TAGGED_JSON_INVALID', `SERIALIZATION_TAGGED_JSON_INVALID:${detail}`);

export const compareStableText = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

// Keys here have already been normalized with the caller's exclusion list.
const stableString = (value: TaggedJsonValue): string => JSON.stringify(value);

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
  if (typeof input !== 'object') return undefined;

  if (input instanceof Date) {
    return { __xlnType: 'Date', value: input.toISOString() };
  }
  if (typeof Buffer !== 'undefined' && Buffer.isBuffer(input)) {
    return { __xlnType: 'Buffer', value: Array.from(input) };
  }
  if (ArrayBuffer.isView(input) && isTypedArrayKind(input.constructor.name)) {
    const bytes = new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
    return { __xlnType: 'TypedArray', kind: input.constructor.name, value: encodeBase64Bytes(bytes) };
  }

  if (stack.includes(input)) throw haltRuntimeFailure('SERIALIZATION_CIRCULAR_REFERENCE', `SERIALIZATION_CIRCULAR_REFERENCE:${path}`);
  stack.push(input);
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
    const result: { [key: string]: TaggedJsonValue } = {};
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

/** Two equal object keys are one key although JSON built two objects. */
const duplicateGuard = (detail: string): (key: unknown) => void => {
  const scalars = new Set<unknown>();
  const objects = new Set<string>();
  const claim = <T>(seen: Set<T>, key: T): void => {
    if (seen.has(key)) throw taggedJsonError(detail);
    seen.add(key);
  };
  return key => typeof key === 'object' && key !== null ? claim(objects, stringifyCanonical(key)) : claim(scalars, key);
};

const TAG_DECODERS: Readonly<Record<string, (value: unknown, kind: unknown) => unknown>> = {
  BigInt: value => {
    if (typeof value !== 'string' || !CANONICAL_DECIMAL.test(value)) throw taggedJsonError('BigInt');
    return BigInt(value);
  },
  Map: value => {
    if (!Array.isArray(value)) throw taggedJsonError('Map');
    const map = new Map<unknown, unknown>();
    const claimKey = duplicateGuard('Map.duplicate');
    for (const entry of value) {
      if (!Array.isArray(entry) || entry.length !== 2) throw taggedJsonError('Map.entry');
      const [key, item] = entry as [unknown, unknown];
      claimKey(key);
      map.set(key, item);
    }
    return map;
  },
  Set: value => {
    if (!Array.isArray(value)) throw taggedJsonError('Set');
    value.forEach(duplicateGuard('Set.duplicate'));
    return new Set<unknown>(value);
  },
  TypedArray: (value, kind) => {
    if (typeof kind !== 'string' || typeof value !== 'string') throw taggedJsonError('TypedArray');
    if (!isTypedArrayKind(kind)) {
      throw rejectFailure('SERIALIZATION_TYPED_ARRAY_KIND_INVALID', `SERIALIZATION_TYPED_ARRAY_KIND_INVALID:${kind}`);
    }
    const ctor = TYPED_ARRAY_CTORS[kind];
    const bytes = decodeBase64Bytes(value, 'SERIALIZATION_TAGGED_JSON_INVALID');
    if (bytes.byteLength % ctor.BYTES_PER_ELEMENT !== 0) throw taggedJsonError('TypedArray.alignment');
    return new ctor(new Uint8Array(bytes).buffer);
  },
  Buffer: value => {
    if (!Array.isArray(value)) throw taggedJsonError('Buffer');
    for (const byte of value) {
      if (!Number.isSafeInteger(byte) || byte < 0 || byte > 255) throw taggedJsonError('Buffer.byte');
    }
    return typeof Buffer !== 'undefined' ? Buffer.from(value) : Uint8Array.from(value);
  },
  Date: value => {
    if (typeof value !== 'string') throw taggedJsonError('Date');
    if (!CANONICAL_ISO_DATE.test(value)) throw taggedJsonError('Date.value');
    const parsed = new Date(value);
    if (!Number.isFinite(parsed.getTime()) || parsed.toISOString() !== value) throw taggedJsonError('Date.value');
    return parsed;
  },
};

const decodeTaggedJson = (value: unknown): unknown => {
  if (!isRecord(value) || !Object.hasOwn(value, '__xlnType')) return value;
  const tag = value['__xlnType'];
  if (typeof tag !== 'string') throw taggedJsonError('tag');
  const decode = Object.hasOwn(TAG_DECODERS, tag) ? TAG_DECODERS[tag] : undefined;
  if (!decode) throw taggedJsonError(`unknown:${tag}`);
  // Every decoder refuses an absent `value`, and an absent `kind` where it reads one, so the count proves the exact keys.
  if (Object.keys(value).length !== (tag === 'TypedArray' ? 3 : 2)) throw taggedJsonError(tag);
  return decode(value['value'], value['kind']);
};

/** Index of the closing quote, or the input length when the string never ends. */
const scanJsonStringEnd = (input: string, start: number): number => {
  for (let i = start + 1; i < input.length; i += 1) {
    const ch = input.charCodeAt(i);
    if (ch === 92) i += 1;
    else if (ch === 34) return i;
  }
  return input.length;
};

const assertNoDuplicateJsonObjectKeys = (input: string): void => {
  /** An array has no keys to expect. */
  const stack: Array<{ keys: Set<string>; expectKey: boolean } | null> = [];
  for (let i = 0; i < input.length; i += 1) {
    const ch = input.charCodeAt(i);
    if (ch === 34) {
      const end = scanJsonStringEnd(input, i);
      const top = stack[stack.length - 1];
      if (top?.expectKey) {
        const text = input.slice(i + 1, end);
        const key = text.includes('\\') ? String(JSON.parse(input.slice(i, end + 1))) : text;
        if (top.keys.has(key)) throw taggedJsonError('duplicate_key');
        top.keys.add(key);
        top.expectKey = false;
      }
      i = end;
    } else if (ch === 123) {
      stack.push({ keys: new Set(), expectKey: true });
    } else if (ch === 91) {
      stack.push(null);
    } else if (ch === 125 || ch === 93) {
      stack.pop();
    } else if (ch === 58) {
      const top = stack[stack.length - 1];
      if (top) top.expectKey = false;
    } else if (ch === 44) {
      const top = stack[stack.length - 1];
      if (top) top.expectKey = true;
    }
  }
};

const withContext = (context: string, error: unknown): Error => {
  if (error instanceof FailureDispositionError) return error;
  return error instanceof Error
    ? new Error(`${context}: ${error.message}`, { cause: error })
    : new Error(`${context}: ${String(error)}`);
};

/**
 * Deterministic JSON.stringify replacement with BigInt/Map/Set/Uint8Array support.
 */
export function safeStringify(obj: unknown, space?: number): string {
  try {
    return stringifyCanonical(obj, space === undefined ? {} : { space });
  } catch (err) {
    throw withContext('SAFE_STRINGIFY_FAILED', err);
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
    throw withContext('Failed to parse JSON', err);
  }
}

/** Universal Buffer equality check (works in both Node.js and browser). */
export const buffersEqual = (buf1: Buffer, buf2: Buffer): boolean => bytesEqual(buf1, buf2);

/**
 * Deterministic JSON snapshot codec for runtime persistence.
 * Preserves BigInt/Map/Set/Uint8Array/Buffer across save/load.
 */
export function serializeTaggedJson(input: unknown, excludeKeys?: ReadonlySet<string>): string {
  return stringifyCanonical(input, excludeKeys === undefined ? {} : { excludeKeys });
}

export const deserializeTaggedJson = safeParse;
