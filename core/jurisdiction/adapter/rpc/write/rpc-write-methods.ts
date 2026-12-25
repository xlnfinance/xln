import { toEntityId } from '../../../../protocol/identity';
import { ethers, type Signer } from 'ethers';

import { prepareSignedBatch } from '../../../../hanko/batch';
import { decodeJBatch, type JBatch } from '../../../machine/batch';
import { parseReceiptLogsToJEvents } from '../../../machine/events/log-decoder';
import { DEV_CHAIN_IDS } from '../../chain-ids';
import {
  HASH_LADDER_REVEAL_GAS_FLOOR,
  processBatchGasFloor,
} from '../../rpc-public';
import {
  eventCarriers,
  type RpcReceipt,
  type TxOverrides,
  type UntypedNonPayableMethod,
} from '../rpc-boundary';
import type { RpcChainIo } from '../rpc-chain-io';
import type { RpcContractStack } from '../rpc-contract-stack';
import type { RpcTransactionSequencer } from './rpc-transaction-sequencer';
import type { JAdapter, JBatchReceipt, JEvent, JReserveMint, JAdapterConfig } from '../../types';
import { createRpcExternalDeposit } from './rpc-external-deposit';

export type RpcWriteMethods = Pick<
  JAdapter,
  | 'processBatch' | 'enforceDebts' | 'registerHashLadderReveal'
  | 'debugFundReserves' | 'debugFundReservesBatch' | 'externalTokenToReserve'
>;

export type RpcWriteContext = {
  config: JAdapterConfig;
  provider: ethers.JsonRpcProvider;
  signer: Signer;
  chainIo: RpcChainIo;
  stack: RpcContractStack;
  sequencer: RpcTransactionSequencer;
  mintDebugEnabled: boolean;
  isQuiet(): boolean;
};

const sendTypedTx = async (
  context: RpcWriteContext,
  label: string,
  method: unknown,
  args: unknown[],
  options: {
    gasFloor?: bigint;
    txNonce: number | null;
    resetSignerNonce: boolean;
  },
): Promise<RpcReceipt> => {
  const txMethod = method as UntypedNonPayableMethod;
  const gasLimit = await context.chainIo.estimateGas(
    () => txMethod.estimateGas(...args),
    options.gasFloor,
  );
  if (options.resetSignerNonce) await context.sequencer.reset();
  const feeOverrides = await context.chainIo.buildFeeOverrides();
  const nonce: Pick<TxOverrides, 'nonce'> = options.txNonce === null ? {} : { nonce: options.txNonce };
  return context.chainIo.waitForReceipt(await txMethod(...args, { gasLimit, ...nonce, ...feeOverrides }), label);
};

const batchSignerPrivateKey = (context: RpcWriteContext): string => {
  if (context.config.privateKey) return context.config.privateKey;
  const key = (context.signer as ethers.Wallet | { privateKey?: string }).privateKey;
  if (typeof key === 'string' && key.startsWith('0x')) return key;
  throw new Error('[JAdapter:rpc] processBatch requires a signer private key for Hanko signing');
};

const processRpcSignedBatch = async (
  context: RpcWriteContext,
  entityId: string,
  batch: JBatch,
  txSigner?: Signer,
  signingKey?: string,
): Promise<JBatchReceipt> => {
  const activeSigner = txSigner ?? context.signer;
  return context.sequencer.runFor(activeSigner, async () => {
    try {
      const paddedEntityId = toEntityId(entityId);
      const currentNonce = await context.stack.depository.entityNonces(paddedEntityId);
      const prepared = prepareSignedBatch(
        batch,
        paddedEntityId,
        signingKey ?? batchSignerPrivateKey(context),
        BigInt(context.config.chainId),
        await context.stack.depository.getAddress(),
        currentNonce,
      );
      const depository = txSigner
        ? context.stack.depository.connect(txSigner)
        : context.stack.depository;
      const gasLimit = await context.chainIo.estimateGas(
        () => depository.processBatch.estimateGas(
          paddedEntityId,
          prepared.encodedBatch,
          prepared.hankoData,
          prepared.nextNonce,
        ),
        processBatchGasFloor(batch),
      );
      const tx = await depository.processBatch(
        paddedEntityId,
        prepared.encodedBatch,
        prepared.hankoData,
        prepared.nextNonce,
        {
          gasLimit,
          nonce: await context.sequencer.allocateFor(activeSigner),
          ...await context.chainIo.buildFeeOverrides(),
        },
      );
      const receipt = await context.chainIo.waitForReceipt(tx, 'processBatch');
      return {
        txHash: receipt.hash,
        blockNumber: receipt.blockNumber,
        events: parseReceiptLogsToJEvents(
          receipt,
          eventCarriers(context.stack.depository, context.stack.entityRegistry),
        ),
      };
    } catch (error) {
      await context.sequencer.resetFor(activeSigner);
      throw error;
    }
  });
};

