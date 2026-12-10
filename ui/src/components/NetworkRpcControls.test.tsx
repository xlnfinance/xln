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

test('the native TRON readout shows the published RPC and how to update its endpoints', () => {
  const html = renderNetwork('Nile', 'tron-rpc-attested');
  expect(html).toContain('https://rpc.example.test/');
  expect(html).toContain('JSON-RPC, Full Node and Solidity Node');
  expect(html).toContain('network operator');
  expect(html).not.toContain('<form');
  expect(html).not.toContain('<input');
  expect(html).not.toContain('Verify and use');
});

test.each(['Ethereum', 'Tron'])('%s on EVM keeps the single-RPC replacement form', name => {
  const html = renderNetwork(name);
  expect(html).toContain('https://rpc.example.test/');
  expect(html).toContain(`network-rpc-input-${name}`);
  expect(html).toContain('Verify and use');
});
