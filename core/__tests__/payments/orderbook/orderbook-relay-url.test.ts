import { expect, test } from 'bun:test';
import { resolveOrderbookRelayWsUrl } from '../../../../frontend/src/lib/components/Trading/orderbook-relay-url';
import { resolveOrchestratorSocketType } from '../../../node/orchestrator/orchestrator-types';

const localHttps = {
  protocol: 'https:',
  host: 'localhost:8080',
  hostname: 'localhost',
  origin: 'https://localhost:8080',
};

test('orderbook relay resolver uses local relay only when no explicit relay is provided', () => {
  expect(resolveOrderbookRelayWsUrl('', localHttps)).toEqual({
    url: 'wss://localhost:8080/relay?protocol=market',
    explicit: false,
    usedDefault: true,
    unavailableReason: '',
  });
});

test('orderbook relay resolver converts trusted explicit relay URLs', () => {
  expect(resolveOrderbookRelayWsUrl('https://localhost:8082/relay', localHttps)).toMatchObject({
    url: 'wss://localhost:8082/relay?protocol=market',
    explicit: true,
    usedDefault: false,
    unavailableReason: '',
  });
  expect(resolveOrderbookRelayWsUrl('/relay', localHttps)).toMatchObject({
    url: 'wss://localhost:8080/relay?protocol=market',
    explicit: true,
    usedDefault: false,
    unavailableReason: '',
  });
});

test('orderbook relay resolver rejects explicit remote relay without falling back', () => {
  expect(resolveOrderbookRelayWsUrl('wss://remote.example/relay', localHttps)).toEqual({
    url: null,
    explicit: true,
    usedDefault: false,
    unavailableReason: 'Relay unavailable for selected hub',
  });
});

test('orchestrator sends peer challenges only to peer relay sockets', () => {
  expect(resolveOrchestratorSocketType('market')).toBe('market');
  expect(resolveOrchestratorSocketType(null)).toBe('relay');
  expect(resolveOrchestratorSocketType('unknown')).toBe('relay');
});

test('desktop books proxy only the selected stack relay before adding the market query', () => {
  const local = new URL('http://127.0.0.1:49152');
  const desktop = { shell: 'electron', stackOrigin: 'https://xln.finance' };
  const hub = 'wss://xln.finance/relay';
  expect(resolveOrderbookRelayWsUrl(hub, local).url).toBeNull();
  expect(resolveOrderbookRelayWsUrl(hub, local, desktop)).toMatchObject({
    url: 'ws://127.0.0.1:49152/relay?protocol=market', explicit: true, usedDefault: false,
  });
  for (const other of ['ws://xln.finance/relay', 'wss://other.example/relay', hub + '/other', hub + '?protocol=peer']) {
    expect(resolveOrderbookRelayWsUrl(other, local, desktop).url).toBeNull();
  }
  expect(resolveOrderbookRelayWsUrl(hub, local, { ...desktop, stackOrigin: 'http://localhost:8080' }).url).toBeNull();
  expect(resolveOrderbookRelayWsUrl(hub, new URL('https://other.example'), desktop).url).toBeNull();
});
