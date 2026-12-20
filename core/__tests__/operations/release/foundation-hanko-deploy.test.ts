import { expect, test } from 'bun:test';
import { createRequire } from 'node:module';
import { ethers } from 'ethers';
import { buildSingleSignerHanko } from '../../../hanko/batch';
import { safeStringify } from '../../../protocol/serialization';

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

test('native deployment checks node identity and Foundation authority before requesting any transaction', async () => {
  const requests: string[] = [];
  const hash = '0000000000000001' + '12'.repeat(24);
  const nativeBlock = { blockID: hash, block_header: { raw_data: { number: 1, timestamp: 10_000 } } };
  let mismatchedRpc = false;
  const node = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      requests.push(url.pathname);
      if (url.pathname === '/jsonrpc') {
        const call = await request.json();
        if (call.method === 'eth_chainId') return Response.json({ jsonrpc: '2.0', id: call.id, result: '0xcd8690dc' });
        if (call.method === 'eth_getBlockByNumber' && call.params[0] === '0x1' && call.params[1] === false) {
          const result = { number: '0x1', timestamp: '0xa', hash: '0x' + (mismatchedRpc ? 'ff'.repeat(32) : hash) };
          return Response.json({ jsonrpc: '2.0', id: call.id, result });
        }
      }
      if (url.pathname === '/walletsolidity/getnowblock' || url.pathname === '/wallet/getblockbynum') {
        return Response.json(nativeBlock);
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
    for (const [mismatch, config, reason] of [
      [true, board, 'TRON_NATIVE_RPC_HEADER_MISMATCH'],
      [false, { ...board, votingThreshold: 2 }, 'FOUNDATION_BOARD_THRESHOLD_UNREACHABLE'],
      [false, board, 'FOUNDATION_SIGNER_QUORUM_NOT_MET'],
    ] as const) {
      requests.length = 0;
      mismatchedRpc = mismatch;
      const child = Bun.spawn([process.execPath, '-e', entry], {
        env: {
          PATH: process.env.PATH,
          TRON_NILE_RPC: node.url.origin,
          TRON_NILE_FULL_HOST: node.url.origin,
          DEPLOYER_PRIVATE_KEY: '11'.repeat(32),
          XLN_FOUNDATION_BOARD_JSON: safeStringify(config),
        },
        stdout: 'ignore',
        stderr: 'pipe',
      });
      const [status, error] = await Promise.all([child.exited, new Response(child.stderr).text()]);
      expect(status).not.toBe(0);
      expect(error).toContain(reason);
      const headerRequests = ['/jsonrpc', '/walletsolidity/getnowblock', '/wallet/getblockbynum', '/jsonrpc'];
      expect(requests).toEqual(mismatch ? headerRequests : [...headerRequests,
        '/wallet/getcontract', '/wallet/triggerconstantcontract']);
    }
  } finally {
    node.stop(true);
  }
// Three sequential Bun starts each load the native deployment modules.
}, 20_000);
