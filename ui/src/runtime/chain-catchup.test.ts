import { expect, test } from 'bun:test';
import { assertXlncObserverStatus } from '@xln/core/jurisdiction/adapter/kernel/xlnc-rpc';
import { XLNC_MAINNET_CHAIN_ID } from '@xln/core/jurisdiction/adapter/chain-ids';
import {
  ensurePendingNumberedRegistrationsResumed,
  getJWatcherDrainProgressKey,
  getJWatcherDrainStatus,
  isJWatcherDrainComplete,
  observeJWatcherDrainProgress,
  setRuntimeDeliveryReady,
} from '@xln/core/node/api/public/runtime-public';
import { createEmptyEnv, startRuntimeLoop, stopRuntimeLoopAndWait } from '@xln/core/runtime';
import type { PendingNumberedRegistration } from '@xln/core/runtime/types';
import { ensureRuntimeInfrastructure } from '@xln/core/runtime/envelope/replica-envelope';
import { getRuntimeCommandReadiness, transitionRuntimeLifecycle } from '@xln/core/runtime/replica/lifecycle';
import { addReplica, addr, entity, installJurisdictions, makeJurisdiction, makeState } from '../../../core/__tests__/helpers/cross-j';
import {
  assertNodeFollowsChain,
  chainSyncText,
  claimChainCatchupOwnership,
  createChainCatchupProbe,
  isChainCatchupCancelled,
  networkFault,
  networksToOpen,
  openAfterChainCatchup,
  openEachNetwork,
  type ChainSyncView,
  type NetworkOpening,
} from './chain-catchup';

type DrainStatus = ReturnType<typeof getJWatcherDrainStatus>;
type Target = Parameters<typeof getJWatcherDrainStatus>[1];

test('a replaced session cannot release the outbox after a route handshake', async () => {
  const env = createEmptyEnv(`chain-replaced-during-route-${process.pid}-${Date.now()}`);
  setRuntimeDeliveryReady(env, false);
  const started = Promise.withResolvers<void>();
  const route = Promise.withResolvers<void>();
  let active = true;
  const opening = openAfterChainCatchup(
    { setRuntimeDeliveryReady },
    env,
    () => true,
    () => active,
    async () => {},
    async () => {
      started.resolve();
      await route.promise;
    },
  );
  await started.promise;
  expect(env.infrastructure?.entityInputsReady).toBe(false);
  active = false;
  route.resolve();
  const result = await opening.then(() => null, (error: unknown) => error);
  expect(isChainCatchupCancelled(result)).toBe(true);
  expect(env.infrastructure?.entityInputsReady).toBe(false);
});

test('a stale session cannot steal the current wallet catch-up operation', async () => {
  const env = createEmptyEnv(`chain-catchup-stale-claim-${process.pid}-${Date.now()}`);
  setRuntimeDeliveryReady(env, false);
  const drained = Promise.withResolvers<void>();
  const owns = claimChainCatchupOwnership(() => true);
  let started = false;
  const current = openAfterChainCatchup(
    { setRuntimeDeliveryReady },
    env,
    () => true,
    owns,
    async poll => {
      await drained.promise;
      poll();
    },
    () => {
      started = true;
    },
  ).then(
    () => null,
    (error: unknown) => error,
  );
  expect(claimChainCatchupOwnership(() => false)()).toBe(false);
  drained.resolve();
  expect(await current).toBeNull();
  expect(started).toBe(true);
  expect(env.infrastructure?.entityInputsReady).toBe(true);
});

test('a newer catch-up in the same wallet prevents the old wait opening its fence', async () => {
  const env = createEmptyEnv(`chain-catchup-superseded-${process.pid}-${Date.now()}`);
  setRuntimeDeliveryReady(env, false);
  const oldDrain = Promise.withResolvers<void>();
  const newDrain = Promise.withResolvers<void>();
  const starts: string[] = [];
  const open = (name: string, drained: Promise<void>, owns: () => boolean) =>
    openAfterChainCatchup(
      { setRuntimeDeliveryReady },
      env,
      () => true,
      owns,
      async poll => {
        await drained;
        poll();
      },
      () => {
        starts.push(name);
      },
    );
  const oldOwns = claimChainCatchupOwnership(() => true);
  const old = open('old', oldDrain.promise, oldOwns).then(
    () => null,
    (error: unknown) => error,
  );
  const current = open(
    'new',
    newDrain.promise,
    claimChainCatchupOwnership(() => true),
  );
  oldDrain.resolve();
  expect(isChainCatchupCancelled(await old)).toBe(true);
  expect(starts).toEqual([]);
  expect(env.infrastructure?.entityInputsReady).toBe(false);
  newDrain.resolve();
  await current;
  expect(starts).toEqual(['new']);
  expect(env.infrastructure?.entityInputsReady).toBe(true);
});

