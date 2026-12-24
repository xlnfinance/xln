import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { firstTestnetOpenKey } from '@xln/frontend/lib/utils/control/resetBrowserData';
import { writeSavedCollateralPolicy } from '@xln/frontend/lib/utils/onboarding/onboardingPreferences';
import type { Stack } from './hosted';
import {
  chosenHubIds,
  hubChoices,
  hubOnline,
  keepProtection,
  missingAccounts,
  openingCreditUsd,
  setupProblem,
  startsEmpty,
  suggestedCollateral,
  suggestedHub,
  suggestedNetworks,
  suggestedSetup,
  type CollateralChoice,
} from './wallet-setup';

const chain = (key: string, name: string, chainId: number): Stack['jurisdiction'] => ({
  key, name, chainId, currency: 'ETH', rpcUrl: 'http://localhost/rpc', blockTimeMs: 10_000, entityRegistryDeploymentBlock: 2,
  contracts: { account: 'account', depository: `0x${'ab'.repeat(20)}`, entityRegistry: 'entityRegistry', clauseEvaluator: 'clauseEvaluator' },
});
const home = chain('testnet', 'Testnet', 31337);
const tron = chain('tron', 'Tron', 31338);
const hub = (id: string, name: string, on: Stack['jurisdiction'], extra: Partial<Stack['hubs'][number]> = {}): Stack['hubs'][number] => ({
  entityId: id, name, online: true, operator: true, chainId: on.chainId, depositoryAddress: on.contracts.depository, ...extra,
});
const h1 = hub('h1-home', 'H1', home);
const h1Tron = hub('h1-tron', 'H1', tron);
const h2 = hub('h2-home', 'H2', home);
const policy = { r2cRequestSoftLimit: 700, hardLimit: 8_000, maxFee: 12 };
const stackWith = (...hubs: Stack['hubs']): Stack => ({
  apiBase: 'http://localhost', relayUrl: 'ws://localhost/relay', jurisdiction: home, jurisdictions: [home, tron], hubs,
  jurisdictionsPayload: { defaults: { rebalancePolicyUsd: policy }, jurisdictions: {} },
});
const every = new Set(['testnet', 'tron']);
const keysOf = (stack: Stack, ...names: string[]) =>
  new Set(hubChoices(stack).filter(choice => names.includes(choice.name)).map(choice => choice.key));

const stored = new Map<string, string>();
const previousStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
beforeAll(() => {
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => void stored.set(key, value) },
  });
});
beforeEach(() => stored.clear());
afterAll(() => {
  if (previousStorage) Object.defineProperty(globalThis, 'localStorage', previousStorage);
  else Reflect.deleteProperty(globalThis, 'localStorage');
});

test('a saved wallet is asked again only for its one empty start after its network was cleared here', async () => {
  let lookups = 0;
  const network = () => { lookups += 1; return stackWith(h1); };
  // A wallet with state does not even wait for the network.
  expect(await startsEmpty('wallet', network)).toBe(false);
  expect(lookups).toBe(0);

  stored.set(firstTestnetOpenKey('wallet'), '1');
  expect(await startsEmpty('wallet', network)).toBe(true);
  expect(await startsEmpty('wallet', async () => stackWith(h1))).toBe(true);
  expect(await startsEmpty('other', network)).toBe(false);
  // Without a network a wallet opens only from its own state.
  expect(await startsEmpty('wallet', () => null)).toBe(false);
});

test("the site's hub is one choice on all its networks, and a stranger with its name stays apart", () => {
  const impostor = hub('0xstranger', 'H1', tron, { operator: false });
  const choices = hubChoices(stackWith(impostor, h2, h1, h1Tron));
  expect(choices.map(choice => [choice.name, choice.operator, choice.hubs.map(entry => entry.entityId)])).toEqual([
    ['H1', true, ['h1-home', 'h1-tron']],
    ['H2', true, ['h2-home']],
    ['H1', false, ['0xstranger']],
  ]);
});

test('a hub of another chain or another deployment is not offered', () => {
  const foreign = [
    { ...h2, chainId: 1 },
    { ...h2, depositoryAddress: `0x${'cd'.repeat(20)}` },
  ];
  for (const other of foreign) expect(hubChoices(stackWith(h1, other)).map(choice => choice.name)).toEqual(['H1']);
});

test('the form marks an online hub of this site, the recommended one first, and never a stranger', () => {
  const routing = { peers: 1, reachable: 2, outCapacity: '1', recommended: true };
  const marked = (...hubs: Stack['hubs']) => suggestedHub(hubChoices(stackWith(...hubs)))?.name;
  expect(marked(h1, h2)).toBe('H1');
  expect(marked(h1, { ...h2, routing })).toBe('H2');
  expect(marked({ ...h1, online: false }, h2)).toBe('H2');
  expect(marked({ ...h1, online: false })).toBeUndefined();
  expect(marked({ ...h1, operator: false, routing })).toBeUndefined();
});

