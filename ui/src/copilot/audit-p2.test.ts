import { describe, expect, test } from 'bun:test';
import { resolveClauseHandoff, resolveDraftHandoff } from './simulate';
import { clearCopilotVaultThreads, useCopilotStore } from './store';

describe('Copilot audit P2 regressions (ui-2-002, ui-2-003, ui-2-004)', () => {
  test('resolveDraftHandoff sanitizes untrusted model params and drops invalid amounts', () => {
    const handoff = resolveDraftHandoff({
      type: 'draft_tx',
      kind: 'pay',
      rationale: 'Pay Alice',
      params: {
        to: '  0x1234  ',
        amount: '12.50',
        memo: 'invoice 42',
        injected: 'should-be-dropped',
      },
    });
    expect(handoff.path).toBe('/pay');
    expect(handoff.state?.['draft']).toEqual({
      to: '0x1234',
      amount: '12.50',
      memo: 'invoice 42',
    });

    const badAmount = resolveDraftHandoff({
      type: 'draft_tx',
      kind: 'pay',
      rationale: 'Bad amount',
      params: { to: 'alice', amount: '1e9;alert(1)' },
    });
    expect((badAmount.state?.['draft'] as Record<string, unknown>)['amount']).toBeUndefined();

    const numericDraft = resolveDraftHandoff({
      type: 'draft_tx',
      kind: 'pay',
      rationale: 'Numeric amount and symbol',
      params: { to: '0xabc', amount: 12.5, symbol: 'USDC' },
    });
    expect(numericDraft.state?.['draft']).toEqual({
      to: '0xabc',
      amount: '12.5',
      symbol: 'USDC',
    });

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

      // Forgetting vault-a deletes its persisted threads AND the retired legacy unscoped key.
      storage.set('xln-ui-copilot-threads', '[{"id":"legacy"}]');
      clearCopilotVaultThreads('vault-a');
      expect(storage.has('xln-ui-copilot-threads:vault-a')).toBe(false);
      expect(storage.has('xln-ui-copilot-threads')).toBe(false);
      // Opening vault-c when legacy key exists cleans it too.
      storage.set('xln-ui-copilot-threads', '[{"id":"legacy2"}]');
      useCopilotStore.getState().syncActiveVault('vault-c');
      expect(storage.has('xln-ui-copilot-threads')).toBe(false);
    } finally {
      (globalThis as { window?: unknown }).window = prevWindow;
    }
  });
});