test('a stalled chain catch-up is shown and keeps the fence closed until progress drains it', async () => {
  const env = createEmptyEnv(`chain-catchup-${process.pid}-${Date.now()}`);
  env.quietRuntimeLogs = true;
  setRuntimeDeliveryReady(env, false);
  startRuntimeLoop(env);
  const payment = {
    runtimeTxs: [],
    entityInputs: [{ entityId: `0x${'ab'.repeat(32)}`, signerId: `0x${'cd'.repeat(20)}`, entityTxs: [] }],
  };
  let through = 0;
  let nowMs = 0;
  const status = (): DrainStatus => ({
    chainId: 31337,
    depositoryAddress: `0x${'de'.repeat(20)}`,
    targetBlock: 10,
    committedCursor: through,
    authenticatedThrough: through,
    replicas: [],
  });
  // Opening the fence wakes the writer; record whether a transport existed then.
  const transportAtOpen: boolean[] = [];
  let transportStarted = false;
  const xln = {
    // A stalled-but-not-throwing RPC: the watcher simply stops advancing.
    getJWatcherDrainStatus: () => status(),
    isJWatcherDrainComplete,
    observeJWatcherDrainProgress,
    getJWatcherDrainProgressKey,
    setRuntimeDeliveryReady: (target: typeof env, ready: boolean) => {
      if (ready) transportAtOpen.push(transportStarted);
      setRuntimeDeliveryReady(target, ready);
    },
  };
  const views: Array<ChainSyncView | null> = [];
  const probe = createChainCatchupProbe(
    xln,
    env,
    [{ adapter: {}, targetBlock: 10 } as Target],
    () => 'Testnet',
    view => views.push(view),
    () => true,
    () => nowMs,
  );
  const fenced = () => {
    expect(env.infrastructure?.entityInputsReady).toBe(false);
    expect(getRuntimeCommandReadiness(env, payment)).toEqual({ ready: false, reason: 'j-catchup' });
  };
  try {
    await openAfterChainCatchup(
      xln,
      env,
      probe,
      () => true,
      async poll => {
        expect(poll()).toBe(false);
        expect(views.at(-1)).toMatchObject({ state: 'syncing', through: 0 });
        expect(views.at(-1)).not.toMatchObject({ startBlock: 0 });
        fenced();
        through = 3;
        expect(poll()).toBe(false);
        expect(views.at(-1)).toEqual({ state: 'syncing', jurisdiction: 'Testnet', through: 3, target: 10, startBlock: 3 });
        // No progress for the shared drain deadline: the stall is shown, the fence stays closed.
        nowMs = 60_000;
        expect(poll()).toBe(false);
        expect(views.at(-1)).toEqual({ state: 'stalled', jurisdiction: 'Testnet', through: 3, target: 10, startBlock: 3 });
        expect(chainSyncText({ state: 'stalled', jurisdiction: 'Testnet', through: 3, target: 10 })).toContain(
          'not progressing',
        );
        nowMs = 90_000;
        expect(poll()).toBe(false);
        fenced();
        // Progress resumes: the deadline resets and the view returns to syncing.
        through = 7;
        expect(poll()).toBe(false);
        expect(views.at(-1)).toEqual({ state: 'syncing', jurisdiction: 'Testnet', through: 7, target: 10, startBlock: 3 });
        fenced();
        through = 10;
        expect(poll()).toBe(true);
        expect(views.at(-1)).toBeNull();
        fenced();
        expect(transportStarted).toBe(false);
      },
      () => {
        // The transport starts while the fence is still closed.
        expect(env.infrastructure?.entityInputsReady).toBe(false);
        transportStarted = true;
      },
    );
    expect(transportAtOpen).toEqual([true]);
    expect(env.infrastructure?.entityInputsReady).toBe(true);
    expect(getRuntimeCommandReadiness(env, payment).ready).toBe(true);
  } finally {
    await stopRuntimeLoopAndWait(env);
  }
});

