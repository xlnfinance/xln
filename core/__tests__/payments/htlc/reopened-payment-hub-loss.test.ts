import { afterEach, expect, test } from 'bun:test';
import { boardContracts, boardNetwork, closeDevices, connect, createDeviceOn, type Device } from '../../helpers/consensus/board-devices';
import { loseMessages, settle, state, submit } from '../../helpers/consensus/settlement-race';
import { shareCertifiedProfilesAcrossRuntimes } from '../../finance/simulation/economy-harness';
import { createTestEntityImportRuntimeTx } from '../../../qa/entity-creation-fixture';
import { defaultAccountDisputeConfig } from '../../../account/config/dispute-config';
import { getEntityAccountForWrite } from '../../../entity/state/persistent-account-map';
import { EntityAccountCandidateMap } from '../../../entity/state/candidate-map';
import { installTsAccountWorkerAuthority } from '../../../runtime/workers/account/provider';
import { withDeterministicHtlcTestSecret } from '../../../protocol/htlc/test-secret-capability';
import { hashHtlcSecret } from '../../../protocol/htlc/utils';
import type { AccountTx } from '../../../types/account';
import * as xln from '../../../runtime';

const workersBefore = process.env['XLN_TS_ACCOUNT_WORKERS'];
afterEach(async () => {
  if (workersBefore === undefined) delete process.env['XLN_TS_ACCOUNT_WORKERS'];
  else process.env['XLN_TS_ACCOUNT_WORKERS'] = workersBefore;
  await closeDevices();
});

const secret = `0x${'5e'.repeat(32)}`;
const hashlock = hashHtlcSecret(secret).toLowerCase();

const openNetwork = async () => {
  const [payer, hub, first, second] = ['one', 'two', 'three', 'four-w1'].map(slot =>
    createDeviceOn(slot, boardNetwork, boardContracts)) as [Device, Device, Device, Device];
  const devices = [payer, hub, first, second];
  connect(devices);
  for (const device of devices) {
    device.env.infrastructure!.observeOnlineEntityIds = ids => new Set(ids);
    xln.enqueueRuntimeInput(device.env, { runtimeTxs: [createTestEntityImportRuntimeTx(device.env, {
      entityId: device.personal, signerId: device.signer,
      data: { isProposer: true, config: {
        mode: 'proposer-based', threshold: 1n, validators: [device.signer], shares: { [device.signer]: 1n },
        jurisdiction: { ...boardNetwork, blockTimeMs: 1_000 },
      } },
    })], entityInputs: [] });
    await xln.processRuntime(device.env, []);
    await submit(device, { type: 'propose', data: {
      proposer: device.signer, action: { type: 'collective_message', data: { message: 'Open' } },
    } });
  }
  await settle(devices);
  await submit(hub, { type: 'setHubConfig', data: { routingFeePPM: 0, baseFee: 0n } });
  for (const peer of [payer, first, second]) {
    await submit(peer, { type: 'openAccount', data: {
      targetEntityId: hub.personal, disputeConfig: defaultAccountDisputeConfig(), tokenId: 1, creditAmount: 1_000n,
    } });
    await settle([peer, hub]);
    await submit(hub, { type: 'extendCredit', data: { counterpartyEntityId: peer.personal, tokenId: 1, amount: 1_000n } });
    await settle([peer, hub]);
  }
  for (const from of devices) for (const to of devices) {
    if (from !== to) await shareCertifiedProfilesAcrossRuntimes(from.env, to.env);
  }
  const payOver = (payee: Device, amount: bigint, from = payer) => submit(from, withDeterministicHtlcTestSecret({ type: 'htlcPayment', data: {
    targetEntityId: payee.personal, tokenId: 1, amount, maxSenderDebit: amount * 2n,
    route: [from.personal, hub.personal, payee.personal], deliveryMode: 'instant',
  } }, secret));
  return { payer, hub, first, second, devices, payOver };
};

/** What the hub is owed over all its Accounts. No payment that others make may lower it. */
const hubTotal = (hub: Device): bigint => [...state(hub).accounts.values()].reduce((sum, account) => {
  const offdelta = account.state.deltas.get(1)?.offdelta ?? 0n;
  return sum + (account.state.leftEntity === hub.personal ? offdelta : -offdelta);
}, 0n);

/** What a changed client could queue for its peer. */
const queueFor = (device: Device, peer: Device, tx: AccountTx): void => {
  const accounts = new EntityAccountCandidateMap(state(device).accounts);
  getEntityAccountForWrite(accounts, peer.personal)!.mempool.push(tx);
  state(device).accounts = accounts.sealCandidate();
  if (device.env.accountAuthorityExecutionMode === undefined) return;
  delete device.env.accountAuthorityExecutionMode;
  delete device.env.accountAuthorityEntityStageProvider;
  installTsAccountWorkerAuthority(device.env);
};

