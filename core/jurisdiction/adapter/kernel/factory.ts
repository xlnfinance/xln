import { ethers } from 'ethers';

import { normalizeLoopbackUrl } from '../../../support/net/loopback-url';
import { createBrowserVMAdapter } from '../browservm/browservm';
import {
  DEV_CHAIN_IDS,
  TRON_CHAIN_IDS,
  XLNC_CHAIN_ID,
  XLNC_MAINNET_CHAIN_ID,
  assertGasLimitWithinCap,
  blockGasLimitOf,
  isXlncLocalRpc,
  sponsorsWithPublicDevKey,
} from '../chain-ids';
import { createRpcAdapter } from '../rpc/rpc-adapter';
import { rpcLog } from '../rpc-public';
import { sendRpcBatch, type RpcBatchRequest, type RpcBatchResponse } from '../rpc-utils';
import { RpcTransportUnavailableError } from '../../../protocol/errors/j-adapter-failure';
import type { JAdapter, JAdapterConfig } from '../types';
import { assertXlncManifest } from './xlnc-manifest';
import { requireXlncObserverReady, requireXlncRpc, xlncWalletRpc } from './xlnc-rpc';

const DEFAULT_RPC_POLLING_INTERVAL_MS = 1_000;
const DEV_RPC_POLLING_INTERVAL_MS = 100;

type ClockRead = (live: () => boolean) => Promise<void>;

/**
 * Ethers waits on new blocks alone: it never reports the block that its first poll finds, an RPC can show a block before
 * its receipts, and a chain that makes blocks only for transactions may have no next one. So ask on the clock. A failed
 * read stays here, because an unhandled rejection ends the process.
 */
class ClockSubscriber implements ethers.Subscriber {
  // A read that outlives its session reports nothing.
  private session: { timer: number | null } | null = null;

  constructor(private readonly provider: ethers.JsonRpcProvider, private readonly open: () => ClockRead) {}

  start(): void {
    if (this.session) return;
    this.session = { timer: null };
    void this.poll(this.session, this.open());
  }

  stop(): void {
    const timer = this.session?.timer ?? null;
    this.session = null;
    if (timer !== null) this.provider._clearTimeout(timer);
  }

  pause(): void {
    this.stop();
  }

  resume(): void {
    this.start();
  }

  private async poll(session: { timer: number | null }, read: ClockRead): Promise<void> {
    try {
      await read(() => this.session === session);
    } catch (error) {
      // The next poll asks the same endpoint again; whoever waits owns the timeout.
      rpcLog.debug('poll.failed', { error: error instanceof Error ? error.message : String(error) });
    }
    if (this.session !== session) return;
    session.timer = this.provider._setTimeout(() => void this.poll(session, read), this.provider.pollingInterval);
  }
}

const blockRead = (provider: ethers.JsonRpcProvider) => (): ClockRead => {
  let reported: number | null = null;
  return async live => {
    const latest = await provider.getBlockNumber();
    // A lower number means that the chain went back, so its tip is new again.
    const next = reported === null || latest < reported ? latest : reported + 1;
    for (let block = next; block <= latest && live(); block += 1) {
      reported = block;
      await provider.emit('block', block);
    }
  };
};

const receiptRead = (provider: ethers.JsonRpcProvider, hash: string) => (): ClockRead => async live => {
  const receipt = await provider.getTransactionReceipt(hash);
  if (receipt && live()) await provider.emit(hash, receipt);
};

/** `tx.wait()` drops the promise of its receipt listener. An unread height confirms nothing, and the next poll asks again. */
class PolledReceipt extends ethers.TransactionReceipt {
  override async confirmations(): Promise<number> {
    try {
      return await super.confirmations();
    } catch (error) {
      rpcLog.debug('confirmations.failed', { error: error instanceof Error ? error.message : String(error) });
      return 0;
    }
  }
}

/** External RPC lifetime only; no observation becomes committed J state here. */
class XlnJsonRpcProvider extends ethers.JsonRpcProvider {
  private readonly pendingReads = new Set<Promise<unknown>>();
  private closing: Promise<void> | undefined;

  override async _perform(request: ethers.PerformActionRequest): Promise<unknown> {
    const pending = super._perform(request);
    this.pendingReads.add(pending);
    try {
      return await pending;
    } finally {
      this.pendingReads.delete(pending);
    }
  }

  async sendJsonRpcBatch(batch: RpcBatchRequest[]): Promise<Map<number, RpcBatchResponse>> {
    if (this.destroyed || this.closing) {
      throw new RpcTransportUnavailableError('RPC_PROVIDER_CLOSED');
    }
    const pending = sendRpcBatch(this._getConnection().url, batch);
    this.pendingReads.add(pending);
    try {
      return await pending;
    } finally {
      this.pendingReads.delete(pending);
    }
  }

