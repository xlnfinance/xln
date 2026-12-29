import { afterEach, expect, setSystemTime, test } from 'bun:test';
import * as xln from '../../../runtime';
import { createTestEntityImportRuntimeTx } from '../../../qa/entity-creation-fixture';
import { boardSyncInput, enqueuePeerReadyBoardSync } from '../../../runtime/delivery/topology/board-sync';
import { getEntityLeaderState, getEntityLeaderTimeoutMs } from '../../../entity/consensus/leader';
import { deliveryAccepted } from '../../../protocol/payments/delivery-result';
import { scheduleHook } from '../../../entity/scheduler/hook-state';
import { enqueueLocalMarkers, proposeAccountsNowInput } from '../../../runtime/mempool/propose-accounts-now';
import { generateHookPings } from '../../../runtime/mempool/work';
import { getNextWallClockWakeTimestamp } from '../../../runtime/mempool/wake';
import type { RuntimeReplica } from '../../../runtime/types';
import { generateLazyEntityId } from '../../../entity/factory';
import type { EntityTx } from '../../../types/entity-tx';
import { boardNetwork, closeDevices, connect, createDevice, type Device } from '../../helpers/consensus/board-devices';

const failFast = process.env['XLN_REJECT_FAIL_FAST'];
afterEach(async () => {
  setSystemTime();
  if (failFast === undefined) delete process.env['XLN_REJECT_FAIL_FAST'];
  else process.env['XLN_REJECT_FAIL_FAST'] = failFast;
  await closeDevices();
});

/** One turn of the Runtime loop: the timer of an idle Runtime (`waitForNextRuntimeWork`), then the frame. */
const turn = async (env: RuntimeReplica): Promise<void> => {
  const now = Date.now();
  const dueAt = getNextWallClockWakeTimestamp(env);
  if (dueAt !== null && dueAt <= now) {
    env.runtimeMempool!.queuedAt = Math.max(env.runtimeMempool!.queuedAt ?? now, now);
    generateHookPings(env, now, now);
  }
  await xln.processRuntime(env, []);
};

const HOUR = 60 * 60 * 1_000;

/** A company of three directors, two of whom decide. Each has a Runtime of its own, and the frames go through all of it. */
const openCompany = async (hookIn: number) => {
  // What a production Runtime does with an input that it refuses.
  process.env['XLN_REJECT_FAIL_FAST'] = '0';
  const devices = ['A', 'B', 'C'].map(createDevice) as [Device, Device, Device];
  connect(devices);
  /** A receiver that refuses an envelope answers with an error message later (`reportInboundEntityInputsRejection`): the sender does not stop. */
  const refusals: string[] = [];
  devices.forEach((device, index) => {
    const infrastructure = device.env.infrastructure!;
    const dispatch = infrastructure.directEntityInputsDispatch!;
    infrastructure.directEntityInputsDispatch = (target, envelope, context) => {
      try {
        return dispatch(target, envelope, context);
      } catch (error) {
        refusals.push(`${'ABC'[index]}: ${error instanceof Error ? error.message.replace(/0x[0-9a-f]{40,}/g, '0x..') : String(error)} [${envelope.entityInputs.flatMap(input => input.entityTxs ?? []).map(tx => tx.type).join()}]`);
        return deliveryAccepted('P2P_DIRECT_DELIVERED');
      }
    };
  });
  const validators = devices.map(({ signer }) => signer);
  const company = generateLazyEntityId(validators, 2n).toLowerCase();
  const replica = (device: Device) => device.env.state.eReplicas.get(`${company}:${device.signer}`)!;
  const hookAt = Date.now() + hookIn;
  for (const device of devices) {
    xln.enqueueRuntimeInput(device.env, {
      runtimeTxs: [createTestEntityImportRuntimeTx(device.env, { entityId: company, signerId: device.signer, data: {
        isProposer: validators[0] === device.signer,
        config: {
          mode: 'proposer-based', threshold: 2n, validators, shares: Object.fromEntries(validators.map(signer => [signer, 1n])),
          jurisdiction: { ...boardNetwork, blockTimeMs: 1_000 },
        },
      } })],
      entityInputs: validators.filter(seat => seat !== device.signer).map(seat => boardSyncInput(company, device.signer, seat)),
    });
    await xln.processRuntime(device.env, []);
    // Fixture: the same dated work in the state of every seat before the first frame, as a dispute deadline would be.
    scheduleHook(replica(device).state.crontabState!, { id: 'dated-work', triggerAt: hookAt, type: 'watchdog', data: {} });
  }
  const settle = async (): Promise<void> => {
    for (let quiet = 0, round = 0; quiet < 3; round++) {
      if (round === 200) throw new Error('BOARD_NEVER_SETTLES');
      const live = devices.filter(({ online }) => online);
      for (const { env } of live) await turn(env);
      quiet = live.some(({ env }) => env.runtimeMempool!.entityInputs.length > 0) ? 0 : quiet + 1;
      await new Promise(resolve => setTimeout(resolve, 1));
    }
  };
  const submit = (device: Device, tx: EntityTx) => xln.processRuntime(device.env, [{ entityId: company, signerId: device.signer, entityTxs: [tx] }]);
  const ask = (device: Device, message: string) => submit(device, { type: 'chat', data: { from: device.signer, message } });
  /** How many commands of each seat the state of this device has: A, B, C. */
  const done = (device: Device): number[] => validators.map(signer => Number(replica(device).state.entityCommandNonces?.bySigner.get(signer)?.nonce ?? 0n));
  const goOnline = (device: Device): void => {
    device.online = true;
    for (const peer of devices) if (peer !== device && peer.online) {
      enqueuePeerReadyBoardSync(device.env, peer.env.runtimeId!, true);
      enqueuePeerReadyBoardSync(peer.env, device.env.runtimeId!, true);
    }
  };
  /** Several leader timeouts pass, and every device that is awake does what is due. */
  const passTimeouts = async (count = 3): Promise<void> => {
    for (let round = 0; round < count; round += 1) {
      setSystemTime(new Date(Date.now() + getEntityLeaderTimeoutMs(Number.MAX_SAFE_INTEGER) + 1_000));
      await settle();
    }
  };
  const leader = (device: Device): string => {
    const id = getEntityLeaderState(replica(device).state).activeValidatorId;
    return 'ABC'[validators.indexOf(id)] ?? id;
  };
  const show = () => devices.map((device, index) => ({ seat: 'ABC'[index], height: replica(device).state.height, leader: leader(device),
    mempool: replica(device).mempool.map(tx => tx.type), done: done(device).join(), held: Boolean(replica(device).memberSync), halted: device.env.infrastructure!.operatorStatus }));
  return { devices, refusals, company, replica, settle, submit, ask, done, goOnline, passTimeouts, leader, show };
};

