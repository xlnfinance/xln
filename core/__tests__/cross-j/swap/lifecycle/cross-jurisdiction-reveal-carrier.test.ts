import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hexlify, Wallet } from 'ethers';

import { getSignerPrivateKey } from '../../../../account/crypto';
import type { JurisdictionConfig } from '../../../../entity/types';
import {
  buildCrossJurisdictionPullReveal,
  buildPreparedCrossJurisdictionRoute,
  deriveCrossJurisdictionPrivateSeed,
} from '../../../../extensions/cross-j';
import { crossJCarryAfter } from '../../../../extensions/cross-j/deadlines';
import type { JInput } from '../../../../jurisdiction/machine/input';
import { revealWitness } from '../../../../protocol/htlc/registry-slot';
import { createEmptyEnv } from '../../../../runtime';
import { attachLiveJAdapter, detachLiveJAdapter } from '../../../../runtime/j-submit/live-jadapters';
import { startJurisdictionWatchers, stopJurisdictionWatchersAndWait } from '../../../../runtime/loop/loop-watchers';
import { carryDueReveals } from '../../../../runtime/registration/reveal-carrier';
import type { RuntimeReplica } from '../../../../runtime/types';
import type { CrossJurisdictionSwapRoute } from '../../../../types/cross-jurisdiction';
import {
  chainTime, closeRevealChain, fund, paidRatio, registerReveal, startRevealChain, until, type RevealChain,
} from '../../../fixtures/jurisdiction/reveal-chains';
import {
  addReplica, entity, getTestAccountForWrite, installJurisdictions, makeState, registerTestSigner,
} from '../../../helpers/cross-j';

/**
 * In a dispute a hub may raise its Source ratio as often as it likes for one day. These are the ways it could try to
 * keep a user who is online from bringing the final one to the Target registry on the last day.
 */
const root = mkdtempSync(join(tmpdir(), 'xln-reveal-carrier-'));
let source: RevealChain;
let target: RevealChain;
let silent: RevealChain;

beforeAll(async () => {
  [source, target, silent] = await Promise.all([31_337, 31_338, 31_339].map(chainId => startRevealChain(chainId, root))) as [
    RevealChain, RevealChain, RevealChain,
  ];
}, 60_000);

afterAll(async () => {
  for (const chain of [source, target, silent]) if (chain) await closeRevealChain(chain);
  rmSync(root, { recursive: true, force: true });
});

const jurisdictionOf = ({ adapter: { chainId, addresses }, rpcUrl }: RevealChain): JurisdictionConfig => ({
  name: `Chain ${chainId}`, address: rpcUrl, chainId, blockTimeMs: 1_000,
  depositoryAddress: addresses.depository, entityRegistryAddress: addresses.entityRegistry,
});

/** An adapter serves one Runtime at a time, so the next one takes the chains over. */
let connected: RuntimeReplica | undefined;
const connect = (seed: string, timestamp: number): RuntimeReplica => {
  const env = createEmptyEnv(seed);
  env.quietRuntimeLogs = true;
  env.state.timestamp = timestamp;
  for (const chain of [source, target, silent]) {
    const jurisdiction = jurisdictionOf(chain);
    if (connected) detachLiveJAdapter(connected, jurisdiction.name, chain.adapter);
    installJurisdictions(env, jurisdiction);
    env.state.jReplicas.get(jurisdiction.name)!.watcherConfirmationDepth = 0;
    attachLiveJAdapter(env, jurisdiction.name, chain.adapter);
  }
  return connected = env;
};

