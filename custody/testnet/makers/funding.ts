import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { fetchJson } from '../../../cli/lib/api';
import { FIRST_PAYMENT_WAIT, type TestCoins } from '../coins';
import type { TestAccount } from './accounts';
import type { Exchange } from '../../exchange/exchange';
import { atomsOrZero, NATIVE_ASSETS, units, XLN_ASSETS, type Asset } from '../../bridge/markets';
import type { CustodyStore } from '../../store';

/** Below this share of its target a balance is filled up again. */
const LOW_PERCENT = 85n;
const WALLET_PAUSE = 180_000;
/** After a failure. The hub may only be starting; what the wallet has already is not asked for again. */
const WALLET_RETRY = 60_000;

export type Payment = { user: string; tokenId: number; amount: string };
export type Funded = { account: TestAccount; user: string; targets: Map<string, bigint> };

/**
 * Keeps the balances of the test accounts near their targets. Coins come from the simulated networks, dollars and
 * ether from the public faucet through a real wallet and a real payment. Nothing writes a balance by itself, so the
 * exchange owes only what it has received.
 */
export class Funding {
  private wallet: ReturnType<typeof Bun.spawn> | null = null;
  private walletAgain = 0;

  constructor(
    private readonly store: CustodyStore,
    private readonly exchange: Exchange,
    private readonly coins: TestCoins,
    private readonly options: { api: string; root: string; seedFile: string },
  ) {}

  /** What an account lacks, or nothing while an earlier payment is still on its way. */
  private missing({ user, targets }: Funded, assets: readonly Asset[]): { asset: Asset; amount: bigint }[] {
    const { held } = this.exchange.account(user);
    return assets.flatMap(asset => {
      const target = targets.get(asset.symbol) ?? 0n;
      const has = this.store.getBalanceAmount(user, asset.tokenId) + atomsOrZero(held[asset.symbol] ?? '0', asset);
      const waiting =
        asset.network === 'XLN'
          ? this.store.db
              .query('SELECT 1 FROM deposits WHERE user_id=? AND token_id=? AND credited=0')
              .get(user, asset.tokenId)
          : this.store.db
              .query("SELECT 1 FROM bridge_transfers WHERE owner=? AND symbol=? AND status IN ('confirming','held')")
              .get(user, asset.symbol);
      return waiting || has * 100n >= target * LOW_PERCENT ? [] : [{ asset, amount: target - has }];
    });
  }

  async fill(accounts: readonly Funded[], now = Date.now()): Promise<void> {
    for (const funded of accounts) {
      const lacking = this.missing(funded, NATIVE_ASSETS);
      if (!lacking.length) continue;
      const addresses = await funded.account.addresses();
      for (const { asset, amount } of lacking) {
        const address = addresses.get(asset.symbol)!;
        // The exchange has not heard of the last payment yet. A second one now would pay twice.
        if (!this.coins.quiet(asset.symbol, address, FIRST_PAYMENT_WAIT)) continue;
        this.coins.pay(asset.symbol, address, units(amount, asset));
      }
    }
    if (this.wallet || now < this.walletAgain) return;
    const payments = accounts.flatMap(funded =>
      this.missing(funded, XLN_ASSETS).map(({ asset, amount }): Payment => ({
        user: funded.user,
        tokenId: asset.tokenId,
        amount: amount.toString(),
      })),
    );
    if (payments.length) await this.pay(payments);
  }

  /** A wallet of its own process: it needs a whole node for a few minutes, and nothing after that. */
  private async pay(payments: Payment[]) {
    const recipient = this.store.db
      .query<{ value: string }, []>("SELECT value FROM service_state WHERE key='deposit_recipient'")
      .get()?.value;
    if (!recipient) return;
    // Every start of the network gets a new wallet: the old one belongs to chains that no longer exist.
    const { networkVersion } = await fetchJson<{ networkVersion?: string }>(this.options.api + '/api/jurisdictions');
    if (!networkVersion) throw new Error('TEST_WALLET_NETWORK_VERSION_MISSING');
    const version = createHash('sha256').update(networkVersion).digest('hex').slice(0, 16);
    const home = join(this.options.root, 'wallet ' + version);
    console.info('Test wallet pays', payments.length, 'deposits');
    this.wallet = Bun.spawn([process.execPath, join(import.meta.dir, 'wallet.ts')], {
      env: {
        ...process.env,
        XLN_API_BASE: this.options.api,
        TEST_MAKER_SEED_FILE: this.options.seedFile,
        TEST_WALLET_HOME: home,
        // The store reads this once, while it is imported.
        XLN_DB_PATH: join(home, 'db'),
        XLN_LOG_LEVEL: 'warn',
        TEST_WALLET_RECIPIENT: recipient,
        TEST_WALLET_PAYMENTS: JSON.stringify(payments),
      },
      stdin: 'ignore',
      stdout: 'inherit',
      stderr: 'inherit',
    });
    void this.wallet.exited.then(code => {
      if (code) console.error('Test wallet stopped with code', code);
      this.wallet = null;
      this.walletAgain = Date.now() + (code ? WALLET_RETRY : WALLET_PAUSE);
    });
  }

  async stop() {
    this.wallet?.kill('SIGTERM');
    await this.wallet?.exited;
  }
}
