import { strict as assert } from 'node:assert';
import { getBytes, type JsonRpcProvider } from 'ethers';
import * as runtime from '../../../core/runtime';
import { deriveSignerKeySync } from '../../../core/account/crypto';
import { defaultAccountDisputeConfig } from '../../../core/account/config/dispute-config';
import type { JAdapter } from '../../../core/jurisdiction/adapter/types';
import type { EmbeddedRuntimeAdapter } from '../../../core/node/api/runtime-adapter/embedded';
import { getLiveJAdapter } from '../../../core/runtime/j-submit/live-jadapters';
import type { RuntimeReplica } from '../../../core/runtime/types';
import type { EntityTx } from '../../../core/types/entity-tx';
import {
  buildBroadcastTx,
  buildExternalToReserveTx,
  buildReserveToCollateralTx,
} from '../../../frontend/src/lib/components/Entity/account/entity-action-txs';
import { account, accountSnapshot, connectChains, credit, replica, waitFor, walletFor, type Party } from '../cross-swap-context';
import { sendTestTokens } from '../flows/test-tokens';
import { verifyTronTransactionInfo } from '../flows/watchtower-evidence';
import { LOCAL_STAND, STAND_KEY } from '../flows/watchtower-stand-guard';

// What both exits share: a Runtime with its own wallet, an Account with real money in it, and the price paid in TRX.
export const TOKEN = 1;
const SIGNER_TRX = 10_000_000_000n; // SUN
const foundation = getBytes(`0x${STAND_KEY}`);

export type Side = Readonly<{ env: RuntimeReplica; wallet: EmbeddedRuntimeAdapter; seed: string }>;

export const startSide = async (seed: string): Promise<Side> => {
  const env = await runtime.main(seed, { numericSignerPrewarmCount: 1 });
  assert(env.runtimeId);
  const wallet = walletFor(env);
  runtime.startRuntimeLoop(env);
  await wallet.connect({ mode: 'embedded', runtimeId: env.runtimeId });
  await connectChains(env);
  return { env, wallet, seed };
};

export const stopSide = async ({ env, wallet }: Side): Promise<void> => {
  wallet.disconnect();
  await runtime.stopJurisdictionWatchersAndWait(env);
  await runtime.stopRuntimeLoopAndWait(env, 10_000);
  await runtime.stopP2PAndWait(env, 10_000);
  await runtime.closeRuntimeDb(env);
  for (const name of env.state.jReplicas.keys()) await getLiveJAdapter(env, name)?.close();
  await runtime.closeInfraDb(env);
};

export const chainOf = ({ env }: Side, owner: Party): JAdapter => {
  const adapter = getLiveJAdapter(env, owner.network);
  assert(adapter, `Missing chain ${owner.network}`);
  return adapter;
};

export const send = ({ wallet }: Side, owner: Party, entityTxs: EntityTx[]) =>
  wallet.send({ runtimeTxs: [], entityInputs: [{ entityId: owner.entityId, signerId: owner.signerId, entityTxs }] });

/** What the "Start dispute" button of the wallet sends. */
export const prepareDispute = (peer: Party): EntityTx => ({
  type: 'prepareDispute',
  data: { counterpartyEntityId: peer.entityId, description: 'dispute-prepare-from-configure' },
});

/** Both ends hold the same signed Account and neither has anything left to say. */
export const accountsAgree = (userSide: Side, user: Party, hubSide: Side, hub: Party): boolean => {
  // The first signed frame brings the row of the token. Until both ends hold it there is nothing to compare.
  const ends = [account(userSide.env, user, hub), account(hubSide.env, hub, user)];
  if (!ends.every(end => end?.state.deltas.has(TOKEN))) return false;
  const pair = [accountSnapshot(userSide.env, user, hub), accountSnapshot(hubSide.env, hub, user)] as const;
  return pair.every(value => value.height >= 1 && !value.pending && !value.queued) && pair[0].root === pair[1].root;
};

export const openAccount = async (userSide: Side, user: Party, hubSide: Side, hub: Party): Promise<void> => {
  await send(userSide, user, [{
    type: 'openAccount',
    data: { targetEntityId: hub.entityId, tokenId: TOKEN, creditAmount: credit, disputeConfig: defaultAccountDisputeConfig() },
  }]);
  await waitFor(`account ${user.name}`, () => accountsAgree(userSide, user, hubSide, hub));
  await send(hubSide, hub, [{
    type: 'extendCredit',
    data: { counterpartyEntityId: user.entityId, tokenId: TOKEN, amount: credit },
  }]);
  await waitFor(`credit ${user.name}`, () => {
    if (!accountsAgree(userSide, user, hubSide, hub)) return false;
    const { view } = accountSnapshot(userSide.env, user, hub);
    return view.ownCreditLimit === credit && view.peerCreditLimit === credit;
  });
};

