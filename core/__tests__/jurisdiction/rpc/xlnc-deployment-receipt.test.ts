import { expect, test } from 'bun:test';
import { encodeRlp, id, toBeHex, toQuantity, Wallet, ZeroAddress, ZeroHash } from 'ethers';
import { EntityRegistry__factory } from '../../../../jurisdictions/typechain-types/index.ts';
import { XLNC_CHAIN_ID, XLNC_GAS_LIMIT, XLNC_MAINNET_CHAIN_ID } from '../../../jurisdiction/adapter/chain-ids';
import { RpcTransportUnavailableError } from '../../../protocol/errors/j-adapter-failure';
import { XLNC_OBSERVER_RPC, XLNC_PUBLIC_RPC } from '../../../jurisdiction/adapter/kernel/xlnc-rpc';
import { ethereumHeaderHash } from '../../../jurisdiction/adapter/rpc/state-anchor/rpc-header-hash';
import { deploymentReceipts, readXlncCreation } from '../../../jurisdiction/adapter/rpc/xlnc-deployment-receipt';
import { computeCanonicalReceiptsRoot, verifyCanonicalReceiptProof } from '../../../jurisdiction/machine/receipt-codec';

const registry = toBeHex(3, 20);
const point = { number: 7, hash: id('checkpoint'), genesisHash: id('genesis'), stateRoot: id('state') };

test('only an empty local 2050 observer reply is eligible for deployment evidence', async () => {
  const config = { mode: 'rpc' as const, chainId: XLNC_MAINNET_CHAIN_ID, rpcUrl: XLNC_OBSERVER_RPC };
  for (const input of [undefined, false, {}, [{ contractAddress: ZeroAddress }], [{ status: '0x0' }]]) {
    expect(await deploymentReceipts(config, input, registry, 2)).toBe(input);
  }
  for (const other of [
    { ...config, chainId: XLNC_CHAIN_ID }, { ...config, chainId: 1 }, { ...config, rpcUrl: XLNC_PUBLIC_RPC },
    { ...config, rpcUrl: XLNC_OBSERVER_RPC + '/other' }, { ...config, mode: 'anvil' as const },
  ]) {
    for (const missing of [null, []]) expect(await deploymentReceipts(other, missing, registry, 2)).toBe(missing);
  }
});

async function evidence() {
  const validator = Wallet.createRandom();
  const iface = EntityRegistry__factory.createInterface();
  const event = iface.encodeEventLog(iface.getEvent('FoundationBootstrapped'), [validator.address, id('board'), 1n, 2n]);
  const tx = { blockNumber: '0x2', transactionHash: id('create'), transactionIndex: '0x0' };
  const logsBloom = '0x' + 'ff'.repeat(256);
  const creation = {
    ...tx, contractAddress: registry, to: null, status: '0x1', cumulativeGasUsed: '0x18000', logsBloom,
    logs: [{ ...tx, ...event, address: registry }],
  };
  const root = await computeCanonicalReceiptsRoot([creation]);
  function header(number: number, parentHash: string, receiptsRoot: string) {
    const extra = (seals: string[]) => encodeRlp([ZeroHash, [validator.address], [], '0x', seals]);
    const body = {
      number: toQuantity(number), parentHash, receiptsRoot, sha3Uncles: id('uncles'), miner: ZeroAddress,
      stateRoot: id('storage'), transactionsRoot: id('transactions'), logsBloom, difficulty: '0x1',
      gasLimit: toQuantity(XLNC_GAS_LIMIT), gasUsed: '0x18000', timestamp: '0x12', extraData: extra([]),
      mixHash: '0x63746963616c2062797a616e74696e65206661756c7420746f6c6572616e6365',
      nonce: toBeHex(0, 8), transactions: [tx.transactionHash],
    };
    const hash = ethereumHeaderHash(body);
    return { ...body, hash, extraData: extra([validator.signingKey.sign(hash).serialized]) };
  }
  const parent = header(1, point.genesisHash, id('previous'));
  const block = header(2, parent.hash, root);
  const receipt = { ...creation, blockHash: block.hash, logs: creation.logs.map(log => ({ ...log, blockHash: block.hash })) };
  const headers = new Map<unknown, unknown>([
    ['0x0', { number: '0x0', hash: point.genesisHash }], ['0x1', parent], ['0x2', block],
    ['0x7', { number: '0x7', hash: point.hash, stateRoot: point.stateRoot }],
  ]);
  return { receipt, headers, root };
}

test('the sole historical read verifies the constructor log, creation receipt and its QBFT block', async () => {
  const { receipt, headers, root } = await evidence();
  const requested: unknown[] = [];
  const read = (change = {}, chainId: number = XLNC_MAINNET_CHAIN_ID) => async (method: string, params: readonly unknown[]) => {
    if (method === 'eth_chainId') return toQuantity(chainId);
    if (method === 'eth_getBlockByNumber') return headers.get(params[0]);
    if (method !== 'eth_getBlockReceipts') throw new Error('Unexpected method');
    requested.push(params);
    return [{ ...receipt, ...change }];
  };
  // The public archive can lag behind the local observer even with a matching genesis.
  const checkpoint = headers.get('0x7');
  headers.set('0x7', null);
  await expect(readXlncCreation(point, registry, 2, read())).rejects.toBeInstanceOf(RpcTransportUnavailableError);
  await expect(readXlncCreation({ ...point, genesisHash: ZeroHash }, registry, 2, read())).rejects.toThrow('XLNC_CHECKPOINT_MISMATCH');
  await expect(readXlncCreation(point, registry, 2, read({}, XLNC_CHAIN_ID))).rejects.not.toBeInstanceOf(RpcTransportUnavailableError);
  for (const bad of [undefined, {}, { ...point, number: '0x6' }, { ...point, number: '0x7', stateRoot: ZeroHash }]) {
    headers.set('0x7', bad);
    await expect(readXlncCreation(point, registry, 2, read())).rejects.toThrow('XLNC_CHECKPOINT_MISMATCH');
  }
  expect(requested).toHaveLength(0);
  headers.set('0x7', checkpoint);
  const result = await readXlncCreation(point, registry, 2, read());
  expect(requested).toEqual([['0x2']]);
  expect(result.receipt).toEqual(receipt);
  expect(result.proof.receiptsRoot).toBe(root);
  await verifyCanonicalReceiptProof(result.proof);
  for (const changed of [{ contractAddress: ZeroAddress }, { to: registry }, { blockHash: ZeroHash },
    { logs: [] }, { status: '0x0' }, { cumulativeGasUsed: '0x18001' }]) {
    await expect(readXlncCreation(point, registry, 2, read(changed))).rejects.toThrow();
  }
  await expect(readXlncCreation(point, ZeroAddress, 2, read())).rejects.toThrow('BOOTSTRAP_MISSING');
  const before = requested.length;
  for (const change of [{ genesisHash: ZeroHash }, { hash: ZeroHash }, { stateRoot: ZeroHash }, { number: 2 }]) {
    await expect(readXlncCreation({ ...point, ...change }, registry, 2, read())).rejects.toThrow();
  }
  await expect(readXlncCreation(point, registry, 2, read({}, XLNC_CHAIN_ID))).rejects.toThrow();
  expect(requested.length).toBe(before);
});
