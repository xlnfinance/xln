import type { Database } from 'bun:sqlite';
import type { Prepared } from '../exchange/exchange-model';
import { notional } from '../exchange/exchange-model';
import { ASSETS, MARKETS, atomsOrZero, launchFees, type Asset, type Market } from './markets';

/**
 * Launch phases of one market, in the order an asset is normally listed:
 * transfers only, then maker orders only, then limit orders, then everything.
 * `cancel` stops new orders. `delisted` also closes the resting ones.
 * A user may cancel an own order in every phase.
 */
export const PHASES = ['transfer', 'post', 'limit', 'full', 'cancel', 'delisted'] as const;
export type Phase = (typeof PHASES)[number];
export type MarketRule = { phase: Phase; minNotional: string; bandBps: number };
/** `withdrawalFee` is taken out of the requested amount. `dailyWithdrawal` is per user; '0' means no limit. */
export type AssetRule = {
  deposits: boolean;
  withdrawals: boolean;
  minDeposit: string;
  minWithdrawal: string;
  withdrawalFee: string;
  dailyWithdrawal: string;
};
export type ListingChange = { actor: string; note: string; starts?: number };
type Rule = AssetRule | MarketRule;

const isPhase = (value: unknown): value is Phase => PHASES.some(phase => phase === value);

function checkAsset(asset: Asset, rule: AssetRule) {
  if (typeof rule.deposits !== 'boolean' || typeof rule.withdrawals !== 'boolean') throw new Error('INVALID_SWITCH');
  for (const value of [rule.minDeposit, rule.dailyWithdrawal]) atomsOrZero(value, asset);
  // The recipient must get something after the network fee.
  if (asset.network !== 'XLN' && atomsOrZero(rule.minWithdrawal, asset) <= atomsOrZero(rule.withdrawalFee, asset))
    throw new Error('MINIMUM_BELOW_FEE');
}
function checkMarket(market: Market, rule: MarketRule) {
  if (!isPhase(rule.phase)) throw new Error('INVALID_PHASE');
  atomsOrZero(rule.minNotional, market.quote);
  if (!Number.isSafeInteger(rule.bandBps) || rule.bandBps < 1 || rule.bandBps > 10_000) throw new Error('INVALID_BAND');
}

/**
 * The listing is one append-only log. The rule in force is the newest row whose
 * start time has passed, so this table is the schedule, the current state and
 * the audit trail. A later decision always replaces an earlier scheduled one:
 * an emergency stop cannot be undone by an opening that was planned before it.
 */
export class Listing {
  constructor(
    private readonly db: Database,
    private readonly open: boolean,
  ) {
    db.exec(`CREATE TABLE IF NOT EXISTS listing_rules(
      seq INTEGER PRIMARY KEY, subject TEXT NOT NULL, starts INTEGER NOT NULL, rule TEXT NOT NULL,
      actor TEXT NOT NULL, note TEXT NOT NULL, created INTEGER NOT NULL
    ); CREATE INDEX IF NOT EXISTS listing_subject ON listing_rules(subject, seq)`);
  }

  private stored(subject: string, now: number): string | undefined {
    return this.db
      .query<{ rule: string }, [string, number]>(
        'SELECT rule FROM listing_rules WHERE subject=? AND starts<=? ORDER BY seq DESC LIMIT 1',
      )
      .get(subject, now)?.rule;
  }

  asset(asset: Asset, now = Date.now()): AssetRule {
    const stored = this.stored(asset.symbol, now);
    if (stored) return JSON.parse(stored) as AssetRule;
    const fees = launchFees(asset);
    // A deposit below the withdrawal fee could never leave again.
    return { deposits: true, withdrawals: true, minDeposit: fees.withdrawalFee, dailyWithdrawal: '0', ...fees };
  }

  /** Real markets start in the first launch phase. Only an operator opens trading. */
  market(market: Market, now = Date.now()): MarketRule {
    const stored = this.stored(market.id, now);
    if (stored) return JSON.parse(stored) as MarketRule;
    const minNotional = market.quote.symbol === 'WETH' ? '0.0005' : '1';
    return { phase: this.open ? 'full' : 'transfer', minNotional, bandBps: 1000 };
  }

