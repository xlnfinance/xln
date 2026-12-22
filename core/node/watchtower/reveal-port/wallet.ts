import { ethers, Wallet, type BaseWallet, type JsonRpcProvider } from 'ethers';
import type { Depository } from '../../../../jurisdictions/typechain-types/index.ts';
import type { HashLadderRegistration } from '../../../jurisdiction/machine/batch';
import { suggestReplacementFees } from '../../../runtime/j-submit/evm/evm-fees';
import { isRecord } from '../../../support/boundary-guards';
import { createStructuredLogger } from '../../../support/logger';
import type { SentReveal } from '../store/types';
import { withWatchtowerRpcTimeout } from '../submission-support';

/**
 * The wallet that pays for reveals. Anybody can send orders for free, so they may touch neither the money nor the nonces
 * of the tower wallet, which answers stale proofs. It follows from the tower key: an operator keeps one secret and funds
 * two addresses on every chain.
 *
 * A user who hears "covered" leaves, so on every chain
 * 1. an order is accepted only if the money pays for it and for all before it at three times the present price;
 * 2. an order holds its money until a sweep has seen that nothing is left to carry. A sent reveal is not a paid one;
 * 3. orders are paid in the order of acceptance. If the money gets short, each gets an equal share and the last ones none;
 * 4. a payment takes the lowest nonce that is free or whose transaction does not pay the present price. So what the price
 *    left behind is replaced by whatever is needed now, and never holds up the others.
 */
export const revealWalletOf = (tower: BaseWallet): Wallet =>
  new Wallet(ethers.id(`xln:watchtower:reveal-wallet:${tower.privateKey}`));

/**
 * What an order sets aside. The dearest reveal (four chains of fifteen hashes, a new slot, one event) needs less than
 * 70,000. The eighth that is left may be locked by transactions that wait in the pool.
 */
const REVEAL_GAS = 80_000n;
const LOCKED_PART = 8n;
const PROMISED_PRICE_RISE = 3n;
/** Nodes keep no more than this for one sender. */
const MAX_IN_FLIGHT = 16;
/** All orders of a chain may close in the same hour: 120 sweeps, and at least every second one finds the last sixteen mined. */
const MAX_WAITING = 60n * BigInt(MAX_IN_FLIGHT);
/** A node knows only the newest transaction of a nonce. The older ones are kept in case it never got that one. */
const MAX_REMEMBERED = 64;

const log = createStructuredLogger('watchtower.reveal-wallet');
const least = (a: bigint, b: bigint): bigint => a < b ? a : b;
const most = (a: bigint, b: bigint): bigint => a > b ? a : b;

export type ReadChain = (method: string, params?: unknown[]) => Promise<unknown>;

const quantity = (value: unknown): bigint => BigInt(value as string);

const readFunds = async (read: ReadChain, address: string) => {
  const [balance, price, block] = await Promise.all([
    read('eth_getBalance', [address, 'latest']), read('eth_gasPrice'), read('eth_getBlockByNumber', ['latest', false]),
  ]);
  const baseFee = isRecord(block) ? quantity(block['baseFeePerGas'] ?? 0) : 0n;
  return { balance: quantity(balance), baseFee, gasPrice: most(most(quantity(price), baseFee), 1n) };
};

/** How many orders may wait on this chain now. */
export const countPayable = async (read: ReadChain, address: string): Promise<number> => {
  const { balance, gasPrice } = await readFunds(read, address);
  return Number(least(balance / (gasPrice * PROMISED_PRICE_RISE * REVEAL_GAS), MAX_WAITING));
};

/** The contract that takes the reveals, connected to a signer of the reveal wallet. */
export type RevealRegistrar = Pick<Depository, 'registerHashLadderReveal'>;

export type RevealWallet = Readonly<{
  /** The keys of the orders that there is money for. */
  line: ReadonlySet<string>;
  /** The keys of the orders whose reveals only wait for a block. */
  underway: ReadonlySet<string>;
  /** Sends one reveal and returns its hash, or null if the chain has to mine something first. On EVM one at a time. */
  pay: (orderKey: string, depository: RevealRegistrar, registration: HashLadderRegistration) => Promise<string | null>;
}>;

type PendingReveal = { orderKey: string; type: 2; gasLimit: bigint; maxFeePerGas: bigint; maxPriorityFeePerGas: bigint };

export type RevealWalletAccess = Readonly<{
  chainId: number;
  provider: JsonRpcProvider;
  read: ReadChain;
  wallet: Wallet;
  /** TRON numbers no transactions. Its signer returns after inclusion, and a transaction expires within a minute. */
  isTron: boolean;
  /** The keys of all orders that hold money, in the order of acceptance. */
  waiting: readonly string[];
  store: Readonly<{
    listSentReveals: (chainId: number) => Promise<SentReveal[]>;
    keepSentReveals: (chainId: number, sent: readonly SentReveal[]) => Promise<void>;
  }>;
  txSendTimeoutMs: number;
}>;

