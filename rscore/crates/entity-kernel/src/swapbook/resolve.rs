use std::collections::BTreeMap;

use num_bigint::BigInt;
use xln_rscore_engine::{
    AccountTx, SwapNetAuthorization, assert_fill_authorization, fill_policy_fee,
};

use crate::EntityKernelError;

use super::book::BookEvent;
use super::math::{base_amount_from_lots, quote_amount, quote_amount_from_weighted_lots, side_for};
use super::{BookState, PairDimensions, SameJOffer, Side};

#[derive(Clone, Debug, PartialEq, Eq)]
struct FillAggregate {
    filled_lots: BigInt,
    original_lots: BigInt,
    weighted_cost: BigInt,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct ResolvePlan {
    pub account_id: String,
    pub offer_id: String,
    pub tx: AccountTx,
}

fn add_fill(
    ordered: &mut Vec<(String, FillAggregate)>,
    order_id: &str,
    qty: &BigInt,
    original: &BigInt,
    cost: &BigInt,
) {
    if let Some((_, aggregate)) = ordered.iter_mut().find(|(key, _)| key == order_id) {
        aggregate.filled_lots += qty;
        aggregate.weighted_cost += cost;
        return;
    }
    ordered.push((
        order_id.to_string(),
        FillAggregate {
            filled_lots: qty.clone(),
            original_lots: original.clone(),
            weighted_cost: cost.clone(),
        },
    ));
}

fn aggregate_fills(events: &[BookEvent]) -> Vec<(String, FillAggregate)> {
    let mut ordered = Vec::new();
    for event in events {
        let BookEvent::Trade {
            price,
            qty,
            maker_order_id,
            taker_order_id,
            maker_qty_before,
            taker_qty_total,
        } = event
        else {
            continue;
        };
        let cost = price * qty;
        add_fill(&mut ordered, maker_order_id, qty, maker_qty_before, &cost);
        add_fill(&mut ordered, taker_order_id, qty, taker_qty_total, &cost);
    }
    ordered
}

fn split_order_id(order_id: &str) -> Result<(String, String), EntityKernelError> {
    let Some((account_id, offer_id)) = order_id.rsplit_once(':') else {
        return Err(EntityKernelError::orderbook("ORDERBOOK_FILL_LOOKUP_FAILED"));
    };
    if account_id.is_empty() || offer_id.is_empty() {
        return Err(EntityKernelError::orderbook("ORDERBOOK_FILL_LOOKUP_FAILED"));
    }
    Ok((account_id.to_string(), offer_id.to_string()))
}

/// Base and quote in the maker's direction.
fn in_offer_direction(offer: &SameJOffer, base: BigInt, quote: BigInt) -> (BigInt, BigInt) {
    match side_for(offer.give_token_id, offer.want_token_id) {
        Side::Ask => (base, quote),
        Side::Bid => (quote, base),
    }
}

/// The book and the Account must describe one remainder, or this Hub would
/// sell what the maker no longer offers.
fn assert_fill_matches_offer(
    order_id: &str,
    offer: &SameJOffer,
    limit_price: &BigInt,
    original_lots: &BigInt,
    dimensions: PairDimensions,
) -> Result<(), EntityKernelError> {
    let base = base_amount_from_lots(dimensions.base_token_decimals, original_lots);
    let quote = quote_amount(dimensions, &base, limit_price);
    let (give, want) = in_offer_direction(offer, base, quote);
    if &offer.price_ticks != limit_price || offer.give_amount != give || offer.want_amount != want {
        return Err(EntityKernelError::orderbook(format!(
            "ORDERBOOK_FILL_TERMS_MISMATCH:{order_id}"
        )));
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn build_plan(
    order_id: &str,
    fill: &FillAggregate,
    current_order_id: &str,
    current: &SameJOffer,
    offers: &BTreeMap<(String, String), SameJOffer>,
    batch: &BTreeMap<String, &SameJOffer>,
    book: &BookState,
    dimensions: PairDimensions,
    taker_fee_bps: u16,
    resolve_comment: Option<&str>,
) -> Result<ResolvePlan, EntityKernelError> {
    let (account_id, offer_id) = split_order_id(order_id)?;
    if fill.filled_lots <= BigInt::from(0) || fill.weighted_cost <= BigInt::from(0) {
        return Err(EntityKernelError::orderbook("ORDERBOOK_FILL_LOOKUP_FAILED"));
    }
    let current_taker = order_id == current_order_id;
    if !current_taker && &fill.weighted_cost % &fill.filled_lots != BigInt::from(0) {
        return Err(EntityKernelError::orderbook("ORDERBOOK_FILL_LOOKUP_FAILED"));
    }
    let offer = if current_taker {
        current
    } else {
        batch
            .get(order_id)
            .copied()
            .or_else(|| offers.get(&(account_id.clone(), offer_id.clone())))
            .ok_or_else(|| EntityKernelError::orderbook("ORDERBOOK_SAME_SNAPSHOT_MISSING"))?
    };
    // A maker trades at its own limit. A taker may trade at several better prices.
    let limit_price = if current_taker {
        offer.price_ticks.clone()
    } else {
        &fill.weighted_cost / &fill.filled_lots
    };
    assert_fill_matches_offer(
        order_id,
        offer,
        &limit_price,
        &fill.original_lots,
        dimensions,
    )?;
    let (give_amount, want_amount) = in_offer_direction(
        offer,
        base_amount_from_lots(dimensions.base_token_decimals, &fill.filled_lots),
        quote_amount_from_weighted_lots(dimensions, &fill.weighted_cost),
    );
    let cancel_remainder = !book.orders.contains_key(order_id);
    let fee_amount = if current_taker {
        fill_policy_fee(
            &offer.give_amount,
            &offer.want_amount,
            &give_amount,
            &want_amount,
            taker_fee_bps,
            cancel_remainder,
        )
    } else {
        BigInt::from(0)
    };
    assert_fill_authorization(
        &offer.give_amount,
        &offer.want_amount,
        &SwapNetAuthorization {
            max_fee: offer.max_fee.clone(),
            min_net_receive: offer.min_net_receive.clone(),
        },
        &give_amount,
        &want_amount,
        &fee_amount,
        cancel_remainder,
    )
    .map_err(|error| EntityKernelError::SwapRejected { code: error.code() })?;
    Ok(ResolvePlan {
        account_id,
        tx: AccountTx::SwapResolve {
            offer_id: offer_id.clone(),
            give_token_id: offer.give_token_id,
            want_token_id: offer.want_token_id,
            expected_resting_give_amount: offer.give_amount.clone(),
            give_amount,
            want_amount,
            fee_amount,
            cancel_remainder,
            comment: current_taker
                .then(|| resolve_comment.map(str::to_string))
                .flatten(),
        },
        offer_id,
    })
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn build_resolve_plans(
    events: &[BookEvent],
    current_order_id: &str,
    current: &SameJOffer,
    offers: &BTreeMap<(String, String), SameJOffer>,
    batch: &BTreeMap<String, &SameJOffer>,
    book: &BookState,
    dimensions: PairDimensions,
    taker_fee_bps: u16,
) -> Result<Vec<ResolvePlan>, EntityKernelError> {
    // TS gives capacity rejection precedence over STP, including after a fill.
    // The exact comment is part of the signed Account transaction payload.
    let comment = if events.iter().any(|event| {
        matches!(
            event,
            BookEvent::Reject {
                reason: "counterparty-capacity",
                ..
            }
        )
    }) {
        Some("counterparty-capacity".to_string())
    } else {
        events.iter().find_map(|event| match event {
            BookEvent::Reject {
                reason: "STP cancel taker",
                blocking_order_id: Some(id),
            } => Some(format!("STP:{id}")),
            _ => None,
        })
    };
    aggregate_fills(events)
        .iter()
        .map(|(order_id, fill)| {
            build_plan(
                order_id,
                fill,
                current_order_id,
                current,
                offers,
                batch,
                book,
                dimensions,
                taker_fee_bps,
                comment.as_deref(),
            )
        })
        .collect()
}
