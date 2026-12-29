/**
 * BrowserVM Ethers Provider
 * Wraps BrowserVM to provide ethers.js-compatible RPC interface
 *
 * @license AGPL-3.0
 * Copyright (C) 2025 XLN Finance
 */

import { ethers } from 'ethers';
import { createAddressFromString } from '@ethereumjs/util';
import type { BrowserVmEthersProviderTarget } from '../types';
import { toUnixMs, unixMsToUnixSFloor } from '../../../protocol/units';

const requireBrowserVmChainId = (browserVM: BrowserVmEthersProviderTarget): number => {
  if (typeof browserVM.getChainId !== 'function') {
    throw new Error('BROWSERVM_ETHERS_CHAIN_ID_UNAVAILABLE');
  }
  const raw = browserVM.getChainId();
  const chainId = typeof raw === 'bigint' ? Number(raw) : raw;
  if (!Number.isSafeInteger(chainId) || chainId <= 0) {
    throw new Error(`BROWSERVM_ETHERS_CHAIN_ID_INVALID:${String(raw)}`);
  }
  return chainId;
};

const buildBrowserVmReceipt = (
  browserVM: BrowserVmEthersProviderTarget,
  hash: string,
): Record<string, unknown> | null => {
  const receipt = browserVM.getTransactionReceipt(hash);
  if (!receipt) return null;
  const blockLogOffset = browserVM.getBlockLogOffset(receipt);
  return {
    to: receipt.to,
    from: receipt.from,
    contractAddress: receipt.contractAddress,
    hash: receipt.transactionHash,
    index: receipt.transactionIndex,
    blockHash: receipt.blockHash,
    blockNumber: receipt.blockNumber,
    logsBloom: receipt.logsBloom,
    gasUsed: receipt.gasUsed !== undefined ? BigInt(receipt.gasUsed) : BigInt(receipt.cumulativeGasUsed ?? 0),
    cumulativeGasUsed: BigInt(receipt.cumulativeGasUsed ?? receipt.gasUsed ?? 0),
    gasPrice: 1n,
    status: receipt.status,
    type: receipt.type,
    logs: receipt.logs.map(log => ({
      transactionIndex: receipt.transactionIndex,
      blockNumber: log.blockNumber,
      transactionHash: log.transactionHash,
      address: log.address,
      topics: log.topics,
      data: log.data,
      logIndex: blockLogOffset + log.logIndex,
      blockHash: receipt.blockHash,
      removed: false,
    })),
  };
};

const buildBrowserVmBlock = (browserVM: BrowserVmEthersProviderTarget): Record<string, unknown> => {
  const zeroHash = `0x${'0'.repeat(64)}`;
  return {
    hash: browserVM.getBlockHash?.() ?? zeroHash,
    parentHash: zeroHash,
    number: Number(browserVM.getBlockNumber?.() ?? 0),
    timestamp: unixMsToUnixSFloor(toUnixMs(browserVM.getBlockTimestamp?.() ?? 0)),
    nonce: '0x0000000000000000',
    difficulty: 0n,
    gasLimit: browserVM.getBlockGasLimit(),
    gasUsed: 0n,
    miner: '0x0000000000000000000000000000000000000000',
    extraData: '0x',
    baseFeePerGas: 1n,
    transactions: [],
  };
};

export class BrowserVMEthersProvider extends ethers.AbstractProvider {
  private browserVM: BrowserVmEthersProviderTarget;
  private _network: ethers.Network;

  constructor(browserVM: unknown) {
    // BrowserVM mutates synchronously. Ethers' default 250 ms provider cache
    // can therefore return a pre-transaction nonce and make a durable retry
    // rebroadcast an already-consumed nonce.
    super(undefined, { cacheTimeout: -1 });
    this.browserVM = browserVM as BrowserVmEthersProviderTarget;
    const chainId = requireBrowserVmChainId(this.browserVM);
    this._network = new ethers.Network('browservm', chainId);
  }

  override async _detectNetwork(): Promise<ethers.Network> {
    return this._network;
  }

  async send(method: string, params: unknown[]): Promise<unknown> {
    if (method !== 'evm_mine') {
      throw new Error(`BROWSERVM_RPC_METHOD_UNSUPPORTED:${method}`);
    }
    if (params.length !== 0) {
      throw new Error(`BROWSERVM_EVM_MINE_PARAMS_UNSUPPORTED:${params.length}`);
    }
    if (typeof this.browserVM.mineEmptyBlock !== 'function') {
      throw new Error('BROWSERVM_EMPTY_BLOCK_MINING_UNAVAILABLE');
    }
    await this.browserVM.mineEmptyBlock();
    return '0x0';
  }

