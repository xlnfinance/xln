import { describe, expect, test } from 'bun:test';
import { asTokenDecimals } from '@xln/core/account/tx/units';
import { asTokenId } from '@xln/core/protocol/units';
import type { CopilotDraftTxAction } from './protocol';
import { resolveClauseHandoff, resolveDraftHandoff } from './simulate';
import { clearCopilotVaultThreads, useCopilotStore } from './store';

describe('Copilot audit P2 regressions (ui-2-002, ui-2-003, ui-2-004)', () => {
  const catalog = ['USDC', 'WETH', 'DUP', 'DUP'].map((symbol, index) => ({ tokenId: asTokenId(index + 1), symbol, name: symbol, decimals: asTokenDecimals(6) }));
  const hub = `0x${'ab'.repeat(32)}`;
  const draft = (kind: CopilotDraftTxAction['kind'], params: CopilotDraftTxAction['params']) =>
    resolveDraftHandoff({ type: 'draft_tx', kind, rationale: 'why', params }, catalog);

  test('a draft opens its screen by a link, and an amount never travels without its token', () => {
    expect(draft('pay', { to: ' 0x1234 ', token: 'usdc', amount: '12.50', memo: 'invoice 42', injected: 'x' }))
      .toEqual({ path: '/pay?to=0x1234&token=1&amount=12.50&desc=invoice+42', label: 'Open in Pay to review & sign' });
    expect(draft('pay', { to: 'alice', token: 'USDC', amount: '1e9;alert(1)' }).path).toBe('/pay?to=alice&token=1');
    for (const token of ['EURC', 'DUP']) {
      const unknown = draft('pay', { to: 'alice', token, amount: 100 });
      expect(unknown.path).toBe('/pay?to=alice');
      expect(unknown.missing).toContain(token);
    }
    expect(draft('pay', { to: 'alice', tokenId: 2, token: 'USDC', amount: '5' }).path).toBe('/pay?to=alice');
    expect(draft('pay', { to: 'alice', amount: '5' })).toMatchObject({ path: '/pay?to=alice', missing: expect.stringContaining('names no token') });
  });

  test('a long amount is never shortened to a different payable number', () => {
    const prefix = '7'.padStart(64, '0');
    for (const amount of [prefix + '0', prefix + ' EUR']) {
      expect(draft('pay', { to: 'alice', token: 'USDC', amount }).path).toBe('/pay?to=alice&token=1');
    }
    expect(draft('pay', { to: 'alice', token: 'USDC', amount: prefix }).path).toContain(`amount=${prefix}`);
  });

  test('Swap, Move and Account drafts keep what they name', () => {
    expect(draft('swap', { fromToken: 'USDC', toToken: 'WETH', amount: '10', hubId: hub }).path).toBe(`/swap?hub=${hub}&give=1&want=2&amount=10`);
    expect(draft('move', { from: 'reserve', to: 'account', token: 'USDC', amount: '3', hubId: hub }).path)
      .toBe(`/move?from=reserve&to=account&token=1&amount=3&account=${hub}`);
    expect(draft('collateral', { counterpartyId: hub, token: 'USDC' }).path).toBe(`/accounts/${hub}?manage=collateral&token=1`);
    expect(draft('dispute_sim', { counterpartyId: '../settings' }).path).toBe('/manage');
  });

  test('a dispute simulation opens balances and leaves dispute controls closed', () => {
    const simulation = draft('dispute_sim', { counterpartyId: hub, token: 'USDC' });
    expect(simulation.path).toBe(`/accounts/${hub}?token=1`);
    expect(simulation.label).toContain('balances');
    expect(draft('credit_limit', { counterpartyId: hub, token: 'USDC' })).toMatchObject({
      path: `/accounts/${hub}?manage=all&token=1`, label: expect.stringContaining('who may owe'),
    });
  });

  test('a clause draft keeps its source and a bounded name', () => {
    const clause = resolveClauseHandoff({
      type: 'draft_clause',
      contractName: '  MyClause  ',
      rulesSummary: 'Sample clause',
      soliditySource: 'contract MyClause {}',
    });
    expect(clause.path).toBe('/manage/clauses');
    expect(clause.state?.['contractName']).toBe('MyClause');
  });

  test('shareContext persists to localStorage and clearCopilotVaultThreads clears vault threads', () => {
    const storage = new Map<string, string>();
    const prevWindow = (globalThis as { window?: unknown }).window;
    (globalThis as { window?: unknown }).window = {
      localStorage: {
        getItem: (k: string) => storage.get(k) ?? null,
        setItem: (k: string, v: string) => void storage.set(k, v),
        removeItem: (k: string) => void storage.delete(k),
      },
      sessionStorage: {
        getItem: () => null,
        setItem: () => {},
        removeItem: () => {},
      },
    };
    try {
      useCopilotStore.getState().setShareContext(false);
      expect(storage.get('xln-ui-copilot-share-context')).toBe('0');
      useCopilotStore.getState().setShareContext(true);
      expect(storage.get('xln-ui-copilot-share-context')).toBe('1');

      useCopilotStore.getState().syncActiveVault('vault-a');
      const threadId = useCopilotStore.getState().activeThreadId;
      useCopilotStore.getState().appendMessage(threadId, { role: 'user', content: 'secret balance?' });
      expect(storage.get('xln-ui-copilot-threads:vault-a')).toContain('secret balance?');

      // Switching vaults isolates threads.
      useCopilotStore.getState().syncActiveVault('vault-b');
      expect(useCopilotStore.getState().threads[0]?.messages).toEqual([]);

      // Forgetting vault-a deletes its persisted threads and the list that belonged to no wallet.
      storage.set('xln-ui-copilot-threads', '[{"id":"shared"}]');
      clearCopilotVaultThreads('vault-a');
      expect(storage.has('xln-ui-copilot-threads:vault-a')).toBe(false);
      expect(storage.has('xln-ui-copilot-threads')).toBe(false);
      // Opening another vault removes that list too.
      storage.set('xln-ui-copilot-threads', '[{"id":"shared2"}]');
      useCopilotStore.getState().syncActiveVault('vault-c');
      expect(storage.has('xln-ui-copilot-threads')).toBe(false);
    } finally {
      (globalThis as { window?: unknown }).window = prevWindow;
    }
  });
});
