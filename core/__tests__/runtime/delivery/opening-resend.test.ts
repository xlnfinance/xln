/**
 * A hub reads the registration of a new company some seconds after the wallet does. An opening that arrives in between
 * is refused, and nobody tells the sender. It must open without a reconnect, and silence must cost a bounded number of frames.
 */
import { afterEach, expect, setSystemTime, test } from 'bun:test';
import * as xln from '../../../runtime';
import { defaultAccountDisputeConfig } from '../../../account/config/dispute-config';
import { generateNumberedEntityId } from '../../../entity/factory';
import { getEntityConfigBoardHash } from '../../../hanko/signing';
import { createTestEntityImportRuntimeTx } from '../../../qa/entity-creation-fixture';
import { enqueuePeerReadyProposeAccountsNow } from '../../../runtime/mempool/propose-accounts-now';
import {
  getNextOpeningResendAt, MAX_OPENING_RESENDS, OPENING_RESEND_FIRST_MS, resendDueOpenings,
} from '../../../runtime/mempool/opening-resend';
import { haltRuntimeRequiresOperator } from '../../../runtime/replica/lifecycle';
import { requestRuntimeLoopWake } from '../../../runtime/mempool/input-queue';
import type { ConsensusConfig } from '../../../entity/types';
import {
  boardContracts, boardNetwork, closeDevices, connect, createDeviceOn, type Device,
} from '../../helpers/consensus/board-devices';
import { credit, link, loseMessages, settle, state, submit } from '../../helpers/consensus/settlement-race';
import { installCanonicalRegisteredBoardAuthority, installCanonicalRegistrationEvidence } from '../../helpers/registration-evidence';

afterEach(async () => {
  setSystemTime();
  await closeDevices();
});

const boardOf = (device: Device): ConsensusConfig => ({
  mode: 'proposer-based', threshold: 1n, validators: [device.signer], shares: { [device.signer]: 1n },
  jurisdiction: { ...boardNetwork, blockTimeMs: 1_000 },
});

/** A wallet and a hub that know each other and have no Account yet. A `registered` wallet is a numbered company. */
const openStrangers = async (registered = false) => {
  const wallet = createDeviceOn('wallet', boardNetwork, boardContracts);
  const hub = createDeviceOn('hub', boardNetwork, boardContracts);
  const devices = [wallet, hub] as const;
  for (const { env } of devices) env.state.jReplicas.get(boardNetwork.name)!.watcherConfirmationDepth = 0;
  const boardHash = await getEntityConfigBoardHash(wallet.env, boardOf(wallet));
  if (registered) {
    wallet.personal = generateNumberedEntityId(2).toLowerCase();
    await installCanonicalRegistrationEvidence(wallet.env, boardOf(wallet).jurisdiction!, wallet.personal, boardHash);
  }
  connect(devices);
  for (const device of devices) {
    xln.enqueueRuntimeInput(device.env, { runtimeTxs: [createTestEntityImportRuntimeTx(device.env, {
      entityId: device.personal, signerId: device.signer, data: { isProposer: true, config: boardOf(device) },
    })], entityInputs: [] });
    await xln.processRuntime(device.env, []);
  }
  await settle(devices);
  await link(devices);
  /** This device reads the registration of the wallet from the chain. */
  const readRegistration = async (device: Device): Promise<void> => {
    const seen = { ...state(device), entityId: wallet.personal };
    await installCanonicalRegisteredBoardAuthority(device.env, boardOf(wallet).jurisdiction!, seen, boardHash);
    state(device).certifiedBoardState = seen.certifiedBoardState!;
  };
  if (registered) await readRegistration(wallet);
  const open = () => submit(wallet, { type: 'openAccount', data: {
    targetEntityId: hub.personal, disputeConfig: defaultAccountDisputeConfig(), tokenId: 1, creditAmount: 1_000n,
  } });
  const accounts = () => [state(wallet).accounts.get(hub.personal), state(hub).accounts.get(wallet.personal)] as const;
  const heights = () => accounts().map(account => account?.currentHeight);
  return { wallet, hub, devices, readRegistration, open, accounts, heights };
};

