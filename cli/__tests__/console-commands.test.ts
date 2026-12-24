/** What a console command does to a real Account: a wallet, a Hub and another customer, each a Runtime of its own, on real contracts. */
import { ZeroHash } from 'ethers';
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { milliWeth, MINE, openEvilStand, USDC, usdc, WETH, type EvilStand } from '../../core/__tests__/stand/evil-hub/stand';
import { ERC20Mock__factory } from '../../jurisdictions/typechain-types/index.ts';
import { enqueueRuntimeInput, startRuntimeLoop, stopRuntimeLoopAndWait } from '../../core/runtime';
import { RuntimeP2P } from '../../core/node/network/p2p/p2p';
import { runOperation } from '../lib/actions/operations';
import { recoveryReplica } from '../../core/scenarios/payments/htlc-recovery-network';
import { formatAccountsPanel } from '../lib/accounts';
import type { WalletOperation } from '../lib/daemon/protocol';
import type { CliSession } from '../lib/session';

const LIMIT = 60_000;
let stand: EvilStand;
let session: CliSession;

beforeEach(async () => {
  stand = await openEvilStand();
  const { person, payFromHub, openMarket, agrees, money } = stand;
  await payFromHub(person, usdc(100));
  await stand.until('the money of the wallet', () => agrees(person) && money().total === usdc(100));
  await openMarket();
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
  person.env.scenarioMode = false;
  startRuntimeLoop(person.env);
}, LIMIT);

afterEach(async () => {
  await stopRuntimeLoopAndWait(stand.person.env, 5_000);
  await stand.close();
}, LIMIT);

/** The wallet turns its own loop on the real clock, as in the console. The stand turns the other two. */
const until = (label: string, ready: () => boolean | Promise<boolean>): Promise<void> =>
  stand.until(label, async () => {
    await stand.person.adapter.pollNow?.();
    return ready();
  }, [stand.hub, stand.other], 2_000);

const run = async (op: WalletOperation): Promise<string> => {
  const command = runOperation(session, op);
  let ended = false;
  const end = (): void => { ended = true; };
  command.then(end, end);
  await until(`the command ${op.op} ends`, () => ended);
  return (await command).text;
};

test('swap places the order that the Hub then fills', async () => {
  const { hub, person, other, account, agrees, offer, money } = stand;
  await run({
    op: 'swap', hubEntityId: hub.id, giveTokenId: USDC, wantTokenId: WETH, giveAmountText: '50', wantAmountText: '0.02',
  });
  await until('the order rests', () => agrees(person) && account(hub, person).state.swapOffers.size === 1);
  await offer(other, 'takes-it', [WETH, milliWeth(20)], [USDC, usdc(50)]);
  await until('the fill', () => agrees(person) && money(person, WETH).total === milliWeth(20));
  expect(money(person, USDC).total).toBe(usdc(50));
}, LIMIT);

test('a token listed after genesis is counted by the network list, not by the built-in one', async () => {
  const { hub, person, account, agrees } = stand;
  const { adapter } = hub;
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
  enqueueRuntimeInput(person.env, { runtimeTxs: [], entityInputs: [{ entityId: person.id, signerId: person.signer, entityTxs: [
    { type: 'extendCredit', data: { counterpartyEntityId: hub.id, tokenId: LATE, amount: 10n ** 10n } },
  ] }] });
  await until('credit', () => agrees(person) && account(person, hub).state.deltas.has(LATE));

  await run(operation);
  await until('the order rests', () => agrees(person) && account(hub, person).state.swapOffers.size === 1);
  const [offer] = account(hub, person).state.swapOffers.values();
  expect(offer).toMatchObject({ giveAmount: usdc(50), wantAmount: 160_000_000n, giveTokenDecimals: 6, wantTokenDecimals: 8 });
  expect(formatAccountsPanel(session, false)).toContain('100.0 LATE');
  expect((await runOperation(session, { op: 'history' })).text).toContain('1.6 LATE');
}, LIMIT);

test('move waits in the batch, and only batch sign sends it to the chain', async () => {
  const { hub, person, account, reserve } = stand;
  await hub.adapter.debugFundReserves(person.id, USDC, usdc(30));
  await until('the reserve of the wallet', () => (recoveryReplica(person).state.reserves.get(USDC) ?? 0n) === usdc(30));
  const address = `0x${'be'.repeat(20)}`;
  await run({ op: 'move', kind: 'r2c', tokenId: USDC, amountText: '10', counterpartyId: hub.id });
  await run({ op: 'move', kind: 'r2r', tokenId: USDC, amountText: '5', to: hub.id });
  await run({ op: 'move', kind: 'r2e', tokenId: USDC, amountText: '1', to: address });
  await expect(run({ op: 'move', kind: 'r2r', tokenId: USDC, amountText: '15', to: hub.id })).rejects.toThrow('was refused');
  await expect(run({ op: 'move', kind: 'r2e', tokenId: USDC, amountText: '1', to: hub.id })).rejects.toThrow('wallet address');
  expect(await run({ op: 'history' })).toMatch(/Refused: r2r  15\.0 USDC .*Insufficient spendable reserve/);
  expect(await reserve(person)).toBe(usdc(30));
  const shown = await run({ op: 'batch', batchOp: 'show' });
  for (const part of [`10.0 USDC from your Reserve into the Account of ${person.id} with ${hub.id}`, `5.0 USDC from your Reserve to the Reserve of ${hub.id}`, `Withdraw 1.0 USDC from your Reserve to ${address}`]) {
    expect(shown).toContain(part);
  }

  await run({ op: 'batch', batchOp: 'sign' });
  await until('the chain takes the batch', async () => (await reserve(person)) === usdc(14));
  await until('the collateral', () => account(person, hub).state.deltas.get(USDC)?.collateral === MINE + usdc(10));

  await run({ op: 'move', kind: 'r2r', tokenId: USDC, amountText: '5', to: hub.id });
  await run({ op: 'batch', batchOp: 'clear' });
  expect(await run({ op: 'batch', batchOp: 'show' })).toBe('The batch is empty.');
  await expect(run({ op: 'batch', batchOp: 'sign' })).rejects.toThrow('nothing to sign');
}, LIMIT);
