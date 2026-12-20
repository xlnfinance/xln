import { expect, test } from 'bun:test';

import { UINT768_MAX } from '../../protocol/boundary/integer-ranges';
import {
  requireExactBoundaryKeys,
  requireString,
  validateStorageSafeValue,
} from '../../protocol/boundary-validation';
import { validateEntityTx } from '../../entity/tx-validation';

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

test('a string with a lone surrogate is refused at the boundary', () => {
  // msgpackr writes a lone surrogate as bytes that are not UTF-8, which the Rust engine cannot decode.
  for (const text of ['\uD800', 'note \uDC00', '\uDC00\uD800']) {
    expect(() => requireString(text, 'CHAT_MESSAGE')).toThrow('CHAT_MESSAGE');
  }
  expect(requireString('\uD83D\uDE00', 'CHAT_MESSAGE')).toBe('\uD83D\uDE00');
});

test('an Entity transaction cannot carry text or integers the other engine fails to read back', () => {
  const chat = (message: string) => ({ type: 'chat', data: { from: 'alice', message } });
  const vote = (comment: string) => ({
    type: 'vote', data: { proposalId: 'p1', voter: 'alice', choice: 'no', comment },
  });
  for (const tx of [chat, vote]) {
    expect(() => validateEntityTx(tx('\uD800'), 'TX')).toThrow('TX');
    expect(() => validateEntityTx(tx('\uD83D\uDE00'), 'TX')).not.toThrow();
  }
  expect(() => validateStorageSafeValue({ '\uD800': 1 }, 'KEY')).toThrow('KEY');
  for (const value of [UINT768_MAX, -UINT768_MAX]) {
    expect(() => validateStorageSafeValue(value, 'WIDE')).not.toThrow();
  }
  for (const value of [UINT768_MAX + 1n, -UINT768_MAX - 1n]) {
    expect(() => validateStorageSafeValue(value, 'WIDE')).toThrow('WIDE');
  }
});
