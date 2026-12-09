import test from 'node:test';
import assert from 'node:assert/strict';
import { addHold, getHold, releaseHold, type HoldSide } from '../../../core/account/tx/hold-utils';
import type { Delta } from '../../../core/types/account';

const makeDelta = (leftHold = 100n, rightHold = 200n): Delta =>
  ({
    tokenId: 1,
    leftHold,
    rightHold,
  }) as unknown as Delta;

test('getHold rejects invalid side instead of silently reading rightHold', () => {
  const delta = makeDelta(10n, 20n);
  assert.throws(() => getHold(delta, 'LEFT' as HoldSide), /HOLD_SIDE_INVALID/);
  assert.throws(() => getHold(delta, '' as HoldSide), /HOLD_SIDE_INVALID/);
});

test('addHold rejects invalid side and non-bigint amounts without mutating rightHold or throwing TypeError', () => {
  const delta = makeDelta(10n, 20n);
  const badSideErr = addHold(delta, 'invalid' as HoldSide, 5n);
  assert.ok(badSideErr && badSideErr.startsWith('HOLD_SIDE_INVALID:'));
  assert.equal(delta.rightHold, 20n);

  const nonBigIntErr = addHold(delta, 'left', 5 as unknown as bigint);
  assert.ok(nonBigIntErr && nonBigIntErr.startsWith('HOLD_ADD_INVALID_AMOUNT:'));
  assert.equal(delta.leftHold, 10n);
});

test('releaseHold rejects invalid side and non-bigint amounts without mutating rightHold or throwing TypeError', () => {
  const delta = makeDelta(10n, 20n);
  const badSideErr = releaseHold(delta, 'invalid' as HoldSide, 5n, () => 'UNDERFLOW');
  assert.ok(badSideErr && badSideErr.startsWith('HOLD_SIDE_INVALID:'));
  assert.equal(delta.rightHold, 20n);

  const nonBigIntErr = releaseHold(delta, 'left', '5' as unknown as bigint, () => 'UNDERFLOW');
  assert.ok(nonBigIntErr && nonBigIntErr.startsWith('HOLD_RELEASE_INVALID_AMOUNT:'));
  assert.equal(delta.leftHold, 10n);
});

test('valid addHold and releaseHold update the requested side cleanly', () => {
  const delta = makeDelta(10n, 20n);
  assert.equal(addHold(delta, 'left', 15n), undefined);
  assert.equal(delta.leftHold, 25n);
  assert.equal(releaseHold(delta, 'right', 5n, () => 'UNDERFLOW'), undefined);
  assert.equal(delta.rightHold, 15n);
});
