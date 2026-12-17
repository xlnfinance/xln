import { afterEach, expect, setSystemTime, test } from 'bun:test';
import * as xln from '../../../runtime';
import { generateLazyEntityId } from '../../../entity/factory';
import { createTestEntityImportRuntimeTx } from '../../../qa/entity-creation-fixture';
import { computeCanonicalEntityConsensusStateHash } from '../../../entity/consensus/state-root';
import { boardSyncInput, enqueuePeerReadyBoardSync } from '../../../runtime/delivery/topology/board-sync';
import { getEntityLeaderTimeoutMs } from '../../../entity/consensus/leader';
import { defaultAccountDisputeConfigForParties } from '../../../account/config/dispute-config';
import { boardNetwork, closeDevices, connect, createDevice, type Device } from '../../helpers/consensus/board-devices';
import type { EntityTx } from '../../../types/entity-tx';
import type { RoutedEntityInput } from '../../../runtime/types';

const importBoard = async (device: Device, validators: string[], threshold: bigint): Promise<string> => {
  const entityId = generateLazyEntityId(validators, threshold).toLowerCase();
  xln.enqueueRuntimeInput(device.env, {
    runtimeTxs: [createTestEntityImportRuntimeTx(device.env, {
      entityId,
      signerId: device.signer,
      data: {
        isProposer: validators[0] === device.signer,
        config: {
          mode: 'proposer-based', threshold, validators,
          shares: Object.fromEntries(validators.map(signer => [signer, 1n])), jurisdiction: boardNetwork,
        },
      },
    })],
    entityInputs: validators.filter(seat => seat !== device.signer).map(seat => boardSyncInput(entityId, device.signer, seat)),
  });
  await xln.processRuntime(device.env, []);
  return entityId;
};

/** Run every online device until nothing new is on the way to any of them. */
const settle = async (devices: readonly Device[]): Promise<void> => {
  const live = devices.filter(device => device.online);
  for (let quiet = 0, round = 0; quiet < 3; round++) {
    if (round === 200) throw new Error('BOARD_NEVER_SETTLES');
    for (const device of live) await xln.processRuntime(device.env, []);
    quiet = live.some(device => device.env.runtimeMempool!.entityInputs.length > 0) ? 0 : quiet + 1;
    await new Promise(resolve => setTimeout(resolve, 1));
  }
};
const replica = (device: Device, entityId: string) => device.env.state.eReplicas.get(`${entityId}:${device.signer}`)!;
const submit = (device: Device, entityId: string, tx: EntityTx) =>
  xln.processRuntime(device.env, [{ entityId, signerId: device.signer, entityTxs: [tx] }]);
const propose = (device: Device, entityId: string, message: string) => submit(device, entityId, {
  type: 'propose', data: { proposer: device.signer, action: { type: 'collective_message', data: { message } } },
});
const approve = (device: Device, entityId: string) => submit(device, entityId, {
  type: 'vote',
  data: { proposalId: [...replica(device, entityId).state.proposals.keys()].at(-1)!, voter: device.signer, choice: 'yes' },
});
const expectSame = (devices: readonly Device[], entityId: string, height: number) => {
  const states = devices.map(device => replica(device, entityId).state);
  expect(states.map(state => state.height)).toEqual(devices.map(() => height));
  expect(new Set(states.map(state => state.prevFrameHash)).size).toBe(1);
  expect(new Set(states.map(computeCanonicalEntityConsensusStateHash)).size).toBe(1);
};
const pendingResolutions = (device: Device, entityId: string) => replica(device, entityId).state.proposals.size;
const goOnline = (device: Device, peers: readonly Device[]) => {
  device.online = true;
  for (const peer of peers) {
    enqueuePeerReadyBoardSync(device.env, peer.env.runtimeId!, true);
    enqueuePeerReadyBoardSync(peer.env, device.env.runtimeId!, true);
  }
};

const restart = async (device: Device): Promise<void> => {
  await xln.closeRuntimeDb(device.env);
  await xln.closeInfraDb(device.env);
  const restored = await xln.loadEnvFromDB(device.signer, device.seed);
  if (!restored) throw new Error('RESTORED_WALLET_MISSING');
  device.env = restored;
};

