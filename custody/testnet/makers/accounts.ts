import { createHmac, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { Wallet } from 'ethers';
import { NATIVE_ASSETS } from '../../bridge/markets';
import { xlnLoginMessage, type XlnLoginRequest } from '../../login/xln-login-message';
import type { CustodyStore } from '../../store';

/** One file for all keys of the test makers. It outlives a testnet reset: balances start at zero, accounts do not change. */
export function readSeed(path: string): string {
  if (!existsSync(path)) writeFileSync(path, randomBytes(32).toString('hex'), { mode: 0o600, flag: 'wx' });
  const seed = readFileSync(path, 'utf8').trim();
  if (!/^[0-9a-f]{64}$/.test(seed)) throw new Error('TEST_MAKER_SEED_INVALID');
  return seed;
}
export const derive = (seed: string, name: string) => createHmac('sha256', seed).update(name).digest();

/** An ordinary customer account of the exchange, owned by a key instead of a wallet app. */
export class TestAccount {
  private readonly wallet: Wallet;
  readonly runtimeId: string;

  constructor(
    seed: string,
    name: string,
    private readonly store: CustodyStore,
    private readonly exchange: string,
  ) {
    this.wallet = new Wallet('0x' + derive(seed, name).toString('hex'));
    this.runtimeId = this.wallet.address.toLowerCase();
  }

  private async post<T>(path: string, body: object, cookie = '', origin = this.exchange) {
    const response = await fetch(this.exchange + '/api/' + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin, cookie },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    });
    const data = (await response.json()) as T & { error?: string };
    if (!response.ok) throw new Error(`TEST_ACCOUNT_REFUSED:${path}:${data.error ?? response.status}`);
    const cookies = response.headers.getSetCookie().map(value => value.split(';', 1)[0]!);
    return { data, cookie: cookies.join('; ') };
  }

  /** The same three steps as a browser and a wallet take. */
  private async signIn(): Promise<string> {
    const { data: started, cookie } = await this.post<{ id: string; walletUrl: string }>('login/start', {});
    const { id } = started;
    const wallet = new URL(started.walletUrl).origin;
    const { data: request } = await this.post<XlnLoginRequest>('login/request', { id }, '', wallet);
    const signature = await this.wallet.signMessage(xlnLoginMessage(request, this.runtimeId, 'approved'));
    const approval = { id, decision: 'approved', runtimeId: this.runtimeId, signature };
    const { data } = await this.post<{ code: string }>('login/decision', approval, '', wallet);
    return (await this.post('login/finish', { id, code: data.code }, cookie)).cookie;
  }

  /** The customer number. The first sign-in creates it. */
  async userId(): Promise<string> {
    const find = () =>
      this.store.db
        .query<{ user_id: string }, [string]>('SELECT user_id FROM wallet_owners WHERE runtime_id=?')
        .get(this.runtimeId)?.user_id;
    if (!find()) await this.signIn();
    const id = find();
    if (!id) throw new Error('TEST_ACCOUNT_MISSING');
    return id;
  }

  /** The deposit address of every coin. */
  async addresses(): Promise<Map<string, string>> {
    const owner = await this.userId();
    const known = () =>
      new Map(
        this.store.db
          .query<{ symbol: string; address: string }, [string]>(
            'SELECT symbol,address FROM bridge_addresses WHERE owner=?',
          )
          .all(owner)
          .map(row => [row.symbol, row.address]),
      );
    const missing = NATIVE_ASSETS.filter(asset => !known().has(asset.symbol));
    if (missing.length) {
      const cookie = await this.signIn();
      for (const { symbol } of missing) await this.post('address', { symbol }, cookie);
      await this.post('logout', {}, cookie);
    }
    return known();
  }
}
