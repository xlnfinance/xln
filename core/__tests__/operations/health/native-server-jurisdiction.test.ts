import { expect, test } from 'bun:test';
import { configuredNativeServerJurisdiction } from '../../../node/api/server/native-jurisdiction';
import type { JurisdictionsData } from '../../../jurisdiction/adapter/kernel/jurisdiction-loader';

const data: JurisdictionsData = {
  version: '1',
  lastUpdated: '2026-10-07',
  defaults: { timeout: 10000, retryAttempts: 3, gasLimit: 10000000 },
  jurisdictions: {
    native: {
      name: 'Native TVM',
      chainId: 2414086651,
      blockTimeMs: 3000,
      mode: 'tron',
      rpc: 'http://127.0.0.1:18545/jsonrpc',
      tronFullHost: 'http://127.0.0.1:19090',
      tronSolidityHost: 'http://127.0.0.1:19091',
      entityRegistryDeploymentBlock: 12,
      contracts: { entityRegistry: `0x${'11'.repeat(20)}`, depository: `0x${'22'.repeat(20)}` },
      explorer: '',
      currency: 'TRX',
      status: 'active',
    },
  },
};

test('native server preserves configured TVM transport and has no implicit signer', () => {
  const selected = configuredNativeServerJurisdiction(data, 'native');
  expect(selected.adapterConfig).toMatchObject({
    mode: 'tron',
    watchOnly: true,
    chainId: data.jurisdictions.native!.chainId,
    tronFullHost: data.jurisdictions.native!.tronFullHost,
  });
  expect(selected.adapterConfig.privateKey).toBeUndefined();
});

test('native server rejects ambiguous active jurisdictions and inactive selection', () => {
  const config = data.jurisdictions.native!;
  expect(() =>
    configuredNativeServerJurisdiction({ ...data, jurisdictions: { one: config, two: config } }, ''),
  ).toThrow('SERVER_JURISDICTION_SELECTION_REQUIRED');
  expect(() =>
    configuredNativeServerJurisdiction(
      { ...data, jurisdictions: { native: { ...config, status: 'inactive' } } },
      'native',
    ),
  ).toThrow('SERVER_JURISDICTION_SELECTION_REQUIRED');
});

test('EVM configuration retains the explicit existing RPC or simulation startup requirement', () => {
  const { mode: _mode, tronFullHost: _full, tronSolidityHost: _solid, ...evm } = data.jurisdictions.native!;
  expect(() => configuredNativeServerJurisdiction({ ...data, jurisdictions: { evm } }, 'evm')).toThrow(
    'JADAPTER_MODE_REQUIRED:set_USE_ANVIL_or_XLN_LOCAL_SIMULATION',
  );
});

test('native REST distinguishes an incomplete path from a failed chain configuration read', async () => {
  const { handleNativeRestProxy } = await import('../../../node/api/server/rpc/tron-proxy');
  const { registerStructuredLogSink } = await import('../../../support/logger');
  const failures: string[] = [];
  const unsubscribe = registerStructuredLogSink(event => {
    if (event.scope === 'server.tron-proxy' && event.level === 'error') failures.push(event.message);
  });
  try {
    const base = 'https://wallet.test/api/tron/2414086651';
    const invalid = await handleNativeRestProxy(new Request(base), {}, () => data);
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toEqual({ error: 'TRON_PROXY_PATH_DENIED' });
    expect(failures).toEqual([]);
    const failed = await handleNativeRestProxy(new Request(base + '/wallet/getnowblock'), {}, () => {
      throw new Error('configuration unavailable');
    });
    expect(failed.status).toBe(502);
    expect(failures).toEqual(['request_failed']);
  } finally {
    unsubscribe();
  }
});