const openBoard = async (): Promise<{ desktop: Device; phone: Device; company: string }> => {
  const desktop = createDevice('desktop');
  const phone = createDevice('phone');
  connect([desktop, phone]);
  const board = [desktop.signer, phone.signer];
  const company = await importBoard(desktop, board, 2n);
  await importBoard(phone, board, 2n);
  return { desktop, phone, company };
};

/** Every device stays awake with the link down for longer than one leader timeout. */
const passLeaderTimeout = async (devices: readonly Device[]): Promise<void> => {
  setSystemTime(new Date(Date.now() + getEntityLeaderTimeoutMs(1) + 1_000));
  const online = devices.map(device => device.online);
  for (const device of devices) device.online = false;
  for (let round = 0; round < 3; round++) for (const { env } of devices) await xln.processRuntime(env, []);
  devices.forEach((device, index) => { device.online = online[index]!; });
};

afterEach(async () => {
  setSystemTime();
  await closeDevices();
});

test('two devices of one 2-of-2 board sign together, whoever starts', async () => {
  const { desktop, phone, company } = await openBoard();
  await propose(desktop, company, 'Open the account');
  await settle([desktop, phone]);
  expectSame([desktop, phone], company, 1);
  expect(pendingResolutions(desktop, company)).toBe(1);
  await approve(phone, company);
  await settle([desktop, phone]);
  expectSame([desktop, phone], company, 2);
  expect(pendingResolutions(desktop, company)).toBe(0);
  // The seat that does not lead hands its command to the leader.
  await propose(phone, company, 'Pay the invoice');
  await settle([desktop, phone]);
  await approve(desktop, company);
  await settle([desktop, phone]);
  expectSame([desktop, phone], company, 4);
  expect(pendingResolutions(phone, company)).toBe(0);
}, 60_000);

test('a device that joins after the first proposal receives it and signs', async () => {
  const desktop = createDevice('desktop');
  const phone = createDevice('phone');
  connect([desktop, phone]);
  const board = [desktop.signer, phone.signer];
  const company = await importBoard(desktop, board, 2n);
  await propose(desktop, company, 'Open the account');
  await settle([desktop, phone]);
  expect(replica(desktop, company).state.height).toBe(0);
  await new Promise(resolve => setTimeout(resolve, 20));
  await importBoard(phone, board, 2n);
  await settle([desktop, phone]);
  expectSame([desktop, phone], company, 1);
}, 60_000);

test('every message lost while a device was away is sent again when it returns', async () => {
  const { desktop, phone, company } = await openBoard();
  phone.online = false;
  await propose(desktop, company, 'Open the account');
  await settle([desktop, phone]);
  expect(desktop.lost).toBeGreaterThan(0);
  expect(replica(desktop, company).state.height).toBe(0);
  goOnline(phone, [desktop]);
  await settle([desktop, phone]);
  expectSame([desktop, phone], company, 1);
  // Now the leader is away and the other seat holds the command.
  desktop.online = false;
  await approve(phone, company);
  await settle([desktop, phone]);
  goOnline(desktop, [phone]);
  await settle([desktop, phone]);
  expectSame([desktop, phone], company, 2);
  expect(pendingResolutions(desktop, company)).toBe(0);
}, 60_000);

test('a device that left right after its last signature still receives the finished frame', async () => {
  const { desktop, phone, company } = await openBoard();
  const devices = [desktop, phone];
  await importBoard(desktop, [desktop.signer], 1n);
  await submit(desktop, company, { type: 'openAccount', data: {
    targetEntityId: desktop.personal,
    disputeConfig: defaultAccountDisputeConfigForParties(company, false, desktop.personal, false),
    tokenId: 1,
    creditAmount: 1_000n,
  } });
  await settle(devices);
  expectSame(devices, company, 1);
  await approve(phone, company);
  // Opening the Account makes later frames carry Account signatures of both seats too.
  let signatures = 0;
  const finished = (input: RoutedEntityInput) =>
    input.hashPrecommits !== undefined || (input.proposedFrame?.hankos?.length ?? 0) > 0;
  for (let height = 1; height < 4; height++) {
    const missed = (input: RoutedEntityInput) =>
      finished(input) && (input.hashPrecommitFrame ?? input.proposedFrame)!.height === height + 1;
    const next = (input: RoutedEntityInput) => finished(input) && !missed(input);
    phone.misses = finished;
    await settle(devices);
    expect(devices.map(device => replica(device, company).state.height)).toEqual([height + 1, height]);
    signatures = Math.max(signatures, replica(desktop, company).certifiedFrameHead!.frame.hashesToSign.length);
    // The phone returns, catches up with this one frame and misses the end of the next one again.
    phone.misses = next;
    goOnline(phone, [desktop]);
    await settle(devices);
  }
  expect(signatures).toBeGreaterThan(1);
  phone.misses = () => false;
  goOnline(phone, [desktop]);
  await settle(devices);
  expectSame(devices, company, replica(desktop, company).state.height);
  expect(replica(phone, company).state.accounts.get(desktop.personal)?.currentHeight).toBeGreaterThan(0);
}, 60_000);

