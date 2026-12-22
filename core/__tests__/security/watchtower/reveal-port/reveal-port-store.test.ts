import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { keccak256, toUtf8Bytes, Wallet } from 'ethers';

import { crossJDeadlines } from '../../../../extensions/cross-j/deadlines';
import { revealPortDeadline, type RevealPortOrder } from '../../../../extensions/cross-j/reveal-port';
import type { TowerAppointmentV1 } from '../../../../node/storage/recovery/bundle/types';
import { MAX_REVEAL_PORT_SECONDS, revealPortOrdersOf } from '../../../../node/watchtower/reveal-port';
import { createWatchtowerStore, type WatchtowerStore } from '../../../../node/watchtower/store';
import { toUnixMs } from '../../../../protocol/units';
import type { CrossJurisdictionPullLeg, CrossJurisdictionSwapRoute } from '../../../../types/cross-jurisdiction';
import { addr, entity, jref, makeJurisdiction, makeState } from '../../../helpers/cross-j';

const START = 1_800_000_000;
const TX = `0x${'7e'.repeat(32)}`;
/** A reveal wallet with money for any number of orders. */
const FUNDED = Infinity;
const ethereum = jref(makeJurisdiction('Ethereum', 1, '11', '12'));
const base = jref(makeJurisdiction('Base', 8453, '21', '22'));
const roots: string[] = [];
const stores: WatchtowerStore[] = [];

const order = (seed: string, sourceDeadline = START + 100): RevealPortOrder => ({
  fullHash: keccak256(toUtf8Bytes(`${seed}:full`)), partialRoot: keccak256(toUtf8Bytes(`${seed}:partial`)),
  sourceDeadline, source: ethereum, target: base,
});

const openStore = (clock: { seconds: number }, maxLookupKeys = 10): WatchtowerStore => {
  const root = mkdtempSync(join(tmpdir(), 'xln-reveal-port-store-'));
  roots.push(root);
  const store = createWatchtowerStore({ dbPath: join(root, 'db'), maxLookupKeys, now: () => clock.seconds * 1_000 });
  stores.push(store);
  return store;
};

const backup = (label: string): TowerAppointmentV1 => {
  const runtimeId = Wallet.createRandom().address.toLowerCase();
  const lookupKey = keccak256(toUtf8Bytes(label));
  return {
    type: 'tower_appointment', version: 1, towerMode: 'blind_backup', lookupKey, slot: 0,
    bundle: {
      version: 1, runtimeId, lookupKey, height: 1, createdAt: START * 1_000,
      bundleHash: keccak256(toUtf8Bytes(`bundle:${label}`)), iv: '0x1234', ciphertext: '0xabcd',
    },
    ownerProof: { runtimeId, signedAt: START * 1_000, signature: '0xdead' },
  };
};

