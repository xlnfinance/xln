import { createEntityInboxes } from '../events/entity-inbox';
import type { LogPageWidths } from '../receipt/log-pages';
import {
  createNativeTronClient,
  readTronExpiryEvidence,
} from '../operations/tron-authority';
import { broadcastPreparedRpcTransaction } from './write/prepared/prepared-broadcast';
import { ethers, type Provider, type Signer } from 'ethers';
import type { BrowserVMProvider, JAdapter, JAdapterConfig } from '../types';
import { sponsorsWithPublicDevKey } from '../chain-ids';
import { createRpcChainIo } from './rpc-chain-io';
import { createRpcContractStack } from './rpc-contract-stack';
import { createRpcLifecycleMethods } from './rpc-lifecycle';
import { readAndAssertRpcChainId } from './rpc-network';
import {
  isTransientRpcUnavailableError,
} from '../rpc-public';
import { createRpcReadMethods, type AuthenticatedTokenBlock } from './rpc-reads';
import { verifyLatestHeaderAnchor } from './state-anchor/rpc-header-hash';
import { createRpcReceiptReaders } from './rpc-receipts';
import { createRpcSubmitTx } from './write/rpc-submission';
import { createRpcTransactionSequencer } from './write/rpc-transaction-sequencer';
import { createTronRevealSlotReader } from './wallet/tron-wallet-snapshot';
import { createRpcWalletWriteMethods } from './wallet/rpc-wallet-writes';
import { createRpcWatcherController } from './watcher/rpc-watcher-controller';
import { createRpcWriteMethods } from './write/rpc-write-methods';
import { prepareDurableTransaction } from './write/prepared/durable-transaction';
import { replacementBumpBps } from './write/prepared/stuck-wire';

type InitialLatestHeaderSlot = {
  take(): unknown | undefined;
  set(raw: unknown): void;
};

const createInitialLatestHeaderSlot = (): InitialLatestHeaderSlot => {
  let has = false;
  let value: unknown;
  return {
    set(raw: unknown) {
      has = true;
      value = raw;
    },
    take() {
      if (!has) return undefined;
      has = false;
      const current = value;
      value = undefined;
      return current;
    },
  };
};

const createAuthenticatedTokenBlockReader = (
  config: JAdapterConfig,
  provider: ethers.JsonRpcProvider,
  chainIo: ReturnType<typeof createRpcChainIo>,
  getDeploymentBlock: () => number,
  initialHeader: InitialLatestHeaderSlot,
) => async (): Promise<AuthenticatedTokenBlock> => {
  const deploymentBlock = getDeploymentBlock();
  if (config.mode !== 'tron') {
    const cached = initialHeader.take();
    const rawHeader = cached ?? await provider.send('eth_getBlockByNumber', ['latest', false]);
    const anchor = verifyLatestHeaderAnchor(rawHeader, config.chainId);
    if (deploymentBlock > 0 && anchor.blockNumber < deploymentBlock) {
      throw new Error(`TOKEN_REGISTRY_CHAIN_BEHIND_DEPLOYMENT:${anchor.blockNumber}:${deploymentBlock}`);
    }
    return anchor;
  }
  const safeBlock = await chainIo.readSafeBlockNumber();
  let targetBlock = safeBlock;
  if (deploymentBlock > 0 && targetBlock < deploymentBlock) {
    const currentBlock = await chainIo.readCurrentBlockNumber();
    if (currentBlock < deploymentBlock) {
      throw new Error(`TOKEN_REGISTRY_CHAIN_BEHIND_DEPLOYMENT:${currentBlock}:${deploymentBlock}`);
    }
    targetBlock = deploymentBlock;
  }
  const [header] = await chainIo.readBlockHeaders([targetBlock]);
  if (!header) throw new Error(`TOKEN_REGISTRY_BLOCK_HEADER_MISSING:${targetBlock}`);
  return { blockNumber: header.jHeight, blockHash: header.jBlockHash };
};

const createAuthenticatedTokenReadOptions = (
  config: JAdapterConfig,
  provider: ethers.JsonRpcProvider,
  chainIo: ReturnType<typeof createRpcChainIo>,
  getDeploymentBlock: () => number,
  initialHeader: InitialLatestHeaderSlot,
) => (config.mode === 'tron'
  ? {}
  : {
      sendRpc: (method: string, params: unknown[]) => provider.send(method, params),
      readAuthenticatedTokenBlock: createAuthenticatedTokenBlockReader(
        config, provider, chainIo, getDeploymentBlock, initialHeader,
      ),
    });

