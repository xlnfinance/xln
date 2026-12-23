import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { keccak256, toUtf8Bytes, Wallet } from 'ethers';

import { crossJDeadlines } from '../../../../extensions/cross-j/deadlines';
import { revealPortDeadline, revealPortOrderKey, type RevealPortOrder } from '../../../../extensions/cross-j/reveal-port';
import type { TowerAppointmentV1 } from '../../../../node/storage/recovery/bundle/types';
import { MAX_REVEAL_PORT_SECONDS, revealPortOrdersOf } from '../../../../node/watchtower/reveal-port';
import { createWatchtowerStore, type WatchtowerStore } from '../../../../node/watchtower/store';
import type { CrossJurisdictionPullLeg, CrossJurisdictionSwapRoute } from '../../../../types/cross-jurisdiction';
import { addr, entity, jref, makeJurisdiction, makeState } from '../../../helpers/cross-j';

const START = 1_800_000_000;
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
  const kept = async (store: WatchtowerStore, seconds = START): Promise<RevealPortOrder[]> =>
    (await store.listRevealPorts(seconds)).map(({ order }) => order);

  test('are listed until the second registry takes no reveal any more', async () => {
    const store = openStore({ seconds: START });
    const window = order('window');
    await store.putRevealPort(window, FUNDED);
    expect(await kept(store)).toEqual([window]);
    expect(await kept(store, revealPortDeadline(window))).toEqual([window]);
    expect(await kept(store, revealPortDeadline(window) + 1)).toEqual([]);
  });

  test('are covered only while the wallet can pay for them and for all accepted before them on one chain', async () => {
    const store = openStore({ seconds: START });
    const [first, second, elsewhere] = [order('first'), order('second'), { ...order('elsewhere'), source: base, target: ethereum }];
    const full = `TOWER_REVEAL_PORT_FULL:${base}`;
    await expect(store.putRevealPort(first, 0)).rejects.toThrow(full);
    const key = await store.putRevealPort(first, 1);
    await expect(store.putRevealPort(second, 1)).rejects.toThrow(full);
    await store.putRevealPort(elsewhere, 1);
    await store.putRevealPort(second, 2);
    // The price of the network has doubled. The one who came first can still rely on the tower.
    expect(await store.putRevealPort({ ...first }, 1)).toBe(key);
    await expect(store.putRevealPort(second, 1)).rejects.toThrow(full);
    // A sweep has seen the reveal of the first one on Target, so its money is free.
    await store.settleRevealPort(first, true);
    await store.putRevealPort(first, 0);
    await store.putRevealPort(second, 1);
    // The chain forgot that block.
    await store.settleRevealPort(first, false);
    await expect(store.putRevealPort(second, 1)).rejects.toThrow(full);
    expect(await kept(store)).toEqual([first, elsewhere, second]);
  });

  test('of two contracts on one chain share the money of one wallet', async () => {
    const store = openStore({ seconds: START });
    const second = { ...order('another contract'), target: jref(makeJurisdiction('Base', 8453, '31', '32')) };
    await store.putRevealPort(order('one contract'), 1);
    await expect(store.putRevealPort(second, 1)).rejects.toThrow('TOWER_REVEAL_PORT_FULL');
    await store.putRevealPort(second, 2);
  });

  test('keep the order of acceptance and the wallet its open transactions when the tower restarts', async () => {
    const clock = { seconds: START };
    const orders = Array.from({ length: 12 }, (_, index) => order(`restart ${index}`));
    const before = openStore(clock, 20);
    for (const next of orders) await before.putRevealPort(next, FUNDED);
    const sent = [7, 8].map(nonce => ({
      nonce, txHash: `0x${`${nonce}e`.repeat(32)}`, orderKey: revealPortOrderKey(orders[nonce]!),
    }));
    await before.keepSentReveals(8453, sent);
    await before.close();
    const after = createWatchtowerStore({ dbPath: before.dbPath, maxLookupKeys: 20, now: () => clock.seconds * 1_000 });
    stores.push(after);
    await after.putRevealPort(order('the last one'), FUNDED);
    expect(await kept(after)).toEqual([...orders, order('the last one')]);
    expect(await after.listSentReveals(8453)).toEqual(sent);
    expect(await after.listSentReveals(1)).toEqual([]);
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
    const expired = order('expired');
    await store.putRevealPort(expired, FUNDED);
    clock.seconds = revealPortDeadline(expired);
    expect(await store.pruneExpired()).toEqual({ deleted: 0 });
    clock.seconds += 1;
    expect(await store.pruneExpired()).toEqual({ deleted: 1 });
    await expect(store.putRevealPort(expired, FUNDED)).rejects.toThrow('TOWER_REVEAL_PORT_EXPIRED');
    await store.putRevealPort(order('next', clock.seconds + 100), FUNDED);
  });
});

describe('the order a wallet sends for its swap', () => {
  const user = entity('5d');
  const pull = (pullId: string, deadline: number): CrossJurisdictionPullLeg => ({
    pullId, deadline, tokenId: 1, amount: 100n, signedAmount: 100n, fullHash: `0x${'AB'.repeat(32)}`, partialRoot: `0x${'22'.repeat(32)}`,
  });
  const route = (createdSeconds = START): CrossJurisdictionSwapRoute => {
    const createdAt = createdSeconds * 1_000;
    const deadlines = crossJDeadlines({ createdAt });
    return {
      orderId: 'order',
      source: { jurisdiction: ethereum, entityId: entity('5b'), counterpartyEntityId: entity('5a'), tokenId: 1, amount: 100n },
      target: { jurisdiction: base, entityId: entity('5e'), counterpartyEntityId: user, tokenId: 1, amount: 90n },
      sourcePull: pull('source', deadlines.source), targetPull: pull('target', deadlines.target),
      status: 'resting', createdAt, updatedAt: createdAt,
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
    // Moving creation and both deadlines together never changes the coverage interval.
    expect(covered(user, route(START + MAX_REVEAL_PORT_SECONDS))).toBe(1);
    const atLimit = START + MAX_REVEAL_PORT_SECONDS;
    const withDeadline = (sourceDeadline: number) => ({
      ...route(),
      sourcePull: pull('source', sourceDeadline),
      targetPull: pull('target', revealPortDeadline({ sourceDeadline })),
    });
    expect(covered(user, withDeadline(atLimit))).toBe(1);
    expect(covered(user, withDeadline(atLimit + 1))).toBe(0);
  });
});
