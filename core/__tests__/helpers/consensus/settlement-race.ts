import { expect } from 'bun:test';
import * as xln from '../../../runtime';
import { createTestEntityImportRuntimeTx } from '../../../qa/entity-creation-fixture';
import { defaultAccountDisputeConfig } from '../../../account/config/dispute-config';
import { enqueuePeerReadyProposeAccountsNow } from '../../../runtime/mempool/propose-accounts-now';
import type { EntityTx } from '../../../types/entity-tx';
import { shareCertifiedProfilesAcrossRuntimes } from '../../finance/simulation/economy-harness';
import { boardContracts, boardNetwork, connect, createDeviceOn, type Device } from './board-devices';

export const state = (device: Device) => device.env.state.eReplicas.get(`${device.personal}:${device.signer}`)!.state;
export const submit = (device: Device, tx: EntityTx) =>
  xln.processRuntime(device.env, [{ entityId: device.personal, signerId: device.signer, entityTxs: [tx] }]);

/** Runs both devices until nothing new is on the way. */
export const settle = async (devices: readonly Device[]): Promise<void> => {
  for (let quiet = 0, round = 0; quiet < 3; round++) {
    if (round === 200) throw new Error('ACCOUNT_NEVER_SETTLES');
    for (const { env } of devices) await xln.processRuntime(env, []);
    quiet = devices.some(({ env }) => env.runtimeMempool!.entityInputs.length > 0) ? 0 : quiet + 1;
    await new Promise(resolve => setTimeout(resolve, 1));
  }
};

/** Holds every message between the devices until the returned call. */
export const holdMessages = (devices: readonly Device[]): (() => void) => {
  const held: (() => void)[] = [];
  const originals = devices.map(({ env }) => env.infrastructure!.directEntityInputsDispatch!);
  devices.forEach(({ env }, index) => {
    env.infrastructure!.directEntityInputsDispatch = (...args) => {
      const copy = structuredClone(args);
      held.push(() => { originals[index]!(...copy); });
      return { ...originals[index]!(args[0], { ...args[1], entityInputs: [] }, args[2]) };
    };
  });
  return () => {
    devices.forEach(({ env }, index) => { env.infrastructure!.directEntityInputsDispatch = originals[index]!; });
    for (const deliver of held) deliver();
  };
};

/** Everything that these devices send is lost until the returned call. */
export const loseMessages = (devices: readonly Device[]): (() => void) => {
  const originals = devices.map(({ env }) => env.infrastructure!.directEntityInputsDispatch!);
  devices.forEach(({ env }, index) => {
    env.infrastructure!.directEntityInputsDispatch = (target, envelope, context) =>
      originals[index]!(target, { ...envelope, entityInputs: [] }, context);
  });
  return () => devices.forEach(({ env }, index) => { env.infrastructure!.directEntityInputsDispatch = originals[index]!; });
};

export const link = async (devices: readonly Device[]): Promise<void> => {
  connect(devices);
  for (const { env } of devices) env.infrastructure!.observeOnlineEntityIds = ids => new Set(ids);
  const [a, b] = devices as [Device, Device];
  await shareCertifiedProfilesAcrossRuntimes(a.env, b.env);
  await shareCertifiedProfilesAcrossRuntimes(b.env, a.env);
};
/** Each side sends again what waits for an answer, one after the other. */
export const reconnect = async (devices: readonly [Device, Device]): Promise<void> => {
  const [a, b] = devices;
  enqueuePeerReadyProposeAccountsNow(a.env, b.env.runtimeId!, true);
  await settle(devices);
  enqueuePeerReadyProposeAccountsNow(b.env, a.env.runtimeId!, true);
  await settle(devices);
};
export const restart = async (device: Device): Promise<void> => {
  await xln.closeRuntimeDb(device.env);
  await xln.closeInfraDb(device.env);
  const restored = await xln.loadEnvFromDB(device.signer, device.seed);
  if (!restored) throw new Error('RESTORED_WALLET_MISSING');
  device.env = restored;
};

