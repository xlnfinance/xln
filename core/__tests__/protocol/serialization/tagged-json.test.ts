import { expect, test } from 'bun:test';
import { serializeTaggedJson, deserializeTaggedJson } from '../../../protocol/serialization';

test('cycles fail with a path while shared acyclic values still serialize', () => {
  const cycle: { child?: unknown } = {};
  cycle.child = cycle;
  expect(() => serializeTaggedJson(cycle)).toThrow('SERIALIZATION_CIRCULAR_REFERENCE:$.child');
  const shared = { amount: 1n };
  expect(deserializeTaggedJson(serializeTaggedJson({ a: shared, b: shared }))).toEqual({ a: shared, b: shared });
});

test('typed arrays round trip; unknown and inherited constructor names reject', () => {
  const bytes = new Uint8Array([0, 128, 255]);
  expect(deserializeTaggedJson(serializeTaggedJson(bytes))).toEqual(bytes);
  for (const kind of ['Unknown', 'constructor', '__proto__']) {
    expect(() => deserializeTaggedJson(`{"__xlnType":"TypedArray","kind":"${kind}","value":""}`))
      .toThrow('SERIALIZATION_TYPED_ARRAY_KIND_INVALID');
  }
});

test('writing rejects distinct references that become the same Map key or Set item', () => {
  const first = { id: 1n, data: new Uint8Array([1, 2]) };
  const equal = { data: new Uint8Array([1, 2]), id: 1n };
  const different = { ...first, id: 2n };
  expect(() => serializeTaggedJson(new Map([[first, 'left'], [equal, 'right']])))
    .toThrow('SERIALIZATION_TAGGED_JSON_INVALID:Map.duplicate');
  expect(() => serializeTaggedJson(new Set([first, equal])))
    .toThrow('SERIALIZATION_TAGGED_JSON_INVALID:Set.duplicate');
  const valid = { map: new Map([[different, 'right'], [first, 'left']]), set: new Set([different, first]) };
  expect(deserializeTaggedJson(serializeTaggedJson(valid))).toEqual(valid);
  expect(() => serializeTaggedJson(valid.map, new Set(['id'])))
    .toThrow('SERIALIZATION_TAGGED_JSON_INVALID:Map.duplicate');
  expect(() => serializeTaggedJson(valid.set, new Set(['id'])))
    .toThrow('SERIALIZATION_TAGGED_JSON_INVALID:Set.duplicate');
});

test('strict tagged JSON rejects ambiguous, duplicate, or out-of-range containers', () => {
  expect(() => deserializeTaggedJson('{"__xlnType":"Map","value":[["a",1],["a",2]]}'))
    .toThrow('SERIALIZATION_TAGGED_JSON_INVALID:Map.duplicate');
  expect(() => deserializeTaggedJson('{"__xlnType":"Map","value":[[{"k":1},1],[{"k":1},2]]}'))
    .toThrow('SERIALIZATION_TAGGED_JSON_INVALID:Map.duplicate');
  expect(() => deserializeTaggedJson('{"__xlnType":"Set","value":[1,1]}'))
    .toThrow('SERIALIZATION_TAGGED_JSON_INVALID:Set.duplicate');
  expect(() => deserializeTaggedJson('{"__xlnType":"Buffer","value":[256,-1]}'))
    .toThrow('SERIALIZATION_TAGGED_JSON_INVALID:Buffer.byte');
  expect(() => deserializeTaggedJson('{"__xlnType":"BigInt","value":"001"}'))
    .toThrow('SERIALIZATION_TAGGED_JSON_INVALID:BigInt');
  expect(() => deserializeTaggedJson('{"__xlnType":"BigInt","value":"-0"}'))
    .toThrow('SERIALIZATION_TAGGED_JSON_INVALID:BigInt');
  expect(() => deserializeTaggedJson('{"__xlnType":"Date","value":"not-a-date"}'))
    .toThrow('SERIALIZATION_TAGGED_JSON_INVALID:Date.value');
  expect(() => deserializeTaggedJson('{"__xlnType":"Date","value":"2026-02-30T00:00:00.000Z"}'))
    .toThrow('SERIALIZATION_TAGGED_JSON_INVALID:Date.value');
  expect(() => deserializeTaggedJson('{"__xlnType":"Date","value":"2026-02-15"}'))
    .toThrow('SERIALIZATION_TAGGED_JSON_INVALID:Date.value');
  expect(() => deserializeTaggedJson('{"__xlnType":"Date","value":"2026-02-15T00:00:00.000+07:00"}'))
    .toThrow('SERIALIZATION_TAGGED_JSON_INVALID:Date.value');
  expect(() => deserializeTaggedJson('{"__xlnType":"BigInt","value":"1","value":"2"}'))
    .toThrow('SERIALIZATION_TAGGED_JSON_INVALID:duplicate_key');
  expect(() => deserializeTaggedJson('{"a":1,"\\u0061":2}'))
    .toThrow('SERIALIZATION_TAGGED_JSON_INVALID:duplicate_key');
  const validDate = new Date('2026-02-15T12:34:56.789Z');
  expect(deserializeTaggedJson(serializeTaggedJson(validDate))).toEqual(validDate);
  expect(() => deserializeTaggedJson('{"__xlnType":"BigInt","value":"1","extra":true}'))
    .toThrow('SERIALIZATION_TAGGED_JSON_INVALID:BigInt');
  expect(() => deserializeTaggedJson('{"__xlnType":"UnknownTag","value":"1"}'))
    .toThrow('SERIALIZATION_TAGGED_JSON_INVALID:unknown:UnknownTag');
});
