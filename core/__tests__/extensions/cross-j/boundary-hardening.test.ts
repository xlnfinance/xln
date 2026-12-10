import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  crossJurisdictionRouteProfileEntityIds,
  crossJurisdictionRouteSigner,
  entityInputHasCrossJurisdictionIntraRuntimeTx,
  extractCrossJurisdictionRouteFromTx,
  isCrossJurisdictionIntraRuntimeTx,
  isCrossJurisdictionRouteParticipant,
  isCrossJurisdictionSiblingPair,
  resolveCrossJurisdictionRuntimeTopology,
} from '../../../extensions/cross-j/boundary';
import type { CrossJurisdictionSwapRoute } from '../../../types/cross-jurisdiction';

const makeValidRoute = (): CrossJurisdictionSwapRoute => ({
  source: { entityId: '0xuserA', counterpartyEntityId: '0xhubA' },
  target: { entityId: '0xhubB', counterpartyEntityId: '0xuserB' },
  sourceSignerId: '0xsigUserA',
  targetSignerId: '0xsigUserB',
  sourceHubSignerId: '0xsigHubA',
  targetHubSignerId: '0xsigHubB',
  bookOwnerEntityId: '0xhubA',
  hubEntityId: '0xhubA',
} as unknown as CrossJurisdictionSwapRoute);

describe('extensions/cross-j/boundary security hardening', () => {
  it('blocks toString spoofing, prototype inheritance, Symbol, and null-proto in isCrossJurisdictionIntraRuntimeTx', () => {
    assert.equal(isCrossJurisdictionIntraRuntimeTx({ type: 'crossPullClose' }), true);
    assert.equal(
      isCrossJurisdictionIntraRuntimeTx({ type: { toString: () => 'crossPullClose' } }),
      false,
    );
    assert.equal(
      isCrossJurisdictionIntraRuntimeTx(Object.create({ type: 'crossPullClose' })),
      false,
    );
    assert.equal(isCrossJurisdictionIntraRuntimeTx({ type: Symbol('tx') }), false);
    assert.equal(isCrossJurisdictionIntraRuntimeTx({ type: Object.create(null) }), false);
    assert.equal(isCrossJurisdictionIntraRuntimeTx([] as unknown as { type?: unknown }), false);
  });

  it('guards null/malformed tx and tx.data in entityInputHasCrossJurisdictionIntraRuntimeTx', () => {
    assert.equal(entityInputHasCrossJurisdictionIntraRuntimeTx(null), false);
    assert.equal(
      entityInputHasCrossJurisdictionIntraRuntimeTx({ entityTxs: [null, { type: 'runtimeOutput', data: null }] } as unknown as { entityTxs: [] }),
      false,
    );
    assert.equal(
      entityInputHasCrossJurisdictionIntraRuntimeTx({
        entityTxs: [{ type: 'runtimeOutput', data: { protocol: 'cross-j' } }],
      } as unknown as { entityTxs: [] }),
      true,
    );
  });

  it('rejects arrays and prototype-inherited data/route in extractCrossJurisdictionRouteFromTx', () => {
    assert.equal(extractCrossJurisdictionRouteFromTx({ data: { route: [] } }), null);
    assert.equal(extractCrossJurisdictionRouteFromTx(Object.create({ data: { route: makeValidRoute() } })), null);
    assert.equal(extractCrossJurisdictionRouteFromTx({ data: Object.create({ route: makeValidRoute() }) }), null);
    assert.notEqual(extractCrossJurisdictionRouteFromTx({ data: { route: makeValidRoute() } }), null);
  });

  it('fails closed without throwing on null or malformed routes in signer/participant/sibling/profile helpers', () => {
    const malformed = [null, undefined, [], { source: null, target: null }] as unknown as CrossJurisdictionSwapRoute[];
    for (const bad of malformed) {
      assert.deepEqual(crossJurisdictionRouteProfileEntityIds(bad), []);
      assert.equal(crossJurisdictionRouteSigner(bad, '0xuserA'), null);
      assert.equal(isCrossJurisdictionSiblingPair(bad, '0xuserA', '0xuserB'), false);
      assert.equal(isCrossJurisdictionRouteParticipant(bad, '0xuserA'), false);
    }
  });

  it('resolves valid topology and rejects non-string runtime refs or non-function resolvers', () => {
    const route = makeValidRoute();
    const resolved = resolveCrossJurisdictionRuntimeTopology(route, (entityId) =>
      entityId.startsWith('0xuser') ? '0xruntimeUser' : '0xruntimeHub',
    );
    assert.equal(resolved?.userRuntimeId, '0xruntimeuser');
    assert.equal(resolved?.hubRuntimeId, '0xruntimehub');

    assert.equal(
      resolveCrossJurisdictionRuntimeTopology(route, (() => Symbol('rt')) as unknown as (e: string, s: string) => string),
      null,
    );
    assert.equal(
      resolveCrossJurisdictionRuntimeTopology(route, (() => Object.create(null)) as unknown as (e: string, s: string) => string),
      null,
    );
    assert.equal(
      resolveCrossJurisdictionRuntimeTopology(route, null as unknown as (e: string, s: string) => string),
      null,
    );
    assert.equal(
      resolveCrossJurisdictionRuntimeTopology(null as unknown as CrossJurisdictionSwapRoute, () => '0xrt'),
      null,
    );
  });
});
