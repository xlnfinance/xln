#!/usr/bin/env bun

import { readFileSync } from 'node:fs';

import {
  getJReplicaByJurisdictionRef,
  getJurisdictionIdentityRef,
  sameJurisdictionIdentity,
} from '../../../jurisdiction/machine/jurisdiction-runtime';
import type { RuntimeReplica } from '../../../runtime/types';
import type { JReplica } from '../../../types/jurisdiction-runtime';

const readText = (path: string): string => {
  if (path === 'core/node/orchestrator/hub-node.ts') {
    return [
      'hub/node/token-catalog.ts',
      'hub/node/hub-jurisdiction-binding.ts',
      'hub/node/hub-mesh-plan.ts',
      'hub/node/hub-reserves.ts',
      'hub/node/hub-http.ts',
      'hub-node.ts',
    ]
      .map(file => readFileSync(`core/node/orchestrator/${file}`, 'utf8'))
      .join('\n');
  }
  if (path !== 'core/node/orchestrator/mm-node.ts') return readFileSync(path, 'utf8');
  return [
    'mm-node.ts',
    'market-maker/node/mm-node-core.ts',
    'market-maker/node/mm-node-health.ts',
    'market-maker/node/mm-node-run.ts',
  ]
    .map(file => readFileSync(`core/node/orchestrator/${file}`, 'utf8'))
    .join('\n');
};

const assertIncludes = (text: string, needle: string, path: string): void => {
  if (!text.includes(needle)) throw new Error(`${path} is missing required text: ${needle}`);
};

const assertNotIncludes = (text: string, needle: string, path: string): void => {
  if (text.includes(needle)) throw new Error(`${path} contains forbidden text: ${needle}`);
};