const running = () => true;

/** The loop of this device sleeps until its next deadline, and then does what is due. */
const sleepUntilDue = async (device: Device, devices: readonly Device[]): Promise<number> => {
  const dueAt = getNextOpeningResendAt(device.env);
  if (dueAt === null) throw new Error('OPENING_HAS_NO_DEADLINE');
  await resendDueOpenings(device.env, running, dueAt);
  await settle(devices);
  return dueAt;
};

test('an opening refused for a registration that the hub has not read yet opens without a reconnect', async () => {
  const { wallet, hub, devices, readRegistration, open, accounts, heights } = await openStrangers(true);
  await open();
  await settle(devices);
  expect(heights()).toEqual([0, undefined]);

  // Still unread at the first repeat, read before the second one.
  await sleepUntilDue(wallet, devices);
  expect(heights()).toEqual([0, undefined]);
  await readRegistration(hub);
  await sleepUntilDue(wallet, devices);
  expect(heights()[0]).toBeGreaterThanOrEqual(1);
  expect(heights()[0]).toBe(heights()[1]);
  expect(accounts()[0]!.currentFrame.stateHash).toBe(accounts()[1]!.currentFrame.stateHash);
  expect(getNextOpeningResendAt(wallet.env)).toBeNull();
}, 60_000);

test('other frames of the sender do not move or skip the time of the opening', async () => {
  const { wallet, devices, open, heights } = await openStrangers();
  const restore = loseMessages(devices);
  const before = Date.now();
  await open();
  const dueAt = getNextOpeningResendAt(wallet.env)!;
  expect(dueAt).toBeGreaterThanOrEqual(before + OPENING_RESEND_FIRST_MS);
  for (const message of ['one', 'two', 'three']) {
    await submit(wallet, { type: 'propose', data: { proposer: wallet.signer, action: { type: 'collective_message', data: { message } } } });
    expect(getNextOpeningResendAt(wallet.env)).toBe(dueAt);
  }
  restore();
  await sleepUntilDue(wallet, devices);
  expect(heights()[0]).toBe(heights()[1]);
  expect(heights()[0]).toBeGreaterThanOrEqual(1);
}, 60_000);

test('a lost answer to the opening comes again and makes no second frame', async () => {
  const { wallet, hub, devices, open, accounts } = await openStrangers();
  const restore = loseMessages([hub]);
  await open();
  await settle(devices);
  restore();
  const answered = accounts()[1]!.currentFrame.stateHash;
  expect(accounts()[0]!.currentHeight).toBe(0);
  await sleepUntilDue(wallet, devices);
  expect(accounts().map(account => account!.pendingFrame)).toEqual([undefined, undefined]);
  expect(accounts()[0]!.currentHeight).toBe(accounts()[1]!.currentHeight);
  expect([accounts()[0]!.currentFrame.stateHash, accounts()[0]!.currentFrame.prevFrameHash]).toContain(answered);
}, 60_000);

test('a peer that never answers gets the same bytes a bounded number of times, each pause twice the last', async () => {
  const { wallet, hub, devices, open, accounts } = await openStrangers();
  loseMessages([hub]);
  await open();
  await settle(devices);
  const signed = structuredClone(accounts()[0]!.pendingAccountInput);
  // What leaves the wallet, in order: its profile first, then the opening.
  const sent: unknown[] = [];
  const infrastructure = wallet.env.infrastructure!;
  const dispatch = infrastructure.directEntityInputsDispatch!;
  infrastructure.directEntityInputsDispatch = (target, envelope, context) => {
    for (const { entityTxs } of envelope.entityInputs) for (const tx of entityTxs ?? []) if (tx.type === 'accountInput') sent.push(structuredClone(tx.data));
    return dispatch(target, envelope, context);
  };
  infrastructure.p2p = {
    republishProfiles: async (targets: unknown) => { sent.push(targets); }, announceProfilesForEntitiesNow: async () => {},
  } as unknown as NonNullable<typeof infrastructure.p2p>;
  const times: number[] = [];
  while (getNextOpeningResendAt(wallet.env) !== null) times.push(await sleepUntilDue(wallet, devices));
  expect(times).toHaveLength(MAX_OPENING_RESENDS);
  const pauses = times.slice(1).map((time, index) => time - times[index]!);
  expect(pauses).toEqual(pauses.map((_, index) => OPENING_RESEND_FIRST_MS * 2 ** (index + 1)));
  expect(accounts()[0]!.pendingAccountInput).toEqual(signed);
  const profile = [{ entityId: wallet.personal, runtimeId: hub.env.runtimeId }];
  expect(sent).toEqual(times.flatMap(() => [profile, signed]));
  delete infrastructure.p2p;
}, 60_000);

