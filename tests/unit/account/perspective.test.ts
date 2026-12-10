import test from 'node:test';
import assert from 'node:assert/strict';
import { getAccountPerspective } from '../../../core/account/state/perspective';
import type { AccountState } from '../../../core/types/account';

const makeAccount = (leftEntity: string, rightEntity: string): AccountState =>
  ({ leftEntity, rightEntity }) as unknown as AccountState;

test('getAccountPerspective rejects unrelated third-party entityId instead of classifying it as right side', () => {
  const account = makeAccount('entity-alice', 'entity-bob');
  assert.throws(
    () => getAccountPerspective(account, 'entity-mallory'),
    /ACCOUNT_PERSPECTIVE_ENTITY_MISMATCH/,
  );
  assert.throws(
    () => getAccountPerspective(account, ''),
    /ACCOUNT_PERSPECTIVE_ENTITY_INVALID/,
  );
  assert.throws(
    () => getAccountPerspective(account, null as unknown as string),
    /ACCOUNT_PERSPECTIVE_ENTITY_INVALID/,
  );
});

test('getAccountPerspective rejects degenerate self-bilateral or missing endpoints', () => {
  assert.throws(
    () => getAccountPerspective(makeAccount('entity-alice', 'entity-alice'), 'entity-alice'),
    /ACCOUNT_PERSPECTIVE_ENDPOINTS_INVALID/,
  );
  assert.throws(
    () => getAccountPerspective(makeAccount('', 'entity-bob'), 'entity-bob'),
    /ACCOUNT_PERSPECTIVE_ENDPOINTS_INVALID/,
  );
});

test('getAccountPerspective resolves canonical left and right participants accurately', () => {
  const account = makeAccount('entity-alice', 'entity-bob');
  assert.deepEqual(getAccountPerspective(account, 'entity-alice'), {
    iAmLeft: true,
    counterparty: 'entity-bob',
  });
  assert.deepEqual(getAccountPerspective(account, 'entity-bob'), {
    iAmLeft: false,
    counterparty: 'entity-alice',
  });
});
