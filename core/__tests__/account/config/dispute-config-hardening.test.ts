import assert from 'node:assert/strict';
import {
  accountDisputeOwnFloorSeconds,
  canonicalAccountDisputeConfig,
  canonicalAccountRoleEvidence,
  defaultAccountDisputeConfigForParties,
  defaultAccountDisputeConfigForRoleEvidence,
  type AccountDisputeConfig,
  type AccountRoleEvidence,
} from '../../../account/config/dispute-config';

let passed = 0;
const test = (name: string, fn: () => void) => {
  fn();
  passed += 1;
  console.log(`PASS: ${name}`);
};

test('canonicalAccountDisputeConfig rejects Number coercion bypasses, arrays, and prototype-inherited windows', () => {
  assert.throws(
    () =>
      canonicalAccountDisputeConfig({
        leftResponseSeconds: '' as unknown as number,
        rightResponseSeconds: 3600,
      }),
    { message: /^ACCOUNT_DISPUTE_LEFT_RESPONSE_SECONDS_INVALID:$/ },
  );
  assert.throws(
    () =>
      canonicalAccountDisputeConfig({
        leftResponseSeconds: null as unknown as number,
        rightResponseSeconds: 3600,
      }),
    { message: /^ACCOUNT_DISPUTE_LEFT_RESPONSE_SECONDS_INVALID:null$/ },
  );
  assert.throws(
    () => canonicalAccountDisputeConfig([] as unknown as AccountDisputeConfig),
    { message: /^ACCOUNT_DISPUTE_CONFIG_INVALID:/ },
  );
  const inherited = Object.create({ leftResponseSeconds: 3600, rightResponseSeconds: 3600 });
  assert.throws(
    () => canonicalAccountDisputeConfig(inherited),
    { message: /^ACCOUNT_DISPUTE_CONFIG_INVALID:missing_own_fields$/ },
  );
  assert.throws(
    () => canonicalAccountDisputeConfig(Object.create(null) as AccountDisputeConfig),
    { message: /^ACCOUNT_DISPUTE_CONFIG_INVALID:missing_own_fields$/ },
  );
  assert.deepEqual(
    canonicalAccountDisputeConfig({ leftResponseSeconds: 3600, rightResponseSeconds: 86400 }),
    { leftResponseSeconds: 3600, rightResponseSeconds: 86400 },
  );
});

test('accountDisputeOwnFloorSeconds and defaultAccountDisputeConfigForParties reject non-boolean role coercion and non-string IDs', () => {
  assert.throws(
    () => accountDisputeOwnFloorSeconds('false' as unknown as boolean, undefined),
    { message: /^ACCOUNT_DISPUTE_ROLE_INVALID:false$/ },
  );
  assert.throws(
    () => defaultAccountDisputeConfigForParties(null as unknown as string, false, '0xbb', true),
    { message: /^ACCOUNT_DISPUTE_PARTIES_INVALID$/ },
  );
  assert.throws(
    () => defaultAccountDisputeConfigForParties('0xaa', 'false' as unknown as boolean, '0xbb', true),
    { message: /^ACCOUNT_DISPUTE_PARTY_ROLE_INVALID$/ },
  );
  assert.equal(accountDisputeOwnFloorSeconds(false, undefined), 86400);
  assert.equal(accountDisputeOwnFloorSeconds(true, undefined), 3600);
});

test('canonicalAccountRoleEvidence and defaultAccountDisputeConfigForRoleEvidence reject prototype spoofing and non-boolean committedIsHub', () => {
  const inheritedEvidence = Object.create({
    entityId: '0xaa',
    isHub: true,
    source: 'operator-config',
  }) as AccountRoleEvidence;
  assert.throws(
    () => canonicalAccountRoleEvidence(inheritedEvidence, '0xaa'),
    { message: /^ACCOUNT_ROLE_EVIDENCE_INVALID:0xaa$/ },
  );
  assert.throws(
    () =>
      canonicalAccountRoleEvidence(
        { entityId: '0xaa', isHub: true, source: 'operator-config' },
        '0xaa',
        'false' as unknown as boolean,
      ),
    { message: /^ACCOUNT_ROLE_EVIDENCE_COMMITTED_INVALID:0xaa$/ },
  );
  assert.throws(
    () =>
      defaultAccountDisputeConfigForRoleEvidence(
        { entityId: '0xaa', isHub: true, source: 'operator-config' },
        { entityId: '0xbb', isHub: false, source: 'operator-config' },
        {} as unknown as ReadonlyMap<string, boolean>,
      ),
    { message: /^ACCOUNT_ROLE_EVIDENCE_COMMITTED_ROLES_INVALID$/ },
  );
  const ok = defaultAccountDisputeConfigForRoleEvidence(
    { entityId: '0xaa', isHub: true, source: 'operator-config' },
    { entityId: '0xbb', isHub: false, source: 'operator-config' },
  );
  assert.deepEqual(ok, { leftResponseSeconds: 3600, rightResponseSeconds: 86400 });
});

console.log(`ALL_PASSED:${passed}`);
