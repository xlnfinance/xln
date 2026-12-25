import { HTLC_ENFORCEMENT_RESERVE_MS } from '../../config/constants';
/** Late preimage + withheld upstream ACK survive WAL reopen and reach the real J. */
import { closeRuntimeDb, closeInfraDb, loadEnvFromDB, processRuntime } from '../../runtime';
import type { RuntimeReplica } from '../../runtime/types';
import { getLiveJAdapter } from '../../runtime/j-submit/live-jadapters';
import { bootScenario } from '../harness/boot';
import {
  assert,
  assertRuntimeIdle,
  enableStrictScenario,
  readScenarioJurisdictionUnix,
  pinScenarioJurisdictionUnix,
} from '../harness/helpers';
import { quoteHtlcPaymentRoute } from '../../pathfinding/htlc-quote';
import { withDeterministicHtlcTestSecret } from '../../protocol/htlc/test-secret-capability';
import { hashHtlcSecret } from '../../protocol/htlc/utils';
import { earliestDerivedDeadline } from '../../entity/scheduler/derived-deadlines';

import { deriveDelta, isLeftEntity } from '../../account/utils';
import { deriveTransferOffdeltaChange } from '../../protocol/transform/delta-movement';
import {
  createRecoveryNetwork,
  recoveryReplica,
  pumpRecoveryActors,
  openRecoveryAccount,
} from './htlc-recovery-network';

const SECRET = `0x${'81'.repeat(32)}`;
const HASHLOCK = hashHtlcSecret(SECRET);

const proveOfflinePayment = async (network: Awaited<ReturnType<typeof createRecoveryNetwork>>) => {
  const { alice, hub, actors, route } = network;
  const client = network.clients[0];
  if (!client) throw new Error('HTLC_RECOVERY_ALICE_SOCKET_MISSING');
  const checkPayment = (expected: bigint, label: string) => {
    const a = recoveryReplica(alice).state.accounts.get(hub.id);
    const h = recoveryReplica(hub).state.accounts.get(alice.id);
    assert(a && h && !a.pendingFrame && !h.pendingFrame && a.currentHeight === h.currentHeight,
      `${label} both peers committed the same Account height`);
    const aliceDelta = a.state.deltas.get(1)?.offdelta;
    const hubDelta = h.state.deltas.get(1)?.offdelta;
    assert(aliceDelta === expected && hubDelta === expected,
      `${label} Alice=${aliceDelta} Hub=${hubDelta} expected offdelta=${expected}`);
  };
  checkPayment(0n, 'Before disconnect');
  route.setReady(false);
  await pumpRecoveryActors([], () => !client.canDeliver(), 'Hub offline');
  const before = recoveryReplica(hub).state.height;
  await processRuntime(alice.env, [
    {
      entityId: alice.id,
      signerId: alice.signer,
      entityTxs: [
        {
          type: 'directPayment',
          data: {
            targetEntityId: hub.id,
            tokenId: 1,
            amount: 1n,
            route: [alice.id, hub.id],
            deliveryMode: 'direct',
            description: 'offline delivery',
          },
        },
      ],
    },
  ]);
  await processRuntime(alice.env);
  assert((alice.env.pendingNetworkOutputs?.length ?? 0) > 0, 'offline payment remains in committed outbox', alice.env);
  assert(recoveryReplica(hub).state.height === before, 'offline Hub cannot commit', hub.env);
  route.setReady(true);
  await pumpRecoveryActors(
    actors,
    () => {
      const a = recoveryReplica(alice).state.accounts.get(hub.id);
      const h = recoveryReplica(hub).state.accounts.get(alice.id);
      return !!a && !!h && !a.pendingFrame && !h.pendingFrame && recoveryReplica(hub).state.height > before;
    },
    'deferred payment committed',
  );
  checkPayment(deriveTransferOffdeltaChange(isLeftEntity(alice.id, hub.id), 1n), 'Recovered direct payment');
  const delta = recoveryReplica(hub).state.accounts.get(alice.id)?.state.deltas.get(1);
  if (!delta) throw new Error('HTLC_RECOVERY_PAYMENT_DELTA_MISSING');
  assert(
    deriveDelta(delta, isLeftEntity(hub.id, alice.id)).outPeerCredit === 1n,
    'reconnected Hub receives exactly one unit',
    hub.env,
  );
  await processRuntime(hub.env, [
    {
      entityId: hub.id,
      signerId: hub.signer,
      entityTxs: [
        {
          type: 'directPayment',
          data: {
            targetEntityId: alice.id,
            tokenId: 1,
            amount: 1n,
            route: [hub.id, alice.id],
            deliveryMode: 'direct',
            description: 'offline delivery refund',
          },
        },
      ],
    },
  ]);
  await pumpRecoveryActors(
    actors,
    () =>
      [alice, hub].every(actor => {
        const peer = actor === alice ? hub : alice;
        const account = recoveryReplica(actor).state.accounts.get(peer.id);
        return !!account && !account.pendingFrame && account.state.deltas.get(1)?.offdelta === 0n;
      }),
    'exact net-zero refund',
  );
  checkPayment(0n, 'Direct refund');
};

