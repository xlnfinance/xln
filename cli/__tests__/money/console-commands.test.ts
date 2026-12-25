/** What a console command does to a real Account: a wallet, a Hub and another customer, each a Runtime of its own, on real contracts. */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ZeroHash } from 'ethers';
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { milliWeth, MINE, openEvilStand, USDC, usdc, WETH, type EvilStand } from '../../../core/__tests__/stand/evil-hub/stand';
import { ERC20Mock__factory } from '../../../jurisdictions/typechain-types/index.ts';
import { enqueueRuntimeInput, startRuntimeLoop, stopRuntimeLoopAndWait } from '../../../core/runtime';
import { RuntimeP2P } from '../../../core/node/network/p2p/p2p';
import { runOperation } from '../../lib/actions/operations';
import { decodeLendingState } from '../../../core/node/api/lending/wallet';
import { handleLendingStateRequest } from '../../../core/node/api/server/entities/lending';
import { recoveryReplica } from '../../../core/scenarios/payments/htlc-recovery-network';
import { formatAccountsPanel } from '../../lib/accounts';
import { callDaemon } from '../../lib/daemon/client';
import { startDaemonServer } from '../../lib/daemon/server';
import type { WalletOperation } from '../../lib/daemon/protocol';
import { decodeUint768 } from '../../../core/protocol/crypto/abi-money';
import type { CliSession } from '../../lib/session';

const LIMIT = 60_000;
const clock = Date.now;
let stand: EvilStand;
let session: CliSession;
let hubIsGone = false;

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
  Date.now = clock;
  hubIsGone = false;
  await stopRuntimeLoopAndWait(stand.person.env, 5_000);
  await stand.close();
}, LIMIT);

/** The wallet turns its own loop on the real clock, as in the console. The stand turns the other two. */
const until = (label: string, ready: () => boolean | Promise<boolean>): Promise<void> =>
  stand.until(label, async () => {
    await stand.person.adapter.pollNow?.();
    return ready();
  }, hubIsGone ? [stand.other] : [stand.hub, stand.other], 2_000, 0);

const run = async (op: WalletOperation): Promise<string> => {
  const command = runOperation(session, op);
  let ended = false;
  const end = (): void => { ended = true; };
  command.then(end, end);
  await until(`the command ${op.op} ends`, () => ended);
  return (await command).text;
};

const trustHub = (tokenId: number, amount: bigint): void => enqueueRuntimeInput(stand.person.env, { runtimeTxs: [], entityInputs: [{
  entityId: stand.person.id, signerId: stand.person.signer,
  entityTxs: [{ type: 'extendCredit', data: { counterpartyEntityId: stand.hub.id, tokenId, amount } }],
}] });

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

test('cancel asks the Hub to withdraw an order, and orders shows what is open', async () => {
  const { hub, person, account, agrees, money } = stand;
  expect(await run({ op: 'orders' })).toBe('You have no open orders.');
  await run({ op: 'swap', hubEntityId: hub.id, giveTokenId: USDC, wantTokenId: WETH, giveAmountText: '50', wantAmountText: '0.02' });
  await until('the order rests', () => agrees(person) && account(hub, person).state.swapOffers.size === 1);
  const [offer] = account(person, hub).state.swapOffers.values();
  expect(await run({ op: 'orders' })).toBe(`${offer!.offerId}  give 50.0 USDC for 0.02 WETH  hub ${hub.id}`);
  await expect(run({ op: 'cancel-order', offerId: 'nobody' })).rejects.toThrow('You have no open order nobody');
  await run({ op: 'cancel-order', offerId: offer!.offerId });
  await until('the order is withdrawn', () => agrees(person) && account(person, hub).state.swapOffers.size === 0 && account(hub, person).state.swapOffers.size === 0);
  expect(await run({ op: 'orders' })).toBe('You have no open orders.');
  expect(money().total).toBe(usdc(100));
}, LIMIT);

