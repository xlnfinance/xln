import { expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { GasChoice, gasFee, gasOfAll, gasPickIssue, type GasPick, type GasPrice } from './GasChoice';

const GWEI = 10n ** 9n;
const price: GasPrice = { units: 1_000_000n, later: [], perUnit: 21n * GWEI, tip: GWEI, highest: 200n * GWEI };
const pick = (speed: GasPick['speed'], perUnit = '', tip = ''): GasPick => ({ speed, perUnit, tip });
const render = (value: GasPrice, choice: GasPick, chainId: number, native: bigint | null, depository?: string) => renderToStaticMarkup(
  <GasChoice price={value} pick={choice} onPick={() => {}} chainId={chainId} depository={depository} network="Here" native={native} sponsored={false} />,
);

test('three speeds stay around the price of the network and below what the wallet signs', () => {
  expect((['slow', 'normal', 'fast'] as const).map(speed => gasFee(price, pick(speed)))).toEqual([
    { perUnit: 27n * GWEI / 2n, tip: GWEI }, { perUnit: 21n * GWEI, tip: GWEI }, { perUnit: 32n * GWEI, tip: 2n * GWEI },
  ]);
  expect(gasFee({ ...price, highest: 25n * GWEI }, pick('fast'))).toEqual({ perUnit: 25n * GWEI, tip: 2n * GWEI });
});

test('an own price is taken exactly, and one that cannot be signed says why', () => {
  expect(gasFee(price, pick('own', '30.5', '0'))).toEqual({ perUnit: 30_500_000_000n, tip: 0n });
  expect(gasPickIssue(price, pick('own', '30.5', '0'))).toBeNull();
  expect(gasPickIssue(price, pick('own', 'much', '1'))).toContain('Enter both fees');
  expect(gasPickIssue(price, pick('own', '1', '2'))).toContain('cannot be above it');
  expect(gasPickIssue(price, pick('own', '201', '1'))).toContain('no fee above 200 gwei');
});

test('the total is said in the coin of the network and in dollars, and one price needs no choice', () => {
  const evm = render(price, pick('normal'), 1, 10n ** 18n);
  expect(evm).toContain('0.021 ETH, $');
  expect(evm).toMatch(/You have.*1 ETH, \$/);
  const tron = render({ units: 1_000_000n, later: [], perUnit: 100n, tip: null, highest: null }, pick('normal'), 728126428, null);
  expect(tron).toContain('100 TRX, $');
  expect(tron).not.toContain('gas-fast');
  expect(gasFee({ units: 1n, later: [], perUnit: 100n, tip: null, highest: null }, pick('fast'))).toBeNull();
});

test('two transactions say what the first can cost and what both take at this price', () => {
  const both = { ...price, later: [8_000_000n] };
  const html = render(both, pick('normal'), 1, 10n ** 18n);
  expect(html).toContain('Most you can pay for the first of 2 transactions');
  expect(html).toMatch(/data-testid="gas-total">0\.021 ETH/);
  expect(html).toMatch(/All 2, if the price stays.*data-testid="gas-total-all">0\.189 ETH/);
  expect(gasOfAll(both)).toBe(9_000_000n);
  expect(render(price, pick('normal'), 1, 10n ** 18n)).not.toContain('gas-total-all');
});

test('an unlisted EVM network shows its own units without a borrowed dollar quote', () => {
  const html = render(price, pick('normal'), 31339, 10n ** 18n);
  expect(html).toContain('0.021 native coin');
  expect(html).not.toMatch(/ETH|\$[0-9]/);
});

test('before balances load the selected deployment alone determines the gas label and rate', async () => {
  const { useApp } = await import('../runtime/store');
  const { getJurisdictionStackId } = await import('@xln/core/jurisdiction/machine/jurisdiction-stack');
  const { activeVaultId, vaults, externalWallet, networks } = useApp.getState();
  const chainId = 31337;
  const manual = `0x${'ab'.repeat(20)}`;
  const sameTicker = `0x${'cd'.repeat(20)}`;
  const listed = `0x${'ef'.repeat(20)}`;
  const networkTickers = {
    [getJurisdictionStackId({ chainId, depositoryAddress: manual })]: 'XYZ',
    [getJurisdictionStackId({ chainId, depositoryAddress: sameTicker })]: 'ETH',
  };
  const saved = { id: 'local', name: 'Wallet', kind: 'test' as const, createdAt: 1, networkTickers };
  try {
    useApp.setState({
      activeVaultId: saved.id, vaults: [saved], externalWallet: null,
      networks: new Map([['Ethereum', { name: 'Ethereum', chainId, currency: 'ETH', open: true }]]),
    });
    const quote = (depository: string) => render(price, pick('normal'), chainId, null, depository);
    expect(quote(manual)).toContain('0.021 XYZ');
    expect(quote(manual)).not.toMatch(/ETH|\$[0-9]/);
    expect(quote(sameTicker)).toContain('0.021 ETH');
    expect(quote(sameTicker)).not.toMatch(/\$[0-9]/);
    expect(quote(listed)).toContain('0.021 ETH, $');
  } finally {
    useApp.setState({ activeVaultId, vaults, externalWallet, networks });
  }
});