const stalledSetup = () => {
  const env = createEmptyEnv(`chain-catchup-lock-${process.pid}-${Date.now()}-${Math.random()}`);
  env.quietRuntimeLogs = true;
  setRuntimeDeliveryReady(env, false);
  const xln = {
    getJWatcherDrainStatus: (): DrainStatus => ({
      chainId: 31337,
      depositoryAddress: `0x${'de'.repeat(20)}`,
      targetBlock: 10,
      committedCursor: 3,
      authenticatedThrough: 3,
      replicas: [],
    }),
    isJWatcherDrainComplete,
    observeJWatcherDrainProgress,
    getJWatcherDrainProgressKey,
    setRuntimeDeliveryReady,
  };
  return { env, xln, target: { adapter: {}, targetBlock: 10 } as Target };
};

test('a halted watcher reports only confirmed conflicting blocks across attached chains and keeps payments paused', () => {
  const { env, xln, target } = stalledSetup();
  const watcher = (chainId: number, block: number | null) => ({
    ...target,
    adapter: { ...target.adapter, chainId, getFinalizedHistoryConflictHeight: () => block },
  });
  const views: Array<ChainSyncView | null> = [];
  const probe = createChainCatchupProbe(
    xln, env,
    [watcher(31337, 1236), watcher(31338, 96), watcher(31337, 1236), watcher(1, null)],
    id => id === 31337 ? 'Testnet' : 'Tron', view => views.push(view), () => true,
  );
  expect(probe()).toBe(false);
  expect(probe()).toBe(false);
  expect(views).toEqual([{ state: 'history-conflict', conflicts: [
    { jurisdiction: 'Testnet', block: 1236 }, { jurisdiction: 'Tron', block: 96 },
  ] }]);
  expect(chainSyncText(views[0]!)).toContain('finalized history (Testnet at block 1,236, Tron at block 96)');
  expect(chainSyncText({ state: 'stopped', error: 'RPC_DOWN' })).toContain('Reopen the wallet to retry. (RPC_DOWN)');
  expect(env.infrastructure?.entityInputsReady).toBe(false);
});

test('a lock during a stalled catch-up ends the wait silently and keeps the fence closed', async () => {
  const { env, xln, target } = stalledSetup();
  let session = true;
  let nowMs = 0;
  const views: Array<ChainSyncView | null> = [];
  const owns = () => session;
  const probe = createChainCatchupProbe(
    xln,
    env,
    [target],
    () => 'Testnet',
    view => views.push(view),
    owns,
    () => nowMs,
  );
  let polls = 0;
  const result = openAfterChainCatchup(
    xln,
    env,
    probe,
    owns,
    async poll => {
      for (;;) {
        polls += 1;
        if (poll()) return;
        nowMs += 30_000;
        if (polls === 3) session = false;
      }
    },
    () => {
      throw new Error('TRANSPORT_STARTED_FOR_LOCKED_SESSION');
    },
  );
  const error = await result.then(
    () => null,
    (caught: unknown) => caught,
  );
  expect(isChainCatchupCancelled(error)).toBe(true);
  expect(polls).toBe(4);
  expect(views.at(-1)?.state).toBe('stalled');
  expect(views).toHaveLength(2);
  expect(env.infrastructure?.entityInputsReady).toBe(false);
});

test('a replaced session cannot publish into the new session view or open its fence', async () => {
  const { env, xln, target } = stalledSetup();
  let owner = 'old';
  const views: Array<{ owner: string; view: ChainSyncView | null }> = [];
  const probeFor = (name: string) =>
    createChainCatchupProbe(
      xln,
      env,
      [target],
      () => 'Testnet',
      view => views.push({ owner: name, view }),
      () => owner === name,
    );
  const oldProbe = probeFor('old');
  expect(oldProbe()).toBe(false);
  owner = 'new';
  const newProbe = probeFor('new');
  expect(newProbe()).toBe(false);
  expect(() => oldProbe()).toThrow('WALLET_LOCKED');
  expect(views.map(entry => entry.owner)).toEqual(['old', 'new']);
  let started = false;
  const opened = await openAfterChainCatchup(
    xln,
    env,
    () => true,
    () => owner === 'old',
    async () => {},
    () => {
      started = true;
    },
  ).then(
    () => true,
    (caught: unknown) => !isChainCatchupCancelled(caught),
  );
  expect(opened).toBe(false);
  expect(started).toBe(false);
  expect(env.infrastructure?.entityInputsReady).toBe(false);
});

