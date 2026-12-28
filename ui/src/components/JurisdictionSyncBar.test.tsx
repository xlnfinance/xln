import { expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { JurisdictionSyncBar, computeSyncMetrics, resolveJurisdictionSync } from './JurisdictionSyncBar';
import { chainSyncText } from '../runtime/chain-catchup';

test('observer startup is neither an outage nor completed sync in the network menu', () => {
  const status = resolveJurisdictionSync('Local', 12, 12, [{ state: 'starting', jurisdiction: 'Local' }]);
  const html = renderToStaticMarkup(<JurisdictionSyncBar name="Local" {...status} />);
  expect(html).toContain('Starting the local XLNC observer');
  expect(html).not.toMatch(/Watching|Unreachable|aria-valuenow|%/);
});

test('a restored wallet distinguishes the saved block from the new watcher on both surfaces', () => {
  const view = { jurisdiction: 'Ethereum', state: 'syncing', through: 0, target: 19170, finalizedRoot: 19169 } as const;
  const menu = resolveJurisdictionSync('Ethereum', 19169, 19169, [view]);
  const notice = { ...view, detail: chainSyncText(view) };
  for (const props of [menu, notice]) {
    const html = renderToStaticMarkup(<JurisdictionSyncBar name="Ethereum" {...props} />);
    expect(html).toContain('Checking saved progress');
    expect(html).toContain('Saved #19,169');
    expect(html).toContain('Target #19,170');
    expect(html).not.toMatch(/Scanned|Confirmed|blocks left|block 0|%|aria-valuenow|Catch-up complete/);
  }
  expect(notice.detail).toContain('stay paused');
  const stalled = { ...view, state: 'stalled' } as const;
  const html = renderToStaticMarkup(<JurisdictionSyncBar name="Ethereum" {...stalled} detail={chainSyncText(stalled)} />);
  expect(html).toContain('Stalled');
  expect(html).toContain('Saved #19,169');
  expect(html).toContain('not progressing');
  expect(html).not.toMatch(/%|block 0|Scanned/);
});

test('only verified movement beyond the starting block can show a percentage', () => {
  const bar = (through: number) => renderToStaticMarkup(
    <JurisdictionSyncBar name="Ethereum" through={through} target={19180} startBlock={19170} finalizedRoot={19169} state="syncing" />,
  );
  expect(bar(19170)).toContain('Scanned #19,170');
  expect(bar(19170)).not.toContain('0%');
  expect(bar(19175)).toContain('50%');
});

test('reaching the target while the probe still waits cannot report completion', () => {
  const html = renderToStaticMarkup(
    <JurisdictionSyncBar name="Tron" through={19170} target={19170} finalizedRoot={19169} state="syncing" />,
  );
  expect(html).toContain('Finishing sync');
  expect(html).not.toMatch(/100%|Catch-up complete|Watching/);
});

test('computeSyncMetrics reports remaining blocks, progress percentage, and blocks ahead of J-root', () => {
  expect(computeSyncMetrics(500, 1000, 0, 400)).toEqual({
    pct: 50,
    rootPct: 40,
    remainingBlocks: 500,
    aheadOfRoot: 100,
  });
  expect(computeSyncMetrics(1200, 1200, 1000, 1150)).toEqual({
    pct: 100,
    rootPct: 75,
    remainingBlocks: 0,
    aheadOfRoot: 50,
  });
  expect(computeSyncMetrics(0, 0, 0, 0)).toEqual({
    pct: 100,
    rootPct: null,
    remainingBlocks: 0,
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

test('the final outstanding block never rounds up to a complete scan', () => {
  const html = renderToStaticMarkup(
    <JurisdictionSyncBar name="Chain" through={999999} target={1000000} startBlock={1} state="syncing" />,
  );
  expect(html).not.toContain('100%');
  expect(html).toContain('99%');
});

test('the saved Entity height does not change the number of outstanding blocks', () => {
  const html = renderToStaticMarkup(
    <JurisdictionSyncBar name="Ethereum" through={1999} target={2000} startBlock={1000} finalizedRoot={1000} state="syncing" />,
  );
  expect(html).toContain('aria-valuenow="99"');
  expect(html).toContain('99%');
  expect(computeSyncMetrics(1999, 2000, 1000, 1000).remainingBlocks).toBe(1);
});