test('dispute says first what comes back from where, and the contract then pays exactly that', async () => {
  const { hub, person, other, account, reserve, passTime, act, payFromHub, agrees, money } = stand;
  // The Hub owes 130: 100 in collateral. Of the other 30 its Reserve can pay only 20.
  const height = account(person, hub).currentHeight;
  trustHub(USDC, usdc(500));
  await until('credit', () => agrees(person) && account(person, hub).currentHeight > height);
  await payFromHub(person, usdc(30));
  await until('the money', () => agrees(person) && money().total === usdc(130));
  await act(hub, { type: 'r2r', data: { toEntityId: other.id, tokenId: USDC, amount: await reserve(hub) - usdc(20) } }, { type: 'j_broadcast', data: {} });
  await until('the Reserve of the Hub', async () => (await reserve(hub)) === usdc(20));

  const dispute = { op: 'dispute', counterpartyId: hub.id } as const;
  const shown = await run({ ...dispute, disputeOp: 'show' });
  for (const part of ['There is no dispute.', 'From collateral to your Reserve: 100.0 USDC', 'the Reserve of the other side to yours: 20.0 USDC', 'May stay a debt to you: 10.0 USDC']) {
    expect(shown).toContain(part);
  }
  expect(await run({ ...dispute, disputeOp: 'start' })).toContain('Nothing is frozen yet');
  expect(account(person, hub).status).toBe('active');
  await expect(run({ ...dispute, disputeOp: 'finish' })).rejects.toThrow('There is no dispute.');

  expect(await run({ ...dispute, disputeOp: 'start', confirmed: true })).toContain('May stay a debt to you: 10.0 USDC');
  await until('the dispute is in the batch', async () => (await run({ op: 'batch', batchOp: 'show' })).includes(`Start a dispute with ${hub.id}`));
  expect(account(person, hub).activeDispute?.observedOnChain ?? false).toBe(false);
  await run({ op: 'batch', batchOp: 'sign' });
  await until('the dispute is on the chain', () => account(person, hub).activeDispute?.observedOnChain === true);
  await expect(run({ ...dispute, disputeOp: 'finish' })).rejects.toThrow('It can be answered until');

  hubIsGone = true;
  // The wallet works on the clock of the computer, so that clock passes the window together with the chain.
  const over = account(person, hub).activeDispute!.disputeTimeout + 1;
  const passed = over * 1_000 - clock();
  Date.now = () => clock() + passed;
  await passTime(over, [person, other]);
  await until('the end is accepted', () => account(person, hub).activeDispute?.finalizeQueued === true || !account(person, hub).activeDispute);
  expect(await run({ ...dispute, disputeOp: 'finish' })).toMatch(/by itself|is sent|closed for good/);
  await until('the contract paid', async () => (await reserve(person)) === usdc(120));
  expect(decodeUint768(await hub.adapter.depository.debtOutstanding(hub.id, USDC))).toBe(usdc(10));
  await until('the wallet knows', async () => (await run({ ...dispute, disputeOp: 'show' })).includes('closed for good'));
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
  trustHub(LATE, 10n ** 10n);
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

test('lend saves, borrows and repays on the terms of the bank', async () => {
  const { hub, person, act, agrees, account } = stand;
  const { chainId, depositoryAddress } = account(person, hub).state.domain;
  const expiresAt = hub.env.state.timestamp + 86_400_000;
  await act(hub, { type: 'lendingSetTerms', data: {
    chainId, depositoryAddress, tokenId: USDC, termId: '1h', savingsInterestBps: 100, loanInterestBps: 250, loanLateMs: 3_600_000, expiresAt,
  } }, { type: 'lendingApprove', data: { borrowerEntityId: person.id, tokenId: USDC, termId: '1h', maxPrincipal: usdc(20), expiresAt } });
  trustHub(USDC, usdc(500));
  await until('credit', () => agrees(person) && account(person, hub).mempool.length === 0);
  const bank = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: req => handleLendingStateRequest({
    req, env: hub.env, headers: { 'content-type': 'application/json' }, activeHubEntityIds: [hub.id],
  }) });
  session.settings.apiBase = `http://127.0.0.1:${bank.port}`;
  const lend = { op: 'lend', hubEntityId: hub.id, tokenId: USDC } as const;
  const state = async () => decodeLendingState(JSON.parse(await run({ op: 'lend-state', hubEntityId: hub.id, tokenId: USDC })), { hubEntityId: hub.id });
  const settled = async (label: string, ready: (now: Awaited<ReturnType<typeof state>>) => boolean) => {
    await until(label, async () => agrees(person) && ready(await state()));
    return state();
  };
  try {
    await expect(run({ ...lend, lendOp: 'offer', amountText: '40' })).rejects.toThrow('The bank offers: --term 1h --rate 1.00.');
    await expect(run({ ...lend, lendOp: 'offer', amountText: '40', term: '1h', rate: '1.5' })).rejects.toThrow('pays only 1.00%');
    await expect(run({ ...lend, lendOp: 'borrow', amountText: '10', term: '1h', rate: '2' })).rejects.toThrow('charges 2.50%');
    await expect(run({ ...lend, lendOp: 'repay' })).rejects.toThrow('no loan');

    await run({ ...lend, lendOp: 'offer', amountText: '40', term: '1h', rate: '1' });
    const saved = await settled('the savings', now => now.savings.some(row => row.status === 'open'));
    expect(saved.savings[0]).toMatchObject({ principalAmount: usdc(40), interestBps: 100, termId: '1h' });

    await run({ ...lend, lendOp: 'borrow', amountText: '10', term: '1h', rate: '3' });
    const lent = await settled('the loan', now => now.loans.some(row => row.status === 'active'));
    expect(lent.loans[0]).toMatchObject({ principalAmount: usdc(10), interestBps: 250 });

    await run({ ...lend, lendOp: 'repay' });
    await settled('the repayment', now => now.loans.every(row => row.status === 'repaid'));

    const before = stand.money(person).total;
    await expect(run({ ...lend, lendOp: 'close' })).rejects.toThrow('you lose 0.4 USDC of interest');
    expect((await state()).savings[0]).toMatchObject({ status: 'open' });
    await run({ ...lend, lendOp: 'close', confirmed: true });
    await settled('the savings are back', now => now.savings.every(row => row.status === 'closed'));
    expect(stand.money(person).total - before).toBe(usdc(40));
    await expect(run({ ...lend, lendOp: 'close', confirmed: true })).rejects.toThrow('no open savings');
  } finally {
    await bank.stop(true);
  }
}, LIMIT);

