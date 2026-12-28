import { createEntityFrameCandidateState } from '../../../entity/state-clone';
import { expect, test } from 'bun:test';

import { handleProposeEntityTx, handleVoteEntityTx } from '../../../entity/tx/handlers/system/basic';
import { deriveSignerAddressSync } from '../../../account/crypto';
import { generateLazyEntityId } from '../../../entity/factory';
import { createEmptyEnv } from '../../../runtime';
import { readEntityFrameEventMessages } from '../../../entity/frame-events';
import type { EntityState } from '../../../entity/types';
import type { EntityTx } from '../../../types/entity-tx';
import { PersistentEntityAccountMap } from '../../../entity/state/persistent-account-map';
import { PersistentEntityCollectionMap } from '../../../entity/state/persistent-collection-map';
import { computeEntityAccountValueHash } from '../../../entity/consensus/state-root';

const makeEntityState = (validators: readonly [string, string], entityId: string): EntityState => ({
  entityId,
  height: 0,
  timestamp: 123,
  nonces: new Map(),
  proposals: new Map(),
  config: {
    mode: 'proposer-based',
    validators: [...validators],
    shares: { [validators[0]]: 1n, [validators[1]]: 1n },
    threshold: 2n,
  },
  reserves: new Map(),
  accounts: PersistentEntityAccountMap.empty(entityId, computeEntityAccountValueHash),
  deferredAccountProposals: new Map(),
  lastFinalizedJHeight: 0,
  profile: {
    name: 'Basic Test Entity',
    isHub: false,
    avatar: '',
    bio: '',
    website: '',
  },
  paybook: {
    entries: PersistentEntityCollectionMap.empty('paybookHashlock'),
    feesEarned: 0n,
  },
  swapTradingPairs: [],
});

test('basic proposal and vote state transitions are unchanged', () => {
  const env = createEmptyEnv('entity-basic-logging');
  const validators = [
    deriveSignerAddressSync(env.runtimeSeed!, '1').toLowerCase(),
    deriveSignerAddressSync(env.runtimeSeed!, '2').toLowerCase(),
  ] as const;
  const initial = makeEntityState(validators, generateLazyEntityId([...validators], 2n, env).toLowerCase());
  const action = { type: 'collective_message' as const, data: { message: 'ship mainnet discipline' } };
  const proposeTx = { type: 'propose' as const, data: { action, proposer: validators[0] } } satisfies EntityTx;
  const proposed = handleProposeEntityTx(createEntityFrameCandidateState(initial), proposeTx, env).newState;
  const [proposalId, proposal] = Array.from(proposed.proposals.entries())[0]!;

  expect(initial.proposals.size).toBe(0);
  expect(readEntityFrameEventMessages(proposed)).toEqual([]);
  expect(proposal.proposer).toBe(validators[0]);
  expect(proposal.votes.get(validators[0])).toBe('yes');

  const voteTx = { type: 'vote' as const, data: { proposalId, voter: validators[1], choice: 'yes' as const } } satisfies EntityTx;
  const voted = handleVoteEntityTx(createEntityFrameCandidateState(proposed), voteTx, env).newState;

  expect(voted.proposals.has(proposalId)).toBe(false);
  expect(readEntityFrameEventMessages(voted)).toEqual(['[COLLECTIVE] ship mainnet discipline']);
});