for (const workers of ['0', '2'] as const) {
  test(`a payment reopened over our old unsigned end costs the hub nothing (workers=${workers})`, async () => {
    process.env['XLN_TS_ACCOUNT_WORKERS'] = workers;
    const { payer, hub, first, devices, payOver } = await openNetwork();
    const before = hubTotal(hub);
    // The hub ended an older small payment with this hashlock, and the payer never signed that end.
    const oldEnd: AccountTx = { type: 'htlc_resolve', data: { lockId: hashlock, outcome: 'error', reason: 'no_route' } };
    queueFor(hub, payer, oldEnd);
    await payOver(first, 500n);
    await settle(devices);
    expect(hub.env.infrastructure?.operatorStatus).toBeUndefined();
    expect(hubTotal(hub)).toBeGreaterThanOrEqual(before);
    expect(state(first).accounts.get(hub.personal)!.state.deltas.get(1)!.offdelta).toBe(0n);
    expect(state(hub).paybook.entries.size).toBe(0);
    // The old end is signed now: the same payment goes through.
    expect(state(hub).accounts.get(payer.personal)!.mempool).toEqual([]);
    await payOver(first, 500n);
    await settle(devices);
    expect(state(first).accounts.get(hub.personal)!.state.deltas.get(1)!.offdelta).not.toBe(0n);
    expect(hubTotal(hub)).toBeGreaterThanOrEqual(before);
  }, 60_000);

  test(`a hashlock stays taken while the first forward waits for a silent hop (workers=${workers})`, async () => {
    process.env['XLN_TS_ACCOUNT_WORKERS'] = workers;
    const { payer, hub, first, second, payOver } = await openNetwork();
    const before = hubTotal(hub);
    const present = [payer, hub, second];
    const silent = loseMessages([first]);
    await payOver(first, 10n);
    await settle(present);
    const waiting = state(hub).accounts.get(first.personal)!;
    expect(waiting.state.locks.has(hashlock)).toBe(false);
    expect(waiting.pendingFrame?.accountTxs.map(tx => tx.type)).toEqual(['htlc_lock']);
    await submit(payer, { type: 'resolveHtlcLock', data: { counterpartyEntityId: hub.personal, lockId: hashlock, secret } });
    await settle(present);
    expect(state(payer).accounts.get(hub.personal)!.state.locks.size).toBe(0);
    expect(state(hub).paybook.entries.get(hashlock)).toMatchObject({ inboundSettled: true, outboundEntity: first.personal });
    await payOver(second, 500n);
    await settle(present);
    silent();
    expect(state(second).accounts.get(hub.personal)!.state.deltas.get(1)!.offdelta).toBe(0n);
    expect(state(hub).paybook.entries.get(hashlock)).toMatchObject({ outboundEntity: first.personal });
    expect(hub.env.infrastructure?.operatorStatus).toBeUndefined();
    expect(hubTotal(hub)).toBeGreaterThanOrEqual(before);
  }, 60_000);
}

test('the next hop cannot end our forward with a lock of its own, and both engines agree on it', async () => {
  const attack = async (workers: '0' | '2') => {
    process.env['XLN_TS_ACCOUNT_WORKERS'] = workers;
    const { payer, hub, first, payOver } = await openNetwork();
    const before = hubTotal(hub);
    const offdelta = (device: Device) => state(hub).accounts.get(device.personal)!.state.deltas.get(1)!.offdelta;
    const firstBefore = offdelta(first);
    // The next hop waits for our ACK, so its next frame carries both rows: a lock with the same hashlock and its end.
    await submit(first, { type: 'extendCredit', data: { counterpartyEntityId: hub.personal, tokenId: 1, amount: 1_001n } });
    await payOver(payer, 1n, first);
    expect(state(first).accounts.get(hub.personal)!.mempool.map(tx => tx.type)).toEqual(['htlc_lock']);
    queueFor(first, hub, { type: 'htlc_resolve', data: { lockId: hashlock, outcome: 'secret', secret } });
    await xln.processRuntime(hub.env, []);
    // One Entity frame of the hub: first the payment to forward, then the frame of the next hop.
    await payOver(first, 10n);
    await xln.processRuntime(first.env, []);
    expect(state(first).accounts.get(hub.personal)!.pendingFrame?.accountTxs.map(tx => tx.type)).toEqual(['htlc_lock', 'htlc_resolve']);
    const heightBefore = state(hub).height;
    await xln.processRuntime(hub.env, []);
    expect(state(hub).height).toBe(heightBefore + 1);
    expect(state(hub).paybook.entries.get(hashlock)).toMatchObject({ outboundEntity: first.personal });
    expect(state(hub).paybook.entries.get(hashlock)?.outboundSettled).toBeUndefined();
    const queues = [payer, first].map(({ personal }) => {
      const { mempool, pendingFrame } = state(hub).accounts.get(personal)!;
      return [pendingFrame?.accountTxs ?? [], mempool].map(txs => txs.map(tx =>
        tx.type === 'htlc_lock' ? `lock:${tx.data.amount}` : tx.type === 'htlc_resolve' ? `resolve:${tx.data.outcome}` : tx.type));
    });
    // The next hop stays silent, the payer signs, and then the payer opens a large payment with the same hashlock.
    const silent = loseMessages([first]);
    await settle([payer, hub]);
    expect(state(hub).paybook.entries.get(hashlock)).toMatchObject({ inboundSettled: true, outboundEntity: first.personal });
    await payOver(first, 500n);
    await settle([payer, hub]);
    const waiting = state(hub).accounts.get(first.personal)!;
    const large = [...waiting.mempool, ...waiting.pendingFrame?.accountTxs ?? []]
      .filter(tx => tx.type === 'htlc_lock' && tx.data.amount > 10n);
    expect(large).toEqual([]);
    silent();
    expect(offdelta(first)).not.toBe(firstBefore);
    expect(hub.env.infrastructure?.operatorStatus).toBeUndefined();
    expect(hubTotal(hub)).toBeGreaterThanOrEqual(before);
    await closeDevices();
    return queues;
  };
  expect(await attack('2')).toEqual(await attack('0'));
}, 90_000);
