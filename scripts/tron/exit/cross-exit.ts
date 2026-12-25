import { strict as assert } from 'node:assert';
import { resolve } from 'node:path';
import { MaxUint256 } from 'ethers';
import { RESPONSE_SECONDS } from '../../../core/account/config/dispute-config';
import { createXlnJsonRpcProvider } from '../../../core/jurisdiction/adapter';
import { ladderHashForPull } from '../../../core/protocol/htlc/registry-slot';
import { safeStringify } from '../../../core/protocol/serialization';
import { buildCrossJurisdictionSwapSubmission } from '../../../core/runtime/j-submit/api';
import {
  account, createParties, dumpFailure, enableHubs, hubSeed, hubs, replica, startCrossTransport, userSeed, users, waitFor,
  type Party,
} from '../cross-swap-context';
import { LOCAL_STAND } from '../flows/watchtower-stand-guard';
import { openChainClock } from './chain-clock';
import {
  accountsAgree, batchIsMined, chainOf, depositTokens, fundAccount, fundEvmSigner, fundTronSigner, openAccount,
  prepareDispute, readTronFees, reserveOf, send, startSide, stopSide, TOKEN, type Side,
} from './steps';

// Alice sells on an EVM chain and buys on TRON. Two fifths of her order trade, then she disputes. The hub publishes the
// traded part on the EVM chain and disappears. Her wallet alone copies it to TRON and ends both disputes.
// `cross-jurisdiction-dispute-exit.test.ts` runs the same story with an EVM chain in the place of TRON.
const data = resolve(process.env['XLN_TRON_STAND_PATH'] ?? '');
assert.equal(process.env['XLN_DB_PATH'], `${data}/cross-exit/runtime`);
assert.equal(process.env['XLN_JURISDICTIONS_PATH'], `${data}/dual-jurisdictions.json`);
const evidencePath = `${data}/cross-exit.json`;
assert.equal(await Bun.file(evidencePath).exists(), false, 'The exit needs a stand that has not run it yet');
const entries: Array<{ name: string; mode: string; chainId: number; rpc: string }> = Object.values(
  (await Bun.file(`${data}/dual-jurisdictions.json`).json()).jurisdictions);
const openEvm = (network: string) => {
  const entry = entries.find(({ name }) => name === network);
  assert(entry, `Missing network ${network}`);
  return entry.mode === 'tron' ? null : createXlnJsonRpcProvider(entry.rpc, entry.chainId);
};
const [evmHub, tronHub] = hubs;
const [alice, aliceTron, bob, bobTron] = users;
const order = 30_000_000n;
const traded = 12_000_000n;
const TRADED_RATIO = 26_214; // Two fifths of 65,535.
const aliceOrder = 'native-cross-exit-alice';
const bobOrder = 'native-cross-exit-bob';

const evm = openEvm(alice.network), second = openEvm(aliceTron.network);
assert(evm);
const evmNodes = second ? [evm, second] : [evm];
const clock = await openChainClock(data, second ? null : LOCAL_STAND.solidityHost, evmNodes);
let hubSide: Side | null = null;
let userSide: Side | null = null;
let transport: ReturnType<typeof startCrossTransport> | null = null;

const waitForRatio = async (label: string, read: () => Promise<number>, timeoutMs: number): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while ((await read()) !== TRADED_RATIO) {
    if (Date.now() > deadline) throw new Error(`CROSS_EXIT_TIMEOUT:${label}`);
    await Bun.sleep(500);
  }
  console.log('CROSS_EXIT_STAGE', label);
};