/** A leads and loses the network just before its dated work is due. B and C go on, and A returns. */
const replaceLeader = async (hookIn: number) => {
  const company = await openCompany(hookIn);
  const { devices: [a, b, c], replica, settle, ask, done, goOnline, passTimeouts, leader, show } = company;
  await settle();
  await ask(a, 'first');
  await settle();
  expect([a, b, c].map(done)).toEqual([[1, 0, 0], [1, 0, 0], [1, 0, 0]]);
  expect(leader(a)).toBe('A');

  a.online = false;
  setSystemTime(new Date(Date.now() + HOUR + 1_000));
  // A is awake without a network: its own wake becomes a proposal that nobody gets.
  for (let round = 0; round < 3; round += 1) await turn(a.env);
  console.log('A_ALONE', show()[0]);
  await ask(b, 'without A, from B');
  await ask(c, 'without A, from C');
  await passTimeouts();
  console.log('B_AND_C', show().slice(1));
  expect(leader(b)).not.toBe('A');
  expect(done(b)).toEqual([1, 1, 1]);

  goOnline(a);
  await settle();
  await passTimeouts(1);
  console.log('A_BACK', show());
  expect(replica(a).state.height).toBe(replica(b).state.height);
  return company;
};

for (const [label, hookIn] of [['had no work due', 365 * 24 * HOUR], ['had its own wake in the queue', HOUR]] as const) {
  test(`a command of a former leader that ${label} reaches the new leader`, async () => {
    const { devices: [a, b, c], settle, passTimeouts, ask, done, show, refusals } = await replaceLeader(hookIn);
    await ask(a, 'A is back');
    await settle();
    await passTimeouts(2);
    console.log('AFTER_COMMAND', show(), refusals);
    expect([a, b, c].map(done)).toEqual([[2, 1, 1], [2, 1, 1], [2, 1, 1]]);
  }, 60_000);

  test(`a former leader that ${label} helps to replace the next silent leader`, async () => {
    const { devices, devices: [a, b, c], leader, done, ask, passTimeouts, show } = await replaceLeader(hookIn);
    const silent = devices['ABC'.indexOf(leader(b))]!;
    const other = [b, c].find(device => device !== silent)!;
    silent.online = false;
    // Each seat gives up on a leader only over work of its own.
    await ask(a, 'without the second leader, from A');
    await ask(other, 'without the second leader');
    await passTimeouts(4);
    console.log('AFTER_SECOND', show());
    const after = devices.map(device => device === silent ? 1 : 2);
    expect([a, other].map(done)).toEqual([after, after]);
  }, 60_000);
}

test('a resend marker of a seat that no longer leads is dropped and never sent to the leader', async () => {
  const { devices: [a, , c], replica, settle, ask, done, refusals } = await openCompany(365 * 24 * HOUR);
  await settle();
  expect(getEntityLeaderState(replica(c).state).activeValidatorId).toBe(a.signer);
  enqueueLocalMarkers(c.env, [proposeAccountsNowInput(replica(c), [`0x${'77'.repeat(32)}`])]);
  await ask(c, 'after the marker');
  await settle();
  expect(refusals).toEqual([]);
  expect(replica(c).mempool).toEqual([]);
  expect(done(a)).toEqual([0, 0, 1]);
}, 60_000);
