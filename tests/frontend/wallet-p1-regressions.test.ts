import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { asTokenDecimals } from '../../core/account/tx/units';
import { asTokenId } from '../../core/protocol/units';
import { describeSettlementOp } from '../../ui/src/runtime/financial/manage';
import { tokenCatalogMeta } from '../../ui/src/runtime/financial/swap-assets/metadata';
import { buildRemoteRuntimeRecoveryPeerSources } from '../../frontend/src/lib/utils/onboarding/remoteRuntimeRecovery';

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

    await source!.fetchBundles({ runtimeId, lookupKey: 'k' });
    expect(events).toEqual(['connect', 'read:start', 'read:done', 'disconnect']);
  });

  test('CreditForm, LendingPanel, and ManageSheet preserve verified financial boundaries', () => {
    const creditForm = readFileSync('frontend/src/lib/components/Entity/account/ui/CreditForm.svelte', 'utf8');
    const lendingPanel = readFileSync('frontend/src/lib/components/Entity/lending/LendingPanel.svelte', 'utf8');
    const manageSheet = readFileSync('ui/src/components/account/ManageSheet.tsx', 'utf8');

    expect(creditForm).toContain("mode === 'extend' ? signedCredit.peerCreditLimit : signedCredit.ownCreditLimit");
    expect(creditForm).toContain('fetchExternalTokenCatalog');
    expect(lendingPanel).toContain('accountId: selected.hubId');
    expect(lendingPanel).toContain('const { savingsInterestBps, loanLateMs } = terms;');
    expect(manageSheet).not.toContain('up to 1,000');
  });
});