test('native REST proxy pins safe-head and signed-broadcast paths to configured hosts', async () => {
  const { nativeRestUpstream } = await import('../../../node/api/server/rpc/tron-proxy');
  expect(nativeRestUpstream(data, '/api/tron/2414086651/walletsolidity/getnowblock', 'POST')).toBe(
    'http://127.0.0.1:19091/walletsolidity/getnowblock',
  );
  expect(nativeRestUpstream(data, '/api/tron/2414086651/wallet/broadcasthex', 'POST')).toBe(
    'http://127.0.0.1:19090/wallet/broadcasthex',
  );
  // The wallet reads the energy and bandwidth of its signer before it signs, or a call that it cannot pay burns its TRX.
  // The contract says how much of the energy its deployer pays.
  for (const method of ['getaccountresource', 'getcontract']) {
    expect(nativeRestUpstream(data, `/api/tron/2414086651/wallet/${method}`, 'POST')).toBe(
      `http://127.0.0.1:19090/wallet/${method}`,
    );
  }
  // The J watcher binds dispute calldata to a TRON txID through the solidified raw_data.
  expect(nativeRestUpstream(data, '/api/tron/2414086651/walletsolidity/gettransactionbyid', 'POST')).toBe(
    'http://127.0.0.1:19091/walletsolidity/gettransactionbyid',
  );
  // Prepared native wire expiry must compare full/solid headers and both receipt
  // indexes before deciding whether the exact signed transaction can be sent.
  expect(nativeRestUpstream(data, '/api/tron/2414086651/wallet/getblockbynum', 'POST')).toBe(
    'http://127.0.0.1:19090/wallet/getblockbynum',
  );
  expect(nativeRestUpstream(data, '/api/tron/2414086651/walletsolidity/gettransactioninfobyid', 'POST')).toBe(
    'http://127.0.0.1:19091/walletsolidity/gettransactioninfobyid',
  );
  expect(() => nativeRestUpstream(data, '/api/tron/2414086651/walletsolidity/gettransactionbyid', 'GET')).toThrow(
    'TRON_PROXY_METHOD_DENIED',
  );
  expect(() => nativeRestUpstream(data, '/api/tron/2414086651/walletsolidity/broadcasthex', 'POST')).toThrow(
    'TRON_PROXY_METHOD_DENIED',
  );
  for (const path of [
    '/api/tron/1/wallet/getnowblock',
    '/api/tron/2414086651/wallet/gettransactionsign',
    '/api/tron/2414086651/wallet/../getnowblock',
  ]) {
    expect(() => nativeRestUpstream(data, path, 'POST')).toThrow();
  }
  expect(() => nativeRestUpstream(data, '/api/tron/2414086651/wallet/broadcasthex', 'GET')).toThrow(
    'TRON_PROXY_METHOD_DENIED',
  );
});

test('native SDK parameterless reads accept no HTTP body without relaxing write or JSON validation', async () => {
  const { validateNativeRestBody } = await import('../../../node/api/server/rpc/tron-proxy');
  const prefix = '/api/tron/2414086651/';
  for (const operation of ['wallet/getchainparameters', 'wallet/getnowblock', 'walletsolidity/getnowblock']) {
    expect(() => validateNativeRestBody(prefix + operation, '')).not.toThrow();
    expect(() => validateNativeRestBody(prefix + operation, '{}')).not.toThrow();
    for (const body of ['null', '[]', '0', '""', ' ', '{']) {
      expect(() => validateNativeRestBody(prefix + operation, body)).toThrow('TRON_PROXY_JSON_INVALID');
    }
  }
  for (const operation of [
    'wallet/broadcasthex',
    'wallet/triggersmartcontract',
    'wallet/getblockbynum',
    'wallet/gettransactioninfobyid',
    'walletsolidity/gettransactioninfobyid',
    'walletsolidity/gettransactionbyid',
    'walletsolidity/getaccount',
    'wallet/getnowblock/extra',
  ]) {
    expect(() => validateNativeRestBody(prefix + operation, '')).toThrow('TRON_PROXY_JSON_INVALID');
  }
});

test('native public transport keeps the actual browser HTTPS origin, independent of proxy headers', async () => {
  const { resolveNativeTransportHost } = await import('../../../jurisdiction/adapter/kernel/native-host');
  expect(resolveNativeTransportHost('/api/tron/2414086651', 'https://wallet.example')).toBe(
    'https://wallet.example/api/tron/2414086651',
  );
  expect(resolveNativeTransportHost('/api/tron/2414086651', 'http://localhost:8080')).toBe(
    'http://localhost:8080/api/tron/2414086651',
  );
  expect(resolveNativeTransportHost('/api/tron/2414086651')).toBe('/api/tron/2414086651');
  expect(resolveNativeTransportHost('//evil.example', 'https://wallet.example')).toBe('//evil.example');
});

test('native wallet snapshot reads stay on the configured solidity node without opening signing or writes', async () => {
  const { nativeRestUpstream } = await import('../../../node/api/server/rpc/tron-proxy');
  for (const operation of ['getaccount', 'triggerconstantcontract']) {
    const path = `/api/tron/2414086651/walletsolidity/${operation}`;
    expect(nativeRestUpstream(data, path, 'POST')).toBe(`http://127.0.0.1:19091/walletsolidity/${operation}`);
    expect(() => nativeRestUpstream(data, path, 'GET')).toThrow('TRON_PROXY_METHOD_DENIED');
  }
  for (const operation of ['gettransactionsign', 'triggersmartcontract', 'broadcasthex']) {
    expect(() => nativeRestUpstream(data, `/api/tron/2414086651/walletsolidity/${operation}`, 'POST')).toThrow(
      'TRON_PROXY_METHOD_DENIED',
    );
  }
});
