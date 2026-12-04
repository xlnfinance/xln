import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { keccak256, toUtf8Bytes } from 'ethers';
import {
  assertEntityRegistryGovernanceDomains,
  expectedEntityRegistryGovernanceDomains,
} from '../../jurisdictions/scripts/verify/entity-registry-domains';

test('public EntityRegistry deployment must expose the canonical governance domains', () => {
  const expected = expectedEntityRegistryGovernanceDomains();
  expect(() => assertEntityRegistryGovernanceDomains(expected)).not.toThrow();
  expect(() => assertEntityRegistryGovernanceDomains({
    ...expected,
    BOARD_PROPOSAL_DOMAIN: keccak256(toUtf8Bytes('XLN_ENTITY_PROVIDER_BOARD_PROPOSAL_V3')),
  })).toThrow('ENTITY_REGISTRY_GOVERNANCE_DOMAIN_MISMATCH:BOARD_PROPOSAL_DOMAIN');
});

test('public verification checks domains before source publication and stale Sepolia is disabled', () => {
  const verifier = readFileSync(
    resolve(process.cwd(), 'jurisdictions/scripts/verify/verify-public-stack.ts'),
    'utf8',
  );
  expect(verifier.indexOf('await verifyEntityRegistryGovernanceDomains(')).toBeGreaterThan(0);
  expect(verifier.indexOf('await verifyEntityRegistryGovernanceDomains('))
    .toBeLessThan(verifier.indexOf('const targets ='));

  const testnet = JSON.parse(readFileSync(
    resolve(process.cwd(), 'jurisdictions/deployments/testnet.json'),
    'utf8',
  )) as { jurisdictions?: Record<string, { status?: string }> };
  expect(testnet.jurisdictions?.['ethereum-sepolia']?.status).toBe('pending');
});