try {
  const hub = (hubSide = await startSide(hubSeed));
  const wallet = (userSide = await startSide(userSeed));
  await createParties(hub.env, hubs, hubSeed, hub.wallet);
  await createParties(wallet.env, users, userSeed, wallet.wallet);
  await enableHubs(hub.env, hub.wallet);
  transport = startCrossTransport(hub.env, wallet.env);
  await waitFor('hub profiles', () => hubs.every(({ entityId }) => Boolean(wallet.env.gossip.getProfile(entityId))));
  const pairs = [[alice, evmHub], [aliceTron, tronHub], [bob, evmHub], [bobTron, tronHub]] as const;
  for (const [user, peer] of pairs) await openAccount(wallet, user, hub, peer);

  // Real money stands behind both Accounts of Alice: her own on the EVM chain, the hub's on TRON.
  await fundEvmSigner(evm, alice);
  await fundEvmSigner(evm, evmHub);
  await chainOf(wallet, alice).debugFundReserves(alice.entityId, TOKEN, order);
  await waitFor('reserve Alice', () => reserveOf(wallet, alice) === order, 60_000);
  await fundAccount(wallet, alice, hub, evmHub, order);
  if (second) {
    for (const owner of [aliceTron, tronHub]) await fundEvmSigner(second, owner);
    await chainOf(hub, tronHub).debugFundReserves(tronHub.entityId, TOKEN, order);
    await waitFor('reserve of the hub', () => reserveOf(hub, tronHub) === order, 60_000);
  } else {
    const token = await Bun.file(`${data}/token.json`).json();
    await fundTronSigner(wallet, aliceTron, token.evm);
    await fundTronSigner(hub, tronHub, token.evm, order);
    await depositTokens(hub, tronHub, token.evm, order);
  }
  await fundAccount(hub, tronHub, wallet, aliceTron, order);

  const submit = async (
    orderId: string, source: Party, sourceHub: Party, target: Party, targetHub: Party, size: bigint,
  ): Promise<void> => {
    const { route } = buildCrossJurisdictionSwapSubmission(wallet.env, {
      orderId,
      sourceUserEntityId: source.entityId, sourceHubEntityId: sourceHub.entityId,
      targetHubEntityId: targetHub.entityId, targetUserEntityId: target.entityId,
      sourceUserSignerId: source.signerId, sourceHubSignerId: sourceHub.signerId,
      targetHubSignerId: targetHub.signerId, targetUserSignerId: target.signerId,
      sourceTokenId: TOKEN, sourceAmount: size, targetTokenId: TOKEN, targetAmount: size,
    });
    await wallet.wallet.submitCrossJurisdictionIntent(route);
    await waitFor(`${orderId} opened`, () => hubs.every(owner =>
      Boolean(replica(hub.env, owner).state.crossJurisdictionSwaps?.get(orderId))));
  };
  const routeOf = (side: Side, owner: Party, orderId: string) =>
    replica(side.env, owner).state.crossJurisdictionSwaps?.get(orderId);
  const allAgree = () => pairs.every(([user, peer]) => accountsAgree(wallet, user, hub, peer));
  await submit(aliceOrder, alice, evmHub, aliceTron, tronHub, order);
  await waitFor('order of Alice rests', () => allAgree() && Boolean(routeOf(wallet, aliceTron, aliceOrder)?.targetPull));
  await submit(bobOrder, bobTron, tronHub, bob, evmHub, traded);
  await waitFor('two fifths traded', () => allAgree()
    && routeOf(hub, evmHub, aliceOrder)?.cumulativeFillRatio === TRADED_RATIO
    && routeOf(hub, evmHub, aliceOrder)?.status === 'partially_filled'
    && hubs.every(owner => routeOf(hub, owner, bobOrder)?.status === 'settled'), 60_000);

  const pull = routeOf(wallet, aliceTron, aliceOrder)?.targetPull;
  assert(pull);
  const ladder = ladderHashForPull(pull);
  const evmChain = chainOf(wallet, alice), tronChain = chainOf(wallet, aliceTron);
  // A TRON node answers calls from its pending state, and a pending reveal expires when the clock moves.
  const ratioOn = async (chain: typeof evmChain): Promise<number> => {
    const ratio = Number(await chain.depository.hashLadderReveals(ladder, MaxUint256));
    assert(chain.getCurrentBlockNumber);
    return Number(await chain.depository.hashLadderRevealBlock(ladder)) <= await chain.getCurrentBlockNumber() ? ratio : 0;
  };
  const firstTronBlock = (await tronChain.provider.getBlockNumber()) + 1;
  const trxBefore = await tronChain.provider.getBalance(aliceTron.signerId);

  // The dispute on TRON is hers to start. Her wallet starts the one on the EVM chain by itself.
  await send(wallet, aliceTron, [prepareDispute(tronHub)]);
  const legs = [[alice, evmHub], [aliceTron, tronHub]] as const;
  const disputeOf = (user: Party, peer: Party) => account(wallet.env, user, peer)?.activeDispute;
  await waitFor('both disputes started', () => legs.every(([user, peer]) =>
    disputeOf(user, peer)?.observedOnChain === true && batchIsMined(wallet, user)), 120_000);
  const startOf = (user: Party, peer: Party): number => {
    const start = disputeOf(user, peer)?.disputeStartTimestamp;
    assert(start, `Missing dispute of ${user.name}`);
    return start;
  };
  const evmStart = startOf(alice, evmHub), tronStart = startOf(aliceTron, tronHub);
  await waitForRatio('hub revealed on the EVM chain', () => ratioOn(evmChain), 60_000);
  assert.equal(await ratioOn(tronChain), 0, 'Only the wallet copies the traded part to TRON');

  hubSide = null;
  await stopSide(hub);
  transport.close();
  transport = null;

  // On the EVM chains she comes back only after every window, when the copy and the end are due at one moment.
  if (!second) {
    await clock.advanceTo(tronStart + 2 * RESPONSE_SECONDS + 1);
    await waitForRatio('wallet copied the traded part to TRON', () => ratioOn(tronChain), 120_000);
  }

  // The side that started a dispute over an open order may end it one day after the last reveal window closed.
  await clock.advanceTo(Math.max(evmStart + 3 * RESPONSE_SECONDS, tronStart + 4 * RESPONSE_SECONDS) + 2);
  await waitFor('wallet ended both disputes', () =>
    legs.every(([user, peer]) => !disputeOf(user, peer) && batchIsMined(wallet, user))
    && reserveOf(wallet, alice) === order - traded && reserveOf(wallet, aliceTron) === traded, 120_000);

  const settled = async (chain: typeof evmChain, user: Party, peer: Party) => ({
    ratio: await ratioOn(chain),
    userReserve: await chain.getReserves(user.entityId, TOKEN),
    hubReserve: await chain.getReserves(peer.entityId, TOKEN),
    collateral: await chain.getCollateral(user.entityId, peer.entityId, TOKEN),
  });
  const onchain = {
    evm: await settled(evmChain, alice, evmHub),
    tron: await settled(tronChain, aliceTron, tronHub),
  };
  assert.deepEqual(onchain, {
    evm: { ratio: TRADED_RATIO, userReserve: order - traded, hubReserve: traded, collateral: 0n },
    tron: { ratio: TRADED_RATIO, userReserve: traded, hubReserve: order - traded, collateral: 0n },
  }, 'Both chains must pay the same traded part');
  const fees = second ? null : await readTronFees(tronChain, aliceTron, firstTronBlock, trxBefore);
  if (fees) assert.equal(fees.transactions.length, 3, 'Start, copied reveal and end');

  await Bun.write(evidencePath, safeStringify({
    kind: second ? 'EVM_EVM_SWAP_ENDED_BY_TWO_DISPUTES' : 'EVM_TRON_SWAP_ENDED_BY_TWO_DISPUTES',
    order, traded, starts: { evm: evmStart, tron: tronStart }, onchain, fees,
    scope: 'Private EVM chain and native TVM whose clocks were moved over the dispute periods; no public release claim',
  }, 2));
  console.log('NATIVE_CROSS_EXIT_VERIFIED', safeStringify({ onchain, feeSun: fees?.feeSun }));
} catch (error) {
  await dumpFailure(`${data}/cross-exit-failure.json`, [hubSide, userSide].flatMap(side => side ? [side.env] : []), error);
  throw error;
} finally {
  for (const side of [hubSide, userSide]) if (side) await stopSide(side);
  transport?.close();
  for (const node of evmNodes) await node.destroy();
  clock.close();
}
process.exit(0);
