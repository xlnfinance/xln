import { describe, expect, test } from 'bun:test';
import { ethers, getIndexedAccountPath, HDNodeWallet, Mnemonic } from 'ethers';
import { safeStringify } from '../../../protocol/serialization';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { deriveSignerKeySync } from '../../../account/crypto';
import { createExternalWalletApi, type ExternalWalletApiContext } from '../../../node/api/public/external-wallet-api';
import { provisionFaucetWalletFunding, withFaucetWalletLock } from '../../../node/api/public/external-wallet/faucet-wallet';
import {
  MAX_WALLET_SNAPSHOT_BODY_BYTES,
  MAX_WALLET_SNAPSHOT_TOKEN_ADDRESSES,
} from '../../../node/api/public/external-wallet/http';
import { createXlnJsonRpcProvider } from '../../../jurisdiction/adapter';
import type { JAdapter, JTokenInfo } from '../../../jurisdiction/adapter/types';

const anvilDevKey = (index: number): string =>
  HDNodeWallet.fromMnemonic(Mnemonic.fromPhrase('test test test test test test test test test test test junk'),
    getIndexedAccountPath(index)).privateKey;
const OPERATOR_DEV_KEY = anvilDevKey(0);
const FUNDER_DEV_KEY = anvilDevKey(9);
const USER_ADDRESS = new ethers.Wallet(`0x${'22'.repeat(32)}`).address;
const USDC_ADDRESS = '0x1111111111111111111111111111111111111111';

const makeFaucetRequest = (): Request =>
  new Request('http://localhost/api/faucet/erc20', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      userAddress: USER_ADDRESS,
      tokenSymbol: 'USDC',
      amount: '1',
    }),
  });

const makeBrowserVmAdapter = (provider: ethers.JsonRpcProvider): JAdapter =>
  ({
    mode: 'browservm',
    chainId: 31337,
    provider,
    signer: new ethers.Wallet(`0x${'11'.repeat(32)}`, provider),
    addresses: {
      account: '0x0000000000000000000000000000000000000001',
      depository: '0x0000000000000000000000000000000000000002',
      entityRegistry: '0x0000000000000000000000000000000000000003',
      clauseEvaluator: '0x0000000000000000000000000000000000000004',
    },
  }) as unknown as JAdapter;

const makeTestProvider = (): ethers.JsonRpcProvider => createXlnJsonRpcProvider('http://127.0.0.1:0', 31337);

const makeContext = (
  adapter: JAdapter,
  fundBrowserVmWallet: ExternalWalletApiContext['fundBrowserVmWallet'],
): ExternalWalletApiContext => ({
  getJAdapter: () => adapter,
  getRuntimeId: () => 'runtime-test',
  getTokenCatalog: async () => [
    {
      tokenId: 1,
      symbol: 'USDC',
      name: 'USD Coin',
      address: USDC_ADDRESS,
      decimals: 6,
      tokenType: 0,
      externalTokenId: 0n,
    },
  ],
  jsonHeaders: { 'content-type': 'application/json' },
  faucetSeed: 'external-wallet-api-test-seed',
  faucetSignerLabel: 'faucet-1',
  devChainFaucetFunderKey: null,
  faucetWalletEthTarget: 1n,
  faucetTokenTargetUnits: 1n,
  emitDebugEvent: () => {},
  fundBrowserVmWallet,
});

const createBlockingFaucetFund = () => {
  let active = 0;
  let maxActive = 0;
  let calls = 0;
  let resolveFirstStarted: (() => void) | null = null;
  let releaseFirst: (() => void) | null = null;
  const firstStarted = new Promise<void>(resolve => {
    resolveFirstStarted = resolve;
  });
  const firstRelease = new Promise<void>(resolve => {
    releaseFirst = resolve;
  });

  const fundBrowserVmWallet: ExternalWalletApiContext['fundBrowserVmWallet'] = async () => {
    calls += 1;
    active += 1;
    maxActive = Math.max(maxActive, active);
    try {
      if (calls === 1) {
        resolveFirstStarted?.();
        await firstRelease;
      }
      return true;
    } finally {
      active -= 1;
    }
  };

  return {
    fundBrowserVmWallet,
    firstStarted,
    releaseFirst: () => releaseFirst?.(),
    calls: () => calls,
    maxActive: () => maxActive,
  };
};

