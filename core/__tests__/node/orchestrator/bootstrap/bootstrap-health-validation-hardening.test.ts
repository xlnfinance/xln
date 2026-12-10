import assert from 'node:assert/strict';
import {
  requireHubBootstrapOwners,
  validateHubHealthPayload,
  validateHubInfoPayload,
} from '../../../../node/orchestrator/bootstrap/bootstrap-health-validation';
import type { HubChild } from '../../../../node/orchestrator/orchestrator-types';

let passed = 0;
const test = (name: string, fn: () => void) => {
  fn();
  passed += 1;
  console.log(`PASS: ${name}`);
};

const VALID_ENTITY = `0x${'a'.repeat(64)}`;
const VALID_SIGNER = `0x${'b'.repeat(40)}`;

test('validateHubHealthPayload rejects sparse arrays in bootstrapReserves.tokens and entity.tokens', () => {
  const sparseTokens = new Array(2);
  assert.throws(
    () => validateHubHealthPayload({ bootstrapReserves: { tokens: sparseTokens } }),
    /BOOTSTRAP_HEALTH_PAYLOAD_INVALID:path=bootstrapReserves\.tokens\[0\]:expected=dense-element/,
  );
  assert.throws(
    () => validateHubHealthPayload({ bootstrapReserves: { entities: [{ tokens: sparseTokens }] } }),
    /BOOTSTRAP_HEALTH_PAYLOAD_INVALID:path=bootstrapReserves\.entities\[0\]\.tokens\[0\]:expected=dense-element/,
  );
  const ok = validateHubHealthPayload({
    height: 1,
    bootstrapReserves: { ok: true, tokens: [{ tokenId: 1, symbol: 'USDC' }] },
  });
  assert.equal(ok.height, 1);
});

test('validateHubHealthPayload rejects prototype-inherited required fields in mesh.pairs', () => {
  const inheritedPair = Object.create({
    currentHeight: 1,
    pendingFrameHeight: null,
    pendingFrameHash: null,
    counterpartyId: VALID_ENTITY,
    counterpartyName: 'hub-b',
    grantedByMe: '0',
    grantedByPeer: '0',
    hasAccount: true,
    ready: true,
  });
  assert.throws(
    () => validateHubHealthPayload({ mesh: { pairs: [inheritedPair] } }),
    /BOOTSTRAP_HEALTH_PAYLOAD_INVALID:path=mesh\.pairs\[0\]\.currentHeight/,
  );
});

test('validateHubInfoPayload rejects sparse hubEntities array', () => {
  const sparseEntities = new Array(2);
  assert.throws(
    () => validateHubInfoPayload({ hubEntities: sparseEntities }),
    /BOOTSTRAP_HEALTH_PAYLOAD_INVALID:path=info\.hubEntities\[0\]:expected=dense-element/,
  );
});

test('requireHubBootstrapOwners rejects sparse hubEntities, inherited fields, and object toString coercion', () => {
  const validOwner = {
    entityId: VALID_ENTITY,
    signerId: VALID_SIGNER,
    jurisdictionName: 'eth',
    isHub: true,
  };
  const sparse: any[] = [validOwner];
  sparse.length = 2;
  assert.throws(
    () => requireHubBootstrapOwners({ name: 'hub-a', engine: 'rust', lastInfo: { hubEntities: sparse } } as unknown as HubChild),
    /RUST_HUB_BOOTSTRAP_OWNER_AUTHORITY/,
  );

  const coercedOwner = {
    entityId: { toString: () => VALID_ENTITY },
    signerId: VALID_SIGNER,
    jurisdictionName: 'eth',
    isHub: true,
  };
  assert.throws(
    () => requireHubBootstrapOwners({ name: 'hub-a', engine: 'rust', lastInfo: { hubEntities: [coercedOwner] } } as unknown as HubChild),
    /RUST_HUB_BOOTSTRAP_OWNER_AUTHORITY/,
  );

  const inheritedOwner = Object.create(validOwner);
  assert.throws(
    () => requireHubBootstrapOwners({ name: 'hub-a', engine: 'rust', lastInfo: { hubEntities: [inheritedOwner] } } as unknown as HubChild),
    /RUST_HUB_BOOTSTRAP_OWNER_ROLE/,
  );

  const owners = requireHubBootstrapOwners({
    name: 'hub-a',
    engine: 'rust',
    lastInfo: { hubEntities: [validOwner] },
  } as unknown as HubChild);
  assert.equal(owners.length, 1);
  assert.equal(owners[0]?.entityId, VALID_ENTITY);
});

console.log(`ALL ${passed} TESTS PASSED (0 failures)`);