/** TRX for the fees of that signer, and test tokens that the Depository may take from it. */
export const fundTronSigner = async (side: Side, owner: Party, tokenAddress: string, tokens = 0n): Promise<void> => {
  const adapter = chainOf(side, owner);
  assert.equal(adapter.mode, 'tron');
  await adapter.transferNative(foundation, owner.signerId, SIGNER_TRX);
  if (tokens === 0n) return;
  await sendTestTokens(adapter, foundation, tokenAddress, owner.signerId, tokens);
  await adapter.approveErc20(
    deriveSignerKeySync(side.seed, owner.name), tokenAddress, adapter.addresses.depository, tokens,
  );
};

/**
 * A mined transfer. A balance that the node only writes down changes the last sealed block under its header, and a
 * wallet that checks its state at that block stops. The last funded account of the node signs, nobody else uses it.
 */
export const fundEvmSigner = async (evm: JsonRpcProvider, { signerId }: Pick<Party, 'signerId'>): Promise<void> => {
  const funder = await evm.getSigner(9);
  const receipt = await (await funder.sendTransaction({ to: signerId, value: 100n * 10n ** 18n })).wait();
  assert.equal(receipt?.status, 1);
};

export const reserveOf = ({ env }: Side, owner: Party): bigint => replica(env, owner).state.reserves.get(TOKEN) ?? 0n;
export const batchIsMined = ({ env }: Side, owner: Party): boolean => !replica(env, owner).state.jBatchState?.sentBatch;

export const depositTokens = async (side: Side, owner: Party, tokenAddress: string, amount: bigint): Promise<void> => {
  await send(side, owner, [
    buildExternalToReserveTx({ contractAddress: tokenAddress, amount, internalTokenId: TOKEN }), buildBroadcastTx(),
  ]);
  await waitFor(`reserve ${owner.name}`, () => reserveOf(side, owner) === amount && batchIsMined(side, owner), 60_000);
};

/** Moves the whole reserve of that Entity into its Account. The money stays its own. */
export const fundAccount = async (
  side: Side, owner: Party, peerSide: Side, peer: Party, amount: bigint,
): Promise<void> => {
  await send(side, owner, [
    buildReserveToCollateralTx({
      selfEntityId: owner.entityId, counterpartyEntityId: peer.entityId, tokenId: TOKEN, amount,
    }),
    buildBroadcastTx(),
  ]);
  await waitFor(`collateral ${owner.name}`, () =>
    accountSnapshot(side.env, owner, peer).view.collateral === amount
    && accountSnapshot(peerSide.env, peer, owner).view.collateral === amount
    && reserveOf(side, owner) === 0n && batchIsMined(side, owner), 60_000);
  assert.equal(await chainOf(side, owner).getCollateral(owner.entityId, peer.entityId, TOKEN), amount);
};

type TronFee = Readonly<{
  txid: string;
  payer: string;
  blockNumber: number;
  energyUsageTotal: number;
  feeSun: bigint;
}>;

const readSolid = (method: string, txid: string) =>
  fetch(`${LOCAL_STAND.solidityHost}/walletsolidity/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ value: txid }),
    signal: AbortSignal.timeout(5_000),
  }).then(response => response.json());

/** Who paid for one mined transaction and how much TRX its energy and bandwidth took, from the receipt. */
const readTronFee = async (hash: string): Promise<TronFee> => {
  const info = await readSolid('gettransactioninfobyid', hash.replace(/^0x/, ''));
  const { txid, blockNumber, energyUsageTotal } = verifyTronTransactionInfo(info, hash);
  const transaction = await readSolid('gettransactionbyid', txid);
  const owner = String(transaction.raw_data.contract[0].parameter.value.owner_address);
  assert.match(owner, /^41[0-9a-f]{40}$/);
  return { txid, payer: `0x${owner.slice(2)}`, blockNumber, energyUsageTotal, feeSun: BigInt(info.fee ?? 0) };
};

/**
 * Every transaction of that signer which changed the Depository since the block, with its price. The TRX that left the
 * signer must be exactly the sum, so a failed transaction that burned TRX cannot hide.
 */
export const readTronFees = async (
  chain: JAdapter, owner: Party, fromBlock: number, trxBefore: bigint,
): Promise<{ transactions: TronFee[]; feeSun: bigint }> => {
  const logs = await chain.provider.getLogs({ address: chain.addresses.depository, fromBlock, toBlock: 'latest' });
  const transactions: TronFee[] = [];
  for (const hash of new Set(logs.map(log => log.transactionHash))) {
    const fee = await readTronFee(hash);
    if (fee.payer === owner.signerId) transactions.push(fee);
  }
  const feeSun = transactions.reduce((sum, fee) => sum + fee.feeSun, 0n);
  assert(feeSun > 0n, 'The exit was not paid with TRX');
  assert.equal(trxBefore - await chain.provider.getBalance(owner.signerId), feeSun, 'TRX left the signer for more than fees');
  return { transactions, feeSun };
};
