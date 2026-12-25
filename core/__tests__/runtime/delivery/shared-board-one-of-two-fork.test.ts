import { afterEach, expect, setSystemTime, test } from 'bun:test';
import * as xln from '../../../runtime';
import { createTestEntityImportRuntimeTx } from '../../../qa/entity-creation-fixture';
import { computeCanonicalEntityConsensusStateHash } from '../../../entity/consensus/state-root';
import { getEntityLeaderTimeoutMs } from '../../../entity/consensus/leader';
import { boardSyncInput, enqueuePeerReadyBoardSync } from '../../../runtime/delivery/topology/board-sync';
import { generateLazyEntityId } from '../../../entity/factory';
import { boardNetwork, closeDevices, connect, createDevice, type Device } from '../../helpers/consensus/board-devices';
import { createCompany, registeredEntityId } from '../../helpers/jurisdiction/board-activation';
import type { EntityTx } from '../../../types/entity-tx';

const importBoard = async (device: Device, validators: string[], threshold: bigint): Promise<string> => {
  const entityId = generateLazyEntityId(validators, threshold).toLowerCase();
  xln.enqueueRuntimeInput(device.env, {
    runtimeTxs: [createTestEntityImportRuntimeTx(device.env, {
      entityId,
      signerId: device.signer,
      data: {
        isProposer: validators[0] === device.signer,
        config: {
          mode: 'proposer-based',
          threshold,
          validators,
          shares: Object.fromEntries(validators.map(signer => [signer, 1n])),
          jurisdiction: { ...boardNetwork, blockTimeMs: 1_000 },
        },
      },
    })],
    entityInputs: validators.filter(seat => seat !== device.signer).map(seat => boardSyncInput(entityId, device.signer, seat)),
  });
  await xln.processRuntime(device.env, []);
  return entityId;
};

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

const expectSame = (devices: readonly Device[], entityId: string, height: number) => {
  const states = devices.map(device => replica(device, entityId).state);
  expect(states.map(state => state.height)).toEqual(devices.map(() => height));
  expect(new Set(states.map(state => state.prevFrameHash)).size).toBe(1);
  expect(new Set(states.map(computeCanonicalEntityConsensusStateHash)).size).toBe(1);
};

afterEach(async () => {
  setSystemTime();
  await closeDevices();
});

test('1-of-2 board holds instead of forking when a certified frame waits for local J-history', async () => {
  const company = createCompany('one-of-two-jwait', 1n, { A: 1n, B: 1n });
  const a = company.open("A");
  const b = company.open("B");
  try {
    // Advance A to J height 5 while B has not scanned block 5 yet.
    await company.observe(a, [], 5);
    const out = await company.command("A", company.chat("A", "advance with j5"));
    // Deliver everything except B so A finishes certifying its frame with block 5.
    const toB = out.filter(item => item.signerId.toLowerCase() === b.replica.signerId.toLowerCase());
    company.goOffline("B");
    const delivered = await company.deliver(out);
    const allToB = [...toB, ...delivered.allOutputs.filter(item => item.signerId.toLowerCase() === b.replica.signerId.toLowerCase())];
    const certifiedHeight = a.replica.state.height;
    const certifiedHash = a.replica.state.prevFrameHash;
    expect(b.replica.state.height).toBeLessThan(certifiedHeight);

    // B comes online and receives A's certified frame BEFORE scanning block 5.
    company.goOnline(b);
    await company.deliver(allToB);

    // B must hold (memberSync.signsFrom >= certifiedHeight) so pendingLeaderTimeout cannot fork certifiedHeight.
    expect(b.replica.memberSync?.signsFrom ?? 0).toBeGreaterThanOrEqual(certifiedHeight);
    if (b.replica.state.height === certifiedHeight) {
      expect(b.replica.state.prevFrameHash).toBe(certifiedHash);
    }

    // Even after advancing past the leader timeout, B must NOT fork certifiedHeight.
    b.env.state.timestamp += getEntityLeaderTimeoutMs(1) + 2_000;
    await company.askAll();
    if (b.replica.state.height === certifiedHeight) {
      expect(b.replica.state.prevFrameHash).toBe(certifiedHash);
    }

    // Once B scans block 5 and syncs, both converge to A's exact state.
    await company.observe(b, [], 5);
    await company.askAll();
    expect(b.replica.state.height).toBe(a.replica.state.height);
    expect(b.replica.state.prevFrameHash).toBe(a.replica.state.prevFrameHash);
  } finally {
    await xln.closeInfraDb(a.env);
    await xln.closeInfraDb(b.env);
  }
});

test('full-state catch-up prunes already-executed entityCommands from partner mempool', async () => {
  const now = 1_700_000_000_000;
  setSystemTime(now);
  const founder = createDevice('founder-prune');
  const partner = createDevice('partner-prune');
  const validators = [founder.signer, partner.signer];
  connect([founder, partner]);

  const entityId = await importBoard(founder, validators, 1n);
  await importBoard(partner, validators, 1n);
  await settle([founder, partner]);

  await propose(partner, entityId, 'already committed');
  partner.online = false;
  await settle([founder]);
  await propose(founder, entityId, 'second frame');
  await propose(founder, entityId, 'third frame');
  await settle([founder]);

  expect(replica(partner, entityId).mempool.some(tx => tx.type === 'entityCommand')).toBe(true);

  partner.online = true;
  enqueuePeerReadyBoardSync(partner.env, founder.env.runtimeId!, true);
  enqueuePeerReadyBoardSync(founder.env, partner.env.runtimeId!, true);
  await settle([founder, partner]);

  expect(replica(partner, entityId).mempool.filter(tx => tx.type === 'entityCommand')).toEqual([]);
  expectSame([founder, partner], entityId, replica(founder, entityId).state.height);
});