test('a node that stopped following its chain is refused, one that follows is not', () => {
  const now = 1_797_000_000_000;
  expect(() => assertNodeFollowsChain('Ethereum', now / 1000 - 60, now)).not.toThrow();
  expect(() => assertNodeFollowsChain('Ethereum', now / 1000 - 3_600, now)).toThrow('60 minutes behind');
  expect(() => assertNodeFollowsChain('Ethereum', 0, now)).toThrow('Check the clock');
});

/** Two networks behind the fence of a running wallet; the test plays the nodes. */
const twoNetworks = (second: 'Tron' | 'XLNC' = 'Tron') => {
  const env = createEmptyEnv(`chain-catchup-networks-${process.pid}-${Date.now()}-${Math.random()}`);
  env.quietRuntimeLogs = true;
  transitionRuntimeLifecycle(ensureRuntimeInfrastructure(env), 'running');
  const owners = { Ethereum: entity('11'), Tron: entity('22'), XLNC: entity('33') };
  addReplica(env, makeState(owners.Ethereum, addr('41'), makeJurisdiction('Ethereum', 31_337, 'd1', 'e1')), addr('41'));
  const secondChainId = second === 'XLNC' ? XLNC_MAINNET_CHAIN_ID : 31_338;
  const jurisdiction = makeJurisdiction(second, secondChainId, 'd2', 'e2');
  if (second === 'XLNC') installJurisdictions(env, jurisdiction);
  addReplica(env, makeState(owners[second], addr('42'), jurisdiction), addr('42'));
  setRuntimeDeliveryReady(env, false);
  const ready = (...entityIds: string[]): boolean => getRuntimeCommandReadiness(env, {
    runtimeTxs: [], entityInputs: entityIds.map(entityId => ({ entityId, signerId: addr('41'), entityTxs: [] })),
  }).ready;
  const published: (readonly ChainSyncView[])[] = [];
  const open = (nodes: Pick<NetworkOpening, 'capture' | 'opened' | 'pause'>): Promise<void> =>
    openEachNetwork({ setRuntimeDeliveryReady, ensurePendingNumberedRegistrationsResumed }, env, ['Ethereum', second], () => true, {
      ...nodes,
      wait: async probe => {
        expect(probe()).toBe(true);
      },
      startTransport: () => {},
      publish: views => {
        published.push(views);
      },
    });
  return { env, owners, ready, published, open };
};

test('a registration that a reload interrupted goes on when its own network opens', async () => {
  const { env, open } = twoNetworks();
  const paid = (byte: string, network: string): PendingNumberedRegistration => ({
    status: 'pending',
    transactionNonce: 1,
    transactionHash: `0x${byte.repeat(32)}`,
    // No chain is attached here, so a resumed registration says that it failed and stays pending.
    request: { intentId: `0x${byte.repeat(32)}`, entities: [{ config: { jurisdiction: { name: network, chainId: 0 } } }] },
  }) as unknown as PendingNumberedRegistration;
  const [cafe, bakery] = [paid('0a', 'Ethereum'), paid('0b', 'Tron')];
  ensureRuntimeInfrastructure(env).numberedRegistrationIntents = new Map(
    [cafe, bakery].map(record => [record.request.intentId, record]),
  );
  const elsewhere = paid('0c', 'Base');
  env.infrastructure!.numberedRegistrationIntents!.set(elsewhere.request.intentId, elsewhere);
  expect(networksToOpen(env)).toEqual(['Ethereum', 'Tron', 'Base']);
  env.infrastructure!.numberedRegistrationIntents!.delete(elsewhere.request.intentId);
  const resumed: unknown[] = [];
  env.error = (_category, _message, data) => { resumed.push(data?.['intentId']); };
  const back = Promise.withResolvers<void>();
  const ethereum = Promise.withResolvers<void>();
  const opening = open({
    capture: async name => {
      if (name === 'Tron') await back.promise;
      return () => true;
    },
    opened: async name => { if (name === 'Ethereum') ethereum.resolve(); },
    pause: async () => {},
  });
  await ethereum.promise;
  await Bun.sleep(0);
  expect(resumed).toEqual([cafe.request.intentId]);
  back.resolve();
  await opening;
  await Bun.sleep(0);
  expect(resumed).toEqual([cafe.request.intentId, bakery.request.intentId]);
});

