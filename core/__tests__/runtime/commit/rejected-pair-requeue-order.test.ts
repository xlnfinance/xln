import { expect, test } from 'bun:test';

import { createEmptyEnv, enqueueRuntimeInput } from '../../../runtime';
import { createRuntimeProcessor, type RuntimeProcessDeps } from '../../../runtime/frame/process';
import type { RoutedEntityInput } from '../../../runtime/types';

test('inputs after a rejected atomic pair precede the inputs the frame cap left behind', async () => {
  const env = createEmptyEnv('rejected-pair-requeue-order');
  env.scenarioMode = true;
  env.quietRuntimeLogs = true;
  env.infrastructure!.maxEntityInputsPerFrame = 3;
  const peer = `0x${'f1'.repeat(20)}`;
  const inputs = ['applied', 'after-pair-1', 'after-pair-2', 'over-cap'].map((message): RoutedEntityInput => ({
    entityId: `0x${'21'.repeat(32)}`,
    signerId: `0x${'22'.repeat(20)}`,
    from: peer,
    entityTxs: [{ type: 'chat', data: { from: peer, message } }],
  }));
  enqueueRuntimeInput(env, { runtimeTxs: [], entityInputs: inputs });

  // The reducer is the seam under test: it reports what a rejected pair left
  // unattempted, and the frame owner must keep the peer's wire order.
  const applyRuntimeInput = Object.assign(
    async (_env: unknown, input: { entityInputs: RoutedEntityInput[] }) => ({
      entityContexts: new Map(),
      entityOutbox: [],
      mergedInputs: [],
      jOutbox: [],
      appliedRuntimeInput: { runtimeTxs: [], entityInputs: [] },
      rejectedIngress: [],
      deferredEntityInputs: input.entityInputs.slice(1),
    }),
    { validate: () => undefined },
  );
  const process = createRuntimeProcessor({
    loop: { hasRuntimeWork: () => true, isRuntimeFrameReady: () => true, getRuntimeWorkReason: () => 'mempool' },
    applyRuntimeInput,
    storage: { RuntimeFrameStorageError: Error },
    recovery: { reconcileCommittedRuntimeInfraEffects: async () => undefined },
    getRuntimeOutputRoutingDeps: () => ({ ensureRuntimeInfrastructure: () => env.infrastructure }),
  } as unknown as RuntimeProcessDeps);
  await process(env);

  const queued = env.runtimeMempool!.entityInputs.map(input =>
    (input.entityTxs?.[0]?.data as { message: string }).message);
  expect(queued).toEqual(['after-pair-1', 'after-pair-2', 'over-cap']);
});