test('a seat that waited longer than a leader timeout still signs with the returning leader', async () => {
  const { desktop, phone, company } = await openBoard();
  desktop.online = false;
  await propose(phone, company, 'Pay the invoice');
  await passLeaderTimeout([desktop, phone]);
  goOnline(desktop, [phone]);
  await settle([desktop, phone]);
  expectSame([desktop, phone], company, 1);
  phone.online = false;
  await approve(desktop, company);
  await passLeaderTimeout([desktop, phone]);
  goOnline(phone, [desktop]);
  await settle([desktop, phone]);
  expectSame([desktop, phone], company, 2);
}, 60_000);

test('two of three seats continue when one gave up on the leader and the third never joined', async () => {
  const [desktop, phone, backup] = ['desktop', 'phone', 'backup'].map(createDevice) as [Device, Device, Device];
  connect([desktop, phone, backup]);
  const board = [desktop.signer, phone.signer, backup.signer];
  const company = await importBoard(desktop, board, 2n);
  await importBoard(phone, board, 2n);
  const live = [desktop, phone];
  desktop.online = false;
  await propose(phone, company, 'Pay the invoice');
  await passLeaderTimeout(live);
  goOnline(desktop, [phone]);
  await settle(live);
  await passLeaderTimeout(live);
  for (const device of live) goOnline(device, live.filter(peer => peer !== device));
  await settle(live);
  expectSame(live, company, 1);
  await approve(desktop, company);
  await settle(live);
  expectSame(live, company, 2);
  expect(pendingResolutions(phone, company)).toBe(0);
}, 60_000);

test('only the device of a seat may ask for that seat, and nobody may give it orders', async () => {
  const { desktop, phone, company } = await openBoard();
  await settle([desktop, phone]);
  const stranger = createDevice('stranger');
  connect([desktop, phone, stranger]);
  const deliver = (from: Device, ask?: true) => {
    xln.handleInboundP2PEntityInputs(desktop.env, from.env.runtimeId!, {
      sourceRuntimeId: from.env.runtimeId!, sourceRuntimeHeight: 1, sourceRuntimeTimestamp: Date.now(),
      entityInputs: [{
        entityId: company, signerId: desktop.signer, runtimeId: desktop.env.runtimeId!,
        bftMessage: { kind: 'sync', signerId: phone.signer, ...(ask ? { ask } : {}) },
      }],
    }, Date.now(), { envelopeSourceVerified: true });
    return desktop.env.runtimeMempool!.entityInputs.length;
  };
  expect(deliver(stranger)).toBe(0);
  expect(deliver(phone, true)).toBe(0);
  expect(deliver(phone)).toBe(1);
}, 60_000);

test('both wallets may be closed and reopened between any two signatures', async () => {
  for (let steps = 1; steps <= 9; steps++) {
    const { desktop, phone, company } = await openBoard();
    await propose(desktop, company, `Interrupted after ${steps}`);
    const devices = [desktop, phone];
    for (let step = 0; step < steps; step++) await xln.processRuntime(devices[(step + 1) % 2]!.env, []);
    for (const device of devices) await restart(device);
    connect(devices);
    goOnline(phone, [desktop]);
    await settle(devices);
    expectSame(devices, company, 1);
    await approve(phone, company);
    await settle(devices);
    expectSame(devices, company, 2);
  }
}, 120_000);
