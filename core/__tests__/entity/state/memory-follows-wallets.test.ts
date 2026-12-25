import { expect, test } from 'bun:test';

import { applyEntityInput } from '../../../entity/consensus';
import {
  buildEntityProfileDescriptor,
  computeEntityProfileDescriptorHash,
  computeEntityProfileHash,
} from '../../../entity/profile/profile-descriptor';
import type { EntityReplica, EntityState } from '../../../entity/types';
import { createEntityProposalFixture } from '../../helpers/entity-proposal-fixture';
import { countAlive } from '../../helpers/heap';

const FRAMES = 60;
/** The current one, the one before, and what the collector still sees on the stack. */
const FEW = 10;

test('an Entity that commits frames keeps no past state alive', async () => {
  const fixture = createEntityProposalFixture('memory-follows-wallets', 1n, ['1']);
  const { env, replica: genesis, signerId } = fixture.createValidator('1');
  const states: WeakRef<object>[] = [];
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
  }

  expect(await countAlive(states)).toBeLessThanOrEqual(FEW);
});

test('the profile hash of any state of an Entity is the hash without the memo, in any order', () => {
  const { state } = createEntityProposalFixture('profile-hash-memo', 1n, ['1']).createValidator('1').replica;
  const renamed: EntityState = { ...state, profile: { ...state.profile, name: 'renamed' } };
  const plain = (of: EntityState): string => computeEntityProfileDescriptorHash(buildEntityProfileDescriptor(of));
  expect(plain(renamed)).not.toBe(plain(state));
  for (const asked of [state, renamed, state, state, renamed]) expect(computeEntityProfileHash(asked)).toBe(plain(asked));
});
