import { expect, test } from 'bun:test';
import { clearSignerKeys } from '../../../account/crypto';
import { createEmptyEnv, hasRuntimeWork, waitForRuntimeWorkDrained } from '../../../runtime';
import { createEntityProposalFixture } from '../../helpers/entity-proposal-fixture';

test('drain waits for the quorum of a reachable co-signer only', async () => {
  const fixture = createEntityProposalFixture('runtime-consensus-drain');
  const { proposer, proposerReplica } = await fixture.buildHonestProposal();
  const { env, signerId } = proposer;
  env.state.eReplicas.set(`${fixture.entityId}:${signerId}`, proposerReplica);
  try {
    expect(proposerReplica.proposal).toBeDefined();
    // No immediately executable work does not mean remote consensus completed.
    expect(hasRuntimeWork(env)).toBe(false);
    const coSignerId = proposerReplica.state.config.validators.find(validator => validator !== signerId)!;
    env.infrastructure!.verifiedProfileRoutes = new Map([[fixture.entityId, {
      runtimeId: coSignerId, runtimeSignerId: coSignerId, runtimeEncPubKey: '', lastUpdated: 1,
    }]]);
    expect(await waitForRuntimeWorkDrained(env, 40, 1)).toBe(false);
    // With no route to the co-signer, no vote can be in flight.
    env.infrastructure!.verifiedProfileRoutes.clear();
    expect(await waitForRuntimeWorkDrained(env, 400, 1)).toBe(true);
    expect(env.state.eReplicas.get(`${fixture.entityId}:${signerId}`)).toBe(proposerReplica);
    expect(proposerReplica.state.height).toBe(0);
  } finally {
    clearSignerKeys(env);
  }
});

test('an idle runtime without consensus work still drains', async () => {
  const env = createEmptyEnv(null);
  expect(await waitForRuntimeWorkDrained(env)).toBe(true);
});