  /**
   * Markets that were delisted at some moment, with the last such moment. An order from before it is closed even
   * when the market has opened again since. A delisting that a newer decision replaced in time never happened.
   */
  delistings(now: number): { market: string; at: number }[] {
    return this.db
      .query<{ market: string; at: number }, [number]>(
        `WITH rules AS (SELECT *, MAX(starts,created) AS at FROM listing_rules)
         SELECT subject AS market, MAX(at) AS at FROM rules r
         WHERE at<=? AND json_extract(rule,'$.phase')='delisted' AND NOT EXISTS (
           SELECT 1 FROM rules n WHERE n.subject=r.subject AND n.seq>r.seq AND n.starts<=r.at AND n.created<r.at
         ) GROUP BY subject`,
      )
      .all(now);
  }

  /** The next scheduled rule, unless a newer decision already replaced it. */
  upcoming(subject: string, now = Date.now()) {
    const row = this.db
      .query<{ starts: number; rule: string }, [string, number, string, number]>(
        `SELECT starts,rule FROM listing_rules WHERE subject=? AND starts>? AND seq>COALESCE(
          (SELECT MAX(seq) FROM listing_rules WHERE subject=? AND starts<=?),0) ORDER BY starts,seq LIMIT 1`,
      )
      .get(subject, now, subject, now);
    return row ? { starts: row.starts, rule: JSON.parse(row.rule) as Rule } : null;
  }

  change(subject: string, patch: Partial<AssetRule> | Partial<MarketRule>, { actor, note, starts }: ListingChange) {
    if (!actor || !note) throw new Error('ACTOR_AND_NOTE_REQUIRED');
    const now = Date.now();
    const asset = ASSETS.find(item => item.symbol === subject);
    const market = MARKETS.find(item => item.id === subject);
    const current = asset ? this.asset(asset, now) : market ? this.market(market, now) : null;
    if (!current) throw new Error('UNKNOWN_LISTING');
    if (Object.keys(patch).some(key => !Object.hasOwn(current, key))) throw new Error('UNKNOWN_RULE');
    const rule = { ...current, ...patch };
    if (asset) checkAsset(asset, rule as AssetRule);
    else checkMarket(market!, rule as MarketRule);
    this.db.run('INSERT INTO listing_rules(subject,starts,rule,actor,note,created) VALUES(?,?,?,?,?,?)', [
      subject,
      starts ?? now,
      JSON.stringify(rule),
      actor,
      note,
      now,
    ]);
    return rule;
  }

  /** Splits a requested withdrawal into the network fee and what the recipient gets. */
  withdrawal(asset: Asset, gross: bigint, spentToday: bigint) {
    const rule = this.asset(asset);
    if (!rule.withdrawals) throw new Error('WITHDRAWALS_PAUSED');
    if (gross < atomsOrZero(rule.minWithdrawal, asset)) throw new Error('BELOW_MINIMUM_WITHDRAWAL');
    const daily = atomsOrZero(rule.dailyWithdrawal, asset);
    if (daily && spentToday + gross > daily) throw new Error('DAILY_WITHDRAWAL_LIMIT');
    const fee = atomsOrZero(rule.withdrawalFee, asset);
    return { fee, net: gross - fee };
  }

  /** Every check an incoming user order must pass before it may touch the book. */
  admit({ market, input, amount, price }: Prepared, opposite: bigint | undefined) {
    const { phase, minNotional, bandBps } = this.market(market);
    if (phase === 'transfer') throw new Error('MARKET_NOT_OPEN');
    if (phase === 'cancel' || phase === 'delisted') throw new Error('MARKET_CANCEL_ONLY');
    if (phase === 'post' && !input.postOnly) throw new Error('MARKET_POST_ONLY');
    if (phase === 'limit' && input.timeInForce === 'FOK') throw new Error('MARKET_LIMIT_ONLY');
    if (notional(market, amount, price) < atomsOrZero(minNotional, market.quote))
      throw new Error('ORDER_BELOW_MINIMUM');
    if (opposite === undefined) return;
    // Protect the taker from a mistyped price. The best opposite quote is the only reference.
    const distance = input.side === 'buy' ? price - opposite : opposite - price;
    if (distance * 10_000n > opposite * BigInt(bandBps)) throw new Error('PRICE_OUTSIDE_BAND');
  }

  quoting(market: Market) {
    return ['post', 'limit', 'full'].includes(this.market(market).phase);
  }
}
