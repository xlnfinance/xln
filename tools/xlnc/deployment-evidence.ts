import { getCreateAddress, isHexString, keccak256, toQuantity, ZeroHash, type JsonRpcProvider } from 'ethers';
import { isRecord } from '../../core/support/boundary-guards';
import {
  JURISDICTION_STACK_VERSION,
  type StackContractName,
} from '../../core/jurisdiction/adapter/stack-manager/types';
import { decodeStackProtocolManifest } from '../../core/jurisdiction/adapter/stack-manager/validation';
import { verifyStackProtocolBytecode } from '../../core/jurisdiction/adapter/stack-manager/verification';
import { EntityRegistry__factory } from '../../jurisdictions/typechain-types';
import { GAS_LIMIT, type Network } from './network';

// Besu QBFT can omit blobGasUsed. Require full transactions and inspect every type in either case.
export function executionBlock(block: unknown, number: number) {
  if (!isRecord(block)) throw new Error(`XLNC_DEPLOY_BLOCK_INVALID:${number}`);
  const { hash, stateRoot, gasLimit, gasUsed, transactions } = block;
  if (
    block['number'] !== toQuantity(number) ||
    !isHexString(hash, 32) ||
    hash === ZeroHash ||
    !isHexString(stateRoot, 32) ||
    stateRoot === ZeroHash ||
    gasLimit !== toQuantity(GAS_LIMIT) ||
    !isHexString(gasUsed) ||
    !Number.isSafeInteger(Number(gasUsed)) ||
    Number(gasUsed) > GAS_LIMIT ||
    !Array.isArray(transactions)
  )
    throw new Error(`XLNC_DEPLOY_BLOCK_INVALID:${number}`);
  if ('blobGasUsed' in block && block['blobGasUsed'] !== '0x0') throw new Error(`XLNC_BLOB_GAS_MISMATCH:${number}`);
  const hashes = transactions.map((tx: unknown) => {
    if (
      !isRecord(tx) ||
      !isHexString(tx['hash'], 32) ||
      tx['hash'] === ZeroHash ||
      (tx['type'] !== '0x0' && tx['type'] !== '0x1' && tx['type'] !== '0x2')
    )
      throw new Error(`XLNC_TX_TYPE_INVALID:${number}`);
    return tx['hash'];
  });
  return { hash, stateRoot, transactions: hashes };
}

async function readExecutionBlock(provider: JsonRpcProvider, height: number) {
  return executionBlock(await provider.send('eth_getBlockByNumber', [toQuantity(height), true]), height);
}

export type Providers = readonly [JsonRpcProvider, ...JsonRpcProvider[]];

export async function agreedBlock(providers: readonly JsonRpcProvider[], height: number) {
  const deadline = performance.now() + 12000;
  while ((await Promise.all(providers.map(p => p.getBlockNumber()))).some(n => n < height)) {
    if (performance.now() >= deadline) throw new Error(`XLNC_FULL_NODE_SYNC_TIMEOUT:${height}`);
    await Bun.sleep(100);
  }
  const blocks = await Promise.all(providers.map(p => readExecutionBlock(p, height)));
  const first = blocks[0];
  if (!first || blocks.some(b => b.hash !== first.hash || b.stateRoot !== first.stateRoot))
    throw new Error(`XLNC_ROOT_MISMATCH:${height}`);
  return { hash: first.hash, stateRoot: first.stateRoot };
}

/** Read actual receipts and deployed code; gas lower bounds are not deployment evidence. */
async function readReceipts(providers: Providers, first: number, height: number, deployer: string) {
  const receipts = [];
  for (let number = first; number <= height; number += 1) {
    const block = await readExecutionBlock(providers[0], number);
    for (const hash of block.transactions) {
      const receipt = await providers[0].getTransactionReceipt(hash);
      if (
        !receipt ||
        receipt.status !== 1 ||
        receipt.hash !== hash ||
        receipt.from !== deployer ||
        receipt.blockNumber !== number ||
        receipt.blockHash !== block.hash ||
        receipt.gasUsed > BigInt(GAS_LIMIT)
      )
        throw new Error(`XLNC_DEPLOY_RECEIPT_INVALID:${hash}`);
      const address = receipt.contractAddress;
      let codeHash: string | null = null;
      if (address) {
        if (getCreateAddress({ from: deployer, nonce: receipts.length }) !== address)
          throw new Error('XLNC_CREATE_ADDRESS');
        const codes = await Promise.all(providers.map(provider => provider.getCode(address, height)));
        if (!codes[0] || codes[0] === '0x' || codes.some(code => code !== codes[0]))
          throw new Error(`XLNC_DEPLOY_CODE_MISMATCH:${address}`);
        codeHash = keccak256(codes[0]);
      }
      receipts.push({ hash, blockNumber: number, gasUsed: receipt.gasUsed.toString(), address, codeHash });
    }
  }
  // Every deployment must be present, followed by exactly one registry binding.
  const count = creationOrder.length;
  if (receipts.length !== count + 1 || receipts.slice(0, count).some(r => !r.address) || receipts[count]?.address !== null)
    throw new Error('XLNC_DEPLOYMENT_SEQUENCE_INVALID');
  return receipts;
}

// rpc-contract-stack.ts deploys these in nonce order. Match each runtime against the linked compiler output.
const creationOrder = [
  'account',
  'hankoVerifier',
  'entityRegistryOps',
  'entityRegistry',
  'clauseEvaluator',
  'depositoryOps',
  'hashLadderRegistry',
  'depository',
] as const satisfies readonly StackContractName[];

export async function readDeploymentEvidence(
  { chainId }: Network,
  providers: Providers,
  first: number,
  height: number,
  deployer: string,
) {
  const deploymentReceipts = await readReceipts(providers, first, height, deployer);
  const stack = decodeStackProtocolManifest({
    stackVersion: JURISDICTION_STACK_VERSION,
    chainId,
    deployer,
    foundationRecipient: deployer,
    entityRegistryDeploymentBlock: deploymentReceipts[creationOrder.indexOf('entityRegistry')]?.blockNumber,
    contracts: Object.fromEntries(creationOrder.map((name, i) => [name, deploymentReceipts[i]?.address])),
    evmContracts: Object.fromEntries(
      creationOrder.map((name, i) => {
        const r = deploymentReceipts[i];
        return [name, { address: r?.address, deploymentBlock: r?.blockNumber, transactionHash: r?.hash }];
      }),
    ),
  });
  const binding = deploymentReceipts[creationOrder.length];
  const call = binding && (await providers[0].getTransaction(binding.hash));
  const expected = EntityRegistry__factory.createInterface().encodeFunctionData('bindShareDepository', [
    stack.contracts.depository,
  ]);
  if (
    !call ||
    call.from !== deployer ||
    call.to !== stack.contracts.entityRegistry ||
    call.nonce !== creationOrder.length ||
    call.data !== expected ||
    call.value !== 0n ||
    call.chainId !== BigInt(chainId)
  )
    throw new Error('XLNC_INVALID_BINDING');
  const verified = await verifyStackProtocolBytecode(providers[0], stack, 1);
  const runtimeCodeHashes = Object.fromEntries(verified.map(item => [item.name, item.runtimeCodeHash]));
  return { ...stack, stackVersion: JURISDICTION_STACK_VERSION, runtimeCodeHashes, deploymentReceipts };
}