test('XLNC startup waits for the local observer and resumes without directing the owner to another RPC', async () => {
  const { env, owners, published, ready, open } = twoNetworks('XLNC');
  let attempts = 0;
  await open({
    capture: async (name, show) => {
      if (name === 'XLNC') assertXlncObserverStatus(++attempts === 1 ? 'starting' : 'running');
      return () => { show(null); return true; };
    },
    pause: async () => {
      expect(attempts).toBe(1);
      const views = published.at(-1) ?? [];
      expect(views).toEqual([{ state: 'starting', jurisdiction: 'XLNC' }]);
      expect(networkFault(env, owners.XLNC, views)).toBeUndefined();
      expect(ready(owners.XLNC)).toBe(false);
      const notice = views.map(chainSyncText).join(' ');
      expect(notice).toContain('Starting the local XLNC observer');
      expect(notice).not.toContain('another RPC');
    },
    opened: async () => {},
  });
  expect(attempts).toBe(2);
  expect(ready(owners.Ethereum, owners.XLNC)).toBe(true);
  expect(published.at(-1)).toEqual([]);
});

test('an unanswered request or a halted watcher on the fixed XLNC endpoint never suggests another RPC', async () => {
  const { published, open } = twoNetworks('XLNC');
  let attempts = 0;
  let halt = () => {};
  await open({
    capture: async (name, show) => {
      if (name === 'XLNC') {
        if (++attempts === 1) throw new Error('RPC timeout');
        if (attempts === 2) assertNodeFollowsChain(name, 0);
        halt = () => show({ state: 'halted', jurisdiction: name });
      }
      return () => { show(null); return true; };
    },
    pause: async () => {},
    opened: async () => {},
  });
  halt();
  const notices = published.flat().map(chainSyncText).join(' ');
  expect(notices).toContain('no usable answer');
  expect(notices).toContain('Check the clock');
  expect(notices).toContain('stopped following XLNC');
  expect(notices).not.toContain('another RPC');
});

test('desktop waits through observer startup, then stops only XLNC when its profile is missing', async () => {
  const { owners, ready, published, open } = twoNetworks('XLNC');
  let attempts = 0;
  const opened: string[] = [];
  await open({
    capture: async name => {
      if (name === 'XLNC') assertXlncObserverStatus(++attempts === 1 ? 'starting' : 'unconfigured');
      return () => true;
    },
    pause: async () => { expect(attempts).toBe(1); },
    opened: async name => { opened.push(name); },
  });
  expect(attempts).toBe(2);
  expect(opened).toEqual(['Ethereum']);
  expect(ready(owners.Ethereum)).toBe(true);
  expect(ready(owners.XLNC)).toBe(false);
  expect(published.at(-1)?.map(chainSyncText)).toEqual([
    'Set up an XLNC observer on this computer to start it with the wallet. Payments on XLNC stay paused.',
  ]);
});

test('one dead node holds back only its own network, which opens by itself when the node is back', async () => {
  const { env, owners, ready, published, open } = twoNetworks();
  const paused = Promise.withResolvers<void>();
  const again = Promise.withResolvers<void>();
  const ethereum = Promise.withResolvers<void>();
  const opened: string[] = [];
  let asked = 0;
  const opening = open({
    capture: async (name, show) => {
      if (name === 'Tron') {
        asked += 1;
        if (asked === 1) throw new Error('could not detect network');
        // A node far behind its chain answers, and is no better than a dead one.
        if (asked === 2) assertNodeFollowsChain(name, Date.now() / 1000 - 3_590);
      }
      return () => {
        show(null);
        return true;
      };
    },
    opened: async name => {
      opened.push(name);
      if (name === 'Ethereum') ethereum.resolve();
    },
    pause: () => {
      paused.resolve();
      return again.promise;
    },
  });
  await Promise.all([paused.promise, ethereum.promise]);
  expect(opened).toEqual(['Ethereum']);
  expect(ready(owners.Ethereum)).toBe(true);
  expect(ready(owners.Tron)).toBe(false);
  expect(ready(owners.Ethereum, owners.Tron)).toBe(false);
  const silent: ChainSyncView = { state: 'silent', jurisdiction: 'Tron', reason: null };
  expect(published.at(-1)).toEqual([silent]);
  expect(networkFault(env, owners.Tron, [silent])).toEqual(silent);
  expect(networkFault(env, owners.Ethereum, [silent])).toBeUndefined();
  again.resolve();
  await opening;
  expect(asked).toBe(3);
  expect(opened).toEqual(['Ethereum', 'Tron']);
  expect(ready(owners.Ethereum, owners.Tron)).toBe(true);
  expect(published.at(-1)).toEqual([]);
  const texts = published.flat().map(view => chainSyncText(view));
  expect(texts.some(text => text.startsWith('The Tron node gives no usable answer.'))).toBe(true);
  expect(texts.some(text => text.startsWith('The Tron node is 60 minutes behind'))).toBe(true);
});