export const openPair = async (network = boardNetwork, contracts = boardContracts) => {
  const pair = [createDeviceOn('one', network, contracts), createDeviceOn('two', network, contracts)] as const;
  const [left, right] = pair[0].personal < pair[1].personal ? pair : [pair[1], pair[0]] as const;
  const devices = [left, right] as const;
  connect(devices);
  for (const device of devices) {
    xln.enqueueRuntimeInput(device.env, { runtimeTxs: [createTestEntityImportRuntimeTx(device.env, {
      entityId: device.personal, signerId: device.signer,
      data: { isProposer: true, config: {
        mode: 'proposer-based', threshold: 1n, validators: [device.signer], shares: { [device.signer]: 1n },
        jurisdiction: { ...network, blockTimeMs: 1_000 },
      } },
    })], entityInputs: [] });
    await xln.processRuntime(device.env, []);
    await submit(device, { type: 'propose', data: { proposer: device.signer, action: { type: 'collective_message', data: { message: 'Open' } } } });
  }
  await settle(devices);
  await link(devices);
  await submit(left, { type: 'openAccount', data: {
    targetEntityId: right.personal, disputeConfig: defaultAccountDisputeConfig(), tokenId: 1, creditAmount: 1_000n,
  } });
  await settle(devices);
  await submit(right, { type: 'extendCredit', data: { counterpartyEntityId: left.personal, tokenId: 1, amount: 1_000n } });
  await settle(devices);
  const accounts = () => [state(left).accounts.get(right.personal)!, state(right).accounts.get(left.personal)!] as const;
  return { left, right, devices, accounts };
};

export type Pair = Awaited<ReturnType<typeof openPair>>;

export const approve = (device: Device, peer: Device) => submit(device, { type: 'settle_approve', data: {
  counterpartyEntityId: peer.personal, workspaceHash: state(device).accounts.get(peer.personal)!.state.settlementWorkspace!.workspaceHash,
} });
export const credit = (device: Device, peer: Device, amount: bigint) =>
  submit(device, { type: 'extendCredit', data: { counterpartyEntityId: peer.personal, tokenId: 1, amount } });
export const pay = (device: Device, peer: Device, amount: bigint) => submit(device, { type: 'directPayment', data: {
  targetEntityId: peer.personal, tokenId: 1, amount, route: [device.personal, peer.personal], deliveryMode: 'direct',
} });
/** RIGHT proposes a settlement and carries it out, or LEFT does both. */
export const propose = async ({ left, right, devices }: Pair, amount = 4n, byLeft = false): Promise<void> => {
  const [proposer, signer] = byLeft ? [left, right] : [right, left];
  await submit(proposer, { type: 'settle_propose', data: {
    counterpartyEntityId: signer.personal, executorIsLeft: byLeft,
    ops: [{ type: 'rawDiff', tokenId: 1, leftDiff: amount, rightDiff: -amount, collateralDiff: 0n, ondeltaDiff: 0n }],
  } });
  await settle(devices);
};
export const pendingKinds = (pair: Pair): unknown[] => pair.accounts().map(account => account.pendingFrame?.accountTxs.map(tx =>
  tx.type === 'settle_transition' ? tx.data.kind : tx.type));

/** LEFT signs the settlement that RIGHT proposed, while RIGHT signs another frame of the same height. */
export const race = async (ownFrame: 'credit' | 'approval' | 'payment', pair: Pair) => {
  await propose(pair);
  const release = holdMessages(pair.devices);
  if (ownFrame === 'credit') await credit(pair.right, pair.left, 900n);
  if (ownFrame === 'payment') await pay(pair.right, pair.left, 5n);
  if (ownFrame === 'approval') await approve(pair.right, pair.left);
  await approve(pair.left, pair.right);
  expect(pendingKinds(pair)).toEqual([['hanko'], [{ credit: 'set_credit_limit', payment: 'direct_payment', approval: 'hanko' }[ownFrame]]]);
  const [left, right] = pair.accounts();
  expect(left.pendingFrame!.height).toBe(right.pendingFrame!.height);
  // LEFT acknowledged the proposal before: its frame carries that ACK again.
  expect(left.pendingAccountInput!.ack?.height).toBe(left.currentHeight);
  return { ...pair, release };
};