const createRpcPreparedTransactionMethods = (
  config: JAdapterConfig,
  provider: ethers.JsonRpcProvider,
  chainIo: ReturnType<typeof createRpcChainIo>,
  sequencer: ReturnType<typeof createRpcTransactionSequencer>,
): Pick<JAdapter, 'getTronExpiryEvidence' | 'broadcastPreparedTransaction' | 'prepareDurableTransaction'> => ({
  getTronExpiryEvidence: async raw => readTronExpiryEvidence(await createNativeTronClient(config), provider, raw),
  broadcastPreparedTransaction: raw => broadcastPreparedRpcTransaction(config, provider, raw),
  async prepareDurableTransaction(signerPrivateKey, request, accept) {
    const activeSigner = await chainIo.signerForPrivateKey(ethers.hexlify(signerPrivateKey));
    return prepareDurableTransaction({
      signer: activeSigner,
      nativeTron: config.mode === 'tron',
      request,
      accept,
      sequencer,
      buildOverrides: chainIo.buildFeeOverrides,
    });
  },
});

/**
 * Overlap read-only chainId assertion with contract code/deployment checks
 * when attaching to an existing replica stack (saves a full RPC RTT per J).
 */
const connectRpcContractStack = async (
  config: JAdapterConfig,
  provider: ethers.JsonRpcProvider,
  signer: Signer,
  chainIo: ReturnType<typeof createRpcChainIo>,
  initialHeader: InitialLatestHeaderSlot,
): Promise<{ rpcChainId: number; stack: Awaited<ReturnType<typeof createRpcContractStack>> }> => {
  const stackOptions = { onInitialLatestHeader: (raw: unknown) => initialHeader.set(raw) };
  if (config.fromReplica) {
    const [chainIdResult, stackResult] = await Promise.allSettled([
      readAndAssertRpcChainId(provider, config.chainId),
      createRpcContractStack(config, provider, signer, chainIo, stackOptions),
    ]);
    if (chainIdResult.status === 'rejected') throw chainIdResult.reason;
    if (stackResult.status === 'rejected') throw stackResult.reason;
    return { rpcChainId: chainIdResult.value, stack: stackResult.value };
  }
  const rpcChainId = await readAndAssertRpcChainId(provider, config.chainId);
  const stack = await createRpcContractStack(config, provider, signer, chainIo, stackOptions);
  return { rpcChainId, stack };
};

