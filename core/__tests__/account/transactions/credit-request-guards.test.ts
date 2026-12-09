import { describe, expect, test } from 'bun:test';
import { handleCreditRequest } from '../../../account/tx/handlers/balance/credit-request';
import { TOKENS } from '../../../config/constants';
import { UINT256_MAX } from '../../../protocol/boundary/integer-ranges';

const makeMockAccount = () => {
  const intents = new Map<string, string>();
  const deltas = new Map<number, object>([[1, { tokenId: 1 }]]);
  return {
    intents,
    replica: {
      state: {
        leftEntity: '0x0000000000000000000000000000000000000001',
        rightEntity: '0x0000000000000000000000000000000000000002',
        deltas: {
          has: (id: number) => deltas.has(id),
        },
        lendingIntents: {
          has: (k: string) => intents.has(k),
          put: (k: string, v: string) => {
            intents.set(k, v);
          },
        },
      },
    } as never,
  };
};

const validTx = () =>
  ({
    type: 'credit_request',
    data: {
      requestId: 'credit-0000000000000001',
      requesterEntityId: '0x0000000000000000000000000000000000000001',
      tokenId: 1,
      amount: 1000n,
    },
  }) as never;

describe('handleCreditRequest runtime validation guards', () => {
  test('accepts valid credit_request and rejects replay', () => {
    const { replica, intents } = makeMockAccount();
    const first = handleCreditRequest(replica, validTx(), true);
    expect(first.ok).toBe(true);
    expect(intents.get('credit:credit-0000000000000001')).toBe('credit-request');

    const replay = handleCreditRequest(replica, validTx(), true);
    expect(replay.ok).toBe(false);
    if (!replay.ok) {
      expect(replay.rejection.kind).toBe('validation');
      expect(replay.rejection.message).toContain('LENDING_INTENT_REPLAY');
    }
  });

  test('rejects non-boolean byLeft and invalid tx/tx.data without throwing', () => {
    const { replica, intents } = makeMockAccount();
    for (const badByLeft of ['false', 1, 0, null, undefined, Symbol('side'), Object.create(null)]) {
      const res = handleCreditRequest(replica, validTx(), badByLeft as boolean);
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.rejection.kind).toBe('validation');
    }
    for (const badTx of [null, undefined, {}, { type: 'credit_request', data: null }, { type: 'credit_request', data: [] }]) {
      const res = handleCreditRequest(replica, badTx as never, true);
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.rejection.kind).toBe('validation');
    }
    expect(intents.size).toBe(0);
  });

  test('rejects spoofed object requestId, Symbol, and null-proto requestId/requesterEntityId', () => {
    const { replica, intents } = makeMockAccount();
    const spoofedId = { toString: () => 'credit-0000000000000001' };
    for (const badId of [spoofedId, Symbol('id'), Object.create(null), 123, null]) {
      const res = handleCreditRequest(
        replica,
        {
          type: 'credit_request',
          data: {
            requestId: badId,
            requesterEntityId: '0x0000000000000000000000000000000000000001',
            tokenId: 1,
            amount: 100n,
          },
        } as never,
        true,
      );
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.rejection.kind).toBe('validation');
    }
    for (const badRequester of [Symbol('req'), Object.create(null), null, 1]) {
      const res = handleCreditRequest(
        replica,
        {
          type: 'credit_request',
          data: {
            requestId: 'credit-0000000000000002',
            requesterEntityId: badRequester,
            tokenId: 1,
            amount: 100n,
          },
        } as never,
        true,
      );
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.rejection.kind).toBe('validation');
    }
    expect(intents.size).toBe(0);
  });

  test('rejects NaN, string, boolean, number, > UINT256_MAX amounts and invalid tokenIds', () => {
    const { replica, intents } = makeMockAccount();
    for (const badAmount of [NaN, '100', true, 100, 0n, -5n, UINT256_MAX + 1n, Symbol('amt'), Object.create(null)]) {
      const res = handleCreditRequest(
        replica,
        {
          type: 'credit_request',
          data: {
            requestId: 'credit-0000000000000003',
            requesterEntityId: '0x0000000000000000000000000000000000000001',
            tokenId: 1,
            amount: badAmount,
          },
        } as never,
        true,
      );
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.rejection.kind).toBe('validation');
    }
    for (const badToken of [-1, NaN, 1.5, TOKENS.MAX_TOKEN_ID + 1, Symbol('tok'), Object.create(null)]) {
      const res = handleCreditRequest(
        replica,
        {
          type: 'credit_request',
          data: {
            requestId: 'credit-0000000000000004',
            requesterEntityId: '0x0000000000000000000000000000000000000001',
            tokenId: badToken,
            amount: 100n,
          },
        } as never,
        true,
      );
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.rejection.kind).toBe('validation');
    }
    expect(intents.size).toBe(0);
  });
});
