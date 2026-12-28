import { ethers } from 'ethers';
import { ERC20Mock__factory } from '../../../../../jurisdictions/typechain-types/index.ts';
import { deriveSignerKeySync } from '../../../../account/crypto';
import { DEV_CHAIN_IDS } from '../../../../jurisdiction/adapter/chain-ids';
import type { JAdapter, JTokenInfo } from '../../../../jurisdiction/adapter/types';
import { safeStringify } from '../../../../protocol/serialization';
import { readPositiveIntegerEnv } from '../../../../config/environment';
import { createBoundedLock, type BoundedLock } from '../../../../support/locks/bounded-lock';
import type { ExternalWalletApiContext } from './context';
import { externalWalletLog } from './http';

type Erc20ContractRunner = NonNullable<Parameters<typeof ERC20Mock__factory.connect>[1]>;

interface FaucetWalletState {
  provider: ethers.Provider;
  wallet: ethers.NonceManager;
  lock: BoundedLock;
}

export interface WaitableTransaction {
  hash: string;
  wait(confirms?: number, timeout?: number): Promise<unknown | null>;
}

const FAUCET_TX_WAIT_TIMEOUT_MS = readPositiveIntegerEnv('XLN_FAUCET_TX_WAIT_TIMEOUT_MS', 20_000);
const FAUCET_REFILL_THRESHOLD_BPS = Math.min(10_000, readPositiveIntegerEnv('XLN_FAUCET_REFILL_THRESHOLD_BPS', 5_000));

// One faucet transaction per wallet at a time (nonce order). Each holder may
// wait up to FAUCET_TX_WAIT_TIMEOUT_MS for receipts, so public callers get a
// bounded queue and a bounded wait instead of an ever-growing backlog.
const createFaucetLock = (): BoundedLock => createBoundedLock({
  name: 'faucet-wallet',
  maxWaiters: 16,
  acquireTimeoutMs: 30_000,
});

export const toErc20ContractRunner = (runner: unknown, label: string): Erc20ContractRunner => {
  if (!runner || typeof runner !== 'object') {
    throw new Error(`INVALID_ERC20_CONTRACT_RUNNER: ${label}`);
  }
  // TypeChain and Runtime resolve ethers from different package roots. Keep
  // that structurally identical v6 ContractRunner cast at this one boundary.
  return runner as Erc20ContractRunner;
};

const providerIdentityByObject = new Map<object, string>();
const faucetWalletStateByKey = new Map<string, FaucetWalletState>();
let providerIdentityCounter = 0;

const resolveProviderIdentity = (provider: ethers.Provider): string => {
  const jsonRpcProvider = provider as ethers.Provider & {
    _getConnection?: () => { url?: string };
    connection?: { url?: string };
  };
  const connectionUrl = jsonRpcProvider._getConnection?.().url ?? jsonRpcProvider.connection?.url;
  if (connectionUrl) return `rpc:${connectionUrl}`;
  const cached = providerIdentityByObject.get(provider);
  if (cached) return cached;
  const identity = `provider:${++providerIdentityCounter}`;
  providerIdentityByObject.set(provider, identity);
  return identity;
};

const getFaucetWalletState = (context: ExternalWalletApiContext, adapter: JAdapter): FaucetWalletState => {
  const privateKey = deriveSignerKeySync(context.faucetSeed, context.faucetSignerLabel);
  const wallet = new ethers.Wallet(ethers.hexlify(privateKey), adapter.provider);
  const key = [
    adapter.mode,
    String(adapter.chainId),
    resolveProviderIdentity(adapter.provider),
    wallet.address.toLowerCase(),
  ].join(':');
  const cached = faucetWalletStateByKey.get(key);
  if (cached) {
    if (cached.provider !== adapter.provider) {
      cached.provider = adapter.provider;
      cached.wallet = new ethers.NonceManager(wallet);
    }
    return cached;
  }
  const state = {
    provider: adapter.provider,
    wallet: new ethers.NonceManager(wallet),
    lock: createFaucetLock(),
  };
  faucetWalletStateByKey.set(key, state);
  return state;
};

