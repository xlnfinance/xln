import { expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { XLNC_CHAIN_ID, XLNC_MAINNET_CHAIN_ID } from '@xln/core/jurisdiction/adapter/chain-ids';
import { XLNC_OBSERVER_RPC, XLNC_PUBLIC_RPC } from '@xln/core/jurisdiction/adapter/kernel/xlnc-rpc';
import type { JReplica } from '@xln/core/types/jurisdiction-runtime';
import { NetworkRpcControls } from './NetworkRpcControls';

const renderNetwork = (
  name: string,
  watcherReceiptCommitment?: JReplica['watcherReceiptCommitment'],
  chainId?: number,
  active = 'https://rpc.example.test/',
) =>
  renderToStaticMarkup(
    <NetworkRpcControls
      name={name}
      active={active}
      chainId={chainId}
      watcherReceiptCommitment={watcherReceiptCommitment}
      onReplace={async () => { throw new Error('Unexpected RPC replacement during render'); }}
    />
  );

test('only the XLNC mainnet profile pins the RPC field, regardless of its local name', () => {
  for (const endpoint of [XLNC_OBSERVER_RPC, XLNC_PUBLIC_RPC]) {
    const html = renderNetwork('Ledger', undefined, XLNC_MAINNET_CHAIN_ID, endpoint);
    expect(html).toContain(endpoint);
    expect(html).not.toMatch(/network-rpc-input|network-rpc-replace/);
  }
  expect(renderNetwork('XLNC', undefined, XLNC_CHAIN_ID, XLNC_OBSERVER_RPC)).toContain('network-rpc-input-XLNC');
});

// A dead operator must not lock the owner out of either chain, so native TRON has the form too.
test.each([['Ethereum', undefined], ['Tron', 'tron-rpc-attested']] as const)('%s offers one field to replace its RPC', (name, commitment) => {
  const html = renderNetwork(name, commitment);
  expect(html).toContain('https://rpc.example.test/');
  expect(html).toContain(`network-rpc-input-${name}`);
  expect(html).toContain('Check and use');
  expect(html.includes('/jsonrpc')).toBe(name === 'Tron');
});
