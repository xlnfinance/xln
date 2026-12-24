import { afterEach, expect, setSystemTime, test } from 'bun:test';
import { computeAddress, getBytes } from 'ethers';
import * as xln from '../../../runtime';
import { createTestEntityImportRuntimeTx } from '../../../qa/entity-creation-fixture';
import { computeCanonicalEntityConsensusStateHash } from '../../../entity/consensus/state-root';
import { resolveEntityProposerId } from '../../../runtime/delivery/entity-output-signer';
import { boardSyncInput, enqueuePeerReadyBoardSync, enqueueRestoredBoardSync } from '../../../runtime/delivery/topology/board-sync';
import { getEntityLeaderTimeoutMs } from '../../../entity/consensus/leader';
import { defaultAccountDisputeConfig } from '../../../account/config/dispute-config';
import { boardNetwork, closeDevices, connect, createDevice, type Device } from '../../helpers/consensus/board-devices';
import { assertUncoveredAccountParts } from '../../../entity/consensus/authority/account-envelopes';
import { holdRestoredSeats } from '../../../entity/consensus/authority/member-sync';
import { encodeBoard, generateLazyEntityId, hashBoard } from '../../../entity/factory';
import type { EntityState } from '../../../entity/types';
import { buildSingleSignerHanko } from '../../../hanko/batch';
import { verifyHankoForHash } from '../../../hanko/signing';
import { boardEvent, installEvents, jurisdiction } from '../../helpers/jurisdiction/board-activation';
import { openFullState, packFullState } from '../../../entity/consensus/authority/full-state';
import { fullStateCodec } from '../../../node/storage/recovery/checkpoint';
import { safeStringify } from '../../../protocol/serialization';
import { decodeBinaryPayload, encodeBinaryPayload } from '../../../protocol/serialization/binary-codec';
import type { AccountReplica } from '../../../types/account';
import type { EntityTx } from '../../../types/entity-tx';
import type { RoutedEntityInput } from '../../../runtime/types';
import { shareCertifiedProfilesAcrossRuntimes } from '../../finance/simulation/economy-harness';
import { clearSignerKeys } from '../../../account/crypto';
import { buildRuntimeRecoveryBundle } from '../../../node/storage/recovery/bundle';
import { encryptRuntimeRecoveryBundle } from '../../../node/storage/recovery/bundle/crypto';
import { buildRuntimeRecording } from '../../../node/storage/recovery/bundle/recording';
import { parseRuntimeRecoveryCandidateFile } from '../../../node/storage/recovery/discovery';

