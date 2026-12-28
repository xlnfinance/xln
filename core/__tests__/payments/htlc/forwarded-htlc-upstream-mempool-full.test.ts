import { afterEach, expect, test } from 'bun:test';
import { LIMITS } from '../../../config/constants';
import { defaultAccountDisputeConfig } from '../../../account/config/dispute-config';
import { accountMempoolHeadroom } from '../../../account/input/mempool';
import { boardContracts, boardNetwork, closeDevices, connect, createDeviceOn, type Device } from '../../helpers/consensus/board-devices';
import { PersistentEntityCollectionMap } from '../../../entity/state/persistent-collection-map';
import { getEntityAccountForWrite } from '../../../entity/state/persistent-account-map';
import { EntityAccountCandidateMap } from '../../../entity/state/candidate-map';
import { installTsAccountWorkerAuthority } from '../../../runtime/workers/account/provider';
import { shareCertifiedProfilesAcrossRuntimes } from '../../finance/simulation/economy-harness';
import { loseMessages, pay, settle, state, submit } from '../../helpers/consensus/settlement-race';
import { createTestEntityImportRuntimeTx } from '../../../qa/entity-creation-fixture';
import * as xln from '../../../runtime';

afterEach(closeDevices);

const workersBefore = process.env['XLN_TS_ACCOUNT_WORKERS'];
afterEach(() => {
  if (workersBefore === undefined) delete process.env['XLN_TS_ACCOUNT_WORKERS'];
  else process.env['XLN_TS_ACCOUNT_WORKERS'] = workersBefore;
});

const bootDevice = async (slot: 'one' | 'two' | 'three'): Promise<Device> => {
  const device = createDeviceOn(slot, boardNetwork, boardContracts);
  xln.enqueueRuntimeInput(device.env, {
    runtimeTxs: [createTestEntityImportRuntimeTx(device.env, {
      entityId: device.personal,
      signerId: device.signer,
      data: {
        isProposer: true,
        config: {
          mode: 'proposer-based',
          threshold: 1n,
          validators: [device.signer],
          shares: { [device.signer]: 1n },
          jurisdiction: { ...boardNetwork, blockTimeMs: 1_000 },
        },
      },
    })],
    entityInputs: [],
  });
  await xln.processRuntime(device.env, []);
  await submit(device, {
    type: 'propose',
    data: { proposer: device.signer, action: { type: 'collective_message', data: { message: 'Open' } } },
  });
  return device;
};

const reloadWorkerCoordinatorIfEnabled = (env: Device['env']): void => {
  if (env.accountAuthorityExecutionMode === undefined) return;
  delete env.accountAuthorityExecutionMode;
  delete env.accountAuthorityEntityStageProvider;
  installTsAccountWorkerAuthority(env);
};

const openCreditLine = async (from: Device, to: Device, amount: bigint): Promise<void> => {
  await submit(from, {
    type: 'openAccount',
    data: { targetEntityId: to.personal, disputeConfig: defaultAccountDisputeConfig(), tokenId: 1, creditAmount: amount },
  });
  await settle([from, to]);
  await submit(to, {
    type: 'extendCredit',
    data: { counterpartyEntityId: from.personal, tokenId: 1, amount },
  });
  await settle([from, to]);
};

