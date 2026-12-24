import { afterAll, beforeEach, expect, test } from 'bun:test';
import type { JPreparedTransaction } from '@xln/core/jurisdiction/adapter/types';
import { sendDirectTransfer } from './direct-transfers';

const stored = new Map<string, string>();
const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => void stored.set(key, value) },
});
afterAll(() => {
  if (previous) Object.defineProperty(globalThis, 'localStorage', previous);
  else Reflect.deleteProperty(globalThis, 'localStorage');
});
beforeEach(() => stored.clear());

const KEY = 'xln-ui-signed-transfers';
const me = `0x${'11'.repeat(20)}`;
const bob = `0x${'22'.repeat(20)}`;
const token = `0x${'33'.repeat(20)}`;
const draft = { entityId: 'self', signerId: me, address: bob, tokenId: 1, amount: 5n, height: 7 };
const records = (): Array<Record<string, unknown>> => JSON.parse(stored.get(KEY) ?? '[]');

/** A chain that signs with the next number and does with the bytes what the test says. */
const chainOf = (mode: 'rpc' | 'tron', broadcast: (raw: string) => Promise<string>, over: { nonce?: number; expired?: boolean } = {}) => {
  let signed = 0;
  return {
    mode,
    provider: {
      getTransactionCount: async () => over.nonce ?? 0,
      getTransactionReceipt: async () => null,
    },
    getTronExpiryEvidence: async () => (over.expired ? ({} as never) : null),
    broadcastPreparedTransaction: broadcast,
    prepareDurableTransaction: async (_key: Uint8Array, _request: unknown, accept: (prepared: JPreparedTransaction) => Promise<string>) => {
      signed += 1;
      const prepared = { rawTransaction: `0x0${signed}`, transactionHash: `0x${String(signed).repeat(64)}`, transactionNonce: 0 };
      if ((await accept(prepared)) !== 'accepted') throw new Error('DURABLE_TRANSACTION_ACCEPTANCE_REJECTED');
      return prepared;
    },
  };
};

test('a transfer is written down before it leaves', async () => {
  let kept: unknown[] = [];
  const chain = chainOf('rpc', async raw => {
    kept = records().map(row => [row['rawTransaction'], row['state']]);
    return raw;
  });
  await sendDirectTransfer(chain, new Uint8Array(32), token, draft);
  expect(kept).toEqual([['0x01', 'sent']]);
});

test('TRON takes the transfer and its answer never comes: the person is not asked to pay again', async () => {
  const chain = chainOf('tron', async () => {
    throw new Error('TRON_TRANSACTION_RESPONSE_TIMEOUT:0x11:30000');
  });
  expect(await sendDirectTransfer(chain, new Uint8Array(32), token, draft)).toBe(`0x${'1'.repeat(64)}`);
  expect(records()).toMatchObject([{ state: 'sent', rawTransaction: '0x01' }]);
});

test('only the chain ends a transfer: its number was taken, or its time on TRON ran out', async () => {
  const silent = async (): Promise<string> => {
    throw new Error('it must not go out again');
  };
  await sendDirectTransfer(chainOf('rpc', silent, { nonce: 1 }), new Uint8Array(32), token, draft);
  expect(records()).toMatchObject([{ state: 'lost' }]);
  stored.clear();
  await sendDirectTransfer(chainOf('tron', silent, { expired: true }), new Uint8Array(32), token, draft);
  expect(records()).toMatchObject([{ state: 'lost' }]);
});

test('a transfer that this browser cannot write down does not leave', async () => {
  const sent: string[] = [];
  const chain = chainOf('rpc', async raw => {
    sent.push(raw);
    return raw;
  });
  stored.set(KEY, '{}');
  await expect(sendDirectTransfer(chain, new Uint8Array(32), token, draft)).rejects.toThrow('ACCEPTANCE_REJECTED');
  expect(sent).toEqual([]);
});
