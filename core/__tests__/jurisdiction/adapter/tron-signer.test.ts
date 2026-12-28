import { serverRpcAdapterConfig } from '../../../node/api/server/native-jurisdiction';
import { describe, expect, test } from 'bun:test';
import { createRequire } from 'node:module';
import { ethers } from 'ethers';
import { createXlnJsonRpcProvider, resolveJAdapterPrivateKey } from '../../../jurisdiction/adapter';
import { createTronSigner } from '../../../jurisdiction/adapter/operations/tron-signer';

import { encodeSignedTronTransaction } from '../../../jurisdiction/adapter/operations/tron-broadcast';
import {
  assertTronRpcHeaderBinding, parseNativeTronHeader, parseTronPrices, readTronExpiryEvidence,
} from '../../../jurisdiction/adapter/operations/tron-authority';
import { decodeSignedTronTransaction } from '../../../protocol/wire/tron-transaction';
import { classifyJAdapterFailure } from '../../../protocol/errors/j-adapter-failure';
import fixture from '../../../../rscore/fixtures/native-tron-receipts-v1.json';
import replacement from '../../fixtures/jurisdiction/tron-financial-replacement.json';

const PRIVATE_KEY = `0x${'11'.repeat(32)}`;
// Match the production boundary. TronWeb 6.4's published ESM protobuf bundle
// relies on undeclared global `proto`; its CommonJS export owns that bootstrap
// correctly and remains deterministic when Bun loads the full test graph.
const tronWebModule: typeof import('tronweb') = createRequire(import.meta.url)('tronweb');
const { TronWeb } = tronWebModule;

/** A signer on a loopback node that gives these native answers, or HTTP 429 for a method without one. */
const withTronNode = async (
  answers: Readonly<Record<string, unknown>>,
  balanceSun: bigint,
  use: (signer: Awaited<ReturnType<typeof createTronSigner>>, origin: string) => Promise<void>,
): Promise<void> => {
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const { pathname } = new URL(request.url);
      if (pathname === '/jsonrpc') {
        const { id, method } = await request.json() as { id: number; method: string };
        if (method === 'eth_getBlockByNumber') return Response.json({ jsonrpc: '2.0', id, result: fixture.solidBlock.result });
        expect(method).toBe('eth_getBalance');
        return Response.json({ jsonrpc: '2.0', id, result: ethers.toQuantity(balanceSun) });
      }
      const answer = answers[pathname.replace('/wallet/', '')];
      return answer === undefined ? new Response('Too many requests', { status: 429 }) : Response.json(answer);
    },
  });
  const rpcUrl = `${server.url.origin}/jsonrpc`;
  const provider = createXlnJsonRpcProvider(rpcUrl, 3448148188);
  try {
    await use(await createTronSigner({ provider, privateKey: PRIVATE_KEY, rpcUrl }), server.url.origin);
  } finally {
    await provider.destroy();
    await server.stop(true);
  }
};

const CALL = { to: `0x${'22'.repeat(20)}`, data: `0x${'33'.repeat(1_000)}` };
const DEPLOYER = `41${'44'.repeat(20)}`;
const PRICED = {
  estimateenergy: { result: { result: true }, energy_required: 600_000 },
  getcontract: { origin_address: DEPLOYER, origin_energy_limit: 300_000, consume_user_resource_percent: 100 },
  getchainparameters: { chainParameter: [
    { key: 'getEnergyFee', value: 100 }, { key: 'getTransactionFee', value: 1_000 },
  ] },
};

