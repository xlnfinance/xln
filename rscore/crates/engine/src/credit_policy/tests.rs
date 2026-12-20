use super::*;
use xln_rscore_protocol::TokenUsdAnchor;

const NOW: u64 = 1_000_000;
const AGE: u64 = 300_000;

fn order(id: &str, owner: &str, ticks: u32, lots: u32, time: u64) -> QuoteOrder {
    QuoteOrder {
        order_id: id.into(),
        owner_id: owner.into(),
        price_ticks: ticks.into(),
        qty_lots: lots.into(),
        placed_at: Some(time),
    }
}

fn book(base: u32, decimals: u8, orders: Vec<QuoteOrder>) -> CreditMarket {
    let mut book = QuoteBook {
        base_id: base,
        quote_id: 3 - base,
        base_decimals: decimals,
        quote_decimals: 6,
        asks: Vec::new(),
        bids: Vec::new(),
    };
    if base == 1 {
        book.bids = orders;
    } else {
        book.asks = orders;
    }
    CreditMarket {
        anchors: vec![TokenUsdAnchor {
            token_id: 1,
            decimals: if base == 1 { decimals.into() } else { 6 },
            usd_micros: 1_000_000,
        }],
        reference_id: Some(1),
        books: [((1, 2), book)].into(),
    }
}

fn value(market: &CreditMarket, amount: u64) -> Result<BigInt, QuoteError> {
    market.usd_minor(2, &amount.into(), " Alice ", NOW, AGE)
}

#[test]
fn both_market_dimensions_must_match_committed_anchors() {
    for base in [1, 2] {
        let mut market = book(base, 6, vec![order("maker", "bob", 25000000, 1000, NOW)]);
        // No catalog fallback for a Depository-local token.
        assert!(value(&market, 1).is_ok());
        market.anchors.push(TokenUsdAnchor {
            token_id: 2,
            decimals: 18,
            usd_micros: 2_500_000_000,
        });
        assert_eq!(value(&market, 1), Err(QuoteError::Missing));
        let book = market.books.get_mut(&(1, 2)).unwrap();
        if base == 2 {
            book.base_decimals = 24;
        } else {
            book.quote_decimals = 24;
        }
        assert_eq!(value(&market, 1), Err(QuoteError::Missing));
        market.anchors[1].decimals = 24;
        assert!(value(&market, 1).is_ok());
        market.anchors[0].decimals = 8;
        assert_eq!(value(&market, 1), Err(QuoteError::Missing));
    }
}

#[test]
fn anchors_round_up_and_zero_does_not_require_a_quote() {
    let market = book(1, 18, vec![]);
    assert_eq!(market.usd_minor(2, &0.into(), "", NOW, 0), Ok(0.into()));
    assert_eq!(
        market.usd_minor(2, &1.into(), "", NOW, 0),
        Err(QuoteError::Stale)
    );
    assert_eq!(
        market.usd_minor(1, &1_000_000_000_001u64.into(), "", NOW, 0),
        Ok(2.into())
    );
}

#[test]
fn asks_round_only_after_consuming_ordered_depth() {
    let market = book(
        2,
        18,
        vec![
            order("a2", "bob", 25001, 1, 900000),
            order("a1", "bob", 25000, 1, 950000),
        ],
    );
    assert_eq!(value(&market, 1_500_000_000_000), Ok(4.into()));
    assert_eq!(
        value(&market, 2_000_000_000_001),
        Err(QuoteError::InsufficientDepth)
    );
}

#[test]
fn bids_walk_highest_price_first_with_per_fill_rounding() {
    let market = book(
        1,
        6,
        vec![
            order("b1", "bob", 10000, 5, 950000),
            order("b2", "carol", 20000, 3, 980000),
        ],
    );
    assert_eq!(value(&market, 7), Ok(4.into()));
    let bids = (1..=3)
        .map(|i| order(&i.to_string(), "bob", 15000, 1, NOW))
        .collect();
    assert_eq!(value(&book(1, 6, bids), 3), Ok(3.into()));
    assert_eq!(
        value(&book(1, 2, vec![order("1", "bob", 10000, 1, NOW)]), 1),
        Ok(10000.into())
    );
    assert_eq!(
        value(&book(1, 6, vec![order("1", "bob", 9999, 1, NOW)]), 1),
        Err(QuoteError::Missing)
    );
}

