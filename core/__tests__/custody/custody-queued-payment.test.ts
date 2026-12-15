import { expect, test } from 'bun:test';

import type { EntityReplica, EntityTx } from '../../entity/types';
import { resolveRuntimeAdapterRead } from '../../node/api/runtime-adapter/resolve';
import type { RuntimeReplica } from '../../runtime/types';

const entityId = `0x${'11'.repeat(32)}`;
const description = 'custody-withdrawal:wd_0001 requested:65 fee:5';
const payment = { type: 'htlcPayment', data: { description, amount: 65n } } as unknown as EntityTx;
const input = { entityId, signerId: 'signer', entityTxs: [payment] };

const makeEnv = (replica: Partial<EntityReplica> = {}, env: object = {}, validators = ['signer']): RuntimeReplica =>
  ({
    state: {
      height: 7,
      timestamp: 700,
      jReplicas: new Map(),
      eReplicas: new Map([
        [
          `${entityId}:signer`,
          {
            entityId,
            signerId: 'signer',
            mempool: [],
            state: { entityId, height: 3, config: { validators } },
            ...replica,
          },
        ],
      ]),
    },
    runtimeMempool: { runtimeTxs: [], entityInputs: [] },
    ...env,
  }) as unknown as RuntimeReplica;

const read = (env: RuntimeReplica, query: object = { q: description }) =>
  resolveRuntimeAdapterRead({ env }, `entity/${entityId}/queued-payment`, query);

test('a payment is absent only when no queue of the Runtime can still start it', async () => {
  expect(await read(makeEnv())).toEqual({ height: 7, queued: false });
  // A refund pays twice if any of these is missed.
  for (const env of [
    makeEnv({ mempool: [payment] }),
    makeEnv({ proposal: { txs: [payment] } as unknown as EntityReplica['proposal'] & object }),
    makeEnv({ lockedFrame: { txs: [] } as unknown as EntityReplica['lockedFrame'] & object }),
    makeEnv({}, { runtimeMempool: { runtimeTxs: [], entityInputs: [input] } }),
    makeEnv({}, { pendingOutputs: [input] }),
    makeEnv({}, { networkInbox: [input] }),
    makeEnv({}, { pendingNetworkOutputs: [input] }),
    // Another validator may hold it where this Runtime cannot see it.
    makeEnv({}, {}, ['signer', 'second']),
  ])
    expect(await read(env)).toEqual({ height: 7, queued: true });
  const other = { type: 'htlcPayment', data: { description: 'custody-withdrawal:wd_0002' } } as unknown as EntityTx;
  expect(await read(makeEnv({ mempool: [other] }))).toEqual({ height: 7, queued: false });
});

test('the question needs a description, a known Entity and the present', async () => {
  await expect(read(makeEnv(), {})).rejects.toThrow('q must be the payment description');
  await expect(read(makeEnv(), { q: description, atHeight: 6 })).rejects.toThrow('no history');
  const unknown = `entity/0x${'22'.repeat(32)}/queued-payment`;
  await expect(resolveRuntimeAdapterRead({ env: makeEnv() }, unknown, { q: description })).rejects.toThrow('not found');
});
