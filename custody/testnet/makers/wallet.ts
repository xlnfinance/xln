import { mkdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import { entropyToMnemonic } from 'bip39';
import { fetchHubs } from '../../../cli/lib/api';
import { findAccount, listAccountViews } from '../../../cli/lib/accounts';
import { openHubAccount } from '../../../cli/lib/actions/open-account';
import { sendPayment } from '../../../cli/lib/actions/pay';
import { saveWallet, walletExists } from '../../../cli/lib/identity';
import { ensureCliProfiles } from '../../../cli/lib/profile-barrier';
import { closeSession, openSession, submitAndWait, type CliSession } from '../../../cli/lib/session';
import { quoteHtlcPaymentRoute } from '../../../core/runtime';
import { atoms, units, XLN_ASSETS, type Asset } from '../../bridge/markets';
import { derive, readSeed } from './accounts';
import type { Payment } from './funding';

/** The most that the public faucet gives at once. */
const GRANT = '100';
/** Requests for one payment: a market gets its first orders soon, not after the last dollar. */
const GRANTS_PER_PAYMENT = 10n;
/** The wallet lets its hub owe it this many dollars. All of it is test money. */
const CREDIT = '1000000';

/** So long nothing may happen in the Account before the wallet closes. */
const QUIET = 5_000;

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(name + ' required');
  return value;
}
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function until(ready: () => boolean, what: string, timeout = 60_000) {
  const end = Date.now() + timeout;
  while (!ready()) {
    if (Date.now() > end) throw new Error('TEST_WALLET_TIMEOUT:' + what);
    await sleep(100);
  }
}

async function open(api: string, homeDir: string, seed: string): Promise<CliSession> {
  mkdirSync(homeDir, { recursive: true, mode: 0o700 });
  const settings = {
    barStyle: 'closed' as const,
    apiBase: api,
    dbPath: required('XLN_DB_PATH'),
    homeDir,
    socketPath: join(homeDir, 'daemon.sock'),
    profileName: 'Test market maker',
  };
  const passphrase = derive(seed, 'passphrase').toString('hex');
  if (!(await walletExists(settings)))
    await saveWallet(settings, {
      mnemonic: entropyToMnemonic(derive(seed, basename(homeDir)).subarray(0, 16).toString('hex')),
      passphrase,
      label: 'Test market maker',
    });
  return openSession(settings, passphrase);
}

/** A hub of our network that also has an Account with the exchange. */
async function chooseHub(session: CliSession, recipient: string): Promise<string> {
  await ensureCliProfiles(session, [recipient], 'TEST_WALLET');
  const profile = session.env.gossip.getProfiles().find(row => row.entityId.toLowerCase() === recipient);
  const partners = new Set(profile?.accounts.map(account => account.counterpartyId.toLowerCase()));
  const hub = (await fetchHubs(session.settings)).find(
    row => row.online && row.roleSource === 'operator-config' && partners.has(row.entityId.toLowerCase()),
  );
  if (!hub) throw new Error('TEST_WALLET_HUB_MISSING');
  return hub.entityId.toLowerCase();
}