  /**
   * Every EVM send of the adapter, the in-process deploy and the watchtower
   * ends here, whatever built its gas limit. The transaction names the chain
   * it is signed for, and the block is read from the node that will receive it.
   * Native TRON never reaches this method: its signer broadcasts a Protobuf wire.
   */
  override async broadcastTransaction(signedTx: string): Promise<ethers.TransactionResponse> {
    const transaction = ethers.Transaction.from(signedTx);
    assertGasLimitWithinCap({
      gasLimit: transaction.gasLimit,
      chainId: Number(transaction.chainId),
      blockGasLimit: blockGasLimitOf(await this.send('eth_getBlockByNumber', ['latest', false])),
    });
    return super.broadcastTransaction(signedTx);
  }

  /** TRON sends an empty stateRoot ("0x"), and Ethers refuses the whole block for it. */
  override _wrapBlock(value: ethers.BlockParams, network: ethers.Network): ethers.Block {
    return super._wrapBlock(value.stateRoot === '0x' ? { ...value, stateRoot: null } : value, network);
  }

  override _wrapTransactionReceipt(value: ethers.TransactionReceiptParams, network: ethers.Network): ethers.TransactionReceipt {
    return new PolledReceipt(super._wrapTransactionReceipt(value, network), this);
  }

  override _getSubscriber(subscription: ethers.Subscription): ethers.Subscriber {
    if (subscription.type === 'block') return new ClockSubscriber(this, blockRead(this));
    if (subscription.type === 'transaction') return new ClockSubscriber(this, receiptRead(this, subscription.hash));
    return super._getSubscriber(subscription);
  }

  override destroy(): Promise<void> {
    this.closing ??= this.closeAfterReads();
    return this.closing;
  }

  private async closeAfterReads(): Promise<void> {
    // A mined receipt can wake multiple Ethers polls. tx.wait() resolves on the
    // first, while another still reads confirmations. Cancelling that read in
    // destroy() rejects an unowned Ethers listener and can kill the Runtime.
    await this.removeAllListeners();
    try {
      const failures: unknown[] = [];
      while (this.pendingReads.size > 0) {
        const results = await Promise.allSettled(this.pendingReads);
        for (const result of results) if (result.status === 'rejected') failures.push(result.reason);
      }
      if (failures.length > 0) throw new AggregateError(failures, 'RPC_CLOSE_READ_FAILED');
    } finally {
      super.destroy();
    }
  }
}

/** Publicly known Hardhat account #0 key, allowed only on local dev chains. */
export const DEFAULT_PRIVATE_KEY =
  '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';

export const resolveJAdapterPrivateKey = (config: JAdapterConfig): string | undefined => {
  if (config.privateKey) return config.privateKey;
  if (sponsorsWithPublicDevKey(config)) {
    return process.env['JADAPTER_DEV_PRIVATE_KEY'] ?? DEFAULT_PRIVATE_KEY;
  }
  if (config.watchOnly) return undefined;
  throw new Error(
    `[JAdapter] privateKey is required for chainId=${config.chainId}. Refusing unsafe default key on non-dev chain.`,
  );
};

const xlnJsonRpcProviderOptions = (network?: ethers.Networkish): ethers.JsonRpcApiProviderOptions => ({
  // Ethers caches low-level perform calls for 250ms and batches same-tick
  // requests. Both behaviours can expose stale state on fast local chains.
  cacheTimeout: -1,
  batchMaxCount: 1,
  // Jurisdiction URLs are immutable Runtime configuration. Binding the
  // network once avoids an unrelated eth_chainId lookup before each call.
  ...(network === undefined ? {} : { staticNetwork: ethers.Network.from(network) }),
});

export const createXlnJsonRpcProvider = (rpcUrl: string, network?: ethers.Networkish): ethers.JsonRpcProvider =>
  new XlnJsonRpcProvider(rpcUrl, network, xlnJsonRpcProviderOptions(network));

const configureRpcPolling = (provider: ethers.JsonRpcProvider, chainId: number): void => {
  const configuredInterval =
    typeof process !== 'undefined' && process.env ? process.env['XLN_RPC_POLLING_INTERVAL_MS'] : undefined;
  const defaultInterval = DEV_CHAIN_IDS.has(chainId) ? DEV_RPC_POLLING_INTERVAL_MS : DEFAULT_RPC_POLLING_INTERVAL_MS;
  const rawInterval = Number(configuredInterval ?? defaultInterval);
  if (!Number.isFinite(rawInterval) || rawInterval <= 0) return;
  provider.pollingInterval = Math.floor(rawInterval);
};

/**
 * Wallet nonce allocation belongs to the external RPC adapter, never to RJEA
 * state. It serializes rapid submissions when an RPC node reports a stale
 * pending nonce; finalized J events remain the deterministic source of truth.
 */
class NonceTrackingWallet extends ethers.Wallet {
  private managedNonce = -1;

