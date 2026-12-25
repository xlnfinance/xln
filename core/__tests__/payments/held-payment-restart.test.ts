import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, readdirSync, rmSync } from 'fs';
import { join } from 'path';

import { createTestEntityImportRuntimeTx } from '../../qa/entity-creation-fixture';
import { closeInfraDb, closeRuntimeDb, createEmptyEnv, enqueueRuntimeInput, loadEnvFromDB, processRuntime } from '../../runtime.ts';
import { deriveSignerAddressSync, deriveSignerKeySync, registerSignerKey } from '../../account/crypto';
import { deriveDelta } from '../../account/utils';
import { generateLazyEntityId } from '../../entity/factory';
import { createTestJReplica } from '../helpers/j-replica';
import { startRuntimeTraceForTesting } from '../../runtime/observability/runtime-trace';
import type { EntityTx } from '../../types/entity-tx';
import type { RuntimeReplica } from '../../runtime/types';

const DB_ROOT = process.env['XLN_DB_PATH'] || 'db-tmp/runtime';
const JURISDICTION = {
  name: 'held-payment-test',
  address: 'browservm://held-payment-test',
  depositoryAddress: '0x000000000000000000000000000000000000dEaD',
  entityRegistryAddress: '0x000000000000000000000000000000000000bEEF',
  chainId: 31337,
  blockTimeMs: 1_000,
  // Explicit test floor: fixtures sign short dispute windows.
  accountDisputeFloorSeconds: 10,
};

type Seat = { entityId: string; signerId: string };

let open: RuntimeReplica | undefined;
const close = async (): Promise<void> => {
  if (!open) return;
  await closeRuntimeDb(open);
  await closeInfraDb(open);
  open = undefined;
};
afterEach(async () => {
  const runtimeId = open?.runtimeId;
  await close();
  if (runtimeId) for (const name of readdirSync(DB_ROOT)) {
    if (name.startsWith(runtimeId)) rmSync(join(DB_ROOT, name), { recursive: true, force: true });
  }
});

/** Payer, hub and payee in one Runtime. The payer may send 1000 to the hub, the hub 1000 to the payee. */
const startNetwork = async (name: string) => {
  const seed = `held-payment ${process.pid} ${name}`;
  const runtimeId = deriveSignerAddressSync(seed, '1').toLowerCase();
  mkdirSync(DB_ROOT, { recursive: true });
  const env = createEmptyEnv(seed);
  open = env;
  Object.assign(env, { runtimeId, dbNamespace: runtimeId, quietRuntimeLogs: true });
  env.state.timestamp = 1_000;
  // No checkpoint: a restart repeats every frame.
  env.runtimeConfig = { ...env.runtimeConfig, storage: {
    ...env.runtimeConfig?.storage, snapshotPeriodFrames: 10_000, materializePeriodFrames: 10_000,
  } };
  env.infrastructure = { ...env.infrastructure, observeOnlineEntityIds: ids => new Set(ids) };
  env.activeJurisdiction = JURISDICTION.name;
  env.state.jReplicas.set(JURISDICTION.name, createTestJReplica({
    name: JURISDICTION.name, chainId: JURISDICTION.chainId, blockTimeMs: JURISDICTION.blockTimeMs,
    contracts: {
      depository: JURISDICTION.depositoryAddress, entityRegistry: JURISDICTION.entityRegistryAddress,
      account: '0x000000000000000000000000000000000000ac01', clauseEvaluator: '0x000000000000000000000000000000000000de17',
    },
  }));
  const [payer, hub, payee] = [1, 2, 3].map((index): Seat => {
    const signerId = deriveSignerAddressSync(seed, String(index));
    registerSignerKey(env, signerId, deriveSignerKeySync(seed, String(index)));
    return { signerId, entityId: generateLazyEntityId([signerId], 1n).toLowerCase() };
  }) as [Seat, Seat, Seat];
  enqueueRuntimeInput(env, {
    timestamp: env.state.timestamp,
    runtimeTxs: [payer, hub, payee].map(({ entityId, signerId }) => createTestEntityImportRuntimeTx(env, {
      entityId, signerId, data: { isProposer: true, config: {
        mode: 'proposer-based', threshold: 1n, validators: [signerId], shares: { [signerId]: 1n }, jurisdiction: JURISDICTION,
      } },
    })),
    entityInputs: [],
  });
  await processRuntime(env, []);

  const traces = [startRuntimeTraceForTesting(env)];
  /** What the payer is told about a payment that did not go. */
  const failures = () => traces.flatMap(({ snapshots }) => snapshots).flatMap(({ logs }) => logs ?? [])
    .filter(({ message }) => ['HtlcFailed', 'PaymentFailed', 'CommandRefused'].includes(message))
    .map(({ message, data }) => `${message}: ${String(data?.['reason'])}`);
  const step = (from: RuntimeReplica = env) => processRuntime(from, []);
  const settle = async (from: RuntimeReplica = env): Promise<void> => {
    for (let i = 0; i < 40; i += 1) await step(from);
  };
  const ask = async (from: Seat, ...entityTxs: EntityTx[]): Promise<void> => {
    enqueueRuntimeInput(env, { timestamp: env.state.timestamp, runtimeTxs: [], entityInputs: [{ ...from, entityTxs }] });
    await step();
  };
  const openTo = (to: Seat): EntityTx => ({ type: 'openAccount', data: {
    targetEntityId: to.entityId, creditAmount: 1_000n, tokenId: 1, disputeConfig: { leftResponseSeconds: 10, rightResponseSeconds: 10 },
  } });
  const setFee = (baseFee: bigint): EntityTx => ({ type: 'setHubConfig', data: { routingFeePPM: 0, baseFee } }) as EntityTx;
  await ask(hub, setFee(0n), openTo(payer));
  await settle();
  await ask(payee, openTo(hub));
  await settle();

  const replicaOf = (seat: Seat, from: RuntimeReplica = env) =>
    [...from.state.eReplicas.values()].find(({ entityId }) => entityId === seat.entityId)!;
  /** What the seat can still send to its peer. */
  const canSend = (seat: Seat, peer: Seat, from: RuntimeReplica = env): bigint =>
    deriveDelta(replicaOf(seat, from).state.accounts.get(peer.entityId)!.state.deltas.get(1)!, seat.entityId < peer.entityId).outCapacity;
  const restart = async (): Promise<RuntimeReplica> => {
    const facts = (from: RuntimeReplica) => [from.state.height, ...[payer, hub, payee].map(seat => {
      const { state, mempool } = replicaOf(seat, from);
      return [state.height, state.prevFrameHash, mempool];
    })];
    const before = facts(env);
    await close();
    const restored = (await loadEnvFromDB(runtimeId, seed))!;
    open = restored;
    traces.push(startRuntimeTraceForTesting(restored));
    restored.infrastructure = { ...restored.infrastructure, observeOnlineEntityIds: ids => new Set(ids) };
    expect(facts(restored)).toEqual(before);
    return restored;
  };
  // The Account is busy with this one until the hub answers.
  const payHub = (amount: bigint): EntityTx => ({ type: 'directPayment', data: {
    targetEntityId: hub.entityId, tokenId: 1, amount, route: [payer.entityId, hub.entityId], deliveryMode: 'direct',
  } });
  const payOverHub = (amount: bigint, maxSenderDebit: bigint): EntityTx => ({ type: 'htlcPayment', data: {
    targetEntityId: payee.entityId, tokenId: 1, amount, maxSenderDebit,
    route: [payer.entityId, hub.entityId, payee.entityId], deliveryMode: 'instant',
  } }) as EntityTx;
  return { payer, hub, payee, failures, step, settle, ask, setFee, replicaOf, canSend, restart, payHub, payOverHub };
};

