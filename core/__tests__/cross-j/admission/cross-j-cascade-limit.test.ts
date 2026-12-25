import { expect, test } from 'bun:test';

import vector from '../../../../rscore/fixtures/cross-j-cascade-v1.json';
import { createRuntimeEntityInputBatchContext, type RuntimeEntityInputApplyOptions } from '../../../runtime/admit/entity-input-contract';
import { drainImmediateCrossJurisdictionOutputs } from '../../../runtime/admit/entity-input-output';
import { addReplica, makeState } from '../../helpers/cross-j';
import { setup, sourceJ } from '../../helpers/consensus/cross-j-openings';

// A cross-market pair is drained before the next one is read, and one frame holds the pairs of many users.
test.each(vector.cases)('local events of one Runtime frame: $name', async ({ replicas, drains, eventsPerDrain, stopsAtRound }) => {
  const { hub: { env, source, target } } = setup(0);
  while (env.state.eReplicas.size < replicas) {
    const id = `0x${(0xa000 + env.state.eReplicas.size).toString(16).padStart(64, '0')}`;
    addReplica(env, makeState(id, source.signer, sourceJ), source.signer);
  }
  const context = createRuntimeEntityInputBatchContext([]);
  const frame = async () => {
    for (let drain = 0; drain < drains; drain += 1) {
      for (let event = 0; event < eventsPerDrain; event += 1) {
        context.crossJCommandQueue.push({
          kind: 'entity-txs', sourceEntityId: source.id, sourceSignerId: source.signer,
          targetEntityId: target.id, targetSignerId: target.signer,
          entityTxs: [{ type: 'admitCrossJurisdictionBookOrder', data: { orderId: `unknown-${drain}-${event}` } }],
        });
      }
      await drainImmediateCrossJurisdictionOutputs(env, { isReplay: false } as RuntimeEntityInputApplyOptions, context);
    }
  };
  if (stopsAtRound === null) {
    await frame();
    expect(context.localEventCount).toBe(drains * eventsPerDrain);
  } else {
    await expect(frame()).rejects.toThrow(`RUNTIME_CROSS_J_EVENT_CASCADE_LIMIT:rounds=${stopsAtRound}`);
  }
});
