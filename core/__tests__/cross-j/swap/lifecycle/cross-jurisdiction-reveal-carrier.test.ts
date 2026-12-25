import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { dataSlice, hexlify, id, Wallet } from 'ethers';

import { clearSignerKeys, getSignerPrivateKey } from '../../../../account/crypto';
import { applyEntityTx } from '../../../../entity/tx/apply';
import {
  buildCrossJurisdictionPullReveal,
  buildPreparedCrossJurisdictionRoute,
  cloneCrossJurisdictionRoute,
  deriveCrossJurisdictionPrivateSeed,
} from '../../../../extensions/cross-j';
import { crossJCarryAfter, crossJPullWindowEnd, MAX_CLOCK_SKEW_SECONDS } from '../../../../extensions/cross-j/deadlines';
import { createEmptyBatch, type HashLadderRegistration } from '../../../../jurisdiction/machine/batch';
import { HASH_LADDER_REVEAL_GAS_FLOOR } from '../../../../jurisdiction/adapter/rpc-public';
import { createTronRevealSlotReader } from '../../../../jurisdiction/adapter/rpc/wallet/tron-wallet-snapshot';
import type { JInput } from '../../../../jurisdiction/machine/input';
import { buildAccountProofBody } from '../../../../protocol/dispute/proof-builder';
import { ladderHashForPull, revealWitness } from '../../../../protocol/htlc/registry-slot';
import { createEmptyEnv } from '../../../../runtime';
import { submitRuntimeJOutbox } from '../../../../runtime/j-submit/j-submit';
import { buildJSubmitAttemptId } from '../../../../runtime/j-submit/j-submit-state';
import { attachLiveJAdapter, detachLiveJAdapter } from '../../../../runtime/j-submit/live-jadapters';
import { startJurisdictionWatchers, stopJurisdictionWatchersAndWait } from '../../../../runtime/loop/loop-watchers';
import { createDueScheduledWakeInputs, refreshScheduledWakeIndex } from '../../../../runtime/mempool/scheduled-wake';
import { assertEndMayBeAsked, carryDueReveals, listAwaitedEnds, listFailedReveals } from '../../../../runtime/registration/reveal-carrier';
import type { RuntimeReplica, RuntimeTx } from '../../../../runtime/types';
import type { CrossJurisdictionSwapRoute } from '../../../../types/cross-jurisdiction';
import type { EntityTx } from '../../../../types/entity-tx';
import type { JurisdictionEvent } from '../../../../types/jurisdiction-events';
import {
  chainTime, closeRevealChain, fund, jurisdictionOf, paidRatio, registerReveal, startRevealChain, until, type RevealChain,
} from '../../../fixtures/jurisdiction/reveal-chains';
import {
  addr, addReplica, entity, getTestAccountForWrite, installJurisdictions, makeState, putTestCrossPull, registerTestSigner, secret,
} from '../../../helpers/cross-j';
import { safeParse, safeStringify } from '../../../../protocol/serialization';
import awaitedReveals from '../../../../../rscore/fixtures/dispute-end-awaits-reveal-v1.json';
import { applyJEventRange } from '../../../helpers/j-history';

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
  const lastRaise = (crossJCarryAfter(now / 1_000) + MAX_CLOCK_SKEW_SECONDS) * 1_000 + 999;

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
    /** What the wallet shows of the reveals that did not arrive. */
    failed: () => listFailedReveals(env, payee),
    deadline: crossJPullWindowEnd(false, now / 1_000) * 1_000,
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

