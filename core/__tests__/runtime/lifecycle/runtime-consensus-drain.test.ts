import { expect, test } from 'bun:test';
import { clearSignerKeys } from '../../../account/crypto';
import { createEmptyEnv, hasRuntimeWork, waitForRuntimeWorkDrained } from '../../../runtime';
import { createEntityProposalFixture } from '../../helpers/entity-proposal-fixture';

test('a wallet drains without waiting for a signature from another device', async () => {
  const fixture = createEntityProposalFixture('runtime-consensus-drain');
  const { proposer, proposerReplica } = await fixture.buildHonestProposal();
  const { env, signerId } = proposer;
  env.state.eReplicas.set(`${fixture.entityId}:${signerId}`, proposerReplica);
  try {
    expect(proposerReplica.proposal).toBeDefined();
    expect(hasRuntimeWork(env)).toBe(false);
    // The open round stays in the WAL and is sent again when both devices are online.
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
