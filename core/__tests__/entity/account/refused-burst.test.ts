/**
 * The work that one flush does for the bad frames of a peer is bounded by a small constant, and an
 * honest Account goes on in the same flush. A rebuild for each bad frame let one customer silence a Hub.
 */
import { expect, test } from 'bun:test';

import { applyRuntimeInput } from '../../../runtime';
import { buildFixtureRuntimes, type FixtureRuntime } from '../../../../rscore/fixtures/cross-j-opening/lifecycle';
import { forgedBurst, FROZEN_BURST, hubState, LOST_ACK, runCase } from '../../../../rscore/fixtures/cross-j-opening/j-range';

/** The sizes of all Account rounds of the source Hub from now on. */
const countRounds = (hub: FixtureRuntime): number[] => {
  const provider = hub.env.accountAuthorityEntityStageProvider!;
  const rounds: number[] = [];
  hub.env.accountAuthorityEntityStageProvider = Object.assign(Object.create(provider), {
    executeAccountInboundBatch: (batch: Parameters<typeof provider.executeAccountInboundBatch>[0]) => {
      if (batch.ownerEntityId === hub.sourceEntityId) rounds.push(batch.requests.length);
      return provider.executeAccountInboundBatch(batch);
    },
  });
  return rounds;
};

const withHub = async <T>(run: (hub: FixtureRuntime, peer: string) => Promise<T>): Promise<T> => {
  const { hub, user } = buildFixtureRuntimes(undefined, state => { state.crossJurisdictionSwaps = new Map(); });
  try {
    return await run(hub, [...hubState(hub, hub.sourceEntityId).accounts.keys()][0]!);
  } finally {
    await hub.accountAuthority.close();
    await user.accountAuthority.close();
  }
};

/** Account rounds of one flush with `size` forged frames in front of `honest` work of the Hub. */
const flushWith = (size: number, honest: boolean) => withHub(async (hub, peer) => {
  const rounds = countRounds(hub);
  const before = hubState(hub, hub.sourceEntityId).height;
  const own = { entityId: hub.sourceEntityId, signerId: hub.sourceSignerId };
  await applyRuntimeInput(hub.env, { runtimeTxs: [], entityInputs: [
    forgedBurst(hub, peer, size, [`0x${'a1'.repeat(32)}`, `0x${'a2'.repeat(32)}`, `0x${'a3'.repeat(32)}`]),
    ...(honest ? [{ ...own, entityTxs: [{ type: 'extendCredit' as const, data: { counterpartyEntityId: peer, tokenId: 1, amount: 7n } }] }] : []),
  ] });
  const replica = [...hub.env.state.eReplicas.values()].find(({ entityId }) => entityId === hub.sourceEntityId)!;
  return { rounds: rounds.length, committed: replica.state.height - before, queued: replica.mempool.length };
});

test.each([4, 40, 400])('%d forged frames cost one Account round more than none', async size => {
  expect(await flushWith(size, true)).toEqual({ rounds: 2, committed: 1, queued: 0 });
}, 20_000);

test('a flush of forged frames alone empties the queue without a frame', async () => {
  const { rounds, committed, queued } = await flushWith(400, false);
  expect({ committed, queued }).toEqual({ committed: 0, queued: 0 });
  expect(rounds).toBeLessThanOrEqual(2);
}, 20_000);

test('the frames of an Account that froze earlier in the flush cost one round more', async () => {
  let rounds: number[] = [];
  await runCase(FROZEN_BURST, hub => {
    rounds = countRounds(hub);
    return () => undefined;
  });
  expect(rounds.slice(-2)).toEqual([8, 0]);
}, 20_000);

test('a frame whose predecessor was lost leaves with the forged ones and commits after a reconnect', async () => {
  let account;
  await runCase(LOST_ACK, hub => () => { [account] = hubState(hub, hub.sourceEntityId).accounts.values(); });
  expect(account).toMatchObject({ currentHeight: 2 });
  expect(account!.pendingFrame).toBeUndefined();
}, 20_000);
