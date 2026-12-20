import { expect, test } from 'bun:test';

import { requireExactBoundaryKeys, requireString } from '../../protocol/boundary-validation';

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