test('pay, history and status through the daemon do the same as in the console', async () => {
  const { hub, person, other, agrees, money } = stand;
  const home = await mkdtemp(join(tmpdir(), 'xln-console-daemon-'));
  Object.assign(session.settings, { homeDir: home, socketPath: join(home, 'daemon.sock') });
  const daemon = await startDaemonServer(session);
  const ask = async (op: WalletOperation) => {
    const answer = callDaemon(session.settings, op);
    let ended = false;
    const end = (): void => { ended = true; };
    answer.then(end, end);
    await until(`the daemon answers ${op.op}`, () => ended);
    return answer;
  };
  try {
    const pay = { op: 'pay', tokenId: USDC, amountText: '3.5' } as const;
    expect(await ask({ ...pay, to: hub.id, mode: 'direct' })).toMatchObject({ ok: true, result: { status: 'queued' } });
    // Without a mode it pays as the web wallet does, also to somebody who is no direct partner.
    expect(await ask({ ...pay, to: other.id })).toMatchObject({ ok: true });
    await until('both payments', () => agrees(person) && money(person).total === usdc(93) && money(other).total === usdc(3) + 500_000n);

    expect(await ask({ ...pay, to: hub.id, mode: 'someday' })).toMatchObject({ ok: false, error: expect.stringContaining('Unknown payment mode') });
    // A client that still sends base units in the old field must not pay a million times more.
    const old = { op: 'pay', to: hub.id, tokenId: USDC, mode: 'direct', amount: '1000000' } as unknown as WalletOperation;
    expect(await ask(old)).toMatchObject({ ok: false, error: 'Amount is required' });
    const texts = await Promise.all((['status', 'history', 'receive'] as const).map(async op => JSON.stringify((await ask({ op })).result)));
    expect(texts[0]).toContain('out=93.01 USDC');
    expect(texts[1]).toContain('3.5 USDC');
    expect(texts[2]).toContain(person.id);
  } finally {
    await daemon.close();
    await rm(home, { recursive: true, force: true });
  }
}, LIMIT);
