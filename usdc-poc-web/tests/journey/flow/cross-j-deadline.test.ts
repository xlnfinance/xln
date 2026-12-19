import { expect, test } from 'bun:test';
import {
  assertCrossJCurrent,
  crossJDeadline,
  CrossJRouteExpired,
  signBeforeCrossJDeadline,
} from '../../../src/journey/signing/cross-j-deadline';

test('a live grant does not extend an expired Cross-J route', async () => {
  const route = { expiresAt: Date.now() };
  expect(() => crossJDeadline(true, route)).toThrow(CrossJRouteExpired);
  let started = false;
  await expect(
    signBeforeCrossJDeadline(route.expiresAt, async () => {
      started = true;
    }),
  ).rejects.toThrow(CrossJRouteExpired);
  expect(started).toBe(false);
});

test('expiry during wallet checks blocks the prompt', async () => {
  const expiresAt = crossJDeadline(true, { expiresAt: Date.now() + 50 });
  let prompted = false;
  await expect(
    signBeforeCrossJDeadline(expiresAt, async beforePrompt => {
      await Bun.sleep(75);
      beforePrompt();
      prompted = true;
    }),
  ).rejects.toThrow(CrossJRouteExpired);
  expect(prompted).toBe(false);
});

test('a late response is discarded and an expired draft cannot be committed', async () => {
  const expiresAt = crossJDeadline(true, { expiresAt: Date.now() + 50 });
  let answered = false;
  await expect(
    signBeforeCrossJDeadline(expiresAt, async beforePrompt => {
      beforePrompt();
      await Bun.sleep(75);
      answered = true;
    }),
  ).rejects.toThrow(CrossJRouteExpired);
  expect(answered).toBe(true);
  expect(() => assertCrossJCurrent(expiresAt)).toThrow(CrossJRouteExpired);
});

test('only an explicit closing pair can proceed after route expiry', async () => {
  const route = { expiresAt: Date.now() - 1 };
  expect(() => crossJDeadline(JSON.parse('{}').opening, route)).toThrow('Invalid Cross-J opening request.');
  expect(() => crossJDeadline(true, { expiresAt: NaN })).toThrow('Invalid Cross-J route deadline.');
  const expiresAt = crossJDeadline(false, route);
  expect(expiresAt).toBeNull();
  await signBeforeCrossJDeadline(expiresAt, async beforePrompt => beforePrompt());
  assertCrossJCurrent(expiresAt);
});