/** What a Runtime answers after the first chain is over, when it is told to send the end of this dispute. */
const endDispute = async (
  env: RuntimeReplica, signerId: string, entityId: string, counterentity: string, chain: RevealChain,
  { rawTransaction, clauses = true, early = false }: { rawTransaction?: string; clauses?: boolean; early?: boolean } = {},
): Promise<string> => {
  const { timestamp } = env.state;
  if (!early) env.state.timestamp = (crossJCarryAfter(timestamp / 1_000) + MAX_CLOCK_SKEW_SECONDS) * 1_000 + 1_000;
  const { name } = jurisdictionOf(chain);
  const answers: RuntimeTx[] = [];
  const attempt = { batchHash: secret('e1'), entityNonce: 1, batchGeneration: 1 };
  const attemptId = buildJSubmitAttemptId({ ...attempt, jurisdictionName: name, entityId, signerId, attemptNumber: 1 });
  const jTxs = [{ type: 'batch', entityId, timestamp: env.state.timestamp, data: {
    batch: { ...createEmptyBatch(), disputeFinalizations: [{ counterentity, finalProofbody: { transformers: clauses ? [{}] : [] } }] },
    ...attempt, encodedBatch: '0x12', hankoSignature: '0x12', signerId, batchSize: 1,
    runtimeSubmitAttempt: { attemptId, attemptNumber: 1, attemptedAt: env.state.timestamp, batchGeneration: 1,
      ...(rawTransaction ? { rawTransaction } : {}) },
  } }];
  for (const { entityId: id, state } of env.state.eReplicas.values()) {
    if (id === entityId) state.jBatchState = { broadcastCount: 1, sentBatch: attempt } as never;
  }
  await submitRuntimeJOutbox(env, [{ jurisdictionName: name, jTxs }] as unknown as JInput[], {
    enqueueRuntimeInputs: (_env, _inputs, runtimeTxs) => answers.push(...runtimeTxs ?? []),
  });
  await until('the answer', async () => answers.length > 0);
  env.state.timestamp = timestamp;
  const [answer] = answers;
  if (answer?.type !== 'recordJSubmitResult') throw new Error(`UNEXPECTED_ANSWER:${answer?.type}`);
  return `${answer.data.outcome}:${answer.data.message}`;
};
/** The hub of the second leg on the same Runtime, in the same dispute. */
const addHub = (env: RuntimeReplica, route: CrossJurisdictionSwapRoute, signer: string): void => {
  const hub = makeState(entity('03'), signer, jurisdictionOf(target), entity('04'));
  hub.crossJurisdictionSwaps!.set(route.orderId, cloneCrossJurisdictionRoute(route));
  getTestAccountForWrite(hub, entity('04')).activeDispute = { disputeStartTimestamp: env.state.timestamp / 1_000 } as never;
  addReplica(env, hub, signer);
};
const awaited: { depth: number; rows: Array<{
  name: string; side: string; source: number; target: number; waits: boolean; confirmations?: number;
  looked?: boolean; sourceSilent?: boolean; sourceBehind?: boolean; proofBroken?: boolean; clauses?: boolean;
  earlierDispute?: boolean; early?: boolean; targetSilent?: boolean; sourceBalanced?: boolean; sourcePatchy?: boolean; copies?: number;
  then?: number; broken?: number; stale?: string;
}>; asks: Array<{ name: string; refused: boolean; tx: unknown }> } = awaitedReveals;
const WAITS = 'transientFailure:DISPUTE_FINALIZATION_AWAITING_OWN_REVEAL';
/** The first chain has a block of that time, and then the carrier looks. */
const lookAt = async (env: RuntimeReplica, at: number, from = source): Promise<void> => {
  const second = Math.floor(at / 1_000) + 1;
  if ((await from.provider.getBlock('latest'))!.timestamp < second) {
    await from.provider.send('evm_setNextBlockTimestamp', [second]);
    await from.provider.send('evm_mine', []);
  }
  await carryDueReveals(env, at);
};