export async function createRpcAdapter(
  config: JAdapterConfig,
  provider: ethers.JsonRpcProvider,
  signer: Signer,
): Promise<JAdapter> {
  const traceEnabled = process.env['JADAPTER_TRACE'] === '1';
  const trace = (phase: string, extra?: Record<string, unknown>): void => {
    if (traceEnabled) {
      console.log(`[JAdapter:rpc][trace] ${phase}${extra ? ` ${JSON.stringify(extra)}` : ''}`);
    }
  };
  trace('provider.eth_chainId:start');
  const chainIo = createRpcChainIo(config, provider, signer);
  const initialHeader = createInitialLatestHeaderSlot();
  const { rpcChainId, stack } = await connectRpcContractStack(config, provider, signer, chainIo, initialHeader);
  trace('provider.eth_chainId:done', { rpcChainId, configChainId: Number(config.chainId) });
  const sequencer = createRpcTransactionSequencer({
    provider,
    primarySigner: signer,
    usesEvmNonce: config.mode !== 'tron',
    buildFeeOverrides: chainIo.buildFeeOverrides,
    waitForReceipt: chainIo.waitForReceipt,
  });
  const logPageWidths: LogPageWidths = new Map();
  const receipts = createRpcReceiptReaders(provider, stack, { send: chainIo.sendAuthenticatedBatch, widths: logPageWidths });
  let quietLogs = false;
  const writes = createRpcWriteMethods({
    config,
    provider,
    signer,
    chainIo,
    stack,
    sequencer,
    mintDebugEnabled: process.env['XLN_JADAPTER_MINT_DEBUG'] === '1',
    isQuiet: () => quietLogs,
  });
  const inboxes = createEntityInboxes(config.chainId);
  const watcher = createRpcWatcherController({
    inboxes,
    provider,
    mode: config.mode,
    chainId: config.chainId,
    ...(config.rpcUrl ? { rpcUrl: config.rpcUrl } : {}),
    ...(config.watchPollMs === undefined ? {} : { watchPollMs: config.watchPollMs }),
    get depositoryAddress() { return stack.addresses.depository; },
    get entityRegistryAddress() { return stack.addresses.entityRegistry; },
    getDepository: () => stack.depository,
    getEntityRegistry: () => stack.entityRegistry,
    getLiveDepositoryAddress: stack.getDepositoryAddress,
    getLiveEntityRegistryAddress: stack.getEntityRegistryAddress,
    assertStackBindingVerified: () => {
      if (!stack.bindingVerified) {
        throw new Error(`J_STACK_BINDING_UNVERIFIED:rpc:chainId=${config.chainId}`);
      }
    },
    readCurrentBlockNumber: chainIo.readCurrentBlockNumber,
    readSafeBlockNumber: chainIo.readSafeBlockNumber,
    readTokenRegistry: refresh => reads.getTokenRegistry(refresh),
    readBlockHeaders: chainIo.readBlockHeaders,
    sendAuthenticatedBatch: chainIo.sendAuthenticatedBatch,
    logPageWidths,
    resolveFinalityDepth: chainIo.resolveFinalityDepth,
    isTransientRpcUnavailable: isTransientRpcUnavailableError,
  });
  const lifecycle = createRpcLifecycleMethods({
    provider,
    chainId: config.chainId,
    ...(config.stateFile ? { stateFile: config.stateFile } : {}),
    markStackBindingUnverified: stack.markBindingUnverified,
    verifyStackBinding: stack.verifyBinding,
  });
  const reads = createRpcReadMethods({
    config,
    provider,
    ...(config.rpcUrl ? { rpcUrl: config.rpcUrl } : {}),
    get depository() { return stack.depository; },
    get entityRegistry() { return stack.entityRegistry; },
    ...createAuthenticatedTokenReadOptions(config, provider, chainIo, () => stack.entityRegistryDeploymentBlock, initialHeader),
    ...receipts,
  });
  const walletWrites = createRpcWalletWriteMethods({
    provider,
    signerForPrivateKey: chainIo.signerForPrivateKey,
    runSerializedBatchFor: sequencer.runFor,
    sendSignerTxWithExplicitNonce: sequencer.send,
  });
  let closePromise: Promise<void> | null = null;
  const evmFeeCeilingWei = config.evmFeeCeilingWei ?? process.env['XLN_EVM_FEE_CEILING_WEI'];
  const adapter: JAdapter = {
    mode: config.mode,
    chainId: config.chainId,
    provider,
    signer,
    replacementMinimumBumpBps: replacementBumpBps(config),
    maxFeePerGasWei: chainIo.maxFeePerGasWei,
    ...(evmFeeCeilingWei === undefined ? {} : { evmFeeCeilingWei }),
    get account() { return stack.account; },
    get depository() { return stack.depository; },
    get entityRegistry() { return stack.entityRegistry; },
    get clauseEvaluator() { return stack.clauseEvaluator; },
    get addresses() { return stack.addresses; },
    get entityRegistryDeploymentBlock() { return stack.entityRegistryDeploymentBlock; },
    setPendingSignedTransactionSource: sequencer.setPendingSignedTransactionSource,
    ...createRpcPreparedTransactionMethods(config, provider, chainIo, sequencer),
    deployStack: stack.deploy,
    ...lifecycle,
    ...reads,
    ...writes,
    ...walletWrites,
    submitTx: createRpcSubmitTx({
      config,
      provider,
      signer,
      watchOnly: Boolean(config.watchOnly && !sponsorsWithPublicDevKey(config)),
      chainIo,
      stack,
      sequencer,
      receipts,
      writes,
    }),
    ...watcher,
    followEntity: inboxes.follow,
    getBrowserVM(): BrowserVMProvider | null { return null; },
    setQuietLogs(quiet: boolean): void { quietLogs = quiet; },
    getCurrentBlockNumber: chainIo.readSafeBlockNumber,
    getFinalityDepth: () => chainIo.resolveFinalityDepth(false),
    ...config.mode === 'tron' ? { readSolidRevealSlot: createTronRevealSlotReader(config, () => stack.addresses.depository) } : {},
    close(): Promise<void> {
      closePromise ??= (async () => {
        await watcher.stopWatchingAndWait();
        inboxes.clear();
        stack.removeAllListeners();
        const lifecycleProvider = provider as Provider & { destroy?: () => void | Promise<void> };
        if (typeof lifecycleProvider.destroy === 'function') await lifecycleProvider.destroy();
      })();
      return closePromise;
    },
  };
  trace('return adapter');
  return adapter;
}