afterEach(async () => {
  await Promise.all(stores.splice(0).map(store => store.close()));
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('orders kept by a tower', () => {
  test('are due for exactly the hour in which only the second registry still takes a reveal', async () => {
    const store = openStore({ seconds: START });
    const kept = order('window');
    await store.putRevealPort(kept, FUNDED);
    const dueAt = async (seconds: number) => (await store.listDueRevealPorts(seconds)).length;
    expect(await dueAt(kept.sourceDeadline)).toBe(0);
    expect(await dueAt(kept.sourceDeadline + 1)).toBe(1);
    expect(await dueAt(revealPortDeadline(kept))).toBe(1);
    expect(await dueAt(revealPortDeadline(kept) + 1)).toBe(0);
  });

  test('keep the broadcast already made when the wallet sends the same order again', async () => {
    const store = openStore({ seconds: START });
    const kept = order('again');
    const key = await store.putRevealPort(kept, FUNDED);
    await store.recordRevealPortTx(kept, TX);
    expect(await store.putRevealPort({ ...kept }, FUNDED)).toBe(key);
    expect(await store.listDueRevealPorts(kept.sourceDeadline + 1)).toEqual([{ order: kept, txHash: TX }]);
  });

  test('are covered only while the wallet can pay for all that wait on one network', async () => {
    const clock = { seconds: START };
    const store = openStore(clock);
    const [first, second] = [order('first'), order('second')];
    const unfunded = `TOWER_REVEAL_PORT_UNFUNDED:${base}`;
    await expect(store.putRevealPort(first, 0)).rejects.toThrow(unfunded);
    await store.putRevealPort(first, 1);
    await store.putRevealPort(first, 1);
    await expect(store.putRevealPort(second, 1)).rejects.toThrow(unfunded);
    await store.putRevealPort({ ...second, source: base, target: ethereum }, 1);
    await store.putRevealPort(second, 2);
    // The price of the network has doubled, so neither can rely on the tower any more.
    for (const kept of [first, second]) await expect(store.putRevealPort(kept, 1)).rejects.toThrow(unfunded);
    // One of them is paid, so its money is not needed again.
    await store.recordRevealPortTx(first, TX);
    await store.putRevealPort(first, 0);
    await store.putRevealPort(second, 1);
    expect((await store.listDueRevealPorts(START + 101)).length).toBe(3);
  });

  test('never take the place of a backup, and a full tower says so', async () => {
    const store = openStore({ seconds: START }, 1);
    await store.putRevealPort(order('first'), FUNDED);
    await expect(store.putRevealPort(order('second'), FUNDED)).rejects.toThrow('TOWER_GLOBAL_QUOTA_EXCEEDED');
    await store.upsertAppointment(backup('user'));
    await expect(store.upsertAppointment(backup('another user'))).rejects.toThrow('TOWER_GLOBAL_QUOTA_EXCEEDED');
  });

  test('are deleted once no registry would take the reveal, and free their place', async () => {
    const clock = { seconds: START };
    const store = openStore(clock, 1);
    const kept = order('expired');
    await store.putRevealPort(kept, FUNDED);
    clock.seconds = revealPortDeadline(kept);
    expect(await store.pruneExpired()).toEqual({ deleted: 0 });
    clock.seconds += 1;
    expect(await store.pruneExpired()).toEqual({ deleted: 1 });
    await expect(store.putRevealPort(kept, FUNDED)).rejects.toThrow('TOWER_REVEAL_PORT_EXPIRED');
    await store.putRevealPort(order('next', clock.seconds + 100), FUNDED);
  });
});

describe('the order a wallet sends for its swap', () => {
  const user = entity('5d');
  const pull = (pullId: string, deadline: number): CrossJurisdictionPullLeg => ({
    pullId, deadline, tokenId: 1, amount: 100n, signedAmount: 100n, fullHash: `0x${'AB'.repeat(32)}`, partialRoot: `0x${'22'.repeat(32)}`,
  });
  const route = (lifetimeSeconds = 86_400): CrossJurisdictionSwapRoute => {
    const expiresAt = (START + lifetimeSeconds) * 1_000;
    const deadlines = crossJDeadlines(toUnixMs(expiresAt));
    return {
      orderId: 'order', makerEntityId: entity('5b'), hubEntityId: entity('5a'),
      source: { jurisdiction: ethereum, entityId: entity('5b'), counterpartyEntityId: entity('5a'), tokenId: 1, amount: 100n },
      sourceDisputeConfig: { leftResponseSeconds: 10, rightResponseSeconds: 10 },
      target: { jurisdiction: base, entityId: entity('5e'), counterpartyEntityId: user, tokenId: 1, amount: 90n },
      targetDisputeConfig: { leftResponseSeconds: 10, rightResponseSeconds: 10 },
      sourcePull: pull('source', deadlines.source), targetPull: pull('target', deadlines.target),
      status: 'resting', createdAt: START * 1_000, updatedAt: START * 1_000, expiresAt,
    };
  };

  const holding = (entityId: string, swap: CrossJurisdictionSwapRoute) => {
    const state = makeState(entityId, addr('01'), makeJurisdiction('Base', 8453, '21', '22'));
    state.crossJurisdictionSwaps!.set(swap.orderId, swap);
    return { entityId, state };
  };

  test('names the ladder, both stacks and one deadline, and nothing about the user or the amount', () => {
    const swap = route();
    const spelledInCapitals = user.toUpperCase().replace('0X', '0x');
    const orders = revealPortOrdersOf([holding(entity('5b'), swap), holding(spelledInCapitals, swap), holding(user, swap)]);
    expect([...orders]).toEqual([[swap.orderId, {
      fullHash: `0x${'ab'.repeat(32)}`, partialRoot: `0x${'22'.repeat(32)}`,
      sourceDeadline: swap.sourcePull!.deadline, source: ethereum, target: base,
    }]]);
    expect(revealPortDeadline(orders.get(swap.orderId)!)).toBe(swap.targetPull!.deadline);
  });

  test('exists only for the user of an open swap that a tower can still look up', () => {
    const covered = (entityId: string, swap: CrossJurisdictionSwapRoute) => revealPortOrdersOf([holding(entityId, swap)]).size;
    const { targetPull: _unsigned, ...proposed } = route();
    expect(covered(user, route())).toBe(1);
    expect(covered(user, proposed)).toBe(0);
    expect(covered(entity('5b'), route())).toBe(0);
    expect(covered(entity('5e'), route())).toBe(0);
    expect(covered(user, { ...route(), status: 'settled' })).toBe(0);
    expect(covered(user, route(MAX_REVEAL_PORT_SECONDS))).toBe(0);
  });
});
