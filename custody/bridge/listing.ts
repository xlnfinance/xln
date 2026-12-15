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
  // An XLN route quotes its own fee and nothing enforces these here. A limit that does nothing must be refused.
  if (asset.network === 'XLN' && [rule.minWithdrawal, rule.withdrawalFee, rule.dailyWithdrawal].some(v => v !== '0'))
    throw new Error('XLN_LIMIT_UNSUPPORTED');
}
function checkMarket(market: Market, rule: MarketRule) {
  if (!isPhase(rule.phase)) throw new Error('INVALID_PHASE');
  atomsOrZero(rule.minNotional, market.quote);
  if (!Number.isSafeInteger(rule.bandBps) || rule.bandBps < 1 || rule.bandBps > 10_000) throw new Error('INVALID_BAND');
}

/** Part of the ledger's own schema, because the ledger asks the rules before it moves money. */
export function initListing(db: Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS listing_rules(
    seq INTEGER PRIMARY KEY, subject TEXT NOT NULL, starts INTEGER NOT NULL, rule TEXT NOT NULL,
    actor TEXT NOT NULL, note TEXT NOT NULL, created INTEGER NOT NULL, closed INTEGER NOT NULL DEFAULT 0
  ); CREATE INDEX IF NOT EXISTS listing_subject ON listing_rules(subject, seq)`);
}

function stored(db: Database, subject: string, now: number): string | undefined {
  return db
    .query<{ rule: string }, [string, number]>(
      'SELECT rule FROM listing_rules WHERE subject=? AND starts<=? ORDER BY seq DESC LIMIT 1',
    )
    .get(subject, now)?.rule;
}

function assetRule(db: Database, asset: Asset, now: number): AssetRule {
  const rule = stored(db, asset.symbol, now);
  if (rule) return JSON.parse(rule) as AssetRule;
  const fees = launchFees(asset);
  // A deposit below the withdrawal fee could never leave again.
  return { deposits: true, withdrawals: true, minDeposit: fees.withdrawalFee, dailyWithdrawal: '0', ...fees };
}

/**
 * The only two answers to "may this asset move customer money now", for both rails. Ask inside the transaction
 * that credits or reserves: then no operation that read the rule earlier can slip past a pause.
 */
export function depositFloor(db: Database, asset: Asset): bigint | null {
  const rule = assetRule(db, asset, Date.now());
  return rule.deposits ? atomsOrZero(rule.minDeposit, asset) : null;
}
export function requireWithdrawals(db: Database, asset: Asset): AssetRule {
  const rule = assetRule(db, asset, Date.now());
  if (!rule.withdrawals) throw new Error('WITHDRAWALS_PAUSED');
  return rule;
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
  ) {}

  asset(asset: Asset, now = Date.now()): AssetRule {
    return assetRule(this.db, asset, now);
  }

  /** Real markets start in the first launch phase. Only an operator opens trading. */
  market(market: Market, now = Date.now()): MarketRule {
    const rule = stored(this.db, market.id, now);
    if (rule) return JSON.parse(rule) as MarketRule;
    const minNotional = market.quote.symbol === 'WETH' ? '0.0005' : '1';
    return { phase: this.open ? 'full' : 'transfer', minNotional, bandBps: 1000 };
  }

  /**
   * Markets delisted since the last exchange transaction. Each such transaction takes this list first and closes
   * their open orders, so the cut is its own place in the ledger and no order time is compared. The orders end
   * even when the market has opened again since. A scheduled delisting replaced before its start never happened.
   */
  takeDelisted(now: number): string[] {
    const rows = this.db
      .query<{ seq: number; subject: string }, [number]>(
        `SELECT seq,subject FROM listing_rules r
         WHERE closed=0 AND starts<=? AND json_extract(rule,'$.phase')='delisted' AND NOT EXISTS (
           SELECT 1 FROM listing_rules n WHERE r.starts>r.created AND n.subject=r.subject AND n.seq>r.seq
             AND n.starts<=r.starts AND n.created<r.starts)`,
      )
      .all(now);
    if (rows.length)
      this.db.run('UPDATE listing_rules SET closed=1 WHERE seq IN (SELECT value FROM json_each(?))', [
        JSON.stringify(rows.map(row => row.seq)),
      ]);
    return [...new Set(rows.map(row => row.subject))];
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
    const asset = ASSETS.find(item => item.symbol === subject);
    const market = MARKETS.find(item => item.id === subject);
    // The service and the operator command change rules in two processes. The rule is read, dated and written
    // under one lock, otherwise an operator's small edit could write back "open" over a pause made meanwhile.
    return this.db
      .transaction(() => {
        const now = Date.now();
        // A scheduled change builds on the rule in force at its own start, not on today's.
        const at = Math.max(now, starts ?? now);
        const current = asset ? this.asset(asset, at) : market ? this.market(market, at) : null;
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
      })
      .immediate();
  }

  /** Splits a requested withdrawal into the network fee and what the recipient gets. */
  withdrawal(asset: Asset, gross: bigint, spentToday: bigint) {
    const rule = requireWithdrawals(this.db, asset);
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
