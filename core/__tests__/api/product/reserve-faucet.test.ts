import { describe, expect, test } from 'bun:test';

import type { JAdapter } from '../../../jurisdiction/adapter';
import { handleReserveFaucet, parseReserveFaucetAmount } from '../../../node/api/server/faucet/reserve';
import type { RuntimeReplica, RuntimeInput } from '../../../runtime/types';
import { safeStringify } from '../../../protocol/serialization';

const entity = (byte: string): string => `0x${byte.repeat(32)}`;
const signer = (byte: string): string => `0x${byte.repeat(20)}`;

const HUB = entity('11');
const USER = entity('22');
const HUB_SIGNER = signer('33');

const makeAdapter = (): JAdapter => ({
  mode: 'browservm',
  chainId: 31337,
  getReserves: async () => 0n,
} as unknown as JAdapter);

const makeEnv = (options: {
  activeHubProfile?: boolean;
  hubReserve?: bigint;
} = {}): RuntimeReplica => ({
  state: {
  eReplicas: new Map([
      [`${HUB}:${HUB_SIGNER}`, {
        entityId: HUB,
        signerId: HUB_SIGNER,
        entityEncPubKey: '',
        isProposer: true,
        mempool: [],
        state: {
          entityId: HUB,
          reserves: new Map([[1, options.hubReserve ?? 0n]]),
          accounts: new Map(),
          config: {
            mode: 'proposer-based',
            threshold: 1n,
            validators: [HUB_SIGNER],
            shares: { [HUB_SIGNER]: 1n },
          },
        },
      }],
    ]),
  },
  gossip: {
    getProfiles: () => options.activeHubProfile === false
      ? []
      : [{
        entityId: HUB,
        metadata: {
          isHub: true,
          board: { validators: [{ signerId: HUB_SIGNER }] },
        },
      }],
  },
} as unknown as RuntimeReplica);

const callReserveFaucet = async (options: {
  adapter?: JAdapter | null;
  activeHubEntityIds?: string[];
  amount?: string;
  env?: RuntimeReplica | null;
  tokenCatalog?: Array<{ tokenId: number; symbol: string; decimals: number }>;
  tokenId?: number | string;
  userEntityId?: string;
  validateRuntimeInputAdmission?: (env: RuntimeReplica, input: RuntimeInput) => void;
} = {}): Promise<{ response: Response; body: Record<string, unknown>; enqueued: RuntimeInput[] }> => {
  const enqueued: RuntimeInput[] = [];
  const response = await handleReserveFaucet({
    req: new Request('http://xln.local/api/faucet/reserve', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: safeStringify({
        userEntityId: options.userEntityId ?? USER,
        tokenId: options.tokenId ?? 1,
        amount: options.amount ?? '100',
      }),
    }),
    env: options.env === undefined ? makeEnv() : options.env,
    headers: { 'content-type': 'application/json' },
    relayStore: { activeHubEntityIds: options.activeHubEntityIds ?? [HUB] },
    getJAdapter: () => options.adapter === undefined ? makeAdapter() : options.adapter,
    ensureTokenCatalog: async () => options.tokenCatalog ?? [{ tokenId: 1, symbol: 'USDC', decimals: 6 }],
    validateRuntimeInputAdmission: options.validateRuntimeInputAdmission ?? (() => undefined),
    enqueueRuntimeInput: (_env, runtimeInput) => {
      enqueued.push(runtimeInput);
    },
  });
  return { response, body: await response.json(), enqueued };
};

