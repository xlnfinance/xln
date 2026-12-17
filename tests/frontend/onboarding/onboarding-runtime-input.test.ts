import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { buildOnboardingHubOpenRuntimeInput } from '../../../frontend/src/lib/components/Entity/onboarding/onboarding-runtime-input';

test('FormationPanel uses injected runtime projection instead of xlnEnvironment', () => {
  const source = readFileSync('frontend/src/lib/components/Entity/onboarding/FormationPanel.svelte', 'utf8');

  expect(source).toContain('export let runtimeProjection: FormationRuntimeProjection');
  expect(source).toContain('emptyFormationRuntimeProjection');
  expect(source).toContain('registerActiveNumberedEntities(');
  expect(source).not.toContain('export let runtimeEnv');
  expect(source).not.toContain('$: env = runtimeEnv');
  expect(source).not.toContain('RuntimeReplica');
  expect(source).not.toContain('jReplicas');
  expect(source).not.toContain('eReplicas');
  expect(source).not.toContain('xlnEnvironment');
  expect(source).not.toContain('xlnFunctions');
});

test('the automatic first hub never extends credit to a hub that only vouches for itself', () => {
  const owner = `0x${'11'.repeat(32)}`;
  const hub = `0x${'22'.repeat(32)}`;
  const open = (source: 'operator-config' | 'verified-gossip-profile') => buildOnboardingHubOpenRuntimeInput({
    target: { entityId: owner, signerId: `0x${'33'.repeat(20)}`, isHub: false, roleSource: 'committed-profile' },
    hubEntityIds: [hub],
    hubRoleEvidenceByEntityId: { [hub]: { entityId: hub, isHub: true, source } },
    committedRolesByEntityId: { [owner]: false },
    creditAmount: 10_000n,
  });
  expect(open('operator-config').entityInputs[0]?.entityTxs?.map(tx => tx.type)).toEqual(['openAccount']);
  expect(() => open('verified-gossip-profile')).toThrow('not run by this site');
});
