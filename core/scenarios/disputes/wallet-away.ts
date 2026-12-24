/**
 * What a closed or lost wallet finds when it comes back, on real contracts and with its real store.
 *
 * 1. Alice closes the tab between her click and the answer of the Hub. The payment is done once.
 * 2. While both wallets are away, the Hub starts disputes with states that pay them less than they own. Hours later
 *    Alice opens her wallet, and Bob, whose device is lost, restores his from the backup. Both answer and get all.
 */
import { readdirSync, rmSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { ZeroHash, hexlify } from 'ethers';
import { getSignerPrivateKey } from '../../account/crypto';
import { deriveDelta, isLeftEntity } from '../../account/utils';
import { loadStartProof, resolveStoredDisputeStartNonce } from '../../entity/tx/handlers/dispute/start-evidence';
import { prepareSignedBatch } from '../../hanko/batch';
import { createEmptyBatch, type JBatch } from '../../jurisdiction/machine/batch';
import { resolveDbPath } from '../../node/storage/runtime-db-path';
import type { RuntimeWsClient } from '../../node/network/p2p/ws-client';
import { quoteHtlcPaymentRoute } from '../../pathfinding/htlc-quote';
import { deriveTransferOffdeltaChange } from '../../protocol/transform/delta-movement';
import {
  buildPersistedRuntimeRecording,
  closeInfraDb,
  closeRuntimeDb,
  importRuntimeRecoveryRecording,
  loadEnvFromDB,
  processRuntime,
  readPersistedRuntimeActivityPage,
} from '../../runtime';
import { getLiveJAdapter } from '../../runtime/j-submit/live-jadapters';
import type { RuntimeReplica } from '../../runtime/types';
import { bootScenario } from '../harness/boot';
import {
  advanceScenarioPastDisputeTimeout,
  assert,
  enableStrictScenario,
  processJEvents,
  readScenarioJurisdictionUnix,
} from '../harness/helpers';
import {
  createRecoveryNetwork,
  openRecoveryAccount,
  pumpRecoveryActors,
  recoveryReplica,
  type RecoveryActor,
} from '../payments/htlc-recovery-network';

const TOKEN = 1;
const HUB_RESERVE = 10_000n;
const HOURS_AWAY = 20;

type DisputeStart = JBatch['disputeStarts'][number];

export async function walletAway(runtimeReplica: RuntimeReplica): Promise<RuntimeReplica> {
  const { env, jadapter, jurisdiction } = await bootScenario({
    name: 'wallet-away',
    signerIds: ['1'],
    runtimeReplica,
    storageEnabled: true,
  });
  const jReplica = env.state.jReplicas.get(jurisdiction.name);
  if (!jReplica) throw new Error('WALLET_AWAY_J_REPLICA_MISSING');
  jReplica.rpcs = [jurisdiction.address];
  env.state.timestamp = (await readScenarioJurisdictionUnix(jadapter)) * 1_000;
  const network = await createRecoveryNetwork(env, jadapter, jurisdiction);
  const { hub, alice, bob, actors, route } = network;
  const [aliceClient, bobClient] = network.clients;
  if (!aliceClient || !bobClient) throw new Error('WALLET_AWAY_SOCKET_MISSING');
  const restoreStrict = actors.map(actor => enableStrictScenario(actor.env, 'WALLET AWAY'));

  const accountOf = (owner: RecoveryActor, peer: RecoveryActor) => {
    const account = recoveryReplica(owner).state.accounts.get(peer.id);
    if (!account) throw new Error(`WALLET_AWAY_ACCOUNT_MISSING:${owner.id}:${peer.id}`);
    return account;
  };
  const offdelta = (owner: RecoveryActor, peer: RecoveryActor): bigint =>
    accountOf(owner, peer).state.deltas.get(TOKEN)?.offdelta ?? 0n;
  /** What the Hub owes this wallet. Nothing in these Accounts is collateral. */
  const claimOf = (wallet: RecoveryActor): bigint => {
    const delta = accountOf(wallet, hub).state.deltas.get(TOKEN);
    return delta ? deriveDelta(delta, isLeftEntity(wallet.id, hub.id)).outPeerCredit : 0n;
  };
  const agrees = (wallet: RecoveryActor): boolean => {
    const own = accountOf(wallet, hub);
    const peer = accountOf(hub, wallet);
    return !own.pendingFrame && !peer.pendingFrame && own.state.locks.size === 0 && peer.state.locks.size === 0 &&
      own.currentFrame.stateHash === peer.currentFrame.stateHash;
  };
  const disconnect = async (wallet: RecoveryActor, client: RuntimeWsClient): Promise<void> => {
    client.setReady(false);
    await pumpRecoveryActors([], () => !route.canDeliver(wallet.signer), 'wallet disconnected');
  };
  const closeWallet = async (wallet: RecoveryActor): Promise<void> => {
    await wallet.adapter.close();
    await closeRuntimeDb(wallet.env);
    await closeInfraDb(wallet.env);
  };
  /** The wallet works with the chain alone. The Hub is not connected and does not run. */
  const runAlone = async (wallet: RecoveryActor, ready: () => boolean, label: string): Promise<void> => {
    for (let round = 0; round < 80 && !ready(); round++) {
      await wallet.adapter.pollNow?.();
      wallet.env.state.timestamp += 1_000;
      await processRuntime(wallet.env);
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert(ready(), label, wallet.env);
  };
  const openWallet = async (
    wallet: RecoveryActor, client: RuntimeWsClient, opened: RuntimeReplica | null, nowMs: number,
  ): Promise<void> => {
    if (!opened) throw new Error(`WALLET_AWAY_STORE_MISSING:${wallet.signer}`);
    opened.scenarioMode = true;
    opened.quietRuntimeLogs = true;
    opened.state.timestamp = nowMs;
    restoreStrict.push(enableStrictScenario(opened, 'WALLET AWAY REOPENED'));
    const adapter = getLiveJAdapter(opened, jurisdiction.name);
    if (!adapter?.pollNow) throw new Error('WALLET_AWAY_WATCHER_MISSING');
    wallet.env = opened;
    wallet.adapter = adapter;
    network.bindPeer(wallet, client);
    adapter.startWatching(opened);
    // As every start does: read the chain first, then serve timers and peers.
    await processJEvents(opened);
  };

  const payWithClosingPayer = async (sentBeforeClosing: boolean): Promise<void> => {
    const amount = 10n;
    const quote = quoteHtlcPaymentRoute(alice.env.gossip.getProfiles(), [alice.id, hub.id, bob.id], TOKEN, amount);
    const alicePaid = offdelta(alice, hub) +
      deriveTransferOffdeltaChange(isLeftEntity(alice.id, hub.id), quote.senderLockAmount);
    const bobPaid = offdelta(bob, hub) + deriveTransferOffdeltaChange(isLeftEntity(hub.id, bob.id), amount);
    const hubFees = recoveryReplica(hub).state.paybook.feesEarned + quote.senderLockAmount - amount;
    const receipts = async (): Promise<number> => {
      const page = await readPersistedRuntimeActivityPage(alice.env, { limit: 500, scanLimit: 1_000 });
      return page.events.filter(event => event.rawType === 'HtlcFinalized').length;
    };
    const receiptsBefore = await receipts();
    if (!sentBeforeClosing) await disconnect(alice, aliceClient);
    await processRuntime(alice.env, [{
      entityId: alice.id,
      signerId: alice.signer,
      entityTxs: [{
        type: 'htlcPayment',
        data: {
          targetEntityId: bob.id,
          tokenId: TOKEN,
          amount,
          maxSenderDebit: quote.senderLockAmount,
          route: [alice.id, hub.id, bob.id],
          deliveryMode: 'async',
          description: 'closed after the click',
        },
      }],
    }]);
    await pumpRecoveryActors(
      [alice],
      () => accountOf(alice, hub).pendingFrame?.accountTxs.some(tx => tx.type === 'htlc_lock') === true &&
        ((alice.env.pendingNetworkOutputs?.length ?? 0) === 0) === sentBeforeClosing,
      'the payer has signed',
    );
    if (sentBeforeClosing) await disconnect(alice, aliceClient);
    const closedAt = alice.env.state.timestamp;
    await closeWallet(alice);
    if (sentBeforeClosing) {
      await pumpRecoveryActors([hub, bob], () => offdelta(bob, hub) === bobPaid, 'Bob is paid while the payer is away');
    }
    await openWallet(alice, aliceClient, await loadEnvFromDB(alice.signer, alice.seed), closedAt);
    assert(accountOf(alice, hub).pendingFrame !== undefined, 'the reopened wallet still knows its payment', alice.env);
    await network.shareProfiles();
    aliceClient.setReady(true);
    await pumpRecoveryActors([], () => route.canDeliver(alice.signer), 'the payer is connected again');
    await pumpRecoveryActors(
      actors,
      () => agrees(alice) && agrees(bob) && offdelta(alice, hub) === alicePaid && offdelta(bob, hub) === bobPaid,
      'the payment is done after reopening',
    );
    // A second execution would arrive now.
    for (let round = 0; round < 10; round++) {
      for (const actor of actors) await processRuntime(actor.env);
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    assert(offdelta(alice, hub) === alicePaid && offdelta(bob, hub) === bobPaid, 'the payment is done once', alice.env);
    assert(recoveryReplica(hub).state.paybook.feesEarned === hubFees, 'the Hub took one fee', hub.env);
    assert(await receipts() === receiptsBefore + 1, 'the wallet of the payer shows the payment as done', alice.env);
  };

  const payFromHub = async (wallet: RecoveryActor, amount: bigint): Promise<void> => {
    const expected = offdelta(wallet, hub) + deriveTransferOffdeltaChange(isLeftEntity(hub.id, wallet.id), amount);
    await processRuntime(hub.env, [{
      entityId: hub.id,
      signerId: hub.signer,
      entityTxs: [{
        type: 'directPayment',
        data: {
          targetEntityId: wallet.id, tokenId: TOKEN, amount, route: [hub.id, wallet.id], deliveryMode: 'direct',
          description: 'owed by the Hub',
        },
      }],
    }]);
    await pumpRecoveryActors(actors, () => agrees(wallet) && offdelta(wallet, hub) === expected, 'the Hub paid');
  };
  /** The state that both signed now. The Hub keeps it and uses it when a later one is worth more to the wallet. */
  const keepState = (wallet: RecoveryActor): DisputeStart => {
    const { state } = recoveryReplica(hub);
    const account = accountOf(hub, wallet);
    const proof = loadStartProof(state, state, account, wallet.id, hub.env.state);
    if (!proof) throw new Error(`WALLET_AWAY_STATE_UNSIGNED:${wallet.id}`);
    return {
      counterentity: wallet.id,
      nonce: resolveStoredDisputeStartNonce(account, proof.proofBodyHash).signedNonce,
      proposerIsLeft: proof.proposerIsLeft,
      proofbodyHash: proof.proofBodyHash,
      initialProofbody: proof.initialProofbody,
      watchSeed: String(proof.initialProofbody.watchSeed),
      sig: proof.counterpartyHanko,
      starterInitialArguments: '0x',
      starterCounterArguments: '0x',
      starterCounterProofCommitment: ZeroHash,
    };
  };
  const startStaleDisputes = async (disputeStarts: DisputeStart[]): Promise<void> => {
    const batch = { ...createEmptyBatch(), disputeStarts };
    const signed = prepareSignedBatch(
      batch, hub.id, hexlify(getSignerPrivateKey(hub.env, hub.signer)), BigInt(hub.adapter.chainId),
      hub.adapter.addresses.depository, BigInt(await hub.adapter.depository.entityNonces(hub.id)),
    );
    await hub.adapter.processBatch(hub.id, signed.encodedBatch, signed.hankoData, signed.nextNonce);
  };
  /** Everything of this Runtime on the disk of this device. */
  const loseDevice = (wallet: RecoveryActor): void => {
    const store = resolveDbPath(wallet.env);
    const files = readdirSync(dirname(store)).filter(name => name.startsWith(basename(store)));
    assert(files.length > 0, 'the lost device had a store');
    for (const name of files) rmSync(join(dirname(store), name), { recursive: true, force: true });
  };

  try {
    await processRuntime(hub.env, [{
      entityId: hub.id,
      signerId: hub.signer,
      entityTxs: [{ type: 'setHubConfig', data: { routingFeePPM: 0, baseFee: 3n } }],
    }]);
    await openRecoveryAccount(alice, hub, actors);
    await openRecoveryAccount(hub, bob, actors);
    await network.shareProfiles();
    await payWithClosingPayer(true);
    await payWithClosingPayer(false);

    const wallets = [{ wallet: alice, client: aliceClient }, { wallet: bob, client: bobClient }];
    const kept: DisputeStart[] = [];
    for (const { wallet } of wallets) {
      await payFromHub(wallet, 100n);
      kept.push(keepState(wallet));
      await payFromHub(wallet, 60n);
    }
    const claims = wallets.map(({ wallet }) => claimOf(wallet));
    await hub.adapter.debugFundReserves(hub.id, TOKEN, HUB_RESERVE);
    const backup = await buildPersistedRuntimeRecording(bob.env, {
      signers: [{
        index: 0, derivationIndex: 0, address: bob.signer, name: 'Bob', entityId: bob.id, jurisdiction: jurisdiction.name,
      }],
    });
    for (const { wallet, client } of wallets) {
      await disconnect(wallet, client);
      await closeWallet(wallet);
    }
    loseDevice(bob);

    // From here the Runtime of the Hub stands still: nothing but the chain can help the wallets.
    await startStaleDisputes(kept);
    const openedAt = (await readScenarioJurisdictionUnix(hub.adapter)) + HOURS_AWAY * 3_600;
    await advanceScenarioPastDisputeTimeout(hub.env, hub.adapter, openedAt);
    await openWallet(alice, aliceClient, await loadEnvFromDB(alice.signer, alice.seed), openedAt * 1_000);
    await openWallet(bob, bobClient, await importRuntimeRecoveryRecording(backup, bob.seed), openedAt * 1_000);

    let timeout = 0;
    for (const [index, { wallet }] of wallets.entries()) {
      const dispute = () => accountOf(wallet, hub).activeDispute;
      const staleNonce = kept[index]!.nonce;
      await runAlone(
        wallet, () => (dispute()?.selectedCounterNonce ?? 0) > staleNonce, 'the wallet answered with its newer state',
      );
      assert(dispute()?.initialNonce === staleNonce, 'the Hub had started with the older state', wallet.env);
      timeout = Math.max(timeout, dispute()?.disputeTimeout ?? 0);
    }
    assert(await readScenarioJurisdictionUnix(hub.adapter) < timeout, 'both answers were in time');

    for (const { wallet } of wallets) {
      await advanceScenarioPastDisputeTimeout(wallet.env, hub.adapter, timeout + 60);
      await runAlone(wallet, () => !accountOf(wallet, hub).activeDispute, 'the wallet finished the dispute');
    }
    for (const [index, { wallet }] of wallets.entries()) {
      const received = await hub.adapter.getReserves(wallet.id, TOKEN);
      assert(received === claims[index], `the wallet got ${received} of the ${claims[index]} that the Hub owed`, wallet.env);
    }
    assert(
      await hub.adapter.getReserves(hub.id, TOKEN) === HUB_RESERVE - claims.reduce((sum, claim) => sum + claim, 0n),
      'the Hub paid the newer states and no more',
    );
    network.assertHealthy();
    console.log(`WALLET_AWAY_OK:payments=2 disputes=2 hoursAway=${HOURS_AWAY} claims=${claims.join(',')}`);
    return hub.env;
  } finally {
    for (const restore of restoreStrict) restore();
    await network.close();
  }
}
