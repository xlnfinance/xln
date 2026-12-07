import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { asTokenDecimals } from '../../../core/account/tx/units';
import { asTokenId } from '../../../core/protocol/units';
import { describeSettlementOp, formatSettlementAmount, unverifiedSettlementTokenIds } from '../../../ui/src/runtime/financial/manage';
import { formatMoney } from '../../../ui/src/runtime/format';
import { tokenCatalogMeta } from '../../../ui/src/runtime/financial/swap-assets/metadata';
import { loadEntityTokenCatalog } from '../../../frontend/src/lib/components/Entity/external-wallet-reader';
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

  test('SettlementCard preview fails closed on unverified token decimals instead of formatting -0.00 ?', () => {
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
      (tokenId, amount) => formatSettlementAmount(tokenId, amount, [], formatMoney),
      true,
      true,
    );
    expect(unverifiedPreview).toContain('your reserve -100000000 base units (token #5, unverified decimals)');
    expect(unverifiedPreview).not.toContain('−0.00 ?');

    const verifiedCatalog = [{ tokenId: asTokenId(5), symbol: 'USDC', name: 'USD Coin', decimals: asTokenDecimals(6) }];
    expect(unverifiedSettlementTokenIds([rawDiffOp], verifiedCatalog)).toEqual([]);
    const verifiedPreview = describeSettlementOp(
      rawDiffOp,
      (tokenId, amount) => formatSettlementAmount(tokenId, amount, verifiedCatalog, formatMoney),
      true,
      true,
    );
    expect(verifiedPreview).toContain('your reserve −100.00 USDC');
  });

  test('loadEntityTokenCatalog uses local embedded JAdapter without querying hub HTTP /api/tokens', async () => {
    let fetchCalled = false;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (() => {
      fetchCalled = true;
      return Promise.reject(new Error('unexpected HTTP /api/tokens fetch'));
    }) as typeof fetch;
    try {
      const tokens = await loadEntityTokenCatalog({
        env: {} as never,
        xln: {
          getEntityJAdapter: (_env, _entityId, _signerId) => ({
            getTokenRegistry: async () => [{ tokenId: 5, symbol: 'USDC', decimals: 6 }],
          }),
        },
        entityId: `0x${'11'.repeat(32)}`,
        signerId: `0x${'22'.repeat(20)}`,
        apiBase: 'http://127.0.0.1:8080',
      });
      expect(fetchCalled).toBe(false);
      expect(tokens).toEqual([{ tokenId: 5, symbol: 'USDC', decimals: 6 }]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test('CreditForm, LendingPanel, SettlementCard, and ManageSheet preserve verified financial boundaries', () => {
    const creditForm = readFileSync('frontend/src/lib/components/Entity/account/ui/CreditForm.svelte', 'utf8');
    const lendingPanel = readFileSync('frontend/src/lib/components/Entity/lending/LendingPanel.svelte', 'utf8');
    const settlementCard = readFileSync('ui/src/components/account/SettlementCard.tsx', 'utf8');
    const manageSheet = readFileSync('ui/src/components/account/ManageSheet.tsx', 'utf8');

    expect(creditForm).toContain("mode === 'extend' ? signedCredit.peerCreditLimit : signedCredit.ownCreditLimit");
    expect(creditForm).toContain('loadEntityTokenCatalog');
    expect(lendingPanel).toContain('loadEntityTokenCatalog');
    expect(lendingPanel).not.toContain('getTokenInfo(');
    expect(lendingPanel).toContain('accountId: selected.hubId');
    expect(lendingPanel).toContain('const { savingsInterestBps, loanLateMs } = terms;');
    expect(settlementCard).toContain('!metadataVerified');
    expect(manageSheet).not.toContain('up to 1,000');
  });
});
