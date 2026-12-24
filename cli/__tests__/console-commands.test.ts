/** What a console command does to a real Account: a wallet, a Hub and another customer, each a Runtime of its own, on real contracts. */
import { ZeroHash } from 'ethers';
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { milliWeth, openEvilStand, USDC, usdc, WETH, type EvilStand } from '../../core/__tests__/stand/evil-hub/stand';
import { ERC20Mock__factory } from '../../jurisdictions/typechain-types/index.ts';
import { RuntimeP2P } from '../../core/node/network/p2p/p2p';
import { runOperation } from '../lib/actions/operations';
import { formatAccountsPanel } from '../lib/accounts';
import type { CliSession } from '../lib/session';

const LIMIT = 60_000;
let stand: EvilStand;
let session: CliSession;

beforeEach(async () => {
  stand = await openEvilStand();
  const { person, payFromHub, until, agrees, money } = stand;
  await payFromHub(person, usdc(100));
  await until('the money of the wallet', () => agrees(person) && money().total === usdc(100));
  person.env.infrastructure!.p2p = new RuntimeP2P({
    env: person.env, runtimeId: person.signer, relayUrls: [], onEntityInputs: () => {}, onGossipProfiles: () => {},
  });
  const jurisdictionName = [...person.env.state.jReplicas.keys()][0]!;
  session = {
    env: person.env, entityId: person.id, signerId: person.signer, jurisdictionName,
    settings: { barStyle: 'closed', apiBase: 'http://127.0.0.1', dbPath: '', homeDir: '', socketPath: '', profileName: 'wallet' },
    identity: {
      mnemonic: '', runtimeId: person.signer, signerAddress: person.signer, privateKeyHex: '', privateKeyBytes: new Uint8Array(),
      label: 'wallet', entityId: person.id,
    },
  };
}, LIMIT);

afterEach(() => stand.close(), LIMIT);

/** The command waits for the Runtime, which works here only while the stand turns it. */
const run = async <T>(command: Promise<T>): Promise<T> => {
  let ended = false;
  const end = (): void => { ended = true; };
  command.then(end, end);
  await stand.until('the command ends', () => ended);
  return command;
};

test('swap places the order that the Hub then fills', async () => {
  const { hub, person, other, openMarket, account, until, agrees, offer, money } = stand;
  await openMarket();
  await run(runOperation(session, {
    op: 'swap', hubEntityId: hub.id, giveTokenId: USDC, wantTokenId: WETH, giveAmountText: '50', wantAmountText: '0.02',
  }));
  await until('the order rests', () => agrees(person) && account(hub, person).state.swapOffers.size === 1);
  await offer(other, 'takes-it', [WETH, milliWeth(20)], [USDC, usdc(50)]);
  await until('the fill', () => agrees(person) && money(person, WETH).total === milliWeth(20));
  expect(money(person, USDC).total).toBe(usdc(50));
}, LIMIT);

test('a token listed after genesis is counted by the network list, not by the built-in one', async () => {
  const { hub, person, openMarket, account, until, agrees, act } = stand;
  const { adapter } = hub;
  await openMarket();
  // The built-in catalogue calls token 4 TRX, with 6 decimals.
  const LATE = 4;
  const operation = {
    op: 'swap', hubEntityId: hub.id, giveTokenId: USDC, wantTokenId: LATE, giveAmountText: '50', wantAmountText: '1.6',
  } as const;
  await expect(runOperation(session, operation)).rejects.toThrow('Token #4 is not listed');

  const token = await new ERC20Mock__factory(adapter.signer).deploy('Late Coin', 'LATE', 8, 10n ** 15n);
  await token.waitForDeployment();
  await (await token.approve(adapter.addresses.depository, 1n)).wait();
  await (await adapter.depository.adminRegisterExternalToken({
    entity: ZeroHash, contractAddress: await token.getAddress(), externalTokenId: 0, tokenType: 0, internalTokenId: 0, amount: 1n,
  })).wait();
  await until('the wallets read the new token', () => [person, hub].every(({ env }) =>
    env.state.jReplicas.get(session.jurisdictionName)?.tokenRegistry?.some(entry => entry.tokenId === LATE)));
  await act(person, { type: 'extendCredit', data: { counterpartyEntityId: hub.id, tokenId: LATE, amount: 10n ** 10n } });
  await until('credit', () => agrees(person) && account(person, hub).state.deltas.has(LATE));

  await run(runOperation(session, operation));
  await until('the order rests', () => agrees(person) && account(hub, person).state.swapOffers.size === 1);
  const [offer] = account(hub, person).state.swapOffers.values();
  expect(offer).toMatchObject({ giveAmount: usdc(50), wantAmount: 160_000_000n, giveTokenDecimals: 6, wantTokenDecimals: 8 });
  expect(formatAccountsPanel(session, false)).toContain('100.0 LATE');
  expect((await runOperation(session, { op: 'history' })).text).toContain('1.6 LATE');
}, LIMIT);