/** The reveal wallet on one chain for the time of one sweep. It has to be opened before anything is planned. */
export const openRevealWallet = async (
  { chainId, provider, read, wallet, isTron, waiting, store, txSendTimeoutMs }: RevealWalletAccess,
): Promise<RevealWallet> => {
  const { address } = wallet;
  // Read before the slots of any order. So a reveal that a later block brings can cost a refused nonce, but no second payment.
  const mined = isTron ? 0 : Number(await read('eth_getTransactionCount', [address, 'latest']));
  const sent = isTron ? [] : (await store.listSentReveals(chainId)).filter(({ nonce }) => nonce >= mined);
  const [{ balance, baseFee, gasPrice }, known] = await Promise.all([
    readFunds(read, address), Promise.all(sent.map(({ txHash }) => read('eth_getTransactionByHash', [txHash]))),
  ]);
  const pending = new Map<number, PendingReveal>();
  for (const [index, { nonce, orderKey }] of sent.entries()) {
    const transaction = known[index];
    if (isRecord(transaction)) pending.set(nonce, {
      orderKey, type: 2, gasLimit: quantity(transaction['gas']),
      maxFeePerGas: quantity(transaction['maxFeePerGas']), maxPriorityFeePerGas: quantity(transaction['maxPriorityFeePerGas']),
    });
  }

  const countAt = (price: bigint): number => Math.min(waiting.length, Number(balance / (price * REVEAL_GAS)));
  const affordable = countAt(gasPrice);
  if (affordable < waiting.length) log.warn('wallet.short', { chainId, address, waiting: waiting.length, affordable });
  // A block asks for the base fee. The rest of the price is a tip, and on a quiet chain a stranger can set that, so the
  // tip makes the line no shorter. But if something sent is still not mined, the chain may insist on it. Then fewer
  // orders get more each, and the first one is always among them.
  const minable = countAt(baseFee || gasPrice);
  const served = sent.length > 0 ? Math.max(affordable, Math.min(minable, 1)) : minable;
  const line = new Set(waiting.slice(0, served));
  const share = balance / BigInt(served || 1);
  const offer = (gasLimit: bigint, price: bigint): bigint => least(price, share / gasLimit);

  const paysNow = ({ gasLimit, maxFeePerGas, maxPriorityFeePerGas }: PendingReveal): boolean =>
    least(maxFeePerGas, baseFee + maxPriorityFeePerGas) >= offer(gasLimit, gasPrice);

  // A chain mines one nonce after the other, so what stands behind a transaction that does not pay waits with it.
  const underway = new Set<string>();
  let nonce = mined;
  for (let next = pending.get(nonce); next && paysNow(next); next = pending.get(nonce)) {
    underway.add(next.orderKey);
    nonce += 1;
  }

  const payOnTron: RevealWallet['pay'] = async (_, depository, registration) => (await withWatchtowerRpcTimeout(
    depository.registerHashLadderReveal(registration), 'WATCHTOWER_REVEAL_SEND', txSendTimeoutMs,
  )).hash;

  const payOnEvm: RevealWallet['pay'] = async (orderKey, depository, registration) => {
    const old = pending.get(nonce);
    if (nonce - mined >= MAX_IN_FLIGHT || (old && paysNow(old))) return null;
    const { to, data } = await depository.registerHashLadderReveal.populateTransaction(registration);
    // As of the last block. An older reveal of the same order may still wait in the pool, and behind it this one is cheaper.
    const gasLimit = quantity(await read('eth_estimateGas', [{ from: address, to, data }, 'latest']));
    // A node wants to see the money for all pending transactions at once, each at its highest price. The lowest one, which
    // everything waits for, may use all that the others leave.
    const isLowest = nonce === mined;
    const locked = [...pending].reduce((sum, [at, { gasLimit: gas, maxFeePerGas: cap }]) => at === nonce ? sum : sum + gas * cap, 0n);
    const room = (isLowest ? balance : balance / LOCKED_PART) - locked;
    const maxFeePerGas = offer(gasLimit, isLowest ? least(2n * gasPrice, room / gasLimit) : 2n * gasPrice);
    const fresh = { maxFeePerGas, maxPriorityFeePerGas: least(most(gasPrice - baseFee, 1n), maxFeePerGas) };
    const fees = old ? suggestReplacementFees(old, fresh) : fresh;
    if (!isLowest && gasLimit * fees.maxFeePerGas > room) return null;
    const raw = await wallet.signTransaction({ to, data, type: 2, chainId, nonce, gasLimit, ...fees });
    const txHash = ethers.keccak256(raw);
    // Kept before the broadcast. If its answer is lost, the next payment tries the same nonce, and the next sweep asks
    // the node which of these hashes it knows.
    sent.push({ nonce, txHash, orderKey });
    await store.keepSentReveals(chainId, sent.slice(-MAX_REMEMBERED));
    await withWatchtowerRpcTimeout(provider.broadcastTransaction(raw), 'WATCHTOWER_REVEAL_SEND', txSendTimeoutMs);
    pending.set(nonce, { orderKey, type: 2, gasLimit, ...fees });
    nonce += 1;
    return txHash;
  };

  return { line, underway, pay: isTron ? payOnTron : payOnEvm };
};