describe('reserve faucet failures', () => {
  test('parses human amounts with trusted token decimals', () => {
    expect(parseReserveFaucetAmount('100', { tokenId: 1, decimals: 6 })).toBe(100n * 10n ** 6n);
    expect(parseReserveFaucetAmount('100', { tokenId: 2, decimals: 18 })).toBe(100n * 10n ** 18n);
    expect(() => parseReserveFaucetAmount('100', { tokenId: 9, decimals: null }))
      .toThrow('FAUCET_TOKEN_DECIMALS_INVALID:9:null');
  });

  test('rejects malformed and over-precise amounts with a typed 400 before any reserve read', async () => {
    // These reached parseUnits and surfaced as FAUCET_RESERVE_UNHANDLED_ERROR 500.
    const adapter = makeAdapter();
    adapter.getReserves = async () => {
      throw new Error('RESERVE_READ_MUST_NOT_RUN');
    };
    for (const amount of ['1e2', 'abc', '0', '1.0000001']) {
      const { response, body, enqueued } = await callReserveFaucet({
        adapter,
        amount,
        env: makeEnv({ hubReserve: 1_000n * 10n ** 6n }),
      });
      expect(response.status).toBe(400);
      expect(body.code).toBe('FAUCET_AMOUNT_INVALID');
      expect(enqueued).toHaveLength(0);
    }
    expect(parseReserveFaucetAmount('1.0000001', { tokenId: 1, decimals: 6 })).toBeNull();
  });

  test('bounds the reserve queue: a caller beyond it gets a typed retryable 429', async () => {
    // The global lock queue was unbounded while each holder waits up to ~45 s.
    let unblock!: () => void;
    const blocked = new Promise<void>(resolve => {
      unblock = resolve;
    });
    const request = (ensureTokenCatalog: () => Promise<[]>) => handleReserveFaucet({
      req: new Request('http://xln.local/api/faucet/reserve', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: safeStringify({ userEntityId: USER, tokenId: 1, amount: '1' }),
      }),
      env: makeEnv(),
      headers: { 'content-type': 'application/json' },
      relayStore: { activeHubEntityIds: [HUB] },
      getJAdapter: () => makeAdapter(),
      ensureTokenCatalog,
      validateRuntimeInputAdmission: () => undefined,
      enqueueRuntimeInput: () => undefined,
    });
    const holder = request(async () => {
      await blocked;
      return [];
    });
    const queued = Array.from({ length: 8 }, () => request(async () => []));
    const rejected = await request(async () => []);
    expect(rejected.status).toBe(429);
    expect(await rejected.json()).toMatchObject({ code: 'FAUCET_BUSY', retryable: true, reason: 'LOCK_QUEUE_FULL' });
    unblock();
    const settled = await Promise.all([holder, ...queued]);
    expect(settled.map(response => response.status)).toEqual(Array.from({ length: 9 }, () => 400));
  });

  test('reports typed transient failure when j-adapter is unavailable', async () => {
    const { response, body, enqueued } = await callReserveFaucet({ adapter: null });

    expect(response.status).toBe(503);
    expect(body.error).toBe('J-adapter not initialized');
    expect(body.code).toBe('FAUCET_J_ADAPTER_NOT_INITIALIZED');
    expect(body.category).toBe('TransientRace');
    expect(body.retryable).toBe(true);
    expect(body.fatal).toBe(false);
    expect(body.failure).toMatchObject({
      category: 'TransientRace',
      code: 'FAUCET_J_ADAPTER_NOT_INITIALIZED',
      retryable: true,
      fatal: false,
    });
    expect(enqueued).toHaveLength(0);
  });

  test('reports typed contradiction for invalid token id', async () => {
    const { response, body, enqueued } = await callReserveFaucet({ tokenId: 'not-a-number' });

    expect(response.status).toBe(400);
    expect(body.error).toBe('Invalid tokenId');
    expect(body.code).toBe('FAUCET_INVALID_TOKEN_ID');
    expect(body.category).toBe('Contradiction');
    expect(body.retryable).toBe(false);
    expect(body.fatal).toBe(true);
    expect(enqueued).toHaveLength(0);
  });

  test('rejects malformed entity ids before touching reserves or the Runtime mempool', async () => {
    const adapter = makeAdapter();
    adapter.getReserves = async () => {
      throw new Error('RESERVE_READ_MUST_NOT_RUN');
    };
    const { response, body, enqueued } = await callReserveFaucet({
      adapter,
      userEntityId: 'not-an-entity-id',
    });

    expect(response.status).toBe(400);
    expect(body.code).toBe('FAUCET_USER_ENTITY_ID_INVALID');
    expect(enqueued).toHaveLength(0);
  });

  test('rejects fractional and unsafe token ids before reading state', async () => {
    for (const tokenId of [1.5, Number.MAX_SAFE_INTEGER + 1, -1]) {
      const { response, body, enqueued } = await callReserveFaucet({ tokenId });
      expect(response.status).toBe(400);
      expect(body.code).toBe('FAUCET_INVALID_TOKEN_ID');
      expect(enqueued).toHaveLength(0);
    }
  });

  test('reports typed transient failure when no faucet hub is visible', async () => {
    const { response, body, enqueued } = await callReserveFaucet({
      activeHubEntityIds: [],
      env: makeEnv({ activeHubProfile: false }),
    });

    expect(response.status).toBe(503);
    expect(body.error).toBe('No faucet hub available');
    expect(body.code).toBe('FAUCET_HUBS_EMPTY');
    expect(body.category).toBe('TransientRace');
    expect(body.retryable).toBe(true);
    expect(body.fatal).toBe(false);
    expect(body.activeHubEntityIds).toEqual([]);
    expect(enqueued).toHaveLength(0);
  });

  test('reports typed expected-empty failure when hub reserves are insufficient', async () => {
    const { response, body, enqueued } = await callReserveFaucet({
      env: makeEnv({ hubReserve: 99n * 10n ** 6n }),
      tokenCatalog: [{ tokenId: 1, symbol: 'USDC', decimals: 6 }],
    });

    expect(response.status).toBe(409);
    expect(body.error).toBe('Hub has insufficient reserves for token 1');
    expect(body.code).toBe('FAUCET_HUB_INSUFFICIENT_RESERVES');
    expect(body.category).toBe('ExpectedEmpty');
    expect(body.retryable).toBe(false);
    expect(body.fatal).toBe(false);
    expect(body.have).toBe((99n * 10n ** 6n).toString());
    expect(body.need).toBe((100n * 10n ** 6n).toString());
    expect(enqueued).toHaveLength(0);
  });

  test('never substitutes zero when the authoritative reserve read fails', async () => {
    const adapter = makeAdapter();
    adapter.getReserves = async () => {
      throw new Error('RPC_READ_FAILED');
    };
    const { response, body, enqueued } = await callReserveFaucet({
      adapter,
      env: makeEnv({ hubReserve: 1_000n * 10n ** 6n }),
    });

    expect(response.status).toBe(500);
    expect(body.code).toBe('FAUCET_RESERVE_UNHANDLED_ERROR');
    expect(body.error).toBe('RPC_READ_FAILED');
    expect(enqueued).toHaveLength(0);
  });

  test('routes reserve faucet by explicit jurisdiction and rejects an unknown jurisdiction', async () => {
    const TRON_HUB = entity('aa');
    const tronAdapter = { ...makeAdapter(), chainId: 728126428, getReserves: async () => 50_000_000n } as unknown as JAdapter;
    const baseEnv = makeEnv();
    baseEnv.state.eReplicas.set(`${TRON_HUB}:${HUB_SIGNER}`, {
      entityId: TRON_HUB,
      signerId: HUB_SIGNER,
      entityEncPubKey: '',
      isProposer: true,
      mempool: [],
      state: {
        entityId: TRON_HUB,
        reserves: new Map([[1, 10n]]),
        accounts: new Map(),
        config: { mode: 'proposer-based', threshold: 1n, validators: [HUB_SIGNER], shares: { [HUB_SIGNER]: 1n } },
      },
    } as never);
    const profiles = baseEnv.gossip!.getProfiles!();
    baseEnv.gossip!.getProfiles = () => [
      ...profiles,
      { entityId: TRON_HUB, metadata: { isHub: true, board: { validators: [{ signerId: HUB_SIGNER }] } } } as never,
    ];
    const callWithJurisdiction = async (jurisdiction: unknown) => {
      const response = await handleReserveFaucet({
        req: new Request('http://xln.local/api/faucet/reserve', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: safeStringify({ userEntityId: USER, tokenId: 1, amount: '100', jurisdiction }),
        }),
        env: baseEnv,
        headers: { 'content-type': 'application/json' },
        relayStore: { activeHubEntityIds: [HUB] },
        getJAdapter: () => makeAdapter(),
        ensureTokenCatalog: async () => [{ tokenId: 1, symbol: 'USDC', decimals: 6 }],
        resolveJurisdiction: name => name.toLowerCase() === 'tron'
          ? { adapter: tronAdapter, activeHubEntityIds: [TRON_HUB], ensureTokenCatalog: async () => [{ tokenId: 1, symbol: 'USDC', decimals: 6 }] }
          : null,
        validateRuntimeInputAdmission: () => undefined,
        enqueueRuntimeInput: () => undefined,
      });
      return { response, body: await response.json() as Record<string, unknown> };
    };

    const unknown = await callWithJurisdiction('Sepolia');
    expect(unknown.response.status).toBe(400);
    expect(unknown.body.code).toBe('FAUCET_JURISDICTION_UNKNOWN');

    const empty = await callWithJurisdiction('  ');
    expect(empty.response.status).toBe(400);
    expect(empty.body.code).toBe('FAUCET_JURISDICTION_INVALID');

    const routed = await callWithJurisdiction('Tron');
    expect(routed.response.status).toBe(409);
    expect(routed.body.code).toBe('FAUCET_HUB_INSUFFICIENT_RESERVES');
  });

  test('honors a valid idempotency-key header and rejects malformed ones', async () => {
    const bad = await handleReserveFaucet({
      req: new Request('http://xln.local/api/faucet/reserve', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'idempotency-key': 'bad space key' },
        body: safeStringify({ userEntityId: USER, tokenId: 1, amount: '10' }),
      }),
      env: makeEnv(),
      headers: { 'content-type': 'application/json' },
      relayStore: { activeHubEntityIds: [HUB] },
      getJAdapter: () => makeAdapter(),
      ensureTokenCatalog: async () => [{ tokenId: 1, symbol: 'USDC', decimals: 6 }],
      validateRuntimeInputAdmission: () => undefined,
      enqueueRuntimeInput: () => undefined,
    });
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { code: string }).code).toBe('FAUCET_IDEMPOTENCY_KEY_INVALID');
  });
});