  override async _perform<T = unknown>(req: ethers.PerformActionRequest): Promise<T> {
    const asResponse = (value: unknown): T => value as T;
    if (String(req.method) === 'getFeeData') {
      return asResponse({
        gasPrice: 1000000000n,
        maxFeePerGas: 1000000000n,
        maxPriorityFeePerGas: 1000000000n,
      });
    }
    switch (req.method) {
      case 'chainId':
        return asResponse(requireBrowserVmChainId(this.browserVM));

      case 'getBlockNumber':
        return asResponse(Number(this.browserVM.getBlockNumber?.() ?? 0));

      case 'getGasPrice':
        return asResponse(1000000000n); // 1 gwei

      case 'getPriorityFee':
        return asResponse(1000000000n); // 1 gwei

      case 'getTransactionCount': {
        const txCountAccount = await this.browserVM.runExclusiveVmOperation(() =>
          this.browserVM.vm.stateManager.getAccount(createAddressFromString(ethers.getAddress(req.address))),
        );
        return asResponse(Number(txCountAccount?.nonce || 0n));
      }

      case 'getBalance': {
        const account = await this.browserVM.runExclusiveVmOperation(() =>
          this.browserVM.vm.stateManager.getAccount(createAddressFromString(ethers.getAddress(req.address))),
        );
        return asResponse(account?.balance || 0n);
      }

      case 'getCode': {
        const code = await this.browserVM.runExclusiveVmOperation(() =>
          this.browserVM.vm.stateManager.getCode(createAddressFromString(ethers.getAddress(req.address))),
        );
        return asResponse(ethers.hexlify(code));
      }

      case 'call': {
        if (!req.transaction.to) {
          throw new Error('BROWSERVM_CALL_TARGET_MISSING');
        }
        const result = await this.browserVM.runReadOnlyCall({
          to: createAddressFromString(ethers.getAddress(req.transaction.to)),
          caller: req.transaction.from
            ? createAddressFromString(ethers.getAddress(req.transaction.from))
            : this.browserVM.deployerAddress,
          data: ethers.getBytes(req.transaction.data || '0x'),
          gasLimit: req.transaction.gasLimit || 100000n,
        });

        if (result.execResult.exceptionError) {
          const returnData = ethers.hexlify(result.execResult.returnValue);
          throw Object.assign(
            new Error(`Call failed: ${result.execResult.exceptionError}:returnData=${returnData}`),
            { code: 'CALL_EXCEPTION', data: returnData },
          );
        }

        return asResponse(ethers.hexlify(result.execResult.returnValue));
      }

      case 'broadcastTransaction': {
        // Execute state-changing transaction via browserVM
        const txHash = await this.browserVM.executeSignedTx(req.signedTransaction);
        return asResponse(txHash);
      }

      case 'getTransactionReceipt': {
        return asResponse(buildBrowserVmReceipt(this.browserVM, req.hash));
      }

      case 'getTransaction':
        // BrowserVM doesn't store full tx data
        return asResponse(null);

      case 'estimateGas': {
        if (!req.transaction.to) {
          throw new Error('BROWSERVM_ESTIMATE_GAS_CONTRACT_CREATION_UNSUPPORTED');
        }
        const data = ethers.getBytes(req.transaction.data || '0x');
        const result = await this.browserVM.runReadOnlyCall({
          to: createAddressFromString(ethers.getAddress(req.transaction.to)),
          caller: req.transaction.from
            ? createAddressFromString(ethers.getAddress(req.transaction.from))
            : this.browserVM.deployerAddress,
          data,
          gasLimit: 30_000_000n,
          value: req.transaction.value ?? 0n,
        });
        if (result.execResult.exceptionError) {
          throw new Error(`BROWSERVM_ESTIMATE_GAS_FAILED:${String(result.execResult.exceptionError)}`);
        }
        const zeroBytes = data.reduce((count, byte) => count + (byte === 0 ? 1 : 0), 0);
        const nonZeroBytes = data.length - zeroBytes;
        const intrinsicGas = 21_000n + BigInt(zeroBytes * 4 + nonZeroBytes * 16);
        const calldataFloorGas = 21_000n + BigInt(zeroBytes * 10 + nonZeroBytes * 40);
        const measured = result.execResult.executionGasUsed + intrinsicGas;
        const effective = measured > calldataFloorGas ? measured : calldataFloorGas;
        return asResponse((effective * 120n) / 100n + 10_000n);
      }

      case 'getBlock': {
        return asResponse(buildBrowserVmBlock(this.browserVM));
      }

      case 'getLogs': {
        return asResponse(this.browserVM.getLogs?.(req.filter) ?? []);
      }

      default:
        throw new Error(`Unsupported method: ${req.method}`);
    }
  }
}
