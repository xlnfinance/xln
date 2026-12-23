import { describe, expect, test } from 'bun:test';

import { applyEntityTx } from '../../../entity/tx/apply';
import { createEmptyEnv } from '../../../runtime';
import {
  buildPreparedCrossJurisdictionRoute,
} from '../../../extensions/cross-j/index';
import {
  addReplica,
  addr,
  entity,
  jref,
  makeJurisdiction,
  makeState,
} from '../../helpers/cross-j';

describe('cross-jurisdiction target dispute route selection', () => {
  const makeTargetDisputeRouteSelectionFixture = (scenario: string) => {
    const env = createEmptyEnv(scenario);
    env.scenarioMode = true;
    env.state.timestamp = 50_000;
    env.quietRuntimeLogs = true;
    const sourceJ = makeJurisdiction('Ethereum', 1, '11', '12');
    const targetJ = makeJurisdiction('Base', 8453, '21', '22');
    const sourceUser = entity('51');
    const sourceHub = entity('52');
    const targetHub = entity('53');
    const targetUser = entity('54');
    const sourceSigner = addr('81');
    const targetSigner = addr('82');
    const state = makeState(targetUser, targetSigner, targetJ, targetHub);
    const sourceState = makeState(sourceUser, sourceSigner, sourceJ, sourceHub);
    addReplica(env, sourceState, sourceSigner);
    addReplica(env, state, targetSigner);

    const buildRoute = (
      orderId: string,
      options: {
        status?: 'resting' | 'settled' | 'cancelled';
        targetHub?: string;
        withoutTargetPull?: boolean;
        sourceUser?: string;
        sourceHub?: string;
        sourceSigner?: string;
      } = {},
    ) => {
      const routeSourceUser = options.sourceUser ?? sourceUser;
      const routeSourceHub = options.sourceHub ?? sourceHub;
      const route = {
        ...buildPreparedCrossJurisdictionRoute(
          {
            orderId,
            sourceSignerId: options.sourceSigner ?? sourceSigner,
            source: {
              jurisdiction: jref(sourceJ),
              entityId: routeSourceUser,
              counterpartyEntityId: routeSourceHub,
              tokenId: 1,
              amount: 100n,
            },
            target: {
              jurisdiction: jref(targetJ),
              entityId: options.targetHub ?? targetHub,
              counterpartyEntityId: targetUser,
              tokenId: 1,
              amount: 90n,
            },
            status: 'resting',
            createdAt: env.state.timestamp,
            updatedAt: env.state.timestamp,
          },
          { runtimeSeed: 'test-seed', now: env.state.timestamp },
        ),
        status: options.status ?? 'resting',
        ...(options.status === undefined || options.status === 'resting'
          ? {
              cumulativeFillRatio: 0x1234,
            }
          : {}),
      };
      if (options.withoutTargetPull) delete route.targetPull;
      return route;
    };

    return { env, state, targetHub, buildRoute };
  };

  test('route-bound disputeStart fails loudly before touching an unknown route', async () => {
    const env = createEmptyEnv('cross-route-bound-dispute-missing');
    env.scenarioMode = true;
    env.quietRuntimeLogs = true;
    const sourceUser = entity('55');
    const sourceHub = entity('56');
    const signer = addr('82');
    const state = makeState(sourceUser, signer, makeJurisdiction('Ethereum', 1, '11', '12'), sourceHub);

    const refused = await applyEntityTx(env, state, {
      type: 'disputeStart',
      data: { counterpartyEntityId: sourceHub, crossJurisdictionRouteId: 'missing-route' },
    });
    expect(refused.skippedError).toContain('DISPUTE_START_CROSS_J_ROUTE_MISSING:missing-route');
  });

  test('route-bound disputeStart rejects a route from another bilateral account', async () => {
    const fixture = makeTargetDisputeRouteSelectionFixture('cross-route-bound-role-mismatch');
    const route = fixture.buildRoute('wrong-target-account', { targetHub: entity('99') });
    fixture.state.crossJurisdictionSwaps?.set(route.orderId, route);
    const refused = await applyEntityTx(fixture.env, fixture.state, {
      type: 'disputeStart',
      data: { counterpartyEntityId: fixture.targetHub, crossJurisdictionRouteId: route.orderId },
    });
    expect(refused.skippedError).toContain(`DISPUTE_START_CROSS_J_ROUTE_ROLE_MISMATCH:${route.orderId}`);
  });

  test('route-bound disputeStart requires source and target pulls', async () => {
    const fixture = makeTargetDisputeRouteSelectionFixture('cross-route-bound-pulls-missing');
    const route = fixture.buildRoute('no-target-pull', { withoutTargetPull: true });
    fixture.state.crossJurisdictionSwaps?.set(route.orderId, route);
    const refused = await applyEntityTx(fixture.env, fixture.state, {
      type: 'disputeStart',
      data: { counterpartyEntityId: fixture.targetHub, crossJurisdictionRouteId: route.orderId },
    });
    expect(refused.skippedError).toContain(`DISPUTE_START_CROSS_J_PULLS_MISSING:${route.orderId}`);
  });
});
