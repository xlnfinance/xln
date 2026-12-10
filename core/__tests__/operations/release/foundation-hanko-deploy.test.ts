import { expect, test } from 'bun:test';
import { createRequire } from 'node:module';
import { ethers } from 'ethers';
import { buildSingleSignerHanko } from '../../../hanko/batch';

const { buildFoundationTokenListing } = createRequire(import.meta.url)(
  '../../../../jurisdictions/scripts/foundation-hanko.cjs',
);

test('deployment Foundation token listing uses the canonical four-field Hanko envelope', () => {
  const privateKey = '11'.repeat(32);
  const listing = buildFoundationTokenListing(ethers, {
    chainId: 1_208_511_695,
    entityRegistryAddress: '0xab6abc55418b5bcb067cf909725500fe08a125dc',
    foundationNonce: 0n,
    depository: '0x51c6eea257ec7ae26ef93db6d24bdf6dea642e16',
    tokenType: 0,
    contractAddress: '0x6c4e1ee99c5a44cb5dfa612bb807d5de3fa440cc',
    externalTokenId: 0,
    privateKey,
  });
  // Native TVM reverted before signer recovery because the retired three-field
  // deployment encoding omitted memberSignatures required by HankoVerifier.
  expect(listing.actionNonce).toBe(1n);
  expect(listing.hankoData).toBe(buildSingleSignerHanko(
    ethers.zeroPadValue('0x01', 32), listing.actionHash, `0x${privateKey}`,
  ));
});

test('native deployment rejects invalid Foundation authority before requesting any transaction', async () => {
  const requests: string[] = [];
  const node = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      requests.push(url.pathname);
      if (url.pathname === '/jsonrpc') {
        const call = await request.json();
        if (call.method === 'eth_chainId') return Response.json({ jsonrpc: '2.0', id: call.id, result: '0xcd8690dc' });
      }
      if (url.pathname === '/wallet/getcontract') {
        const address = url.searchParams.get('value') ?? (await request.json()).value;
        return Response.json({ contract_address: address, bytecode: '6000' });
      }
      if (url.pathname === '/wallet/triggerconstantcontract') {
        return Response.json({ result: { result: true }, constant_result: ['6'.padStart(64, '0')] });
      }
      return new Response('Unexpected native request', { status: 400 });
    },
  });
  const entry = `
    const matrix = require('./jurisdictions/scripts/deploy-chain-matrix.cjs');
    await matrix.deployTron(matrix.profiles.testnet.tron, { skipCompile: true });
  `;
  const board = { entityIds: ['0x2000000000000000000000000000000000000002'], votingPowers: [1], votingThreshold: 1 };
  try {
    for (const [config, reason] of [
      [JSON.stringify({ ...board, votingThreshold: 2 }), 'FOUNDATION_BOARD_THRESHOLD_UNREACHABLE'],
      [JSON.stringify(board), 'FOUNDATION_SIGNER_QUORUM_NOT_MET'],
    ] as const) {
      requests.length = 0;
      const child = Bun.spawn([process.execPath, '-e', entry], {
        env: {
          PATH: process.env.PATH,
          TRON_NILE_RPC: node.url.origin,
          TRON_NILE_FULL_HOST: node.url.origin,
          DEPLOYER_PRIVATE_KEY: '11'.repeat(32),
          XLN_FOUNDATION_BOARD_JSON: config,
        },
        stdout: 'ignore',
        stderr: 'pipe',
      });
      const [status, error] = await Promise.all([child.exited, new Response(child.stderr).text()]);
      expect(status).not.toBe(0);
      expect(error).toContain(reason);
      expect(requests).toEqual(['/jsonrpc', '/wallet/getcontract', '/wallet/triggerconstantcontract',
        '/wallet/getcontract', '/wallet/triggerconstantcontract']);
    }
  } finally {
    node.stop(true);
  }
});