for (const workers of ['0', '2'] as const) {
  test(`forwarded HTLC failure with full upstream mempool never halts Runtime and resolves once room opens (workers=${workers})`, async () => {
    process.env['XLN_TS_ACCOUNT_WORKERS'] = workers;
    const sender = await bootDevice('one');
    const hub = await bootDevice('two');
    const receiver = await bootDevice('three');
    connect([sender, hub, receiver]);
    for (const d of [sender, hub, receiver]) {
      d.env.infrastructure!.observeOnlineEntityIds = ids => new Set(ids);
    }
    await shareCertifiedProfilesAcrossRuntimes(sender.env, hub.env);
    await shareCertifiedProfilesAcrossRuntimes(hub.env, sender.env);
    await shareCertifiedProfilesAcrossRuntimes(hub.env, receiver.env);
    await shareCertifiedProfilesAcrossRuntimes(receiver.env, hub.env);
    await openCreditLine(sender, hub, 1_000n);
    await openCreditLine(hub, receiver, 1_000n);

    // Create a REAL signed pendingFrame on Hub -> sender (waiting for sender's ACK).
    const restoreSender = loseMessages([sender]);
    await pay(hub, sender, 1n);
    await xln.processRuntime(hub.env, []);
    restoreSender();
    const pendingOccupancy = state(hub).accounts.get(sender.personal)!.pendingFrame!.accountTxs.length;
    expect(pendingOccupancy).toBeGreaterThan(0);

    const hashlock = `0x${'ab'.repeat(32)}`;
    const hashlock2 = `0x${'cd'.repeat(32)}`;
    const hubState = state(hub);
    const candidateAccounts = new EntityAccountCandidateMap(hubState.accounts);
    const hubInbound = getEntityAccountForWrite(candidateAccounts, sender.personal)!;
    const hubOutbound = getEntityAccountForWrite(candidateAccounts, receiver.personal)!;

    // Install two forwarded HTLC routes A -> Hub -> B in Hub's paybook.
    const entries = new Map(hubState.paybook.entries);
    entries.set(hashlock, {
      hashlock,
      tokenId: 1,
      amount: 100n,
      inboundEntity: sender.personal,
      outboundEntity: receiver.personal,
      pendingFee: 0n,
      createdTimestamp: hubState.timestamp,
    });
    entries.set(hashlock2, {
      hashlock: hashlock2,
      tokenId: 1,
      amount: 100n,
      inboundEntity: sender.personal,
      outboundEntity: receiver.personal,
      pendingFee: 0n,
      createdTimestamp: hubState.timestamp,
    });
    hubState.paybook = { ...hubState.paybook, entries: PersistentEntityCollectionMap.from(entries, 'paybookHashlock') };

    // Queue two already-expired forwarded htlc_locks in Hub -> B so proposing them emits failedHtlcLocks.
    const expiredLock = (id: string) => ({
      type: 'htlc_lock' as const,
      data: {
        lockId: id,
        hashlock: id,
        tokenId: 1,
        amount: 100n,
        timelock: 1n,
        revealBeforeHeight: 1,
      },
    });
    hubOutbound.mempool.push(expiredLock(hashlock), expiredLock(hashlock2));

    // Saturate Hub's upstream Account A to LIMITS.ACCOUNT_MEMPOOL_SIZE INCLUDING real pendingFrame occupancy.
    const fillerTx = { type: 'add_delta' as const, data: { tokenId: 1 } };
    hubInbound.mempool = Array.from({ length: LIMITS.ACCOUNT_MEMPOOL_SIZE - pendingOccupancy }, () => fillerTx);
    expect(accountMempoolHeadroom(hubInbound)).toBe(0);
    hubState.accounts = candidateAccounts.sealCandidate();
    reloadWorkerCoordinatorIfEnabled(hub.env);

    // Queue an honest unrelated sibling transaction on Hub.
    xln.enqueueRuntimeInput(hub.env, {
      entityInputs: [{
        entityId: hub.personal,
        signerId: hub.signer,
        entityTxs: [{ type: 'chat', data: { from: hub.signer, message: 'hub-alive-while-a-full' } }],
      }],
    });

    // 1. With A completely full, Runtime MUST NOT halt; sibling chat commits; paybook & locks stay queued.
    const outcomeFull = await xln.processRuntime(hub.env, []).then(() => 'ok', (err: Error) => err.message);
    expect(outcomeFull).toBe('ok');
    expect(hub.env.infrastructure?.operatorStatus).toBeUndefined();
    expect(state(hub).paybook.entries.has(hashlock)).toBe(true);
    expect(state(hub).paybook.entries.has(hashlock2)).toBe(true);
    expect(state(hub).accounts.get(receiver.personal)!.mempool.filter(tx => tx.type === 'htlc_lock')).toHaveLength(2);

    // 2. Free exactly 1 slot in A (leaving real pendingFrame untouched): first lock resolves, second stays queued.
    const cand1 = new EntityAccountCandidateMap(state(hub).accounts);
    const liveInbound = getEntityAccountForWrite(cand1, sender.personal)!;
    liveInbound.mempool.pop();
    state(hub).accounts = cand1.sealCandidate();
    reloadWorkerCoordinatorIfEnabled(hub.env);
    expect(accountMempoolHeadroom(liveInbound)).toBe(1);
    xln.enqueueRuntimeInput(hub.env, {
      entityInputs: [{
        entityId: hub.personal,
        signerId: hub.signer,
        entityTxs: [{ type: 'chat', data: { from: hub.signer, message: 'hub-wake-one-slot' } }],
      }],
    });
    const outcomeOneSlot = await xln.processRuntime(hub.env, []).then(() => 'ok', (err: Error) => err.message);
    expect(outcomeOneSlot).toBe('ok');
    expect(hub.env.infrastructure?.operatorStatus).toBeUndefined();
    const afterOne = state(hub);
    expect(afterOne.paybook.entries.size).toBe(1);
    expect(afterOne.accounts.get(receiver.personal)!.mempool.filter(tx => tx.type === 'htlc_lock')).toHaveLength(1);
    expect(afterOne.accounts.get(sender.personal)!.mempool.filter(tx => tx.type === 'htlc_resolve')).toHaveLength(1);

    // 3. Free remaining mempool slots in A (real pendingFrame stays waiting for ACK so both resolves remain visible).
    const cand2 = new EntityAccountCandidateMap(state(hub).accounts);
    const liveInbound2 = getEntityAccountForWrite(cand2, sender.personal)!;
    liveInbound2.mempool = liveInbound2.mempool.filter(tx => tx.type === 'htlc_resolve');
    state(hub).accounts = cand2.sealCandidate();
    reloadWorkerCoordinatorIfEnabled(hub.env);
    xln.enqueueRuntimeInput(hub.env, {
      entityInputs: [{
        entityId: hub.personal,
        signerId: hub.signer,
        entityTxs: [{ type: 'chat', data: { from: hub.signer, message: 'hub-wake-rest' } }],
      }],
    });
    const outcomeRest = await xln.processRuntime(hub.env, []).then(() => 'ok', (err: Error) => err.message);
    expect(outcomeRest).toBe('ok');
    expect(hub.env.infrastructure?.operatorStatus).toBeUndefined();
    const afterRest = state(hub);
    expect(afterRest.paybook.entries.size).toBe(0);
    expect(afterRest.accounts.get(receiver.personal)!.mempool.filter(tx => tx.type === 'htlc_lock')).toHaveLength(0);
    expect(afterRest.accounts.get(sender.personal)!.mempool.filter(tx => tx.type === 'htlc_resolve')).toHaveLength(2);

    // 4. Verify another Account (Hub -> receiver) still serves payments cleanly afterwards.
    await pay(hub, receiver, 5n);
    await settle([hub, receiver]);
    expect(hub.env.infrastructure?.operatorStatus).toBeUndefined();
    expect(state(hub).accounts.get(receiver.personal)!.currentHeight).toBeGreaterThanOrEqual(3);
  }, 60_000);
}