test('an absent peer sets no deadline, and its return sends one marker', async () => {
  const { wallet, hub, open } = await openStrangers();
  wallet.online = false;
  await open();
  expect(getNextOpeningResendAt(wallet.env)).toBeNull();
  await resendDueOpenings(wallet.env, running, Date.now() + 86_400_000);
  expect(wallet.env.runtimeMempool!.entityInputs).toEqual([]);

  wallet.online = true;
  enqueuePeerReadyProposeAccountsNow(wallet.env, hub.env.runtimeId!, true);
  const back = Date.now();
  expect(getNextOpeningResendAt(wallet.env)).toBeGreaterThanOrEqual(back + OPENING_RESEND_FIRST_MS);
  // The marker of the returning peer is still queued, so a due time adds no second one.
  await resendDueOpenings(wallet.env, running, back + 86_400_000);
  expect(wallet.env.runtimeMempool!.entityInputs).toHaveLength(1);
}, 60_000);

test('a seat that does not lead the next frame sets no deadline, so its loop does not spin', async () => {
  const { wallet, hub, devices, open } = await openStrangers();
  loseMessages(devices);
  await open();
  const dueAt = getNextOpeningResendAt(wallet.env)!;
  const replicas = wallet.env.state.eReplicas;
  const [key, replica] = [...replicas][0]!;
  const { state: { height } } = replica;
  const replaced: Partial<typeof replica>[] = [
    // The others elected a new leader, and its first frame is not here yet.
    { pendingLeaderCertificate: { targetHeight: height + 1, nextLeaderId: hub.signer, toView: 1 } as NonNullable<typeof replica.pendingLeaderCertificate> },
    { memberSync: { knowsOwnVotes: false } as NonNullable<typeof replica.memberSync> },
    { mempool: [{ type: 'proposeAccountsNow', data: { version: 1, proposerSignerId: wallet.signer, counterparties: [hub.personal] } }] },
  ];
  for (const change of replaced) {
    replicas.set(key, { ...replica, ...change });
    expect(getNextOpeningResendAt(wallet.env)).toBeNull();
    await resendDueOpenings(wallet.env, running, dueAt);
    expect(wallet.env.runtimeMempool!.entityInputs).toEqual([]);
    wallet.env.infrastructure!.openingResends!.lookedAt = 0;
  }
  replicas.set(key, replica);
  expect(getNextOpeningResendAt(wallet.env)).toBe(dueAt);
}, 60_000);