/** A Runtime with one Entity on each chain. The hub's side exists only as what it writes to the Source registry. */
const makeUser = async (seed: string) => {
  const now = await chainTime(source, target, silent) * 1_000;
  const env = connect(seed, now);
  const signer = registerTestSigner(env, seed);
  await fund(target, signer);
  const payer = makeState(entity('01'), signer, jurisdictionOf(source), entity('02'));
  const payee = makeState(entity('04'), signer, jurisdictionOf(target), entity('03'));
  for (const state of [payer, payee]) addReplica(env, state, signer);
  /** The Target dispute runs since `now`, unless a test says otherwise. */
  const dispute = (disputeStartTimestamp?: number): void => {
    const account = getTestAccountForWrite(payee, entity('03'));
    if (disputeStartTimestamp === undefined) delete account.activeDispute;
    else account.activeDispute = { disputeStartTimestamp } as never;
  };
  dispute(now / 1_000);
  const lastRaise = crossJCarryAfter(now / 1_000) * 1_000 + 999;

  const openSwap = (orderId: string, on = source) => {
    const leg = { tokenId: 1, amount: 1_000n };
    const responses = { leftResponseSeconds: 10, rightResponseSeconds: 10 };
    const route: CrossJurisdictionSwapRoute = {
      ...buildPreparedCrossJurisdictionRoute({
        orderId, sourceSignerId: signer, targetSignerId: signer,
        sourceHubSignerId: entity('02'), targetHubSignerId: entity('03'),
        source: { ...leg, jurisdiction: on.stackId, entityId: payer.entityId, counterpartyEntityId: entity('02') },
        target: { ...leg, jurisdiction: target.stackId, entityId: entity('03'), counterpartyEntityId: payee.entityId },
        status: 'intent', createdAt: now, updatedAt: now,
      }, { runtimeSeed: seed, now }),
      status: 'resting',
    };
    const store = (change: Partial<CrossJurisdictionSwapRoute> = {}): void => {
      for (const state of [payer, payee]) state.crossJurisdictionSwaps!.set(orderId, { ...route, ...change });
    };
    store();
    const ladder = route.targetPull!;
    const revealOf = (fillRatio: number) =>
      buildCrossJurisdictionPullReveal(route, fillRatio, deriveCrossJurisdictionPrivateSeed(seed, route));
    return {
      route, ladder, revealOf, store,
      disclose: (fillRatio: number) => registerReveal(on, ladder, revealOf(fillRatio)),
      paid: () => paidRatio(target, ladder),
    };
  };
  return {
    env, signer, openSwap, dispute,
    /** The last moment before the carrier acts, and the first one at which it does. */
    lastRaise, due: lastRaise + 1,
    payer: new Wallet(hexlify(getSignerPrivateKey(env, signer)), target.provider),
    /** Another process with the same committed state and nothing else. */
    restart: () => {
      const next = connect(seed, now);
      registerTestSigner(next, seed);
      return Object.assign(next, { state: env.state });
    },
    transactions: (block: 'latest' | 'pending' = 'latest') => target.provider.getTransactionCount(signer, block),
    tried: (on = env) => [...on.infrastructure?.revealCarrier?.pauses.keys() ?? []],
  };
};

