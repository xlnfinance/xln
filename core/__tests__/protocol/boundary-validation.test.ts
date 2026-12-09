import { expect, test } from 'bun:test';

import { requireBoundaryInteger, requireBoundaryUint, requireExactBoundaryKeys } from '../../protocol/boundary-validation';

test('boundary key errors bound attacker-sized key names', () => {
  // A ~70 KB extra key name went verbatim into the error text; logging or
  // recording it in a relay catch handler threw DEBUG_EVENT_TOO_LARGE and
  // exited the process.
  const value = Object.fromEntries([
    ['k'.repeat(70_000), 1],
    ...Array.from({ length: 20 }, (_, index) => [`extra${index}`, index]),
  ]);
  let message = '';
  try {
    requireExactBoundaryKeys(value, ['id'], [], 'GOSSIP_FIELDS');
  } catch (error) {
    message = (error as Error).message;
  }
  expect(message.length).toBeLessThan(1_000);
  expect(message).toStartWith(`GOSSIP_FIELDS:missing=id:extra=${'k'.repeat(64)}...,extra0,`);
  expect(message).toEndWith(',+13');
  expect(() => requireExactBoundaryKeys({ a: 1, b: 2 }, ['a'], [], 'SMALL'))
    .toThrow('SMALL:missing=none:extra=b');
});

test('requireBoundaryInteger and requireBoundaryUint bound attacker-sized strings and handle null-prototype/throwing objects', () => {
  const hugeBad = 'x'.repeat(70_000);
  const hugeDigits = '9'.repeat(70_000);

  let intMsg = '';
  try {
    requireBoundaryInteger(hugeBad, 'BAD_INT');
  } catch (error) {
    intMsg = (error as Error).message;
  }
  expect(intMsg.length).toBeLessThan(128);
  expect(intMsg).toBe(`BAD_INT:${'x'.repeat(64)}...`);

  let uintMsg = '';
  try {
    requireBoundaryUint(hugeDigits, 'BAD_UINT');
  } catch (error) {
    uintMsg = (error as Error).message;
  }
  expect(uintMsg.length).toBeLessThan(128);
  expect(uintMsg).toBe(`BAD_UINT:${'9'.repeat(64)}...`);

  const nullProto = Object.create(null);
  const throwingObj = { toString() { throw new Error('boom'); } };
  expect(() => requireBoundaryInteger(nullProto, 'BAD_INT')).toThrow('BAD_INT:[object]');
  expect(() => requireBoundaryInteger(throwingObj, 'BAD_INT')).toThrow('BAD_INT:[object]');
  expect(() => requireBoundaryUint(nullProto, 'BAD_UINT')).toThrow('BAD_UINT:[object]');
  expect(() => requireBoundaryUint(throwingObj, 'BAD_UINT')).toThrow('BAD_UINT:[object]');

  // Valid values and normal short error strings remain unchanged.
  expect(requireBoundaryInteger(42, 'OK_INT', 0)).toBe(42);
  expect(requireBoundaryUint('42', 'OK_UINT')).toBe(42);
  expect(requireBoundaryUint(42n, 'OK_UINT')).toBe(42);
  expect(() => requireBoundaryInteger(-1, 'NEG_INT', 0)).toThrow('NEG_INT:-1');
  expect(() => requireBoundaryUint(-1n, 'NEG_UINT')).toThrow('NEG_UINT:-1');
});
