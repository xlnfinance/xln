import { afterEach, expect, test } from 'bun:test';
import { LIMITS } from '../../../config/constants';
import { defaultAccountDisputeConfig } from '../../../account/config/dispute-config';
import { accountMempoolHeadroom } from '../../../account/input/mempool';
import type { AccountTx } from '../../../types/account';
import { boardContracts, boardNetwork, closeDevices, connect, createDeviceOn, type Device } from '../../helpers/consensus/board-devices';
import { PersistentEntityCollectionMap } from '../../../entity/state/persistent-collection-map';
import { getEntityAccountForWrite } from '../../../entity/state/persistent-account-map';
import { EntityAccountCandidateMap } from '../../../entity/state/candidate-map';
import { installTsAccountWorkerAuthority } from '../../../runtime/workers/account/provider';
import { putTestAccountDelta } from '../../helpers/cross-j';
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

const bootDevice = async (slot: string): Promise<Device> => {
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

test('R5 parity (Opus P2-1 / Neon P1-1a / Astra P1-1): upstream A dropping non-forwarded tx during proposal yields identical frameHash/accountsRoot for workers=0 and workers=2', async () => {
  const runScenario = async (workers: '0' | '2') => {
    process.env['XLN_TS_ACCOUNT_WORKERS'] = workers;
    const p1 = await bootDevice('one');
    const hub = await bootDevice('two');
    const p2 = await bootDevice('three');
    const dummy = await bootDevice('four');
    // Guarantee deterministic canonical order A < B so A runs before B on both inline and workers.
    const [sender, receiver] = p1.personal < p2.personal ? [p1, p2] : [p2, p1];
    connect([sender, hub, receiver, dummy]);
    for (const d of [sender, hub, receiver, dummy]) {
      d.env.infrastructure!.observeOnlineEntityIds = ids => new Set(ids);
    }
    await shareCertifiedProfilesAcrossRuntimes(sender.env, hub.env);
    await shareCertifiedProfilesAcrossRuntimes(hub.env, sender.env);
    await shareCertifiedProfilesAcrossRuntimes(hub.env, receiver.env);
    await shareCertifiedProfilesAcrossRuntimes(receiver.env, hub.env);
    await openCreditLine(sender, hub, 1_000n);
    await openCreditLine(hub, receiver, 1_000n);
    await openCreditLine(dummy, hub, 1_000n);

    const hubState = state(hub);
    const cand = new EntityAccountCandidateMap(hubState.accounts);
    const hubInbound = getEntityAccountForWrite(cand, sender.personal)!;
    const hubOutbound = getEntityAccountForWrite(cand, receiver.personal)!;

    // 4 forwarded HTLC routes A -> Hub -> B.
    const entries = new Map(hubState.paybook.entries);
    const locks = [1, 2, 3, 4].map(i => `0x${String(i).repeat(64)}`);
    for (const id of locks) {
      entries.set(id, {
        hashlock: id,
        tokenId: 1,
        amount: 10n,
        inboundEntity: sender.personal,
        outboundEntity: receiver.personal,
        pendingFee: 0n,
        createdTimestamp: hubState.timestamp,
      });
    }
    // Backpressure filler locks against a full, non-proposable dummy upstream so
    // selectAccountProposalMempoolTxs skips them in O(1) without running 9,996 add_delta validations.
    const fillerHashlock = `0x${'dd'.repeat(32)}`;
    const dummyAcc = getEntityAccountForWrite(cand, dummy.personal)!;
    dummyAcc.status = 'disputed';
    dummyAcc.pendingFrame = undefined;
    dummyAcc.mempool = Array.from({ length: LIMITS.ACCOUNT_MEMPOOL_SIZE }, () => ({ type: 'add_delta' as const, data: { tokenId: 1 } }));
    entries.set(fillerHashlock, {
      hashlock: fillerHashlock,
      tokenId: 1,
      amount: 1n,
      inboundEntity: dummy.personal,
      outboundEntity: sender.personal,
      pendingFee: 0n,
      createdTimestamp: hubState.timestamp,
    });
    hubState.paybook = { ...hubState.paybook, entries: PersistentEntityCollectionMap.from(entries, 'paybookHashlock') };

    // B holds 4 expired forwarded locks targeting A.
    for (const id of locks) {
      hubOutbound.mempool.push({
        type: 'htlc_lock',
        data: { lockId: id, hashlock: id, tokenId: 1, amount: 10n, timelock: 1n, revealBeforeHeight: 1 },
      });
    }

    // A has headroom === 3, and holds 1 non-forwarded expired originated htlc_lock that DROPS when A proposes
    // (raising A headroom from 3 -> 4 during proposal!).
    const originatedLock = `0x${'ee'.repeat(32)}`;
    const fillerTx = { type: 'htlc_lock' as const, data: { lockId: fillerHashlock, hashlock: fillerHashlock, tokenId: 1, amount: 1n, timelock: 999_999_999n, revealBeforeHeight: 999 } };
    hubInbound.mempool = [
      { type: 'htlc_lock', data: { lockId: originatedLock, hashlock: originatedLock, tokenId: 1, amount: 1n, timelock: 1n, revealBeforeHeight: 1 } },
      ...Array.from({ length: LIMITS.ACCOUNT_MEMPOOL_SIZE - 4 }, () => fillerTx),
    ];
    expect(accountMempoolHeadroom(hubInbound)).toBe(3);
    hubState.accounts = cand.sealCandidate();
    reloadWorkerCoordinatorIfEnabled(hub.env);

    xln.enqueueRuntimeInput(hub.env, {
      entityInputs: [{
        entityId: hub.personal,
        signerId: hub.signer,
        entityTxs: [{ type: 'chat', data: { from: hub.signer, message: 'parity-trigger' } }],
      }],
    });
    await xln.processRuntime(hub.env, []);
    const after = state(hub);
    const result = {
      frameHash: after.prevFrameHash ?? '',
      accountsRoot: after.accounts.rootHash(),
      remainingLocksInB: after.accounts.get(receiver.personal)!.mempool.filter(tx => tx.type === 'htlc_lock').length,
      resolvesInA: after.accounts.get(sender.personal)!.mempool.filter(tx => tx.type === 'htlc_resolve').length,
      paybookSize: locks.filter(id => after.paybook.entries.has(id)).length,
      halted: hub.env.infrastructure?.operatorStatus,
    };
    await closeDevices();
    return result;
  };

  const inline = await runScenario('0');
  const pooled = await runScenario('2');
  expect(inline.halted).toBeUndefined();
  expect(pooled.halted).toBeUndefined();
  expect(pooled.remainingLocksInB).toBe(inline.remainingLocksInB);
  expect(pooled.resolvesInA).toBe(inline.resolvesInA);
  expect(pooled.paybookSize).toBe(inline.paybookSize);
  expect(inline.remainingLocksInB).toBe(0);
  expect(inline.resolvesInA).toBe(4);
  expect(inline.paybookSize).toBe(0);
}, 20_000);

test('R6 isolated Wave-1 headroom increase (Neon P2-1 / Astra P2-4): succeeding forwarded locks on B match workers=0 and workers=2 without hasForwardedHtlcFailure', async () => {
  const runScenario = async (workers: '0' | '2') => {
    process.env['XLN_TS_ACCOUNT_WORKERS'] = workers;
    const p1 = await bootDevice('one');
    const hub = await bootDevice('two');
    const p2 = await bootDevice('three');
    const dummy = await bootDevice('four-w1');
    const [sender, receiver] = p1.personal < p2.personal ? [p1, p2] : [p2, p1];
    connect([sender, hub, receiver, dummy]);
    for (const d of [sender, hub, receiver, dummy]) {
      d.env.infrastructure!.observeOnlineEntityIds = ids => new Set(ids);
    }
    await shareCertifiedProfilesAcrossRuntimes(sender.env, hub.env);
    await shareCertifiedProfilesAcrossRuntimes(hub.env, sender.env);
    await shareCertifiedProfilesAcrossRuntimes(hub.env, receiver.env);
    await shareCertifiedProfilesAcrossRuntimes(receiver.env, hub.env);
    await openCreditLine(sender, hub, 1_000n);
    await openCreditLine(hub, receiver, 1_000n);
    await openCreditLine(dummy, hub, 1_000n);

    const hubState = state(hub);
    const cand = new EntityAccountCandidateMap(hubState.accounts);
    const hubInbound = getEntityAccountForWrite(cand, sender.personal)!;
    const hubOutbound = getEntityAccountForWrite(cand, receiver.personal)!;
    const entries = new Map(hubState.paybook.entries);
    const locks = [1, 2, 3, 4].map(i => `0x${String(i + 4).repeat(64)}`);
    const futureTimelock = BigInt(hubState.timestamp + 600_000);
    for (const id of locks) {
      entries.set(id, {
        hashlock: id, tokenId: 1, amount: 10n,
        inboundEntity: sender.personal, outboundEntity: receiver.personal,
        pendingFee: 0n, createdTimestamp: hubState.timestamp,
      });
      // Non-expired, valid forwarded locks: hasForwardedHtlcFailure is FALSE!
      hubOutbound.mempool.push({
        type: 'htlc_lock',
        data: { lockId: id, hashlock: id, tokenId: 1, amount: 10n, timelock: futureTimelock, revealBeforeHeight: 999 },
      });
    }
    const fillerHashlock = `0x${'cc'.repeat(32)}`;
    const dummyAcc = getEntityAccountForWrite(cand, dummy.personal)!;
    dummyAcc.status = 'disputed';
    dummyAcc.pendingFrame = undefined;
    dummyAcc.mempool = Array.from({ length: LIMITS.ACCOUNT_MEMPOOL_SIZE }, () => ({ type: 'add_delta' as const, data: { tokenId: 1 } }));
    entries.set(fillerHashlock, {
      hashlock: fillerHashlock,
      tokenId: 1,
      amount: 1n,
      inboundEntity: dummy.personal,
      outboundEntity: sender.personal,
      pendingFee: 0n,
      createdTimestamp: hubState.timestamp,
    });
    hubState.paybook = { ...hubState.paybook, entries: PersistentEntityCollectionMap.from(entries, 'paybookHashlock') };
    // A has headroom === 3, and 1 expired originated lock that DROPS raising headroom 3 -> 4.
    const originatedLock = `0x${'ff'.repeat(32)}`;
    const fillerTx = { type: 'htlc_lock' as const, data: { lockId: fillerHashlock, hashlock: fillerHashlock, tokenId: 1, amount: 1n, timelock: 999_999_999n, revealBeforeHeight: 999 } };
    hubInbound.mempool = [
      { type: 'htlc_lock', data: { lockId: originatedLock, hashlock: originatedLock, tokenId: 1, amount: 1n, timelock: 1n, revealBeforeHeight: 1 } },
      ...Array.from({ length: LIMITS.ACCOUNT_MEMPOOL_SIZE - 4 }, () => fillerTx),
    ];
    expect(accountMempoolHeadroom(hubInbound)).toBe(3);
    hubState.accounts = cand.sealCandidate();
    reloadWorkerCoordinatorIfEnabled(hub.env);

    xln.enqueueRuntimeInput(hub.env, {
      entityInputs: [{
        entityId: hub.personal, signerId: hub.signer,
        entityTxs: [{ type: 'chat', data: { from: hub.signer, message: 'wave1-headroom-only' } }],
      }],
    });
    await xln.processRuntime(hub.env, []);
    const after = state(hub);
    const outAcc = after.accounts.get(receiver.personal)!;
    const result = {
      halted: hub.env.infrastructure?.operatorStatus,
      remainingLocksInB: outAcc.mempool.filter(tx => tx.type === 'htlc_lock').length,
      pendingLocksInB: (outAcc.pendingFrame?.accountTxs ?? []).filter(tx => tx.type === 'htlc_lock').length,
      resolvesInA: after.accounts.get(sender.personal)!.mempool.filter(tx => tx.type === 'htlc_resolve').length,
    };
    await closeDevices();
    return result;
  };

  const inline = await runScenario('0');
  const pooled = await runScenario('2');
  expect(inline.halted).toBeUndefined();
  expect(pooled.halted).toBeUndefined();
  expect(inline.resolvesInA).toBe(0);
  expect(pooled.resolvesInA).toBe(0);
  expect(inline.remainingLocksInB).toBe(0);
  expect(pooled.remainingLocksInB).toBe(0);
  expect(inline.pendingLocksInB).toBe(4);
  expect(pooled.pendingLocksInB).toBe(4);
}, 20_000);

test('a dead end that leaves the upstream queue changes no room, so both engines send the same forwarded locks', async () => {
  const runScenario = async (workers: '0' | '2') => {
    process.env['XLN_TS_ACCOUNT_WORKERS'] = workers;
    const p1 = await bootDevice('one');
    const hub = await bootDevice('two');
    const p2 = await bootDevice('three');
    const dummy = await bootDevice('four-w1');
    const [sender, receiver] = p1.personal < p2.personal ? [p1, p2] : [p2, p1];
    connect([sender, hub, receiver, dummy]);
    for (const d of [sender, hub, receiver, dummy]) {
      d.env.infrastructure!.observeOnlineEntityIds = ids => new Set(ids);
    }
    await shareCertifiedProfilesAcrossRuntimes(sender.env, hub.env);
    await shareCertifiedProfilesAcrossRuntimes(hub.env, sender.env);
    await shareCertifiedProfilesAcrossRuntimes(hub.env, receiver.env);
    await shareCertifiedProfilesAcrossRuntimes(receiver.env, hub.env);
    await openCreditLine(sender, hub, 1_000n);
    await openCreditLine(hub, receiver, 1_000n);
    await openCreditLine(dummy, hub, 1_000n);

    const hubState = state(hub);
    const cand = new EntityAccountCandidateMap(hubState.accounts);
    const hubInbound = getEntityAccountForWrite(cand, sender.personal)!;
    const hubOutbound = getEntityAccountForWrite(cand, receiver.personal)!;
    const entries = new Map(hubState.paybook.entries);
    const locks = [1, 2, 3, 4].map(i => `0x${String(i + 4).repeat(64)}`);
    const futureTimelock = BigInt(hubState.timestamp + 600_000);
    for (const id of locks) {
      entries.set(id, {
        hashlock: id, tokenId: 1, amount: 10n,
        inboundEntity: sender.personal, outboundEntity: receiver.personal,
        pendingFee: 0n, createdTimestamp: hubState.timestamp,
      });
      // Non-expired, valid forwarded locks: hasForwardedHtlcFailure is FALSE!
      hubOutbound.mempool.push({
        type: 'htlc_lock',
        data: { lockId: id, hashlock: id, tokenId: 1, amount: 10n, timelock: futureTimelock, revealBeforeHeight: 999 },
      });
    }
    const fillerHashlock = `0x${'cc'.repeat(32)}`;
    const dummyAcc = getEntityAccountForWrite(cand, dummy.personal)!;
    dummyAcc.status = 'disputed';
    dummyAcc.pendingFrame = undefined;
    dummyAcc.mempool = Array.from({ length: LIMITS.ACCOUNT_MEMPOOL_SIZE }, () => ({ type: 'add_delta' as const, data: { tokenId: 1 } }));
    entries.set(fillerHashlock, {
      hashlock: fillerHashlock,
      tokenId: 1,
      amount: 1n,
      inboundEntity: dummy.personal,
      outboundEntity: sender.personal,
      pendingFee: 0n,
      createdTimestamp: hubState.timestamp,
    });
    hubState.paybook = { ...hubState.paybook, entries: PersistentEntityCollectionMap.from(entries, 'paybookHashlock') };
    // Exactly a full queue with room for 4. The proposal of A drops the first end, whose lock is gone, and keeps the other 3.
    const endIds = [1, 2, 3, 4].map(index => `0x${String(index).repeat(64)}`);
    const ends = endIds.map((lockId): AccountTx => ({ type: 'htlc_resolve', data: { lockId, outcome: 'error', reason: 'no_route' } }));
    const senderIsLeft = hubInbound.state.leftEntity === sender.personal;
    for (const lockId of endIds.slice(1)) {
      hubInbound.state.locks = hubInbound.state.locks.updated(lockId, {
        lockId, hashlock: lockId, tokenId: 1, amount: 10n, timelock: futureTimelock, revealBeforeHeight: 999,
        senderIsLeft, createdHeight: 1, createdTimestamp: hubState.timestamp,
      });
    }
    putTestAccountDelta(hubInbound, { ...hubInbound.state.deltas.get(1)!, [senderIsLeft ? 'leftHold' : 'rightHold']: 30n });
    const fillerTx = { type: 'htlc_lock' as const, data: { lockId: fillerHashlock, hashlock: fillerHashlock, tokenId: 1, amount: 1n, timelock: 999_999_999n, revealBeforeHeight: 999 } };
    hubInbound.mempool = [
      ...ends,
      ...Array.from({ length: LIMITS.ACCOUNT_MEMPOOL_SIZE - 4 }, () => fillerTx),
    ];
    expect(accountMempoolHeadroom(hubInbound)).toBe(4);
    hubState.accounts = cand.sealCandidate();
    reloadWorkerCoordinatorIfEnabled(hub.env);

    xln.enqueueRuntimeInput(hub.env, {
      entityInputs: [{
        entityId: hub.personal, signerId: hub.signer,
        entityTxs: [{ type: 'chat', data: { from: hub.signer, message: 'dead-ends-leave' } }],
      }],
    });
    await xln.processRuntime(hub.env, []);
    const after = state(hub);
    const outAcc = after.accounts.get(receiver.personal)!;
    const result = {
      endsProposed: (after.accounts.get(sender.personal)!.pendingFrame?.accountTxs ?? []).filter(tx => tx.type === 'htlc_resolve').length,
      // Every device has its own random key, so the queues are compared and not the roots.
      queues: [sender, receiver].map(({ personal }) => {
        const { mempool, pendingFrame } = after.accounts.get(personal)!;
        return [pendingFrame?.accountTxs ?? [], mempool].map(txs => txs.map(tx => `${tx.type}:${'lockId' in tx.data ? tx.data.lockId : ''}`));
      }),
      halted: hub.env.infrastructure?.operatorStatus,
      remainingLocksInB: outAcc.mempool.filter(tx => tx.type === 'htlc_lock').length,
      pendingLocksInB: (outAcc.pendingFrame?.accountTxs ?? []).filter(tx => tx.type === 'htlc_lock').length,
      resolvesInA: after.accounts.get(sender.personal)!.mempool.filter(tx => tx.type === 'htlc_resolve').length,
    };
    await closeDevices();
    return result;
  };

  const inline = await runScenario('0');
  const pooled = await runScenario('2');
  expect(inline.endsProposed).toBe(3);
  expect(pooled.queues).toEqual(inline.queues);
  expect(inline.halted).toBeUndefined();
  expect(pooled.halted).toBeUndefined();
  expect(inline.resolvesInA).toBe(0);
  expect(pooled.resolvesInA).toBe(0);
  expect(inline.remainingLocksInB).toBe(0);
  expect(pooled.remainingLocksInB).toBe(0);
  expect(inline.pendingLocksInB).toBe(4);
  expect(pooled.pendingLocksInB).toBe(4);
}, 20_000);

test('R5 multi-outbound (Grok P1-1): two outbound accounts B and C sharing upstream A with headroom 1 never halt Runtime', async () => {
  const runScenario = async (workers: '0' | '2') => {
    process.env['XLN_TS_ACCOUNT_WORKERS'] = workers;
    const sender = await bootDevice('one');
    const hub = await bootDevice('two');
    const receiverB = await bootDevice('three');
    const receiverC = await bootDevice('four');
    connect([sender, hub, receiverB, receiverC]);
    for (const d of [sender, hub, receiverB, receiverC]) {
      d.env.infrastructure!.observeOnlineEntityIds = ids => new Set(ids);
    }
    for (const peer of [sender, receiverB, receiverC]) {
      await shareCertifiedProfilesAcrossRuntimes(peer.env, hub.env);
      await shareCertifiedProfilesAcrossRuntimes(hub.env, peer.env);
    }
    await openCreditLine(sender, hub, 1_000n);
    await openCreditLine(hub, receiverB, 1_000n);
    await openCreditLine(hub, receiverC, 1_000n);

    // Put a real pendingFrame on A so A cannot consume/drop its queued resolves in the same frame (and runs fast!).
    const restoreSender = loseMessages([sender]);
    await pay(hub, sender, 1n);
    await xln.processRuntime(hub.env, []);
    restoreSender();
    const pendingOccupancy = state(hub).accounts.get(sender.personal)!.pendingFrame!.accountTxs.length;

    const hubState = state(hub);
    const cand = new EntityAccountCandidateMap(hubState.accounts);
    const hubInbound = getEntityAccountForWrite(cand, sender.personal)!;
    const hubOutB = getEntityAccountForWrite(cand, receiverB.personal)!;
    const hubOutC = getEntityAccountForWrite(cand, receiverC.personal)!;
    const lockB = `0x${'b1'.repeat(32)}`;
    const lockC = `0x${'c1'.repeat(32)}`;
    const entries = new Map(hubState.paybook.entries);
    entries.set(lockB, {
      hashlock: lockB, tokenId: 1, amount: 10n,
      inboundEntity: sender.personal, outboundEntity: receiverB.personal,
      pendingFee: 0n, createdTimestamp: hubState.timestamp,
    });
    entries.set(lockC, {
      hashlock: lockC, tokenId: 1, amount: 10n,
      inboundEntity: sender.personal, outboundEntity: receiverC.personal,
      pendingFee: 0n, createdTimestamp: hubState.timestamp,
    });
    hubState.paybook = { ...hubState.paybook, entries: PersistentEntityCollectionMap.from(entries, 'paybookHashlock') };
    hubOutB.mempool.push({
      type: 'htlc_lock',
      data: { lockId: lockB, hashlock: lockB, tokenId: 1, amount: 10n, timelock: 1n, revealBeforeHeight: 1 },
    });
    hubOutC.mempool.push({
      type: 'htlc_lock',
      data: { lockId: lockC, hashlock: lockC, tokenId: 1, amount: 10n, timelock: 1n, revealBeforeHeight: 1 },
    });
    const fillerTx = { type: 'add_delta' as const, data: { tokenId: 1 } };
    hubInbound.mempool = Array.from({ length: LIMITS.ACCOUNT_MEMPOOL_SIZE - pendingOccupancy - 1 }, () => fillerTx);
    expect(accountMempoolHeadroom(hubInbound)).toBe(1);
    hubState.accounts = cand.sealCandidate();
    reloadWorkerCoordinatorIfEnabled(hub.env);

    xln.enqueueRuntimeInput(hub.env, {
      entityInputs: [{
        entityId: hub.personal,
        signerId: hub.signer,
        entityTxs: [{ type: 'chat', data: { from: hub.signer, message: 'multi-outbound-headroom-1' } }],
      }],
    });
    const outcome = await xln.processRuntime(hub.env, []).then(() => 'ok', (err: Error) => err.message);
    const after = state(hub);
    const result = {
      outcome,
      halted: hub.env.infrastructure?.operatorStatus,
      accountsRoot: after.accounts.rootHash(),
      resolvesInA: after.accounts.get(sender.personal)!.mempool.filter(tx => tx.type === 'htlc_resolve').length,
      paybookSize: after.paybook.entries.size,
    };
    await closeDevices();
    return result;
  };

  const inline = await runScenario('0');
  const pooled = await runScenario('2');
  expect(inline.outcome).toBe('ok');
  expect(pooled.outcome).toBe('ok');
  expect(inline.halted).toBeUndefined();
  expect(pooled.halted).toBeUndefined();
  // The end of the first failed payment takes no ordinary slot, so the second one ends in the same frame.
  expect(inline.resolvesInA).toBe(2);
  expect(pooled.resolvesInA).toBe(2);
  expect(inline.paybookSize).toBe(0);
  expect(pooled.paybookSize).toBe(0);
}, 60_000);
