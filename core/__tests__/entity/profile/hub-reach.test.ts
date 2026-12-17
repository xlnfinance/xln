import { expect, test } from 'bun:test';
import { buildNetworkGraph } from '../../../pathfinding/graph';
import { quoteHtlcPaymentRoute } from '../../../pathfinding/htlc-quote';
import { hubReach } from '../../../entity/profile/hub-reach';
import { verifyProfileSignature } from '../../../entity/profile/profile-signing';
import { buildCryptographicProfileFixture, certifySingleSignerProfileFixture, deriveSingleSignerFixtureEntityId } from '../../helpers/cryptographic-profile';

const domain = { chainId: 31337, depositoryAddress: '0x' + '11'.repeat(20) };
const id = (name: string) => deriveSingleSignerFixtureEntityId('fixture-' + name);
const online = new Set(['a', 'b', 'c', 'd'].map(id));
const own = (...names: string[]) => new Set(names.map(id));
const hub = (name: string, peers: string[], out = 10_000n, incoming = 10_000n, stack = domain) => {
  const signingSeed = 'fixture-' + name;
  return certifySingleSignerProfileFixture(buildCryptographicProfileFixture({
    name, signingSeed, entityId: id(name), isHub: true, jurisdiction: { ...stack, name: 'Local' },
    accounts: peers.map(id).sort().map(counterpartyId => ({
      counterpartyId, domain: stack, tokenCapacities: { 1: { inCapacity: incoming, outCapacity: out } },
    })),
  }), signingSeed);
};

test('two-hop reach counts distinct online hubs, excludes self and caps each edge at the peer report', async () => {
  const amount = 10n ** 26n;
  const profiles = [hub('a', ['b'], amount), hub('b', ['a', 'c'], 12_000n, amount - 1n), hub('c', ['b', 'd']), hub('d', ['c'])];
  for (const profile of profiles) expect((await verifyProfileSignature(profile)).valid).toBe(true);
  const view = hubReach(profiles, online, 1, own('b', 'c'));
  expect(view.get(id('a'))).toEqual({ online: true, peers: 1, reachable: 2, outCapacity: 99n * 10n ** 24n, recommended: false });
  expect(view.get(id('b'))).toEqual({ online: true, peers: 2, reachable: 3, outCapacity: 20_000n, recommended: true });
  expect(view.get(id('c'))?.recommended).toBe(true);
  expect(hubReach([...profiles].reverse(), online, 1, own('b', 'c'))).toEqual(view);
  const offline = hubReach(profiles, new Set([id('a'), id('b')]), 1, own('b', 'c'));
  expect(offline.get(id('c'))).toEqual({ online: false, peers: 0, reachable: 0, outCapacity: 0n, recommended: false });
  expect(offline.get(id('a'))?.recommended).toBe(true);
  expect(offline.get(id('b'))?.recommended).toBe(false);
});

test('a one-sided, duplicate, cross-stack, unsigned or wrong-token report cannot earn a recommendation', () => {
  const a = hub('a', ['b']);
  const b = hub('b', ['a']);
  const unsigned = { ...b, metadata: { ...b.metadata } };
  delete unsigned.metadata.profileHanko;
  const wrongContract = { ...domain, depositoryAddress: '0x' + '22'.repeat(20) };
  const cross = hub('b', ['a'], 10n, 10n, wrongContract);
  const wrongChain = hub('b', ['a'], 10n, 10n, { ...domain, chainId: 31338 });
  for (const profiles of [[a, hub('b', [])], [a, b, b], [a, cross], [a, wrongChain], [a, unsigned]]) {
    expect(hubReach(profiles, online, 1, own('a', 'b')).get(id('a'))?.recommended).toBe(false);
  }
  expect(hubReach([a, b], online, 2, own('a')).get(id('a'))?.reachable).toBe(0);
  expect(hubReach([a, hub('b', ['a'], 1n, 0n)], online, 1, own('a')).get(id('a'))?.peers).toBe(0);
});

test('mutual signatures constrain each direction once, in either input order', async () => {
  const a = hub('a', ['b'], 90_000n, 50_000n);
  const b = hub('b', ['a'], 70_000n, 20_000n);
  const oneSided = hub('b', []);
  const graph = (rows: typeof a[]) => buildNetworkGraph(new Map(rows.map(row => [row.entityId, row])), 1);
  for (const row of [a, b, oneSided]) expect((await verifyProfileSignature(row)).valid).toBe(true);
  for (const rows of [[a, b], [b, a]]) {
    const { edges } = graph(rows);
    expect(edges.get(a.entityId)?.map(e => e.capacity)).toEqual([20_000n]);
    expect(edges.get(b.entityId)?.map(e => e.capacity)).toEqual([50_000n]);
    const directory = hubReach(rows, online, 1, own('a'));
    expect(directory.get(a.entityId)?.outCapacity).toBe(20_000n);
    expect(directory.get(b.entityId)?.outCapacity).toBe(50_000n);
  }
  expect(graph([a, oneSided]).edges.size).toBe(0);
  expect(() => quoteHtlcPaymentRoute([a, oneSided], [id('c'), id('a'), id('b')], 1, 1n))
    .toThrow('HTLC_PAYMENT_PROFILE_TOKEN_NOT_ADVERTISED');
});

test('a cluster that grants itself unlimited credit never takes the recommendation from the operator', () => {
  const fakes = ['f1', 'f2', 'f3', 'f4', 'f5'];
  const cluster = (linked: string[]) => fakes.map(name =>
    hub(name, [...fakes.filter(other => other !== name), ...linked], 10n ** 30n, 10n ** 30n));
  const everyone = own('a', 'b', ...fakes);
  const honest = [hub('a', ['b']), hub('b', ['a'])];
  const alone = hubReach([...honest, ...cluster([])], everyone, 1, own('a', 'b'));
  expect(alone.get(id('f1'))?.reachable).toBeGreaterThan(alone.get(id('a'))?.reachable ?? 0);
  for (const name of fakes) expect(alone.get(id(name))?.recommended).toBe(false);
  for (const name of ['a', 'b']) expect(alone.get(id(name))?.recommended).toBe(true);
  // Claiming a link to an anchor that never signed it back adds nothing.
  const claimed = hubReach([...honest, ...cluster(['a', 'b'])], everyone, 1, own('a', 'b'));
  for (const name of fakes) expect(claimed.get(id(name))?.recommended).toBe(false);
  // With no anchor at all nobody is recommended.
  const unknown = hubReach([...honest, ...cluster([])], everyone, 1, own());
  expect([...unknown.values()].some(row => row.recommended)).toBe(false);
});