test('TRON resource prices use positive whole SUN for Energy and allow free Bandwidth', () => {
  const energy = { key: 'getEnergyFee', value: 100 };
  const bandwidth = { key: 'getTransactionFee', value: 1_000 };
  expect(parseTronPrices([bandwidth, energy])).toEqual({ energy: 100, bandwidth: 1_000 });
  expect(() => parseTronPrices([energy], true)).toThrow('TRON_BANDWIDTH_FEE_UNAVAILABLE');
  for (const missing of [{ key: bandwidth.key }, { ...bandwidth, value: ' ' }]) {
    expect(() => parseTronPrices([energy, missing, bandwidth], true)).toThrow('TRON_BANDWIDTH_FEE_UNAVAILABLE');
  }
  expect(parseTronPrices([energy, { ...bandwidth, value: 0 }], true)).toEqual({ energy: 100, bandwidth: 0 });
  expect(parseTronPrices([energy])).toEqual({ energy: 100, bandwidth: 0 });
  expect(parseTronPrices([energy, { ...bandwidth, value: 0 }]).bandwidth).toBe(0);
  expect(() => parseTronPrices([bandwidth])).toThrow('TRON_ENERGY_FEE_INVALID');
  expect(() => parseTronPrices([{ ...energy, value: 0 }])).toThrow('TRON_ENERGY_FEE_INVALID');
  for (const value of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    expect(() => parseTronPrices([{ ...energy, value }, bandwidth])).toThrow('TRON_ENERGY_FEE_INVALID');
    expect(() => parseTronPrices([energy, { ...bandwidth, value }])).toThrow('TRON_BANDWIDTH_FEE_INVALID');
  }
});

