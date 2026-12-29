import { expect, test } from 'bun:test';
import { networkInput, readNetworkLink, shareNetworkLink, type NetworkDraft } from './network-input';

const draft: NetworkDraft = {
  name: 'custom-chain', rpc: 'https://rpc.example.test', chainId: '31339', ticker: 'ETH', blockTimeMs: '1000', deploymentBlock: '1',
  contracts: {
    depository: '0x1111111111111111111111111111111111111111',
    entityRegistry: '0x2222222222222222222222222222222222222222',
    account: '0x3333333333333333333333333333333333333333',
    clauseEvaluator: '0x4444444444444444444444444444444444444444',
  },
};

test('network import rejects ambiguous chain and deployment boundaries before admission', () => {
  for (const value of ['0', '1.5', 'NaN', '9007199254740992']) {
    expect(() => networkInput({ ...draft, chainId: value })).toThrow();
    expect(() => networkInput({ ...draft, deploymentBlock: value })).toThrow();
  }
  expect(() => networkInput({ ...draft, contracts: { ...draft.contracts, depository: '0x0000000000000000000000000000000000000000' } })).toThrow();
});

test('network import never deploys contracts and rejects embedded RPC credentials', () => {
  expect(networkInput(draft).runtimeTxs[0]).toMatchObject({ type: 'importJ', data: { name: 'custom-chain', chainId: 31339, rpcs: ['https://rpc.example.test/'], contracts: draft.contracts } });
  expect(() => networkInput({ ...draft, rpc: 'https://password@rpc.example.test' })).toThrow();
  expect(() => networkInput({ ...draft, rpc: 'file:///tmp/rpc' })).toThrow();
});

test('an invitation cannot choose a different XLNC endpoint or send the testnet through the public service', () => {
  expect(() => networkInput({ ...draft, chainId: '2050' })).toThrow('XLNC_RPC_PROFILE_MISMATCH');
  expect(() => networkInput({ ...draft, chainId: '391337', rpc: 'https://xln.finance/rpc3' }))
    .toThrow('XLNC_LOCAL_FULL_NODE_REQUIRED');
});

test('network proposals keep the React basename and all form values in the fragment except the private RPC', () => {
  for (const base of ['/', '/ui/', '/nested/wallet']) {
    const proposal = { ...draft, name: 'ethereum-testnet', chainId: '31337', rpc: 'http://127.0.0.1:20740/provider-key' };
    const link = new URL(shareNetworkLink(proposal, `https://wallet.example.org${base}?old=1#xlnPair=old`));
    expect(link.href.split('#')[0]).toBe(`https://wallet.example.org${base.replace(/\/$/, '')}/jurisdictions`);
    expect(link.href).not.toMatch(/127\.0\.0\.1|provider-key|xlnPair|old/);
    expect(readNetworkLink(link.hash)).toEqual({ ...proposal, rpc: '' });
    expect(shareNetworkLink({ ...proposal, rpc: '' }, `https://wallet.example.org${base}`)).toBe(link.href);
    expect(proposal.rpc).toContain('provider-key');
  }
});

test('only explicit consent includes a public RPC, and an empty RPC still prevents import', () => {
  const base = 'https://wallet.example.org/ui/';
  const tron = { ...draft, name: 'tron', ticker: 'TRX', chainId: '31338', rpc: 'https://wallet.example.org/rpc2' };
  const withoutRpc = readNetworkLink(new URL(shareNetworkLink(tron, base)).hash);
  expect(withoutRpc).toEqual({ ...tron, rpc: '' });
  expect(() => networkInput(withoutRpc!)).toThrow();
  const proposed = readNetworkLink(new URL(shareNetworkLink(tron, base, true)).hash);
  expect(proposed).toEqual(tron);
  expect(networkInput(proposed!)).toEqual(networkInput(tron));
});

