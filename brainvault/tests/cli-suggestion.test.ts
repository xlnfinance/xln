import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SUGGESTED_PASSWORD_CHARACTERS,
  generateSuggestedPassword,
  passwordFromIndexes,
} from '../src/cli/suggestion';

test('passwordFromIndexes rejects sparse arrays instead of returning an empty or short password', () => {
  const sparse = new Array<number>(SUGGESTED_PASSWORD_CHARACTERS);
  assert.throws(() => passwordFromIndexes(sparse), /BRAINVAULT_SUGGESTION_INDEX_INVALID/);
  const partial = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9];
  delete (partial as Array<number | undefined>)[4];
  assert.throws(() => passwordFromIndexes(partial), /BRAINVAULT_SUGGESTION_INDEX_INVALID/);
});

test('passwordFromIndexes rejects non-array inputs cleanly', () => {
  assert.throws(
    () => passwordFromIndexes(null as unknown as number[]),
    /BRAINVAULT_SUGGESTION_LENGTH_INVALID/,
  );
  assert.throws(
    () => passwordFromIndexes({ length: SUGGESTED_PASSWORD_CHARACTERS } as unknown as number[]),
    /BRAINVAULT_SUGGESTION_LENGTH_INVALID/,
  );
});

test('passwordFromIndexes safely formats Symbol and null-prototype invalid elements', () => {
  const withNullProto = [0, 1, 2, 3, Object.create(null), 5, 6, 7, 8, 9] as unknown as number[];
  assert.throws(() => passwordFromIndexes(withNullProto), /BRAINVAULT_SUGGESTION_INDEX_INVALID/);
  const withSymbol = [0, 1, 2, 3, Symbol('x'), 5, 6, 7, 8, 9] as unknown as number[];
  assert.throws(() => passwordFromIndexes(withSymbol), /BRAINVAULT_SUGGESTION_INDEX_INVALID/);
});

test('valid indexes and generateSuggestedPassword produce 10-character passwords', () => {
  assert.equal(passwordFromIndexes([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]), 'abcdefghij');
  assert.equal(generateSuggestedPassword().length, SUGGESTED_PASSWORD_CHARACTERS);
});
