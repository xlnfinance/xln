import { walletScreen } from '../../../ui/src/components/wallet-screen';
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { asTokenDecimals } from '../../../core/account/tx/units';
import { asTokenId } from '../../../core/protocol/units';
import { describeSettlementOp, formatSettlementAmount, unverifiedSettlementTokenIds } from '../../../ui/src/runtime/financial/manage';
import { formatAmount, formatExactMoney } from '../../../ui/src/runtime/format';
import { tokenCatalogMeta } from '../../../ui/src/runtime/financial/swap-assets/metadata';
import { createExternalTokenCatalogLoader, fetchExternalTokenCatalog, loadEntityTokenCatalog, readExternalTokenCatalog } from '../../../frontend/src/lib/components/Entity/external-wallet-reader';
import { createSwapPanelCore } from '../../../frontend/src/lib/components/Entity/swap-panel-core';
import { getAssetUsdMicros } from '../../../frontend/src/lib/utils/assetPricing';
import { validateSwapForm } from '../../../frontend/src/lib/components/Entity/swap/swap-order-math';
import { planSameJSwapCommand } from '../../../frontend/src/lib/components/Entity/swap/commands/same-j-swap-command';
import { computeOfferExecutionSummary, remainingOfferUsd } from '../../../frontend/src/lib/components/Entity/swap/swap-order-history';
import { buildRoutedRouteCandidates, estimateRoutedHopOutput } from '../../../frontend/src/lib/components/Entity/routed-swap-planner';
import {
  assertPlannedCreditLimitWithinPreview,
  catalogTokenAmount,
  catalogTokenSymbol,
  findCatalogTokenDecimals,
  findCatalogTokenSymbol,
  prepareSwapOrderFromSnapshot,
  resolveSwapPanelDecimals,
} from '../../../frontend/src/lib/components/Entity/swap/swap-panel-helpers';
import { buildRemoteRuntimeRecoveryPeerSources } from '../../../frontend/src/lib/utils/onboarding/remoteRuntimeRecovery';