export const withFaucetWalletLock = async <Result>(
  context: ExternalWalletApiContext,
  adapter: JAdapter,
  action: (wallet: ethers.NonceManager) => Promise<Result>,
): Promise<Result> => {
  const state = getFaucetWalletState(context, adapter);
  const release = await state.lock.acquire();
  try {
    // Re-read the pending nonce per action so a reverted estimateGas or failed
    // initial getTransactionCount never poisons subsequent faucet sends (node-1-2).
    state.wallet.reset();
    return await action(state.wallet);
  } finally {
    release();
  }
};

/**
 * A broadcast faucet transaction whose receipt did not arrive: PENDING when the
 * bounded wait expired (the transaction may still be mined; retryable, the
 * hash lets the caller check it), FAILED when the receipt wait itself failed.
 */
export class FaucetTxWaitError extends Error {
  readonly code: 'FAUCET_TX_PENDING' | 'FAUCET_TX_FAILED';
  readonly txHash: string;

  constructor(code: FaucetTxWaitError['code'], txHash: string, message: string) {
    super(message);
    this.name = 'FaucetTxWaitError';
    this.code = code;
    this.txHash = txHash;
  }
}

export const waitForFaucetTx = async (
  tx: WaitableTransaction,
  label: string,
  details: Record<string, unknown>,
): Promise<void> => {
  const fail = (code: FaucetTxWaitError['code'], error: unknown): FaucetTxWaitError => new FaucetTxWaitError(
    code,
    tx.hash,
    `FAUCET_TX_WAIT_FAILED:${safeStringify({
      label,
      hash: tx.hash,
      timeoutMs: FAUCET_TX_WAIT_TIMEOUT_MS,
      error: error instanceof Error ? error.message : String(error),
      ...details,
    })}`,
  );
  let receipt: unknown;
  try {
    receipt = await tx.wait(1, FAUCET_TX_WAIT_TIMEOUT_MS);
  } catch (error) {
    throw fail(ethers.isError(error, 'TIMEOUT') ? 'FAUCET_TX_PENDING' : 'FAUCET_TX_FAILED', error);
  }
  if (!receipt) throw fail('FAUCET_TX_PENDING', 'receipt_timeout');
};

const refillThresholdFor = (target: bigint): bigint => {
  if (target <= 0n) return 0n;
  const threshold = (target * BigInt(FAUCET_REFILL_THRESHOLD_BPS)) / 10_000n;
  return threshold > 0n ? threshold : 1n;
};

const provisionTokenBalance = async (
  context: ExternalWalletApiContext,
  wallet: ethers.NonceManager,
  token: JTokenInfo,
): Promise<void> => {
  const faucetAddress = await wallet.getAddress();
  const contract = ERC20Mock__factory.connect(token.address, toErc20ContractRunner(wallet, 'faucetWallet'));
  const balance = await contract.balanceOf(faucetAddress);
  const target = context.faucetTokenTargetUnits * 10n ** BigInt(token.decimals);
  const threshold = refillThresholdFor(target);
  externalWalletLog.debug('faucet.provision.token_balance', {
    token: token.symbol,
    faucetAddress,
    currentBalance: balance.toString(),
    refillThreshold: threshold.toString(),
    targetBalance: target.toString(),
  });
  if (balance >= threshold) return;
  // Auto-provision is a testnet-only contract: catalog entries must implement
  // the canonical unrestricted ERC20Mock mint surface. Transferring from the
  // Hub J-adapter silently coupled faucet readiness to whichever Anvil account
  // imported that Hub and left H2/H3 permanently unfunded.
  const tx = await contract.mint(faucetAddress, target - balance);
  await waitForFaucetTx(tx, 'token-mint', {
    token: token.symbol,
    tokenAddress: token.address,
    faucetAddress,
    currentBalance: balance.toString(),
    refillThreshold: threshold.toString(),
    targetBalance: target.toString(),
  });
};