describe('a Runtime carries the reveals of its own users to the second chain', () => {
  test('three hundred small raises cost one transaction, and the last of them is what the user is paid by', async () => {
    const user = await makeUser('raises');
    const { ladder: { fullHash, partialRoot }, revealOf, disclose, paid } = user.openSwap('swap');
    await disclose(1);
    const { depository, signer } = source.adapter;
    const nonce = await source.provider.getTransactionCount(await signer.getAddress(), 'pending');
    const raise = (step: number) => depository.registerHashLadderReveal(
      { fullHash, partialRoot, witness: revealWitness(revealOf(0x1000 + step)) }, { nonce: nonce + step, gasLimit: 300_000 },
    );
    for (let sent = 0; sent < 300; sent += 50) await Promise.all(Array.from({ length: 50 }, (_, step) => raise(sent + step)));
    await until('every raise', async () =>
      await source.provider.getTransactionCount(await signer.getAddress(), 'latest') === nonce + 300);

    // The hub can still take another step, so nothing is paid for yet.
    await carryDueReveals(user.env, user.lastRaise);
    expect(user.tried()).toEqual([]);
    await carryDueReveals(user.env, user.due);
    expect(await paid()).toBe(0x1000 + 299);
    await carryDueReveals(user.env, user.due + 60_000);
    expect(await user.transactions()).toBe(1);
  }, 60_000);

  test('nothing has to be remembered: not after a restart, nor after a reorganization of the second chain', async () => {
    const user = await makeUser('restart');
    const { disclose, paid } = user.openSwap('swap');
    await disclose(0x4321);
    const before = await target.provider.send('evm_snapshot', []);
    await carryDueReveals(user.env, user.due);
    expect(await paid()).toBe(0x4321);
    await target.provider.send('evm_revert', [before]);
    expect(await paid()).toBe(0);
    await carryDueReveals(user.restart(), user.due);
    expect(await paid()).toBe(0x4321);
  });

  test('a lower reveal that the hub carries first does not stand in for the final one', async () => {
    const user = await makeUser('stranger');
    const { ladder, revealOf, disclose, store, paid } = user.openSwap('swap');
    await registerReveal(target, ladder, revealOf(0x1111));
    await disclose(0x8421);
    store({ targetRegistryFillRatio: 0x1111 });
    await carryDueReveals(user.env, user.due);
    expect(await paid()).toBe(0x8421);
  });

  test('a chain that is silent, or that this Runtime does not know, holds up only its own orders', async () => {
    const user = await makeUser('silent');
    const [stuck, unknown, quick] = [user.openSwap('stuck', silent), user.openSwap('unknown'), user.openSwap('quick')];
    const elsewhere = { ...unknown.route.source, jurisdiction: `stack:4040:0x${'40'.repeat(20)}` };
    unknown.store({ source: elsewhere });
    for (const swap of [stuck, quick]) await swap.disclose(0x7000);
    silent.process.kill('SIGSTOP');
    try {
      const pass = carryDueReveals(user.env, user.due);
      await until('quick order', async () => await quick.paid() === 0x7000, 5_000);
      expect(await stuck.paid()).toBe(0);
      silent.process.kill('SIGCONT');
      await pass;
    } finally {
      silent.process.kill('SIGCONT');
    }
    expect(await stuck.paid()).toBe(0x7000);
    expect(await user.transactions()).toBe(2);
    // The failed one waits for its next attempt like any other, and nothing else noticed it.
    expect(user.tried()).toHaveLength(3);
  });

  test('a batch of the user waits for one reveal, not for a whole row of them', async () => {
    const user = await makeUser('row');
    const swaps = ['one', 'two', 'three'].map(orderId => user.openSwap(orderId));
    for (const swap of swaps) await swap.disclose(0x2222);
    const { ladder, revealOf } = user.openSwap('own');
    await target.provider.send('evm_setAutomine', [false]);
    try {
      const pass = carryDueReveals(user.env, user.due);
      await until('first reveal', async () => await user.transactions('pending') === 1);
      const own = target.adapter.registerHashLadderReveal(getSignerPrivateKey(user.env, user.signer), {
        fullHash: ladder.fullHash, partialRoot: ladder.partialRoot, witness: revealWitness(revealOf(1)),
      });
      // The first reveal waits for its block, so everything else of this signer is in the row behind it by now.
      await Bun.sleep(500);
      await target.provider.send('evm_setAutomine', [true]);
      await target.provider.send('evm_mine', []);
      expect((await target.provider.getTransaction(await own))!.nonce).toBe(1);
      await pass;
    } finally {
      await target.provider.send('evm_setAutomine', [true]);
    }
    for (const swap of swaps) expect(await swap.paid()).toBe(0x2222);
  }, 30_000);

  test('a signed batch that no node has seen yet goes first', async () => {
    const user = await makeUser('batch');
    const { disclose, paid } = user.openSwap('swap');
    await disclose(0x4321);
    const rawTransaction = await user.payer.signTransaction(await user.payer.populateTransaction({ to: user.signer }));
    user.env.infrastructure!.pendingCommittedJOutbox = [{
      jurisdictionName: jurisdictionOf(target).name, jTxs: [{ type: 'batch', data: { runtimeSubmitAttempt: { rawTransaction } } }],
    }] as unknown as JInput[];
    await Promise.race([carryDueReveals(user.env, user.due), Bun.sleep(1_000)]);
    // Behind a missing nonce no node would count the reveal, and the next batch would be signed with the same one.
    expect(await target.provider.send('txpool_status', [])).toEqual({ pending: '0x0', queued: '0x0' });
    await (await target.provider.broadcastTransaction(rawTransaction)).wait();
    await carryDueReveals(user.env, user.due + 30_000);
    expect(await paid()).toBe(0x4321);
    expect(await user.transactions()).toBe(2);
  });

  test('no reveal is paid for behind a transaction that has no block yet, be it a batch or an earlier reveal', async () => {
    const user = await makeUser('pending');
    const { disclose, paid } = user.openSwap('swap');
    await disclose(0x4321);
    await target.provider.send('evm_setAutomine', [false]);
    try {
      await user.payer.sendTransaction({ to: user.signer });
      await Promise.race([carryDueReveals(user.env, user.due), Bun.sleep(1_000)]);
      expect(await user.transactions('pending')).toBe(1);
    } finally {
      await target.provider.send('evm_setAutomine', [true]);
      await target.provider.send('evm_mine', []);
    }
    await carryDueReveals(user.env, user.due + 30_000);
    expect(await paid()).toBe(0x4321);
    expect(await user.transactions()).toBe(2);
  });

  test('two routes that share one slot are one order', async () => {
    const user = await makeUser('twins');
    const { route, disclose, paid } = user.openSwap('swap');
    for (const { state } of user.env.state.eReplicas.values()) {
      state.crossJurisdictionSwaps!.set('twin', { ...route, orderId: 'twin' });
    }
    await disclose(0x0fff);
    await carryDueReveals(user.env, user.due);
    expect(await paid()).toBe(0x0fff);
    expect(user.tried()).toHaveLength(1);
    expect(await user.transactions()).toBe(1);
  });

  test('a swap that is over, or whose Account is in no dispute, is not even looked up', async () => {
    const user = await makeUser('over');
    const { store, disclose } = user.openSwap('swap');
    await disclose(0xffff);
    for (const status of ['settled', 'cancelled'] as const) {
      store({ status });
      await carryDueReveals(user.env, user.due);
    }
    store();
    user.dispute();
    await carryDueReveals(user.env, user.due);
    expect(user.tried()).toEqual([]);
    expect(await user.transactions()).toBe(0);
  });

  test('a running Runtime does it without being asked, and a stopped one does not', async () => {
    const user = await makeUser('running');
    const { disclose, paid } = user.openSwap('swap');
    await disclose(0x0abc);
    // Two days and a minute ago.
    user.dispute(Math.floor(Date.now() / 1_000) - crossJCarryAfter(0) - 60);
    startJurisdictionWatchers(user.env);
    try {
      await until('carried reveal', async () => await paid() === 0x0abc);
    } finally {
      await stopJurisdictionWatchersAndWait(user.env);
    }
    expect(user.env.infrastructure?.revealCarrier?.timer).toBeUndefined();
  });
});