describe('TRON signer boundary', () => {
  test('the signed fee limit is the gas limit at the energy price, so the network takes no more', async () => {
    await withTronNode({ ...PRICED, getnowblock: fixture.solid }, 0n, async signer => {
      const raw = await signer.signTransaction({ ...CALL, gasLimit: 720_000n });
      expect(decodeSignedTronTransaction(raw).feeLimit).toBe(720_000n * 100n);
    });
  });

  test('a signer that cannot pay the fee is told so before anything is signed', async () => {
    // With 20% headroom (720,000 energy), energy costs 72 TRX and 1,350 bytes of bandwidth cost 1.35 TRX.
    const free = { ...PRICED, getaccountresource: { freeNetLimit: 600 } };
    await withTronNode(free, 73_349_999n, async signer => {
      const refused = await signer.estimateGas(CALL).catch((error: unknown) => error);
      expect(classifyJAdapterFailure(refused)).toMatchObject({
        category: 'transient',
        message: 'Not enough TRX for the network fee: 74 TRX needed, 73 TRX in the wallet. ' +
          'Nothing was sent and your money is safe. Add TRX to the wallet that signs.',
      });
    });
    await withTronNode(free, 73_350_000n, async signer => {
      expect(await signer.estimateGas(CALL)).toBe(600_000n);
    });
    const staked = { EnergyLimit: 820_000, EnergyUsed: 100_000, NetLimit: 1_350 };
    await withTronNode({ ...PRICED, getaccountresource: staked }, 0n, async signer => {
      expect(await signer.estimateGas(CALL)).toBe(600_000n);
    });
  });

  test('the energy that the deployer of the contract pays is not asked from the signer', async () => {
    // With 20% headroom (720,000 energy), the deployer's 250,000 cap (below its 40% share) and the signer's
    // 250,000 leave 220,000 energy (22 TRX) plus 1.35 TRX bandwidth to buy.
    const shared = {
      ...PRICED,
      getcontract: { origin_address: DEPLOYER, origin_energy_limit: 300_000, consume_user_resource_percent: 60 },
      getaccountresource: { EnergyLimit: 250_000 },
    };
    await withTronNode(shared, 23_349_999n, async signer => {
      const refused = await signer.estimateGas(CALL).catch((error: unknown) => error);
      expect(classifyJAdapterFailure(refused).message).toContain('24 TRX needed, 23 TRX in the wallet');
    });
    await withTronNode(shared, 23_350_000n, async signer => {
      expect(await signer.estimateGas(CALL)).toBe(600_000n);
    });
    // The node leaves out a percent of zero. With 720,000 headroom energy, deployer (100,000) and signer (100,000)
    // leave 520,000 energy (52 TRX) to buy.
    const small = {
      ...PRICED,
      getcontract: { origin_address: DEPLOYER, origin_energy_limit: 300_000 },
      getaccountresource: { EnergyLimit: 100_000, NetLimit: 1_350 },
    };
    await withTronNode(small, 51_999_999n, async signer => {
      const refused = await signer.estimateGas(CALL).catch((error: unknown) => error);
      expect(classifyJAdapterFailure(refused).message).toContain('52 TRX needed, 51 TRX in the wallet');
    });
    await withTronNode(small, 52_000_000n, async signer => {
      expect(await signer.estimateGas(CALL)).toBe(600_000n);
    });
  });

  test('a node that refuses a read delays a sealed batch and never gives it up', async () => {
    await withTronNode({}, 0n, async (signer, origin) => {
      const unsigned = await signer.signTransaction({ ...CALL, gasLimit: 600_000n }).catch((error: unknown) => error);
      expect(classifyJAdapterFailure(unsigned).category).toBe('transient');
      const web = new TronWeb({ fullHost: origin });
      const unread = await readTronExpiryEvidence(web, signer.provider, replacement.oldRaw).catch((error: unknown) => error);
      expect(classifyJAdapterFailure(unread).category).toBe('transient');
    });
  });

  test('requires an explicit watch-only boundary when a public-chain signer is absent', async () => {
    const config = {
      mode: 'tron' as const,
      chainId: 3448148188,
    };
    expect(() => resolveJAdapterPrivateKey(config)).toThrow('privateKey is required');
    expect(resolveJAdapterPrivateKey({ ...config, watchOnly: true })).toBeUndefined();
  });

  test('the public development key pays only a private loopback node', () => {
    const devChain = { mode: 'rpc' as const, chainId: 31337 };
    // Operators that own the node keep their sponsored key.
    expect(resolveJAdapterPrivateKey({ ...devChain, rpcUrl: 'http://127.0.0.1:8545' })).toBeDefined();
    expect(resolveJAdapterPrivateKey({ ...devChain, rpcUrl: 'http://localhost:8545', watchOnly: true })).toBeDefined();
    // A wallet reaching the chain through a shared endpoint signs with its own Entity key.
    expect(resolveJAdapterPrivateKey({ ...devChain, rpcUrl: 'https://xln.finance/rpc', watchOnly: true })).toBeUndefined();
    expect(resolveJAdapterPrivateKey({ ...devChain, chainId: 31338, rpcUrl: 'https://xln.finance/rpc2', watchOnly: true }))
      .toBeUndefined();
  });

  test('a node on the published testnet pays with its own Entity key, and a local stack keeps its sponsor', () => {
    const published = {} as NonNullable<Parameters<typeof serverRpcAdapterConfig>[2]>;
    const payer = (chainId: number, rpcUrl: string, stack?: typeof published) =>
      resolveJAdapterPrivateKey(serverRpcAdapterConfig(chainId, rpcUrl, stack));
    expect(payer(31337, 'https://xln.finance/rpc', published)).toBeUndefined();
    expect(payer(31338, 'https://xln.finance/rpc2', published)).toBeUndefined();
    expect(payer(31337, 'http://127.0.0.1:8545', published)).toBeDefined();
    expect(payer(31337, 'http://127.0.0.1:8545')).toBeDefined();
  });

  test('derives the same EVM caller from Ethereum and TRON address formats', async () => {
    const provider = createXlnJsonRpcProvider('http://127.0.0.1:1/jsonrpc', 3448148188);
    const signer = await createTronSigner({
      provider,
      privateKey: PRIVATE_KEY,
      rpcUrl: 'http://127.0.0.1:1/jsonrpc',
    });
    expect(await signer.getAddress()).toBe(new ethers.Wallet(PRIVATE_KEY).address);
    await provider.destroy();
  });

  test('refuses a fee limit the signed-wire decoder would reject', async () => {
    const provider = createXlnJsonRpcProvider('http://127.0.0.1:1/jsonrpc', 3448148188);
    const previous = process.env['TRON_FEE_LIMIT'];
    process.env['TRON_FEE_LIMIT'] = '20000000000';
    try {
      await expect(createTronSigner({
        provider,
        privateKey: PRIVATE_KEY,
        rpcUrl: 'http://127.0.0.1:1/jsonrpc',
      })).rejects.toThrow('TRON_FEE_LIMIT_INVALID:20000000000:max=15000000000');
    } finally {
      if (previous === undefined) delete process.env['TRON_FEE_LIMIT'];
      else process.env['TRON_FEE_LIMIT'] = previous;
      await provider.destroy();
    }
  });

  test('rejects contract creation before requesting native transaction preparation', async () => {
    const provider = createXlnJsonRpcProvider('http://127.0.0.1:1/jsonrpc', 3448148188);
    const signer = await createTronSigner({
      provider,
      privateKey: PRIVATE_KEY,
      rpcUrl: 'http://127.0.0.1:1/jsonrpc',
    });
    await expect(signer.signTransaction({})).rejects.toThrow('TRON_CONTRACT_CREATION_USES_DEPLOY_MATRIX');
    await provider.destroy();
  });

  test('real native TRX wire preserves owner, amount, TAPOS and SHA256 signature without an energy fee', async () => {
    const web = new TronWeb({ fullHost: 'http://127.0.0.1:1', privateKey: PRIVATE_KEY.slice(2) });
    const header = parseNativeTronHeader(fixture.solid);
    assertTronRpcHeaderBinding(header, fixture.solidBlock.result);
    const blockHeader = {
      ref_block_bytes: ethers.toBeHex(header.blockNumber, 8).slice(-4),
      ref_block_hash: header.blockHash.slice(18, 34),
      timestamp: header.timestamp,
      expiration: header.timestamp + 60_000,
    };
    // Actual SDK protobuf creation/signing is offline when supplied a captured header.
    // This is wire evidence; live sendTransaction broadcast remains an integration gate.
    const unsigned = await web.transactionBuilder.sendTrx(
      `41${'22'.repeat(20)}`, 1, web.defaultAddress.hex, { blockHeader },
    );
    const signed = await web.trx.sign(unsigned, PRIVATE_KEY.slice(2));
    const encoded = encodeSignedTronTransaction(web, signed);
    const template = web.utils.transaction.txJsonToPb(signed);
    const codec = template.constructor as { deserializeBinary(bytes: Uint8Array): typeof template };
    const decoded = codec.deserializeBinary(ethers.getBytes(`0x${encoded}`));
    const raw = web.utils.transaction.txPbToRawDataHex(decoded);
    expect(raw.toLowerCase()).toBe(signed.raw_data_hex.toLowerCase());
    expect(ethers.sha256(`0x${raw}`).slice(2)).toBe(signed.txID);
    expect(decoded.getSignatureList().map((signature: Uint8Array) => ethers.hexlify(signature).slice(2)))
      .toEqual(signed.signature.map(signature => signature.toLowerCase()));
    expect(ethers.recoverAddress(`0x${signed.txID}`, `0x${signed.signature[0]}`))
      .toBe(new ethers.Wallet(PRIVATE_KEY).address);
    expect(signed.raw_data.contract[0]?.type).toBe('TransferContract');
    expect(signed.raw_data.contract[0]?.parameter.value).toEqual({
      owner_address: web.defaultAddress.hex,
      to_address: `41${'22'.repeat(20)}`,
      amount: 1,
    });
    expect(signed.raw_data.ref_block_bytes).toBe(blockHeader.ref_block_bytes);
    expect(signed.raw_data.ref_block_hash).toBe(blockHeader.ref_block_hash);
    expect(signed.raw_data.expiration).toBe(blockHeader.expiration);
    expect(signed.raw_data.fee_limit).toBeUndefined();
  });
});