#[test]
fn only_independent_live_orders_supply_depth() {
    let market = book(
        2,
        6,
        vec![
            order("a1", "bob", 10000, 1, NOW - AGE),
            order("a2", "bob", 10001, 1, NOW + 1),
            order("a3", "bob", 10002, 1, NOW - AGE - 1),
        ],
    );
    assert_eq!(value(&market, 1), Ok(1.into()));
    assert_eq!(value(&market, 2), Err(QuoteError::Stale));
    let own = book(
        2,
        6,
        vec![
            order("x1", "ALICE", 10000, 5, 100),
            order("alice:9", "bob", 10000, 5, 200),
            order("x3", " ", 10000, 5, 300),
        ],
    );
    assert_eq!(value(&own, 1), Err(QuoteError::Missing));
    let fresh = book(
        2,
        6,
        vec![
            order("a1", "bob", 10000, 10, 699999),
            order("a2", "bob", 12000, 2, 950000),
            order("a3", "bob", 15000, 2, 900000),
            order("a4", "bob", 20000, 5, 800000),
        ],
    );
    assert_eq!(value(&fresh, 3), Ok(4.into()));
}

fn exposure(stable: u64, weth: u128, left: bool) -> Risk {
    [
        ((1, left), (stable.into(), 0.into(), 0.into())),
        ((2, left), (weth.into(), 0.into(), 0.into())),
    ]
    .into()
}

#[test]
fn shared_limit_values_full_balance_only_when_a_debt_grows() {
    let mut context = CreditorContext {
        timestamp: NOW,
        market: Arc::new(book(
            2,
            18,
            vec![order("a1", "bob", 25_000_000, 50_000_000, NOW)],
        )),
        policy: CreditPolicy {
            usd_limit_minor: Some(50_000_000_000u64.into()),
            token_hard_limits: BTreeMap::new(),
            max_quote_age_ms: AGE,
            max_rebalance_fee_bps: 50,
        },
    };
    let weth = 1_000_000_000_000_000_000u128;
    for left in [false, true] {
        context.timestamp = NOW;
        let empty = Risk::new();
        let exact = exposure(2500000000, 19 * weth, left);
        let over = exposure(2500000001, 19 * weth, left);
        assert_eq!(context.check_risk(&empty, &exact, left, "alice"), None);
        assert_eq!(
            context.check_risk(&exact, &over, left, "alice").as_deref(),
            Some("ACCOUNT_CREDIT_POLICY_USD_LIMIT_EXCEEDED:used=50000000001:limit=50000000000")
        );
        context.timestamp += AGE + 1;
        assert_eq!(
            context.check_risk(&exact, &over, left, "alice").as_deref(),
            Some("ACCOUNT_CREDIT_POLICY_QUOTE_STALE_QUOTE:token=2")
        );
        assert_eq!(context.check_risk(&over, &exact, left, "alice"), None);
        assert_eq!(context.check_risk(&over, &over, left, "alice"), None);
        assert_eq!(context.check_risk(&empty, &over, !left, "alice"), None);
    }
}

#[test]
fn portfolio_reduce_only_blocks_cross_token_growth_even_when_over_cap_token_cures() {
    let mut caps = BTreeMap::new();
    caps.insert(1, 100u64.into());
    caps.insert(2, 1_000u64.into());
    let context = CreditorContext {
        timestamp: NOW,
        market: Arc::new(book(2, 18, Vec::new())),
        policy: CreditPolicy {
            usd_limit_minor: None,
            token_hard_limits: caps,
            max_quote_age_ms: AGE,
            max_rebalance_fee_bps: 50,
        },
    };
    let before = exposure(101, 0, false);
    let after = exposure(100, 1_000, false);
    assert_eq!(
        context
            .check_risk(&before, &after, false, "alice")
            .as_deref(),
        Some("ACCOUNT_CREDIT_POLICY_TOKEN_CAP_EXCEEDED:token=1:risk=101:limit=100")
    );
}

#[test]
fn portfolio_usd_reduce_only_blocks_clearing_stale_debt_while_adding_new_debt() {
    let context = CreditorContext {
        timestamp: NOW,
        market: Arc::new(book(
            2,
            18,
            vec![order("stale", "mm", 1_000_000_000, 10, NOW - AGE - 1)],
        )),
        policy: CreditPolicy {
            usd_limit_minor: Some(100_000_000u64.into()),
            token_hard_limits: BTreeMap::new(),
            max_quote_age_ms: AGE,
            max_rebalance_fee_bps: 50,
        },
    };
    let stale_before = exposure(0, 1_000_000_000_000_000_000u128, false);
    let new_debt_after = exposure(50_000_000, 0, false);
    let cleared_only = exposure(0, 0, false);
    assert_eq!(
        context
            .check_risk(&stale_before, &new_debt_after, false, "alice")
            .as_deref(),
        Some("ACCOUNT_CREDIT_POLICY_QUOTE_STALE_QUOTE:token=2")
    );
    assert_eq!(
        context.check_risk(&stale_before, &cleared_only, false, "alice"),
        None
    );
}
