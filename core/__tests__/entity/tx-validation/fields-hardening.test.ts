import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { validateEntityTxDataFields, type EntityTxDataSchema } from '../../../entity/tx-validation/fields';

describe('entity tx-validation fields hardening', () => {
  it('rejects sparse arrays for array and stringArray fields', () => {
    const sparseArray = new Array(2);
    sparseArray[0] = 'ok';
    assert.throws(
      () => validateEntityTxDataFields({ items: sparseArray }, { required: { items: 'array' } }, 'TX'),
      /TX_ITEMS/,
    );

    const sparseStrings = ['a', , 'b'];
    assert.throws(
      () => validateEntityTxDataFields({ tags: sparseStrings }, { required: { tags: 'stringArray' } }, 'TX'),
      /TX_TAGS/,
    );
  });

  it('ignores Object.prototype inherited optional and literal fields instead of reading prototype chain', () => {
    const schema: EntityTxDataSchema = {
      required: { id: 'string' },
      optional: { toString: 'string', constructor: 'string' },
      literals: { toString: ['safe'] },
    };
    assert.doesNotThrow(() => validateEntityTxDataFields({ id: 'entity-1' }, schema, 'TX'));
  });

  it('fails closed on unknown runtime field kind', () => {
    const badSchema = {
      required: { payload: 'unknownKind' as unknown as 'string' },
    };
    assert.throws(
      () => validateEntityTxDataFields({ payload: 'anything' }, badSchema, 'TX'),
      /TX_PAYLOAD_KIND/,
    );
  });

  it('rejects malformed schema and sparse literal allowlists', () => {
    assert.throws(
      () => validateEntityTxDataFields({ a: 'x' }, null as unknown as EntityTxDataSchema, 'TX'),
      /TX_SCHEMA/,
    );
    const sparseAllowed = ['a', , 'b'];
    assert.throws(
      () => validateEntityTxDataFields({ a: 'a' }, { required: { a: 'string' }, literals: { a: sparseAllowed } }, 'TX'),
      /TX_A_SCHEMA/,
    );
  });

  it('accepts valid dense arrays, required, optional, and literal fields', () => {
    const schema: EntityTxDataSchema = {
      required: { id: 'string', count: 'integer', amount: 'bigint', items: 'array', tags: 'stringArray' },
      optional: { mode: 'string' },
      literals: { mode: ['fast', 'safe'] },
    };
    assert.doesNotThrow(() =>
      validateEntityTxDataFields(
        { id: 'e1', count: 3, amount: 10n, items: [1, 2], tags: ['a', 'b'], mode: 'safe' },
        schema,
        'TX',
      ),
    );
  });
});