async function main() {
  const [api, home, recipient] = ['XLN_API_BASE', 'TEST_WALLET_HOME', 'TEST_WALLET_RECIPIENT'].map(required) as [
    string,
    string,
    string,
  ];
  const payments = JSON.parse(required('TEST_WALLET_PAYMENTS')) as Payment[];
  const session = await open(api, home, readSeed(required('TEST_MAKER_SEED_FILE')));
  const { env, entityId, signerId } = session;
  const hub = await chooseHub(session, recipient);
  const account = () => findAccount(env, entityId, hub);
  const capacity = (tokenId: number, side: 'outCapacity' | 'inCapacity') =>
    listAccountViews(env, entityId, 'closed', false)
      .find(view => view.counterpartyId.toLowerCase() === hub)
      ?.tokens.find(token => token.tokenId === tokenId)?.[side] ?? 0n;
  const idle = () => {
    const current = account();
    return Boolean(current && current.currentHeight > 0 && !current.pendingFrame && !current.mempool.length);
  };
  if (!account()) await openHubAccount(session, hub, atoms(CREDIT, XLN_ASSETS[0]!));
  await until(idle, 'account');

  async function lend(asset: Asset) {
    if (capacity(asset.tokenId, 'inCapacity') > 0n) return;
    const amount = atoms(CREDIT, asset);
    const data = { counterpartyEntityId: hub, tokenId: asset.tokenId, amount };
    await submitAndWait(
      env,
      { runtimeTxs: [], entityInputs: [{ entityId, signerId, entityTxs: [{ type: 'extendCredit', data }] }] },
      () => capacity(asset.tokenId, 'inCapacity') > 0n,
      'credit ' + asset.symbol,
    );
  }

  /** What the wallet had, asked for and paid. Together with what is left it accounts for every cent. */
  const asked = new Map<number, bigint>();
  const paid = new Map<number, bigint>();
  const count = (sums: Map<number, bigint>, id: number, amount: bigint) => sums.set(id, (sums.get(id) ?? 0n) + amount);
  const had = new Map(XLN_ASSETS.map(({ tokenId }) => [tokenId, capacity(tokenId, 'outCapacity')]));

  async function collect(asset: Asset, wanted: bigint) {
    const grant = atoms(GRANT, asset);
    let missing = wanted - capacity(asset.tokenId, 'outCapacity');
    while (missing > 0n) {
      const amount = missing < grant ? missing : grant;
      const response = await fetch(api + '/api/faucet/offchain', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          userEntityId: entityId,
          userRuntimeId: session.identity.runtimeId,
          hubEntityId: hub,
          tokenId: asset.tokenId,
          amount: units(amount, asset),
        }),
        signal: AbortSignal.timeout(30_000),
      });
      if (!response.ok) throw new Error('TEST_WALLET_FAUCET_REFUSED:' + (await response.text()).slice(0, 200));
      count(asked, asset.tokenId, amount);
      missing -= amount;
      // The hub serves visitors at the same time.
      await sleep(100);
    }
    await until(() => capacity(asset.tokenId, 'outCapacity') >= wanted && idle(), 'faucet ' + asset.symbol);
  }

  for (const asset of XLN_ASSETS) if (payments.some(payment => payment.tokenId === asset.tokenId)) await lend(asset);
  const left = payments.map(({ user, tokenId, amount }) => ({ user, tokenId, amount: BigInt(amount) }));
  const profiles = [hub, recipient];
  while (left.length) {
    for (const row of [...left]) {
      const asset = XLN_ASSETS.find(item => item.tokenId === row.tokenId)!;
      const most = atoms(GRANT, asset) * GRANTS_PER_PAYMENT;
      const amount = row.amount < most ? row.amount : most;
      await ensureCliProfiles(session, profiles, 'TEST_WALLET');
      const quote = quoteHtlcPaymentRoute(env.gossip.getProfiles(), [entityId, hub, recipient], row.tokenId, amount);
      await collect(asset, quote.senderLockAmount);
      const before = capacity(row.tokenId, 'outCapacity');
      await sendPayment(session, {
        to: recipient,
        amount,
        tokenId: row.tokenId,
        mode: 'instant',
        hub,
        description: 'uid:' + row.user,
      });
      // The exchange can only answer a wallet that is still here. An unfinished payment would end in a dispute.
      await until(() => account()!.state.locks.size === 0 && idle(), 'payment ' + asset.symbol);
      // The hub gives the money back when the exchange is away. It stays here for the next try.
      if (capacity(row.tokenId, 'outCapacity') >= before) {
        await closeSession(session);
        throw new Error('TEST_WALLET_PAYMENT_RETURNED:' + asset.symbol);
      }
      count(paid, row.tokenId, amount);
      row.amount -= amount;
      if (!row.amount) left.splice(left.indexOf(row), 1);
    }
  }
  // The hub still sends its last frames. A wallet that closes in the middle leaves an answer unsent.
  let quietSince = Date.now();
  await until(() => {
    if (!idle()) quietSince = Date.now();
    return Date.now() - quietSince >= QUIET;
  }, 'last frames');
  await closeSession(session);
  for (const asset of XLN_ASSETS) {
    const sum = (sums: Map<number, bigint>) => units(sums.get(asset.tokenId) ?? 0n, asset);
    const left = units(capacity(asset.tokenId, 'outCapacity'), asset);
    console.info(`Test wallet ${asset.symbol}: had ${sum(had)}, asked ${sum(asked)}, paid ${sum(paid)}, has ${left}`);
  }
  process.exit(0);
}
await main();