const importBoard = async (device: Device, validators: string[], threshold: bigint, signsFrom?: number): Promise<string> => {
  const entityId = generateLazyEntityId(validators, threshold).toLowerCase();
  xln.enqueueRuntimeInput(device.env, {
    runtimeTxs: [createTestEntityImportRuntimeTx(device.env, {
      entityId,
      signerId: device.signer,
      data: {
        isProposer: validators[0] === device.signer,
        ...(signsFrom === undefined ? {} : { signsFrom }),
        config: {
          mode: 'proposer-based', threshold, validators,
          shares: Object.fromEntries(validators.map(signer => [signer, 1n])), jurisdiction: { ...boardNetwork, blockTimeMs: 1_000 },
        },
      },
    })],
    entityInputs: signsFrom !== undefined ? [] : validators.filter(seat => seat !== device.signer).map(seat => boardSyncInput(entityId, device.signer, seat)),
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

test('the director who asked hears that the board voted against it', async () => {
  const { desktop, phone, company } = await openBoard();
  const refused: Record<string, unknown>[] = [];
  const emit = desktop.env.emit;
  desktop.env.emit = (eventName, data) => {
    if (eventName === 'CommandRefused') refused.push(data);
    emit(eventName, data);
  };
  await propose(desktop, company, 'Open the account');
  await settle([desktop, phone]);
  expect(refused).toEqual([]);
  await submit(phone, company, {
    type: 'vote',
    data: { proposalId: [...replica(phone, company).state.proposals.keys()][0]!, voter: phone.signer, choice: 'no' },
  });
  await settle([desktop, phone]);
  expectSame([desktop, phone], company, 2);
  expect(pendingResolutions(desktop, company)).toBe(0);
  expect(refused).toEqual([{ entityId: company, txType: 'propose', reason: 'ENTITY_PROPOSAL_VOTED_DOWN' }]);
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
    disputeConfig: defaultAccountDisputeConfig(),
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

test('an approved draft that can no longer run is closed with the reason, and its author may ask again', async () => {
  const { desktop, phone, company } = await openBoard();
  const both = [desktop, phone];
  // The Account of the settlement is gone when the last vote arrives.
  await submit(desktop, company, {
    type: 'settle_approve', data: { counterpartyEntityId: desktop.personal, workspaceHash: `0x${'ab'.repeat(32)}` },
  });
  await settle(both);
  await approve(phone, company);
  await settle(both);
  expectSame(both, company, 2);
  for (const device of both) {
    const { mempool, state } = replica(device, company);
    const [draft] = [...state.proposals.values()];
    expect(draft).toMatchObject({ proposer: desktop.signer, refused: 'SETTLEMENT_ACCOUNT_MISSING' });
    expect([...draft!.votes]).toEqual([[desktop.signer, 'yes'], [phone.signer, 'yes']]);
    expect(mempool).toEqual([]);
  }
  await propose(desktop, company, 'Another request');
  await settle(both);
  expectSame(both, company, 3);
  const open = [...replica(phone, company).state.proposals.values()];
  expect(open.map(({ action, refused }) => [action.type, refused])).toEqual([['collective_message', undefined]]);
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
        bftMessage: { kind: 'sync', signerId: phone.signer, ...(ask ? { ask } : { height: 0, frameHash: 'genesis', askedAt: 1 }) },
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

/** Two of three seats sign while the third is away: a company with an Account and three or more frames. */
const signWithoutBackup = async () => {
  const [desktop, phone, backup] = ['desktop', 'phone', 'backup'].map(createDevice) as [Device, Device, Device];
  const devices = [desktop, phone, backup];
  connect(devices);
  const board = devices.map(device => device.signer);
  const company = await importBoard(desktop, board, 2n);
  await importBoard(phone, board, 2n);
  backup.online = false;
  await importBoard(desktop, [desktop.signer], 1n);
  await submit(desktop, company, { type: 'openAccount', data: {
    targetEntityId: desktop.personal, disputeConfig: defaultAccountDisputeConfig(), tokenId: 1, creditAmount: 1_000n,
  } });
  await settle(devices);
  await approve(phone, company);
  await settle(devices);
  const { height } = replica(desktop, company).state;
  expect(height).toBeGreaterThanOrEqual(3);
  expectSame([desktop, phone], company, height);
  return { backup, board, company, desktop, devices, height, phone };
};

const signOneMore = async (starter: Device, second: Device, devices: readonly Device[], company: string) => {
  const from = replica(starter, company).state.height;
  await propose(starter, company, `Decision after ${from}`);
  await settle(devices);
  await approve(second, company);
  await settle(devices);
  expect(replica(starter, company).state.height).toBeGreaterThan(from);
  expectSame([starter, second], company, replica(starter, company).state.height);
};

test('a device that missed several frames gets the full state, keeps it after a restart and signs', async () => {
  const { backup, board, company, desktop, devices, height, phone } = await signWithoutBackup();
  await importBoard(backup, board, 2n);
  goOnline(backup, [desktop, phone]);
  await settle(devices);
  expectSame(devices, company, height);
  const { state, certifiedFrameHead } = replica(backup, company);
  const digest = computeCanonicalEntityConsensusStateHash(state);
  await restart(backup);
  expect(computeCanonicalEntityConsensusStateHash(replica(backup, company).state)).toBe(digest);
  expect(replica(backup, company).state.accounts.get(desktop.personal)).toEqual(state.accounts.get(desktop.personal));
  expect(replica(backup, company).certifiedFrameHead?.frame.hash).toBe(certifiedFrameHead!.frame.hash);
  connect(devices);
  phone.online = false;
  goOnline(backup, [desktop]);
  await settle(devices);
  await signOneMore(desktop, backup, devices, company);
}, 60_000);

test('an invited device signs nothing before it has the full state, also when it restarts first', async () => {
  const { backup, board, company, desktop, devices, height, phone } = await signWithoutBackup();
  await importBoard(backup, board, 2n, height);
  expect(replica(backup, company).memberSync).toMatchObject({ signsFrom: height });
  await restart(backup);
  expect(replica(backup, company).memberSync).toMatchObject({ signsFrom: height });
  expect(replica(backup, company).state.height).toBe(0);
  connect(devices);
  // Nobody tells it that the others are there: it asks by itself.
  backup.online = true;
  await settle(devices);
  expectSame(devices, company, height);
  expect(replica(backup, company).memberSync).toBeUndefined();
}, 60_000);

test('an observer follows the company from his own device, also after a restart, until the board removes him', async () => {
  const { desktop, phone, company } = await openBoard();
  const observer = createDevice('observer');
  const devices = [desktop, phone, observer];
  connect(devices);
  const setObservers = async (observers: string[]): Promise<void> => {
    await submit(desktop, company, { type: 'setObservers', data: { observers } });
    await settle(devices);
    await approve(phone, company);
    await settle(devices);
  };
  await setObservers([observer.signer]);
  await importBoard(observer, [desktop.signer, phone.signer], 2n, 1);
  await settle(devices);
  expectSame(devices, company, 2);
  expect(replica(observer, company).memberSync).toBeUndefined();

  await restart(observer);
  connect(devices);
  await signOneMore(desktop, phone, devices, company);
  expectSame(devices, company, 4);
  // This device holds the company, but what its own wallet sends there goes to the device of a director.
  expect(resolveEntityProposerId(observer.env, company, 'test')).toBe(desktop.signer);

  await setObservers([]);
  await signOneMore(desktop, phone, devices, company);
  goOnline(observer, [desktop, phone]);
  await settle(devices);
  expectSame([desktop, phone], company, 8);
  // The last frame that he got holds the proposal to remove him. The next one removed him.
  expect(replica(observer, company).state.height).toBe(5);
}, 60_000);

test.each([
  ['a backup', holdRestoredSeats],
  ['a recording', enqueueRestoredBoardSync],
])('a wallet that comes back from %s asks before it signs', async (_name, hold) => {
  const { desktop, phone, company } = await openBoard();
  await settle([desktop, phone]);
  desktop.online = false;
  hold(phone.env);
  await propose(phone, company, 'Too early');
  expect(replica(phone, company).memberSync).toBeDefined();
  expect(replica(phone, company).bftVotedViews).toBeUndefined();
  goOnline(desktop, [phone]);
  await settle([desktop, phone]);
  expect(replica(phone, company).memberSync).toBeUndefined();
  expectSame([desktop, phone], company, 1);
}, 60_000);

test('a request on a wallet that still asks waits without a signature, also through a restart', async () => {
  const { desktop, phone, company } = await openBoard();
  await settle([desktop, phone]);
  desktop.online = false;
  enqueueRestoredBoardSync(phone.env);
  await propose(phone, company, 'Before the restart');
  await restart(phone);
  connect([desktop, phone]);
  expect(replica(phone, company).memberSync).toBeDefined();
  expect(replica(phone, company).mempool.map(({ type }) => type)).toEqual(['propose']);
  goOnline(desktop, [phone]);
  await settle([desktop, phone]);
  expectSame([desktop, phone], company, 1);
  expect(pendingResolutions(desktop, company)).toBe(1);
}, 60_000);

/** The desktop signed frames that the phone, which leads and could sign alone, does not know. The phone asks, unheard. */
const askUnheard = async () => {
  const desktop = createDevice('desktop');
  const phone = createDevice('phone');
  const devices = [desktop, phone];
  connect(devices);
  const board = [phone.signer, desktop.signer];
  const company = await importBoard(desktop, board, 1n);
  await importBoard(phone, board, 1n);
  await settle(devices);
  // The desktop takes over while the phone is away. An idle Runtime reads the time from its next input.
  phone.online = false;
  await propose(desktop, company, 'Signed without the phone');
  await passLeaderTimeout(devices);
  await propose(desktop, company, 'Signed without the phone too');
  await settle(devices);
  const signed = replica(desktop, company).state.height;
  expect(signed).toBeGreaterThan(0);
  expect(replica(phone, company).state.height).toBe(0);

  phone.online = true;
  desktop.online = false;
  enqueueRestoredBoardSync(phone.env);
  await settle([phone]);
  expect(replica(phone, company).memberSync).toBeDefined();
  /** The phone runs again after this time, with a command that it would sign if it were free. */
  const wakeAfter = async (wait: number) => {
    setSystemTime(new Date(Date.now() + wait));
    await propose(phone, company, 'Not before the answer');
    await settle([phone]);
  };
  const expectHeard = async () => {
    await settle(devices);
    expect(replica(phone, company).memberSync).toBeUndefined();
    expect(replica(phone, company).state.height).toBeGreaterThanOrEqual(signed);
    expectSame(devices, company, replica(desktop, company).state.height);
  };
  return { company, desktop, devices, expectHeard, phone, wakeAfter };
};

test.each([
  ['closed', restart],
  ['asleep', async () => {}],
])('a wallet that was %s for more than a minute after its question signs nothing before the answer', async (_name, pause) => {
  const { company, desktop, devices, expectHeard, phone, wakeAfter } = await askUnheard();
  await pause(phone);
  connect(devices);
  // The desktop is slower than the wake of the phone.
  await wakeAfter(70_000);
  expect(replica(phone, company).memberSync).toBeDefined();
  expect(replica(phone, company).state.height).toBe(0);
  desktop.online = true;
  await wakeAfter(10_000);
  await expectHeard();
  // The questions are in the WAL.
  const { state } = replica(phone, company);
  await restart(phone);
  expect(computeCanonicalEntityConsensusStateHash(replica(phone, company).state)).toBe(computeCanonicalEntityConsensusStateHash(state));
}, 60_000);

test('a member that hears only the sixth question still counts', async () => {
  const { company, desktop, expectHeard, phone, wakeAfter } = await askUnheard();
  for (let question = 2; question < 6; question++) await wakeAfter(10_000);
  expect(replica(phone, company).memberSync).toBeDefined();
  desktop.online = true;
  await wakeAfter(10_000);
  await expectHeard();
}, 60_000);

test('a device that wakes once a minute counts questions, not time', async () => {
  const { company, phone, wakeAfter } = await askUnheard();
  for (let question = 2; question <= 6; question++) {
    await wakeAfter(60_000);
    expect(replica(phone, company).memberSync).toBeDefined();
    expect(replica(phone, company).state.height).toBe(0);
  }
  await wakeAfter(60_000);
  expect(replica(phone, company).memberSync).toBeUndefined();
  expect(replica(phone, company).state.height).toBeGreaterThan(0);
}, 60_000);

test('a recording that was made while its seat was held starts with a new question', async () => {
  const { company, desktop, expectHeard, phone, wakeAfter } = await askUnheard();
  for (let question = 2; question <= 6; question++) await wakeAfter(10_000);
  expect(replica(phone, company).memberSync).toBeDefined();
  await restart(phone);
  connect([desktop, phone]);
  setSystemTime(new Date(Date.now() + 10_000));
  enqueueRestoredBoardSync(phone.env);
  await wakeAfter(0);
  await wakeAfter(10_000);
  expect(replica(phone, company).memberSync).toBeDefined();
  expect(replica(phone, company).state.height).toBe(0);
  desktop.online = true;
  await wakeAfter(10_000);
  await expectHeard();
}, 60_000);

test('Account parts that no state root covers must match what the board signed', async () => {
  const { company, desktop, phone } = await signWithoutBackup();
  const giver = replica(desktop, company);
  const link = giver.certifiedFrameHead!;
  const fullState = (await packFullState(desktop.env, fullStateCodec, giver, link))!;
  const receiver = { ...replica(phone, company) };
  const open = (change: (account: AccountReplica) => void) => {
    const raw = decodeBinaryPayload(fullState.snapshot) as { state: { accounts: Map<string, AccountReplica> } };
    change(raw.state.accounts.get(desktop.personal)!);
    return openFullState(phone.env, fullStateCodec, receiver, receiver.state.config, link.frame,
      { ...fullState, snapshot: encodeBinaryPayload(raw) });
  };
  expect(open(() => undefined).kind).toBe('opened');
  expect(() => open(account => { account.mempool.push({ type: 'add_delta', data: { tokenId: 9 } }); })).toThrow('FULL_STATE_ACCOUNT_ENVELOPES_MISMATCH');
  expect(() => open(account => { account.rollbackCount += 1; })).toThrow('FULL_STATE_ACCOUNT_ENVELOPES_MISMATCH');
  expect(() => open(account => { account.currentFrameHanko = link.frame.hankos![0]!; })).toThrow('FULL_STATE_ACCOUNT_REFUSED:currentFrameHanko');
  expect(() => open(account => { delete account.currentDisputeProofHanko; })).toThrow('FULL_STATE_ACCOUNT_REFUSED:currentDisputeProofHanko');
  expect(() => open(account => { account.currentFrame = { ...account.currentFrame, timestamp: 5 }; })).toThrow('FRAME_HASH');
}, 60_000);

test('own Hankos of a replaced board count only when the chain named that board', async () => {
  const { company, desktop } = await signWithoutBackup();
  const { env } = desktop;
  const { config, ...state } = replica(desktop, company).state;
  const account = state.accounts.get(desktop.personal)!;
  const hash = account.currentFrame.stateHash;
  const [retired, second, third, madeUp] = [1, 2, 3, 4].map(n => `0x${String(n).repeat(64)}`) as [string, string, string, string];
  const hashes = [retired, second, third].map(key => {
    const signer = computeAddress(key).toLowerCase();
    return hashBoard(encodeBoard({ mode: 'proposer-based', threshold: 1n, validators: [signer], shares: { [signer]: 1n } })).toLowerCase();
  });
  const observer: EntityState = { ...state, config: { ...config, jurisdiction } };
  installEvents(env, observer, [
    boardEvent('FoundationBootstrapped', hashes[0]!),
    boardEvent('EntityRegistered', hashes[0]!, { entityId: company }),
    // Both graces have ended, and the Account still waits for a signature of the latest board.
    ...[1, 2].map(boardEpoch => boardEvent('BoardActivated', hashes[boardEpoch]!, {
      entityId: company, height: 2 + boardEpoch, boardEpoch, previousBoardHash: hashes[boardEpoch - 1]!, previousBoardValidUntil: 1,
    })),
  ]);
  const open = (key: string): void => {
    const { currentDisputeProofHanko: _hanko, currentDisputeHash: _hash, ...rest } = account;
    assertUncoveredAccountParts(env, { ...observer, accounts: new Map([[desktop.personal, {
      ...rest,
      currentFrameHanko: buildSingleSignerHanko(company, hash, getBytes(key)),
      boardHankoRefreshMigration: { boardEpoch: 2, reason: 'pending' },
    }]]) } as unknown as EntityState);
  };
  open(retired);
  expect(() => open(madeUp)).toThrow('FULL_STATE_ACCOUNT_REFUSED:currentFrameHanko');
}, 60_000);

test('the vote that a seat lost arrives before the answer that releases it, in one envelope', async () => {
  const { desktop, phone, company } = await openBoard();
  await settle([desktop, phone]);
  // The desktop hears the first vote of the phone. Everything it signs after that is lost.
  phone.misses = ({ bftMessage, hashPrecommits, proposedFrame }) =>
    bftMessage !== undefined || hashPrecommits !== undefined || (proposedFrame?.hankos?.length ?? 0) > 0;
  await propose(desktop, company, 'Open the account');
  await settle([desktop, phone]);
  expect(replica(desktop, company).state.height).toBe(0);
  phone.misses = () => false;
  const envelopes: string[][] = [];
  const infrastructure = desktop.env.infrastructure!;
  const dispatch = infrastructure.directEntityInputsDispatch!;
  infrastructure.directEntityInputsDispatch = (runtimeId, envelope, timestamp) => {
    envelopes.push(envelope.entityInputs.flatMap(({ bftMessage: message }) => !message ? [] : [
      message.kind === 'vote' && message.vote.voterId.toLowerCase() === phone.signer ? 'own vote' : message.kind,
    ]));
    return dispatch(runtimeId, envelope, timestamp);
  };
  holdRestoredSeats(phone.env);
  goOnline(phone, [desktop]);
  await settle([desktop, phone]);
  const answer = envelopes.find(kinds => kinds.includes('synced'))!;
  expect(answer).toContain('own vote');
  expect(answer.at(-1)).toBe('synced');
  expectSame([desktop, phone], company, 1);
}, 60_000);

/** One member submits, the other approves. A command of a shared board becomes a proposal by itself. */
const decide = async (starter: Device, second: Device, devices: readonly Device[], company: string, tx: EntityTx) => {
  await submit(starter, company, tx);
  await settle(devices);
  await approve(second, company);
  await settle(devices);
};

test('a batch that a decision puts back goes out in the same frame, with the signatures of both members', async () => {
  const { desktop, phone, company } = await openBoard();
  const devices = [desktop, phone];
  await decide(desktop, phone, devices, company, {
    type: 'e2r', data: { contractAddress: `0x${'ab'.repeat(20)}`, amount: 5n },
  });
  await decide(desktop, phone, devices, company, { type: 'j_broadcast', data: {} });
  expect(replica(phone, company).state.jBatchState!.broadcastCount).toBe(1);
  await decide(desktop, phone, devices, company, { type: 'j_abort_sent_batch', data: { requeueToCurrent: true } });
  expectSame(devices, company, replica(desktop, company).state.height);
  for (const device of devices) {
    const { jBatchState, pendingSelfContinuations } = replica(device, company).state;
    expect(jBatchState!.broadcastCount).toBe(2);
    expect(jBatchState!.sentBatch!.batch.externalTokenToReserve).toHaveLength(1);
    expect(jBatchState!.batch.externalTokenToReserve).toHaveLength(0);
    expect(pendingSelfContinuations).toBeUndefined();
  }
  // This device reaches no network, so the attempt has failed and left the outbox. What it sent stays on record.
  const { hankoWitness, jSubmitState, state } = replica(desktop, company);
  expect(jSubmitState).toMatchObject({ batchGeneration: 2, submitAttempts: 1, lastResultOutcome: 'transientFailure' });
  const { batchHash } = state.jBatchState!.sentBatch!;
  const signed = hankoWitness!.get(batchHash)!;
  expect(signed).toMatchObject({ type: 'jBatch', entityHeight: state.height });
  // Two of two signatures make this Hanko.
  expect((await verifyHankoForHash(signed.hanko, batchHash, company, desktop.env)).valid).toBe(true);
}, 60_000);

/** A company of two members with an Account at a hub that runs on its own device. Each side can owe the other 1,000. */
const openAccountAtHub = async () => {
  const { desktop, phone, company } = await openBoard();
  const hub = createDevice('hub');
  const devices = [desktop, phone, hub];
  connect(devices);
  for (const { env } of devices) env.infrastructure!.observeOnlineEntityIds = ids => new Set(ids);
  const shareProfiles = async () => {
    for (const from of [desktop, hub]) {
      for (const to of devices) if (to !== from) await shareCertifiedProfilesAcrossRuntimes(from.env, to.env);
    }
  };
  await importBoard(hub, [hub.signer], 1n);
  await propose(hub, hub.personal, 'Open for business');
  await settle(devices);
  await shareProfiles();
  await decide(desktop, phone, devices, company, { type: 'openAccount', data: {
    targetEntityId: hub.personal, disputeConfig: defaultAccountDisputeConfig(), tokenId: 1, creditAmount: 1_000n,
  } });
  await submit(hub, hub.personal, { type: 'extendCredit', data: { counterpartyEntityId: company, tokenId: 1, amount: 1_000n } });
  await settle(devices);
  await shareProfiles();
  const accounts = () => [replica(desktop, company), replica(phone, company), replica(hub, hub.personal)]
    .map(({ entityId, state }) => state.accounts.get(entityId === company ? hub.personal : company)!);
  /** Every side sees that the company has paid exactly this much, and nothing is left open. */
  const expectPaid = (amount: bigint) => {
    expectSame([desktop, phone], company, replica(desktop, company).state.height);
    for (const account of accounts()) {
      const { offdelta } = account.state.deltas.get(1)!;
      expect(company === account.state.leftEntity ? -offdelta : offdelta).toBe(amount);
      expect([account.status, account.state.locks.size, account.mempool.length, account.pendingFrame])
        .toEqual(['active', 0, 0, undefined]);
    }
    for (const { state } of [replica(desktop, company), replica(phone, company), replica(hub, hub.personal)]) {
      expect(state.paybook.entries.size).toBe(0);
    }
  };
  expectPaid(0n);
  const payment = (amount: bigint): EntityTx => ({ type: 'htlcPayment', data: {
    targetEntityId: hub.personal, tokenId: 1, amount, maxSenderDebit: amount, route: [company, hub.personal], deliveryMode: 'instant',
  } });
  return { accounts, company, desktop, devices, expectPaid, hub, payment, phone };
};

test('a payment waits for the member who left after the approval and is complete when that member returns', async () => {
  const { accounts, company, desktop, devices, expectPaid, hub, payment, phone } = await openAccountAtHub();
  await submit(desktop, company, payment(30n));
  await settle(devices);
  await approve(phone, company);
  for (let round = 0; accounts()[2]!.state.locks.size === 0; round++) {
    if (round === 100) throw new Error('PAYMENT_NEVER_REACHED_THE_HUB');
    for (const { env } of devices) await xln.processRuntime(env, []);
  }
  phone.online = false;
  await settle(devices);
  // The hub holds the payment and has answered. The company cannot confirm that with one signature.
  expect(accounts()[0]!.pendingFrame?.accountTxs.map(({ type }) => type)).toEqual(['htlc_lock']);
  setSystemTime(new Date(Date.now() + 60_000));
  await settle(devices);
  expect(accounts().map(({ status }) => status)).toEqual(['active', 'active', 'active']);
  goOnline(phone, [desktop]);
  await settle(devices);
  expectPaid(30n);
  await decide(phone, desktop, devices, company, payment(12n));
  expectPaid(42n);
  expect(replica(hub, hub.personal).state.jBatchState?.batch.disputeStarts ?? []).toEqual([]);
}, 60_000);

test('a payment that waited for a member past its deadline costs nothing and blocks nothing', async () => {
  const { accounts, company, desktop, devices, expectPaid, hub, payment, phone } = await openAccountAtHub();
  await submit(phone, company, payment(30n));
  await settle(devices);
  phone.online = false;
  await approve(desktop, company);
  await settle(devices);
  expect(accounts()[2]!.state.locks.size).toBe(0);
  // Ten minutes: the payment had two.
  setSystemTime(new Date(Date.now() + 600_000));
  await settle(devices);
  goOnline(phone, [desktop]);
  await settle(devices);
  expectPaid(0n);
  await decide(desktop, phone, devices, company, payment(12n));
  expectPaid(12n);
  expect(replica(hub, hub.personal).state.jBatchState?.batch.disputeStarts ?? []).toEqual([]);
}, 60_000);

test('a member restores the company from an encrypted backup file on a new device and signs again', async () => {
  const desktop = createDevice('desktop');
  const phone = createDevice('phone');
  const devices = [desktop, phone];
  // The lost and the new device share one disk here, so the lost one keeps its data under another name.
  desktop.env.dbNamespace = `${desktop.signer}-lost`;
  connect(devices);
  const board = devices.map(({ signer }) => signer);
  const company = await importBoard(desktop, board, 2n);
  await importBoard(phone, board, 2n);
  await importBoard(desktop, [desktop.signer], 1n);
  await decide(desktop, phone, devices, company, { type: 'openAccount', data: {
    targetEntityId: desktop.personal, disputeConfig: defaultAccountDisputeConfig(), tokenId: 1, creditAmount: 1_000n,
  } });

  const { env: lost, seed, signer } = desktop;
  const saved = replica(desktop, company).state;
  const tip = await xln.readPersistedFrameJournal(lost, lost.state.height);
  if (!tip) throw new Error('BACKUP_TIP_MISSING');
  const file = safeStringify({ bundles: [await encryptRuntimeRecoveryBundle(buildRuntimeRecoveryBundle(lost, {
    signers: [{ index: 0, derivationIndex: 0, address: signer, name: 'Signer' }], kind: 'snapshot', frames: [tip],
  }), seed)] });
  expect(file).not.toContain(company);
  await expect(parseRuntimeRecoveryCandidateFile(phone.seed, file)).rejects.toThrow();

  // The company goes on after the backup. Then the device is gone.
  await signOneMore(phone, desktop, devices, company);
  const { height } = replica(phone, company).state;
  expect(height).toBeGreaterThan(saved.height);
  await xln.closeRuntimeDb(lost);
  await xln.closeInfraDb(lost);
  clearSignerKeys(seed);

  const candidate = await parseRuntimeRecoveryCandidateFile(seed, file);
  desktop.env = await xln.importRuntimeRecoveryRecording(buildRuntimeRecording(candidate.bundles), seed);
  const restored = replica(desktop, company).state;
  expect(computeCanonicalEntityConsensusStateHash(restored)).toBe(computeCanonicalEntityConsensusStateHash(saved));
  expect(restored.accounts.get(desktop.personal)).toEqual(saved.accounts.get(desktop.personal));

  // The file is older than the company, so the seat signs nothing before the other member has answered.
  connect(devices);
  phone.online = false;
  await propose(desktop, company, 'After the new device');
  expect(replica(desktop, company).memberSync).toBeDefined();
  expect(replica(desktop, company).mempool.map(({ type }) => type)).toEqual(['propose']);
  expect(replica(desktop, company).state.height).toBe(saved.height);
  goOnline(phone, [desktop]);
  await settle(devices);
  expect(replica(desktop, company).memberSync).toBeUndefined();
  expectSame(devices, company, height + 1);
  await approve(phone, company);
  await settle(devices);
  expectSame(devices, company, height + 2);
  expect(replica(desktop, company).state.accounts.get(desktop.personal)!.state.deltas.get(1))
    .toEqual(saved.accounts.get(desktop.personal)!.state.deltas.get(1));
}, 60_000);
