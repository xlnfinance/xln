import { strict as assert } from 'node:assert';
import { resolve } from 'node:path';
import { ZeroHash } from 'ethers';
import { Depository__factory } from '../../../jurisdictions/typechain-types';
import { RESPONSE_SECONDS } from '../../../core/account/config/dispute-config';
import { buildPaymentRuntimeInput } from '../../../core/node/api/payments/command';
import { safeStringify } from '../../../core/protocol/serialization';
import { replaceJurisdictionRpc } from '../../../core/runtime/recovery/j-rpc-replace';
import { buildBroadcastTx } from '../../../frontend/src/lib/components/Entity/account/entity-action-txs';
import {
  account, accountSnapshot, amount, createParties, dumpFailure, enableHubs, hubSeed, hubs, replica, startCrossTransport,
  userSeed, users, waitFor,
} from '../cross-swap-context';
import { chainSeconds } from '../flows/watchtower-evidence';
import { LOCAL_STAND } from '../flows/watchtower-stand-guard';
import { openChainClock } from './chain-clock';
import {
  accountsAgree, batchIsMined, chainOf, depositTokens, fundAccount, fundTronSigner, openAccount, prepareDispute,
  readTronFees, reserveOf, send, startSide, stopSide, TOKEN, type Side,
} from './steps';

// A person leaves a hub on TRON. The hub and its TRON server are gone, so the wallet alone starts the dispute, waits for
// the two days, ends it and holds the money in its reserve. Every step is the one that the wallet itself makes.
const data = resolve(process.env['XLN_TRON_STAND_PATH'] ?? '');
assert.equal(process.env['XLN_DB_PATH'], `${data}/wallet-exit/runtime`);
const evidencePath = `${data}/wallet-exit.json`;
assert.equal(await Bun.file(evidencePath).exists(), false, 'The exit needs a stand that has not run it yet');
const token = await Bun.file(`${data}/token.json`).json();
const hub = hubs[1], user = users[1];
const paid = 3_000_000n;

/** One public address of a TRON node, as a hub or a node provider offers it. */
const serveTronNode = () => {
  let requests = 0;
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      requests += 1;
      const { pathname, search } = new URL(request.url);
      const upstream = pathname.startsWith('/jsonrpc')
        ? new URL(LOCAL_STAND.rpc).origin
        : pathname.startsWith('/walletsolidity/') ? LOCAL_STAND.solidityHost : LOCAL_STAND.fullHost;
      const answer = await fetch(`${upstream}${pathname}${search}`, {
        method: request.method,
        headers: { 'content-type': request.headers.get('content-type') ?? 'application/json' },
        ...(request.method === 'POST' ? { body: await request.text() } : {}),
      });
      return new Response(await answer.arrayBuffer(), {
        status: answer.status,
        headers: { 'content-type': answer.headers.get('content-type') ?? 'application/json' },
      });
    },
  });
  return { url: `${server.url.origin}/jsonrpc`, requests: () => requests, stop: () => server.stop(true) };
};