const provisionEthBalance = async (
  context: ExternalWalletApiContext,
  adapter: JAdapter,
  faucetAddress: string,
): Promise<void> => {
  const balance = await adapter.provider.getBalance(faucetAddress);
  const threshold = refillThresholdFor(context.faucetWalletEthTarget);
  if (balance >= threshold) return;
  if (DEV_CHAIN_IDS.has(adapter.chainId)) {
    // anvil_setBalance rewrites state under an already sealed header: from then
    // on eth_getProof at that height disagrees with header.stateRoot and every
    // watcher state proof there fails. Fund with a mined transfer instead, from
    // a funder reserved for this faucet. A Runtime operator EOA is shared across
    // processes (H1, MM and custody all sign as Anvil account 0) and this
    // adapter's sequencer cannot see their prepared J nonce reservations.
    const funderKey = context.devChainFaucetFunderKey;
    if (!funderKey) throw new Error(`DEV_CHAIN_FAUCET_FUNDER_UNAVAILABLE:chainId=${adapter.chainId}`);
    const operatorAddress = (await adapter.signer.getAddress()).toLowerCase();
    if (new ethers.Wallet(funderKey).address.toLowerCase() === operatorAddress) {
      throw new Error(`DEV_CHAIN_FAUCET_FUNDER_IS_OPERATOR:chainId=${adapter.chainId}`);
    }
    await adapter.transferNative(ethers.getBytes(funderKey), faucetAddress, context.faucetWalletEthTarget - balance);
    return;
  }
  const tx = await adapter.signer.sendTransaction({
    to: faucetAddress,
    value: context.faucetWalletEthTarget - balance,
  });
  await waitForFaucetTx(tx, 'eth-topup', {
    faucetAddress,
    currentEth: balance.toString(),
    refillThreshold: threshold.toString(),
    targetEth: context.faucetWalletEthTarget.toString(),
  });
};

export const provisionFaucetWalletFunding = async (
  context: ExternalWalletApiContext,
  adapter: JAdapter,
  tokens: JTokenInfo[],
  options: { ensureEth: boolean; ensureTokens: boolean },
): Promise<void> => {
  await withFaucetWalletLock(context, adapter, async wallet => {
    const faucetAddress = await wallet.getAddress();
    if (adapter.mode === 'browservm') {
      if (options.ensureEth) {
        const funded = await context.fundBrowserVmWallet(faucetAddress, context.faucetWalletEthTarget, undefined, adapter);
        if (!funded) throw new Error('BROWSERVM_FAUCET_UNAVAILABLE');
      }
      return;
    }
    if (options.ensureEth) await provisionEthBalance(context, adapter, faucetAddress);
    if (options.ensureTokens) {
      // Any company can list its ERC-1155 shares. They are not coins to hand out.
      for (const token of tokens) if (token.tokenType === 0) await provisionTokenBalance(context, wallet, token);
    }
  });
};

export const requireFaucetWalletBalances = async (
  context: ExternalWalletApiContext,
  adapter: JAdapter,
  tokenCatalog: JTokenInfo[],
  options: {
    requiredEth: bigint;
    requiredTokenAddress?: string;
    requiredTokenAmount?: bigint;
  },
): Promise<ethers.NonceManager> => {
  const wallet = getFaucetWalletState(context, adapter).wallet;
  const faucetAddress = await wallet.getAddress();
  if (adapter.mode === 'browservm') return wallet;
  const currentEth = await adapter.provider.getBalance(faucetAddress);
  if (currentEth < options.requiredEth) {
    throw new Error(`FAUCET_WALLET_ETH_UNDERFUNDED current=${currentEth} required=${options.requiredEth}`);
  }
  if (!options.requiredTokenAddress || !options.requiredTokenAmount || options.requiredTokenAmount <= 0n) {
    return wallet;
  }
  const address = options.requiredTokenAddress.toLowerCase();
  const token = tokenCatalog.find(item => item.address.toLowerCase() === address);
  if (!token) throw new Error(`FAUCET_TOKEN_UNKNOWN address=${options.requiredTokenAddress}`);
  const contract = ERC20Mock__factory.connect(
    token.address,
    toErc20ContractRunner(adapter.provider, 'adapter.provider'),
  );
  const balance = await contract.balanceOf(faucetAddress);
  if (balance < options.requiredTokenAmount) {
    throw new Error(
      `FAUCET_WALLET_TOKEN_UNDERFUNDED token=${token.symbol} current=${balance} required=${options.requiredTokenAmount}`,
    );
  }
  return wallet;
};