describe('the end of a Target dispute never overtakes the fill that pays this user', () => {
  test('it leaves only after every fill of that dispute stands in a final block', async () => {
    const user = await makeUser('end');
    const swaps = ['one', 'two'].map(orderId => user.openSwap(orderId));
    for (const swap of swaps) await swap.disclose(0x2222);
    const end = (env = user.env, raw?: string) => endDispute(env, user.signer, entity('04'), entity('03'), target, raw ? { rawTransaction: raw } : {});
    expect(await end()).toStartWith(WAITS);

    const depth = target.adapter.getFinalityDepth!;
    target.adapter.getFinalityDepth = () => 3;
    try {
      await lookAt(user.env, user.due);
      for (const swap of swaps) expect(await swap.paid()).toBe(0x2222);
      // Both are paid out if this block stays. It may still go.
      await lookAt(user.env, user.due + 30_000);
      expect(await end()).toStartWith(WAITS);
      await target.provider.send('evm_mine', []);
      await target.provider.send('evm_mine', []);
      await target.provider.send('evm_mine', []);
      expect(await end()).toStartWith(WAITS);
      await lookAt(user.env, user.due + 60_000);
    } finally {
      target.adapter.getFinalityDepth = depth;
    }
    expect(await end()).not.toContain('AWAITING_OWN_REVEAL');

    // Another process remembers nothing: a signed batch waits there too, until the chain was read once.
    const raw = await user.payer.signTransaction(await user.payer.populateTransaction({ to: user.signer }));
    const restarted = user.restart();
    expect(await end(restarted, raw)).toStartWith(WAITS);
    await lookAt(restarted, user.due + 90_000);
    expect(await end(restarted, raw)).not.toContain('AWAITING_OWN_REVEAL');
  });

  test('it waits while the first chain is silent, and says for which swap and network', async () => {
    const user = await makeUser('end-silent');
    user.openSwap('swap', silent);
    silent.process.kill('SIGSTOP');
    try {
      await Promise.race([carryDueReveals(user.env, user.due), Bun.sleep(300)]);
      const answer = await endDispute(user.env, user.signer, entity('04'), entity('03'), target);
      expect(answer).toStartWith(WAITS);
      expect(answer).toContain('swap');
      expect(answer).toContain(silent.stackId);
    } finally {
      silent.process.kill('SIGCONT');
    }
  });

  test('a node that never gives the final block holds back only the end, and the dispute says so', async () => {
    const user = await makeUser('end-unread');
    const { disclose, paid } = user.openSwap('swap');
    await disclose(8_738);
    const { provider } = source.adapter;
    const { getBlock } = provider;
    const wait = globalThis.setTimeout;
    const ends = () => [...user.env.state.eReplicas.values()].flatMap(replica => listAwaitedEnds(user.env, replica, user.due));
    let unanswered = false;
    provider.getBlock = async () => {
      unanswered = true;
      return new Promise(() => undefined);
    };
    // This read is given up at once. The others keep their ten seconds, however busy this machine is.
    globalThis.setTimeout = ((run: () => void, ms?: number) => {
      const soon = unanswered && ms === 10_000;
      if (soon) unanswered = false;
      return wait(run, soon ? 0 : ms);
    }) as typeof setTimeout;
    try {
      await carryDueReveals(user.env, user.due);
      expect(await paid()).toBe(8_738);
      expect(user.failed()).toEqual([]);
      expect(ends()).toEqual([{ hubId: entity('03'), message: expect.stringContaining('DISPUTE_FINALIZATION_AWAITING_OWN_REVEAL:swap'),
        unread: expect.stringContaining('REVEAL_CARRIER_FINAL_BLOCK_UNREAD:REVEAL_CARRIER_NO_ANSWER_IN_TIME') }]);
    } finally {
      provider.getBlock = getBlock;
      globalThis.setTimeout = wait;
    }
    await lookAt(user.env, user.due + 30_000);
    expect(ends()).toEqual([]);
  });

  test('neither the side that pays there nor an end on the first chain waits', async () => {
    const user = await makeUser('end-free');
    const { disclose, route } = user.openSwap('swap');
    await disclose(0x2222);
    // The hub pays by this fill. If it waited for the copy, a user who never copies would hold its dispute open for ever.
    addHub(user.env, route, user.signer);
    expect(await endDispute(user.env, user.signer, entity('03'), entity('04'), target)).not.toContain('AWAITING_OWN_REVEAL');
    // On the first chain the ratio counts by its time, so waiting there would change nothing.
    expect(await endDispute(user.env, user.signer, entity('01'), entity('02'), source)).not.toContain('AWAITING_OWN_REVEAL');
    expect(await endDispute(user.env, user.signer, entity('04'), entity('03'), target)).toStartWith(WAITS);
  });

  // Only the copy needs the key. The machine that has it sends the end, and the same check runs there.
  test('a Runtime without the key of the signer copies nothing, and sees when somebody else has done it', async () => {
    const user = await makeUser('end-keyless');
    const { disclose, ladder, revealOf, paid } = user.openSwap('swap');
    await disclose(0x2222);
    clearSignerKeys(user.env);
    user.env.runtimeId = user.signer;
    const end = () => endDispute(user.env, user.signer, entity('04'), entity('03'), target);
    await lookAt(user.env, user.due);
    expect([await paid(), user.failed()]).toEqual([0, []]);
    expect(await end()).toStartWith(WAITS);
    await registerReveal(target, ladder, revealOf(0x2222));
    await lookAt(user.env, user.due + 30_000);
    expect(await end()).not.toContain('AWAITING_OWN_REVEAL');
  });

  // The clock of this machine says nothing about what the node of the first chain has seen. A node that is days behind
  // answers zero, and the fill of the hub is in a block that it does not have yet.
  test('a first chain that has not reached the end of its window decides nothing', async () => {
    const user = await makeUser('end-behind');
    const { disclose, paid } = user.openSwap('swap');
    const end = () => endDispute(user.env, user.signer, entity('04'), entity('03'), target);
    await carryDueReveals(user.env, user.due);
    expect(await end()).toStartWith(WAITS);
    await disclose(0x2222);
    await lookAt(user.env, user.due + 30_000);
    expect(await paid()).toBe(0x2222);
    await lookAt(user.env, user.due + 60_000);
    expect(await end()).not.toContain('AWAITING_OWN_REVEAL');
  });

  // What was read after the window is a fact: a later raise pays the hub nothing on the first chain
  // (HashLadderRegistry.test.ts), and a slot never falls. So no silence and no later raise takes it back.
  test('what stood after the window stays, whatever the first chain does later', async () => {
    const user = await makeUser('end-fact');
    const { disclose } = user.openSwap('swap');
    const end = () => endDispute(user.env, user.signer, entity('04'), entity('03'), target);
    await lookAt(user.env, user.due);
    expect(await end()).not.toContain('AWAITING_OWN_REVEAL');
    await disclose(0x2222);
    detachLiveJAdapter(user.env, jurisdictionOf(source).name, source.adapter);
    await carryDueReveals(user.env, user.due + 30_000);
    expect(user.failed()).toHaveLength(1);
    expect(await end()).not.toContain('AWAITING_OWN_REVEAL');
  });

  // An Entity has one batch in flight, and an answer in another dispute has a deadline of its own.
  test('the end is not even asked for before, so no batch waits and an answer elsewhere leaves in time', async () => {
    const user = await makeUser('end-queue');
    const { disclose } = user.openSwap('swap');
    await disclose(0x2222);
    const hook = `dispute-deadline:${entity('03')}`;
    const payee = [...user.env.state.eReplicas.values()].find(({ entityId }) => entityId === entity('04'))!;
    const dueAt = user.env.state.timestamp;
    payee.state.crontabState = {
      tasks: new Map(), hooks: new Map([[hook, { id: hook, triggerAt: dueAt, type: 'dispute_deadline', data: { accountId: entity('03') } }]]),
    } as never;
    const jobs = (at: number) => {
      refreshScheduledWakeIndex(user.env);
      const [wake] = createDueScheduledWakeInputs(user.env, at).filter(({ entityId }) => entityId === entity('04'));
      const tx = wake?.entityTxs?.[0];
      return tx?.type === 'scheduledWake' ? tx.data.jobs.map(({ id }) => id) : [];
    };
    const refused = (at: number) => awaited.asks.filter(({ tx }) => {
      const asked = safeParse(safeStringify(tx).replaceAll('$hub', entity('03'))) as EntityTx;
      try {
        assertEndMayBeAsked(user.env, entity('04'), [asked], at);
        return false;
      } catch (error) {
        expect(String(error)).toContain('DISPUTE_FINALIZATION_AWAITING_OWN_REVEAL');
        return true;
      }
    });
    // Until the first chain is over the hook has its own work: a state without swaps may close at once.
    expect(jobs(user.lastRaise)).toEqual([hook]);
    expect(jobs(user.due)).toEqual([`${hook}${awaitedReveals.heldJobSuffix}`]);
    expect(refused(user.due)).toEqual(awaited.asks.filter(ask => ask.refused));
    await lookAt(user.env, user.due);
    await lookAt(user.env, user.due + 30_000);
    expect(jobs(user.due + 30_000)).toEqual([hook]);
    expect(refused(user.due + 30_000)).toEqual([]);
  });

  /** The chain answers like TRON: a call from the pending state, and the solidity node from the blocks. */
  const asTron = ({ adapter, provider, rpcUrl }: RevealChain, unsolid: { blocks: number; behind?: number; moves?: boolean; split?: boolean }) => {
    const { getCurrentBlockNumber } = adapter;
    adapter.getCurrentBlockNumber = async () => await provider.getBlockNumber() - unsolid.blocks;
    const solidity = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
      expect(new URL(request.url).pathname).toBe('/walletsolidity/triggerconstantcontract');
      const call = await request.json() as { contract_address: string; function_selector: string; parameter: string };
      // Another node behind the same address can answer from an older block. The answer names its block.
      const isBlock = call.function_selector.startsWith('hashLadderRevealBlock');
      const { number, hash } = (await provider.getBlock(await adapter.getCurrentBlockNumber!() - (unsolid.behind ?? 0) - (unsolid.split && isBlock ? 1 : 0)))!;
      const word = await provider.call({ to: `0x${call.contract_address.slice(2)}`, data: id(call.function_selector).slice(0, 10) + call.parameter, blockTag: number });
      const later = unsolid.moves && isBlock ? 1n : 0n;
      return Response.json({ result: { result: true }, constant_result: [(BigInt(word) + later).toString(16).padStart(64, '0')],
        transaction: { raw_data: { ref_block_bytes: (number & 0xffff).toString(16).padStart(4, '0'), ref_block_hash: hash!.slice(18, 34) } } });
    } });
    const { depository } = adapter;
    const getter = Object.getOwnPropertyDescriptor(adapter, 'depository')!;
    const runner = { provider, call: (tx: object) => provider.call({ ...tx, blockTag: 'pending' }) } as never;
    Object.defineProperty(adapter, 'depository', { configurable: true, value: depository.connect(runner) });
    const host = `http://127.0.0.1:${solidity.port}`;
    adapter.readSolidRevealSlot = createTronRevealSlotReader(
      { mode: 'tron', chainId: adapter.chainId, rpcUrl, tronSolidityHost: host }, () => adapter.addresses.depository);
    return async () => {
      Object.defineProperty(adapter, 'depository', getter);
      delete adapter.readSolidRevealSlot;
      adapter.getCurrentBlockNumber = getCurrentBlockNumber!;
      await solidity.stop(true);
    };
  };

  test('the least gas of a reveal pays for the most expensive one', async () => {
    const { ladder: { fullHash, partialRoot }, revealOf } = (await makeUser('gas')).openSwap('swap');
    const needed = await target.adapter.depository.registerHashLadderReveal.estimateGas(
      { fullHash, partialRoot, witness: revealWitness(revealOf(0xfffe)) });
    expect(needed).toBeLessThan(HASH_LADDER_REVEAL_GAS_FLOOR);
    expect(HASH_LADDER_REVEAL_GAS_FLOOR).toBe(BigInt(awaitedReveals.revealGasFloor));
  });

  // A pending reveal can expire, and whoever shows it pays nothing. So it neither replaces our copy nor hides a block.
  test('a reveal that TRON only holds as pending changes nothing, on the second chain or on the first', async () => {
    for (const tron of [target, source]) {
      const user = await makeUser(`end-pending-${tron.adapter.chainId}`);
      const { disclose, paid, ladder, revealOf } = user.openSwap('swap');
      const end = () => endDispute(user.env, user.signer, entity('04'), entity('03'), target);
      await disclose(0x2222);
      const second = Math.floor(user.lastRaise / 1_000) + 1;
      if ((await source.provider.getBlock('latest'))!.timestamp < second) {
        await source.provider.send('evm_setNextBlockTimestamp', [second]);
        await source.provider.send('evm_mine', []);
      }
      const { provider } = tron;
      const rival = Wallet.createRandom(provider);
      await fund(tron, rival.address);
      const contract = tron.adapter.depository.connect(rival);
      const unsolid = { blocks: 0 };
      const restore = asTron(tron, unsolid);
      const show = async (ratio: number) => {
        await provider.send('evm_setAutomine', [false]);
        const { hash } = await contract.registerHashLadderReveal(
          { fullHash: ladder.fullHash, partialRoot: ladder.partialRoot, witness: revealWitness(revealOf(ratio)) }, { gasLimit: 500_000 });
        expect(await paidRatio(tron, ladder)).toBe(ratio);
        return () => provider.send('anvil_dropTransaction', [hash]);
      };
      const mine = async () => {
        await provider.send('evm_setAutomine', [true]);
        await provider.send('evm_mine', []);
      };
      try {
        if (tron === target) {
          const drop = await show(0x2222);
          const copying = carryDueReveals(user.env, user.due);
          await until('an own copy', async () => await user.transactions('pending') === 1);
          expect(await end()).toStartWith(WAITS);
          await drop();
          await mine();
          await copying;
          expect(await paid()).toBe(0x2222);
          // The block of the copy is not solid yet, so the solidity node does not show it. It is not paid for again.
          unsolid.blocks = await provider.getBlockNumber() + 1 - Number(await contract.hashLadderRevealBlock(ladderHashForPull(ladder)));
          await Promise.race([carryDueReveals(user.env, user.due + 30_000), Bun.sleep(3_000)]);
          expect(await user.transactions('pending')).toBe(1);
          expect(await end()).toStartWith(WAITS);
          unsolid.blocks = 0;
          await show(0x3333);
          await carryDueReveals(user.env, user.due + 60_000);
          expect(await user.transactions('pending')).toBe(1);
        } else {
          await show(0x3333);
          await carryDueReveals(user.env, user.due);
          expect(await paid()).toBe(0x2222);
          await carryDueReveals(user.env, user.due + 30_000);
        }
        expect(user.failed()).toEqual([]);
        expect(await end()).not.toContain('AWAITING_OWN_REVEAL');
      } finally {
        await mine();
        await restore();
      }
    }
  });

  for (const row of awaitedReveals.tron) test(`shared with Rust, TRON: ${row.name}`, async () => {
    const user = await makeUser(`end-tron-${row.name}`);
    const { ladder, revealOf, disclose } = user.openSwap('swap');
    await disclose(row.source);
    if (row.target) await registerReveal(target, ladder, revealOf(row.target));
    // Neither the raise nor the block after the window is solid on the first chain.
    const restore = [
      asTron(source, { blocks: row.sourceUnsolid ? 2 : 0, behind: row.sourceBalanced ? 2 : 0 }),
      asTron(target, { blocks: 0, moves: row.targetMoves === true, split: row.targetSplit === true }),
    ];
    try {
      await lookAt(user.env, user.due);
      const answer = await endDispute(user.env, user.signer, entity('04'), entity('03'), target);
      expect([answer.startsWith(WAITS), await user.transactions(), user.failed()]).toEqual([row.waits, 0, []]);
    } finally {
      for (const undo of restore) await undo();
    }
  });

  for (const row of awaited.rows) test(`shared with Rust: ${row.name}`, async () => {
    const user = await makeUser(`end-${row.name}`);
    const from = row.sourceSilent ? silent : source;
    const { route, ladder, revealOf, disclose } = user.openSwap('swap', from);
    if (row.earlierDispute) {
      const start = user.env.state.timestamp / 1_000;
      user.dispute(start - 100);
      await lookAt(user.env, user.due - 50_000);
      user.dispute(start);
    }
    const empty = await source.provider.getBlockNumber();
    if (row.source) await disclose(row.source);
    const { getFinalityDepth: sourceDepth } = source.adapter;
    let last = await source.provider.getBlockNumber();
    if (row.then) {
      // Only the first raise is in a final block, and that block is after the window.
      await source.provider.send('evm_setNextBlockTimestamp', [Math.floor(user.due / 1_000) + 1]);
      await source.provider.send('evm_mine', []);
      last = await source.provider.getBlockNumber() + 1;
      await disclose(row.then);
      source.adapter.getFinalityDepth = () => 1;
    }
    if (row.target) await registerReveal(target, ladder, revealOf(row.target));
    for (let block = 0; block < (row.confirmations ?? 0); block++) await target.provider.send('evm_mine', []);
    const { getFinalityDepth } = target.adapter;
    const depository = Object.getOwnPropertyDescriptor(source.adapter, 'depository')!;
    const { provider } = source.adapter;
    const { getLogs, getBlock } = provider;
    let questions = 0;
    target.adapter.getFinalityDepth = () => awaited.depth;
    if (row.proofBroken) provider.getLogs = async filter => (await getLogs.call(provider, filter)).map(log =>
      ({ ...log, data: `${log.data.slice(0, -2)}${log.data.endsWith('00') ? '01' : '00'}` }) as never);
    // The proof of one raise is broken, and one read of the newest state comes from a node that does not have the last raise.
    if (row.broken) provider.getLogs = async filter => (await getLogs.call(provider, filter)).map(log =>
      BigInt(dataSlice(log.data, 32, 64)) === BigInt(row.broken!) ? { ...log, blockNumber: log.blockNumber, data: `${log.data.slice(0, -2)}${log.data.endsWith('00') ? '01' : '00'}` } as never : log);
    if (row.stale) Object.defineProperty(source.adapter, 'depository', { configurable: true, value: source.adapter.depository.connect({ provider, call: (tx: { blockTag?: unknown; data: string }) =>
      provider.call({ ...tx, blockTag: tx.blockTag === 'latest' && tx.data.startsWith(id(row.stale === 'block' ? 'hashLadderRevealBlock(bytes32)' : 'hashLadderReveals(bytes32,uint256)').slice(0, 10)) ? last - 1 : tx.blockTag } as never) } as never) });
    if (row.sourceSilent) silent.process.kill('SIGSTOP');
    // A call that names no block may reach a node that knows nothing yet.
    if (row.sourceBalanced) Object.defineProperty(source.adapter, 'depository', { configurable: true, value: source.adapter.depository.connect(
      { provider, call: (tx: { blockTag?: unknown }) => provider.call({ ...tx, blockTag: tx.blockTag ?? empty } as never) } as never) });
    if (row.sourcePatchy) provider.getBlock = async block => typeof block === 'number' && questions++ % 2 === 0 ? null : getBlock.call(provider, block);
    if (row.targetSilent) target.adapter.readSolidRevealSlot = () => Promise.reject(new Error('SILENT'));
    try {
      if (row.looked !== false && !row.earlierDispute) await Promise.race([row.sourceSilent || row.sourceBehind ? carryDueReveals(user.env, user.due) : lookAt(user.env, user.due), ...row.sourceSilent ? [Bun.sleep(300)] : []]);
      if (row.copies !== undefined) expect(await user.transactions()).toBe(row.copies);
      if (row.side === 'payer') addHub(user.env, route, user.signer);
      const [side, other] = row.side === 'payer' ? ['03', '04'] : ['04', '03'];
      const answer = await endDispute(user.env, user.signer, entity(side), entity(other), target, { clauses: row.clauses !== false, early: row.early === true });
      expect(answer.startsWith(WAITS)).toBe(row.waits);
      if (row.proofBroken) expect(user.failed()).toMatchObject([{ orderId: 'swap', message: expect.stringContaining('CROSS_J_REVEAL_REFUSED') }]);
    } finally {
      silent.process.kill('SIGCONT');
      Object.assign(provider, { getLogs, getBlock });
      source.adapter.getFinalityDepth = sourceDepth;
      Object.defineProperty(source.adapter, 'depository', depository);
      delete target.adapter.readSolidRevealSlot;
      target.adapter.getFinalityDepth = getFinalityDepth;
    }
  });
});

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

  // The digits of two witnesses of one ladder combine into a larger ratio, so the hub may disclose only one, ever. Here
  // the order trades to its end after the hub has claimed, and every path that can claim again is tried.
  test('a fill after the Source dispute started gives no second ratio, so both chains pay the first one', async () => {
    const seed = 'one-ratio';
    const user = await makeUser(seed);
    const { route, ladder, revealOf, paid } = user.openSwap('swap');
    // The hub is a Runtime of its own. It has the same seed because openSwap derives the ladder of the hub from it.
    const env = createEmptyEnv(seed);
    env.quietRuntimeLogs = true;
    const now = env.state.timestamp = user.env.state.timestamp;
    const signer = registerTestSigner(env, seed);
    installJurisdictions(env, jurisdictionOf(source), jurisdictionOf(target));
    let hub = makeState(entity('02'), signer, jurisdictionOf(source), entity('01'));
    hub.timestamp = now;
    hub.crossJurisdictionSwaps!.set(route.orderId, cloneCrossJurisdictionRoute(route));
    addReplica(env, hub, signer);
    const account = getTestAccountForWrite(hub, entity('01'));
    const clock = { leftResponseSeconds: 86_400, rightResponseSeconds: 3_600 };
    account.state.disputeConfig = clock;
    putTestCrossPull(account, route);
    const { proofBodyHash: proofbodyHash, proofBodyStruct } = buildAccountProofBody(account, addr('99'));

    const published: HashLadderRegistration[] = [];
    const apply = async (tx: EntityTx): Promise<void> => {
      const result = await applyEntityTx(env, hub, tx);
      expect(result.skippedError).toBeUndefined();
      hub = result.newState;
      for (const jTx of (result.jOutputs ?? []).flatMap(({ jTxs }) => jTxs)) {
        if (jTx.type === 'batch') published.push(...jTx.data.batch.hashLadderRegistrations);
      }
    };
    const observe = async (blockNumber: number, event: JurisdictionEvent): Promise<void> => {
      ({ newState: hub } = await applyJEventRange(hub, {
        from: signer, jurisdictionRef: source.stackId, event, observedAt: now,
        blockNumber, blockHash: secret(`a${blockNumber}`), transactionHash: secret(`b${blockNumber}`),
      }, env));
    };
    const fill = (fillSeq: number, sold: bigint, bought: bigint): EntityTx => ({ type: 'crossJurisdictionFillNotice', data: {
      orderId: route.orderId, fillSeq, cumulativeExecutionSourceAmount: sold, cumulativeExecutionTargetAmount: bought,
    } });
    const ratio = (): number => hub.crossJurisdictionSwaps!.get(route.orderId)!.cumulativeFillRatio!;
    const broadcast: EntityTx = { type: 'j_broadcast', data: {} };

    await apply(fill(1, 400n, 500n));
    const first = ratio();
    expect(first).toBeGreaterThan(0);
    await observe(2, { type: 'DisputeStarted', data: {
      sender: entity('01'), counterentity: entity('02'), nonce: '1', proposerIsLeft: true,
      proofbodyHash, initialProofbody: proofBodyStruct, watchSeed: account.state.watchSeed,
      starterInitialArguments: '0x', starterCounterArguments: '0x', starterCounterProofbodyHash: secret('00'),
      disputeStartTimestamp: now / 1_000, disputeTimeout: now / 1_000 + 90_000, ...clock,
    } });
    await apply(broadcast);
    expect(published).toHaveLength(1);

    await apply(fill(2, 900n, 1_000n));
    expect(ratio()).toBe(0xffff);
    const lastRatio: EntityTx = { type: 'materializeCrossJurisdictionClear', data: {
      orderId: route.orderId, proposerSignerId: signer, binary: revealOf(0xffff).binary,
    } };
    await apply(lastRatio);
    expect(hub.jBatchState!.batch.hashLadderRegistrations).toEqual([]);

    // The operator drops the batch. The claim stays queued and is not made a second time by a close or by an answer on chain.
    for (const claimAgain of [
      () => apply(lastRatio),
      () => observe(3, { type: 'CounterDisputeRegistered', data: {
        sender: entity('02'), counterentity: entity('01'), nonce: 2, proposerIsLeft: true,
        proofbodyHash, counterProofbody: proofBodyStruct,
      } }),
    ]) {
      await apply({ type: 'j_abort_sent_batch', data: { requeueToCurrent: false } });
      await claimAgain();
      await apply(broadcast);
    }
    expect(published.map(({ witness }) => witness)).toEqual(Array(3).fill(revealWitness(revealOf(first))));

    for (const registration of published) await (await source.adapter.depository.registerHashLadderReveal(registration)).wait();
    await carryDueReveals(user.env, user.due);
    expect([await paidRatio(source, ladder), await paid()]).toEqual([first, first]);
  });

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
    // Only what is final is copied, and the adapter gives a chain that it does not know twelve blocks for that.
    const { getFinalityDepth } = silent.adapter;
    silent.adapter.getFinalityDepth = () => 0;
    silent.process.kill('SIGSTOP');
    try {
      const pass = carryDueReveals(user.env, user.due);
      await until('quick order', async () => await quick.paid() === 0x7000, 5_000);
      expect(await stuck.paid()).toBe(0);
      silent.process.kill('SIGCONT');
      await pass;
    } finally {
      silent.process.kill('SIGCONT');
      silent.adapter.getFinalityDepth = getFinalityDepth;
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

  test('a user without gas on the second chain is told why the claim fails and until when it counts', async () => {
    const user = await makeUser('no-gas');
    const { disclose, paid } = user.openSwap('swap');
    await disclose(0x4321);
    await fund(target, user.signer, 0n);
    await carryDueReveals(user.env, user.due);
    expect(await paid()).toBe(0);
    expect(user.failed()).toEqual([{ orderId: 'swap', message: expect.stringMatching(/insufficient funds/i), deadline: user.deadline }]);
    await fund(target, user.signer);
    await carryDueReveals(user.env, user.due + 30_000);
    expect(await paid()).toBe(0x4321);
    expect(user.failed()).toEqual([]);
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

  test('a board member without its key here does not hide the one whose key is here', async () => {
    const user = await makeUser('board');
    const { disclose, paid } = user.openSwap('swap');
    await disclose(0x0fff);
    const [payee] = [...user.env.state.eReplicas.values()].filter(({ entityId }) => entityId === entity('04'));
    addReplica(user.env, payee!.state, Wallet.createRandom().address.toLowerCase());
    await carryDueReveals(user.env, user.due);
    expect(await paid()).toBe(0x0fff);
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
    // Two days, clock skew allowance, and a minute ago.
    user.dispute(Math.floor(Date.now() / 1_000) - crossJCarryAfter(0) - MAX_CLOCK_SKEW_SECONDS - 60);
    startJurisdictionWatchers(user.env);
    try {
      await until('carried reveal', async () => await paid() === 0x0abc);
    } finally {
      await stopJurisdictionWatchersAndWait(user.env);
    }
    expect(user.env.infrastructure?.revealCarrier?.timer).toBeUndefined();
  });

  test('halted Source after reveal still sends copy via wall clock while keeping dispute end waiting until finalized Source', async () => {
    const user = await makeUser('halted-source-local-clock');
    const { disclose, paid } = user.openSwap('swap', silent);
    await disclose(0x1357);
    const getBlock = silent.provider.getBlock;
    silent.provider.getBlock = async () => null;
    try {
      await carryDueReveals(user.env, user.due);
      expect(await paid()).toBe(0x1357);
      const answer = await endDispute(user.env, user.signer, entity('04'), entity('03'), target);
      expect(answer).toStartWith(WAITS);
    } finally {
      silent.provider.getBlock = getBlock;
    }
  });

  test('late confirmed Source dispute copies before Target day 3 and waits for finalized Source window', async () => {
    const user = await makeUser('late-source-dispute');
    const targetStart = user.env.state.timestamp / 1_000;
    const sourceStart = targetStart + 2 * 86_400 + 3_600;
    const { disclose, paid } = user.openSwap('swap');
    const sourceReplica = [...user.env.state.eReplicas.values()].find(({ entityId }) => entityId === entity('01'))!;
    getTestAccountForWrite(sourceReplica.state, entity('02')).activeDispute = {
      disputeStartTimestamp: sourceStart,
      observedOnChain: true,
    } as never;
    await disclose(0x2468);
    // Before carryFrom (S_t + 2d + skew): zero copy sent and no pause armed.
    await carryDueReveals(user.env, user.lastRaise);
    expect(await user.transactions()).toBe(0);
    expect(user.tried()).toEqual([]);
    // Immediately at carryFrom (before S_t + 3d): copy fires even though S_s window is still open.
    await carryDueReveals(user.env, user.due);
    expect(await paid()).toBe(0x2468);
    // Dispute end still waits until finalized Source passes S_s + 1d.
    const answer = await endDispute(user.env, user.signer, entity('04'), entity('03'), target);
    expect(answer).toStartWith(WAITS);
  });

  test('pre-window poll never arms pauses and fires immediately 1 ms after carryFrom', async () => {
    const user = await makeUser('pre-window-immediate');
    const { disclose, paid } = user.openSwap('swap');
    await disclose(0x0fed);
    await carryDueReveals(user.env, user.lastRaise);
    expect(await user.transactions()).toBe(0);
    expect(user.tried()).toEqual([]);
    expect(user.env.infrastructure?.revealCarrier?.preWindowPolls.size).toBe(1);
    await carryDueReveals(user.env, user.due);
    expect(await paid()).toBe(0x0fed);
  });
});