export async function htlcAckRecovery(runtimeReplica: RuntimeReplica): Promise<RuntimeReplica> {
  const { env, jadapter, jurisdiction } = await bootScenario({
    name: 'htlc-ack-recovery',
    signerIds: ['1'],
    runtimeReplica,
    storageEnabled: true,
  });
  const jReplica = env.state.jReplicas.get(jurisdiction.name);
  if (!jReplica) throw new Error('HTLC_ACK_RECOVERY_J_REPLICA_MISSING');
  jReplica.rpcs = [jurisdiction.address];
  env.state.timestamp = (await readScenarioJurisdictionUnix(jadapter)) * 1_000;
  const network = await createRecoveryNetwork(env, jadapter, jurisdiction);
  const { hub, alice, bob, actors, route } = network;
  const aliceClient = network.clients[0];
  if (!aliceClient) throw new Error('HTLC_ACK_RECOVERY_ALICE_SOCKET_MISSING');
  const restoreStrict = actors.map(actor => enableStrictScenario(actor.env, 'HTLC ACK RECOVERY'));
  try {
    const routingFee = 3n;
    await processRuntime(hub.env, [{
      entityId: hub.id,
      signerId: hub.signer,
      entityTxs: [{ type: 'setHubConfig', data: { routingFeePPM: 0, baseFee: routingFee } }],
    }]);
    await openRecoveryAccount(alice, hub, actors);
    await openRecoveryAccount(hub, bob, actors);
    await network.shareProfiles();
    await proveOfflinePayment(network);
    const amount = 10n;
    const hubUpstream = () => recoveryReplica(hub).state.accounts.get(alice.id);
    const hubDownstream = () => recoveryReplica(hub).state.accounts.get(bob.id);
    const bobDownstream = () => recoveryReplica(bob).state.accounts.get(hub.id);
    const downstreamBefore = hubDownstream()?.state.deltas.get(1)?.offdelta;
    if (downstreamBefore === undefined) throw new Error('HTLC_ACK_RECOVERY_DOWNSTREAM_DELTA_MISSING');
    const quote = quoteHtlcPaymentRoute(alice.env.gossip.getProfiles(), [alice.id, hub.id, bob.id], 1, amount);
    assert(quote.senderLockAmount === amount + routingFee, 'Quote includes the configured routing fee', alice.env);
    const downstreamExpected = downstreamBefore + deriveTransferOffdeltaChange(isLeftEntity(hub.id, bob.id), amount);
    const downstreamAgrees = () => {
      const downstream = hubDownstream();
      const recipient = bobDownstream();
      return downstream && recipient &&
        !downstream.pendingFrame && !recipient.pendingFrame &&
        !downstream.state.locks.has(HASHLOCK) && !recipient.state.locks.has(HASHLOCK) &&
        downstream.currentHeight === recipient.currentHeight &&
        downstream.currentFrame.stateHash === recipient.currentFrame.stateHash &&
        downstream.state.deltas.get(1)?.offdelta === downstreamExpected &&
        recipient.state.deltas.get(1)?.offdelta === downstreamExpected;
    };
    const feesBefore = recoveryReplica(hub).state.paybook.feesEarned;
    const assertDownstreamPaid = (label: string) => {
      const downstream = hubDownstream();
      const actualDelta = downstream?.state.deltas.get(1)?.offdelta;
      assert(actualDelta === downstreamExpected && !downstream?.state.locks.has(HASHLOCK),
        `${label}: Hub's settled downstream offdelta=${actualDelta} expected=${downstreamExpected}`, hub.env);
      const fee = recoveryReplica(hub).state.paybook.feesEarned - feesBefore;
      assert(fee === routingFee, `${label}: Hub fee=${fee} expected=${routingFee}`, hub.env);
    };
    await processRuntime(alice.env, [
      {
        entityId: alice.id,
        signerId: alice.signer,
        entityTxs: [
          withDeterministicHtlcTestSecret(
            {
              type: 'htlcPayment',
              data: {
                targetEntityId: bob.id,
                tokenId: 1,
                amount,
                maxSenderDebit: quote.senderLockAmount,
                route: [alice.id, hub.id, bob.id],
                deliveryMode: 'async',
                description: 'late-ack-recovery',
              },
            },
            SECRET,
          ),
        ],
      },
    ]);
    await pumpRecoveryActors(
      [hub, alice],
      () =>
        recoveryReplica(hub)
          .state.accounts.get(bob.id)
          ?.pendingFrame?.accountTxs.some(tx => tx.type === 'htlc_lock') === true,
      'downstream signed lock',
    );
    const inbound = hubUpstream()?.state.locks.get(HASHLOCK);
    assert(inbound?.amount === quote.senderLockAmount, 'Upstream lock covers the quoted sender debit', hub.env);

    // Hold Hub's ingress, then disconnect Alice through authenticated transport
    // readiness. WAL-owned outputs remain intact and cannot bypass this partition.
    route.setReady(false);
    aliceClient.setReady(false);
    await pumpRecoveryActors([], () => !route.canDeliver(alice.signer), 'Alice offline');
    // Let Bob receive and resolve the downstream lock at the late clock.
    // A resolve submitted before the jump would age Bob's own ACK timer across it.
    for (const actor of actors) {
      actor.env.state.timestamp = Number(inbound.timelock) - HTLC_ENFORCEMENT_RESERVE_MS - 40_000;
    }
    await pinScenarioJurisdictionUnix(hub.env, hub.adapter, Math.floor(hub.env.state.timestamp / 1_000));
    route.setReady(true);
    await pumpRecoveryActors(
      [hub, bob],
      () => recoveryReplica(hub).state.paybook.entries.get(HASHLOCK)?.secretAckPending === true &&
        downstreamAgrees() === true,
      'downstream payment committed on both peers with only the upstream ACK pending',
    );
    const pending = recoveryReplica(hub).state.paybook.entries.get(HASHLOCK);
    assert(
      pending?.secret === SECRET && pending.secretAckPending,
      'verified preimage must await upstream ACK',
      hub.env,
    );
    const assertUnacknowledged = (label: string) => {
      const upstream = hubUpstream();
      const lock = upstream?.state.locks.get(HASHLOCK);
      assert(
        lock?.amount === quote.senderLockAmount && lock.timelock === inbound.timelock &&
          upstream?.state.deltas.get(1)?.offdelta === 0n,
        `${label}: upstream lock remains at its quoted amount and deadline with no committed debit`,
        hub.env,
      );
    };
    assertUnacknowledged('Before WAL reopen');
    assertDownstreamPaid('Before WAL reopen');
    const paidFrame = hubDownstream()?.currentFrame;
    assert(paidFrame, 'Hub retained the signed downstream payment frame', hub.env);
    const wakeAt = Number(inbound.timelock) - HTLC_ENFORCEMENT_RESERVE_MS;
    assert(
      earliestDerivedDeadline(recoveryReplica(hub).state) === wakeAt,
      'wake must preserve enforcement reserve',
      hub.env,
    );

    await hub.adapter.close();
    await closeRuntimeDb(hub.env);
    await closeInfraDb(hub.env);
    const restored = await loadEnvFromDB(hub.signer, hub.seed);
    if (!restored) throw new Error('HTLC_ACK_RECOVERY_WAL_REOPEN_FAILED');
    hub.env = restored;
    restored.scenarioMode = true;
    restored.quietRuntimeLogs = true;
    restoreStrict.push(enableStrictScenario(restored, 'HTLC ACK RECOVERY REPLAY'));
    const adapter = getLiveJAdapter(restored, jurisdiction.name);
    if (!adapter?.pollNow) throw new Error('HTLC_ACK_RECOVERY_RESTORED_WATCHER_MISSING');
    hub.adapter = adapter;
    network.bindHub();
    await network.shareProfiles();
    const restoredEntry = recoveryReplica(hub).state.paybook.entries.get(HASHLOCK);
    assert(
      restoredEntry?.secret === SECRET && restoredEntry.secretAckPending,
      'WAL replay must retain verified preimage and pending ACK',
      restored,
    );
    assertUnacknowledged('After WAL reopen');
    assertDownstreamPaid('After WAL reopen');
    assert(downstreamAgrees() && hubDownstream()?.currentFrame.stateHash === paidFrame.stateHash,
      'WAL replay retained the exact paid frame on the downstream account', restored);
    assert(
      earliestDerivedDeadline(recoveryReplica(hub).state) === wakeAt,
      'WAL replay must reconstruct the same early wake',
      restored,
    );
    for (const actor of actors) actor.env.state.timestamp = wakeAt;
    adapter.startWatching(restored);
    await pinScenarioJurisdictionUnix(restored, adapter, Math.floor(wakeAt / 1_000));
    await pumpRecoveryActors(
      [hub, bob],
      () => recoveryReplica(hub).state.accounts.get(alice.id)?.status === 'disputed',
      'auto-broadcast upstream dispute',
    );
    // The reveal leaves first. The dispute start may wait behind it only under the latch that sends it next.
    const jBatchState = recoveryReplica(hub).state.jBatchState;
    assert(
      jBatchState?.batch.disputeStarts.length === 0 || jBatchState?.autoBroadcastDraft === true,
      'S1-3 deadline must auto-broadcast the drafted dispute without leaving an unsent draft',
      restored,
    );
    for (let i = 0; i < 25; i++) {
      await adapter.pollNow();
      await processRuntime(restored);
      if (recoveryReplica(hub).state.accounts.get(alice.id)?.activeDispute?.observedOnChain) break;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    const account = recoveryReplica(hub).state.accounts.get(alice.id);
    assert(
      account?.activeDispute?.observedOnChain === true,
      'authenticated real J receipt must confirm the dispute',
      restored,
    );
    const revealedAt = await adapter.depository.secretReveals(HASHLOCK);
    assert(
      revealedAt > 0n && revealedAt * 1_000n <= inbound.timelock,
      'the retained preimage must reach the registry before the inbound lock expires',
      restored,
    );
    network.assertHealthy();
    // Rejoin after proving offline enforcement so the oracle also checks a drained network.
    aliceClient.setReady(true);
    await pumpRecoveryActors([], () => route.canDeliver(alice.signer), 'Alice rejoined');
    for (let i = 0; i < 12; i++) {
      for (const actor of actors) await processRuntime(actor.env);
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    // Her own dispute start lost to the Hub's. An ACK signs exactly the proof that it accepts, so she holds the very
    // proof that the Hub started with: nothing newer exists to register, and nothing of hers may stay queued.
    const aliceAccount = () => recoveryReplica(alice).state.accounts.get(hub.id);
    for (let i = 0; i < 25 && aliceAccount()?.activeDispute?.observedOnChain !== true; i++) {
      await alice.adapter.pollNow?.();
      for (const actor of actors) await processRuntime(actor.env);
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    const answered = aliceAccount();
    const dispute = answered?.activeDispute;
    assert(
      dispute?.observedOnChain === true && dispute.startedByLeft === isLeftEntity(hub.id, alice.id),
      "Alice must record the Hub's dispute start from the real J",
      alice.env,
    );
    assert(
      answered?.counterpartyDisputeProofNonce === dispute.initialNonce &&
        answered.counterpartyDisputeProofProposerIsLeft === dispute.initialProposerIsLeft &&
        answered.counterpartyDisputeProofBodyHash?.toLowerCase() === dispute.initialProofbodyHash.toLowerCase(),
      'the ACK that Alice holds must sign the very proof that the Hub started with',
      alice.env,
    );
    const aliceBatch = recoveryReplica(alice).state.jBatchState;
    assert(
      dispute.selectedCounterNonce === undefined && !aliceBatch?.sentBatch &&
        (aliceBatch?.batch.disputeStarts.length ?? 0) === 0 && (aliceBatch?.batch.counterDisputes.length ?? 0) === 0,
      "Alice's lost start must leave neither a counter-proof nor an unsent operation",
      alice.env,
    );
    assertDownstreamPaid('After chain reveal and reconnect');
    const downstream = hubDownstream();
    const recipient = bobDownstream();
    assert(
      downstreamAgrees() && downstream?.currentFrame.stateHash === paidFrame.stateHash,
      `Bob and the Hub retain the original downstream payment after recovery: ` +
        `Hub=${downstream?.currentHeight}:${downstream?.currentFrame.stateHash} ` +
        `Bob=${recipient?.currentHeight}:${recipient?.currentFrame.stateHash}:${recipient?.state.deltas.get(1)?.offdelta} ` +
        `expected=${paidFrame.height}:${paidFrame.stateHash}:${downstreamExpected}`,
      bob.env,
    );
    network.assertHealthy();
    for (const actor of actors) assertRuntimeIdle(actor.env, `HTLC recovery ${actor.id}`);
    console.log(`HTLC_ACK_RECOVERY_OK:route=3 sovereignRuntimes=3 preimage=retained wake=${wakeAt} realJDisputes=1`);
    return restored;
  } finally {
    for (const restore of restoreStrict) restore();
    await network.close();
  }
}
