import { expect, test } from 'bun:test';
import { isLocalWalletOrigin, hasLocalPairingLink, readLaunchStage, readLocalPairingManifest, readLocalPairingToken, stripLocalPairingLink } from './local-pairing';

const launchOrigin = 'http://localhost:8080';
const pairingToken = 'a'.repeat(43);
const launch = new URL(`/ui/#xlnPair=${pairingToken}`, launchOrigin);

test('only a single launcher fragment on the local wallet can pair', () => {
  expect(isLocalWalletOrigin(new URL('/ui/pay', launch))).toBe(true);
  expect(isLocalWalletOrigin(new URL('/ui-other', launch))).toBe(false);
  expect(hasLocalPairingLink(launch)).toBe(true);
  expect(readLocalPairingToken(launch)).toBe(pairingToken);
  expect(stripLocalPairingLink(launch).href).toBe(`${launchOrigin}/ui/`);
  expect(readLaunchStage(launch)).toBeNull();
  for (const stage of ['create', 'formation'] as const) {
    const setup = new URL(`${launch.href}&xlnOnboarding=${stage}`);
    expect(readLocalPairingToken(setup)).toBe(pairingToken);
    expect(readLaunchStage(setup)).toBe(stage);
    expect(stripLocalPairingLink(setup).href).toBe(`${launchOrigin}/ui/`);
  }

  for (const href of [
    `https://xln.finance/ui/#xlnPair=${pairingToken}`,
    `${launchOrigin}/ui/pay#xlnPair=${pairingToken}`,
    `${launchOrigin}/app#xlnPair=${pairingToken}`,
    `${launchOrigin}/ui/?xlnPair=${pairingToken}`,
    `${launch.href}&xlnPair=${pairingToken}`,
    `${launch.href}&xlnOnboarding=other`,
    `${launch.href}&xlnOnboarding=create&xlnOnboarding=create`,
    `${launch.href}&runtime=remote&ws=wss://example.com`,
  ]) {
    const url = new URL(href);
    expect(hasLocalPairingLink(url)).toBe(true);
    expect(() => readLocalPairingToken(url)).toThrow();
    expect(stripLocalPairingLink(url).href).not.toContain(pairingToken);
  }
  for (const suffix of ['?xlnOnboarding=create', '#xlnOnboarding=create']) {
    expect(hasLocalPairingLink(new URL('/ui/' + suffix, 'https://xln.finance'))).toBe(false);
  }
  const invoice = new URL('/ui/#pay/an-invoice', launchOrigin);
  expect(hasLocalPairingLink(invoice)).toBe(false);
  expect(stripLocalPairingLink(invoice).href).toBe(invoice.href);
});

test('paired manifests can only open the issuing daemon RPC', () => {
  const token = `xlnra1.full.${Date.now() + 60_000}.a.a.a.a`;
  const manifest = (...endpoints: string[]) => ({ manifest: {
    v: 1,
    entries: endpoints.map(wsUrl => ({ label: 'Local xln', access: 'admin', wsUrl, token })),
  } });
  expect(readLocalPairingManifest(launch, manifest('ws://localhost:8080/rpc')))
    .toEqual({ wsUrl: 'ws://localhost:8080/rpc', token });
  for (const endpoint of ['wss://xln.finance/rpc', 'ws://localhost:8081/rpc', 'ws://localhost:8080/ws']) {
    expect(() => readLocalPairingManifest(launch, manifest(endpoint))).toThrow();
  }
  expect(() => readLocalPairingManifest(launch, manifest('ws://localhost:8080/rpc', 'ws://localhost:8080/rpc'))).toThrow();
});

test('no page tells a person to type xlnfinance, a command that nobody has', async () => {
  for (const file of ['local-pairing.ts', 'commands.ts', '../screens/Gate.tsx'])
    expect(await Bun.file(new URL(file, import.meta.url)).text()).not.toMatch(/with xlnfinance/);
});