test('one Account opens for each chosen hub on each chosen network, and none without a choice', () => {
  const stack = stackWith(h1Tron, h1, h2);
  // The home network comes first, whatever the order of the directory.
  expect(chosenHubIds(stack, keysOf(stack, 'H1'), every)).toEqual(['h1-home', 'h1-tron']);
  expect(chosenHubIds(stack, keysOf(stack, 'H1', 'H2'), new Set(['testnet']))).toEqual(['h1-home', 'h2-home']);
  expect(chosenHubIds(stack, keysOf(stack, 'H1'), new Set(['tron']))).toEqual(['h1-tron']);
  expect(chosenHubIds(stack, new Set(), every)).toEqual([]);
  expect(chosenHubIds(stack, keysOf(stack, 'H1'), new Set())).toEqual([]);
});

test('an explicit choice is never replaced by another hub after a new discovery', () => {
  const chosen = keysOf(stackWith(h1, h2), 'H2');
  for (const later of [stackWith(h1), stackWith(h1, { ...h2, online: false })]) expect(chosenHubIds(later, chosen, every)).toEqual([]);
});

test('an offline hub is no choice, and every chosen network without an Account is named', () => {
  const partly = stackWith(h1, { ...h1Tron, online: false }, h2);
  expect(chosenHubIds(partly, keysOf(partly, 'H1'), every)).toEqual(['h1-home']);
  expect(missingAccounts(partly, keysOf(partly, 'H1'), every)).toEqual(['H1 is offline on Tron, so no account opens there.']);
  expect(missingAccounts(partly, keysOf(partly, 'H1'), new Set(['testnet']))).toEqual([]);
  expect(missingAccounts(partly, keysOf(partly, 'H2'), every)).toEqual(['H2 is not on Tron, so no account opens there.']);

  const offline = stackWith({ ...h1, online: false });
  expect(hubChoices(offline).map(hubOnline)).toEqual([false]);
  expect(chosenHubIds(offline, keysOf(offline, 'H1'), every)).toEqual([]);
});

test('a hub that only named itself may owe a new wallet less', () => {
  expect([openingCreditUsd({ operator: true }), openingCreditUsd({ operator: false })]).toEqual([50_000, 10_000]);
});

test('protection starts on with the limits of the network, then with the last ones used here', async () => {
  const stack = stackWith(h1);
  expect(await suggestedCollateral(stack)).toEqual({ mode: 'autopilot', softLimitUsd: 700, hardLimitUsd: 8_000, maxFeeUsd: 12 });
  // Another wallet on this device was set up by hand. Its limits return, its missing protection does not.
  writeSavedCollateralPolicy({ mode: 'manual', softLimitUsd: 900, hardLimitUsd: 9_000, maxFeeUsd: 20 });
  expect(await suggestedCollateral(stack)).toEqual({ mode: 'autopilot', softLimitUsd: 900, hardLimitUsd: 9_000, maxFeeUsd: 20 });
  // Equal limits are how the engine writes "by hand".
  writeSavedCollateralPolicy({ mode: 'manual', softLimitUsd: 900, hardLimitUsd: 900, maxFeeUsd: 20 });
  expect((await suggestedCollateral(stack)).hardLimitUsd).toBeGreaterThan(900);
});

test('a higher first limit never switches the protection off', () => {
  const published: CollateralChoice = { mode: 'autopilot', softLimitUsd: 500, hardLimitUsd: 10_000, maxFeeUsd: 15 };
  expect(keepProtection(published)).toEqual(published);
  for (const softLimitUsd of [10_000, 12_000]) {
    const signed = keepProtection({ ...published, softLimitUsd });
    expect(signed.softLimitUsd).toBe(softLimitUsd);
    expect(signed.hardLimitUsd).toBeGreaterThan(softLimitUsd);
  }
});

test('the form names what is missing before it can be sent', () => {
  const good: CollateralChoice = { mode: 'autopilot', softLimitUsd: 500, hardLimitUsd: 10_000, maxFeeUsd: 15 };
  expect(setupProblem('Alice', good)).toBeNull();
  expect(setupProblem(' A ', good)).toContain('at least 2 characters');
  expect(setupProblem('A'.repeat(33), good)).toContain('at most 32 characters');
  for (const wrong of [{ softLimitUsd: 0 }, { maxFeeUsd: 0 }, { softLimitUsd: 1.5 }, { maxFeeUsd: Number.NaN }]) {
    expect(setupProblem('Alice', { ...good, ...wrong })).toContain('in whole dollars');
    // By hand no limit is signed, so none can be wrong.
    expect(setupProblem('Alice', { ...good, ...wrong, mode: 'manual' })).toBeNull();
  }
});

test('a new wallet starts on a few networks, however many the site names', () => {
  const many = Array.from({ length: 1_000 }, (_, index) => chain(`n${index}`, `Network ${index}`, 1_000 + index));
  expect(suggestedNetworks({ jurisdictions: many })).toEqual(['n0', 'n1', 'n2']);
});

test('the native apps open the marked hub everywhere under the given name', async () => {
  expect(await suggestedSetup(stackWith(h2, h1, h1Tron), 'My wallet')).toEqual({
    name: 'My wallet',
    hubIds: ['h1-home', 'h1-tron'],
    collateral: { mode: 'autopilot', softLimitUsd: 700, hardLimitUsd: 8_000, maxFeeUsd: 12 },
    networks: ['testnet', 'tron'],
  });
  const strangersOnly = stackWith({ ...h1, operator: false });
  expect((await suggestedSetup(strangersOnly, 'My wallet')).hubIds).toEqual([]);
});