describe('wallet P1 regressions', () => {
  test('describeSettlementOp renders all four signed rawDiff deltas from signer perspective', () => {
    const money = (tokenId: number, amount: bigint) => `${amount.toString()}@${tokenId}`;
    const op = {
      type: 'rawDiff' as const,
      tokenId: 1,
      leftDiff: 100n,
      rightDiff: -40n,
      collateralDiff: 60n,
      ondeltaDiff: 25n,
    };

    expect(describeSettlementOp(op, money, true, true)).toBe(
      'raw diff · your reserve +100@1 · their reserve -40@1 · collateral +60@1 · your share +25@1',
    );
    expect(describeSettlementOp(op, money, true, false)).toBe(
      'raw diff · your reserve -40@1 · their reserve +100@1 · collateral +60@1 · your share +35@1',
    );
  });

  test('tokenCatalogMeta marks missing Depository metadata as unverified', () => {
    const catalog = [{ tokenId: asTokenId(1), symbol: 'USDC', name: 'USD Coin', decimals: asTokenDecimals(6) }];
    expect(tokenCatalogMeta(catalog, 1)).toMatchObject({ symbol: 'USDC', decimals: 6, verified: true });
    expect(tokenCatalogMeta(catalog, 2)).toMatchObject({ symbol: '?', decimals: 18, verified: false });
  });

  test('remote runtime recovery awaits readRecoveryBundles before disconnecting adapter', async () => {
    const runtimeId = `0x${'12'.repeat(20)}`;
    const events: string[] = [];
    const entry = {
      runtimeId,
      hubName: 'H1',
      label: 'H1',
      wsUrl: 'ws://127.0.0.1:8092',
      signerAddress: `0x${'22'.repeat(20)}`,
      token: 'eyJ.token.sig',
      expiresAt: Date.now() + 60_000,
    };

    const [source] = buildRemoteRuntimeRecoveryPeerSources({
      entries: [entry as never],
      runtimeId,
      createAdapter: () => ({
        mode: 'remote',
        runtimeId,
        status: 'disconnected',
        currentHeight: 1,
        authLevel: null,
        async connect() {
          events.push('connect');
          this.status = 'connected';
          this.authLevel = 'admin';
        },
        disconnect() {
          events.push('disconnect');
          this.status = 'disconnected';
        },
        async read() {
          events.push('read:start');
          await new Promise(resolve => setTimeout(resolve, 10));
          expect(events).not.toContain('disconnect');
          events.push('read:done');
          return { ok: true, runtimeId, lookupKey: 'k', bundle: { version: 1 }, bundles: [] };
        },
        async send() {
          throw new Error('unexpected send');
        },
        onChange() {
          return () => undefined;
        },
        onStatus() {
          return () => undefined;
        },
      }) as never,
    });

    expect(source).toBeDefined();
    if (!source) throw new Error('expected recovery source');
    await source.fetchBundles({ runtimeId, lookupKey: 'k' });
    expect(events).toEqual(['connect', 'read:start', 'read:done', 'disconnect']);
  });

  test('SettlementCard preview fails closed on unverified decimals, preserves sub-unit precision, and distinguishes duplicate symbols by tokenId', () => {
    const rawDiffOp = {
      type: 'rawDiff' as const,
      tokenId: 5,
      leftDiff: -100_000_000n,
      rightDiff: 100_000_000n,
      collateralDiff: 0n,
      ondeltaDiff: 0n,
    };

    expect(unverifiedSettlementTokenIds([rawDiffOp], [])).toEqual([5]);
    const unverifiedPreview = describeSettlementOp(
      rawDiffOp,
      (tokenId, amount) => formatSettlementAmount(tokenId, amount, [], formatExactMoney),
      true,
      true,
    );
    expect(unverifiedPreview).toContain('your reserve -100000000 base units (token #5, unverified decimals)');
    expect(unverifiedPreview).not.toContain('−0.00 ?');

    const verifiedCatalog = [
      { tokenId: asTokenId(5), symbol: 'WBTC', name: 'Wrapped BTC A', decimals: asTokenDecimals(8) },
      { tokenId: asTokenId(9), symbol: 'WBTC', name: 'Wrapped BTC B', decimals: asTokenDecimals(8) },
    ];
    expect(unverifiedSettlementTokenIds([rawDiffOp], verifiedCatalog)).toEqual([]);
    const exact1 = formatSettlementAmount(5, -100_000_000n, verifiedCatalog, formatExactMoney);
    const exact2 = formatSettlementAmount(5, -100_490_000n, verifiedCatalog, formatExactMoney);
    expect(exact1).toBe('−1.00 WBTC (#5)');
    expect(exact2).toBe('−1.0049 WBTC (#5)');
    expect(exact1).not.toBe(exact2);

    const dupToken9 = formatSettlementAmount(9, -100_000_000n, verifiedCatalog, formatExactMoney);
    expect(dupToken9).toBe('−1.00 WBTC (#9)');
    expect(dupToken9).not.toBe(exact1);
  });

  test('loadEntityTokenCatalog uses local embedded JAdapter and fails closed when local reader is missing', async () => {
    let fetchCalled = false;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (() => {
      fetchCalled = true;
      return Promise.reject(new Error('unexpected HTTP /api/tokens fetch'));
    }) as typeof fetch;
    try {
      const entityId = `0x${'11'.repeat(32)}`;
      const tokens = await loadEntityTokenCatalog({
        env: {} as never,
        xln: {
          getEntityJAdapter: (_env, _entityId, _signerId) => ({
            getTokenRegistry: async () => [{ tokenId: 5, symbol: 'USDC', decimals: 6 }],
          }),
        },
        entityId,
        signerId: `0x${'22'.repeat(20)}`,
        apiBase: 'http://127.0.0.1:8080',
      });
      expect(fetchCalled).toBe(false);
      expect(tokens).toEqual([{ tokenId: 5, symbol: 'USDC', decimals: 6 }]);

      await expect(
        loadEntityTokenCatalog({
          env: {} as never,
          xln: {},
          entityId,
          signerId: `0x${'22'.repeat(20)}`,
          apiBase: 'http://127.0.0.1:8080',
        }),
      ).rejects.toThrow(`TOKEN_CATALOG_LOCAL_READER_UNAVAILABLE:${entityId}`);
      expect(fetchCalled).toBe(false);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test('a deposit uses token addresses of the chain its Entity lives on', async () => {
    const onChain = (address: string) => ({
      getTokenRegistry: async () => [{ tokenId: 1, symbol: 'USDT', name: 'Tether', decimals: 6, address, tokenType: 0 as const, externalTokenId: 0n }],
    });
    const getTokenList = createExternalTokenCatalogLoader();
    const read = async (jurisdiction: string, address: string) => (await getTokenList('runtime', jurisdiction,
      () => readExternalTokenCatalog(onChain(address), 'http://127.0.0.1:1', `0x${'11'.repeat(32)}`))).map(token => token.address);
    const [ethereum, tron] = [`0x${'aa'.repeat(20)}`, `0x${'bb'.repeat(20)}`];
    expect(await read('Ethereum', ethereum)).toEqual([ethereum]);
    expect(await read('TRON', tron)).toEqual([tron]);
  });

  test('fetchExternalTokenCatalog and loadEntityTokenCatalog reject null/empty/boolean/fractional decimals and bad tokenId', async () => {
    const validAddress = '0x1111111111111111111111111111111111111111';
    const originalFetch = globalThis.fetch;
    try {
      for (const badDecimals of [null, '', false, true, '  ', 1.5, -1, 256]) {
        globalThis.fetch = (() =>
          Promise.resolve(
            new Response(
              JSON.stringify({
                tokens: [{ tokenId: 1, symbol: 'USDC', address: validAddress, decimals: badDecimals, tokenType: 1, externalTokenId: '0' }],
              }),
              { status: 200 },
            ),
          )) as typeof fetch;
        await expect(fetchExternalTokenCatalog('http://127.0.0.1:8080')).rejects.toThrow('TOKEN_CATALOG_DECIMALS_INVALID:');
      }

      globalThis.fetch = (() =>
        Promise.resolve(
          new Response(
            JSON.stringify({
              tokens: [{ tokenId: 1, symbol: 'ZERO', address: validAddress, decimals: 0, tokenType: 1, externalTokenId: '0' }],
            }),
            { status: 200 },
          ),
        )) as typeof fetch;
      const validZero = await fetchExternalTokenCatalog('http://127.0.0.1:8080');
      expect(validZero[0]).toMatchObject({ tokenId: 1, symbol: 'ZERO', decimals: 0 });
    } finally {
      globalThis.fetch = originalFetch;
    }

    const entityId = `0x${'11'.repeat(32)}`;
    await expect(
      loadEntityTokenCatalog({
        env: {} as never,
        xln: {
          getEntityJAdapter: () => ({
            getTokenRegistry: async () => [{ tokenId: 1, symbol: 'USDC', decimals: null as never }],
          }),
        },
        entityId,
        apiBase: 'http://127.0.0.1:8080',
      }),
    ).rejects.toThrow('TOKEN_CATALOG_DECIMALS_INVALID:1:null');

    await expect(
      loadEntityTokenCatalog({
        env: {} as never,
        xln: {
          getEntityJAdapter: () => ({
            getTokenRegistry: async () => [{ tokenId: 0, symbol: 'USDC', decimals: 6 }],
          }),
        },
        entityId,
        apiBase: 'http://127.0.0.1:8080',
      }),
    ).rejects.toThrow('TOKEN_CATALOG_TOKEN_ID_INVALID:0:0');
  });

  test('CreditForm, LendingPanel, SettlementCard, Lending, LendingRepay, and ManageSheet preserve verified financial boundaries', () => {
    const creditForm = readFileSync('frontend/src/lib/components/Entity/account/ui/CreditForm.svelte', 'utf8');
    const lendingPanel = readFileSync('frontend/src/lib/components/Entity/lending/LendingPanel.svelte', 'utf8');
    const settlementCard = readFileSync('ui/src/components/account/SettlementCard.tsx', 'utf8');
    const reactLending = readFileSync('ui/src/screens/Lending.tsx', 'utf8');
    const reactLendingRepay = readFileSync('ui/src/components/LendingRepay.tsx', 'utf8');
    const manageSheet = readFileSync('ui/src/components/account/ManageSheet.tsx', 'utf8');

    expect(creditForm).toContain("mode === 'extend' ? signedCredit.peerCreditLimit : signedCredit.ownCreditLimit");
    expect(creditForm).toContain('loadEntityTokenCatalog');
    expect(creditForm).toContain('{token.symbol} (#{token.id})');
    expect(creditForm).toContain('${selectedCatalogToken.symbol} (#${selectedCatalogToken.tokenId})');
    expect(creditForm).toContain('formatAmount(currentSignedLimit');
    expect(creditForm).not.toContain('formatUnits');
    expect(lendingPanel).toContain('loadEntityTokenCatalog');
    expect(lendingPanel).not.toContain('getTokenInfo(');
    expect(lendingPanel).toContain('accountId: selected.hubId');
    expect(lendingPanel).toContain('inFlightRefreshKey !== `${key}|${catalogKey}`');
    expect(lendingPanel).toContain('const { savingsInterestBps, loanLateMs } = terms;');
    expect(lendingPanel).toContain('(#${forTokenId})');
    expect(lendingPanel).toContain('catalogPromise');
    expect(lendingPanel).toContain('catalogError = result.error');
    expect(lendingPanel).toContain('applyCatalogResult(selected, settledCatalog)');
    expect(lendingPanel).toContain("decimals !== submittedDecimals || terms.loanLateMs !== loanLateMs");
    expect(lendingPanel).toContain("if (!requested) {\n      if (key !== selectedKey) throw new Error('LENDING_SELECTION_CHANGED');");
    expect(settlementCard).toContain('!metadataVerified');
    expect(settlementCard).toContain('formatExactMoney');
    const lendingSubmit = readFileSync('ui/src/runtime/financial/lending-submit.ts', 'utf8');
    expect(reactLending).toContain('getTokenMeta(tokenId, tokenCatalog)');
    expect(reactLending).toContain('meta.verified === true');
    expect(reactLending).toContain('submitLendingOrder({');
    expect(lendingSubmit).toContain('liveState.tokenCatalog');
    expect(lendingSubmit).toContain('liveAccount.domain.depositoryAddress,\n      liveAccount.domain.chainId');
    expect(lendingSubmit).toContain('Bank lending terms changed before submission');
    expect(lendingSubmit).toContain('latestCommittedState = await deps.fetchLendingState(');
    expect(lendingSubmit).toContain('expectedAdapter: capturedAdapter');
    expect(reactLendingRepay).toContain('getTokenMeta(loan.tokenId, tokenCatalog)');
    expect(reactLendingRepay).toContain('meta.verified === true');
    expect(manageSheet).not.toContain('up to 1,000');
  });

  test('fetchExternalTokenCatalog rejects fractional tokenId, whitespace, hex, and BigInt-tagged decimals while local JAdapter accepts bigint decimals', async () => {
    const validAddress = '0x1111111111111111111111111111111111111111';
    const originalFetch = globalThis.fetch;
    try {
      for (const badTokenId of ['1.0000000000000001', '0x1', '1e0', ' 1 ', { __xlnType: 'BigInt', value: '1' }]) {
        globalThis.fetch = (() =>
          Promise.resolve(
            new Response(
              JSON.stringify({
                tokens: [{ tokenId: badTokenId, symbol: 'USDC', address: validAddress, decimals: 6, tokenType: 1, externalTokenId: '0' }],
              }),
              { status: 200 },
            ),
          )) as typeof fetch;
        await expect(fetchExternalTokenCatalog('http://127.0.0.1:8080')).rejects.toThrow('TOKEN_CATALOG_TOKEN_ID_INVALID:0:');
      }

      // Reject malformed tags during decoding and canonical BigInts at the HTTP catalog boundary.
      for (const [value, expected] of [
        ['', /^SERIALIZATION_TAGGED_JSON_INVALID:BigInt$/],
        ['06', /^SERIALIZATION_TAGGED_JSON_INVALID:BigInt$/],
        ['6', /^TOKEN_CATALOG_DECIMALS_INVALID:1:6$/],
      ] as const) {
        const badDecimals = { __xlnType: 'BigInt', value };
        globalThis.fetch = (() =>
          Promise.resolve(
            new Response(
              JSON.stringify({
                tokens: [{ tokenId: 1, symbol: 'USDC', address: validAddress, decimals: badDecimals, tokenType: 1, externalTokenId: '0' }],
              }),
              { status: 200 },
            ),
          )) as typeof fetch;
        await expect(fetchExternalTokenCatalog('http://127.0.0.1:8080')).rejects.toThrow(expected);
      }
    } finally {
      globalThis.fetch = originalFetch;
    }

    const tokens = await loadEntityTokenCatalog({
      env: {} as never,
      xln: {
        getEntityJAdapter: () => ({
          getTokenRegistry: async () => [{ tokenId: 2n, symbol: 'WTRX', decimals: 6n as unknown as number }],
        }),
      },
      entityId: `0x${'11'.repeat(32)}`,
      apiBase: 'http://127.0.0.1:8080',
    });
    expect(tokens).toEqual([{ tokenId: 2, symbol: 'WTRX', decimals: 6 }]);
  });

  test('formatAmount handles valid uint8 decimals 81..255 without ethers FixedNumber overflow', () => {
    expect(formatAmount(0n, asTokenDecimals(100), 100)).toBe('0');
    expect(formatAmount(0n, asTokenDecimals(255), 255)).toBe('0');
    expect(formatAmount(10n ** 255n, asTokenDecimals(255), 255)).toBe('1');
  });

  test('SwapPanel cross-swap resolves per-jurisdiction Depository decimals for same slot IDs and gates submission on verified metadata', () => {
    const evmCatalog = [{ tokenId: 2, symbol: 'WETH', decimals: 18 }];
    const tronCatalog = [{ tokenId: 2, symbol: 'WTRX', decimals: 6 }];
    expect(findCatalogTokenDecimals(evmCatalog, 2)).toBe(18);
    expect(findCatalogTokenDecimals(tronCatalog, 2)).toBe(6);

    const resolved = resolveSwapPanelDecimals({
      sourceCatalog: evmCatalog,
      targetCatalog: tronCatalog,
      sourceError: '',
      targetError: '',
      isLive: true,
      isCross: true,
      sourceIsBase: true,
      giveToken: 2,
      wantToken: 2,
      baseTokenId: 2,
      quoteTokenId: 2,
      previewDecimals: () => 18,
    });
    expect(resolved).toEqual({
      verifiedGive: 18,
      verifiedWant: 6,
      catalogReady: true,
      give: 18,
      want: 6,
      base: 18,
      quote: 6,
    });

    const swapPanel = readFileSync('frontend/src/lib/components/Entity/swap/SwapPanel.svelte', 'utf8');
    expect(swapPanel).toContain('loadEntityTokenCatalog');
    expect(swapPanel).toContain('verifiedGiveDecimals');
    expect(swapPanel).toContain('verifiedWantDecimals');
    expect(swapPanel).toContain('formatAmount={formatTargetAmount}');
    expect(swapPanel).toContain('formatSwapTokenAmountForInput(nextGiveAmount, wantTokenDecimals)');
    expect(swapPanel).toContain('{formatCrossAmount}');
    expect(swapPanel).toContain('{crossTokenSymbol}');
    expect(swapPanel).toContain('submitted.giveAmount');
    expect(swapPanel).toContain('Order parameters changed while verifying token metadata');
    expect(swapPanel).toContain('if (activeIsLive && !swapCatalogReady) return;');
    expect(swapPanel).toContain('failedJurisdictionCatalogUntil');
    const swapHelpers = readFileSync('frontend/src/lib/components/Entity/swap/swap-panel-helpers.ts', 'utf8');
    expect(swapHelpers).toContain('${amount.toString()} base units');
    expect(swapHelpers).toContain('`Token #${tokenIdValue}`');
    expect(swapPanel).toContain('catalogTokenAmount');
    expect(swapPanel).toContain('catalogTokenSymbol');
    expect(swapPanel).not.toContain('sourceTokenCatalog ?? await loadSwapCatalog');
    expect(swapPanel).not.toContain('targetTokenCatalog ?? await loadSwapCatalog');
  });

  test('fetchExternalTokenCatalog rejects raw unquoted float and scientific JSON literals for tokenId and decimals', async () => {
    const validAddress = '0x1111111111111111111111111111111111111111';
    const originalFetch = globalThis.fetch;
    try {
      for (const rawBody of [
        `{"tokens":[{"tokenId":1.0000000000000001,"symbol":"USDC","address":"${validAddress}","decimals":6,"tokenType":1,"externalTokenId":"0"}]}`,
        `{"tokens":[{"token\\u0049d":1.0000000000000001,"symbol":"USDC","address":"${validAddress}","decimals":6,"tokenType":1,"externalTokenId":"0"}]}`,
        `{"tokens":[{"tokenId":1e0,"symbol":"USDC","address":"${validAddress}","decimals":6,"tokenType":1,"externalTokenId":"0"}]}`,
      ]) {
        globalThis.fetch = (() => Promise.resolve(new Response(rawBody, { status: 200 }))) as typeof fetch;
        await expect(fetchExternalTokenCatalog('http://127.0.0.1:8080')).rejects.toThrow('TOKEN_CATALOG_TOKEN_ID_INVALID:raw:');
      }

      for (const rawBody of [
        `{"tokens":[{"tokenId":1,"symbol":"USDC","address":"${validAddress}","decimals":6.0000000000000001,"tokenType":1,"externalTokenId":"0"}]}`,
        `{"tokens":[{"tokenId":1,"symbol":"USDC","address":"${validAddress}","deci\\u006dals":6e0,"tokenType":1,"externalTokenId":"0"}]}`,
        `{"tokens":[{"tokenId":1,"symbol":"USDC","address":"${validAddress}","decimals":6e0,"tokenType":1,"externalTokenId":"0"}]}`,
      ]) {
        globalThis.fetch = (() => Promise.resolve(new Response(rawBody, { status: 200 }))) as typeof fetch;
        await expect(fetchExternalTokenCatalog('http://127.0.0.1:8080')).rejects.toThrow('TOKEN_CATALOG_DECIMALS_INVALID:raw:');
      }
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test('swap-panel-core uses Depository decimals/symbols for same-J and cross-J requantization and USD notional checks', () => {
    const core = createSwapPanelCore({
      getRuntime: () =>
        ({
          isReady: true,
          requantizeRemainingSwapAtPrice: () => {
            throw new Error('global decimals path must not be called');
          },
        }) as never,
      getCurrentReplica: () => null,
      tokenSymbol: () => 'WETH',
      getTokenDecimals: () => 18,
    });

    // Slot #2 in target TRON Depository (e.g. 6 decimals USDT/stable) must use overrides instead of global slot #2 (WETH 18 decimals).
    const usdtOnSlot2Usd = core.computeOrderNotionalUsd('sell-base', 1, 2, 100_000_000n, 100_000_000n, {
      giveDecimals: 6,
      wantDecimals: 6,
      giveSymbol: 'WTRX',
      wantSymbol: 'USDT',
    });
    expect(usdtOnSlot2Usd).toBe(100);
    expect(findCatalogTokenSymbol([{ tokenId: 2, symbol: 'WTRX', decimals: 6 }], 2)).toBe('WTRX');

    // TRON WTRX (slot #2, 6 decimals): amount < 10^12 would fail under 18 decimals but quantizes cleanly at 6 decimals (ORDERBOOK_PRICE_SCALE 10_000n = 1.0).
    const quantized = core.requantizeAtLimitPrice(1, 2, 50_000_000n, 10_000n, {
      giveTokenDecimals: 6,
      wantTokenDecimals: 6,
    });
    expect(quantized).toEqual({
      priceTicks: 10_000n,
      effectiveGive: 50_000_000n,
      effectiveWant: 50_000_000n,
      unspentGiveAmount: 0n,
    });
  });

  test('ui store setExternalWallet updates tokenCatalog when only token decimals change', async () => {
    const storageMap = new Map<string, string>([['xln-ui-theme', 'dark']]);
    const prevStorage = (globalThis as { localStorage?: Storage }).localStorage;
    const prevDocument = (globalThis as { document?: Document }).document;
    if (!prevStorage) {
      (globalThis as { localStorage?: Storage }).localStorage = {
        get length() { return storageMap.size; },
        clear() { storageMap.clear(); },
        getItem(k: string) { return storageMap.get(k) ?? null; },
        key(i: number) { return [...storageMap.keys()][i] ?? null; },
        removeItem(k: string) { storageMap.delete(k); },
        setItem(k: string, v: string) { storageMap.set(k, v); },
      } as Storage;
    }
    if (!prevDocument) {
      (globalThis as { document?: unknown }).document = {
        documentElement: { dataset: {}, style: { setProperty() {}, removeProperty() {} } },
        head: { appendChild() {} },
        getElementById: () => null,
        createElement: () => ({ id: '', rel: '', href: '' }),
      };
    }
    try {
      const { useApp } = await import('../../../ui/src/runtime/store');
      const baseWallet = {
        owner: `0x${'11'.repeat(20)}`,
        depository: `0x${'22'.repeat(20)}`,
        native: 0n,
        rows: [{ tokenId: asTokenId(2), balance: 100n, allowance: 0n }],
        catalog: [{ tokenId: asTokenId(2), symbol: 'WETH', name: 'Wrapped Ether', decimals: asTokenDecimals(18) }],
      };
      useApp.getState().setExternalWallet(baseWallet as never);
      expect(useApp.getState().tokenCatalog[0]?.decimals).toBe(18);

      useApp.getState().setExternalWallet({
        ...baseWallet,
        catalog: [{ tokenId: asTokenId(2), symbol: 'WTRX', name: 'Wrapped TRX', decimals: asTokenDecimals(6) }],
      } as never);
      expect(useApp.getState().tokenCatalog[0]).toMatchObject({ tokenId: 2, symbol: 'WTRX', decimals: 6 });
    } finally {
      if (!prevStorage) delete (globalThis as { localStorage?: Storage }).localStorage;
      if (!prevDocument) delete (globalThis as { document?: Document }).document;
    }
  });

  test('LendingRepay and LendingPanel keep blank full repayment available without Depository metadata while blocking partial amounts', () => {
    const reactLendingRepay = readFileSync('ui/src/components/LendingRepay.tsx', 'utf8');
    expect(reactLendingRepay).toContain('const isPartial = amount.trim().length > 0;');
    expect(reactLendingRepay).toContain('const inputDisabled = baseDisabled || (!tokenMetadataVerified && !isPartial);');
    expect(reactLendingRepay).toContain('const buttonDisabled = baseDisabled || (isPartial && !tokenMetadataVerified);');
    expect(reactLendingRepay).toContain('const maximum = isPartial ? parseAmount(amount, meta.decimals) : undefined;');

    const svelteLendingPanel = readFileSync('frontend/src/lib/components/Entity/lending/LendingPanel.svelte', 'utf8');
    expect(svelteLendingPanel).toContain('const loanMeta = value ? catalogTokens?.find(token => token.tokenId === loan.tokenId) ?? null : null;');
    expect(svelteLendingPanel).toContain('if (value && !loanMeta) throw new Error(`LENDING_TOKEN_METADATA_REQUIRED:${loan.tokenId}`);');
    expect(svelteLendingPanel).toContain('disabled={busy || !isLendingLoanRepayable(loan) || (!catalogTokens?.some(token => token.tokenId === loan.tokenId) && !repayAmounts[loan.loanId]?.trim())}');
    expect(svelteLendingPanel).toContain('disabled={!isLive || busy || !isLendingLoanRepayable(loan) || (Boolean(repayAmounts[loan.loanId]?.trim()) && !catalogTokens?.some(token => token.tokenId === loan.tokenId))}');
  });

  test('assetPricing maps WTRX to TRX and swap-order-math treats unpriced token pairs as null instead of zero USD', () => {
    expect(getAssetUsdMicros('WTRX')).toBe(getAssetUsdMicros('TRX'));
    expect(getAssetUsdMicros('WTRX')).toBeGreaterThan(0n);
    expect(getAssetUsdMicros('UNKNOWN_ASSET')).toBe(0n);

    const core = createSwapPanelCore({
      getRuntime: () => null,
      getCurrentReplica: () => null,
      getTokenDecimals: () => 6,
      tokenSymbol: (id) => (id === 2 ? 'WTRX' : `UNK${id}`),
    });
    expect(core.computeOrderNotionalUsd('sell-base', 2, 99, 10_000_000n, 5_000_000n, {
      giveDecimals: 6,
      wantDecimals: 6,
      giveSymbol: 'WTRX',
      wantSymbol: 'UNK99',
    })).toBeGreaterThan(0);
    expect(core.computeOrderNotionalUsd('sell-base', 98, 99, 10_000_000n, 5_000_000n, {
      giveDecimals: 6,
      wantDecimals: 6,
      giveSymbol: 'UNK98',
      wantSymbol: 'UNK99',
    })).toBeNull();

    const baseValidationInput = {
      isLive: true,
      entityId: '0x1111111111111111111111111111111111111111',
      counterpartyId: '0x2222222222222222222222222222222222222222',
      accountIds: ['0x2222222222222222222222222222222222222222'],
      giveToken: 98,
      wantToken: 99,
      giveAmount: 1_000_000n,
      limitPriceTicks: 10_000n,
      wantAmount: 1_000_000n,
      wantTokenPresentInAccount: true,
      availableGiveCapacity: 10_000_000n,
      availableWantInCapacity: 10_000_000n,
      formattedAvailableGive: '10 UNK98',
      formattedAvailableWantIn: '10 UNK99',
      referencePriceTicks: null,
    };
    expect(validateSwapForm({ ...baseValidationInput, notionalUsd: null })).toBe('');
    expect(validateSwapForm({ ...baseValidationInput, notionalUsd: 0.0001 })).toContain('minimum is $');
  });

  test('swap-panel-helpers and SwapPanel fail closed unverified live renders and enforce double snapshot drift checks', () => {
    const catalog = [{ tokenId: asTokenId(1), symbol: 'USDC', name: 'USD Coin', decimals: asTokenDecimals(6) }];
    expect(catalogTokenSymbol(catalog, 1, true, () => 'SIM')).toBe('USDC');
    expect(catalogTokenSymbol(catalog, 7, true, () => 'SIM')).toBe('Token #7');
    expect(catalogTokenSymbol(null, 7, false, () => 'SIM7')).toBe('SIM7');

    const fmt = (amount: bigint, decimals: number) => `${amount.toString()}d${decimals}`;
    expect(catalogTokenAmount(catalog, 1_000n, 1, true, () => 18, fmt)).toBe('1000d6');
    expect(catalogTokenAmount(catalog, 1_000n, 7, true, () => 18, fmt)).toBe('1000 base units');
    expect(catalogTokenAmount(null, 1_000n, 7, false, () => 18, fmt)).toBe('1000d18');

    const prepared = prepareSwapOrderFromSnapshot({
      giveToken: 1,
      wantToken: 2,
      giveAmount: 1_000_000n,
      wantAmount: 1_000_000_000_000_000_000n,
      giveTokenDecimals: 6,
      wantTokenDecimals: 18,
      explicitPriceTicks: 10_000n,
      requantizeAtLimitPrice: (_g, _w, giveAmount, priceTicks) => ({
        priceTicks,
        effectiveGive: giveAmount,
        effectiveWant: 1_000_000_000_000_000_000n,
        unspentGiveAmount: 0n,
      }),
    });
    expect(prepared).toMatchObject({ priceTicks: 10_000n, effectiveGive: 1_000_000n });
    expect(prepareSwapOrderFromSnapshot({
      giveToken: 1,
      wantToken: 2,
      giveAmount: 0n,
      wantAmount: 1n,
      giveTokenDecimals: 6,
      wantTokenDecimals: 18,
      explicitPriceTicks: 10_000n,
      requantizeAtLimitPrice: () => null,
    })).toBeNull();

    expect(() => assertPlannedCreditLimitWithinPreview({
      entityInputs: [{ entityTxs: [{ type: 'extendCredit', data: { amount: 200n } }] }],
    }, 100n)).toThrow('Account capacity changed while preparing order.');
    expect(() => assertPlannedCreditLimitWithinPreview({
      entityInputs: [{ entityTxs: [{ type: 'openAccount', data: { creditAmount: 100n } }] }],
    }, 100n)).not.toThrow();

    const swapPanel = readFileSync('frontend/src/lib/components/Entity/swap/SwapPanel.svelte', 'utf8');
    expect(swapPanel).toContain('activeIsLive && !swapCatalogReady ? 0n : parseDecimalAmountToBigInt');
    expect(swapPanel).toContain('if (activeIsLive && swapDecimals.verifiedWant === null) return \'\';');
    expect(swapPanel).toContain('(!activeIsLive || swapCatalogReady)');
    expect(swapPanel).toContain('if (activeIsLive && !swapCatalogReady) return { amountInput: \'\', priceInput: null };');
    expect(swapPanel).toContain('function applyOrderPercent(percent: number, markUserEdit = true) {\n  if (activeIsLive && !swapCatalogReady) return;');
    expect(swapPanel).toContain('$: formatPriceImprovement =');
    expect(swapPanel).toContain('$: historyDeps =');
    expect(swapPanel).toContain('$: liveTokenInfo =');
    expect(swapPanel).toContain('tokenSymbol: liveTokenSymbol');
    expect(swapPanel).toContain('formatAmount: formatSourceAmount');
    expect(swapPanel).toContain('cacheJurisdictionCatalog(submitted.sourceJurisdictionRef, sourceCatalog);');
    expect(swapPanel.split('assertSnapshotCurrent();').length).toBe(4);
    expect(swapPanel).toContain('tokenSymbol={liveTokenSymbol}');
    expect(swapPanel).toContain('formatAmount={formatSourceAmount}');
  });

  test('planSameJSwapCommand rejects hub swap fee increases and SwapPanel snapshots net auth + feeBps across awaits', () => {
    const entityId = `0x${'11'.repeat(32)}`;
    const hubEntityId = `0x${'22'.repeat(32)}`;
    const committedSourceReplica = {
      state: { accounts: new Map([[hubEntityId, { state: null }]]) },
    } as unknown as Parameters<typeof planSameJSwapCommand>[0]['committedSourceReplica'];
    const baseInput: Omit<Parameters<typeof planSameJSwapCommand>[0], 'hub'> = {
      committedSourceReplica,
      runtimeView: { committedRoles: new Map([[entityId, false], [hubEntityId, true]]) },
      source: { entityId, signerId: `0x${'33'.repeat(20)}`, jurisdiction: 'stack:11155111:0x1' },
      roles: {
        entityRoleEvidence: { entityId, isHub: false, source: 'committed-profile' },
        hubRoleEvidence: { entityId: hubEntityId, isHub: true, source: 'committed-profile' },
      },
      tokens: { giveTokenId: 1, giveTokenDecimals: 6, wantTokenId: 2, wantTokenDecimals: 6 },
      giveAmount: 100_000_000n,
      priceTicks: 10_000n,
      routeValue: 'same',
      expectedWantAmount: 100_000_000n,
      logicalClock: { logicalTimestamp: 1_000, logicalHeight: 1 },
      expectedNetAuthorization: { maxFee: 0n, minNetReceive: 100_000_000n },
      runtimeFunctions: {
        deriveSwapNetAuthorization: (wantAmount: bigint, feeBps: number) => {
          const maxFee = (wantAmount * BigInt(feeBps)) / 10_000n;
          return { maxFee, minNetReceive: wantAmount - maxFee };
        },
        planSwapCommand: ((cmd: { maxFee?: bigint; minNetReceive?: bigint }) => ({
          mode: 'same' as const,
          offerId: 'offer-1',
          preparedOrder: { effectiveGive: 100_000_000n, effectiveWant: 100_000_000n, priceTicks: 10_000n, unspentGiveAmount: 0n },
          sourceOutCapacity: 100_000_000n,
          runtimeInput: { entityInputs: [{ entityTxs: [] }] },
          targetSetupInput: null,
          crossJurisdictionIntent: null,
          maxFee: cmd.maxFee,
          minNetReceive: cmd.minNetReceive,
        })) as unknown as Parameters<typeof planSameJSwapCommand>[0]['runtimeFunctions']['planSwapCommand'],
      },
    };
    const makeProfile = (swapTakerFeeBps: number) =>
      ({ metadata: { isHub: true, swapTakerFeeBps } }) as unknown as Parameters<typeof planSameJSwapCommand>[0]['hub']['profile'];

    expect(() =>
      planSameJSwapCommand({ ...baseInput, hub: { entityId: hubEntityId, signerId: `0x${'44'.repeat(20)}`, profile: makeProfile(500) } }),
    ).toThrow('Hub swap fee policy changed while preparing order.');
    expect(
      planSameJSwapCommand({ ...baseInput, hub: { entityId: hubEntityId, signerId: `0x${'44'.repeat(20)}`, profile: makeProfile(0) } }),
    ).toMatchObject({ mode: 'same', maxFee: 0n, minNetReceive: 100_000_000n });

    const swapPanel = readFileSync('frontend/src/lib/components/Entity/swap/SwapPanel.svelte', 'utf8');
    expect(swapPanel).toContain('displayedNetAuth: displayedSwapNetAuthorization');
    expect(swapPanel).toContain('sourceHubFeeBps:');
    expect(swapPanel).toContain('expectedNetAuthorization: submitted.displayedNetAuth');
  });

  test('catalogTokenSymbol disambiguates duplicate Depository symbols and Shell keeps /lend interactive during catalog failures', () => {
    const duplicateCatalog = [
      { tokenId: asTokenId(1), symbol: 'USDC', name: 'USD Coin A', decimals: asTokenDecimals(6) },
      { tokenId: asTokenId(2), symbol: 'USDC', name: 'USD Coin B', decimals: asTokenDecimals(18) },
      { tokenId: asTokenId(3), symbol: 'USDC (#1)', name: 'Spoofed Suffix', decimals: asTokenDecimals(6) },
      { tokenId: asTokenId(4), symbol: 'USDT', name: 'Tether USD', decimals: asTokenDecimals(6) },
    ];
    expect(catalogTokenSymbol(duplicateCatalog, 1, true, () => 'SIM')).toBe('#1 USDC');
    expect(catalogTokenSymbol(duplicateCatalog, 2, true, () => 'SIM')).toBe('#2 USDC');
    expect(catalogTokenSymbol(duplicateCatalog, 3, true, () => 'SIM')).toBe('#3 USDC (#1)');
    expect(catalogTokenSymbol(duplicateCatalog, 4, true, () => 'SIM')).toBe('#4 USDT');

    const spoofCatalog = [
      { tokenId: asTokenId(1), symbol: 'Token #2', name: 'Spoof A', decimals: asTokenDecimals(6) },
      { tokenId: asTokenId(2), symbol: '#1 USDC', name: 'Spoof B', decimals: asTokenDecimals(6) },
    ];
    expect(catalogTokenSymbol(spoofCatalog, 1, true, () => 'SIM')).toBe('#1 Token #2');
    expect(catalogTokenSymbol(spoofCatalog, 2, true, () => 'SIM')).toBe('#2 #1 USDC');

    const uniqueCatalog = [
      { tokenId: asTokenId(1), symbol: 'USDC', name: 'USD Coin', decimals: asTokenDecimals(6) },
      { tokenId: asTokenId(3), symbol: 'USDT', name: 'Tether USD', decimals: asTokenDecimals(6) },
    ];
    expect(catalogTokenSymbol(uniqueCatalog, 3, true, () => 'SIM')).toBe('USDT');

    expect(walletScreen('/lend', true, false, false)).toBe('ready');
    expect(walletScreen('/pay', true, false, false)).toBe('loading');
    expect(walletScreen('/pay', true, false, true)).toBe('ready');
    for (const assetsReady of [false, true]) {
      expect(walletScreen('/lend', false, false, assetsReady)).toBe('loading');
      expect(walletScreen('/lend', true, true, assetsReady)).toBe('quorum');
      expect(walletScreen('/pay', true, true, assetsReady)).toBe('quorum');
      expect(walletScreen('/ownership', true, true, assetsReady)).toBe('ready');
      expect(walletScreen('/activity', true, true, assetsReady)).toBe('ready');
      expect(walletScreen('/settings', false, false, assetsReady)).toBe('ready');
      expect(walletScreen('/sovereignty', false, false, assetsReady)).toBe('ready');
    }
    const shell = readFileSync('ui/src/components/Shell.tsx', 'utf8');
    expect(shell).toContain('<div hidden={!showContent} inert={!showContent}');
    // An entity switch passes through a frame of the previous board; the hidden flow must keep its draft.
    expect(shell).toContain(') : contentMounted || showContent ? children : null}');

    const repay = readFileSync('ui/src/components/LendingRepay.tsx', 'utf8');
    expect(repay).toContain("tokenMetadataVerified ? meta.symbol : `Token #${loan.tokenId}`");
  });

  test('swap-order-history avoids unverified throws on missing Depository metadata', () => {
    const summary = computeOfferExecutionSummary(
      {
        key: 'hub:offer-99',
        offerId: 'offer-99',
        accountId: '0x22',
        giveTokenId: 99,
        wantTokenId: 100,
        giveAmount: 1_000n,
        wantAmount: 2_000n,
        priceTicks: 20_000n,
        createdAt: 1,
        lastUpdatedAt: 2,
        closed: true,
        cancelRequested: false,
        resolves: [
          {
            fillRatio: 1,
            fillNumerator: 1n,
            fillDenominator: 1n,
            cancelRemainder: false,
            height: 2,
            executionGiveAmount: 1_000n,
            executionWantAmount: 2_500n,
            feeTokenId: null,
            feeAmount: 0n,
            comment: '',
          },
        ],
      },
      {
        resolvePairOrientation: (a, b) => ({ baseTokenId: a, quoteTokenId: b }),
        getTokenDecimals: () => null,
        quoteFromBase: () => 2_000n,
      },
    );
    expect(summary.priceImprovementAmount).toBe(0n);
    expect(summary.priceImprovementTokenId).toBeNull();
    expect(summary.filledGiveAmount).toBe(1_000n);
    expect(summary.filledWantAmount).toBe(2_500n);

    expect(
      remainingOfferUsd(
        { giveTokenId: 99, wantTokenId: 100, giveAmount: 1_000n, wantAmount: 2_000n } as never,
        () => undefined,
      ),
    ).toBe(0);
  });

  test('routed-swap-planner resolves per-jurisdiction decimals, target formatting, and unverified /lend guards', () => {
    const srcRef = 'stack:11155111:0x1111111111111111111111111111111111111111';
    const dstRef = 'stack:2414086651:0x2222222222222222222222222222222222222222';
    const srcHub = `0x${'aa'.repeat(32)}`;
    const dstHub = `0x${'bb'.repeat(32)}`;
    const hop = {
      id: 'bridge-cross',
      label: 'Bridge',
      fromLabel: 'USDC (Sepolia)',
      toLabel: 'USDC (TRON)',
      fromTokenId: 1,
      toTokenId: 1,
      pairId: 'cross:1',
      bookHubId: srcHub,
      sourceHubId: srcHub,
      targetHubId: dstHub,
      sourceJurisdictionRef: srcRef,
      targetJurisdictionRef: dstRef,
      baseTokenId: 1,
      quoteTokenId: 1,
      kind: 'cross' as const,
      sourceIsBase: true,
    };

    const quote = estimateRoutedHopOutput({
      hop,
      inputAmount: 1n,
      readCachedOrderbookSnapshot: () => ({
        pairId: 'cross:1',
        hubIds: [srcHub],
        bids: [{ price: 10_000n, size: 10n, total: 10n }],
        asks: [],
        spread: null,
        spreadPercent: '',
        sourceCount: 1,
        sourceStatus: 'ready',
        updatedAt: Date.now(),
      }),
      readPairBook: () => null,
      getBestBid: () => null,
      getBestAsk: () => null,
      quoteFromBase: (baseAmount, priceTicks, baseDecimals, quoteDecimals) =>
        (baseAmount * priceTicks * 10n ** BigInt(quoteDecimals)) / (10_000n * 10n ** BigInt(baseDecimals)),
      baseFromQuote: () => 0n,
      getTokenDecimals: (_tokenId, jurisdictionRef) => (jurisdictionRef === dstRef ? 6 : 0),
      tokenSymbol: () => 'USDC',
      accountLabel: (id) => id.slice(0, 6),
    });
    expect(quote).toEqual({
      inputAmount: 1n,
      outputAmount: 1_000_000n,
      priceTicks: 10_000n,
      hasLiquidity: true,
      reason: '',
    });

    const unverifiedQuote = estimateRoutedHopOutput({
      hop,
      inputAmount: 1n,
      readCachedOrderbookSnapshot: () => ({
        pairId: 'cross:1',
        hubIds: [srcHub],
        bids: [{ price: 10_000n, size: 10n, total: 10n }],
        asks: [],
        spread: null,
        spreadPercent: '',
        sourceCount: 1,
        sourceStatus: 'ready',
        updatedAt: Date.now(),
      }),
      readPairBook: () => null,
      getBestBid: () => null,
      getBestAsk: () => null,
      quoteFromBase: () => 0n,
      baseFromQuote: () => 0n,
      getTokenDecimals: () => null,
      tokenSymbol: () => 'USDC',
      accountLabel: (id) => id.slice(0, 6),
    });
    expect(unverifiedQuote.hasLiquidity).toBe(false);

    const candidates = buildRoutedRouteCandidates({
      mode: 'cross',
      target: { targetHubEntityId: dstHub, targetJurisdiction: 'TRON', targetJurisdictionRef: dstRef },
      sourceHubId: srcHub,
      sourceJurisdictionRef: srcRef,
      sourceJurisdiction: 'Sepolia',
      sourceToken: 1,
      targetToken: 1,
      quoteInputAmount: 1n,
      allowedSwapTokenIds: [1],
      resolvePairOrientation: (a, b) => ({ baseTokenId: a, quoteTokenId: b, pairId: `${a}/${b}` }),
      tradingPairsForHub: () => [],
      isLiquidToken: () => true,
      tokenSymbol: () => 'USDC-SRC',
      targetTokenSymbol: () => 'USDC-DST',
      compareStableText: (a, b) => a.localeCompare(b),
      formatAmount: (amt) => `${Number(amt) / 1_000_000}`,
      estimateHopOutput: () => quote,
    });
    expect(candidates[0]?.label).toBe('USDC-SRC (Sepolia) -> USDC-DST (TRON)');
    expect(candidates[0]?.estimatedOutLabel).toBe('1 USDC-DST (TRON)');

    const bridged = buildRoutedRouteCandidates({
      mode: 'cross',
      target: { targetHubEntityId: dstHub, targetJurisdiction: 'TRON', targetJurisdictionRef: dstRef },
      sourceHubId: srcHub,
      sourceJurisdictionRef: srcRef,
      sourceJurisdiction: 'Sepolia',
      sourceToken: 2,
      targetToken: 1,
      quoteInputAmount: 1n,
      allowedSwapTokenIds: [1, 2],
      resolvePairOrientation: (a, b) => (a <= b ? { baseTokenId: a, quoteTokenId: b, pairId: `${a}/${b}` } : { baseTokenId: b, quoteTokenId: a, pairId: `${b}/${a}` }),
      tradingPairsForHub: (hubId) => (hubId === srcHub ? [{ baseTokenId: 1, quoteTokenId: 2, pairId: '1/2' }] : []),
      isLiquidToken: () => true,
      tokenSymbol: (id) => (id === 2 ? 'WETH' : 'USDC'),
      targetTokenSymbol: (id) => (id === 1 ? 'USDT' : id === 3 ? 'USDC' : `Token #${id}`),
      compareStableText: (a, b) => a.localeCompare(b),
      formatAmount: (amt) => `${Number(amt) / 1_000_000}`,
      estimateHopOutput: () => quote,
    });
    expect(bridged[0]?.label).toBe('WETH (Sepolia) -> USDC (Sepolia) -> USDT (TRON)');
    expect(bridged[0]?.summary).toBe('Sepolia -> USDC/USDT bridge -> TRON');
    expect(bridged[0]?.estimatedOutLabel).toBe('1 USDT (TRON)');

    const swapPanel = readFileSync('frontend/src/lib/components/Entity/swap/SwapPanel.svelte', 'utf8');
    expect(swapPanel).toContain('$: displayedSwapNetAuthorization = (() => {\n  swapRuntimeView;');
    expect(swapPanel).toContain('formatAmount: formatTargetAmount');
    expect(swapPanel).toContain('targetTokenSymbol: liveTargetTokenSymbol');
    expect(swapPanel).toContain('const capturedAdapter = getRuntimeControllerAdapter();');
    expect(swapPanel).toContain('liveAdapter !== submitted.capturedAdapter');
    expect(swapPanel).toContain('await submitRuntimeInput(commandPlan.runtimeInput, {');

    const xlnStore = readFileSync('frontend/src/lib/stores/xlnStore.ts', 'utf8');
    expect(xlnStore).toContain('assertExpectedRuntimeSession');
    expect(xlnStore).toContain("throw new Error('RUNTIME_SESSION_CHANGED');");
    expect(xlnStore).toContain('return routeRuntimeInput(xln, env, input, commandOptions, session);');
    expect(xlnStore).toContain('const expectedSendAdapter = session.expectedAdapter !== undefined ? session.expectedAdapter : adapter;');
    expect(xlnStore).toContain('await runtimeAdapterSend(input, { commandId: receipt.commandId }, expectedSendAdapter);');
    expect(xlnStore).toContain('if (currentLiveEnv && currentLiveEnv !== runtimeEnv) {\n        throw new Error(\'RUNTIME_SESSION_CHANGED\');');

    const creditRequest = readFileSync('ui/src/runtime/credit-officer/request.ts', 'utf8');
    const prePostIdx = creditRequest.indexOf("await transport.postJson('/api/credit-officer/approve', proof)");
    expect(prePostIdx).toBeGreaterThan(0);
    expect(creditRequest.slice(0, prePostIdx)).toContain('transport.assertCurrent?.();');

    const bankPolicy = readFileSync('ui/src/components/BankLendingPolicy.tsx', 'utf8');
    expect(bankPolicy).toContain('getTokenMeta(tokenId, tokenCatalog)');
    expect(bankPolicy).toContain('catalogForDepository(liveState.externalWallet, liveState.tokenCatalog, depositoryAddress, chainId)');
    expect(bankPolicy).toContain('expectedAdapter: capturedAdapter');
    expect(bankPolicy).toContain('expectedJNonce: account.doc.state.jNonce');

    const receiveCapacity = readFileSync('ui/src/components/ReceiveCapacity.tsx', 'utf8');
    expect(receiveCapacity).toContain('getTokenMeta(props.tokenId, tokenCatalog)');
    expect(receiveCapacity).toContain('catalogForDepository(liveState.externalWallet, liveState.tokenCatalog, depositoryAddress, chainId)');
    expect(receiveCapacity).toContain('expectedAdapter: capturedAdapter');
    expect(receiveCapacity).toContain("if (!tokenMetadataVerified) return `${value.toString()} base units (Token #${props.tokenId})`;");
    expect(receiveCapacity).toContain('!tokenMetadataVerified');

    const lendingClose = readFileSync('ui/src/components/LendingClose.tsx', 'utf8');
    expect(lendingClose).toContain('getTokenMeta(pool.tokenId, tokenCatalog)');
    expect(lendingClose).toContain('catalogForDepository(\n    externalWallet,\n    rawCatalog,\n    account.doc.state.domain.depositoryAddress,\n    account.doc.state.domain.chainId,');
    expect(lendingClose).toContain('expectedAdapter: capturedAdapter');
    expect(lendingClose).toContain('base units (Token #${pool.tokenId})');

    const lendingRisk = readFileSync('ui/src/components/LendingRiskConsent.tsx', 'utf8');
    expect(lendingRisk).toContain('getTokenMeta(tokenId, tokenCatalog)');
    expect(lendingRisk).toContain('catalogForDepository(liveState.externalWallet, liveState.tokenCatalog, depositoryAddress, chainId)');
    expect(lendingRisk).toContain('expectedAdapter: capturedAdapter');
    expect(lendingRisk).toContain('!tokenMetadataVerified');

    const lendingRepay = readFileSync('ui/src/components/LendingRepay.tsx', 'utf8');
    expect(lendingRepay).toContain('catalogForDepository(liveState.externalWallet, liveState.tokenCatalog, depositoryAddress, chainId)');
    expect(lendingRepay).toContain('expectedAdapter: capturedAdapter');

    const lendingScreen = readFileSync('ui/src/screens/Lending.tsx', 'utf8');
    expect(lendingScreen).toContain('submitLendingOrder({');
    expect(lendingScreen).toContain('BROWSER_LENDING_SUBMIT_DEPS');
    expect(lendingScreen).toContain('<TokenIcon tokenId={pool.tokenId} catalog={tokenCatalog} />');
    expect(lendingScreen).toContain('<TokenIcon tokenId={loan.tokenId} catalog={tokenCatalog} />');
    expect(lendingScreen).toContain('formatPoolTotal(state.totals.savingsPrincipal)');

    const lendingSubmitSrc = readFileSync('ui/src/runtime/financial/lending-submit.ts', 'utf8');
    expect(lendingSubmitSrc).not.toContain('resolveDefaultDeps');
  });

  test('reconnect and Depository switch clear stale tokenCatalog and scope /lend metadata to active Depository', async () => {
    const storageMap = new Map<string, string>();
    const prevStorage = (globalThis as { localStorage?: Storage }).localStorage;
    const prevDocument = (globalThis as { document?: Document }).document;
    if (!prevStorage) {
      (globalThis as { localStorage?: Storage }).localStorage = {
        get length() { return storageMap.size; },
        clear() { storageMap.clear(); },
        getItem(k: string) { return storageMap.get(k) ?? null; },
        key(i: number) { return [...storageMap.keys()][i] ?? null; },
        removeItem(k: string) { storageMap.delete(k); },
        setItem(k: string, v: string) { storageMap.set(k, v); },
      } as Storage;
    }
    if (!prevDocument) {
      (globalThis as { document?: unknown }).document = {
        documentElement: { dataset: {}, style: { setProperty() {}, removeProperty() {} } },
        head: { appendChild() {} },
        getElementById: () => null,
        createElement: () => ({ id: '', rel: '', href: '' }),
      };
    }
    try {
      const { useApp } = await import('../../../ui/src/runtime/store');
      const { catalogForDepository, getTokenMeta } = await import('../../../ui/src/runtime/token-meta');
      const depositoryA = `0x${'aa'.repeat(20)}`;
      const depositoryB = `0x${'bb'.repeat(20)}`;
      const entityA = `0x${'11'.repeat(32)}`;
      const entityB = `0x${'22'.repeat(32)}`;
      const walletA = {
        owner: `0x${'33'.repeat(20)}`,
        depository: depositoryA,
        headBlockNumber: 1,
        native: 0n,
        rows: [],
        catalog: [{ tokenId: asTokenId(2), symbol: 'WETH', name: 'Ether', decimals: asTokenDecimals(18) }],
      };
      const walletB = {
        ...walletA,
        depository: depositoryB,
        catalog: [{ tokenId: asTokenId(2), symbol: 'WTRX', name: 'WTRX', decimals: asTokenDecimals(6) }],
      };

      useApp.getState().setActiveEntityId(entityA);
      useApp.getState().setExternalWallet(walletA as never);
      expect(getTokenMeta(2, catalogForDepository(useApp.getState().externalWallet, useApp.getState().tokenCatalog, depositoryA))).toMatchObject({
        symbol: 'WETH',
        decimals: 18,
        verified: true,
      });

      // Same Depository on a different chainId (or without chainId on snapshot) fails closed.
      const sharedDepositoryWallet = { ...walletA, chainId: 31337 };
      expect(catalogForDepository(sharedDepositoryWallet, walletA.catalog, depositoryA, 31337)).toEqual(walletA.catalog);
      expect(catalogForDepository(sharedDepositoryWallet, walletA.catalog, depositoryA, 31338)).toEqual([]);
      expect(catalogForDepository(walletA, walletA.catalog, depositoryA, 31337)).toEqual([]);

      // Mismatching Depository never reuses previous Depository decimals (18 -> 6).
      expect(catalogForDepository(walletA, walletA.catalog, depositoryB)).toEqual([]);
      expect(getTokenMeta(2, catalogForDepository(walletA, walletA.catalog, depositoryB)).verified).toBe(false);

      // Disconnect + reconnect to another Runtime clears externalWallet & tokenCatalog before delayed snapshot arrives.
      useApp.getState().setActiveEntityId(null);
      expect(useApp.getState().externalWallet).toBeNull();
      expect(useApp.getState().tokenCatalog).toEqual([]);
      useApp.getState().setActiveEntityId(entityB);
      expect(getTokenMeta(2, catalogForDepository(useApp.getState().externalWallet, useApp.getState().tokenCatalog, depositoryB)).verified).toBe(false);

      useApp.getState().setExternalWallet(walletB as never);
      expect(getTokenMeta(2, catalogForDepository(useApp.getState().externalWallet, useApp.getState().tokenCatalog, depositoryB))).toMatchObject({
        symbol: 'WTRX',
        decimals: 6,
        verified: true,
      });

      const adapterSource = readFileSync('ui/src/runtime/adapter.ts', 'utf8');
      expect(adapterSource).toContain('useApp.getState().setExternalWallet(null);');
      const externalSource = readFileSync('ui/src/runtime/financial/external.ts', 'utf8');
      expect(externalSource).toContain('depository: normDepository,');
      expect(externalSource).toContain('setExternalWallet(null);\n    setSnapshot({ scopeKey: \'\'');
    } finally {
      if (!prevStorage) delete (globalThis as { localStorage?: Storage }).localStorage;
      if (!prevDocument) delete (globalThis as { document?: Document }).document;
    }
  });

  test('runtimeAdapterSend rejects when active Runtime adapter changes before dispatch', async () => {
    const {
      connectRuntimeAdapter,
      disconnectRuntimeAdapter,
      runtimeAdapterSend,
    } = await import('../../../frontend/src/lib/stores/runtimeControllerStore');
    const sendsA: unknown[] = [];
    const sendsB: unknown[] = [];
    const makeStubAdapter = (runtimeId: string, log: unknown[]) => ({
      mode: 'embedded' as const,
      runtimeId,
      status: 'connected' as const,
      authLevel: 'admin' as const,
      currentHeight: 1,
      commandReady: true,
      commandReadyReason: null,
      connect: async () => {},
      disconnect: () => {},
      onStatus: () => () => {},
      onChange: () => () => {},
      send: async (input: unknown) => {
        log.push(input);
        return { accepted: true, height: 1, commandId: 'c1', commandSequence: 1 };
      },
    });
    const adapterA = makeStubAdapter('rt-a', sendsA);
    const adapterB = makeStubAdapter('rt-b', sendsB);
    try {
      await connectRuntimeAdapter({ mode: 'embedded' } as never, { createEmbeddedAdapter: async () => adapterA as never });
      await connectRuntimeAdapter({ mode: 'embedded' } as never, { createEmbeddedAdapter: async () => adapterB as never });
      await expect(
        runtimeAdapterSend({ runtimeTxs: [], entityInputs: [] }, {}, adapterA as never),
      ).rejects.toThrow('RUNTIME_SESSION_CHANGED');
      expect(sendsA).toHaveLength(0);
      expect(sendsB).toHaveLength(0);
    } finally {
      disconnectRuntimeAdapter();
    }
  });

  test('classifyRuntimeFailure keeps RUNTIME_SESSION_CHANGED non-drop, sendRuntimeInput guards adapter before wait, and LendingPanel pins session/apiBase', async () => {
    const { classifyRuntimeFailure } = await import('../../../frontend/src/lib/utils/runtime/runtimeFailure');
    expect(classifyRuntimeFailure(new Error('RUNTIME_SESSION_CHANGED'))).toMatchObject({
      kind: 'fatal',
      retryable: false,
    });
    expect(classifyRuntimeFailure(new Error('REMOTE_RUNTIME_COMMAND_OBSERVATION_SUPERSEDED')).kind).not.toBe('drop');

    const commandsSource = readFileSync('ui/src/runtime/commands.ts', 'utf8');
    const submitStart = commandsSource.indexOf('submitRuntimeCommand(');
    const guardIndex = commandsSource.indexOf(
      "if (getAdapter() !== adapter) throw new Error('RUNTIME_SESSION_CHANGED');",
      submitStart,
    );
    const waitIndex = commandsSource.indexOf('waitForObservedRemoteCommand(', submitStart);
    expect(submitStart).toBeGreaterThan(0);
    expect(guardIndex).toBeGreaterThan(submitStart);
    expect(waitIndex).toBeGreaterThan(guardIndex);

    const svelteLending = readFileSync('frontend/src/lib/components/Entity/lending/LendingPanel.svelte', 'utf8');
    expect(svelteLending).toContain('assertCurrent: () => assertActionSessionCurrent(selectedKey)');
    expect(svelteLending).toContain('postJson: (path, body) => readApi(path, {}, body, pinnedBase)');
    expect(svelteLending).toContain('expectedAdapter: actionContext!.adapter');
  });
});