function requireCondition(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

const address = (byte: string): string => `0x${byte.repeat(20)}`;
const makeJurisdiction = (name: string, chainId: number, depositoryByte: string) => ({
  name,
  chainId,
  depositoryAddress: address(depositoryByte),
  entityRegistryAddress: address('ee'),
});

const canonical = makeJurisdiction('Testnet', 31337, '11');
const relabeled = { ...canonical, name: 'Renamed Local Chain' };
const conflicting = makeJurisdiction('Testnet', 31338, '22');
const canonicalRef = getJurisdictionIdentityRef(canonical);

requireCondition(canonicalRef === `stack:31337:${address('11')}`, `unexpected canonical ref: ${canonicalRef}`);
requireCondition(sameJurisdictionIdentity(canonical, relabeled), 'same stack identity must survive display relabeling');
requireCondition(!sameJurisdictionIdentity(canonical, conflicting), 'different stack identity must not match');
requireCondition(!sameJurisdictionIdentity({ name: 'Testnet' }, { name: 'testnet' }), 'name-only jurisdiction objects must not match');

const env = {
  state: {
    eReplicas: new Map(),
    height: 0,
    timestamp: 0,
    jReplicas: new Map<string, JReplica>([
      ['collision', {
        name: canonicalRef,
        chainId: 31338,
        contracts: { depository: address('22') },
      } as JReplica],
      ['canonical', {
        name: 'Canonical',
        chainId: 31337,
        contracts: { depository: address('11') },
      } as JReplica],
    ]),
  },
} as RuntimeReplica;

requireCondition(getJReplicaByJurisdictionRef(env, canonicalRef)?.name === 'Canonical', 'stack ref lookup picked wrong replica');
requireCondition(getJReplicaByJurisdictionRef(env, 'Canonical') === undefined, 'stack ref lookup accepted display name');

for (const [path, markers] of [
  ['core/jurisdiction/machine/jurisdiction-runtime/index.ts', [
    'export const sameJurisdictionIdentity = (left: unknown, right: unknown): boolean => {',
    'return Boolean(leftRef && rightRef && leftRef === rightRef);',
    'if (!isJurisdictionStackRef(raw)) return undefined;',
    'isJurisdictionStackRef(name) ? getJReplicaByJurisdictionRef(env, name) : getJReplicaByName(env, name);',
    'const replica = getNamedJReplica(env, configuredName);',
  ]],
  ['core/node/orchestrator/hub-node.ts', [
    'const sameJurisdictionRef = (left: unknown, right: unknown): boolean => {',
    'return Boolean(leftRef && rightRef && leftRef === rightRef);',
    'DEBUG_RESERVE_JURISDICTION_REF_INVALID',
    'if (!isJurisdictionStackRef(explicitJurisdiction)) {',
    'resolveJReplicaForJurisdictionIdentity(env, explicitJurisdiction)',
    'if (getJurisdictionIdentityRef(candidate) === targetRef) return { name, replica };',
    'sameJurisdictionRef(identity, jurisdiction)',
  ]],
  ['core/node/orchestrator/mm-node.ts', [
    'const sameJurisdiction = (',
    'return Boolean(left.jurisdictionRef && right.jurisdictionRef && left.jurisdictionRef === right.jurisdictionRef);',
    'compareStableText(left.context.jurisdictionRef, right.context.jurisdictionRef)',
  ]],
  ['core/node/orchestrator/mesh/mesh-jurisdictions.ts', [
    'const exactMatch = entries.find((entry) => sameMeshRpc(entry.rpc, requestedRpc));',
    'entries.find(isPrimaryJurisdiction)',
  ]],
  ['core/node/api/server/catalog/jurisdictions.ts', [
    'const displayName = normalizeJurisdictionDisplayName(previous[\'name\']) || targetKey;',
    'name: displayName',
    'selectWritableJurisdictionKey(jurisdictions, undefined, [rpcUrl, publicRpc])',
  ]],
] as const) {
  const text = readText(path);
  for (const marker of markers) assertIncludes(text, marker, path);
}

for (const [path, forbidden] of [
  ['core/jurisdiction/machine/jurisdiction-runtime/index.ts', [
    'if (!isJurisdictionStackRef(raw)) return getJReplicaByName(env, raw);',
    'sameJurisdictionIdentityOrNameOnlyFallback',
  ]],
  ['core/node/orchestrator/hub-node.ts', [
    'sameJurisdictionIdentityOrNameOnlyFallback',
    'sameJurisdictionRefOrNameFallback',
    "normalized === 'arrakis'",
    "normalized === 'wakanda'",
  ]],
  ['core/node/orchestrator/mm-node.ts', [
    'sameJurisdictionIdentityOrNameOnlyFallback',
    'sameJurisdictionRefOrNameFallback',
  ]],
  ['core/node/orchestrator/mesh/mesh-jurisdictions.ts', [
    "map['arrakis']",
  ]],
  ['core/node/api/server/catalog/jurisdictions.ts', [
    "jurisdictions['arrakis']",
    'arrakisDisplayName',
    'existingArrakis',
    "name: 'Testnet'",
  ]],
] as const) {
  const text = readText(path);
  for (const marker of forbidden) assertNotIncludes(text, marker, path);
}

for (const [path, markers] of [
  ['core/__tests__/network/jurisdiction/multi-jurisdiction-entity.test.ts', [
    'jurisdiction identity uses stack refs before display names',
    "expect(getJReplicaByJurisdictionRef(env, 'Canonical')).toBeUndefined();",
  ]],
  ['core/__tests__/operations/health/prod-startup-wiring.test.ts', [
    "expect(hubNode).not.toContain(\"normalized === 'arrakis'\");",
  ]],
  ['core/__tests__/network/server/server-jurisdictions.test.ts', [
    'preserves its configured display name',
  ]],
] as const) {
  const text = readText(path);
  for (const marker of markers) assertIncludes(text, marker, path);
}

const auditDocPath = 'docs/security/canonical-identity-scan.md';
const auditDoc = readText(auditDocPath);
for (const marker of [
  '# Canonical Identity Scan',
  'Last refreshed: 2026-07-09',
  'bun run security:canonical-identity',
  'Jurisdiction refs are `stack:<chainId>:<depository>`',
  'Display names are cosmetic',
  'Non-stack strings no longer resolve through `getJReplicaByJurisdictionRef()`',
]) {
  assertIncludes(auditDoc, marker, auditDocPath);
}

console.log('canonical identity scan check passed');
