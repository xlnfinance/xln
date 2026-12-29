import { expect, test } from 'bun:test';

import { applyEntityInput } from '../../../entity/consensus';
import { getEntityFrameTxByteBudgetError } from '../../../entity/consensus/frame';
import { appendEntityMempoolTransactions } from '../../../entity/consensus/input/admission';
import {
  buildEntityProfileDescriptor,
  computeEntityProfileDescriptorHash,
  computeEntityProfileHash,
} from '../../../entity/profile/profile-descriptor';
import type { EntityReplica, EntityState } from '../../../entity/types';
import type { EntityTx } from '../../../types/entity-tx';
import { createEntityProposalFixture } from '../../helpers/entity-proposal-fixture';

const FRAMES = 60;
/** The current one, the one before, and what the collector still sees on the stack. */
const FEW = 10;

/**
 * How many objects something still holds once collections free nothing more that matters. A `WeakRef` keeps its target
 * until the turn ends, and in a long process a single collection can miss what the stack still seems to point at.
 */
const countAlive = async (refs: readonly WeakRef<object>[]): Promise<number> => {
  const alive = (): number => refs.filter(ref => ref.deref() !== undefined).length;
  for (let round = 0; round < 3 || (round < 20 && alive() > FEW); round += 1) {
    await new Promise(resolve => setTimeout(resolve, 0));
    Bun.gc(true);
  }
  return alive();
};

test('an Entity that commits frames keeps no past state or frame alive', async () => {
  const fixture = createEntityProposalFixture('memory-follows-wallets', 1n, ['1']);
  const { env, replica: genesis, signerId } = fixture.createValidator('1');
  const states: WeakRef<object>[] = [];
  const frames: WeakRef<object>[] = [];
  let replica: EntityReplica = genesis;
  for (let height = 1; height <= FRAMES; height += 1) {
    env.state.timestamp += 1_000;
    ({ workingReplica: replica } = await applyEntityInput(env, replica, {
      entityId: fixture.entityId,
      signerId,
      entityTxs: [{ type: 'chat', data: { from: signerId, message: `frame ${height}` } }],
    }));
    expect(replica.state.height).toBe(height);
    states.push(new WeakRef(replica.state));
    frames.push(new WeakRef(replica.certifiedFrameHead!.frame));
  }

  expect(await countAlive(states)).toBeLessThanOrEqual(FEW);
  expect(await countAlive(frames)).toBeLessThanOrEqual(FEW);
});

test('the profile hash of any state of an Entity is the hash without the memo, in any order', () => {
  const { state } = createEntityProposalFixture('profile-hash-memo', 1n, ['1']).createValidator('1').replica;
  const renamed: EntityState = { ...state, profile: { ...state.profile, name: 'renamed' } };
  const plain = (of: EntityState): string => computeEntityProfileDescriptorHash(buildEntityProfileDescriptor(of));
  expect(plain(renamed)).not.toBe(plain(state));
  for (const asked of [state, renamed, state, state, renamed]) expect(computeEntityProfileHash(asked)).toBe(plain(asked));
});

test('a queue that a frame has taken is not kept for its replay index', async () => {
  const queues: WeakRef<object>[] = [];
  const id = (value: number): string => `0x${value.toString(16).padStart(64, '0')}`;
  for (let round = 0; round < FRAMES; round += 1) {
    const inputs = [1, 2].map(sender => ({
      type: 'accountInput',
      data: { kind: 'ack', fromEntityId: id(sender), toEntityId: id(3), ack: { height: round, frameHash: id(round) } },
    })) as unknown as EntityTx[];
    queues.push(new WeakRef(appendEntityMempoolTransactions([], inputs)));
  }

  expect(await countAlive(queues)).toBeLessThanOrEqual(FEW);
});

test('only the transaction lists of the frames in work are kept with their encoded size', async () => {
  const lists: WeakRef<object>[] = [];
  for (let round = 0; round < FRAMES; round += 1) {
    const txs = [{ type: 'chat', data: { from: 'sender', message: `round ${round}` } }] as EntityTx[];
    expect(getEntityFrameTxByteBudgetError(txs)).toBeNull();
    lists.push(new WeakRef(txs));
  }

  expect(await countAlive(lists)).toBeLessThanOrEqual(FEW);
});