describe('a payment over a hub behind a frame without an ACK', () => {
  test('a restart repeats the choice, although the hub asks less than the payer allows', async () => {
    const net = await startNetwork('ceiling above the quote');
    await net.ask(net.payer, net.payHub(600n));
    await net.ask(net.payer, net.payOverHub(300n, 450n));
    const restored = await net.restart();
    await net.settle(restored);
    expect(net.canSend(net.payer, net.hub, restored)).toBe(100n);
    expect(net.canSend(net.hub, net.payee, restored)).toBe(700n);
  }, 30_000);

  test('a restart repeats the choice, although the hub raised its fee in between', async () => {
    const net = await startNetwork('raised fee');
    await net.ask(net.hub, net.setFee(200n));
    await net.settle();
    await net.ask(net.payer, net.payHub(600n));
    await net.ask(net.payer, net.payOverHub(300n, 450n));
    const restored = await net.restart();
    await net.settle(restored);
    expect(net.failures()).toEqual(['CommandRefused: HTLC_PAYMENT_MAX_SENDER_DEBIT_EXCEEDED']);
    expect(net.canSend(net.payer, net.hub, restored)).toBe(400n);
    expect(net.canSend(net.hub, net.payee, restored)).toBe(1_000n);
  }, 30_000);

  test.each([
    [300n, 100n, []],
    [450n, 400n, ['HtlcFailed: Insufficient capacity: need 450, available 400']],
  ] as const)('a ceiling above all funds holds nothing: %p leaves %p', async (amount, left, failures) => {
    const net = await startNetwork(`no hold ${amount}`);
    await net.ask(net.payer, net.payHub(600n));
    await net.ask(net.payer, net.payOverHub(amount, 1_001n));
    const restored = await net.restart();
    await net.settle(restored);
    expect(net.failures()).toEqual([...failures]);
    expect(net.replicaOf(net.payer, restored).mempool).toEqual([]);
    expect(net.canSend(net.payer, net.hub, restored)).toBe(left);
    expect(net.canSend(net.hub, net.payee, restored)).toBe(left === 100n ? 700n : 1_000n);
  }, 30_000);
});
