import { expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import type { JReplica } from '@xln/core/types/jurisdiction-runtime';
import { NetworkRpcControls } from './NetworkRpcControls';

const renderNetwork = (name: string, watcherReceiptCommitment?: JReplica['watcherReceiptCommitment']) =>
  renderToStaticMarkup(
    <NetworkRpcControls
      name={name}
      active="https://rpc.example.test/"
      watcherReceiptCommitment={watcherReceiptCommitment}
      onReplace={async () => { throw new Error('Unexpected RPC replacement during render'); }}
    />
  );

// A dead operator must not lock the owner out of either chain, so native TRON has the form too.
test.each([['Ethereum', undefined], ['Tron', 'tron-rpc-attested']] as const)('%s offers one field to replace its RPC', (name, commitment) => {
  const html = renderNetwork(name, commitment);
  expect(html).toContain('https://rpc.example.test/');
  expect(html).toContain(`network-rpc-input-${name}`);
  expect(html).toContain('Verify and use');
  expect(html.includes('/jsonrpc')).toBe(name === 'Tron');
});