test('a failure of the wallet itself ends the catch-up, and no node is asked again', async () => {
  const { open } = twoNetworks();
  const again = Promise.withResolvers<void>();
  const asked: string[] = [];
  const failure = await open({
    capture: async name => {
      asked.push(name);
      if (name === 'Tron') throw new Error('could not detect network');
      return () => true;
    },
    opened: async () => {
      throw new Error('WALLET_BROKEN');
    },
    pause: () => again.promise,
  }).then(() => null, (error: unknown) => error);
  expect(failure).toEqual(new Error('WALLET_BROKEN'));
  again.resolve();
  await new Promise<void>(resolve => setImmediate(() => resolve()));
  expect(asked).toEqual(['Ethereum', 'Tron']);
});

test('a network whose watcher ended after it opened is named to the person, and the other one is not', async () => {
  const { published, open } = twoNetworks();
  const shows = new Map<string, (view: ChainSyncView | null) => void>();
  await open({
    capture: async (name, show) => {
      shows.set(name, show);
      return () => true;
    },
    opened: async () => {},
    pause: async () => {},
  });
  shows.get('Tron')!({ state: 'halted', jurisdiction: 'Tron' });
  // The drain probe still counts blocks, and must not cover the reason.
  shows.get('Tron')!({ state: 'stalled', jurisdiction: 'Tron', through: 3, target: 10 });
  expect(published.at(-1)?.map(chainSyncText)).toEqual([
    'The wallet stopped following Tron after an answer of its node that could not be verified: reload the wallet, and if this repeats, choose another RPC in Settings.',
  ]);
});

for (const order of [['halted', 'history-conflict'], ['history-conflict', 'halted']] as const) {
  test(`the block of a history conflict stays on the screen when ${order[0]} comes first`, async () => {
    const { published, open } = twoNetworks();
    const shows = new Map<string, (view: ChainSyncView | null) => void>();
    await open({
      capture: async (name, show) => {
        shows.set(name, show);
        return () => true;
      },
      opened: async () => {},
      pause: async () => {},
    });
    const views = {
      'halted': { state: 'halted', jurisdiction: 'Tron' },
      'history-conflict': { state: 'history-conflict', conflicts: [{ jurisdiction: 'Tron', block: 96 }] },
    } as const satisfies Record<string, ChainSyncView>;
    for (const state of order) shows.get('Tron')!(views[state]);
    expect(published.at(-1)).toEqual([views['history-conflict']]);
    // Its watcher is gone, so nothing that the probe counts later may clear the notice.
    shows.get('Tron')!(null);
    expect(published.at(-1)).toEqual([views['history-conflict']]);
  });
}

test('the notice of a stopped watcher ends when the wallet opens the network again', async () => {
  const { published, open } = twoNetworks();
  const nodes = (view: ChainSyncView | null) => ({
    capture: async (name: string, show: (view: ChainSyncView | null) => void) => {
      if (name === 'Tron') show(view);
      return () => true;
    },
    opened: async () => {},
    pause: async () => {},
  });
  await open(nodes({ state: 'halted', jurisdiction: 'Tron' }));
  expect(published.at(-1)).toEqual([{ state: 'halted', jurisdiction: 'Tron' }]);
  await open(nodes(null));
  expect(published.at(-1)).toEqual([]);
});