test('the running loop sends the opening again by itself, also while other work keeps it busy', async () => {
  const { wallet, hub, devices, open, heights } = await openStrangers();
  const restore = loseMessages(devices);
  await open();
  await settle(devices);
  restore();
  const start = Date.now();
  const stop = devices.map(({ env }) => xln.startRuntimeLoop(env));
  try {
    let turns = 0;
    const turnUntil = async (done: () => boolean): Promise<void> => {
      for (const limit = turns + 200; !done(); turns += 1) {
        if (turns === limit) throw new Error('LOOP_NEVER_GETS_THERE');
        xln.enqueueRuntimeInput(wallet.env, { runtimeTxs: [], entityInputs: [{ entityId: wallet.personal, signerId: wallet.signer, entityTxs: [
          { type: 'chat', data: { from: wallet.signer, message: `busy ${turns}` } },
        ] }] });
        for (const { env } of devices) requestRuntimeLoopWake(env);
        await new Promise(resolve => setTimeout(resolve, 5));
      }
    };
    await turnUntil(() => (wallet.env.infrastructure!.openingResends?.tracks.size ?? 0) > 0);
    expect(heights()).toEqual([0, undefined]);
    setSystemTime(new Date(start + 2 * OPENING_RESEND_FIRST_MS));
    await turnUntil(() => (heights()[0] ?? 0) > 0 && heights()[0] === heights()[1]);
  } finally {
    for (const end of stop) end();
    for (const { env } of [wallet, hub]) await xln.stopRuntimeLoopAndWait(env);
  }
}, 60_000);

/** INVARIANT: once its loop is told to stop, a Runtime takes no new input and starts no frame, also when the profile of a due opening is still on its way out. */
for (const [how, end] of [
  ['stopped', (_env, stop) => stop()],
  ['stopped and awaited', env => xln.stopRuntimeLoopAndWait(env)],
  ['halted', env => haltRuntimeRequiresOperator(env, new Error('OPERATOR_STOP'))],
  ['closed', env => xln.closeRuntimeDb(env)],
] as [string, (env: Device['env'], stop: () => void) => unknown][]) {
  for (const busy of [false, true]) {
    test(`a loop ${how} while the profile goes out starts no frame${busy ? ' for the work that waits' : ''}`, async () => {
      const { wallet, devices, open } = await openStrangers();
      loseMessages(devices);
      await open();
      await settle(devices);
      const { env } = wallet;
      const infrastructure = env.infrastructure!;
      const asked = Promise.withResolvers<void>();
      const sent = Promise.withResolvers<void>();
      infrastructure.p2p = {
        republishProfiles: () => { asked.resolve(); return sent.promise; }, announceProfilesForEntitiesNow: async () => {},
        closeAndWait: async () => {},
      } as unknown as NonNullable<typeof infrastructure.p2p>;
      const fatal: string[] = [];
      const start = Date.now();
      const stop = xln.startRuntimeLoop(env, { onFatal: ({ code }) => { fatal.push(code); } });
      const loop = infrastructure.loopPromise!;
      while (!infrastructure.openingResends?.tracks.size) await new Promise(resolve => setTimeout(resolve, 1));
      setSystemTime(new Date(start + 2 * OPENING_RESEND_FIRST_MS));
      requestRuntimeLoopWake(env);
      await asked.promise;
      const { height } = env.state;
      if (busy) xln.enqueueRuntimeInput(env, { runtimeTxs: [], entityInputs: [{ entityId: wallet.personal, signerId: wallet.signer, entityTxs: [
        { type: 'chat', data: { from: wallet.signer, message: 'waits' } },
      ] }] });
      const waiting = env.runtimeMempool!.entityInputs.length;
      const ended = end(env, stop);
      // A close first waits for the chain watchers, and only then tells the loop to stop.
      while (how === 'closed' && infrastructure.lifecyclePhase === 'running') await new Promise(resolve => setTimeout(resolve, 1));
      const resends = infrastructure.openingResends;
      sent.resolve();
      await Promise.all([loop, ended]);
      delete infrastructure.p2p;
      expect({ height: env.state.height, waiting: env.runtimeMempool!.entityInputs.length, fatal }).toEqual({ height, waiting, fatal: [] });
      expect(infrastructure.openingResends).toBe(how === 'closed' ? undefined : resends);
    }, 60_000);
  }
}

test('a frame of an Account that is already open is not sent again by time', async () => {
  const { wallet, hub, devices, open, accounts } = await openStrangers();
  await open();
  await settle(devices);
  loseMessages(devices);
  await credit(wallet, hub, 2_000n);
  expect(accounts()[0]!.pendingFrame).toBeDefined();
  expect(getNextOpeningResendAt(wallet.env)).toBeNull();
}, 60_000);
