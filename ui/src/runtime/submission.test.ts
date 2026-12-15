import { expect, test } from 'bun:test';
import { createSubmissionGuard } from './submission';

const HOLD = 40;
const harness = () => {
  const busy: (string | null)[] = [];
  const errors: string[] = [];
  return { busy, errors, submit: createSubmissionGuard<string>(action => busy.push(action), message => errors.push(message), HOLD) };
};

test('a double click sends one command, even when the send itself returns at once', async () => {
  const { busy, errors, submit } = harness();
  let sent = 0;
  const send = async () => {
    sent += 1;
  };
  const first = submit('repay', send);
  void submit('repay', send); // same tick: React has not rendered the disabled button yet
  await Bun.sleep(HOLD / 4);
  void submit('repay', send); // the send has already resolved, the second click of the pair lands now
  void submit('clear', send); // the latch covers the whole form, not one button
  await first;
  expect(sent).toBe(1);
  expect(busy).toEqual(['repay', null]);
  await submit('repay', send);
  expect(sent).toBe(2);
  expect(errors).toEqual([]);
});

test('a failure is reported and the form opens again', async () => {
  const { busy, errors, submit } = harness();
  await submit('send', () => Promise.reject(new Error('RUNTIME_REJECTED')));
  await submit('send', () => {
    throw new Error('thrown before the first await');
  });
  expect(errors).toEqual(['RUNTIME_REJECTED', 'thrown before the first await']);
  expect(busy).toEqual(['send', null, 'send', null]);
});