test('a link cannot supply a private RPC or provider key in either direction', () => {
  const base = 'https://wallet.example.org/ui/';
  const { hash } = new URL(shareNetworkLink(draft, base));
  for (const rpc of [
    'http://rpc.example.org', 'https://localhost', 'https://node.local', 'https://rpc.internal',
    'https://127.0.0.1', 'https://10.1.2.3:443', 'https://192.168.1.1', 'https://[::1]', 'https://[fd00::2]',
    'https://rpc.example.org/project/key', 'https://key@rpc.example.org', 'https://rpc.example.org?api=key',
    'https://rpc.example.org/#key', '/rpc2', '',
  ]) {
    expect(shareNetworkLink({ ...draft, rpc }, base)).toBe(base + 'jurisdictions' + hash);
    expect(() => shareNetworkLink({ ...draft, rpc }, base, true)).toThrow();
    expect(() => readNetworkLink(`${hash}&rpc=${encodeURIComponent(rpc)}`)).toThrow();
  }
});

test('unrelated fragments are ignored and invalid proposals never produce partial drafts', () => {
  const base = 'https://wallet.example.org/ui/';
  const { hash } = new URL(shareNetworkLink(draft, base));
  for (const other of ['', '#networks', '#pay/other']) expect(readNetworkLink(other)).toBeNull();
  for (const invalid of [
    '#network', '#network=', '#network=custom-chain', hash + '&chainId=1', hash + '&extra=1', hash + '&',
    hash.replace('31339', '0'), hash.replace('31339', '9007199254740992'), hash.replace('31339', '1e3'),
    hash.replace('custom-chain', 'wrong+name'), hash.replace('custom-chain', 'a'.repeat(3000)),
    hash.replace(draft.contracts.account, '0x' + '0'.repeat(40)), hash.replace('entityRegistry=', 'account='),
  ]) expect(() => readNetworkLink(invalid)).toThrow();
  expect(() => shareNetworkLink({ ...draft, deploymentBlock: '0' }, base)).toThrow();
  expect(() => shareNetworkLink(draft, 'file:///wallet')).toThrow();
});

test('only the importing wallet reuses the ticker of a manual deployment, without assigning it a USD price', async () => {
  const { useApp } = await import('./store');
  const { nativeGasAsset, localNetworkTicker } = await import('./financial/move');
  const { getJurisdictionIdentityRef } = await import('@xln/core/jurisdiction/machine/jurisdiction-runtime');
  const { activeVaultId, vaults } = useApp.getState();
  const request = networkInput({ ...draft, ticker: 'xyz' }).runtimeTxs[0];
  if (request?.type !== 'importJ') throw new Error('Expected a network import');
  const chain = request.data.chainId;
  const { depository, account } = draft.contracts;
  const networkTickers = {
    [getJurisdictionIdentityRef(request.data)]: request.data.ticker,
    [getJurisdictionIdentityRef({ chainId: chain, depositoryAddress: account })]: 'ETH',
  };
  const saved = { id: 'mine', kind: 'test' as const, name: 'Test', createdAt: 1, networkTickers };
  try {
    useApp.setState({ activeVaultId: saved.id, vaults: [saved] });
    const ticker = localNetworkTicker(chain, depository);
    expect(ticker).toBe('XYZ');
    expect(nativeGasAsset(chain, depository)).toMatchObject({ symbol: 'XYZ', decimals: 18, unpriced: true });
    expect(nativeGasAsset(chain, account)).toMatchObject({ symbol: 'ETH', unpriced: true });
    const link = shareNetworkLink({ ...draft, ticker: ticker ?? '' }, 'https://wallet.example.org/ui/');
    expect(readNetworkLink(new URL(link).hash)).toEqual({ ...draft, ticker: 'XYZ', rpc: '' });
    expect(localNetworkTicker(chain + 1, depository)).toBeUndefined();
    useApp.setState({ activeVaultId: 'other' });
    expect(localNetworkTicker(chain, depository)).toBeUndefined();
  } finally {
    useApp.setState({ activeVaultId, vaults });
  }
});