const clock = await openChainClock(data, LOCAL_STAND.solidityHost);
const hubServer = serveTronNode();
const ownServer = serveTronNode();
let hubSide: Side | null = null;
let userSide: Side | null = null;
let transport: ReturnType<typeof startCrossTransport> | null = null;
try {
  const provider = (hubSide = await startSide(hubSeed));
  const wallet = (userSide = await startSide(userSeed));
  await replaceJurisdictionRpc(wallet.env, user.network, hubServer.url);
  await createParties(provider.env, [hub], hubSeed, provider.wallet);
  await createParties(wallet.env, [user], userSeed, wallet.wallet);
  await enableHubs(provider.env, provider.wallet, [hub]);
  transport = startCrossTransport(provider.env, wallet.env, { hubs: [hub], users: [user] });
  await waitFor('hub profile', () => Boolean(wallet.env.gossip.getProfile(hub.entityId)));
  await openAccount(wallet, user, provider, hub);
  await fundTronSigner(wallet, user, token.evm, amount);
  await depositTokens(wallet, user, token.evm, amount);
  await fundAccount(wallet, user, provider, hub, amount);

  // After this payment the signed state differs from what the chain knows, so the end proves that the state was used.
  await wallet.wallet.send(buildPaymentRuntimeInput({
    entityId: user.entityId, signerId: user.signerId, targetEntityId: hub.entityId, tokenId: TOKEN,
    deliveryMode: 'direct', description: '',
    route: { path: [user.entityId, hub.entityId], totalFee: 0n, senderAmount: paid, recipientAmount: paid },
  }));
  await waitFor('payment signed by both', () => accountsAgree(wallet, user, provider, hub)
    && accountSnapshot(wallet.env, user, hub).view.outCollateral === amount - paid);

  hubSide = null;
  await stopSide(provider);
  transport.close();
  transport = null;
  await hubServer.stop();
  assert(hubServer.requests() > 0, 'The wallet never used the server of the hub');
  await replaceJurisdictionRpc(wallet.env, user.network, ownServer.url);

  const chain = chainOf(wallet, user);
  const depository = Depository__factory.connect(chain.addresses.depository, chain.provider);
  const firstBlock = (await chain.provider.getBlockNumber()) + 1;
  const trxBefore = await chain.provider.getBalance(user.signerId);
  const draft = () => replica(wallet.env, user).state.jBatchState?.batch;
  const dispute = () => account(wallet.env, user, hub)?.activeDispute;
  await send(wallet, user, [prepareDispute(hub)]);
  await waitFor('dispute drafted', () => draft()?.disputeStarts.length === 1);
  await send(wallet, user, [buildBroadcastTx()]);
  await waitFor('dispute started on TRON', () => dispute()?.observedOnChain === true && batchIsMined(wallet, user), 90_000);
  const started = dispute();
  assert(started?.disputeStartTimestamp);
  assert.equal(started.disputeTimeout - started.disputeStartTimestamp, 2 * RESPONSE_SECONDS, 'One day for each side');
  assert.equal((await chain.getAccountInfo(user.entityId, hub.entityId)).disputeTimeout, BigInt(started.disputeTimeout));
  assert.equal(await chain.getReserves(user.entityId, TOKEN), 0n, 'No money may move before the end of the period');

  await clock.advanceTo(started.disputeTimeout + 1);
  await waitFor('wallet ended the dispute', () =>
    !dispute() && reserveOf(wallet, user) === amount - paid && batchIsMined(wallet, user), 120_000);

  const onchain = {
    userReserve: await chain.getReserves(user.entityId, TOKEN),
    hubReserve: await chain.getReserves(hub.entityId, TOKEN),
    collateral: await chain.getCollateral(user.entityId, hub.entityId, TOKEN),
    disputeHash: (await chain.getAccountInfo(user.entityId, hub.entityId)).disputeHash,
  };
  assert.deepEqual(onchain, {
    userReserve: amount - paid, hubReserve: paid, collateral: 0n, disputeHash: ZeroHash,
  });

  const finalized = depository.interface.getEvent('DisputeFinalized').topicHash;
  const [end, ...others] = await chain.provider.getLogs({
    address: chain.addresses.depository, topics: [finalized], fromBlock: firstBlock, toBlock: 'latest',
  });
  assert(end && others.length === 0);
  const endBlock = await chain.provider.getBlock(end.blockNumber);
  assert(endBlock && chainSeconds(endBlock.timestamp) >= BigInt(started.disputeTimeout), 'The period was cut short');
  const fees = await readTronFees(chain, user, firstBlock, trxBefore);
  assert.equal(fees.transactions.length, 2, 'One transaction starts the dispute and one ends it');
  assert(ownServer.requests() > 0);

  await Bun.write(evidencePath, safeStringify({
    kind: 'NATIVE_TRON_WALLET_EXIT_WITHOUT_HUB',
    period: { start: started.disputeStartTimestamp, end: started.disputeTimeout, closedAt: chainSeconds(endBlock.timestamp) },
    collateralBefore: amount, paidToHub: paid, onchain, fees,
    scope: 'Private native TVM whose clock was moved over the dispute period; no public release claim',
  }, 2));
  console.log('NATIVE_WALLET_EXIT_VERIFIED', safeStringify({ onchain, feeSun: fees.feeSun }));
} catch (error) {
  await dumpFailure(`${data}/wallet-exit-failure.json`, [hubSide, userSide].flatMap(side => side ? [side.env] : []), error);
  throw error;
} finally {
  for (const side of [hubSide, userSide]) if (side) await stopSide(side);
  transport?.close();
  await hubServer.stop();
  await ownServer.stop();
  clock.close();
}
process.exit(0);