const createCoreWriteMethods = (
  context: RpcWriteContext,
): Pick<RpcWriteMethods, 'processBatch' | 'enforceDebts' | 'registerHashLadderReveal'> => ({
  async processBatch(entityId, encodedBatch, hankoData, nonce) {
    return context.sequencer.run(async () => {
      try {
        const batch = decodeJBatch(encodedBatch);
        const receipt = await sendTypedTx(
          context,
          'processBatch',
          context.stack.depository.processBatch,
          [toEntityId(entityId), encodedBatch, hankoData, nonce],
          {
            gasFloor: processBatchGasFloor(batch),
            txNonce: await context.sequencer.allocate(),
            resetSignerNonce: true,
          },
        );
        return {
          txHash: receipt.hash,
          blockNumber: receipt.blockNumber,
          events: parseReceiptLogsToJEvents(
            receipt,
            eventCarriers(context.stack.depository, context.stack.entityRegistry),
          ),
        };
      } catch (error) {
        await context.sequencer.reset();
        throw error;
      }
    });
  },
  async enforceDebts(entityId, tokenId, maxIterations = 100n, signerPrivateKey) {
    const signer = signerPrivateKey
      ? await context.chainIo.signerForPrivateKey(ethers.hexlify(signerPrivateKey))
      : context.signer;
    await context.sequencer.runFor(signer, async () => {
      try {
        await sendTypedTx(
          context,
          'enforceDebts',
          context.stack.depository.connect(signer).enforceDebts,
          [entityId, BigInt(tokenId), BigInt(maxIterations)],
          {
            txNonce: await context.sequencer.allocateFor(signer),
            resetSignerNonce: false,
          },
        );
      } catch (error) {
        await context.sequencer.resetFor(signer);
        throw error;
      }
    });
  },
  async registerHashLadderReveal(signerPrivateKey, registration) {
    const signer = await context.chainIo.signerForPrivateKey(ethers.hexlify(signerPrivateKey));
    const depository = context.stack.depository.connect(signer);
    const gasLimit = await context.chainIo.estimateGas(
      () => depository.registerHashLadderReveal.estimateGas(registration), HASH_LADDER_REVEAL_GAS_FLOOR);
    const receipt = await context.sequencer.runFor(signer, () =>
      context.sequencer.send(signer, 'registerHashLadderReveal', async (nonce, fees) => {
        // What this payer has signed or sent goes first. A reveal behind it would only wait, and could be paid for twice.
        if (nonce > 0 && nonce > await context.provider.getTransactionCount(signer, 'latest')) {
          throw new Error('REVEAL_WAITS_FOR_EARLIER_TRANSACTIONS');
        }
        return depository.registerHashLadderReveal(registration, { gasLimit, nonce, ...fees });
      }));
    return receipt.hash;
  },
});

const createDebugWriteMethods = (
  context: RpcWriteContext,
): Pick<RpcWriteMethods, 'debugFundReserves' | 'debugFundReservesBatch'> => {
  const mint = async (entry: JReserveMint): Promise<JEvent[]> => {
    const receipt = await sendTypedTx(
      context,
      'mintToReserve',
      context.stack.depository.mintToReserve,
      [entry.entityId, BigInt(entry.tokenId), entry.amount],
      {
        txNonce: await context.sequencer.allocate(),
        resetSignerNonce: false,
      },
    );
    return parseReceiptLogsToJEvents(receipt, eventCarriers(context.stack.depository));
  };
  return {
    async debugFundReserves(entityId, tokenId, amount) {
      if (!DEV_CHAIN_IDS.has(context.config.chainId)) {
        throw new Error('debugFundReserves only available on configured dev chains - use real token deposits');
      }
      return context.sequencer.run(async () => {
        try {
          return await mint({ entityId, tokenId, amount });
        } catch (error) {
          await context.sequencer.reset();
          throw error;
        }
      });
    },
    async debugFundReservesBatch(mints) {
      if (!DEV_CHAIN_IDS.has(context.config.chainId)) {
        throw new Error('debugFundReservesBatch only available on configured dev chains');
      }
      const [first] = mints;
      if (!first) return [];
      if (context.mintDebugEnabled && !context.isQuiet()) {
        console.log(
          `[JAdapter:rpc] mintToReserve loop start chainId=${context.config.chainId} count=${mints.length} ` +
            `first=${JSON.stringify({ ...first, amount: first.amount.toString() })}`,
        );
      }
      return context.sequencer.run(async () => {
        try {
          const events: JEvent[] = [];
          for (const entry of mints) events.push(...await mint(entry));
          return events;
        } catch (error) {
          await context.sequencer.reset();
          throw error;
        }
      });
    },
  };
};

export const createRpcWriteMethods = (context: RpcWriteContext): RpcWriteMethods => ({
  ...createCoreWriteMethods(context),
  ...createDebugWriteMethods(context),
  ...createRpcExternalDeposit(
    context,
    (entityId, batch, signer, signingKey) =>
      processRpcSignedBatch(context, entityId, batch, signer, signingKey),
  ),
});