  override async populateTransaction(tx: ethers.TransactionRequest): Promise<ethers.TransactionLike<string>> {
    const explicitNonce =
      typeof tx.nonce === 'number' ? tx.nonce : typeof tx.nonce === 'bigint' ? Number(tx.nonce) : null;

    if (explicitNonce !== null) {
      this.managedNonce = Math.max(this.managedNonce, explicitNonce + 1);
      return super.populateTransaction({ ...tx, nonce: explicitNonce });
    }

    if (this.managedNonce === -1) {
      if (!this.provider) throw new Error('NONCE_TRACKING_WALLET_PROVIDER_MISSING');
      const address = await this.getAddress();
      this.managedNonce = await this.provider.getTransactionCount(address, 'pending');
    }
    return super.populateTransaction({ ...tx, nonce: this.managedNonce++ });
  }

  resetNonce(): void {
    this.managedNonce = -1;
  }
}

const createBrowserAdapter = async (config: JAdapterConfig, privateKey: string | undefined): Promise<JAdapter> => {
  const { BrowserVMProvider } = await import('../browservm/browservm-provider');
  const browserVM = new BrowserVMProvider();
  await browserVM.init({ chainId: config.chainId });
  if (config.browserVMState) await browserVM.restoreState(config.browserVMState);

  const { BrowserVMEthersProvider } = await import('../browservm/browservm-ethers-provider');
  const provider = new BrowserVMEthersProvider(browserVM);
  if (!privateKey) throw new Error('BROWSERVM_SIGNER_KEY_REQUIRED');
  return createBrowserVMAdapter(config, provider, new NonceTrackingWallet(privateKey, provider), browserVM);
};

const createNetworkAdapter = async (config: JAdapterConfig, privateKey: string | undefined): Promise<JAdapter> => {
  if (!config.rpcUrl) throw new Error('rpcUrl required for anvil/rpc/tron mode');

  // Native authority attests the configured endpoint identity. Rewriting its
  // host here disconnects the observed receipt source from the committed J RPC.
  const pinned = config.mode === 'tron' || config.chainId === XLNC_CHAIN_ID || config.chainId === XLNC_MAINNET_CHAIN_ID;
  const rpcUrl = pinned ? config.rpcUrl : normalizeLoopbackUrl(config.rpcUrl);
  const provider = createXlnJsonRpcProvider(rpcUrl, config.chainId);
  configureRpcPolling(provider, config.chainId);
  const envTronKey = typeof process !== 'undefined' ? (process.env['TRONGRID_API_KEY'] || process.env['TRON_PRO_API_KEY']) : undefined;
  const tronApiKey = config.mode === 'tron' ? config.tronApiKey || envTronKey : undefined;
  try {
    const signer =
      config.mode === 'tron' && privateKey
        ? await (
            await import('../operations/tron-signer')
          ).createTronSigner({
            provider,
            privateKey,
            rpcUrl,
            fullHost: config.tronFullHost,
            solidityHost: config.tronSolidityHost,
            apiKey: tronApiKey,
          })
        : privateKey
          ? new NonceTrackingWallet(privateKey, provider)
          : new ethers.VoidSigner(ethers.ZeroAddress, provider);

    return await createRpcAdapter({ ...config, rpcUrl, ...(tronApiKey ? { tronApiKey } : {}) }, provider, signer);
  } catch (error) {
    try {
      await provider.destroy();
    } catch (destroyError) {
      throw new AggregateError([error, destroyError], 'RPC_ADAPTER_INIT_AND_DESTROY_FAILED');
    }
    throw error;
  }
};

/** Build the external Jurisdiction adapter selected by immutable Runtime config. */
export const createJAdapter = async (config: JAdapterConfig): Promise<JAdapter> => {
  if (config.chainId === XLNC_CHAIN_ID && (config.mode !== 'rpc' || !isXlncLocalRpc(config.rpcUrl ?? '')))
    throw new Error('XLNC_LOCAL_FULL_NODE_REQUIRED');
  if (config.chainId === XLNC_MAINNET_CHAIN_ID) {
    if (config.mode !== 'rpc' || !config.fromReplica || (config.fromReplica.rpcs?.length ?? 0) > 1)
      throw new Error('XLNC_MAINNET_PROFILE_REQUIRED');
    const rpcUrl = requireXlncRpc(config.rpcUrl ?? '', xlncWalletRpc());
    config = { ...config, rpcUrl };
    await requireXlncObserverReady();
    await assertXlncManifest(config);
  }
  const effectiveConfig: JAdapterConfig =
    config.mode === 'rpc' && TRON_CHAIN_IDS.has(config.chainId) ? { ...config, mode: 'tron' } : config;
  const privateKey = resolveJAdapterPrivateKey(effectiveConfig);
  return effectiveConfig.mode === 'browservm'
    ? createBrowserAdapter(effectiveConfig, privateKey)
    : createNetworkAdapter(effectiveConfig, privateKey);
};