describe('external wallet API faucet transaction gate', () => {
  test('routes the token catalog and BrowserVM funding to the requested jurisdiction', async () => {
    const provider = makeTestProvider();
    const adapter = makeBrowserVmAdapter(provider);
    const selected: Array<string | undefined> = [];
    const funded: JAdapter[] = [];
    try {
      const context = makeContext(adapter, async (_address, _amount, _symbol, target) => {
        funded.push(target);
        return true;
      });
      const catalog = context.getTokenCatalog;
      context.getTokenCatalog = async (_entity, jurisdiction) => {
        selected.push(jurisdiction);
        return catalog();
      };
      context.getJAdapter = (_entity, jurisdiction) => {
        selected.push(jurisdiction);
        return jurisdiction === 'Tron' ? adapter : null;
      };
      const response = await createExternalWalletApi(context).handleErc20Faucet(new Request('http://localhost/api/faucet/erc20', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: safeStringify({ userAddress: USER_ADDRESS, tokenSymbol: 'USDC', amount: '1', jurisdiction: 'Tron' }),
      }));
      expect(response.status).toBe(200);
      expect(selected).toEqual(['Tron', 'Tron']);
      expect(funded).toEqual([adapter]);
      selected.length = 0;
      await createExternalWalletApi(context).provisionFaucetWallet('Tron');
      expect(selected).toEqual(['Tron', 'Tron']);
      expect(funded).toEqual([adapter, adapter]);
    } finally {
      provider.destroy();
    }
  });

  test('a malformed faucet amount or field is a typed 400, not a 500', async () => {
    const provider = makeTestProvider();
    try {
      const api = createExternalWalletApi(makeContext(makeBrowserVmAdapter(provider), async () => true));
      const post = (path: string, body: Record<string, unknown>) => new Request(`http://localhost${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: safeStringify(body),
      });
      for (const [response, code] of [
        // USDC has 6 decimals; parseUnits threw on the seventh.
        [await api.handleErc20Faucet(post('/api/faucet/erc20', { userAddress: USER_ADDRESS, amount: '1.0000001' })), 'FAUCET_AMOUNT_INVALID'],
        [await api.handleErc20Faucet(post('/api/faucet/erc20', { userAddress: USER_ADDRESS, amount: '1e3' })), 'FAUCET_AMOUNT_INVALID'],
        [await api.handleGasFaucet(post('/api/faucet/gas', { userAddress: USER_ADDRESS, amount: '-1' })), 'FAUCET_AMOUNT_INVALID'],
        [await api.handleErc20Faucet(post('/api/faucet/erc20', { userAddress: USER_ADDRESS, extra: 1 })), 'FAUCET_BODY_FIELDS_INVALID'],
      ] as const) {
        expect(response.status).toBe(400);
        expect(((await response.json()) as { code?: string }).code).toBe(code);
      }
    } finally {
      provider.destroy();
    }
  });

  test('returns the full asynchronous faucet failure and releases the wallet lock', async () => {
    const provider = makeTestProvider();
    const adapter = makeBrowserVmAdapter(provider);
    try {
      const api = createExternalWalletApi(makeContext(adapter, async () => {
        throw new Error('FAUCET_WALLET_ETH_UNDERFUNDED current=0 required=120000000000000000');
      }));
      for (let attempt = 0; attempt < 2; attempt++) {
        const response = await api.handleErc20Faucet(makeFaucetRequest());
        expect(response.status).toBe(500);
        expect(await response.json()).toEqual({
          error: 'FAUCET_WALLET_ETH_UNDERFUNDED current=0 required=120000000000000000',
        });
      }
    } finally {
      provider.destroy();
    }
  });

  const makeDevChainFaucetAdapter = (signerAddress: string) => {
    const rpcCalls: Array<{ method: string; params: unknown[] }> = [];
    const transfers: Array<{ funder: string; to: string; amount: bigint }> = [];
    const provider = {
      getBalance: async () => 0n,
      send: async (method: string, params: unknown[]) => {
        rpcCalls.push({ method, params });
        return null;
      },
    } as unknown as ethers.Provider;
    const adapter = {
      mode: 'rpc',
      chainId: 31337,
      provider,
      signer: {
        getAddress: async () => signerAddress,
        sendTransaction: async () => {
          throw new Error('DEV_CHAIN_ADMIN_NONCE_MUST_NOT_BYPASS_SEQUENCER');
        },
      },
      transferNative: async (signerPrivateKey: Uint8Array, to: string, amount: bigint) => {
        transfers.push({ funder: new ethers.Wallet(ethers.hexlify(signerPrivateKey)).address, to, amount });
        return `0x${'ab'.repeat(32)}`;
      },
    } as unknown as JAdapter;
    return { adapter, rpcCalls, transfers };
  };

  test('funds a dev-chain faucet from its reserved funder, never the operator nonce or a hot state write', async () => {
    const operator = new ethers.Wallet(OPERATOR_DEV_KEY).address;
    const { adapter, rpcCalls, transfers } = makeDevChainFaucetAdapter(operator);
    const context = { ...makeContext(adapter, async () => false), devChainFaucetFunderKey: FUNDER_DEV_KEY };

    await provisionFaucetWalletFunding(context, adapter, [], {
      ensureEth: true,
      ensureTokens: false,
    });

    const faucetAddress = new ethers.Wallet(
      ethers.hexlify(deriveSignerKeySync(context.faucetSeed, context.faucetSignerLabel)),
    ).address;
    expect(rpcCalls).toEqual([]);
    expect(transfers).toEqual([{ funder: new ethers.Wallet(FUNDER_DEV_KEY).address, to: faucetAddress, amount: 1n }]);
  });

  test('refuses dev-chain faucet funding from the operator EOA or without a reserved funder', async () => {
    const operator = new ethers.Wallet(OPERATOR_DEV_KEY).address;
    const { adapter, rpcCalls, transfers } = makeDevChainFaucetAdapter(operator);
    const base = makeContext(adapter, async () => false);
    const options = { ensureEth: true, ensureTokens: false };

    await expect(provisionFaucetWalletFunding({ ...base, devChainFaucetFunderKey: OPERATOR_DEV_KEY }, adapter, [], options))
      .rejects.toThrow('DEV_CHAIN_FAUCET_FUNDER_IS_OPERATOR:chainId=31337');
    await expect(provisionFaucetWalletFunding(base, adapter, [], options))
      .rejects.toThrow('DEV_CHAIN_FAUCET_FUNDER_UNAVAILABLE:chainId=31337');
    expect(rpcCalls).toEqual([]);
    expect(transfers).toEqual([]);
  });

  test('a company that lists its shares cannot stop a Hub faucet from starting', async () => {
    const called: string[] = [];
    const provider = {
      getBalance: async () => 1n,
      call: async ({ to, data }: { to: string; data: string }) => {
        called.push(to);
        if (to !== USDC_ADDRESS) throw new Error(`SHARE_CONTRACT_HAS_NO_ERC20_BALANCE:${data.slice(0, 10)}`);
        return ethers.toBeHex(10n ** 6n, 32);
      },
      resolveName: async (name: string) => name,
    } as unknown as ethers.Provider;
    const adapter = { mode: 'rpc', chainId: 31337, provider } as unknown as JAdapter;
    const context = makeContext(adapter, async () => false);
    const shares: JTokenInfo = {
      tokenId: 4, symbol: 'CONTROL-7', name: 'Control shares', address: `0x${'33'.repeat(20)}`,
      decimals: 0, tokenType: 2, externalTokenId: 7n,
    };
    const tokens = [...await context.getTokenCatalog(), shares];

    await provisionFaucetWalletFunding(context, adapter, tokens, { ensureEth: true, ensureTokens: true });
    expect(called).toEqual([USDC_ADDRESS]);

    const api = createExternalWalletApi({ ...context, getTokenCatalog: async () => tokens });
    const response = await api.handleErc20Faucet(new Request('http://localhost/api/faucet/erc20', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: safeStringify({ userAddress: USER_ADDRESS, tokenSymbol: 'CONTROL-7', amount: '1' }),
    }));
    expect(response.status).toBe(404);
    expect(called).toEqual([USDC_ADDRESS]);
  });

  test('BrowserVM faucet targets only the requested token in its trusted raw units', async () => {
    const provider = makeTestProvider();
    const adapter = makeBrowserVmAdapter(provider);
    const calls: Array<{ address: string; amount: bigint; tokenSymbol?: string }> = [];
    try {
      const api = createExternalWalletApi(
        makeContext(adapter, async (address, amount, tokenSymbol) => {
          calls.push({ address, amount, ...(tokenSymbol ? { tokenSymbol } : {}) });
          return true;
        }),
      );
      const response = await api.handleErc20Faucet(makeFaucetRequest());
      expect(response.status).toBe(200);
      expect(calls).toEqual([
        {
          address: USER_ADDRESS,
          amount: 10n ** 6n,
          tokenSymbol: 'USDC',
        },
      ]);
    } finally {
      provider.destroy();
    }
  });

  test('the faucet tops up gas before the token transfer and provisions ETH before tokens', () => {
    const source = [
      'core/node/api/public/external-wallet-api.ts',
      'core/node/api/public/external-wallet/http.ts',
      'core/node/api/public/external-wallet/faucet-wallet.ts',
      'core/node/api/public/external-wallet/faucet-handlers.ts',
      'core/node/api/public/external-wallet/snapshot-handler.ts',
      'core/node/api/public/external-wallet/tokens-handler.ts',
    ]
      .map(file => readFileSync(join(process.cwd(), file), 'utf8'))
      .join('\n');
    expect(source).toContain("waitForFaucetTx(transferTx, 'user-token-transfer'");
    expect(source).toContain("waitForFaucetTx(topupTx, 'user-gas-topup'");
    expect(source.indexOf("externalWalletLog.debug('faucet.erc20.gas_topup_tx'")).toBeLessThan(
      source.indexOf("waitForFaucetTx(transferTx, 'user-token-transfer'"),
    );
    expect(source.indexOf('if (options.ensureEth) await provisionEthBalance')).toBeLessThan(
      source.indexOf('if (options.ensureTokens) {'),
    );
  });

  test('serializes faucet funding across API instances sharing one faucet signer', async () => {
    const provider = makeTestProvider();
    const adapter = makeBrowserVmAdapter(provider);
    const blockingFund = createBlockingFaucetFund();

    try {
      const apiA = createExternalWalletApi(makeContext(adapter, blockingFund.fundBrowserVmWallet));
      const apiB = createExternalWalletApi(makeContext(adapter, blockingFund.fundBrowserVmWallet));

      const first = apiA.handleErc20Faucet(makeFaucetRequest());
      await blockingFund.firstStarted;
      const second = apiB.handleErc20Faucet(makeFaucetRequest());
      await new Promise(resolve => setTimeout(resolve, 0));

      expect(blockingFund.calls()).toBe(1);
      expect(blockingFund.maxActive()).toBe(1);

      blockingFund.releaseFirst();
      const responses = await Promise.all([first, second]);
      expect(responses.map(response => response.status)).toEqual([200, 200]);
      expect(blockingFund.calls()).toBe(2);
      expect(blockingFund.maxActive()).toBe(1);
    } finally {
      provider.destroy();
    }
  });

  test('bounds the faucet wallet queue: a caller beyond it gets a typed retryable 429', async () => {
    // The per-wallet lock queue was unbounded with no acquire deadline.
    const provider = makeTestProvider();
    const adapter = makeBrowserVmAdapter(provider);
    const blockingFund = createBlockingFaucetFund();
    try {
      const api = createExternalWalletApi(makeContext(adapter, blockingFund.fundBrowserVmWallet));
      const holder = api.handleErc20Faucet(makeFaucetRequest());
      await blockingFund.firstStarted;
      const queued = Array.from({ length: 16 }, () => api.handleErc20Faucet(makeFaucetRequest()));
      await new Promise(resolve => setTimeout(resolve, 10));
      const rejected = await api.handleErc20Faucet(makeFaucetRequest());
      expect(rejected.status).toBe(429);
      expect(await rejected.json()).toEqual({
        error: 'Faucet is busy; retry later',
        code: 'FAUCET_BUSY',
        reason: 'LOCK_QUEUE_FULL',
        retryable: true,
      });
      blockingFund.releaseFirst();
      const settled = await Promise.all([holder, ...queued]);
      expect(settled.every(response => response.status === 200)).toBe(true);
      expect(blockingFund.maxActive()).toBe(1);
    } finally {
      provider.destroy();
    }
  });

  test('low-fee public gas faucet reaches a bounded receipt wait with its funded gas budget', async () => {
    // `await tx.wait()` had no timeout while holding the per-wallet lock, so a
    // dropped transaction blocked every later faucet request forever. A fixed
    // 0.01 ETH buffer also rejected a funded public testnet faucet at low fees.
    const txHash = `0x${'ab'.repeat(32)}`;
    const waitTimeouts: unknown[] = [];
    const provider = {
      getBalance: async () => ethers.parseEther('0.0001'),
      getNetwork: async () => new ethers.Network('faucet-test', 31337n),
      getTransactionCount: async () => 0,
      estimateGas: async () => 21_000n,
      getFeeData: async () => new ethers.FeeData(null, 1n, 1n),
      broadcastTransaction: async () => ({
        hash: txHash,
        wait: async (_confirms?: number, timeout?: number) => {
          waitTimeouts.push(timeout);
          throw Object.assign(new Error('wait for transaction timeout'), { code: 'TIMEOUT' });
        },
      }),
    } as unknown as ethers.Provider;
    const adapter = { mode: 'rpc', chainId: 31337, provider, signer: {} } as unknown as JAdapter;
    const api = createExternalWalletApi(makeContext(adapter, async () => false));
    const gasRequest = () => new Request('http://localhost/api/faucet/gas', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: safeStringify({ userAddress: USER_ADDRESS, amount: '0.00001' }),
    });

    for (let attempt = 0; attempt < 2; attempt++) {
      // The second attempt proves the timed-out holder released the lock.
      const response = await api.handleGasFaucet(gasRequest());
      expect(response.status).toBe(504);
      expect(await response.json()).toMatchObject({ code: 'FAUCET_TX_PENDING', txHash, retryable: true });
    }
    expect(waitTimeouts).toHaveLength(2);
    expect(waitTimeouts.every(timeout => Number.isSafeInteger(timeout) && Number(timeout) > 0)).toBe(true);
  });

  test('serializes startup provision and user faucet through the same gate', async () => {
    const provider = makeTestProvider();
    const adapter = makeBrowserVmAdapter(provider);
    const blockingFund = createBlockingFaucetFund();

    try {
      const provisionApi = createExternalWalletApi(makeContext(adapter, blockingFund.fundBrowserVmWallet));
      const userApi = createExternalWalletApi(makeContext(adapter, blockingFund.fundBrowserVmWallet));

      const provision = provisionApi.provisionFaucetWallet();
      await blockingFund.firstStarted;
      const userFunding = userApi.handleErc20Faucet(makeFaucetRequest());
      await new Promise(resolve => setTimeout(resolve, 0));

      expect(blockingFund.calls()).toBe(1);
      expect(blockingFund.maxActive()).toBe(1);

      blockingFund.releaseFirst();
      const [, response] = await Promise.all([provision, userFunding]);
      expect(response.status).toBe(200);
      expect(blockingFund.calls()).toBe(2);
      expect(blockingFund.maxActive()).toBe(1);
    } finally {
      provider.destroy();
    }
  });

  test('wallet snapshot endpoint stays read-only and does not mutate the canonical J-prefix', async () => {
    const provider = makeTestProvider();
    Object.assign(provider, {
      getBlockNumber: async () => 77,
      getBlock: async (blockTag: number) => {
        expect(blockTag).toBe(76);
        return { hash: `0x${'76'.repeat(32)}` };
      },
    });
    const adapter = {
      ...makeBrowserVmAdapter(provider),
      getFinalityDepth: () => 1,
      readWalletSnapshot: async (request: {
        owner: string;
        tokenAddresses: string[];
        allowances?: Array<{ tokenAddress: string; spender: string }>;
        blockTag?: number | string;
      }) => {
        expect(request.owner).toBe(USER_ADDRESS.toLowerCase());
        expect(request.tokenAddresses).toEqual(['0x1111111111111111111111111111111111111111']);
        expect(request.allowances).toEqual([
          {
            tokenAddress: '0x1111111111111111111111111111111111111111',
            spender: '0x0000000000000000000000000000000000000002',
          },
        ]);
        expect(request.blockTag).toBe(76);
        return {
          nativeBalance: 5n,
          tokenBalances: [9n],
          allowances: [7n],
        };
      },
    } as unknown as JAdapter;
    const api = createExternalWalletApi({
      ...makeContext(adapter, async () => false),
      getTokenCatalog: async () => [
        {
          symbol: 'USDC',
          address: '0x1111111111111111111111111111111111111111',
          decimals: 18,
          tokenId: 3,
          tokenType: 0,
        },
      ],
    });

    try {
      const response = await api.handleWalletSnapshot(
        new Request('http://localhost/api/external-wallet/snapshot', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            entityId: `0x${'44'.repeat(32)}`,
            owner: USER_ADDRESS,
            allowances: [
              {
                tokenAddress: '0x1111111111111111111111111111111111111111',
                spender: '0x0000000000000000000000000000000000000002',
              },
            ],
          }),
        }),
      );
      const body = (await response.json()) as {
        success?: boolean;
        tokenBalances?: Array<{ balance?: string }>;
        sourceHeight?: number;
        sourceHash?: string;
        finalityDepth?: number;
      };
      expect(response.status).toBe(200);
      expect(body.success).toBe(true);
      expect(body.tokenBalances?.[0]?.balance).toBe('9');
      expect(body.sourceHeight).toBe(76);
      expect(body.sourceHash).toBe(`0x${'76'.repeat(32)}`);
      expect(body.finalityDepth).toBe(1);
    } finally {
      provider.destroy();
    }
  });

  test('wallet snapshot endpoint rejects incomplete adapter snapshots instead of zero-filling', async () => {
    const provider = makeTestProvider();
    Object.assign(provider, {
      getBlockNumber: async () => 88,
      getBlock: async () => ({ hash: `0x${'88'.repeat(32)}` }),
    });
    const makeApi = (snapshot: { nativeBalance: bigint | null; tokenBalances: bigint[]; allowances: bigint[] }) => {
      const adapter = {
        ...makeBrowserVmAdapter(provider),
        readWalletSnapshot: async () => snapshot,
      } as unknown as JAdapter;
      return createExternalWalletApi({
        ...makeContext(adapter, async () => false),
        getTokenCatalog: async () => [
          {
            symbol: 'USDC',
            address: '0x1111111111111111111111111111111111111111',
            decimals: 18,
            tokenId: 3,
            tokenType: 0,
          },
        ],
      });
    };
    const request = () =>
      new Request('http://localhost/api/external-wallet/snapshot', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          entityId: `0x${'44'.repeat(32)}`,
          owner: USER_ADDRESS,
          allowances: [
            {
              tokenAddress: '0x1111111111111111111111111111111111111111',
              spender: '0x0000000000000000000000000000000000000002',
            },
          ],
        }),
      });

    try {
      const shortArrayResponse = await makeApi({
        nativeBalance: 5n,
        tokenBalances: [],
        allowances: [7n],
      }).handleWalletSnapshot(request());
      const shortArrayBody = (await shortArrayResponse.json()) as { error?: string };
      expect(shortArrayResponse.status).toBe(500);
      expect(shortArrayBody.error).toContain('EXTERNAL_WALLET_SNAPSHOT_FIELD_COUNT_MISMATCH:tokenBalances');

      const missingNativeResponse = await makeApi({
        nativeBalance: null,
        tokenBalances: [9n],
        allowances: [7n],
      }).handleWalletSnapshot(request());
      const missingNativeBody = (await missingNativeResponse.json()) as { error?: string };
      expect(missingNativeResponse.status).toBe(500);
      expect(missingNativeBody.error).toContain('EXTERNAL_WALLET_SNAPSHOT_FIELD_MISSING:nativeBalance');
    } finally {
      provider.destroy();
    }
  });

  test('wallet snapshot endpoint returns structured token errors without applying fake zero balances', async () => {
    const provider = makeTestProvider();
    Object.assign(provider, {
      getBlockNumber: async () => 99,
      getBlock: async () => ({ hash: `0x${'99'.repeat(32)}` }),
    });
    const badToken = '0x2222222222222222222222222222222222222222';
    const adapter = {
      ...makeBrowserVmAdapter(provider),
      readWalletSnapshot: async () => ({
        nativeBalance: 5n,
        tokenBalances: [9n, 0n],
        allowances: [],
        tokenErrors: [
          {
            tokenAddress: badToken,
            error: 'EXTERNAL_WALLET_SNAPSHOT_RPC_INVALID_BIGINT:balance',
          },
        ],
      }),
    } as unknown as JAdapter;
    const api = createExternalWalletApi({
      ...makeContext(adapter, async () => false),
      getTokenCatalog: async () => [
        {
          symbol: 'USDC',
          address: '0x1111111111111111111111111111111111111111',
          decimals: 18,
          tokenId: 3,
          tokenType: 0,
        },
        {
          symbol: 'BAD',
          address: badToken,
          decimals: 18,
          tokenId: 4,
          tokenType: 0,
        },
      ],
    });

    try {
      const response = await api.handleWalletSnapshot(
        new Request('http://localhost/api/external-wallet/snapshot', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            entityId: `0x${'44'.repeat(32)}`,
            owner: USER_ADDRESS,
          }),
        }),
      );
      const body = (await response.json()) as {
        success?: boolean;
        tokenBalances?: Array<{ tokenAddress?: string; balance?: string; error?: string }>;
        tokenErrors?: Array<{ tokenAddress?: string; error?: string }>;
      };
      expect(response.status).toBe(200);
      expect(body.success).toBe(true);
      expect(body.tokenErrors?.[0]?.tokenAddress).toBe(badToken);
      expect(body.tokenBalances?.find(entry => entry.tokenAddress === badToken)?.error).toContain(
        'EXTERNAL_WALLET_SNAPSHOT_RPC_INVALID_BIGINT',
      );
    } finally {
      provider.destroy();
    }
  });
});

describe('external wallet snapshot admission bounds', () => {
  const entityId = `0x${'44'.repeat(32)}`;
  const addressFor = (value: number): string => `0x${value.toString(16).padStart(40, '0')}`;
  const rawRequest = (body: BodyInit, headers: Record<string, string> = {}): Request =>
    new Request('http://localhost/api/external-wallet/snapshot', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body,
    });
  const request = (body: Record<string, unknown>, headers: Record<string, string> = {}): Request =>
    rawRequest(JSON.stringify(body), headers);

  const makeApi = (tokenCatalog: Array<{
    tokenId: number;
    symbol: string;
    name: string;
    address: string;
    decimals: number;
  }> = []) => {
    const calls = { catalog: 0, source: 0, snapshot: 0 };
    const adapter = {
      mode: 'rpc',
      chainId: 31337,
      provider: {
        getBlock: async () => {
          calls.source += 1;
          return { hash: `0x${'55'.repeat(32)}` };
        },
      },
      getCurrentBlockNumber: async () => 55,
      getFinalityDepth: () => 0,
      readWalletSnapshot: async (input: { tokenAddresses: string[]; allowances: unknown[] }) => {
        calls.snapshot += 1;
        return {
          nativeBalance: 1n,
          tokenBalances: input.tokenAddresses.map(() => 2n),
          allowances: input.allowances.map(() => 3n),
        };
      },
    } as unknown as JAdapter;
    const api = createExternalWalletApi({
      ...makeContext(adapter, async () => false),
      getTokenCatalog: async () => {
        calls.catalog += 1;
        return tokenCatalog;
      },
    });
    return { api, calls };
  };

  test('accepts the exact 128 token and allowance boundary', async () => {
    const { api, calls } = makeApi();
    const tokenAddresses = Array.from(
      { length: MAX_WALLET_SNAPSHOT_TOKEN_ADDRESSES },
      (_, index) => addressFor(index + 1),
    );
    const allowances = tokenAddresses.map((tokenAddress, index) => ({
      tokenAddress,
      spender: addressFor(index + 1_000),
    }));
    const response = await api.handleWalletSnapshot(request({
      entityId,
      owner: USER_ADDRESS,
      tokenAddresses,
      allowances,
    }));

    expect(response.status).toBe(200);
    expect(calls).toEqual({ catalog: 1, source: 1, snapshot: 1 });
  });

  test('accepts an exact 32 KiB streamed JSON body', async () => {
    const { api, calls } = makeApi();
    const prefix = `{"entityId":"${entityId}","owner":"${USER_ADDRESS}","padding":"`;
    const suffix = '"}';
    const fixedBytes = new TextEncoder().encode(prefix + suffix).byteLength;
    const body = `${prefix}${'x'.repeat(MAX_WALLET_SNAPSHOT_BODY_BYTES - fixedBytes)}${suffix}`;

    expect(new TextEncoder().encode(body).byteLength).toBe(MAX_WALLET_SNAPSHOT_BODY_BYTES);
    const response = await api.handleWalletSnapshot(rawRequest(body));
    expect(response.status).toBe(200);
    expect(calls).toEqual({ catalog: 1, source: 1, snapshot: 1 });
  });

  test('rejects raw cardinality overflow before catalog or RPC work', async () => {
    const { api, calls } = makeApi();
    const overflow = Array.from(
      { length: MAX_WALLET_SNAPSHOT_TOKEN_ADDRESSES + 1 },
      (_, index) => addressFor(index + 1),
    );
    const tokens = await api.handleWalletSnapshot(request({
      entityId,
      owner: USER_ADDRESS,
      tokenAddresses: overflow,
    }));
    const allowances = await api.handleWalletSnapshot(request({
      entityId,
      owner: USER_ADDRESS,
      allowances: overflow.map((tokenAddress, index) => ({
        tokenAddress,
        spender: addressFor(index + 1_000),
      })),
    }));

    expect(tokens.status).toBe(413);
    expect(allowances.status).toBe(413);
    expect(calls).toEqual({ catalog: 0, source: 0, snapshot: 0 });
  });

  test('rejects malformed and duplicate addresses instead of silently filtering', async () => {
    const { api, calls } = makeApi();
    const address = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const duplicate = ethers.getAddress(address);
    const responses = await Promise.all([
      api.handleWalletSnapshot(request({ entityId, owner: USER_ADDRESS, tokenAddresses: ['invalid'] })),
      api.handleWalletSnapshot(request({ entityId, owner: USER_ADDRESS, tokenAddresses: [address, duplicate] })),
      api.handleWalletSnapshot(request({ entityId, owner: USER_ADDRESS, allowances: [{ tokenAddress: address }] })),
      api.handleWalletSnapshot(request({
        entityId,
        owner: USER_ADDRESS,
        allowances: [
          { tokenAddress: address, spender: USER_ADDRESS },
          { tokenAddress: duplicate, spender: USER_ADDRESS.toLowerCase() },
        ],
      })),
    ]);

    expect(responses.map(response => response.status)).toEqual([400, 400, 400, 400]);
    expect(calls).toEqual({ catalog: 0, source: 0, snapshot: 0 });
  });

  test('rejects malformed UTF-8 without rewriting request bytes', async () => {
    const { api, calls } = makeApi();
    const encoder = new TextEncoder();
    const body = new Blob([
      encoder.encode(`{"entityId":"${entityId}","owner":"${USER_ADDRESS}","padding":"`),
      new Uint8Array([0xff]),
      encoder.encode('"}'),
    ]);
    const response = await api.handleWalletSnapshot(rawRequest(body));
    const payload = (await response.json()) as { code?: string };

    expect(response.status).toBe(400);
    expect(payload.code).toBe('EXTERNAL_WALLET_SNAPSHOT_JSON_INVALID');
    expect(calls).toEqual({ catalog: 0, source: 0, snapshot: 0 });
  });

  test('rejects declared and streamed body overflow before downstream work', async () => {
    const { api, calls } = makeApi();
    const declared = await api.handleWalletSnapshot(request(
      { entityId, owner: USER_ADDRESS },
      { 'content-length': String(MAX_WALLET_SNAPSHOT_BODY_BYTES + 1) },
    ));
    const streamed = await api.handleWalletSnapshot(request({
      entityId,
      owner: USER_ADDRESS,
      padding: 'x'.repeat(MAX_WALLET_SNAPSHOT_BODY_BYTES),
    }));
    const chunks = [
      new Uint8Array(MAX_WALLET_SNAPSHOT_BODY_BYTES),
      new Uint8Array([0]),
    ];
    const multiChunk = await api.handleWalletSnapshot(rawRequest(new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk);
        controller.close();
      },
    })));

    expect(declared.status).toBe(413);
    expect(streamed.status).toBe(413);
    expect(multiChunk.status).toBe(413);
    expect(calls).toEqual({ catalog: 0, source: 0, snapshot: 0 });
  });

  test('applies the same cap and validation to the default catalog', async () => {
    const catalog = Array.from(
      { length: MAX_WALLET_SNAPSHOT_TOKEN_ADDRESSES + 1 },
      (_, index) => ({
        tokenId: index + 1,
        tokenType: 0,
        symbol: `T${index + 1}`,
        name: `Token ${index + 1}`,
        address: addressFor(index + 1),
        decimals: 18,
      }),
    );
    const { api, calls } = makeApi(catalog);
    const response = await api.handleWalletSnapshot(request({ entityId, owner: USER_ADDRESS }));

    expect(response.status).toBe(413);
    expect(calls).toEqual({ catalog: 1, source: 0, snapshot: 0 });
  });

  test('withFaucetWalletLock resets cached NonceManager before each action (node-1-2)', async () => {
    const provider = makeTestProvider();
    const adapter = makeBrowserVmAdapter(provider);
    const context = makeContext(adapter, async () => true);
    let resetCalls = 0;
    await withFaucetWalletLock(context, adapter, async wallet => {
      const origReset = wallet.reset.bind(wallet);
      wallet.reset = () => {
        resetCalls += 1;
        origReset();
      };
      wallet.increment();
    });
    await withFaucetWalletLock(context, adapter, async wallet => {
      expect(resetCalls).toBeGreaterThanOrEqual(1);
      // The chain says 7; an increment left over from the first action would make it 8.
      provider.getTransactionCount = async () => 7;
      expect(await wallet.getNonce('pending')).toBe(7);
    });
  });
});
