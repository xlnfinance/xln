/**
 * The work that one flush does for the bad frames of a peer is bounded by a small constant, and an
 * honest Account goes on in the same flush. A rebuild for each bad frame let one customer silence a Hub.
 */
import { expect, test } from 'bun:test';

import { applyRuntimeInput } from '../../../runtime';
import { buildFixtureRuntimes } from '../../../../rscore/fixtures/cross-j-opening/lifecycle';
import { forgedBurst, hubState } from '../../../../rscore/fixtures/cross-j-opening/j-range';

/** Account rounds of one flush with `size` forged frames in front of `honest` work of the Hub. */
const flushWith = async (size: number, honest: boolean) => {
  const { hub, user } = buildFixtureRuntimes(undefined, state => { state.crossJurisdictionSwaps = new Map(); });
  try {
    const peer = [...hubState(hub, hub.sourceEntityId).accounts.keys()][0]!;
    const provider = hub.env.accountAuthorityEntityStageProvider!;
    const rounds: number[] = [];
    hub.env.accountAuthorityEntityStageProvider = Object.assign(Object.create(provider), {
      executeAccountInboundBatch: (batch: Parameters<typeof provider.executeAccountInboundBatch>[0]) => {
        rounds.push(batch.requests.length);
        return provider.executeAccountInboundBatch(batch);
      },
    });
    const before = hubState(hub, hub.sourceEntityId).height;
    const own = { entityId: hub.sourceEntityId, signerId: hub.sourceSignerId };
    await applyRuntimeInput(hub.env, { runtimeTxs: [], entityInputs: [
      forgedBurst(hub, peer, size, [`0x${'a1'.repeat(32)}`, `0x${'a2'.repeat(32)}`, `0x${'a3'.repeat(32)}`]),
      ...(honest ? [{ ...own, entityTxs: [{ type: 'extendCredit' as const, data: { counterpartyEntityId: peer, tokenId: 1, amount: 7n } }] }] : []),
    ] });
    const replica = [...hub.env.state.eReplicas.values()].find(({ entityId }) => entityId === hub.sourceEntityId)!;
    return { rounds: rounds.length, committed: replica.state.height - before, queued: replica.mempool.length };
  } finally {
    await hub.accountAuthority.close();
    await user.accountAuthority.close();
  }
};

test.each([4, 40, 400])('%d forged frames cost one Account round more than none', async size => {
  expect(await flushWith(size, true)).toEqual({ rounds: 2, committed: 1, queued: 0 });
}, 20_000);

test('a flush of forged frames alone empties the queue without a frame', async () => {
  const { rounds, committed, queued } = await flushWith(400, false);
  expect({ committed, queued }).toEqual({ committed: 0, queued: 0 });
  expect(rounds).toBeLessThanOrEqual(2);
}, 20_000);
