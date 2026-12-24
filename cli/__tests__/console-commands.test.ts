/** What a console command does to a real Account: a wallet, a Hub and another customer, each a Runtime of its own, on real contracts. */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { milliWeth, openEvilStand, USDC, usdc, WETH, type EvilStand } from '../../core/__tests__/stand/evil-hub/stand';
import { RuntimeP2P } from '../../core/node/network/p2p/p2p';
import { placeSwap } from '../lib/actions/swap';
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
  await run(placeSwap(session, {
    hubEntityId: hub.id, giveTokenId: USDC, wantTokenId: WETH, giveAmount: usdc(50), wantAmount: milliWeth(20),
  }));
  await until('the order rests', () => agrees(person) && account(hub, person).state.swapOffers.size === 1);
  await offer(other, 'takes-it', [WETH, milliWeth(20)], [USDC, usdc(50)]);
  await until('the fill', () => agrees(person) && money(person, WETH).total === milliWeth(20));
  expect(money(person, USDC).total).toBe(usdc(50));
}, LIMIT);
