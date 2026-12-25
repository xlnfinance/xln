import { expect, test } from 'bun:test';

import vector from '../../../../rscore/fixtures/cross-j-sibling-commands-v1.json';
import { signIntoEntityQueue } from '../../../entity/command';
import type { EntityOutput } from '../../../entity/types';
import { createRuntimeEntityInputBatchContext, type RuntimeEntityInputApplyOptions } from '../../../runtime/admit/entity-input-contract';
import { collectCommittedEntityResult, drainImmediateCrossJurisdictionOutputs } from '../../../runtime/admit/entity-input-output';
import type { EntityTx } from '../../../types/entity-tx';
import { setup } from '../../helpers/consensus/cross-j-openings';

// The sibling judges each command whole, also while a request of its own waits for a frame.
test.each(vector.cases)('one frame tells its sibling $name', async ({ said, commands }) => {
  const { hub: { env, source, target } } = setup(0);
  const at = ({ id, signer }: typeof source) => env.state.eReplicas.get(`${id}:${signer}`)!;
  const [route] = at(source).state.crossJurisdictionSwaps!.values();
  signIntoEntityQueue(env, at(target), [{ type: 'chat', data: { from: target.signer, message: 'waits' } }]);
  let index = 0;
  const outputs = said.map(kinds => kinds.map((kind): EntityTx => kind === 'setup'
    ? { type: 'registerCrossJurisdictionSwap', data: { route: { ...route!, orderId: `order-${index += 1}` } } }
    : { type: 'crossJurisdictionFillNotice', data: {
        orderId: `order-${index += 1}`, fillSeq: 1, cumulativeExecutionSourceAmount: 1n, cumulativeExecutionTargetAmount: 1n,
      } })).map((entityTxs): EntityOutput => ({ entityId: target.id, signerId: target.signer, entityTxs: [{ type: 'runtimeOutput', data: {
    protocol: 'cross-j', sourceEntityId: source.id, sourceSignerId: source.signer, targetEntityId: target.id, entityTxs,
  } }] }));
  const context = createRuntimeEntityInputBatchContext([]);
  collectCommittedEntityResult(env, `${source.id}:${source.signer}`, {
    nextReplica: at(source), outputs, jOutputs: [], storageChanges: [], candidateEffects: [], entityFrameCommitted: false,
  } as unknown as Parameters<typeof collectCommittedEntityResult>[2], context);
  const told = context.crossJCommandQueue.flatMap(command => command.kind === 'entity-txs' ? [command.entityTxs] : []);
  expect(told.map(({ length }) => length)).toEqual(commands);
  expect(told.flat()).toEqual(outputs.flatMap(({ entityTxs }) => entityTxs!.flatMap(tx => tx.type === 'runtimeOutput' ? tx.data.entityTxs : [])));
  // These orders are unknown to the sibling, so it refuses each command by name. A part that is put off would stop the Runtime.
  await drainImmediateCrossJurisdictionOutputs(env, { isReplay: false } as RuntimeEntityInputApplyOptions, context);
  expect(context.localEventCount).toBe(commands.length);
  expect(at(target).mempool.map(({ type }) => type)).toEqual(['entityCommand']);
});
