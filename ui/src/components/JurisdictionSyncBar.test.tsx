import { expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { JurisdictionSyncBar, computeSyncMetrics, resolveJurisdictionSync } from './JurisdictionSyncBar';

test('computeSyncMetrics reports remaining blocks, progress percentage, and blocks ahead of J-root', () => {
  expect(computeSyncMetrics(500, 1000, 0, 400)).toEqual({
    pct: 50,
    rootPct: 40,
    toRoot: 500,
    aheadOfRoot: 100,
  });
  expect(computeSyncMetrics(1200, 1200, 1000, 1150)).toEqual({
    pct: 100,
    rootPct: 75,
    toRoot: 0,
    aheadOfRoot: 50,
  });
  expect(computeSyncMetrics(0, 0, 0, 0)).toEqual({
    pct: 100,
    rootPct: null,
    toRoot: 0,
    aheadOfRoot: 0,
  });
});

test('resolveJurisdictionSync surfaces stopped, history-conflict, silent, and synced without lying', () => {
  expect(resolveJurisdictionSync('Ethereum', 120, 100, [])).toEqual({
    through: 120,
    target: 120,
    startBlock: 0,
    finalizedRoot: 100,
    state: 'synced',
    detail: undefined,
  });
  expect(resolveJurisdictionSync('Ethereum', 120, 100, [
    { state: 'history-conflict', conflicts: [{ jurisdiction: 'Ethereum', block: 95 }] },
  ]).state).toBe('history-conflict');
  expect(resolveJurisdictionSync('TRON', 120, 100, [
    { state: 'history-conflict', conflicts: [{ jurisdiction: 'Ethereum', block: 95 }] },
  ]).state).toBe('synced');
  const stopped = resolveJurisdictionSync('Ethereum', 120, 100, [
    { state: 'stopped', error: 'Watcher stopped' },
  ]);
  expect(stopped.state).toBe('halted');
  expect(stopped.detail).toBe('Watcher stopped');
  const silent = resolveJurisdictionSync('Ethereum', 120, 100, [
    { state: 'silent', jurisdiction: 'Ethereum', reason: 'RPC timeout' },
  ]);
  expect(silent.state).toBe('silent');
  expect(silent.detail).toBe('RPC timeout');
});

test('JurisdictionSyncBar reports honest watcher cursor and never renders 100% on error states', () => {
  const watching = renderToStaticMarkup(
    <JurisdictionSyncBar name="Ethereum" through={120} target={120} finalizedRoot={100} state="synced" />,
  );
  expect(watching).toContain('Watching');
  expect(watching).toContain('Watched #120');
  expect(watching).not.toContain('At head');

  for (const state of ['history-conflict', 'silent', 'halted'] as const) {
    const html = renderToStaticMarkup(
      <JurisdictionSyncBar name="Ethereum" through={120} target={120} finalizedRoot={100} state={state} />,
    );
    expect(html).toContain('aria-valuenow="0"');
    expect(html).not.toContain('At head');
  }
});
