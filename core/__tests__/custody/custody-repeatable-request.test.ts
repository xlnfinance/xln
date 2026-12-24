import { afterEach, beforeEach, expect, test } from 'bun:test';
import { explain, repeatable } from '../../../custody/static/shared.js';
import { xlnWithdrawal } from '../../../custody/static/funds.js';

const realFetch = globalThis.fetch;
let sent: { id: string }[] = [];
let reply: () => Response;
beforeEach(() => {
  const saved = new Map<string, string>();
  sent = [];
  Object.assign(globalThis, {
    localStorage: {
      getItem: (key: string) => saved.get(key) ?? null,
      setItem: (key: string, value: string) => saved.set(key, value),
      removeItem: (key: string) => saved.delete(key),
    },
    fetch: async (_: string, init: RequestInit) => {
      sent.push(JSON.parse(String(init.body)));
      return reply();
    },
  });
});
afterEach(() => {
  globalThis.fetch = realFetch;
  Reflect.deleteProperty(globalThis, 'localStorage');
});
const page = (id: string, intent = 'pay alice 1') => repeatable('withdraw', intent, { id })();

test('after a lost reply a reloaded page repeats the first request instead of paying twice', async () => {
  const silent = [401, 403, 429, 502, 503].map(status => () => Response.json({}, { status }));
  for (const lost of [() => Promise.reject(new Error('offline')), ...silent]) {
    sent = [];
    reply = lost as () => Response;
    await page('first').catch(() => null);
    reply = () => Response.json({ ok: true });
    // Another payment in between, even by another account in the same browser, must not erase the open one.
    await page('other', 'pay bob 1');
    reply = lost as () => Response;
    await page('second').catch(() => null);
    reply = () => Response.json({ ok: true });
    await page('third');
    await page('fourth');
    expect(sent.map(body => body.id)).toEqual(['first', 'other', 'first', 'first', 'fourth']);
  }
});

test('a refused request is over, so the next one is new', async () => {
  reply = () => Response.json({ error: 'BELOW_MINIMUM_WITHDRAWAL' }, { status: 400 });
  await page('first').catch(() => null);
  await page('second').catch(() => null);
  expect(sent.map(body => body.id)).toEqual(['first', 'second']);
});

test('a refusal is explained in plain words, also when the ledger names the asset', () => {
  const code = 'Insufficient custody balance';
  const words = 'Your available balance does not cover this amount. Reduce it or deposit more.';
  expect([code, code + ': BTC'].map(message => explain(new Error(message)))).toEqual([words, words]);
  expect(explain(new Error(code + ': USDC'), { [code]: 'Deposit USDC.' })).toBe('Deposit USDC.');
  // This one already says how much is missing.
  const total = code + ' after fees: need 5 USDC total';
  expect(explain(new Error(total))).toBe(total);
});

test('an invoice that needs a customer reference is refused, because a withdrawal cannot carry it', () => {
  const entity = '0x' + 'a'.repeat(64);
  expect(xlnWithdrawal(entity + '?token=1&amount=5', '5', 1).targetEntityId).toBe(entity);
  const shared = 'https://xln.finance/ui/#pay/' + encodeURIComponent(entity + '?token=1&u=user_1&desc=note');
  expect(() => xlnWithdrawal(shared, '5', 1)).toThrow('shared account');
});
