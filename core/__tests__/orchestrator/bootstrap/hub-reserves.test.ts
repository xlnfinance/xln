import { expect, test } from 'bun:test';
import { createJAdapter } from '../../../jurisdiction/adapter';
import { buildHubBootstrapReserveHealth, type HubReserveDeps } from '../../../node/orchestrator/hub/node/hub-reserves';
import { createEmptyEnv } from '../../../runtime';
import { attachLiveJAdapter } from '../../../runtime/j-submit/live-jadapters';
import { addReplica, addr, entity, installJurisdictions, makeJurisdiction, makeState } from '../../helpers/cross-j';

test('hub reserve health stays pending until each entity has its own complete catalog and funded reserves', async () => {
  const env = createEmptyEnv('hub-reserve-health');
  const jurisdiction = makeJurisdiction('Testnet', 31337, '11', '12');
  installJurisdictions(env, jurisdiction);
  const adapter = await createJAdapter({ mode: 'browservm', chainId: 31337 });
  try {
    attachLiveJAdapter(env, jurisdiction.name, adapter);
    const deps: HubReserveDeps = {
      hubName: 'H1',
      deployTokens: false,
      tokenCatalogsByEntityId: new Map(),
      startTiming: () => 0,
      finishTiming: () => {},
    };
    const entries = ['aa', 'bb'].map((byte, index) => {
      const entityId = entity(byte);
      const signerId = addr(byte);
      const state = makeState(entityId, signerId, jurisdiction);
      addReplica(env, state, signerId);
      return { entityId, signerId, name: 'H1', jurisdictionName: jurisdiction.name, primary: index === 0 };
    });
    const catalog = await adapter.getTokenRegistry();
    const health = () => buildHubBootstrapReserveHealth(deps, env, entity('aa'), catalog, entries);
    const cold = buildHubBootstrapReserveHealth(deps, env, entity('aa'), [], entries);
    expect(cold).toMatchObject({ ok: false, targetMet: false, tokens: [] });
    expect(cold.entities?.map(entry => entry.ready)).toEqual([false, false]);
    expect(health().entities?.map(entry => entry.ready)).toEqual([false, false]);
    for (const replica of env.state.eReplicas.values()) {
      for (const token of catalog) replica.state.reserves.set(token.tokenId, 10n ** 30n);
    }
    expect(health().entities?.map(entry => entry.ready)).toEqual([true, false]);
    expect(health()).toMatchObject({ ok: false, targetMet: false });
    deps.tokenCatalogsByEntityId.set(entity('bb'), catalog.slice(0, 2));
    expect(health).toThrow('HUB_TOKEN_CATALOG_INCOMPLETE');
    deps.tokenCatalogsByEntityId.set(entity('bb'), catalog);
    expect(health()).toMatchObject({ ok: true, targetMet: true });
  } finally {
    await adapter.close();
  }
});
